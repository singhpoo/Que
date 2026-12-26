"""Concurrent cross-site frame checks using fresh loopback-only resources."""
import asyncio
import json
import sys
import unittest

import native

sys.path.insert(0,str(native.ROOT))
from que import AsyncBrowser


class RemoteFrames(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.events=[]
        server=await asyncio.start_server(self.handle,'127.0.0.1',0)
        self.port=server.sockets[0].getsockname()[1]
        self.main='http://127.0.0.1:'+str(self.port)
        self.remote='http://localhost:'+str(self.port)
        self.server = server
        self.addAsyncCleanup(self.close_server)

    async def close_server(self):
        self.server.close()
        await self.server.wait_closed()

    async def handle(self, reader, writer):
        try:
            path=(await reader.readuntil(b'\r\n\r\n')).split()[1].decode()
            if path.startswith('/receipt/'):
                self.events.append(path)
                body='saved'
            elif path.count('/')==3:
                _,case,worker,page=path.split('/')
                body=self.fixture(case,worker,page)
            else:
                body=''
            writer.write(b'HTTP/1.1 200 OK\r\nCache-Control: no-store\r\nContent-Type: text/html\r\n'
                         b'Connection: close\r\n\r\n'+body.encode())
            await writer.drain()
        except (asyncio.IncompleteReadError,ConnectionError):
            pass
        finally:
            writer.close()

    def fixture(self,case,w,page):
        style="""<!doctype html><style>
            body{margin:20px} iframe{width:490px;height:225px;border:5px solid blue}
            button,input{margin:5px} .cover{position:fixed;inset:0;background:orange;z-index:9}
            </style>"""
        base=f'/{case}/{w}/'
        def mask(kind):
            return '<div class=cover>Busy</div>' if case==kind else ''
        if page=='shell':
            transform='rotate(5deg)' if case=='rotate' else 'translate(16px,12px) scale(.81,.78)'
            return style+f"""<h1>Tenant {w}</h1><output id=msg>Draft</output>
              <iframe name="shell{w}" style="width:700px;height:370px;transform-origin:0 0;
                transform:{transform}" src="{self.remote+base}wrapper"></iframe>
              {mask('outer')}
              <aside id=panel hidden><button>Review {w}</button></aside>
              <script>onmessage=e=>{{
                if(e.data==='review') {{ panel.hidden=false;return }}
                if(e.data==='message') {{ msg.textContent='Updated {w}';return }}
                msg.textContent=e.data
                fetch('/receipt/{w}/'+e.data)
              }}</script>"""
        if page=='wrapper':
            origin=self.main if case=='twice' else self.remote
            return style+f"""<div style="margin:25px"><iframe name="edit{w}"
                src="{origin+base}editor"></iframe></div>{mask('inner')}"""
        return style+f"""<input id=field aria-label=Policy>
            <button onclick="top.postMessage('Saved-{w}-'+field.value,'*')">Save</button>
            <button onclick="top.postMessage('review','*')">Review</button>
            <button onclick="top.postMessage('message','*')">Notify</button>
            <button onclick="top.postMessage('wrong','*')">Delete</button>"""

    async def enter(self,b,w,case):
        first=await b.run(w, f'open {self.main}/{case}/{w}/shell')
        self.assertEqual(first['status'],'DONE',first)
        self.assertIn(f'Tenant {w}',first['text'])
        listing=await b.run(w,'frames ending "/editor"')
        frames=json.loads(listing['text'][7:])
        self.assertEqual([f['name'] for f in frames],['edit'+str(w)])
        self.assertGreater(frames[0]['parent'],0)
        state=await b.run(w,'frame '+str(frames[0]['frame']))
        self.assertIn('textbox:Policy',state['text'])
        return frames[0]['frame']

    async def test_four_workers_nested_and_scaled_cross_site_receipts(self):
        async with AsyncBrowser(4,strict=True) as b:
            async def work(w):
                for i,case in enumerate(['same','twice','same','twice']):
                    await self.enter(b,w,case)
                    code=f'R{w}a{i}'
                    result=await b.run(w,'fill Policy '+code+';click Save')
                    self.assertEqual(result['status'],'DONE',result)
                    await b.run(w,'frame main')
                    receipt=await b.run(w,f'expect status Saved-{w}-{code}')
                    self.assertEqual(receipt['status'],'DONE',receipt)
            await asyncio.gather(*(work(i) for i in range(4)))
        self.assertCountEqual(self.events,
            [f'/receipt/{w}/Saved-{w}-R{w}a{i}' for w in range(4) for i in range(4)])

    async def test_outer_and_inner_masks_and_rotation_block_pointer_and_fill(self):
        async with AsyncBrowser(3) as b:
            async def work(w,case):
                await self.enter(b,w,case)
                for op in ('click Save','fill Policy draft'):
                    result=await b.run(w,op)
                    self.assertEqual((result.get('reason'),result.get('dispatched')),
                                     ('occluded',False),result)
                    await b.run(w,'cancel')
                self.assertIn('"value":""',(await b.run(w,'get Policy'))['text'])
                await b.run(w,'frame main')
                self.assertIn('status:Draft',(await b.run(w,'full'))['text'])
            await asyncio.gather(*(work(i,c) for i,c in enumerate(('outer','inner','rotate'))))
        self.assertEqual(self.events,[])

    async def test_parent_panel_blocks_second_child_click_and_rebases_on_return(self):
        async with AsyncBrowser(4,strict=True) as b:
            async def work(w):
                await self.enter(b,w,'twice' if w%2 else 'same')
                change=await b.run(w,'click Review;click Delete')
                self.assertEqual((change.get('reason'),change.get('remaining'),change.get('inputs')),
                                 ('new_ui',1,1),change)
                preview=next(json.loads(l[5:]) for l in change['text'].splitlines() if l.startswith('MAIN '))
                self.assertIn(f'button:Review {w}',preview)
                await b.run(w,'cancel')
                delta=await b.run(w,'frame main')
                self.assertIn(f'button:Review {w}',delta['text'])
                self.assertNotIn('heading:Tenant',delta['text'])
                self.assertIn('status:Draft',(await b.run(w,'full'))['text'])
            await asyncio.gather(*(work(i) for i in range(4)))
        self.assertEqual(self.events,[])

    async def test_status_change_preserved_at_frame_switch(self):
        async with AsyncBrowser(1) as b:
            await self.enter(b,0,'same')
            result=await b.run(0,'click Notify;wait 60')
            self.assertEqual(result['status'],'DONE',result)
            main=await b.run(0,'frame main')
            self.assertIn('status:Updated 0',main['text'])
            self.assertNotIn('heading:Tenant',main['text'])
            self.assertNotIn('Updated 0',(await b.run(0,'observe'))['text'])


if __name__=='__main__':
    unittest.main()
