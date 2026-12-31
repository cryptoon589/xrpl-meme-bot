"""Offline B11. Candidate selection sees completed historical bars only."""
import argparse
import json
import math
from bisect import bisect_right
from collections import Counter, defaultdict
from pathlib import Path
from statistics import median

from b101 import load, END, M, NOW
from b10 import records, rounded, stamp, require

# UTC minute split. No position or signal search can span the boundary.
SPLIT=1798243200000//M
LANES={'A':(900,2,3,10,3,5.),'B':(200,8,8,5,1,.5),'C':(100,10,10,0,1,.1)}
MODES=('confirm','recovery','breakout')


def lane(bars):
    x=bars[-1]['xrp']
    for name,(floor,vol,spread,swaps,active,size) in LANES.items():
        if x<floor:
            continue
        recent=[b for b in bars if b['minute']>bars[-1]['minute']-15]
        prices=[b['price'] for b in bars]
        if (100*sum(b['volume'] for b in bars)>=vol*x and
                max(prices)*100>=min(prices)*(100+spread) and
                len(recent)>=active and sum(b['swaps'] for b in recent)>=swaps):
            return name
        return None


def setups(a,minutes,start,end):
    free=start
    for m in sorted(a):
        if m<free or m>end:
            continue
        if any(i not in minutes for i in range(m-59,m+1)):
            continue
        bars=[a[i] for i in range(m-59,m+1) if i in a]
        name=lane(bars)
        if name:
            free=m+90
            yield m,name


def trigger(a,minutes,m,mode,end):
    last=a[m]
    high=low=last['price']
    recent=[last]
    for i in range(m+1,m+16):
        if i>end:
            return None,'pending'
        if i not in minutes:
            return None,'gap'
        if i not in a:
            continue
        b=a[i]
        p=b['price']
        rising=p>last['price'] and b['xrp']>last['xrp']
        if rising:
            if mode=='confirm':
                return i,None
            if mode=='recovery' and low<=high*.95 and p>=low*1.02 and p<high:
                return i,None
            prices=[v['price'] for v in recent[-3:]]
            if mode=='breakout' and len(prices)==3 and max(prices)<=min(prices)*1.03 and p>=1.02*max(prices):
                return i,None
        if p>high:
            high=low=p
        low=min(low,p)
        recent.append(b)
        last=b
    return None,'no_trigger'


def sample(a,minutes,due,end):
    for i in range(due,due+3):
        if i>end:
            return None,'pending'
        if i not in minutes:
            return None,'gap'
        if i in a:
            return i,None
    return None,'missing'


def net(x,y,size,fees):
    # 1% adverse execution stress plus 0.001 XRP per sale.
    amount=size*(1-fees[0]/100000)
    tokens=x['xrp']/x['price']*amount/(x['xrp']+amount)
    amount=tokens*(1-fees[1]/100000)
    return y['xrp']*amount/(y['xrp']/y['price']+amount)-size*1.01-.001


def fee_at(history,t):
    idx=bisect_right(history,(t,1001))-1
    if idx>=0 and 0<=t-history[idx][0]<=300000:
        return history[idx][1]


def evaluate(a,minutes,m,name,mode,end,fees):
    sig,err=trigger(a,minutes,m,mode,end)
    if err:
        return dict(reason=err)
    i,err=sample(a,minutes,sig+1,end)
    if err:
        return dict(reason='entry_'+err)
    x=a[i]
    if x['xrp']<LANES[name][0] or x['xrp']<.85*a[m]['xrp']:
        return dict(reason='reserve_guard')
    size=min(LANES[name][-1],x['xrp']*.001)
    out=dict(size=size,entry=i)
    j,err=sample(a,minutes,i+30,end)
    if err:
        return dict(out,reason='exit_'+err)
    if any(k not in minutes for k in range(i+1,j)):
        return dict(out,reason='exit_gap')
    y=a[j]
    path=[a[k] for k in range(i,j+1) if k in a]
    sparse=max(v["minute"]-u["minute"] for u,v in zip(path,path[1:]))>5
    moves=[100*(v['price']/x['price']-1) for v in path]
    first=next((k for k,v in enumerate(moves) if v>=10),None)
    before=moves if first is None else moves[:first+1]
    f=(fee_at(fees,x['at']),fee_at(fees,y['at']))
    return dict(out,reason='priced',exit=j,net=net(x,y,size,(1000,1000)),
                lowFee=net(x,y,size,(500,500)),recentFee=net(x,y,size,f) if None not in f else None,
                sparse=sparse,minMove=min(moves),peak=max(moves),hit10=first is not None,
                fell10BeforeHit=first is not None and min(before)<=-10,
                reserveDrop=any(v['xrp']<.85*x['xrp'] for v in path))


def stats(rows):
    reasons=Counter(r['reason'] for _,r in rows)
    valid=[(k,r) for k,r in rows if r['reason']=='priced']
    unpriced=[r for _,r in rows if r['reason'] in ('exit_gap','exit_missing')]
    by=Counter()
    for k,r in valid:
        by[k]+=r['net']
    ps=[r for _,r in valid]
    total=sum(by.values())
    recent=[r['recentFee'] for r in ps if r['recentFee'] is not None]
    monitored=[r for r in ps if not r['sparse']]
    def add(field):
        return rounded(sum(r[field] for r in ps)) if ps else None
    return dict(setups=len(rows),outcomes=dict(reasons),pricedIssues=len(by),
                wins=sum(r['net']>0 for r in ps),net1=add('net'),net05=add('lowFee'),
                recentFeePairs=len(recent),recentFeeNet=rounded(sum(recent)) if recent else None,
                monitored=len(monitored),monitoredNet=rounded(sum(r['net'] for r in monitored)) if monitored else None,
                stake=add('size'),exBest=rounded(total-max(by.values())) if len(by)>1 else None,
                missingExitLossCase=rounded(total-sum(r['size']*1.01 for r in unpriced)) if ps or unpriced else None,
                hit10=sum(r['hit10'] for r in ps),down10ThenHit=sum(r['fell10BeforeHit'] for r in ps),
                down10=sum(r['minMove']<=-10 for r in ps),reserveDrop15=sum(r['reserveDrop'] for r in ps),
                medianLowPct=rounded(median(r['minMove'] for r in ps)) if ps else None)


def audit(series,minutes,fees,start,end,detail=False):
    groups=defaultdict(list)
    for k,a in series.items():
        for m,name in setups(a,minutes,start,end):
            for mode in MODES:
                r=evaluate(a,minutes,m,name,mode,end,fees.get(k,[]))
                groups[name+'/'+mode].append((k,dict(r,anchor=m)))
    result={name+'/'+mode:stats(groups[name+'/'+mode]) for name in LANES for mode in MODES}
    if detail:
        result['observations']=groups
    return result


def report(root,detail=False):
    data=root/'data'
    series,minutes,_=load(data)
    fees=defaultdict(list)
    for folder in ('b7-shadow','b8-shadow'):
        d=data/folder
        require(d.is_dir() and not d.is_symlink(),'unsafe portfolio')
        for row in records(d/'portfolio.jsonl'):
            q=row.get('quote')
            if not q or row['at']>NOW or q.get('source')!='amm':
                continue
            f=q['tradingFeeUnits']
            require(type(f) is int and 0<=f<=1000 and 0<=row['at']-q['observedAtMs']<=15000,'invalid fee')
            fees[':'.join(row['id'].split(':')[:2])].append((row['at'],f))
    for xs in fees.values():
        xs.sort()
    require(min(minutes)<SPLIT<=max(minutes),'missing time segment')
    return dict(simulationOnly=True,start=stamp(min(minutes)*M),split=stamp(SPLIT*M),
                cutoff=stamp(NOW),minutes=len(minutes),issues=len(series),
                earlier=audit(series,minutes,fees,min(minutes)+59,SPLIT-1,detail),
                later=audit(series,minutes,fees,SPLIT+59,END,detail))


if __name__=='__main__':
    parser=argparse.ArgumentParser()
    parser.add_argument('--root',type=Path,default=Path('.'))
    parser.add_argument('--detail',action='store_true')
    args=parser.parse_args()
    for k,v in report(args.root,args.detail).items():
        print(k,json.dumps(v,allow_nan=False))
