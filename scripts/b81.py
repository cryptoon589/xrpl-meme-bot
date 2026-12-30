"""B8.1 frozen-cohort replay. No bot, RPC, database, or order access."""
import argparse
import json
import math
from collections import Counter, defaultdict
from itertools import product
from pathlib import Path
from statistics import median

from b8_attribution import sell
from b8_report import records, stamp

CUTOFF = 1798589773482
BASE = (15, 10, 10, 10, 240)
AXES = ((5, 8, 10), (4, 6, 8), (3, 5, 7), (4, 6, 8), (30, 60, 120))
NAMES = ('halfPct', 'activationPct', 'trailPct', 'stopPct', 'holdMin')
CAPS = (.75, 1., 1.5, 2.)


def require(ok, msg):
    if not ok:
        raise ValueError(msg)


def split(rows):
    result, seen, active, last = [], set(), None, 0
    for r in rows:
        t, key, kind = r['at'], r['id'], r['kind']
        require(last <= t and key.split(':')[3]=='H', 'bad B8 chronology or lane')
        last = t
        if t > CUTOFF:
            continue
        q = r.get('quote')
        if kind != 'missing':
            require(q and q['source']=='amm' and 0 <= t-q['observedAtMs'] <= 15000
                    and all(math.isfinite(q[k]) and q[k]>0 for k in ('poolXRP','poolTokens'))
                    and type(q['tradingFeeUnits']) is int and 0<=q['tradingFeeUnits']<=1000,
                    'invalid recorded AMM sample')
        else:
            require(q is None, 'unexpected missing quote')
        if kind in ('entry','skip'):
            require(key not in seen, 'duplicate entry')
            seen.add(key)
            if kind=='skip':
                continue
            require(active is None, 'overlapping positions')
            cost = min(5., q['poolXRP']*.001)
            amount = cost*(1-q['tradingFeeUnits']/100000)
            tokens = q['poolTokens']*amount/(q['poolXRP']+amount)
            require(q['poolXRP']>=900 and math.isclose(cost,r['position']['cost'])
                    and math.isclose(tokens,r['position']['tokens']), 'entry mismatch')
            active = dict(id=key,issue=tuple(key.split(':')[:2]),q=q,cost=cost,tokens=tokens,
                          at=t,marks=[],drag=100*(1-(sell(tokens,q)-.001)/cost))
            continue
        require(kind in ('mark','missing') and active and active['id']==key,'orphan sample')
        active['marks'].append(r)
        if 'profitXRP' in r:
            require(kind=='mark' and r['position'] is None,'invalid closing row')
            active['actual']=r['profitXRP']
            result.append(active)
            active=None
    return result, active is not None


def replay(t, rules, verify=False):
    half, activation, trail, stop, hold = rules
    start = t['q']['observedAtMs']
    end = start+hold*60000
    due = start+180000
    peak, left, received, pending = 1., 1., 0., ''
    for r in t['marks']:
        at=r['at']
        if r['kind']=='missing':
            if at>=due:
                due=at+180000
            continue
        q=r['quote']
        now=q['observedAtMs']
        if now<due:
            require(not verify,'early baseline sample')
            continue
        # Never price a delayed sale using the quote which triggered it.
        if not verify and ((pending and now>trigger+210000) or now>end+210000):
            return None
        ratio=sell(t['tokens'],q)/t['cost']
        peak=max(peak,ratio)
        if now>=end or pending:
            action='scheduled_240' if now>=end else pending
            fraction=.5 if action=='half' else left
            received+=sell(t['tokens']*fraction,q)-.001
            left-=fraction
            pending=''
        else:
            if q['poolXRP']<=t['q']['poolXRP']*.85:
                pending='reserve_drop'
            elif ratio<=1-stop/100:
                pending='loss_limit'
            elif peak>=1+activation/100 and ratio<=peak*(1-trail/100):
                pending='trailing_exit'
            elif left==1 and ratio>=1+half/100:
                pending='half'
            action='trigger_'+pending if pending else 'mark'
            if pending:
                trigger=at
        if verify:
            require(action==r['action'],'baseline action mismatch')
        if not left:
            net=received-t['cost']*1.01
            if verify:
                require(r is t['marks'][-1] and math.isclose(net,t['actual'],abs_tol=1e-8),
                        'baseline close mismatch')
            return net
        due=min(end,at+(2000 if pending else 180000))
    require(not verify,'baseline failed to close')
    return None


def features(t,candidates,decisions):
    key=t['id']
    c,d=candidates.get(key),decisions.get(key)
    if not c or not d:
        return 'missing'
    if not (c['at']<=d['at']<=t['at'] and d['signalAt']<=t['q']['observedAtMs']
            and c['key']==d['key']==':'.join(t['issue'])):
        return 'misaligned'
    if int(key.split(':')[-1])!=d['signalAt']:
        return 'updated'
    w={v['sec']:v for v in c['windows']}
    fast,short,mid,long=w[30],w[90],w[180],w[300]
    return {
        'sustained':c['sustained'],
        'continuation':c['continuation'],
        'fasterBuyRate':fast['buys']*2>short['buys']-fast['buys'],
        'netAcceleration':fast['net']>0 and fast['net']*2>short['net']-fast['net'],
        'positiveThreeWindows':fast['net']>0 and short['net']>0 and mid['net']>0,
        'lowSelling90':short['gross']>0 and short['out']<=.2*short['gross'],
        'pressure90':short['bps']>=25,
        'continuedBuying':fast['buys']>=2 and long['buys']>fast['buys'],
    }


def rnd(x):
    return round(x,6) if x is not None else None


def stats(ts,values):
    pairs=[(t,v) for t,v in zip(ts,values) if v is not None]
    if not pairs:
        return dict(n=0,unmatched=len(ts),net=None)
    pnl=Counter()
    for t,v in pairs:
        pnl[t['issue']]+=v
    net=sum(v for _,v in pairs)
    actual=sum(t['actual'] for t,_ in pairs)
    return dict(n=len(pairs),unmatched=len(ts)-len(pairs),wins=sum(v>0 for _,v in pairs),
                issues=len(pnl),net=rnd(net),pairedB8=rnd(actual),delta=rnd(net-actual),
                noStress=rnd(net+.01*sum(t['cost'] for t,_ in pairs)),
                exBest=rnd(net-max(pnl.values())) if len(pnl)>1 else None)


def baseline(ts):
    return stats(ts,[t['actual'] for t in ts])


def study(ts,candidates,decisions,detail=False):
    groups=defaultdict(list)
    matches=Counter()
    joint=[]
    for t in ts:
        replay(t,BASE,True)
        f=features(t,candidates,decisions)
        if isinstance(f,str):
            matches[f]+=1
        else:
            matches['exact']+=1
            if t['drag']<=1.5 and f['pressure90'] and f['lowSelling90'] and f['netAcceleration']:
                joint.append(t)
            for name,on in f.items():
                groups[name+('Yes' if on else 'No')].append(t)
    caps={str(c):[t for t in ts if t['drag']<=c] for c in CAPS}
    changes={}
    for i,axis in enumerate(AXES):
        for v in axis:
            rule=BASE[:i]+(v,)+BASE[i+1:]
            changes[NAMES[i]+'='+str(v)]=stats(ts,[replay(t,rule) for t in ts])
    # Evaluate the full family. Do not pick the maximum from the fitting sample.
    grid=defaultdict(list)
    for rule in product(*AXES):
        results={t['id']:replay(t,rule) for t in ts}
        for label,subset in {'all':ts,**caps}.items():
            grid[label].append((rule,stats(subset,[results[t['id']] for t in subset])))
    family={}
    for label,rows in grid.items():
        complete=[s for _,s in rows if s['n'] and not s['unmatched']]
        family[label]=dict(tested=len(rows),complete=len(complete),
                           positive=sum(s['net']>0 for s in complete),
                           positiveExBest=sum((s['exBest'] or 0)>0 for s in complete),
                           medianNet=rnd(median(s['net'] for s in complete)) if complete else None)
    result=dict(baseline=baseline(ts),missingMarks=sum(r['kind']=='missing' for t in ts for r in t['marks']),
                costCapPct={k:baseline(v) for k,v in caps.items()},candidateMatch=dict(matches),
                signalGroups={k:baseline(v) for k,v in groups.items()},oneChange=changes,grid=family)
    # One fixed exploratory combination. Keep the selection and exit effects separate.
    mid=tuple(axis[1] for axis in AXES)
    result['combined']=dict(entryOnly=baseline(joint),
                            middleExits=stats(joint,[replay(t,mid) for t in joint]))
    if detail:
        result['gridColumns']=NAMES
        result['gridRows']=grid
        result['trades']=[dict(id=t['id'],roundTripPct=rnd(t['drag']),net=rnd(t['actual'])) for t in ts]
    return result


def report(root,detail=False):
    folder=root/'data'/'b8-shadow'
    require(folder.is_dir() and not folder.is_symlink(),'unsafe B8 folder')
    candidates,decisions={},{}
    for file in sorted(folder.glob('????-??-??.jsonl')):
        for r in records(file):
            if r['at']>CUTOFF:
                continue
            if r['type']=='candidate':
                target=candidates
            elif r['type']=='decision' and r['reason']=='qualified':
                target=decisions
            else:
                continue
            require(r['id'] not in target,'ambiguous signal ID')
            target[r['id']]=r
    ts,opened=split(records(folder/'portfolio.jsonl'))
    require(len(ts)==22 and opened and sum(t['actual']>0 for t in ts)==6 and
            math.isclose(sum(t['actual'] for t in ts),-2.0063244368266977,abs_tol=1e-8),
            'frozen cohort differs from Dec 30 report')
    return dict(simulationOnly=True,cutoff=stamp(CUTOFF),openExcluded=opened,
                **study(ts,candidates,decisions,detail))


if __name__=='__main__':
    parser=argparse.ArgumentParser()
    parser.add_argument('--root',type=Path,default=Path('.'))
    parser.add_argument('--detail',action='store_true')
    args=parser.parse_args()
    for k,v in report(args.root,args.detail).items():
        print(k,json.dumps(v,allow_nan=False))
