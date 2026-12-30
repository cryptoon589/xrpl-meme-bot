"""Hunterix B10 offline entry timing. Never load the bot, wallet or database."""
import argparse
import json
import math
from collections import Counter, defaultdict
from statistics import median

from pathlib import Path
from b8_report import records, stamp
from b81 import CUTOFF, require, replay, split, BASE
from b8_attribution import price, sell

M = 60000
END = CUTOFF // M - 1
LOOK = (5, 15, 30, 60)
RULES = ('immediate','pull3','pull5','pull8','pull10','retest','nextBurst')


def files(folder, tape=False):
    require(folder.is_dir() and not folder.is_symlink(), 'unsafe '+str(folder))
    for f in sorted(folder.glob('????-??-??.jsonl')):
        if not tape:
            yield from records(f)
            continue
        s=f.lstat()
        require(not f.is_symlink() and f.is_file() and s.st_nlink==1 and
                not s.st_mode & 0o077 and s.st_size<=33554432,'unsafe market tape')
        with f.open() as src:
            for line in src:
                require(line.endswith('\n'),'partial tape row')
                yield json.loads(line)


def market(rows,start):
    series=defaultdict(dict)
    minutes=set()
    for r in rows:
        m=r['minute']
        if not start-60<=m<=END:
            continue
        require(m not in minutes,'duplicate tape minute')
        minutes.add(m)
        for b in r['bars']:
            a=series[b['key']]
            require(m not in a and b['minute']==m and b['at']//M==m and
                    all(math.isfinite(b[k]) and b[k]>0 for k in ('xrp','price','volume','swaps')),
                    'invalid tape bar')
            a[m]=b
    return series,minutes


def change(p,old):
    return 100*(p/old-1)


def rounded(x):
    return round(x,6) if x is not None else None


def describe(xs):
    return dict(n=len(xs),medianPct=rounded(median(xs)) if xs else None)


def paths(ts,series,decisions):
    rows=[]
    for t in ts:
        d=decisions[t['id']]
        key=':'.join(t['issue'])
        start=t['q']['observedAtMs']
        require(d['key']==key and d['signalAt']<=start and d['at']<=t['at'],'misaligned decision')
        a=series.get(key,{})
        entry=price(t['q'])
        def before(at,p):
            return {str(n):dict(price=a[m]['price'],movePct=rounded(change(p,a[m]['price'])))
                    for n in LOOK if (m:=at//M-n) in a}
        peak=entry
        draw=0.
        moves=[]
        for r in t['marks']:
            if r['kind']!='mark':
                continue
            p=price(r['quote'])
            peak=max(peak,p)
            draw=min(draw,change(p,peak))
            moves.append(change(p,entry))
        rows.append(dict(id=t['id'],entryUTC=stamp(start),entryPrice=entry,net=rounded(t['actual']),
                         won=t['actual']>0,updated=int(t['id'].split(':')[-1])!=d['signalAt'],
                         beforeEntry=before(start,entry),beforeSignal=before(d['signalAt'],d['signalPrice']),
                         driftPct=rounded(change(entry,d['signalPrice'])),marks=len(moves),
                         upsidePct=rounded(max([0]+moves)),downsidePct=rounded(min([0]+moves)),
                         drawdownPct=rounded(draw)))
    return rows


def profile(rows):
    return dict(n=len(rows),net=rounded(sum(r['net'] for r in rows)) if rows else None,
                **{k:describe([r[k] for r in rows]) for k in ('driftPct','upsidePct','downsidePct','drawdownPct')},
                **{k:{n:describe([r[k][str(n)]['movePct'] for r in rows if str(n) in r[k]]) for n in LOOK}
                   for k in ('beforeSignal','beforeEntry')})


def signals(a,m,bursts,minutes,signal_at=0):
    # m is the original candidate minute. Only use bars once complete.
    found={'immediate':m}
    high=low=0.
    armed=set()
    past=[a[i]['price'] for i in range(m-15,m) if i in a]
    level=max(past) if len(past)>=3 else None
    broken=touched=False
    previous=None
    reason='no_signal'
    for i in range(m,m+31):
        if i>END:
            reason='pending'
            break
        if i not in minutes:
            reason='tape_gap'
            break
        if i>m and i in bursts:
            found.setdefault('nextBurst',i)
        if i not in a or a[i]['at']<signal_at:
            continue
        p=a[i]['price']
        if p>high:
            high=low=p
            armed.clear()
        else:
            low=min(low,p)
            for n in (3,5,8,10):
                if p<=high*(1-n/100):
                    armed.add(n)
                if n in armed and p>=low*1.02 and p>previous:
                    found.setdefault('pull'+str(n),i)
        if level:
            if not broken:
                broken=p>=1.02*level
            elif p<.98*level:
                broken=touched=False
            elif p<=1.01*level:
                touched=True
            elif touched and p>=1.02*level and p>previous:
                found.setdefault('retest',i)
        previous=p
    return found,reason


def sample(a,first,minutes):
    for i in range(first,first+3):
        if i>END:
            return None,'pending'
        if i not in minutes:
            return None,'tape_gap'
        if i in a:
            return i,None
    return None,'missing'


def trade(a,signal,minutes):
    # Reserve snapshots are proxies. Use the first available later bar on each leg.
    i,err=sample(a,signal+1,minutes)
    if err:
        return dict(reason='entry_'+err)
    b=a[i]
    if b['xrp']<900:
        return dict(reason='small_pool')
    j,err=sample(a,i+30,minutes)
    if err:
        return dict(reason='exit_'+err,entry=i)
    e=a[j]
    out=dict(reason='priced',entry=i,exit=j,price=b['price'])
    for fee in (500,1000):
        # Constant 1 XRP keeps position sizing identical across paired entries.
        net=1-fee/100000
        tokens=(b['xrp']/b['price'])*net/(b['xrp']+net)
        q=dict(poolXRP=e['xrp'],poolTokens=e['xrp']/e['price'],tradingFeeUnits=fee)
        out[str(fee)]=sell(tokens,q)-1.01-.001
    return out


def summary(group):
    reasons=Counter(r['reason'] for _,r,_ in group)
    priced=[(k,r,base) for k,r,base in group if r['reason']=='priced']
    pairs=[(r,b) for _,r,b in priced if b and b['reason']=='priced']
    pnl=Counter()
    for k,r,_ in priced:
        pnl[k]+=r['1000']
    def total(xs):
        return rounded(sum(xs)) if xs else None
    return dict(n=len(group),outcomes=dict(reasons),issues=len(pnl),wins=sum(r['1000']>0 for _,r,_ in priced),
                net1pct=total([r['1000'] for _,r,_ in priced]),
                netHalfPct=total([r['500'] for _,r,_ in priced]),
                exBest=rounded(sum(pnl.values())-max(pnl.values())) if len(pnl)>1 else None,
                paired=len(pairs),cheaper=sum(r['price']<b['price'] for r,b in pairs),
                pairedBetter=sum(r['1000']>b['1000'] for r,b in pairs),
                pairedDelta=total([r['1000']-b['1000'] for r,b in pairs]))


def independent(series,start,minutes):
    groups={'earlyReserveBuild':[],'reserveRebound':[]}
    for key,a in series.items():
        free=Counter()
        for m in sorted(a):
            if m<start or a[m]['xrp']<900 or any(i not in a for i in range(m-3,m)):
                continue
            x,y,z,b=[a[i] for i in range(m-3,m+1)]
            build=(x['xrp']<y['xrp']<z['xrp']<b['xrp'] and
                   1<b['price']/x['price']<=1.03 and sum(r['swaps'] for r in (y,z,b))>=6)
            rebound=(y['xrp']<=.95*x['xrp'] and y['xrp']<z['xrp']<b['xrp']
                     and b['price']>=1.02*y['price'] and b['price']<x['price'])
            for name,ok in [('earlyReserveBuild',build),('reserveRebound',rebound)]:
                if ok and m>=free[name]:
                    free[name]=m+60
                    groups[name].append((key,trade(a,m,minutes),None))
    return {k:summary(v) for k,v in groups.items()}


def report(root,detail=False):
    data=root/'data'
    folder=data/'b8-shadow'
    logs=[r for r in files(folder) if r['at']<=CUTOFF]
    require(logs and logs[0]['type']=='session','missing B8 session')
    start=logs[0]['at']//M
    decisions={}
    candidates={}
    for r in logs:
        if r['type']=='candidate' or (r['type']=='decision' and r['reason']=='qualified'):
            target=candidates if r['type']=='candidate' else decisions
            require(r['id'] not in target,'duplicate B8 ID')
            target[r['id']]=r
    ts,opened=split(records(folder/'portfolio.jsonl'))
    require(len(ts)==22 and opened and sum(t['actual']>0 for t in ts)==6 and
            math.isclose(sum(replay(t,BASE,True) for t in ts),-2.0063244368266977,abs_tol=1e-8),
            'original cohort mismatch')
    series,minutes=market(files(data/'market-tape',True),start)
    bursts=defaultdict(set)
    for r in files(data/'b53-observations'):
        if r['type']=='attempt' and r['source']=='burst_seen' and r['atMs']<=CUTOFF:
            bursts[r['key']].add(r['atMs']//M)
    paths22=paths(ts,series,decisions)
    ids={t['id'] for t in ts}
    require(ids<=candidates.keys(),'missing original candidate')
    groups=defaultdict(lambda:{rule:[] for rule in RULES})
    excluded=0
    for ident,r in candidates.items():
        k,m=r['key'],r['at']//M
        require(k==':'.join(ident.split(':')[:2]),'issue mismatch')
        if m>END:
            excluded+=1
            continue
        a=series.get(k,{})
        found,reason=signals(a,m,bursts[k],minutes,int(ident.split(':')[-1]))
        base=trade(a,m,minutes)
        for rule in RULES:
            v=trade(a,found[rule],minutes) if rule in found else dict(reason=reason)
            label='closedB8' if ident in ids else 'otherQualified' if ident in decisions else 'unqualifiedOrUnresolved'
            groups[label][rule].append((k,v,base))
    result=dict(simulationOnly=True,cutoff=stamp(CUTOFF),closed=len(ts),openExcluded=opened,
                tapeMinutes=len(minutes),missingMinutes=END-start+61-len(minutes),
                candidates=len(candidates),partialMinuteExcluded=excluded,
                diagnostic={name:profile([r for r in paths22 if r[field]==value]) for name,field,value in
                            [('wins','won',True),('losses','won',False),('updated','updated',True),('original','updated',False)]},
                timing={g:{k:summary(v) for k,v in rules.items()} for g,rules in groups.items()},
                independentTape=independent(series,start+1,minutes))
    if detail:
        result['paths']=paths22
    return result


if __name__=='__main__':
    cli=argparse.ArgumentParser()
    cli.add_argument('--root',type=Path,default=Path('.'))
    cli.add_argument('--detail',action='store_true')
    args=cli.parse_args()
    for k,v in report(args.root,args.detail).items():
        print(k,json.dumps(v,allow_nan=False))
