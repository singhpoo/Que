"""Paired public-site and loopback trials. No page copy is persisted."""
import argparse
import asyncio
import hashlib
import json
import os
import re
import subprocess
import tarfile
import tempfile
import time
from collections import defaultdict
from pathlib import Path
from datetime import datetime, timezone
from sites import SITES, LOOKUPS, DYNAMIC
import dynamic

HERE = Path(__file__).resolve().parent
CLI = Path(os.environ.get('QUE_BINARY', HERE.parent/'bin/que')).resolve()
SHELL = HERE / 'isolated-shell.sh'
now = time.perf_counter


def ms(t):
    return round((now() - t) * 1000, 3)


class Driver:
    def __init__(self, workers, trace, mode, executable):
        self.mode = mode
        self.executable = executable
        self.pw = mode.startswith('pw')
        self.workers = workers
        self.trace = trace
        self.seq = 0
        self.pending = {}

    async def start(self):
        env = {k:v for k,v in os.environ.items() if not k.startswith('BROWSER_')}
        env['CHROMIUM_PATH'] = str(SHELL)
        if self.trace:
            env['BROWSER_TRACE'] = str(self.trace)
        flags = ['--workers', str(self.workers)] if self.workers else []
        cmd = ['node', HERE/'playwright.mjs', str(self.workers), self.mode] if self.pw else [self.executable, '--agent', *flags]
        self.p = await asyncio.create_subprocess_exec(*cmd,
            stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL,
            env=env, limit=16 << 20)
        if self.workers:
            self.reader = asyncio.create_task(self.read_json())
        replies = await asyncio.gather(*(self.send(i,'tabs') for i in range(self.workers or 1)))
        if any(r['status']!='DONE' for r in replies):
            raise RuntimeError("warmup failed")

    async def read_json(self):
        try:
            async for raw in self.p.stdout:
                reply = json.loads(raw)
                wid,future = self.pending.pop(reply['id'])
                assert reply['worker'] == wid
                if not future.done():
                    future.set_result(reply)
        finally:
            for _,future in self.pending.values():
                if not future.done():
                    future.set_exception(RuntimeError('workers exited without reply'))

    async def send(self, worker, batch):
        if self.workers:
            self.seq += 1
            future = asyncio.get_running_loop().create_future()
            self.pending[self.seq] = (worker,future)
            data = json.dumps(dict(worker=worker,id=self.seq,batch=batch))
            self.p.stdin.write(data.encode()+b'\n')
            await self.p.stdin.drain()
            return await asyncio.wait_for(future, 25)
        self.p.stdin.write(batch.encode()+b'\n')
        await self.p.stdin.drain()
        body = []
        async for line in self.p.stdout:
            s = line.decode().rstrip('\n')
            if s == 'DONE' or s.startswith(('ERROR ','PAUSE ')):
                fields = s.split()
                return dict(status=fields[0], text='\n'.join(body),
                            reason=(s[6:70] if fields[0]=='ERROR' else fields[1] if len(fields)>1 else ''),
                            remaining=int(fields[-1].split('=')[1]) if fields[0]=='PAUSE' else 0,
                            dispatched='sent=true' in s)
            body.append(s)
        raise RuntimeError('driver exited')

    async def close(self):
        if self.p.returncode is None:
            self.p.stdin.close()
            try:
                await asyncio.wait_for(self.p.wait(), 8)
            except asyncio.TimeoutError:
                self.p.kill()
                await self.p.wait()
        if self.workers:
            await self.reader
        return self.p.returncode


def process_tree(pids):
    try:
        raw = subprocess.check_output(['ps','-axo','pid=,ppid=,rss='],text=True)
    except (OSError, subprocess.SubprocessError):
        return None
    table = [list(map(int,l.split())) for l in raw.splitlines() if l.strip()]
    while True:
        children = {p for p,parent,_ in table if parent in pids}
        if children <= pids:
            break
        pids.update(children)
    return round(sum(rss for p,_,rss in table if p in pids)/1024,1)


async def fixture(reader,writer):
    try:
        request = await asyncio.wait_for(reader.readuntil(b'\r\n\r\n'), 5)
        path = request.split()[1].decode()
        match = re.fullmatch(r'/(slow|large|fast|burst|dense|queries)/(\d+)',path)
        if not match:
            writer.write(b'HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n')
            return
        mode,n = match.groups()
        index = int(n)
        if mode=='slow':
            await asyncio.sleep((35+13*(index%5))/1000)
        delay = 45+17*(index%4) if mode=='slow' else 0
        size = dict(large=360, dense=1450, queries=360).get(mode, 0)
        data = ''.join(f'<div>Location {i}<button>Edit {i}</button></div>' for i in range(size))
        effect = "receipt.textContent=box.value+' OK'"
        if mode not in ('burst','dense','queries'):
            effect = f"setTimeout(()=>{effect},{delay})"
        page = f"""<!doctype html><title>Invoice {n}</title>
        <h1>Order {n}</h1>
        <input aria-label="Code" id=box>
        <button onclick="{effect}">Check</button>
        <output id=receipt>pending</output>{data}""".encode()
        writer.write(b'HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nCache-Control: no-store\r\nConnection: close\r\nContent-Length: '+str(len(page)).encode()+b'\r\n\r\n'+page)
        await writer.drain()
    except (asyncio.IncompleteReadError,ConnectionError,TimeoutError):
        pass
    finally:
        writer.close()


class Trial:
    def __init__(self,d,worker,case,url,idx,options):
        self.d,self.worker,self.case,self.url,self.idx = d,worker,case,url,idx
        self.opts=options
        self.row=dict(case=case,index=idx,worker=worker,ok=False,operations=[],bytes=0,bodies=[])
        self.held=False
        self.native_wait=False

    async def send(self,batch):
        start=now()
        r=await self.d.send(self.worker,batch)
        body=r.get('text','')
        self.held=r['status']=='PAUSE'
        size=len(body.encode())
        self.row['bytes']+=size
        if body:
            self.row['bodies'].append(body)
        self.row['operations'].append(dict(op=batch.split()[0],ms=ms(start),status=r['status'],
            reason=str(r.get('reason',''))[:44],size=size))
        return r

    async def act(self,batch,allow_ui=False):
        r=await self.send(batch)
        if r['status']=='DONE':
            return r['text']
        if allow_ui and self.held and r['reason']=='new_ui' and r['remaining']==0 and r['dispatched'] is True:
            await self.act('cancel')
            return r['text']
        raise AssertionError('unexpected '+r['status']+' '+str(r.get('reason',''))[:44])

    async def query(self,q):
        # Only read-only commands may consume a same-observation query
        # on PAUSE. Older drivers lacked it and needed a bounded re-read.
        for _ in range(3):
            r=await self.send(q)
            if r['status']=='DONE':
                return json.loads(next(l[6:] for l in r['text'].splitlines() if l.startswith('QUERY ')))
            if not self.held or r['reason']!='new_ui':
                raise AssertionError('query '+r['status']+' '+r['reason'])
            await self.act('cancel')
            answer=next((l[6:] for l in r['text'].splitlines() if l.startswith('QUERY ')), None)
            if answer is not None and r['remaining']==0 and r['dispatched'] is False:
                return json.loads(answer)
        raise AssertionError('continual UI changes')

    async def playwright(self,setup=False):
        job=dict(name=self.case,url=self.url,index=self.idx,options=self.opts,
                 lookup=LOOKUPS.get(self.case),setup=setup)
        reply=await self.d.send(self.worker,job)
        self.row['bodies']=reply.get('bodies',[])
        self.row['bytes']=sum(len(s.encode()) for s in self.row['bodies'])
        self.row['operations']=reply.get('operations',[])
        if reply['status']!='DONE':
            raise AssertionError(reply['reason'])

    async def run(self):
        if self.d.pw:
            return await self.playwright()
        name=self.case
        flag=(' '+self.opts) if self.opts else ''
        if name in ('burst','dense'):
            code='R'+str(self.idx)
            await self.act(f'fill Code {code};click Check;expect status "{code} OK"')
            return
        if name=='queries':
            label = 'Edit '+str(self.idx % 360)
            row = await self.query('find role button name "' + label + '"' +
                                   (' wait 1000' if self.native_wait else ''))
            assert row['count']==1 and row['hits'][0]['name']==label
            assert (await self.query('get '+str(row['hits'][0]['id'])))['name']==label
            return
        await self.act('open '+json.dumps(self.url)+flag)
        if name in DYNAMIC:
            return await dynamic.run(self)
        if name in ('slow','fast','large'):
            code='R'+str(self.idx)
            await self.act('expect heading "Order '+str(self.idx)+'";fill Code '+code+';click Check;expect status "'+code+' OK"')
        elif name=='selenium':
            await self.act('fill "Text input" "safe draft";check "Default checkbox"')
            assert (await self.query('get "Text input"'))['value']=='safe draft'
            assert (await self.query('get "Default checkbox"'))['checked'] is True
        elif name=='todo':
            title='Sample '+str(self.idx)
            await self.act('fill "What needs to be done?" "'+title+'";press Enter',True)
            assert (await dynamic.match(self,'text "'+title+'"'))['count']>=1
        elif name=='w3c':
            match=await dynamic.match(self,'role button name "Billing Address"')
            assert match['count']==1
            target=str(match['hits'][0]['id'])
            await self.act('click '+target,True)
            assert (await self.query('get '+target))['expanded']=='true', 'panel closed'
            assert (await dynamic.match(self,'role textbox contains "Zip Code"'))['count']>=1
        else:
            heading,role,item=LOOKUPS[name]
            for kind,word in [('heading',heading),(role,item)]:
                res=await dynamic.match(self,f'role {kind} contains "{word}"')
                assert res['count']>0 and word.lower() in res['hits'][0]['name'].lower(), 'missing '+kind

    async def timed(self):
        t=now()
        try:
            await asyncio.wait_for(self.run(),25)
            self.row['ok']=True
        except Exception as e:
            self.row['error']=type(e).__name__+' '+str(e)[:100]
        self.row['ms']=ms(t)
        if self.held:
            await self.send('cancel')
        return self.row


def traces(directory):
    totals=defaultdict(lambda:[0,0,0])
    for file in directory.glob('*.csv'):
        for line in file.read_text().splitlines():
            _,method,label,us,size,*_=line.split(',')
            val=totals[method+' '+label]
            val[0]+=1
            val[1]+=int(us)
            val[2]+=int(size)
    return totals


async def round_run(mode,count,items,flags,trace,tokens,executable,native_wait):
    with tempfile.TemporaryDirectory() as tmp:
        shared=mode not in ('separate','prior')
        browsers=1 if shared else count
        processes=[Driver(count if shared else 0,Path(tmp)/f'{i}.csv' if trace else None,mode,executable)
                   for i in range(browsers)]
        started=now()
        try:
            await asyncio.gather(*(p.start() for p in processes))
            boot=ms(started)
            rows=[]
            if items[0][0] in ('dense','burst','queries'):
                async def prepare(w):
                    d,worker=(processes[0],w) if shared else (processes[w],0)
                    t=Trial(d,worker,'setup',items[0][1],0,flags)
                    if d.pw:
                        await t.playwright(setup=True)
                    else:
                        await t.act('open '+json.dumps(t.url)+' '+flags)
                await asyncio.gather(*(prepare(w) for w in range(count)))
            queue=iter(enumerate(items))
            async def worker(w):
                d,worker=(processes[0],w) if shared else (processes[w],0)
                for idx,(name,url) in queue:
                    trial=Trial(d,worker,name,url,idx,flags)
                    trial.native_wait = native_wait
                    trial.row.update(slot=w,offset_ms=ms(begin))
                    rows.append(await trial.timed())
            begin=now()
            await asyncio.gather(*(worker(i) for i in range(count)))
            wall=ms(begin)
            rss=process_tree({d.p.pid for d in processes})
        finally:
            closed=await asyncio.gather(*(p.close() for p in processes if hasattr(p,'p')))
        bodies=[row.pop('bodies') for row in rows]
        if tokens and mode!='pw':
            counts=json.loads(subprocess.check_output(['node',HERE/'tokenize.cjs'],
                input=json.dumps(bodies,ensure_ascii=False).encode(),timeout=90))
            for row,n in zip(rows,counts,strict=True):
                row['tokens']=n
        return dict(mode=mode,count=count,flags=flags,boot=boot,wall=wall,rss_mib=rss,exits=closed,
                    tasks=sorted(rows,key=lambda x:x['index']),trace=traces(Path(tmp)))


async def main():
    parser=argparse.ArgumentParser()
    parser.add_argument('name')
    parser.add_argument('suite',choices=['live','dynamic','fast','slow','large','dense','burst','queries'])
    parser.add_argument('modes',nargs='+',help='separate:1, shared:4, shared:2:viewport ...')
    parser.add_argument('--baseline',type=Path,help='trusted local archive containing a Que release binary')
    parser.add_argument('--rounds',type=int,default=1)
    parser.add_argument('--jobs',type=int,default=16)
    parser.add_argument('--trace',action='store_true')
    parser.add_argument('--tokens',action='store_true')
    parser.add_argument('--native-wait',action='store_true')
    args=parser.parse_args()
    if not __debug__:
        parser.error('Python assertions are required for scoring')
    if not re.fullmatch('[a-z0-9-]+',args.name) or args.rounds<1 or args.jobs<1:
        parser.error('choose a lowercase run name and positive jobs and rounds')
    (HERE/'runs').mkdir(exist_ok=True)
    out=HERE/'runs'/(args.name+'.json')
    if out.exists():
        raise SystemExit('choose an unused run name')
    def digest(path):
        return hashlib.sha256(path.read_bytes()).hexdigest()
    results=dict(suite=args.suite,sha=digest(CLI),runs=[],started=datetime.now(timezone.utc).isoformat(),
                 trace=args.trace,native_wait=args.native_wait,encoding="o200k_base" if args.tokens else None,
                 harness={p:digest(HERE/p) for p in ['bench.py','sites.py','dynamic.py','playwright.mjs','tokenize.cjs']})
    if any(m.startswith('prior') for m in args.modes):
        if not args.baseline:
            parser.error('prior requires --baseline')
        tmp = tempfile.TemporaryDirectory(prefix='que-compare-')
        baseline = Path(tmp.name)/'que'
        with tarfile.open(args.baseline) as tar:
            baseline.write_bytes(tar.extractfile('bin/que').read())
        baseline.chmod(0o700)
        results.update(baseline=args.baseline.name,baseline_sha=digest(baseline))
    if any(m.startswith('pw') for m in args.modes):
        results['playwright']=json.loads((HERE.parent/'node_modules/playwright/package.json').read_text())['version']
    online=args.suite in ('live','dynamic')
    if online:
        sites=SITES if args.suite=='live' else DYNAMIC
        items=list(sites.items())
        results['sites']=sites
    else:
        server=await asyncio.start_server(fixture,'127.0.0.1',0)
        base='http://127.0.0.1:'+str(server.sockets[0].getsockname()[1])
        items=[(args.suite,base+'/'+args.suite+'/'+str(i)) for i in range(args.jobs)]
    modes=args.modes
    for r in range(args.rounds):
        shift=r%len(modes)
        for mode in modes[shift:]+modes[:shift]:
            kind,count,*opt=mode.split(':')
            if kind not in ('shared','separate','pw','pw-ax','prior','prior-shared') or not 1<=int(count)<=16:
                parser.error('unknown mode or worker count')
            if digest(CLI)!=results['sha']:
                raise RuntimeError("Que executable changed between rounds")
            load=os.getloadavg()
            executable = baseline if kind.startswith('prior') else CLI
            vals=await round_run(kind,int(count),items,' '.join(opt),args.trace,args.tokens,executable,args.native_wait)
            if digest(CLI)!=results['sha']:
                raise RuntimeError("Que executable changed during run")
            vals['host_load_1m']=round(load[0],2)
            vals['round']=r
            results['runs'].append(vals)
            out.write_text(json.dumps(results,indent=1)+'\n')
            errors=[(x['case'],x['error']) for x in vals['tasks'] if not x['ok']]
            print(mode,'round',r,'passed',len(items)-len(errors),'/',len(items),'boot',vals['boot'],'wall',vals['wall'],'RSS',vals['rss_mib'],errors[:4],flush=True)
            if online and (r+1<args.rounds or mode!=modes[(shift-1)%len(modes)]):
                await asyncio.sleep(2)
    if 'baseline_sha' in results:
        tmp.cleanup()
    if not online:
        server.close()
        await server.wait_closed()


if __name__=='__main__':
    asyncio.run(main())
