"""Run python3 examples/parallel_orders.py with CHROMIUM_PATH set."""
import asyncio
import json
from pathlib import Path
import sys

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from que import AsyncBrowser

PAGE = json.dumps((ROOT / 'examples/order.html').as_uri())


async def order(browser, worker, approve):
    first = await browser.run(worker, 'open ' + PAGE + ';expect status "Draft A17"')
    assert first['status'] == 'DONE', first
    change = await browser.run(worker,
        'click Review;check Verified;click Confirm;expect status "Approved A17"')
    assert change['status'] == 'PAUSE' and change['reason'] == 'new_ui', change
    assert change['dispatched'] and change['remaining'] == 3, change
    # Inspect the revealed panel before allowing the held steps to run.
    panel = await browser.run(worker, 'find role panel name "Order review"')
    hits = json.loads(next(l[6:] for l in panel['text'].splitlines() if l.startswith('QUERY ')))
    assert hits['count'] == 1 and panel['reason'] == 'held', panel
    decision = await browser.run(worker, 'resume' if approve else 'cancel')
    assert decision['status'] == 'DONE', decision
    receipt = 'Approved A17' if approve else 'Draft A17'
    verified = await browser.run(worker, 'expect status "' + receipt + '"')
    assert verified['status'] == 'DONE', verified
    return receipt


async def main():
    async with AsyncBrowser(2, offline=True, strict=True) as browser:
        outcomes = await asyncio.gather(order(browser, 0, True), order(browser, 1, False))
        for worker, result in enumerate(outcomes):
            print(f'Worker {worker} finished with {result}')


if __name__ == '__main__':
    asyncio.run(main())
