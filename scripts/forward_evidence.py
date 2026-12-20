"""Fixed 60-minute, one concurrent position per study. No optimization or orders."""
import argparse, collections, datetime, json, statistics, time
from pathlib import Path
from audit_b53_coverage import read

HOUR=3600000
WINDOWS=((60,20),(240,50),(1440,100),(1440,500))

def stamp(t):
    return datetime.datetime.fromtimestamp(t/1000,datetime.timezone.utc).isoformat()

def movers(records,events):
    # Endpoints must have actual swaps in both UTC minutes. Never carry a stale price forward.
    history={}
    seen=set()
    found=[]
    count=0
    eligible_pairs=collections.Counter()
    last=None
    for row in records:
        m=row['minute']
        if last is not None and m<=last:raise ValueError('duplicate or reversed tape minute')
        last=m
        count+=1
        bars={b['key']:b for b in row['bars']}
        history[m]=bars
        if len(history)>1441:del history[next(iter(history))]
        for minutes,threshold in WINDOWS:
            old=history.get(m-minutes,{})
            for k in bars.keys() & old.keys():
                a,b=old[k],bars[k]
                if a['xrp']<100 or b['xrp']<100:continue
                eligible_pairs[minutes,threshold]+=1
                gain=100*(b['price']/a['price']-1)
                identity=(k,minutes,threshold,m//1440)
                if gain<threshold or identity in seen:continue
                seen.add(identity)
                evidence=[kind for ts,kind in events.get(k,[]) if a['at']<=ts<=b['at']]
                found.append(dict(issue=k,minutes=minutes,threshold=threshold,
                    start=stamp(a['at']),end=stamp(b['at']),changePct=round(gain,2),
                    observed=sorted(set(evidence)) or ['no_matching_record_in_window']))
    return dict(tapeMinutes=count,comparablePairs={f'{m}m/{p}%':eligible_pairs[m,p] for m,p in WINDOWS},
                firstCrossingsPerUTCday=found)

def portfolio(episodes,now):
    # A fixed clock exit. Select chronologically before looking at samples.
    free=0
    values=[]
    missing=busy=pending=0
    by_issue=collections.Counter()
    capital=peak=1.0
    worst=0
    for ts,i,size,pct in sorted(episodes):
        if ts<free:
            busy+=1
            continue
        free=ts+HOUR+15000
        if free>now:
            pending+=1
            continue
        if pct is None:
            missing+=1
            continue
        # Additional adverse 1 percentage point plus 0.001 XRP per round trip.
        pnl=size*(pct-1)/100-0.001
        values.append(pnl)
        by_issue[i]+=pnl
        capital+=pnl
        peak=max(peak,capital)
        worst=max(worst,peak-capital)
    best=max(by_issue.values(),default=0)
    return dict(evaluated=len(values),pending=pending,overlapExcluded=busy,missing=missing,
        distinctIssues=len(by_issue),positive=sum(x>0 for x in values),
        stressedSumXRP=round(sum(values),6) if values else None,
        stressedMedianXRP=round(statistics.median(values),6) if values else None,
        withoutBestIssueXRP=round(sum(values)-best,6) if len(by_issue)>1 else None,
        observedExitDrawdownXRP=round(worst,6) if values else None)

def tape(root):
    folder=root/'market-tape'
    if folder.is_symlink() or not folder.is_dir():raise ValueError('market tape unavailable')
    for f in sorted(folder.glob('????-??-??.jsonl')):
        if f.is_symlink() or not f.is_file() or f.stat().st_size>32*1024*1024:raise ValueError('unsafe tape')
        with f.open() as stream:
            for line in stream:yield json.loads(line)

def report(root):
    now=int(time.time()*1000)
    side=list(read(root/'b53-observations'))
    since=min(r['atMs'] for r in side if r['type']=='session')
    lanes={r['id']:r['lane'] for r in side if r['type']=='attempt'}
    events=collections.defaultdict(list)
    groups=collections.defaultdict(list)
    for r in side:
        if r['type']=='skip':events[r['key']].append((r['atMs'],'skip/'+r['reason']))
    for baseline,rows in [(True,read(root/'b5-observations')),(False,side)]:
        watches={}
        decisions={}
        samples={}
        for r in rows:
            if r['atMs']<since or 'id' not in r:continue
            i=r['id']
            if r['type']=='watch':
                if i in watches:raise ValueError('duplicate watch')
                key=':'.join(i.split(':')[:2])
                watches[i]=key
                events[key].append((r['atMs'],'watch'))
            if i not in watches:continue
            if r['type']=='decision':
                events[watches[i]].append((r['atMs'],r['result']['status']))
                if r['result']['status']=='eligible':decisions[i]=r
            if r['type']=='estimate' and r['minutes']==60:
                if i in samples:raise ValueError('duplicate horizon')
                samples[i]=r
        for i,d in decisions.items():
            lane='A' if baseline else lanes[i]
            ts=d['entry']['observedAtMs']
            size=5 if baseline else min(5,d['entry']['poolXRP']*.001)
            e=samples.get(i)
            if e and (abs(e['sizeXRP']-size)>1e-8 or not ts+HOUR<=e['quote']['observedAtMs']<=ts+HOUR+15000):
                raise ValueError('estimate inconsistent with decision')
            groups[lane].append((ts,watches[i],size,e['returnPct'] if e else None))
    return dict(since=stamp(since),asOf=stamp(now),fixed60m={k:portfolio(groups[k],now) for k in 'ABCD'},
                coverage=movers(tape(root),events),liveAuthorized=False)

if __name__=='__main__':
    p=argparse.ArgumentParser(description=__doc__)
    p.add_argument('--data',type=Path,default=Path('data'))
    print(json.dumps(report(p.parse_args().data),indent=2,allow_nan=False))
