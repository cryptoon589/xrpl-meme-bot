"""Read-only B11.1 simulation report. Unpriced closes receive zero proceeds."""
import argparse
import json
import os
import stat
import time
from collections import Counter, defaultdict
from pathlib import Path


def report(root):
    now = time.time_ns() // 1000000
    directory = root / 'data' / 'b111-shadow'
    if directory.is_symlink() or directory.stat().st_mode & 0o077:
        raise ValueError('Unsafe journal directory')
    with os.fdopen(os.open(directory / 'events.jsonl', os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), 'rb') as f:
        st = os.fstat(f.fileno())
        if not stat.S_ISREG(st.st_mode) or st.st_nlink != 1 or st.st_mode & 0o077 or st.st_size > 33554432:
            raise ValueError('Unsafe journal')
        raw = f.read(33554433)
    if not raw.endswith(b'\n'):
        raise ValueError('Incomplete journal')
    rows = [json.loads(line) for line in raw.splitlines()]
    for i, r in enumerate(rows, 1):
        if r['seq'] != i or r['simulationOnly'] is not True or r['schema'] != 1:
            raise ValueError('Invalid journal')
    out = dict(simulationOnly=True, asOfMs=now, events=Counter(r['type'] for r in rows))
    for lane, cash in [('B', 5), ('C', 1)]:
        issues = defaultdict(float)
        outcomes, events, skips = Counter(), Counter(), Counter()
        held = None
        moves, delays = [], []
        priced, closed, wins, missed = [], [], 0, 0
        for r in rows:
            if r.get('lane') != lane:
                continue
            kind = r['type']
            events[kind] += 1
            if kind == 'skip':
                skips[r['reason']] += 1
            if kind == 'entry':
                if held:
                    raise ValueError('Overlapping positions')
                held = r
                cash -= r['size'] * 1.01
            if kind in ('sample', 'mark'):
                if 'move' in r:
                    moves.append(r['move'])
                missed += int(r.get('missing', False))
            if kind == 'close':
                if not held or held['key'] != r['key'] or abs(r['net'] - (r['received'] - held['size'] * 1.01)) > 1e-9:
                    raise ValueError('Invalid close')
                held = None
                outcomes[r['reason']] += 1
                cash += r['received']
                issues[r['key']] += r['net']
                closed.append(r['net'])
                wins += int(r['net'] > 0)
                if r['reason'] == 'priced':
                    priced.append(r['net'])
                    delays.append(r['delayMs'])
        out[lane] = dict(events=events, skips=skips, outcomes=outcomes, closed=len(closed), wins=wins,
                         cashXRP=cash, priced=len(priced), pricedNetXRP=sum(priced) if priced else None,
                         stressNetXRP=sum(closed) if closed else None, issues=issues,
                         exBest=sum(closed)-max(issues.values()) if len(issues)>1 else None,
                         openKey=held and held['key'], overdueSec=max(0, now-held['due'])/1000 if held else 0,
                         missedMidpoints=missed, worstPricedDelayMs=max(delays, default=None),
                         sampledMinMovePct=100*min(moves) if moves else None,
                         sampledMaxMovePct=100*max(moves) if moves else None)
    return out


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--root', type=Path, default=Path.cwd())
    print(json.dumps(report(parser.parse_args().root), indent=2, allow_nan=False))
