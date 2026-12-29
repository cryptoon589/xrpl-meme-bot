"""Read-only common-period portfolio review and independent B93 observations."""
import argparse
import json
import time
from collections import Counter
from pathlib import Path
from b8_report import portfolio, records, stamp


def journal(folder, now):
    if folder.is_symlink() or not folder.is_dir():
        raise ValueError('unsafe or missing folder')
    last = 0
    for f in sorted(folder.glob('????-??-??.jsonl')):
        for r in records(f):
            if r['at'] < last:
                raise ValueError('clock reversal')
            last = r['at']
            if last <= now:
                yield r


def launches(rows):
    pools = {}
    counts = Counter()
    for r in rows:
        if r.get('simulationOnly') is not True:
            raise ValueError('expected B93 simulation')
        kind = r['type']
        counts[kind] += 1
        if kind in ('gap','session'):
            for p in pools.values():
                if p['status']=='watch':
                    p['status']='interrupted'
            continue
        k = r['id']
        if kind=='launch':
            if k in pools:
                raise ValueError('duplicate launch')
            pools[k] = dict(issue=r['currency']+':'+r['issuer'], status='watch',
                            start=r['at'], earlySells=0, earlyIssuerSells=0,
                            earlyCreatorSells=0, largestRemoval=0, actorXRP=Counter(),
                            unknownActorXRP=0, deposits=0, withdrawals=0, deleted=False,
                            suspect=False, quotes=[], stressNetXRP=None)
            continue
        p = pools[k]
        p['suspect'] |= bool(r.get('bad'))
        if kind=='snapshot':
            p['quotes'].append(dict(phase=r['phase'], delayMs=r['at']-r['due']))
        elif kind=='finish':
            if p['status']!='watch':
                raise ValueError('duplicate or interrupted finish')
            p.update(status=r['reason'], stressNetXRP=r['stressNetXRP'])
        elif kind=='swap' and r['at']-p['start']<=60000 and r['x']<r['beforeX']:
            p['earlySells']+=1
            p['earlyIssuerSells']+=int(r['issuerInitiated'])
            p['earlyCreatorSells']+=int(r['creatorInitiated'])
        elif kind=='AMMDeposit':
            p['deposits']+=1
            amount=max(0,r['x']-r['beforeX'])
            if r.get('actor'):
                p['actorXRP'][r['actor']]+=amount
            else:
                p['unknownActorXRP']+=amount
        elif kind in ('AMMWithdraw','deleted'):
            p['withdrawals']+=1
            p['deleted'] |= kind=='deleted'
            p['largestRemoval']=max(p['largestRemoval'],1 if p['deleted'] else r['drop'])
    for p in pools.values():
        amounts=p.pop('actorXRP')
        total=sum(amounts.values())+p['unknownActorXRP']
        p['postLaunchDepositedXRP']=total
        p['largestKnownActorFraction']=max(amounts.values())/total if amounts and total else None
    values=[p['stressNetXRP'] for p in pools.values() if p['stressNetXRP'] is not None]
    return dict(events=dict(counts),outcomes=dict(Counter(p['status'] for p in pools.values())),
                pricedExits=sum(p['status']=='fixed_60' for p in pools.values()),
                stressNetXRP=sum(values) if values else None, pools=pools)


def report(data,now):
    first=next(journal(data/'b8-shadow',now),None)
    if not first or first['type']!='session':
        raise ValueError('missing B8 session')
    start=first['at']
    out=dict(simulationOnly=True, since=stamp(start), asOf=stamp(now), portfolios={})
    for key in ('b7','b8'):
        folder=data/(key+'-shadow')
        if folder.is_symlink():
            raise ValueError('unsafe ledger')
        out['portfolios'][key]=portfolio(records(folder/'portfolio.jsonl'),start,now)
    folder=data/'b93-recovery'
    if folder.is_symlink():
        raise ValueError('unsafe B93 folder')
    out['b93SeparateStudy']=launches(journal(folder,now)) if folder.exists() else 'no_journal'
    return out


if __name__=='__main__':
    cli=argparse.ArgumentParser()
    cli.add_argument('--root',type=Path,default=Path('.'))
    print(json.dumps(report(cli.parse_args().root/'data',int(time.time()*1000)),indent=2,allow_nan=False))
