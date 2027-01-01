"""B11.2 read-only replay of the first B11.1 report. Times UTC in ms."""
import argparse
import json
import math
import stat
from collections import Counter, defaultdict
from datetime import datetime, timezone
from pathlib import Path

END = 1798766014037
M = 60000
H = 60*M
RULES = ('time5','time10','time15','time30','tp5','tp10','tp15','tp20',
         'trail3','trail5','trail8','half10','protect5','stop5','stop8','stop10')


def require(ok, message):
    if not ok:
        raise ValueError(message)


def stamp(t):
    return datetime.fromtimestamp(t/1000, timezone.utc).strftime('%m-%d %H:%M:%S')


def rows(folder, single=False):
    require(folder.is_dir() and not folder.is_symlink(), 'unsafe directory '+str(folder))
    paths = [folder/'events.jsonl'] if single else sorted(folder.glob('????-??-??.jsonl'))
    require(paths, 'missing journal '+str(folder))
    for path in paths:
        s = path.lstat()
        require(stat.S_ISREG(s.st_mode) and s.st_nlink == 1 and not s.st_mode & 0o077
                and s.st_size <= 33554432, 'unsafe journal '+str(path))
        with path.open() as stream:
            for line in stream:
                require(line.endswith('\n'), 'partial line, retry')
                r = json.loads(line)
                if folder.name != 'market-tape':
                    require(r.get('schema') == 1, 'unexpected schema')
                yield r


def group(events):
    signals, waiting, opened = [], {}, {}
    last = 0
    for seq, r in enumerate(events, 1):
        if r['at'] > END:
            break
        require(r['seq'] == seq and r['simulationOnly'] is True and last <= r['at'], 'bad sequence')
        last = r['at']
        k, lane = r['type'], r.get('lane')
        if k in ('session','gap'):
            for t in waiting.values():
                t['status'] = 'interrupted'
            waiting.clear()
            for t in opened.values():
                t['gap'] = True
        elif k == 'signal':
            signals.append(dict(signal=r, status='pending', points=[], gap=False))
        elif k in ('queue','occupied'):
            t = signals[-1]
            require(all(t['signal'][f] == r[f] for f in ('anchor','key','lane')), 'signal mismatch')
            if k == 'occupied':
                t['status'] = k
            else:
                require(lane not in waiting and lane not in opened, 'overlap')
                waiting[lane] = t
                t['queue'] = r
        elif k in ('skip','entry'):
            t = waiting.pop(lane)
            require(t['signal']['key'] == r['key'], 'queue mismatch')
            t['status'] = r.get('reason','open')
            if k == 'entry':
                t['entry'] = r
                opened[lane] = t
        elif k in ('sample','mark','liquidity','close'):
            t = opened[lane]
            require(t['signal']['key'] == r['key'], 'position mismatch')
            if k == 'close':
                t.update(close=r,status=r['reason'])
                del opened[lane]
            else:
                t['points'].append(r)
    return signals


def budget(queue, history):
    # Sweep boundaries of all known restrictions, without assuming a tick ran.
    a, z = queue['at'], queue['due']+3*M
    require(a < z, 'late queue')
    relevant = [(t,k) for t,k in history if a-H < t < z]
    edges = {a,z}
    for t,k in relevant:
        edges.update(x for x in (t,t+2000,t+120000,t+H) if a < x < z)
    edges = sorted(edges)
    duration = Counter()
    for left,right in zip(edges,edges[1:]):
        current = [(t,k) for t,k in relevant if left-H < t <= left]
        counts = Counter(k for t,k in current if k != 'backoff')
        total = sum(counts.values())
        extra = total-counts['baseline']-counts['b7_monitor']
        blocks = []
        if extra >= 18:
            blocks.append('extra18')
        if total >= 60:
            blocks.append('global60')
        if total-counts['b7_monitor'] >= 36:
            blocks.append('nonMonitor36')
        if any(left-t < (120000 if k=='backoff' else 2000) for t,k in current):
            blocks.append('spacingOrBackoff')
        for b in blocks or ['unexplained']:
            duration[b] += right-left
    return dict(windowSec=round((z-a)/1000,3), **{k:round(v/1000,3) for k,v in duration.items()},
                atQueue=dict(Counter(k for t,k in relevant if t<=a)))


def sell(tokens, x, y, fee):
    require(all(math.isfinite(v) and v>0 for v in (x,y,tokens)) and 0<=fee<=1000,'bad reserves')
    amount = tokens*(1-fee/100000)
    return max(0,x*amount/(y+amount)-.001)


def quote(point, tokens):
    q = point['quote']
    return sell(tokens,q['poolXRP'],q['poolTokens'],q['tradingFeeUnits'])


def proxy(bar,tokens):
    return sell(tokens,bar['xrp'],bar['xrp']/bar['price'],1000)


def intact(minutes, a, z):
    return all(m in minutes for m in range(a//M,z//M+1))


def missed(t, bars, minutes, gaps):
    q = t['queue']
    start = q['at']+5000
    first = next((b for b in bars if start<=b['at']<q['due']+3*M),None)
    if not first:
        return 'no_entry_sample'
    x = first['xrp']
    lo,hi,cap = (200,900,.5) if q['lane']=='B' else (100,200,.1)
    if not lo<=x<hi or x<q['xrp']*.85:
        return 'reserve_guard'
    due = first['at']+30*M
    if due+3*M>END:
        return 'pending'
    last = next((b for b in bars if due+5000<=b['at']<due+3*M),None)
    if not last:
        return 'no_exit_sample'
    if not intact(minutes,q['at'],last['at']) or any(q['at']<=g<=last['at'] for g in gaps):
        return 'gap'
    size = min(cap,x*.001)
    amount = size*.99
    tokens = x/first['price']*amount/(x+amount)
    return dict(proxyNet=round(proxy(last,tokens)-size*1.01,7),size=round(size,6),
                entry=stamp(first['at']),exit=stamp(last['at']))


def replay(t, rule, bars, minutes):
    e,c = t['entry'],t['close']
    if rule=='time30':
        return c['net'],'baseline'
    if t['gap'] or c['reason']!='priced':
        return None,'interrupted_or_unpriced'
    target = None
    fraction = 1
    if rule.startswith('time'):
        target = e['at']+int(rule[4:])*M
    else:
        high = 0
        for p in t['points']:
            if 'move' not in p or p['at']>=e['due']:
                continue
            move = 100*p['move']
            high = max(high,move)
            if rule.startswith('tp'):
                trigger = move>=int(rule[2:])
            elif rule.startswith('stop'):
                trigger = move<=-int(rule[4:])
            elif rule.startswith('trail'):
                trigger = high>=5 and 100+move<=(100+high)*(1-int(rule[5:])/100)
            elif rule=='protect5':
                trigger = high>=5 and move<=0
            else:
                trigger = move>=10
                fraction = .5
            if trigger:
                target = p['at']
                break
    if target is None:
        return c['net'],'no_observed_trigger'
    # Trigger becomes known on journal append. Never sell at that sample.
    lower, upper = target+5000, min(target+3*M,c['at'])
    options = [(b['at'], 'tape', b) for b in bars if lower<=b['at']<upper]
    for p in t['points']:
        if p['type']=='mark' and 'quote' in p and lower<=p['quote']['observedAtMs']<upper:
            options.append((p['quote']['observedAtMs'],'snapshot',p))
    if not options:
        return None,'missing_delayed_price'
    at,source,r = min(options,key=lambda x:x[0])
    if not intact(minutes,target,at) or any(p['type']=='liquidity' and p['at']<=at for p in t['points']):
        return None,'gap_or_liquidity'
    tokens = e['tokens']*fraction
    value = proxy(r,tokens) if source=='tape' else quote(r,tokens)
    if fraction<1:
        value += quote(c,tokens)
    return value-e['size']*1.01,source


def compare(trades, series, minutes, rule):
    reasons, issues = Counter(),defaultdict(float)
    actual, net, loss = 0.,0.,0.
    n = 0
    for t in trades:
        e = t['entry']
        value,reason = replay(t,rule,series[e['key']],minutes)
        reasons[reason]+=1
        if value is None:
            loss -= e['size']*1.01
            continue
        actual += t['close']['net']
        net += value
        issues[e['key']] += value
        n += 1
    return dict(paired=n, outcomes=dict(reasons),net=round(net,7) if n else None,
                delta=round(net-actual,7) if n else None,
                exBest=round(net-max(issues.values()),7) if len(issues)>1 else None,
                missingAsLoss=round(net+loss,7) if trades else None)


def report(root):
    data = root/'data'
    events = [r for r in rows(data/'b111-shadow',True) if r['at']<=END]
    trades = group(events)
    require(trades,'No signals at cutoff')
    start = events[0]['at']
    gaps = [r['at'] for r in events if r['type'] in ('gap','session')]
    history = []
    for name in ('b5-observations','b53-observations'):
        for r in rows(data/name):
            if start-H<=r['atMs']<=END and r['type'] in ('rpc','backoff'):
                k = 'baseline' if name=='b5-observations' else r.get('purpose','b53')
                history.append((r['atMs'],'backoff' if r['type']=='backoff' else k))
    series, minutes = defaultdict(list),set()
    keys = {t['signal']['key'] for t in trades}
    for r in rows(data/'market-tape'):
        m = r['minute']
        if m<start//M or (m+1)*M>END:
            continue
        require(m not in minutes,'duplicate minute')
        minutes.add(m)
        for b in r['bars']:
            if b['key'] in keys:
                a = series[b['key']]
                require(b['at']//M==b['minute']==m and (not a or a[-1]['minute']<m)
                        and all(math.isfinite(b[f]) and b[f]>0 for f in ('price','xrp')), 'bar mismatch')
                a.append(b)
    launches = {}
    for r in rows(data/'b9-launch'):
        if r['at']>END:
            continue
        if r['type']=='launch' and r['currency'] in ('PIT','504954'+'0'*34):
            launches[r['id']] = dict(key=r['currency']+':'+r['issuer'],xrp=r['xrp'],swaps=0)
        if r['type']=='swap' and r.get('id') in launches:
            launches[r['id']]['swaps'] += 1
    print('SIMULATION ONLY | UTC cutoff',stamp(END),'| signals',len(trades),'| tape minutes',len(minutes))
    print('PIT',json.dumps(list(launches.values())))
    print('RPC counts since session',dict(Counter(k for t,k in history if t>=start)))
    print('Budget seconds overlap. Unexplained includes unlogged scheduler conditions.')
    coverage = Counter()
    for t in trades:
        s = t['signal']
        key = s['key']
        print(stamp(s['at']),s['lane'],key,t['status'])
        if t['status']=='entry_deadline':
            audit = budget(t['queue'],history)
            coverage['deadlines'] += 1
            coverage['fullyCoveredByLoggedLimits'] += int('unexplained' not in audit)
            coverage['extra18EntireWindow'] += int(audit.get('extra18') == audit['windowSec'])
            result = missed(t,series[key],minutes,gaps)
            coverage['pricedProxy' if isinstance(result,dict) else result] += 1
            print(' budget',json.dumps(audit),'missed proxy',json.dumps(result))
        if 'close' in t:
            e,c = t['entry'],t['close']
            moves = [(stamp(p['at']),p['type'],round(p['move']*100,4)) for p in t['points'] if 'move' in p]
            print(' sampled spot pct',moves,'net XRP',round(c['net'],7))
            if c['reason']=='priced':
                require(abs(quote(c,e['tokens'])-e['size']*1.01-c['net'])<1e-8,'baseline mismatch')
                q = c['quote']
                print(' exit spot pct',round(100*(q['poolXRP']/q['poolTokens']/e['price']-1),4))
    print('Deadline coverage',dict(coverage))
    for lane in 'BC':
        closed = [t for t in trades if 'close' in t and t['entry']['lane']==lane]
        print('Lane',lane,'closed',len(closed),'| paired net and delta vs recorded 30m XRP')
        for rule in RULES:
            print(rule,json.dumps(compare(closed,series,minutes,rule)))


if __name__=='__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--root',type=Path,default=Path.cwd())
    report(parser.parse_args().root)
