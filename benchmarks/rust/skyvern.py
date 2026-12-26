"""Render the same fixed browser actions through Skyvern's Python binding.

One JSON request per terminal call. Locator objects and browser state stay
in this process. Only loopback navigation and a fixed set of operations
are allowed. Run as a script in an environment with Rustwright installed.
"""
import hashlib
import json
import os
from pathlib import Path
import re
import sys

from rustwright import _rustwright, backend_marker
from rustwright.sync_api import sync_playwright


def identify():
    marker = backend_marker()
    if marker['python_playwright_driver'] or marker['transport'] != 'raw-cdp':
        raise RuntimeError('The comparison requires native Rustwright')
    digest = hashlib.sha256(Path(_rustwright.__file__).read_bytes()).hexdigest()
    return {'engine': 'rustwright', 'version': marker['version'],
            'transport': marker['transport'], 'native': digest}


def locate(page, path):
    target = page
    for op, value, *args in path:
        opts = (args and args[0]) or {}
        if op == 'selector':
            target = target.locator(value)
        elif op == 'role':
            target = target.get_by_role(value, **{k: opts[k] for k in ('name', 'exact') if k in opts})
        elif op == 'text':
            target = target.get_by_text(value, exact=opts.get('exact', False))
        elif op == 'title':
            target = target.get_by_title(value)
        elif op == 'frame':
            target = target.frame_locator(value)
        elif op == 'nth':
            target = target.nth(value)
        elif op == 'has':
            target = target.filter(has=locate(page, value))
        elif op == 'contains':
            target = target.filter(has_text=value)
        elif op == 'and':
            target = target.and_(locate(page, value))
        else:
            raise ValueError('Unknown locator')
    return target


def execute(page, request):
    op, args = request['op'], request['args']
    if op == 'goto':
        match = re.match(r'^http://127\.0\.0\.1:([0-9]+)/', args[0])
        if not match or not 1 <= int(match[1]) <= 65535:
            raise ValueError('Expected loopback fixture')
        opts = args[1] if len(args) > 1 else {}
        page.goto(args[0], wait_until='load', timeout=opts.get('timeout', 5000))
        return None
    if op == 'press':
        return page.keyboard.press(args[0])
    if op == 'move':
        return page.mouse.move(*args)
    if op == 'wheel':
        return page.mouse.wheel(*args)
    if op == 'waitForMotion':
        page.wait_for_function(
            "() => !document.getAnimations().some(a=>a.pending || a.playState==='running')")
        return None
    target = locate(page, request['path'])
    opt = args[0] if args and isinstance(args[0], dict) else {}
    if op == 'click':
        return target.click(button=opt.get('button', 'left'))
    if op == 'clickVisiblePoint':
        # Optional sensitivity run only. Check the actual topmost element
        # instead of forcing a click through an occluder. The locator still
        # performs its own actionability check at the chosen position.
        position = target.evaluate("""element => {
            const {left, top, width, height} = element.getBoundingClientRect()
            for (const [u,v] of [[.5,.5],[.2,.2],[.8,.2],[.2,.8],[.8,.8]]) {
                const x=width*u, y=height*v
                if(element.contains(document.elementFromPoint(left+x,top+y)))
                    return {center:u===.5 && v===.5,x:x-element.clientLeft,y:y-element.clientTop}
            }
            return null
        }""")
        if position is None:
            raise RuntimeError('No available click point')
        if position.pop('center') and not opt.get('explicitCenter', False):
            return target.click()
        return target.click(position=position)
    if op == 'check':
        return target.check()
    if op == 'focus':
        return target.focus()
    if op == 'fill':
        return target.fill(args[0])
    if op == 'selectOption':
        target.select_option(label=opt['label'])
        return None
    if op == 'waitFor':
        return target.wait_for(**{k: opt[k] for k in ('state', 'timeout') if k in opt})
    if op == 'isVisible':
        return target.is_visible()
    if op == 'innerText':
        return target.inner_text()
    if op == 'ariaSnapshot':
        return target.aria_snapshot()
    raise ValueError('Unknown operation')


def run():
    meta = identify()
    if sys.argv[1:] == ['--identify']:
        print(json.dumps(meta))
        return
    shell = Path(os.environ['CHROMIUM_PATH'])
    if shell.name != 'isolated-shell.sh' or not shell.is_absolute():
        raise ValueError('Use the isolated headless shell')
    with sync_playwright() as driver:
        browser = driver.chromium.launch(headless=True, executable_path=str(shell))
        try:
            context = browser.new_context(viewport={'width':1280, 'height':720}, accept_downloads=False)
            page = context.new_page()
            page.set_default_timeout(1600)
            print('ready', flush=True)
            for line in sys.stdin:
                request = json.loads(line)
                result = {'id': request['id']}
                try:
                    result['result'] = execute(page, request)
                except Exception as exc:
                    result['error'] = f"{request['op']} {type(exc).__name__} {str(exc)[:320]}"
                print(json.dumps(result), flush=True)
        finally:
            browser.close()


if __name__ == '__main__':
    run()
