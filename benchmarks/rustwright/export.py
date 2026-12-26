"""Export only trial numbers, known fixture labels, and measurements.

The original runner output can contain text from the browser. Never copy it
to the publication directory. This program validates every input before
creating output files. It accepts complete runs from the documented suites.
"""
import argparse
import csv
from hashlib import sha256
from itertools import product
import json
from math import isfinite
from pathlib import Path


FIXTURES = {
    'mini': """choose-date-easy choose-list click-button click-button-sequence
        click-checkboxes click-dialog-2 click-option click-tab-2-hard enter-password
        enter-text-2 focus-text-2 login-user login-user-popup read-table search-engine
        simple-arithmetic""",
    'stress': """approval-blades approval-wrapped covered-button embedded-check
        enabled-later guided-cover ledger moving-button shadow-settings""",
    'holdout': 'approval-blades covered-button moving-button',
    'webgames': """click-cubed click-cubed-easy click-cubed-hard date dateeasy datehard
        iframe-nest iframe-nest-easy iframe-nest-hard key-combo key-combo-easy key-combo-hard
        right-click right-click-easy right-click-hard scroll-diagonal scroll-diagonal-easy
        scroll-diagonal-hard scroll-horizontal scroll-horizontal-easy scroll-horizontal-hard
        scroll-vertical scroll-vertical-easy scroll-vertical-hard text-mirror text-mirror-easy
        text-mirror-hard""",
    'iframe': """cross-site cross-site-review late-blade reload-child remote-nested
        remote-scaled remote-wrapper replace-blade same-site-port sandbox scaled scaled-chain
        scroll-container shadow-owner sibling-review siblings temporary-mask three-blades""",
    'iframe-stress': 'cross-site cross-site-review remote-nested remote-scaled remote-wrapper sandbox',
}
SEEDS = {
    'mini': [17, 42, 93, 101, 218, 333, 467, 569, 680, 771, 888, 979],
    'holdout': range(1200, 1224),
    'webgames': range(3),
    'iframe': [17, 42, 93, 218, 333, 680],
    'iframe-stress': range(1200, 1212),
}
SEEDS['stress'] = SEEDS['mini']
ARMS = ('que', 'que-batch', 'rustwright')
WORKFLOWS = ('alerts', 'dispatch', 'fares')
PROBES = ('quiet', 'panel', 'dialog', 'replacement', 'late', 'watched')
EVENTS = {'first', 'second', 'replacement', 'shown'}


def require(ok, description):
    if not ok:
        raise ValueError(description)


def number(value, integral=False):
    require(type(value) in (int, float) and isfinite(value) and value >= 0, 'Invalid metric')
    if integral:
        require(type(value) is int, 'Non-integer count')
    return value if integral else round(value, 3)


def bit(value):
    require(type(value) is bool, 'Expected a true or false result')
    return int(value)


def modes(suite):
    if suite.startswith('iframe'):
        return ['v2', 'direct']
    if suite == 'webgames':
        return ['v2', 'direct', 'full']
    return ['v2', 'direct', 'scoped', 'full']


def corpus(path, run, guarded, common, base_pages):
    manifest = json.loads((path / 'manifest.json').read_bytes())
    require(manifest['engine']['engine'] == 'rustwright'
            and manifest['engine']['transport'] == 'raw-cdp', 'Wrong backend')
    require(manifest['builds']['rust'] == manifest['engine']['native'], 'Binding mismatch')
    require(not manifest['smoke'] and not manifest['motion']
            and manifest.get('guarded', False) is guarded, 'Wrong corpus profile')
    same_build(common, manifest['builds'], ['que', 'shell', 'rust'])
    same_build(common, manifest, ['original', 'version', 'node'])
    for suite, labels in FIXTURES.items():
        raw = (path / (suite + '.json')).read_bytes()
        require(sha256(raw).hexdigest() == manifest['files'][suite], 'Suite digest mismatch')
        result = json.loads(raw)
        require(result['sha'] == common['que'] and result['version'] == common['version'],
                'Suite build mismatch')
        same_build(common, result, ['browser'])
        expected = set(product(labels.split(), SEEDS[suite], modes(suite)))
        for row in result['rows']:
            task = row.get('task', row.get('name', row.get('path')))
            seed = number(row.get('seed', row.get('round')), True)
            key = task, seed, row['mode']
            require(key in expected, 'Unexpected or duplicate trial')
            expected.remove(key)
            if suite in ('mini', 'stress', 'holdout'):
                initial = row['initial']
                require(initial and initial == base_pages.setdefault((suite, task, seed), initial),
                        'Page mismatch across drivers or runs')
            eligible = task != 'scroll-diagonal'
            require(row.get('eligible', True) is eligible, 'Unexpected eligibility decision')
            if not eligible:
                require(row['revealed'] is True and row['recorded'] is False and not row['pass'],
                        'Revisit the unscored scroll exclusion')
            if suite.startswith('iframe'):
                passed = not row.get('error') and row['events'] == ['save-RG' + str(seed)]
                require(row['pass'] is passed, 'Frame event mismatch')
            yield {
                'profile': 'guarded' if guarded else 'default',
                'explicit_center': int(guarded and manifest.get('explicitCenter', True)),
                'run': run, 'suite': suite, 'task': task, 'seed_or_round': seed,
                'driver': 'que' if key[2] == 'v2' else 'rustwright-' + key[2],
                'eligible': int(eligible), 'pass': bit(row['pass']),
                'ms': number(row['ms']),
                'tokens': number(row.get('observations', row.get('tokens')), True),
                'order': number(row['idx'], True),
            }
        require(not expected, 'Incomplete corpus')


def same_build(common, current, keys):
    for key in keys:
        require(common.setdefault(key, current[key]) == current[key], 'Different ' + key)


def interface(path, common, probe=False, tables=False):
    report = json.loads(path.read_bytes())
    require(report['server']['name'] == 'rustwright-mcp', 'Wrong MCP server')
    require(report.get('compareTables', False) is tables, 'Wrong workflow variant')
    same_build(common, report['builds'], ['que', 'mcp', 'client', 'chromium', 'tools', 'shell'])
    rounds = number(report['rounds'], True)
    require(rounds > 0, 'Empty run')
    labels = PROBES if probe else WORKFLOWS
    arms = ('que', 'rustwright') if probe else ARMS
    if tables:
        arms = ('que', 'que-tables', 'rustwright')
    expected = set(product(labels, range(1, rounds+1), arms))
    for row in report['rows']:
        task = row['kind' if probe else 'name']
        key = task, number(row['round'], True), row['arm']
        require(key in expected, 'Unexpected or duplicate interface trial')
        expected.remove(key)
        out = {
            'task': task, 'round': key[1], 'driver': key[2],
            'ms': number(row['ms']), 'tokens': number(row['tokens'], True),
        }
        if probe:
            events = row['events']
            require(len(events) == row['expectedEvents'], 'Incomplete page event record')
            require(events and events[0] == 'first' and set(events) <= EVENTS, 'Invalid events')
            require(row['status'] in ('returned', 'tool error', 'PAUSE', 'DONE'), 'Unexpected status')
            reason = row.get('reason', '')
            require(reason in ('', 'new_ui', 'DONE', 'no_change', 'blocked'), 'Unexpected reason')
            out.update(events=' '.join(events), status=row['status'], reason=reason,
                       review_returned=bit(row['reviewReturned']),
                       sent=number(row['sent'], True) if 'sent' in row else '',
                       remaining=number(row['remaining'], True) if 'remaining' in row else '')
        else:
            tokens = [number(x, True) for x in row['textTokens']]
            require(len(tokens) == len(row['steps']) == row['calls']
                    and sum(tokens) == row['tokens'], 'Mismatched call counters')
            out.update(passed=bit(row['ok']), calls=number(row['calls'], True),
                       inputs=number(row['inputs'], True), first_tokens=tokens[0] if tokens else 0,
                       patched_tokens=number(row['patchedTokens'], True) if 'patchedTokens' in row else '')
        yield out
    require(not expected, 'Incomplete interface run')


def main():
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument('--default', type=Path, action='append')
    ap.add_argument('--guarded', type=Path, action='append', default=[])
    ap.add_argument('--workflows', type=Path)
    ap.add_argument('--probes', type=Path)
    ap.add_argument('--tables', type=Path, action='append')
    ap.add_argument('--out', type=Path, required=True)
    args = ap.parse_args()
    common, pages, rows = {}, {}, []
    if args.tables:
        if args.default or args.guarded or args.workflows or args.probes:
            ap.error('Export the table variant separately from the original study')
        for run, path in enumerate(args.tables, 1):
            build = {}
            for row in interface(path, build, tables=True):
                rows.append({'run': run, **row})
            # Runs may enable the Rust tokenizer feature on different builds.
            same_build(common, build, ['mcp', 'client', 'chromium', 'tools', 'shell'])
        outputs = {'tables': rows}
    else:
        if not args.default or not args.workflows or not args.probes:
            ap.error('Supply --default, --workflows and --probes, or use --tables')
        for guarded, dirs in [(False, args.default), (True, args.guarded)]:
            for run, directory in enumerate(dirs, 1):
                rows.extend(corpus(directory, run, guarded, common, pages))
        outputs = {
            'corpus': rows,
            'workflows': list(interface(args.workflows, common)),
            'interruptions': list(interface(args.probes, common, True)),
        }
    args.out.mkdir(exist_ok=True, parents=True)
    for name, data in outputs.items():
        path = args.out / ('rustwright-' + name + '.csv')
        require(not path.exists(), 'Choose an unused output directory')
    for name, data in outputs.items():
        path = args.out / ('rustwright-' + name + '.csv')
        with path.open('x', newline='', encoding='utf-8') as f:
            writer = csv.DictWriter(f, fieldnames=data[0].keys(), lineterminator='\n')
            writer.writeheader()
            writer.writerows(data)
        print(name, len(data), sha256(path.read_bytes()).hexdigest())


if __name__ == '__main__':
    main()
