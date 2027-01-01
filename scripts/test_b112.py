"""Synthetic coverage, clock, portfolio and pricing regressions."""
import io
import json
from tempfile import TemporaryDirectory
from contextlib import redirect_stdout
from pathlib import Path
import b112 as b

M = b.M
T = (b.END//M-100)*M
q = dict(due=T,at=T,xrp=300,lane='B')
history = [(T-i*M,'b8') for i in range(1,19)]
assert b.budget(q,history)['extra18']==180
assert b.budget(q,history[:-1])['unexplained']==180
a = b.budget(q,history[:-1]+[(T-b.H+10000,'b8')])
assert a['extra18']==10 and a['unexplained']==170
assert b.budget(q,[(T,'backoff')])['unexplained']==60
assert b.budget(q,[(T+180000,'b8')])['unexplained']==180
assert b.budget(q,[(T-M,'baseline')]*36)['nonMonitor36']==180
assert b.budget(q,[(T-M,'b7_monitor')]*60)['global60']==180
assert 'extra18' not in b.budget(q,[(T-M,'b7_monitor')]*22)
key='PIT:rIssuer'
def event(kind,at,**kw):
    return dict(schema=1,simulationOnly=True,type=kind,at=at,key=key,lane='B',anchor=T//M-1,**kw)

def bar(at,x=300):
    return dict(at=at,minute=at//M,key=key,price=x/300,xrp=x)

def assign(events):
    for i,r in enumerate(events,1):
        r['seq']=i
    return events

quote=dict(poolXRP=300,poolTokens=300,tradingFeeUnits=500,observedAtMs=T+30*M)
net = b.sell(.29,300,300,500)-.3*1.01
ev=assign([event('session',T-M),event('signal',T),event('queue',T,due=T,xrp=300),
           event('entry',T,size=.3,tokens=.29,due=T+30*M,price=1),
           event('sample',T+5*M,move=.21),event('sample',T+7*M,move=-.09),
           event('close',T+30*M,net=net,quote=quote,reason='priced')])
trade=b.group(ev)[0]
minutes=set(range(T//M,T//M+70))
bars=[bar(T+5*M+4999,600),bar(T+5*M+5000,320),bar(T+7*M+5000,250)]
assert b.replay(trade,'tp10',bars,minutes)==(b.proxy(bars[1],.29)-.303,'tape')
assert b.replay(trade,'time5',bars,minutes)==b.replay(trade,'tp10',bars,minutes)
assert b.replay(trade,'tp10',bars[:1],minutes)[0] is None
assert b.replay(trade,'tp10',bars,set())[0] is None
assert b.replay(trade,'time30',bars,minutes)[0]==net
assert b.replay(trade,'stop5',bars,minutes)[0]<net
assert b.replay(trade,'protect5',bars,minutes)==b.replay(trade,'trail3',bars,minutes)
assert abs(b.replay(trade,'half10',bars,minutes)[0]-(b.proxy(bars[1],.145)+b.quote(ev[-1],.145)-.303))<1e-9
for name in b.RULES:
    assert b.compare([trade],{key:bars},minutes,name)['exBest'] is None
assert b.compare([trade],{key:[]},minutes,'tp10')['missingAsLoss']==-.303
miss=[bar(T+5000),bar(T+30*M+10000)]
assert b.missed(trade,miss,minutes,[])['proxyNet']<0
assert b.missed(trade,miss,minutes,[T+M])=='gap'
assert b.missed(trade,miss[:1],minutes,[])=='no_exit_sample'
assert b.missed(trade,[bar(T+5000,150)],minutes,[])=='reserve_guard'
assert b.group(assign(ev[:3]+[event('gap',T+M)]))[0]['status']=='interrupted'
assert b.group(assign(ev[:4]+[event('gap',T+M),ev[-1]]))[0]['gap']
assign(ev)
with TemporaryDirectory() as tmp:
    root=Path(tmp)
    def save(folder,records):
        d=root/'data'/folder
        d.mkdir(parents=True)
        f=d/('events.jsonl' if folder=='b111-shadow' else '2026-12-31.jsonl')
        f.write_text(''.join(json.dumps(r)+'\n' for r in records))
        f.chmod(0o600)
        return f
    f=save('b111-shadow',assign(ev+[event('signal',T+40*M),event('queue',T+40*M,due=T+40*M,xrp=300),
                                  event('skip',T+43*M,reason='entry_deadline'),event('signal',b.END+1)]))
    original=f.read_bytes()
    for folder in ['b5-observations','b53-observations']:
        save(folder,[dict(type='rpc',schema=1,atMs=T)])
    save('b9-launch',[dict(schema=1,type='launch',id=i,currency='PIT',issuer=i,xrp=300,at=T)
                      for i in ('rIssuer','rOther')])
    save('market-tape',[dict(minute=m,bars=[bar(m*M+10000)]) for m in sorted(minutes)])
    stream=io.StringIO()
    with redirect_stdout(stream):
        b.report(root)
    out=stream.getvalue()
    assert 'signals 2' in out and 'PIT:rOther' in out and 'entry_deadline' in out
    assert f.read_bytes()==original
    f.chmod(0o644)
    try:
        list(b.rows(f.parent,True))
        raise AssertionError('unsafe mode accepted')
    except ValueError:
        pass
print('PASS B11.2 budget expiry, delayed exits, fees, gaps, cutoff, issuer separation and read-only replay')
