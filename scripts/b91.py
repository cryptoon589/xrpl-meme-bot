"""Read-only B9.1 replay. No network, order logic or modification of journals."""
import argparse
import itertools
import json
import math
import time
from collections import Counter
from pathlib import Path
from b9_report import read, collect, swap, POLICIES

def price(e):
    return e['xrp']/e['tokens']

def bars(pool):
    launch=pool['launch']
    if not 0<=launch['fee']<=1000:raise ValueError('invalid fee')
    for e in [launch]+pool['events']:
        if e['type']!='withdraw' and not all(math.isfinite(e[k]) and e[k]>0 for k in ('xrp','tokens')):
            raise ValueError('invalid reserves')
    out=[]
    for ledger,group in itertools.groupby(pool['events'],key=lambda e:e['ledger']):
        g=list(group)
        swaps=[e for e in g if e['type']=='swap']
        withdrawals=[e for e in g if e['type']=='withdraw']
        if any(e['side'] not in ('xrp_inflow','xrp_outflow') or not math.isfinite(e['volume']) or e['volume']<=0 for e in swaps):
            raise ValueError('bad swap')
        net=sum(e['volume']*(1 if e['side']=='xrp_inflow' else -1) for e in swaps)
        out.append(dict(n=ledger,at=g[-1]['at'],quotes=swaps,withdraw=bool(withdrawals),
            removed=any(e['removed'] for e in withdrawals),net=net,
            buys=sum(e['side']=='xrp_inflow' for e in swaps),
            unknown=any(e['xrpDrop'] is None for e in withdrawals),
            large=any((e['xrpDrop'] or 0)>=.25 for e in withdrawals)))
    return out

def audit(l,bs):
    # Only compare the first swap against creation. An intervening deposit is unobserved.
    for b in bs:
        if b['withdraw']:return 'withdrawal_before_clean_sample',None
        if b['quotes']:
            q=b['quotes'][0]
            k=q['xrp']*q['tokens']/(l['xrp']*l['tokens'])
            dx=q['volume']*(1 if q['side']=='xrp_inflow' else -1)
            if abs(k-1)>.05 or not math.isclose(q['xrp']-dx,l['xrp'],abs_tol=.00001):
                return 'reserve_mismatch',k
            return 'consistent_first_swap',k
    return 'no_sample',None

def signal(l,bs,mode,wait=0,relaxed=False):
    start=l['at']
    if mode=='launch':return (start,l['ledger']),'signal'
    peak=low=None
    prev=None
    streak=buys=0
    for b in bs:
        age=b['at']-start
        if age>(30000 if mode=='confirmed' else 900000):break
        if b['withdraw']:
            if not relaxed or b['removed'] or b['large']:return None,'withdrawal'
            low=prev=None
            streak=0
            continue
        if not b['quotes']:continue
        buys+=b['buys']
        if mode=='confirmed':
            if buys>=2:return (b['at'],b['n']),'signal'
            continue
        q=b['quotes'][-1]
        p=price(q)
        if age<=60000 and p>=price(l)*1.25 and (peak is None or p>peak):
            peak=p
            low=None
            streak=0
        if peak is None:continue
        if p<=peak*.8 and (low is None or p<=low):
            low=p
            streak=0
        elif low is not None:
            streak=streak+1 if prev is not None and p>prev and b['net']>0 else 0
            if (age>=wait*1000 and streak>=2 and p>=low*1.05 and p<peak
                    and q['xrp']>=l['xrp']*.75):
                return (b['at'],b['n']),'signal'
        prev=p
    return None,'no_signal'

def choose(b,order,amount,fee,buy):
    quotes=b['quotes']
    if order=='first':return quotes[0]
    if order=='last':return quotes[-1]
    return min(quotes,key=lambda q:swap(amount,q['xrp'],q['tokens'],fee) if buy
               else swap(amount,q['tokens'],q['xrp'],fee))

def replay(l,bs,sig,delay=0,lag=1,order='last',size=.1,policy='medium'):
    # lag counts actual ledger indices, not the number of observed swaps.
    ts,n=sig
    due=ts+delay*1000
    fee=l['fee']
    tp,stop,trail,hold=POLICIES[policy]
    entry=None
    pending=None
    peak=1
    def close(reason,pnl,exitbar=None):
        return dict(reason=reason,net=round(pnl,9),entryLedger=entry['n'],
                    entrySec=(entry['at']-l['at'])/1000,
                    exitLedger=exitbar['n'] if exitbar else None)
    for b in bs:
        t=b['at']
        if b['n']<n:continue
        if b['n']==n:
            if b['withdraw']:return dict(reason='withdrawal_before_entry')
            continue
        if entry is None:
            if t>due+15000:break
            if b['withdraw']:return dict(reason='withdrawal_before_entry')
            if b['n']<n+lag or t<due or not b['quotes']:continue
            # Do not use an earlier swap if the clock deadline splits the ledger.
            if b['quotes'][0]['at']<due:continue
            q=choose(b,order,size,fee,True)
            if size>.005*q['xrp']:return dict(reason='size_cap')
            tokens=swap(size,q['xrp'],q['tokens'],fee)
            entry=b
            end=t+hold*1000
            previous=b['n']
            continue
        if not pending and t>=end:pending=(end,previous,'timeout')
        if pending and t>pending[0]+15000:break
        if b['removed']:return close('pool_deleted',-size*1.01,b)
        if b['withdraw']:
            if not pending:pending=(t,b['n'],'withdrawal')
            continue
        if pending:
            at,ledger,reason=pending
            if b['n']<ledger+lag or b['quotes'][0]['at']<at+2000:continue
            q=choose(b,order,tokens,fee,False)
            return close(reason,swap(tokens,q['tokens'],q['xrp'],fee)-size*1.01-.001,b)
        previous=b['n']
        q=b['quotes'][-1]
        v=swap(tokens,q['tokens'],q['xrp'],fee)/size
        peak=max(peak,v)
        why=('target' if v>=1+tp else 'stop' if v<=1-stop else
             'trail' if peak>1 and v<=peak*(1-trail) else None)
        if why:pending=(t,b['n'],why)
    return close('unpriced_exit',-size*1.01) if entry else dict(reason='no_entry_sample')

def label(c):
    return bytes.fromhex(c).rstrip(b'\0').decode(errors='replace') if len(c)==40 else c

def study(pools,size=.1,policy='medium',detail=False):
    profiles=[]
    by={}
    for pool in pools:
        l=pool['launch']
        bs=bars(pool)
        quality,k=audit(l,bs)
        profile=dict(token=label(l['currency']),issuer=l['issuer'],launchLedger=l['ledger'],
          initialXRP=l['xrp'],audit=quality,firstKRatio=round(k,5) if k is not None else None,
          withdrawalLedgers=[b['n']-l['ledger'] for b in bs if b['withdraw']],
          unknownWithdrawals=sum(b['unknown'] for b in bs),recovery={})
        profiles.append(profile)
        models=[(m,d,False) for m in ('launch','confirmed') for d in (5,10,20,30)]
        models += [('recovery',d,r) for d in (30,60,120,300) for r in (False,True)]
        for mode,d,relaxed in models:
            sig,why=signal(l,bs,mode,d,relaxed)
            key=mode+('_sensitivity' if relaxed else '')+'_'+str(d)
            if mode=='recovery':
                profile['recovery'][key]=round((sig[0]-l['at'])/1000,3) if sig else why
            for lag,order in itertools.product((1,2,3),('first','last','adverse')):
                result=(replay(l,bs,sig,0 if mode=='recovery' else d,lag,order,size,policy)
                        if sig else dict(reason=why))
                if 'net' in result and (detail or (lag==1 and d in (5,30) and mode!='recovery')):
                    profile.setdefault('diagnostics',{})[f'{key}/{lag}/{order}']=result
                group=by.setdefault((key,lag,order),[])
                if quality=='consistent_first_swap':group.append(result)
    results=[]
    for (key,lag,order),group in by.items():
        net=[r['net'] for r in group if 'net' in r]
        if not detail and order=='first':continue
        if not detail and not net:continue
        results.append(dict(model=key,minLedgerLag=lag,order=order,entries=len(net),
            positive=sum(x>0 for x in net),stressNetXRP=round(sum(net),8) if net else None,
            outcomes=dict(Counter(r['reason'] for r in group))))
    return dict(simulationOnly=True,size=size,policy=policy,quality=dict(Counter(p['audit'] for p in profiles)),
        profiles=profiles,consistentOnly=results)

if __name__=='__main__':
    cli=argparse.ArgumentParser()
    cli.add_argument('--root',type=Path,default=Path('.'))
    cli.add_argument('--detail',action='store_true')
    cli.add_argument('--size',type=float,choices=(.1,.25,.5),default=.1)
    cli.add_argument('--policy',choices=POLICIES,default='medium')
    a=cli.parse_args()
    pools,c=collect(read(a.root/'data/b9-launch'),int(time.time()*1000))
    print(json.dumps(dict(coverage=c,**study(pools,a.size,a.policy,a.detail)),indent=2,allow_nan=False))
