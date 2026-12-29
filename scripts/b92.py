"""B9.2 isolated launch recovery research. No RPC, trading or bot imports."""
import argparse
import json
import math
import time
from collections import Counter
from pathlib import Path

from b91 import audit, bars, label, replay, signal
from b9_report import HORIZON, collect, read


def withdrawal(e):
    if e['removed']:
        return 'deleted'
    d = e['xrpDrop']
    if d is None or not math.isfinite(d) or not 0 <= d <= 1:
        return 'unknown'
    return 'large' if d >= .25 else 'moderate' if d >= .05 else 'small'


def diagnosis(pool):
    l = pool['launch']
    quality, ratio = audit(l, bars(pool))
    out = dict(firstSwap=quality, kRatio=ratio)
    if ratio is not None:
        q = pool['events'][0]
        dx = q['volume'] * (1 if q['side'] == 'xrp_inflow' else -1)
        out.update(ledger=q['ledger'], index=q['index'], launchTokens=l['tokens'],
                   postTokens=q['tokens'], launchXRP=l['xrp'], postXRP=q['xrp'],
                   inferredPreXRP=q['xrp']-dx, signedFlowXRP=dx,
                   constantProductExpectedTokens=l['tokens']*l['xrp']/q['xrp'])
    return out


def decide(pool, relaxed=False):
    """Called on a prefix only. Last ledger is still open until a higher index arrives."""
    l = pool['launch']
    bs = bars(pool)
    if len(bs) < 2:
        return dict(reason='waiting')
    closed = bs[:-1]
    quality, _ = audit(l, closed)
    if quality != 'consistent_first_swap':
        return dict(reason=quality)
    retained = 1.
    for e in pool['events']:
        if e['ledger'] >= bs[-1]['n']:
            break
        if e['type'] != 'withdraw':
            continue
        w = withdrawal(e)
        if w in ('large', 'deleted') or (not relaxed and w in ('unknown', 'moderate')):
            return dict(reason=w+'_withdrawal')
        if w != 'unknown':
            retained *= 1-e['xrpDrop']
            if retained <= (.75 if relaxed else .95):
                return dict(reason='cumulative_withdrawals')
    sig, why = signal(l, closed, 'recovery', 300, True)
    if not sig:
        return dict(reason=why)
    # The newer ledger only establishes chronology. Never trade against its samples.
    return dict(reason='signal', sourceLedger=sig[1], sourceAt=sig[0],
                observedLedger=bs[-1]['n'], observedAt=bs[-1]['at'])


def outcomes(pool, d):
    if d['reason'] != 'signal':
        return {}
    bs = bars(pool)
    sig = d['observedAt'], d['observedLedger']
    return {f'{lag}/{order}': replay(pool['launch'], bs, sig, lag=lag, order=order,
                                      size=.25, policy='medium')
            for lag in (1, 2, 3) for order in ('last', 'adverse')}


def process(rows, start=None, send=None, clock=None):
    """Same state machine for archived and newly observed launches."""
    active, finished = {}, []
    seen = set()
    last = 0
    def emit(p, kind, **fields):
        if send:
            send(dict(type=kind, id=p['launch']['id'], at=last, **fields))

    def finish(k, status):
        p = active.pop(k)
        l = p['launch']
        profile = dict(id=k, token=label(l['currency']), issuer=l['issuer'],
                       ledger=l['ledger'], status=status, audit=diagnosis(p),
                       withdrawals=[dict(ledger=e['ledger'], kind=withdrawal(e),
                                         fraction=e['xrpDrop']) for e in p['events']
                                    if e['type']=='withdraw'])
        for mode in ('primary', 'sensitivity'):
            d = p.get(mode, dict(reason='no_signal'))
            profile[mode] = dict(**d, scenarios=outcomes(p, d) if status=='complete' else {})
        finished.append(profile)
        emit(p, status, profile=profile)
        if send:
            finished.clear()

    for r in rows:
        t, kind = r['at'], r['type']
        if r['schema'] != 1 or t < last:
            raise ValueError('invalid chronology')
        last = t
        if start is not None and t <= start:
            continue
        if kind in ('session', 'gap'):
            for k in list(active):
                finish(k, 'interrupted')
            continue
        if kind == 'pulse':
            for k,p in list(active.items()):
                if t-p['launch']['at'] >= HORIZON:
                    finish(k, 'complete')
            continue
        if kind == 'unresolved_create':
            if send:
                send(dict(type=kind, at=t))
            continue
        k = r['id']
        if kind == 'launch':
            if k in seen:
                raise ValueError('duplicate launch')
            seen.add(k)
            active[k] = dict(launch=r, events=[], hashes={k})
            emit(active[k], 'watch', issuer=r['issuer'], currency=r['currency'])
            continue
        if k not in active:
            if start is not None and k not in seen:
                continue  # carry-in
            raise ValueError('orphan event')
        if kind == 'interrupted':
            finish(k, 'interrupted')
            continue
        p = active[k]
        prev = p['events'][-1] if p['events'] else p['launch']
        if (kind not in ('swap', 'withdraw') or r['hash'] in p['hashes']
                or (r['ledger'],r['index']) <= (prev['ledger'],prev['index'])):
            raise ValueError('invalid pool event')
        p['hashes'].add(r['hash'])
        p['events'].append(r)
        if r['ledger'] == prev['ledger']:
            continue
        for mode in ('primary', 'sensitivity'):
            if mode in p:
                continue
            d = decide(p, mode=='sensitivity')
            if d['reason'] in ('waiting', 'no_signal'):
                if t-p['launch']['at'] <= 900000:
                    continue
                d = dict(reason='expired')
            if d['reason']=='signal' and clock:
                d['observedAt'] = max(t, clock())
                if d['observedAt']-t > 15000:
                    d['reason'] = 'late_observation'
            p[mode] = d
            emit(p, 'decision', mode=mode, **d)
    return finished


def summary(profiles):
    results = {}
    for mode in ('primary','sensitivity'):
        groups = {}
        for lag in (1,2,3):
            for order in ('last','adverse'):
                key = f'{lag}/{order}'
                samples = [p[mode]['scenarios'][key] for p in profiles
                           if key in p[mode]['scenarios']]
                net = [s['net'] for s in samples if 'net' in s]
                groups[key] = dict(entries=len(net), stressNetXRP=round(sum(net),9) if net else None,
                                   outcomes=dict(Counter(s['reason'] for s in samples)))
        results[mode] = groups
    return results


def follow(folder, start):
    # Only open private, single-link B9 journals with the same limits as the B9 reader.
    from datetime import datetime, timezone
    import os
    import stat
    day = datetime.fromtimestamp(start/1000, timezone.utc).date()
    latest = start
    offset = 0
    inode = None
    while True:
        today = datetime.now(timezone.utc).date()
        path = folder / (day.isoformat()+'.jsonl')
        if folder.is_symlink() or not folder.is_dir():
            raise ValueError('unsafe directory')
        if path.exists():
            fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
            with os.fdopen(fd, 'rb') as f:
                s = os.fstat(fd)
                if (not stat.S_ISREG(s.st_mode) or s.st_nlink!=1 or s.st_mode&0o077
                        or not offset <= s.st_size <= 33554432 or inode not in (None,s.st_ino)):
                    raise ValueError('unsafe or replaced journal')
                inode = s.st_ino
                f.seek(offset)
                for line in f:
                    if not line.endswith(b'\n'):
                        raise ValueError('partial journal')
                    offset += len(line)
                    record = json.loads(line)
                    latest = max(latest, record['at'])
                    yield record
        elif inode is not None:
            raise ValueError('missing journal')
        if day < today and (folder / (today.isoformat()+'.jsonl')).exists():
            day, offset, inode = today, 0, None
        else:
            if not -1000 <= time.time()*1000-latest <= 45000:
                raise RuntimeError('B9 journal stale or clock changed. Discard unfinished watches.')
            time.sleep(1)


def main():
    cli = argparse.ArgumentParser()
    cli.add_argument('--root', type=Path, default=Path('.'))
    cli.add_argument('--compact', action='store_true')
    cli.add_argument('--follow', action='store_true')
    args = cli.parse_args()
    folder = args.root/'data/b9-launch'
    clock = lambda: int(time.time()*1000)
    now = clock()
    if args.follow:
        def send(row):
            print(json.dumps(dict(simulationOnly=True, **row), allow_nan=False), flush=True)
        send(dict(type='start', at=now))
        process(follow(folder, now), now, send, clock)
    else:
        rows = [r for r in read(folder) if r['at'] <= now]
        _, coverage = collect(rows, now)
        profiles = process(rows)
        if args.compact:
            for p in profiles:
                if p['audit']['firstSwap'] != 'reserve_mismatch':
                    p['audit'] = p['audit']['firstSwap']
                p['withdrawals'] = dict(Counter(w['kind'] for w in p['withdrawals']))
                if p['primary']==p['sensitivity']:
                    p['sensitivity'] = 'same_as_primary'
            print(json.dumps(dict(simulationOnly=True, historical=True, coverage=coverage)))
            for p in profiles:
                print(json.dumps(p, allow_nan=False))
            return
        print(json.dumps(dict(simulationOnly=True, historical=True, coverage=coverage,
                              profiles=profiles, results=summary(profiles)), indent=2, allow_nan=False))


if __name__ == '__main__':
    main()
