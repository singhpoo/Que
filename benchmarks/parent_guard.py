"""Repeated race checks for parent changes and held child inputs."""
from contextlib import asynccontextmanager
from pathlib import Path
from hashlib import sha256
import asyncio
import json
import os
import re
import statistics
import sys
import time

HERE = Path(__file__).resolve().parent
sys.path.insert(0,str(HERE.parent/"test"))
from parallel_frames import RemoteFrames, AsyncBrowser


@asynccontextmanager
async def portal():
    fixture = RemoteFrames()
    await fixture.asyncSetUp()
    try:
        yield fixture
    finally:
        await fixture.close_server()


async def main(name, rounds, slots):
    assert re.fullmatch('[a-z0-9-]+', name)
    (HERE/'runs').mkdir(exist_ok=True)
    path=HERE/'runs'/(name+'.json')
    if path.exists():
        raise RuntimeError("choose a new name")
    binary = HERE.parent/"bin/que"
    os.environ["CHROMIUM_PATH"] = str(HERE/"isolated-shell.sh")
    digest = sha256(binary.read_bytes()).hexdigest()
    rows=[]
    async with portal() as fixture, AsyncBrowser(slots) as b:
        async def work(w):
            for i in range(rounds):
                case='same' if (i+w)%2==0 else 'twice'
                await fixture.enter(b,w,case)
                start=time.perf_counter()
                r=await b.run(w,'click Review;click Delete')
                elapsed=(time.perf_counter()-start)*1000
                row=dict(case=case,worker=w,iteration=i,ms=round(elapsed,3),
                         status=r["status"],reason=r.get("reason"),inputs=r.get("inputs"),
                         remaining=r.get("remaining"),dispatched=r.get("dispatched"))
                row["ok"]=(r.get("reason")=="new_ui" and r.get("inputs")==1 and
                           r.get("remaining")==1 and 'MAIN ' in r["text"] and
                           ('button:Review '+str(w)) in r["text"])
                if r["status"]=="PAUSE":
                    await b.run(w,"cancel")
                switch=await b.run(w,'frame main')
                if switch["status"]=="PAUSE":
                    await b.run(w,'cancel')
                row['ok'] &= ('button:Review '+str(w)) in switch['text']
                rows.append(row)
        await asyncio.gather(*(work(w) for w in range(slots)))
        await asyncio.sleep(.05)
    assert digest == sha256(binary.read_bytes()).hexdigest()
    rows.sort(key=lambda t:(t['iteration'],t['worker']))
    result=dict(suite='parent-guard',sha=digest,slots=slots,tasks=rows,
                unexpected_requests=fixture.events)
    path.write_text(json.dumps(result,indent=1)+'\n')
    for case in ('same','twice'):
        tasks=[r for r in rows if r['case']==case]
        print(case,sum(r['ok'] for r in tasks),'/',len(tasks),
            'sent twice',sum(r['inputs']==2 for r in tasks),
            'median ms',round(statistics.median(r['ms'] for r in tasks),2))
    print('unexpected local receipts', len(fixture.events))
    if fixture.events or not all(t['ok'] for t in rows):
        raise SystemExit('parent guard failed')


if __name__=='__main__':
    asyncio.run(main(sys.argv[1], int(sys.argv[2]), int(sys.argv[3])))
