"""Observation-only comparison. Count entries after start and show unresolved exposure."""
import collections
import json
import sys
import time
from pathlib import Path
from forward_evidence import movers, tape, stamp

def records(file):
    s=file.lstat()
    if file.is_symlink() or not file.is_file() or s.st_nlink!=1 or s.st_mode&0o077 or s.st_size>33554432:
        raise ValueError("unsafe journal")
    with file.open() as f:
        for line in f:
            if not line.endswith('\n'):raise ValueError('Incomplete row. Retry.')
            r=json.loads(line)
            if r.get('schema')!=1:raise ValueError('bad schema')
            yield r

def portfolio(rows,start,now):
    ids=set()
    pnl=collections.Counter()
    values=[]
    checks=missing=late=0
    last=None
    skips=0
    for r in rows:
        if r['at']>now:break
        if r['at']>=start:
            if r['kind']=='entry':ids.add(r['id'])
            if r['kind']=='skip':skips+=1
            if r['kind'] in ('mark','missing') and r['id'] in ids:
                checks+=1
                missing+=int(r['kind']=='missing')
                late+=int(r['at']-last['next']>=30000)
            if r['id'] in ids and 'profitXRP' in r:
                values.append(r['profitXRP'])
                pnl[':'.join(r['id'].split(':')[:2])]+=values[-1]
        last=r['position']
    return dict(entries=len(ids),closed=len(values),positive=sum(x>0 for x in values),
                closedNetXRP=sum(values) if values else None,issues=dict(pnl),
                excludingBestXRP=sum(values)-max(pnl.values()) if len(pnl)>1 else None,
                checks=checks,missing=missing,late30s=late,skips=skips,
                openId=last['id'] if last else None,carryInOpen=bool(last and last['id'] not in ids),
                overdueSec=max(0,now-last['next'])/1000 if last else 0)

def report(root,now):
    folder=root/'b8-shadow'
    if folder.is_symlink() or not folder.is_dir():raise ValueError('No safe B8 journal')
    counts=collections.Counter()
    events=collections.defaultdict(list)
    start=None
    for file in sorted(folder.glob('????-??-??.jsonl')):
        for r in records(file):
            if r['at']>now:continue
            if start is None:
                if r['type']!='session':raise ValueError('Missing B8 session')
                start=r['at']
            kind=r['type']+'/'+r['reason'] if 'reason' in r else r['type']
            counts[kind]+=1
            if 'key' in r:events[r['key']].append((r['at'],kind))
    if start is None:raise ValueError('B8 has not started')
    portfolios={}
    for name in ('b7','b8'):
        ledger=root/(name+'-shadow')/'portfolio.jsonl'
        if ledger.parent.is_symlink(): raise ValueError('Unsafe ledger')
        portfolios[name]=portfolio(records(ledger),start,now)
        if name=='b8':
            for r in records(ledger):
                if r['kind']=='entry' and start<=r['at']<=now:
                    events[':'.join(r['id'].split(':')[:2])].append((r['at'],'entry'))
    coverage=movers((r for r in tape(root) if r['minute']*60000>=start and (r['minute']+1)*60000<=now),events)
    return dict(simulationOnly=True,since=stamp(start),asOf=stamp(now),portfolios=portfolios,
                observations=dict(counts),coverage=coverage)

if __name__=='__main__':
    print(json.dumps(report(Path(sys.argv[1] if len(sys.argv)>1 else '.')/'data',int(time.time()*1000)),
                     indent=2,allow_nan=False))
