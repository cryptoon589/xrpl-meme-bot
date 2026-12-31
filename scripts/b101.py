"""Offline B10.1 market activity and confirmation audit."""
import argparse
import json
import math
from bisect import bisect_left, bisect_right
from collections import Counter, defaultdict, deque
from pathlib import Path
from statistics import median
from b10 import M, files, require, records, stamp, rounded
from b8_attribution import closed

NOW=1798678268576
END=NOW//M-1
TARGETS=((30,10),(60,20),(240,50),(1440,100))


def med(xs):
    return rounded(median(xs)) if xs else None


def metrics(a,times,m,bursts):
    # m is the first excluded UTC minute.
    history=times[bisect_left(times,m-60):bisect_left(times,m)]
    bars=[a[i] for i in history]
    out={}
    for w in (1,5,15,60):
        recent=[a[i] for i in history if i>=m-w]
        out['swaps'+str(w)]=sum(b['swaps'] for b in recent)
        out['active'+str(w)]=len(recent)
    out['bursts60']=bisect_left(bursts,m*M)-bisect_left(bursts,(m-60)*M)
    if bars:
        out['lastSwapAgeSec']=(m*M-bars[-1]['at'])/1000
        out['volumePct60']=100*sum(b['volume'] for b in bars)/bars[-1]['xrp']
        out['poolXRP']=bars[-1]['xrp']
    if len(bars)>1:
        out['medianActiveGapSec']=median((y['at']-x['at'])/1000 for x,y in zip(bars,bars[1:]))
        out['sampledMovePct']=100*(bars[-1]['price']/bars[0]['price']-1)
        out['reserveRangePct']=100*(max(b['xrp'] for b in bars)/min(b['xrp'] for b in bars)-1)
        out['priceRangePct']=100*(max(b['price'] for b in bars)/min(b['price'] for b in bars)-1)
    return out


def compare(pairs):
    keys=sorted({k for a,b in pairs for k in a.keys()|b.keys()})
    result={}
    for k in keys:
        valid=[(a[k],b[k]) for a,b in pairs if k in a and k in b]
        if valid:
            result[k]=[len(valid),med([x for x,y in valid]),med([y for x,y in valid]),
                       med([x-y for x,y in valid])]
    return result


def load(data):
    series=defaultdict(dict)
    minutes=set()
    for row in files(data/'market-tape',True):
        m=row['minute']
        if m>END:
            continue
        require(m not in minutes,'duplicate tape minute')
        minutes.add(m)
        for b in row['bars']:
            a=series[b['key']]
            require(m not in a and b['minute']==m and b['at']//M==m and
                    all(math.isfinite(b[k]) and b[k]>0 for k in ('xrp','price','volume','swaps')),
                    'invalid market bar')
            a[m]=b
    require(minutes and max(minutes)-min(minutes)<525600,'invalid tape span')
    bursts=defaultdict(list)
    for r in files(data/'b53-observations'):
        if r['type']=='attempt' and r['source']=='burst_seen' and r['atMs']<=NOW:
            bursts[r['key']].append(r['atMs'])
    for xs in bursts.values():
        xs.sort()
    return series,minutes,bursts


def scan(series,minutes,bursts,h,pct,detail=False):
    start,end=min(minutes),max(minutes)
    gaps=sorted(set(range(start,end+1))-minutes)
    groups=defaultdict(list)
    counts=Counter()
    hit_keys=set()
    # Survey all observed starts. Thin matched cases separately.
    for k,a in series.items():
        ts=sorted(a)
        maxima=deque()
        right=0
        for m in ts:
            if m<start+60:
                continue
            if m+h>end:
                counts['pendingIssues']+=1
                break
            if bisect_right(gaps,m+h)>bisect_left(gaps,m-60):
                counts['tapeGap']+=1
                continue
            while right<len(ts) and ts[right]<=m+h:
                i=ts[right]
                while maxima and a[maxima[-1]]['price']<=a[i]['price']:
                    maxima.pop()
                maxima.append(i)
                right+=1
            while maxima and maxima[0]<=m:
                maxima.popleft()
            if not maxima:
                counts['noLaterSwap']+=1
                continue
            # Both classes need observations in each quarter of the horizon.
            dense=all(bisect_right(ts,m+h*q//4)<bisect_right(ts,m+h*(q+1)//4) for q in range(4))
            high=a[maxima[0]]['price']
            hit=100*high>=a[m]['price']*(100+pct)
            counts['observedHit' if hit else 'noObservedHit']+=1
            if hit:
                hit_keys.add(k)
            if not dense:
                counts['sparseHits' if hit else 'sparseOthers']+=1
                continue
            x=a[m]['xrp']
            groups[m].append((k,x,hit))
    paired=[]
    available=Counter()
    indexes={k:sorted(a) for k,a in series.items()}
    identities=[]
    for m,rows in sorted(groups.items()):
        controls={k:x for k,x,hit in rows if not hit and available[k]<=m}
        for k,x,hit in sorted(rows):
            if not hit or available[k]>m:
                continue
            options=[(abs(math.log(y/x)),j) for j,y in controls.items() if .5*x<=y<=2*x]
            if not options:
                counts['noControl']+=1
                continue
            _,other=min(options)
            controls.pop(other)
            available[k]=available[other]=m+h+1
            paired.append(tuple(metrics(series[j],indexes[j],m+1,bursts.get(j,[])) for j in (k,other)))
            identities.append((m,k,other))
    result=dict(counts=dict(counts),distinctHitIssues=len(hit_keys),pairs=len(paired),
                pairedHitIssues=len({k for m,k,j in identities}),features=compare(paired))
    if detail:
        result.update(hitIssues=sorted(hit_keys),matches=identities)
    return result


def b8(data,series,minutes,bursts):
    folder=data/'b8-shadow'
    decisions={}
    for r in files(folder):
        if r['at']<=NOW and r['type']=='decision' and r['reason']=='qualified':
            require(r['id'] not in decisions,'duplicate decision')
            decisions[r['id']]=r
    rows=[r for r in records(folder/'portfolio.jsonl') if r['at']<=NOW]
    trades=list(closed(rows,decisions))
    entries=[r for r in rows if r['kind']=='entry']
    require(len(trades)==27 and len(entries)==27 and sum(t['net']>0 for t in trades)==8 and
            math.isclose(sum(t['net'] for t in trades),-1.6675702146353317,abs_tol=1e-8),
            'frozen B8 cohort mismatch')
    features=defaultdict(list)
    segments=defaultdict(list)
    previous=defaultdict(list)
    missing=0
    for t,r in zip(trades,entries):
        k=t['issue']
        d=decisions[r['id']]
        at=r['quote']['observedAtMs']
        require(d['key']==k and d['signalAt']<=at and d['at']<=r['at'],'misaligned B8 signal')
        m=at//M
        if all(i in minutes for i in range(m-60,m)):
            a=series.get(k,{})
            features['win' if t['net']>0 else 'loss'].append(metrics(a,sorted(a),m,bursts.get(k,[])))
        else:
            missing+=1
        updated=int(r['id'].split(':')[-1])!=d['signalAt']
        segments['updated' if updated else 'original'].append(t)
        xs=bursts.get(k,[])
        recent=bisect_left(xs,at)-bisect_left(xs,at-60*M)
        segments['acceptedBursts60m_'+str(min(3,recent))].append(t)
        prior=previous[k]
        segments['entry'+str(min(3,len(prior)+1))].append(t)
        prior.append(at)
        for n in (30,60):
            # Accepted B53 bursts already recorded before entry. No future evidence.
            xs=bursts.get(k,[])
            count=bisect_left(xs,at)-bisect_left(xs,at-n*1000)
            segments[f'prior{n}sBurst_{min(2,count)}'].append(t)
    def stats(ts):
        issues=Counter()
        for t in ts:
            issues[t['issue']]+=t['net']
        net=sum(issues.values())
        matched=[t for t in ts if 30 in t['alt']]
        return dict(paired30=len(matched),fixed30=rounded(sum(t['alt'][30] for t in matched)) if matched else None,
                    actualPaired=rounded(sum(t['net'] for t in matched)) if matched else None,
                    n=len(ts),wins=sum(t['net']>0 for t in ts),issues=len(issues),
                    net=rounded(net),exBest=rounded(net-max(issues.values())) if len(issues)>1 else None)
    medians={}
    for k in sorted({k for group in features.values() for f in group for k in f}):
        medians[k]=[]
        for label in ('win','loss'):
            xs=[f[k] for f in features[label] if k in f]
            medians[k].extend([len(xs),med(xs)])
    return dict(total=stats(trades),historyGaps=missing,features=medians,
                groups={k:stats(v) for k,v in segments.items()})


def audit93(rows):
    done={}
    bad=[]
    gaps=[]
    for r in rows:
        if r['at']>NOW:
            continue
        if r['type']=='gap':
            gaps.append([stamp(r['at']),r.get('reason','stream_silence')])
        if r['type']=='finish':
            done[r['id']]=r['reason']
        if r.get('bad'):
            bad.append(dict(id=r['id'],priorFinish=done.get(r['id']),
                            **{k:r.get(k) for k in ('kind','ledger','index','ratio','beforeX','oldX','x','beforeY','oldY','y')}))
    return dict(gaps=gaps,flagged=bad)


def report(root,detail=False):
    data=root/'data'
    s,minutes,bursts=load(data)
    out=dict(simulationOnly=True,cutoff=stamp(NOW),tapeStart=stamp(min(minutes)*M),
             minutes=len(minutes),issues=len(s),b8=b8(data,s,minutes,bursts),
             b93=audit93(files(data/'b93-recovery')))
    for h,p in TARGETS:
        out[f'{h}m/{p}%']=scan(s,minutes,bursts,h,p,detail)
    return out


if __name__=='__main__':
    cli=argparse.ArgumentParser()
    cli.add_argument('--root',type=Path,default=Path('.'))
    cli.add_argument('--detail',action='store_true')
    args=cli.parse_args()
    for k,v in report(args.root,args.detail).items():
        print(k,json.dumps(v,allow_nan=False))
