"""Offline, independent counterfactual launch scenarios. No transactions or RPC."""
from pathlib import Path
from itertools import product
from collections import Counter
import argparse,json,math,time

POLICIES={'short':(.10,.05,.04,60),'medium':(.20,.08,.07,180),'long':(.40,.12,.10,300)}
HORIZON=7200000

def swap(a,x,y,fee):
    net=a*(1-fee/100000)
    out=y*(net/(x+net))
    if not 0<out<y:raise ValueError('invalid reserves')
    return out

def simulate(p,mode,delay,size,policy):
    launch=p['launch']
    fee=launch['fee']
    tp,sl,trail,hold=POLICIES[policy]
    signal=launch if mode=='launch' else None
    buys=set()
    entry=None
    trigger=None
    peak=1
    for e in p['events']:
        t=e['at']
        if entry is None:
            if e['type']=='withdraw':return 'withdraw_before_entry',None
            if signal is None:
                if t-launch['at']>30000:return 'unconfirmed',None
                if e['side']=='xrp_inflow':buys.add(e['hash'])
                if len(buys)>=2:signal=e
                continue
            due=signal['at']+delay*1000
            if t>due+15000:return 'no_entry_sample',None
            if t<due or e['ledger']<=signal['ledger']:continue
            if size>e['xrp']*.005:return 'size_cap',None
            entry=e
            tokens=swap(size,e['xrp'],e['tokens'],fee)
            end=t+hold*1000
            continue
        if trigger is None and t>=end:
            trigger=(end,entry['ledger'],'timeout')
        if e['type']=='withdraw':
            if e['removed']:return 'pool_deleted',-size*1.01
            if trigger is None:trigger=(t,e['ledger'],'withdraw')
            continue
        if e['ledger']<=entry['ledger']:continue
        value=swap(tokens,e['tokens'],e['xrp'],fee)
        if trigger:
            at,ledger,why=trigger
            if t>at+15000:return 'unpriced_exit',-size*1.01
            if t<at+2000 or e['ledger']<=ledger:continue
            return why,value-size*1.01-.001
        ratio=value/size
        peak=max(peak,ratio)
        why=('target' if ratio>=1+tp else 'stop' if ratio<=1-sl else
             'trail' if peak>1 and ratio<=peak*(1-trail) else None)
        if why:trigger=(t,e['ledger'],why)
    if entry:return 'unpriced_exit',-size*1.01
    return ('no_entry_sample' if signal else 'unconfirmed'),None

def collect(rows,now):
    active={}
    finished=[]
    stats=Counter()
    last=0
    for r in rows:
        t=r['at']
        if t>now:break
        if r['schema']!=1 or t<last:raise ValueError('invalid chronology')
        last=t
        kind=r['type']
        if kind in ('session','gap'):
            stats['interrupted']+=len(active)
            active.clear()
            stats[kind]+=1
            continue
        if kind=='pulse':
            for k,p in list(active.items()):
                if t-p['launch']['at']>=HORIZON:finished.append(active.pop(k))
            continue
        if kind=='unresolved_create':
            stats[kind]+=1
            continue
        k=r['id']
        if kind=='launch':
            if k in active:raise ValueError('duplicate launch')
            active[k]=dict(launch=r,events=[],seen=set())
            stats['launches']+=1
        elif kind=='interrupted':
            active.pop(k,None)
            stats[kind]+=1
        elif kind in ('swap','withdraw'):
            p=active[k]
            prev=p['events'][-1] if p['events'] else p['launch']
            if (r['ledger'],r['index'])<=(prev['ledger'],prev['index']) or r['hash'] in p['seen']:
                raise ValueError('out of order or duplicate event')
            p['seen'].add(r['hash'])
            p['events'].append(r)
        else:raise ValueError('unknown event')
    stats['pending']=len(active)
    stats['complete2h']=len(finished)
    stats['lastJournalAgeSec']=(now-last)/1000 if last else None
    return finished,dict(stats)

def report(rows,now):
    pools,stats=collect(rows,now)
    counts=Counter()
    for p in pools:
        events=p['events']
        counts['no_swaps']+=not any(e['type']=='swap' for e in events)
        counts['any_withdrawal']+=any(e['type']=='withdraw' for e in events)
        counts['deleted']+=any(e.get('removed') for e in events)
        counts['large_xrp_withdrawal']+=any((e.get('xrpDrop') or 0)>=.50 for e in events)
        peak=0
        for e in events:
            if e['type']!='swap':continue
            price=e['xrp']/e['tokens']
            peak=max(peak,price)
            if price<=peak*.2:
                counts['observed_80pct_fall_from_peak']+=1
                break
    results=[]
    if pools:
        for mode,delay,size,policy in product(('launch','confirmed'),(5,10,20,30),(.1,.25,.5),POLICIES):
            outcomes=Counter()
            values=[]
            for p in pools:
                reason,v=simulate(p,mode,delay,size,policy)
                outcomes[reason]+=1
                if v is not None:values.append(v)
            results.append(dict(mode=mode,delay=delay,size=size,policy=policy,entries=len(values),
                positive=sum(v>0 for v in values),stressNetXRP=round(sum(values),7) if values else None,
                outcomes=dict(outcomes)))
    return dict(simulationOnly=True,coverage=stats,observations=dict(counts),scenarios=results)

def read(folder):
    if not folder.is_dir() or folder.is_symlink():raise ValueError('B9 capture unavailable')
    for f in sorted(folder.glob('????-??-??.jsonl')):
        s=f.lstat()
        if f.is_symlink() or not f.is_file() or s.st_nlink!=1 or s.st_mode&0o077 or s.st_size>33554432:
            raise ValueError('unsafe journal')
        with f.open() as stream:
            for line in stream:
                if not line.endswith('\n'):raise ValueError('partial record')
                yield json.loads(line)

if __name__=='__main__':
    args=argparse.ArgumentParser()
    args.add_argument('--root',type=Path,default=Path('.'))
    args.add_argument('--all',action='store_true')
    a=args.parse_args()
    result=report(read(a.root/'data/b9-launch'),int(time.time()*1000))
    if not a.all:
        result['scenarios']=[s for s in result['scenarios'] if s['size']==.1 and s['policy']=='medium']
    print(json.dumps(result,indent=2,allow_nan=False))
