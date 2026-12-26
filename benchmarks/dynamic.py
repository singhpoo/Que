"""Public widgets only. No save, submit, login or persistent profile."""
import asyncio
import json
import time

# Recheck reads on dynamic sites. Never repeat a dispatched input.
async def match(t, spec, *, absent=False, timeout=3):
    deadline = time.monotonic() + timeout
    while True:
        command = 'find ' + spec
        if t.native_wait:
            left = max(0, int(1000*(deadline-time.monotonic())))
            command += (' gone ' if absent else ' wait ') + str(left)
        result = await t.query(command)
        matched = result['count']==0 if absent else bool(result['hits'])
        if matched:
            return result
        if time.monotonic() >= deadline:
            raise AssertionError('missing condition for '+spec)
        if not t.native_wait:
            await asyncio.sleep(.05)


async def click(t, spec):
    for _ in range(4):
        hit = (await match(t, spec))['hits'][0]
        r = await t.send('click ' + str(hit['id']))
        if r['status'] == 'DONE':
            return hit['id']
        if r['status'] == 'PAUSE' and r['reason'] == 'new_ui':
            await t.act('cancel')
            if r['dispatched'] is True and r['remaining'] == 0:
                return hit['id']
            if r['dispatched'] is False and r['remaining'] == 1:
                # Only a preflight interruption. Re-resolve the exact
                # control from the current UI before deciding to click.
                continue
        raise AssertionError('click '+str(r.get('reason')))
    raise AssertionError('unstable preflight')


async def run(t):
    name = t.case
    if name in ('jquery', 'nested'):
        suffix = '/default.html' if name == 'jquery' else '/frame_middle'
        frames = json.loads((await t.act('frames ending '+suffix))[7:])
        assert len(frames)==1 and frames[0]['url'].endswith(suffix)
        if name == 'nested':
            assert frames[0]['parent']>0
        await t.act('frame '+str(frames[0]['frame']))
        try:
            if name == 'jquery':
                ref = await click(t,'role tab name "Section 2"')
                data = await t.query('get '+str(ref))
                assert data['selected']=='true' and data['expanded']=='true'
            else:
                assert (await match(t,'text MIDDLE'))['count']==1
        finally:
            if t.held:
                await t.act('cancel')
            await t.act('frame main')
    elif name == 'reveal':
        assert (await t.query('find role textbox'))['count']==0
        await click(t,'role button name "Reveal a new input"')
        found = await match(t,'role textbox')
        assert found['count']==1
        field = str(found['hits'][0]['id'])
        await t.act('fill '+field+' Temporary')
        assert (await t.query('get '+field))['value']=='Temporary'
    elif name == 'mui':
        ref = await click(t,'role button name "Accordion 1" nth 0')
        assert (await t.query('get '+str(ref)))['expanded']=='true'
    else:
        button, title = {
            'dialog': ('Add Delivery Address','Add Delivery Address'),
            'bootstrap': ('Launch demo modal','Modal title'),
            'radix': ('Edit profile','Edit profile'),
        }[name]
        await click(t,'role button name "'+button+'" nth 0')
        spec = 'role dialog name "'+title+'"'
        found = await match(t,spec)
        assert found['count']==1
        inside = 'within '+str(found['hits'][0]['id'])+' '
        if name=='dialog':
            assert (await match(t,inside+'role textbox'))['count']>=4
            await click(t,inside+'role button name Cancel')
        elif name=='bootstrap':
            assert (await match(t,inside+'role button name "Save changes"'))['count']==1
            await click(t,inside+'role button name Close nth 1')
        else:
            assert (await match(t,inside+'role textbox name Username'))['count']==1
            await t.act('press Escape',True)
        await match(t,spec,absent=True)
