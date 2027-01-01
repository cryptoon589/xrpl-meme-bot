"""Separate paired B11.3 stress results by lane. All numbers are simulated."""
import argparse
import json
from collections import Counter, defaultdict
from pathlib import Path
from b8_report import records

RULES = ('control','tp10','tp15','hybrid','runner')


def summary(trades,rule):
    pnl = defaultdict(float)
    wins = missing = early = 0
    for r in trades:
        if rule=='control':
            net = r['net']
            missing += r['reason']!='priced'
        else:
            leg = r['experiment']['variants'][rule]
            net = leg['net']
            missing += bool(leg['missing'])
            early += any(d['rule']==rule for d in r['experiment']['delays'])
        wins += net>0
        pnl[r['key']] += net
    total = sum(pnl.values())
    return dict(n=len(trades),wins=wins,issues=len(pnl),earlySalesTrades=early,unpriced=missing,
                stressedNetXRP=round(total,7) if trades else None,
                exBestXRP=round(total-max(pnl.values()),7) if len(pnl)>1 else None)


def report(root):
    path = root/'data'/'b111-shadow'/'events.jsonl'
    if path.parent.is_symlink() or path.parent.stat().st_mode & 0o077:
        raise ValueError('unsafe B111 path')
    out = dict(simulationOnly=True,sessions=0,activeAtLastSession=False)
    lanes = {'B':[], 'C':[]}
    active = False
    for i,r in enumerate(records(path),1):
        if r['seq']!=i or r['simulationOnly'] is not True:
            raise ValueError('invalid history')
        if r['type']=='session':
            active = r.get('adaptive') is True
            out['activeAtLastSession']=active
            if active:
                out['sessions']+=1
                out.setdefault('sinceMs',r['at'])
        if active and r.get('lane') in lanes:
            lanes[r['lane']].append(r)
    for lane,events in lanes.items():
        trades=[r for r in events if r.get('experiment') and r['type']=='close']
        clean=[r for r in trades if not r['experiment']['interrupted']]
        blocks=Counter()
        for r in events:
            if r['type']=='skip':
                blocks.update(r.get('blocked',{}))
        out[lane]=dict(signals=sum(r['type']=='signal' for r in events),
                       entries=sum(r['type']=='entry' and r.get('adaptive',False) for r in events),
                       skips=Counter(r.get('detail',r['reason']) for r in events if r['type']=='skip'),
                       skipDetails=[dict(at=r['at'],key=r['key'],reason=r.get('detail',r['reason']),
                                         blocked=r.get('blocked',{})) for r in events if r['type']=='skip'],
                       blockedTicksOnSkips=blocks,interrupted=len(trades)-len(clean),
                       allClosed={k:summary(trades,k) for k in RULES},
                       uninterrupted={k:summary(clean,k) for k in RULES} if len(clean)!=len(trades) else None,
                       paths=[dict(key=r['key'],at=r['at'],control=r['net'],**r['experiment']) for r in trades])
    return out


if __name__=='__main__':
    parser=argparse.ArgumentParser()
    parser.add_argument('--root',type=Path,default=Path.cwd())
    print(json.dumps(report(parser.parse_args().root),indent=2,allow_nan=False))
