"""Recompute the offline report from the public CSV files with no browser."""
from base64 import b64encode
from collections import defaultdict
import csv
from hashlib import sha256
from itertools import product
import json
from math import ceil
from pathlib import Path
import re
from statistics import median

from export import ARMS, FIXTURES, PROBES, SEEDS, WORKFLOWS, modes, require

ROOT = Path(__file__).resolve().parent.parent
LABELS = dict(zip(FIXTURES, ('MiniWoB++', 'Dynamic UI', 'Holdout seeds', 'WebGames',
                             'Frame portal', 'Frame stress')))


def rows(study, folder=''):
    with (ROOT / 'published' / folder / ('rustwright-' + study + '.csv')).open(encoding='utf8') as f:
        yield from csv.DictReader(f)


def summarize(pairs):
    passed = [(a, b) for a, b in pairs if a['pass'] == b['pass'] == '1']
    times = [sorted(float(pair[i]['ms']) for pair in passed) for i in range(2)]
    counts = [sum(int(pair[i]['pass']) for pair in pairs) for i in range(2)]
    tokens = [sum(int(pair[i]['tokens']) for pair in passed) for i in range(2)]
    return [len(pairs), *counts, len(passed),
            *[round(sum(v), 3) for v in times], *tokens,
            *[round(median(v), 3) if v else None for v in times],
            *[v[ceil(.95 * len(v)) - 1] if v else None for v in times]]


def check_scripts(data, folder=''):
    # The release check has a single repetition per script. Its
    # guarded run keeps the default center click whenever that is clear.
    profiles = {'default1', 'guarded1'} if folder else {'default1', 'default2', 'guarded1', 'guarded2'}
    trials = defaultdict(dict)
    for r in rows('corpus', folder):
        suite, name, seed = r['suite'], r['task'], int(r['seed_or_round'])
        require(name in FIXTURES[suite].split() and seed in SEEDS[suite], 'Invalid fixture')
        require((r['eligible'] == '0') == (name == 'scroll-diagonal'), 'Eligibility error')
        profile = r['profile'] + r['run']
        require(profile in profiles, 'Unknown run')
        explicit = not folder and profile == 'guarded1'
        require(r['explicit_center'] == str(int(explicit)), 'Wrong script')
        key = profile, suite, name, seed
        require(r['driver'] not in trials[key], 'Duplicate attempt')
        trials[key][r['driver']] = r
    require(len(trials) == len(profiles) * 633, 'Missing trials')
    require(set(data) == {p + '-' + m for p in profiles for m in ('direct', 'scoped', 'full')},
            'Missing report selections')
    for (profile, suite, _, _), group in trials.items():
        expected = {'que' if m == 'v2' else 'rustwright-' + m for m in modes(suite)}
        require(set(group) == expected, 'Missing or unexpected driver')
    for selected, result in data.items():
        profile, mode = selected.split('-')
        driver = 'rustwright-' + mode
        total, suites, tasks = [], defaultdict(list), defaultdict(list)
        for (p, s, t, _), group in trials.items():
            if p == profile and driver in group and group[driver]['eligible'] == '1':
                pair = group['que'], group[driver]
                total.append(pair)
                suites[LABELS[s]].append(pair)
                tasks[LABELS[s], t].append(pair)
        require(summarize(total) == result['total'], 'Totals differ for ' + selected)
        require({s: summarize(v) for s, v in suites.items()} ==
                {s: v for s, *v in result['suites']}, 'Suite data mismatch')
        require({k: summarize(v) for k, v in tasks.items()} ==
                {(s, t): v for s, t, *v in result['tasks']}, 'Task data mismatch')


def check_workflows(html, folder=''):
    seen = set(product(WORKFLOWS, range(1, 25), ARMS))
    totals = defaultdict(lambda: defaultdict(float))
    for r in rows('workflows', folder):
        arm = r['driver']
        seen.remove((r['task'], int(r['round']), arm))
        require(r['passed'] == '1', 'Missing workflow receipt')
        require(int(r['inputs']) == (5 if r['task'] == 'alerts' else 7), 'Wrong input count')
        for k in ('tokens', 'calls', 'ms', 'first_tokens', 'patched_tokens'):
            totals[arm][k] += float(r[k] or 0)
    require(not seen, 'Incomplete workflow study')
    for arm, v in totals.items():
        for expected in (f"{v['ms']/1000:.2f} s", f"{v['tokens']:,.0f}", str(int(v['calls']))):
            require(expected in html, 'Missing workflow total for ' + arm)
        if arm == 'que-batch':
            continue
        require(f"{v['first_tokens']:,.0f}" in html, 'Incorrect initial count')
        require(f"{v['tokens']-v['first_tokens']:,.0f}" in html, 'Incorrect subsequent count')
    require(f"{totals['rustwright']['patched_tokens']:,.0f}" in html, 'Missing patch estimate')
    if folder:
        expected = []
        for arm, label in zip(ARMS, ('Que', 'Que · grouped edits', 'Rustwright MCP')):
            v = totals[arm]
            expected.append([label, '72/72', f"{v['ms']/1000:.2f} s",
                             f"{v['tokens']:,.0f}", f"{v['calls']:.0f}"])
        verify_table(html, 'latest-workflows', expected)


def check_interruptions(folder=''):
    seen = set(product(PROBES, range(1, 9), ('que', 'rustwright')))
    for r in rows('interruptions', folder):
        kind = r['task']
        seen.remove((kind, int(r['round']), r['driver']))
        que = r['driver'] == 'que'
        events = {'quiet': 'first second', 'late': 'first second shown', 'watched': 'first shown',
                  'dialog': 'first', 'panel': 'first' if que else 'first second',
                  'replacement': 'first' if que else 'first replacement'}
        require(r['events'] == events[kind], 'Unexpected input sequence')
        review = kind in ('panel', 'watched') or (que and kind == 'dialog')
        require(int(r['review_returned']) == int(review), 'Unexpected review feedback')
        if que:
            pause = kind not in ('quiet', 'late')
            require(r['status'] == ('PAUSE' if pause else 'DONE'), 'Unexpected Que status')
            require(int(r['sent']) == 2 - int(pause) and int(r['remaining']) == int(pause),
                    'Input delivery counters disagree with the page')
        else:
            require(r['status'] == ('tool error' if kind == 'dialog' else 'returned'),
                    'Unexpected Rustwright status')
    require(not seen, 'Incomplete interruption study')


def check_tables():
    expected = {'que': (42966, 78729), 'que-tables': (31410, 67173),
                'rustwright': (36831, 320911)}
    remaining = set(product(('1', '2'), WORKFLOWS, range(1, 25), expected))
    pairs = defaultdict(dict)
    totals = defaultdict(lambda: [0, 0])
    for row in rows('tables'):
        key = row['run'], row['task'], int(row['round'])
        arm = row['driver']
        remaining.remove((*key, arm))
        require(row['passed'] == '1', 'Missing receipt')
        first, tokens = int(row['first_tokens']), int(row['tokens'])
        totals[row['run'], arm][0] += first
        totals[row['run'], arm][1] += tokens
        pairs[key][arm] = row['calls'], row['inputs'], tokens - first
    require(not remaining, 'Missing table variant')
    for (_, arm), value in totals.items():
        require(tuple(value) == expected[arm], 'Table tokens disagree with the report')
    for pair in pairs.values():
        require(pair['que'] == pair['que-tables'], 'Calls, inputs or later tokens changed')


def check_workers(html):
    drivers = ('que', 'rustwright')
    phases = ('edit_us', 'review_us', 'approve_us', 'receipt_us')
    counts = (1, 4, 8, 16)
    for study in ('parallel', 'split'):
        expected = {(p, n, d, e, i, j) for p in range(1, 5) for n in counts
                    for d in (0, 24) for e in drivers for i in range(n) for j in range(1, 33)}
        durations = defaultdict(dict)
        samples = defaultdict(list)
        per_call = defaultdict(list)
        for r in rows(study):
            engine = r['engine']
            p, n, d, i, j, order, latency, wall = (
                int(r[k]) for k in ('pair', 'workers', 'delay_ms', 'worker', 'job',
                                    'position', 'latency_us', 'elapsed_us'))
            expected.remove((p, n, d, engine, i, j))
            require(order == 1 + (engine != drivers[(p - 1) % 2]), 'Incorrect arm order')
            key = d, n, engine
            require(0 < latency <= wall and durations[key].setdefault(p, wall) == wall,
                    'Inconsistent job timings')
            samples[key].append(latency)
            if study == 'split':
                parts = [int(r[k]) for k in phases]
                require(min(parts) > 0 and sum(parts) <= latency + 2, 'Invalid call durations')
                per_call[key].append(parts)

        require(not expected, 'Incomplete parallel comparison')
        totals, calls = [], []
        for d, n in product((0, 24), counts):
            metrics, steps = [], []
            for engine in drivers:
                key = d, n, engine
                us = sorted(samples[key])
                rate = 1e6 * len(us) / sum(durations[key].values())
                metrics.append((rate, median(us) / 1000, us[ceil(.95 * len(us)) - 1] / 1000))
                steps.append([median(xs) / 1000 for xs in zip(*per_call[key])])
            label = f"{n} · {'24 ms' if d else 'immediate'}"
            q, rw = metrics
            totals.append([label, f'{128*n:,}', f'{q[0]:,.1f} / {rw[0]:,.1f}',
                           f'{q[0]/rw[0]:.2f}×', f'{q[1]:.2f} / {rw[1]:.2f}',
                           f'{q[2]:.2f} / {rw[2]:.2f}'])
            calls.append([label, *[f'{a:.2f} / {b:.2f}' for a, b in zip(*steps)]])
        verify_table(html, 'workers-main' if study == 'parallel' else 'workers-split', totals)
        if study == 'split':
            verify_table(html, 'workers-stages', calls)


def verify_table(html, name, expected):
    body, = re.findall(r'<table id="' + name + r'">.*?<tbody>(.*?)</tbody>', html, re.S)
    actual = [[re.sub('<[^>]+>', '', v) for v in re.findall(r'<t[hd][^>]*>(.*?)</t[hd]>', row)]
              for row in re.findall(r'<tr[^>]*>(.*?)</tr>', body)]
    require(actual == expected, 'Incorrect table ' + name)


def check_release(html, data, folder):
    check_scripts(data, folder)
    check_workflows(html, folder)
    check_interruptions(folder)
    expected = []
    for profile, label in [('default1', 'Original locators'), ('guarded1', 'Tuned locators')]:
        n, q, rw, matched, qms, rms, qt, rt, *_ = data[profile + '-direct']['total']
        expected.append([label, f'{q}/{n} / {rw}/{n}', str(matched),
                         f'{qms/1000:.2f} s / {rms/1000:.2f} s', f'{qt:,} / {rt:,}'])
    verify_table(html, 'latest-scripts', expected)


def main():
    html = (ROOT / 'que-vs-rustwright.html').read_text(encoding='utf8')
    script, = re.findall(r'<script>([\s\S]+?)</script>', html)
    digest = b64encode(sha256(script.encode()).digest()).decode()
    require("'sha256-" + digest + "'" in html, 'Script hash mismatch')
    data = json.JSONDecoder().raw_decode(script.removeprefix('const data='))[0]
    release = 'd7d120f'
    prefix = release + '.'
    more, = re.findall(r'<section id="repeat">(.*?)</section>', html, re.S)
    base = html.replace(more, '')
    check_scripts({k: v for k, v in data.items() if not k.startswith(prefix)})
    extra = {k.removeprefix(prefix): v for k, v in data.items() if k.startswith(prefix)}
    check_release(more, extra, release)
    check_workflows(base)
    check_interruptions()
    check_tables()
    check_workers(html)
    print('Verified 18 script comparisons, 432 workflows, 192 form probes, 432 table trials '
          'and 29,696 parallel transactions.')


if __name__ == '__main__':
    main()
