"""Read-only, paired four-hour exit study. Research only, never places orders.

The fixed exits use journal quotes. Adaptive triggers consume closed UTC minute
bars and use only the immediately following minute for an estimated exit.
Unobserved minutes cannot trigger. Missing next bars are never forward filled.
Tape estimates hold the entry fee constant. No transfer fees or fill guarantee.
"""
import collections
import json
import math
import time
from pathlib import Path
from audit_b53_coverage import read
from forward_evidence import tape,stamp

MIN=60000
END=240*MIN
POLICIES=('fixed60','fixed240','trail','half_then_trail')

def swap(amount,x,y,fee):
    if not all(math.isfinite(v) and v>0 for v in (amount,x,y)) or not 0<=fee<=1000:
        raise ValueError('invalid reserves')
    net=amount*(1-fee/100000)
    return y*(net/(x+net))

def replay(policy,entry,size,quotes,bars):
    fee=entry['tradingFeeUnits']
    tokens=swap(size,entry['poolXRP'],entry['poolTokens'],fee)
    start=entry['observedAtMs']
    cash=0
    sells=0
    left=1
    peak=1
    pending=None
    def estimate(q,fraction):
        return swap(tokens*fraction,q['poolTokens'],q['poolXRP'],q['tradingFeeUnits'])
    def finish(reason):
        return dict(reason=reason,stressedXRP=cash-size-0.01*size-0.001*sells)
    if policy in ('trail','half_then_trail'):
        for m,b in sorted(bars.items()):
            # The signal bar must close after entry, and the execution bar
            # must finish before the scheduled four-hour close.
            if b['at']<=start or (m+1)*MIN>start+END:continue
            q=dict(poolXRP=b['xrp'],poolTokens=b['xrp']/b['price'],tradingFeeUnits=fee)
            if pending:
                due,fraction,reason=pending
                if m!=due:return dict(reason='missing_next_bar')
                cash+=estimate(q,fraction)
                sells+=1
                left-=fraction
                pending=None
                if left==0:return finish(reason)
            if (m+2)*MIN>start+END:continue
            value=estimate(q,1)/size
            peak=max(peak,value)
            if b['xrp']<=entry['poolXRP']*.85:
                pending=(m+1,left,'reserve_drop')
            elif value<=.90:
                pending=(m+1,left,'loss_limit')
            elif peak>=1.10 and value<=peak*.90:
                pending=(m+1,left,'trailing_exit')
            elif policy=='half_then_trail' and left==1 and value>=1.15:
                pending=(m+1,.5,'half')
        if pending:return dict(reason='missing_next_bar')
    horizon=60 if policy=='fixed60' else 240
    if horizon not in quotes:return dict(reason='missing_scheduled_quote')
    cash+=estimate(quotes[horizon],left)
    sells+=1
    return finish('scheduled_'+str(horizon))

def report(root,now):
    extra=list(read(root/'b53-observations'))
    since=min(e['atMs'] for e in extra if e['type']=='session')
    lanes={e['id']:e['lane'] for e in extra if e['type']=='attempt'}
    cases={}
    for baseline,events in [(True,read(root/'b5-observations')),(False,extra)]:
        watched=set()
        for e in events:
            if e['atMs']<since or e['atMs']>now or 'id' not in e:continue
            i=e['id']
            if e['type']=='watch':watched.add(i)
            if i not in watched:continue
            lane='A' if baseline else lanes[i]
            k=(lane,i)
            if e['type']=='decision' and e['result']['status']=='eligible':
                if k in cases:raise ValueError('repeated decision')
                cases[k]=(e['entry'],{})
            if e['type']=='estimate' and k in cases:
                entry,quotes=cases[k]
                q=e['quote']
                h=e['minutes']
                if h in quotes or not 0<=q['observedAtMs']-entry['observedAtMs']-h*MIN<=15000:
                    raise ValueError('duplicate or mistimed observation')
                quotes[h]=q
    wanted={':'.join(i.split(':')[:2]) for _,i in cases}
    prices=collections.defaultdict(dict)
    if wanted:
        for r in tape(root):
            m=r['minute']
            if (m+1)*MIN>now:continue
            for b in r['bars']:
                k=b['key']
                if k not in wanted:continue
                if b['at']//MIN!=m or m in prices[k]:raise ValueError('ambiguous price minute')
                prices[k][m]=b
    result={}
    for lane in 'ABCD':
        free=0
        summary=collections.Counter()
        pairs=[]
        totals=collections.Counter()
        for (l,i),(entry,quotes) in sorted(cases.items(),key=lambda x:(x[1][0]['observedAtMs'],x[0])):
            if l!=lane:continue
            ts=entry['observedAtMs']
            if ts<free:
                summary['overlapping']+=1
                continue
            free=ts+END+15000
            if free>now:
                summary['pending']+=1
                continue
            key=':'.join(i.split(':')[:2])
            size=5 if l=='A' else min(5,entry['poolXRP']*.001)
            bars={m:b for m,b in prices[key].items() if ts<b['at'] and (m+1)*MIN<=ts+END}
            if not bars:
                summary['no_tape']+=1
                continue
            runs={p:replay(p,entry,size,quotes,bars) for p in POLICIES}
            complete=all('stressedXRP' in r for r in runs.values())
            summary['paired' if complete else 'incomplete']+=1
            if complete:
                for p,r in runs.items():totals[p]+=r['stressedXRP']
            pairs.append(dict(id=i,observedMinutes=len(bars),paired=complete,models=runs))
        result[lane]=dict(counts=dict(summary),pairedStressedXRP=dict(totals) or None,episodes=pairs)
    return dict(since=stamp(since),asOf=stamp(now),researchOnly=True,lanes=result)

if __name__=='__main__':
    print(json.dumps(report(Path('data'),int(time.time()*1000)),indent=2,allow_nan=False))
