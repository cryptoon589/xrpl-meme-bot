"""Offline decomposition of recorded B8 exits. Amounts in simulated XRP."""
from collections import Counter, defaultdict
from pathlib import Path
import argparse, math, time, json
from b8_report import records, stamp


def price(q):
    return q['poolXRP']/q['poolTokens']


def sell(tokens,q):
    x=tokens*(1-q['tradingFeeUnits']/100000)
    return q['poolXRP']*x/(q['poolTokens']+x)


def closed(rows, decisions):
    current=None
    for r in rows:
        if r['kind']=='skip':
            continue
        if r['kind']=='entry':
            if current is not None:
                raise ValueError('overlapping entries')
            current=r
            p=r['position']
            cost=p['cost']
            start=p['entry']['observedAtMs']
            initial=price(p['entry'])
            gross=proceeds=received=sales=0
            left=1
            alt={}
            best=None
            missing=0
            continue
        if current is None or r['id']!=current['id']:
            raise ValueError('orphan mark')
        if r['kind']=='missing':
            missing+=1
            continue
        q=r['quote']
        age=(q['observedAtMs']-start)/1000
        mark=received+sell(p['tokens']*left,q)-.001-cost*1.01
        best=mark if best is None else max(best,mark)
        for m in (15,30,60,120):
            if m*60<=age<=m*60+210 and m not in alt:
                alt[m]=sell(p['tokens'],q)-.001-cost*1.01
        after=r['position']['left'] if r['position'] else 0
        if after<left:
            fraction=left-after
            gross+=cost*fraction*(price(q)/initial-1)
            value=sell(p['tokens']*fraction,q)
            proceeds+=value
            received+=value-.001
            sales+=1
            left=after
        if 'profitXRP' not in r:
            continue
        net=r['profitXRP']
        if left or not math.isclose(received-cost*1.01,net,abs_tol=1e-8):
            raise ValueError('B8 replay differs from recorded net')
        d=decisions.get(r['id'])
        drift=None
        if d and d['signalAt']<=start and d['at']<=current['at']:
            drift=100*(initial/d['signalPrice']-1)
        yield dict(issue=':'.join(r['id'].split(':')[:2]),net=net,gross=gross,
                   amm=gross+cost-proceeds,stress=.01*cost,fees=.001*sales,
                   best=best,missing=missing,exit=r['action'],drift=drift,alt=alt)
        current=None


def summary(trades):
    def total(k,subset):
        return round(sum(t[k] for t in subset),8) if subset else None
    def stats(a):
        return dict(n=len(a),positive=sum(t['net']>0 for t in a),net=total('net',a))
    issues=defaultdict(list)
    for t in trades:
        issues[t['issue']].append(t)
    pairs={}
    for m in (15,30,60,120):
        a=[t for t in trades if m in t['alt']]
        pairs[m]=dict(n=len(a),unmatched=len(trades)-len(a),actual=total('net',a),
                      fixed=round(sum(t['alt'][m] for t in a),8) if a else None)
    return dict(closed=stats(trades),spotMoveAtRecordedSales=total('gross',trades),
                ammFeesAndImpact=total('amm',trades),stress=total('stress',trades),
                saleFees=total('fees',trades),missingMarks=sum(t['missing'] for t in trades),
                positiveSpotNonpositiveNet=sum(t['gross']>0>=t['net'] for t in trades),
                positiveMarkNonpositiveClose=sum(t['best']>0>=t['net'] for t in trades),
                exitCounts=dict(Counter(t['exit'] for t in trades)),
                entryAboveSignal=stats([t for t in trades if t['drift'] is not None and t['drift']>0]),
                entryAtOrBelowSignal=stats([t for t in trades if t['drift'] is not None and t['drift']<=0]),
                unmatchedSignals=sum(t['drift'] is None for t in trades),
                pairedMinutes=pairs,issues={k:stats(v) for k,v in issues.items()})


def report(root,now):
    folder=root/'data'/'b8-shadow'
    if folder.is_symlink() or not folder.is_dir():
        raise ValueError('unsafe portfolio directory')
    decisions={}
    for f in sorted(folder.glob('????-??-??.jsonl')):
        for r in records(f):
            if r['at']<=now and r['type']=='decision' and r['reason']=='qualified':
                if r['id'] in decisions:
                    raise ValueError('duplicate decision')
                decisions[r['id']]=r
    rows=[r for r in records(folder/'portfolio.jsonl') if r['at']<=now]
    trades=list(closed(rows,decisions))
    return dict(simulationOnly=True,asOf=stamp(now),openExcluded=bool(rows and rows[-1]['position']),
                **summary(trades))


if __name__=='__main__':
    cli=argparse.ArgumentParser()
    cli.add_argument('--root',type=Path,default=Path('.'))
    print(json.dumps(report(cli.parse_args().root,int(time.time()*1000)),indent=2,allow_nan=False))
