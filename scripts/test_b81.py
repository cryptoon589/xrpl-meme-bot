"""Synthetic B8.1 tests. No connection to the running bot."""
from b81 import BASE, CUTOFF, features, replay, sell, split, stats, study
import math

key='ABC:rTest:2026-12-29:H:1000'


def quote(sec,x):
    return dict(source='amm',poolXRP=x,poolTokens=1000000/x,tradingFeeUnits=0,observedAtMs=sec*1000)


def row(sec,kind,x,action=None,**extra):
    return dict(id=key,kind=kind,at=sec*1000,quote=quote(sec,x) if x else None,
                action=action or kind,**extra)


tokens=1000/1001
entry=row(1,'entry',1000,position=dict(cost=1,tokens=tokens))
first=row(181,'mark',1100,'trigger_half')
half=row(183,'mark',1080,'half')
miss=row(363,'missing',None)
trigger=row(543,'mark',1000,'trigger_trailing_exit')
net=sell(tokens/2,half['quote'])+sell(tokens/2,quote(545,980))-1.012
exitrow=row(545,'mark',980,'trailing_exit',position=None,profitXRP=net)
rows=[entry,first,half,miss,trigger,exitrow]
ts,opened=split(rows)
t=ts[0]
assert not opened and len(ts)==1
assert math.isclose(replay(t,BASE,True),net)
assert split(rows[:-1])==([],True)
assert split(rows+[dict(entry,at=CUTOFF+1)])==(ts,False)
assert replay(dict(t,marks=[first]),BASE) is None
assert replay(dict(t,marks=[first,row(182,'mark',1200)]),BASE) is None
assert replay(dict(t,marks=[first,row(392,'mark',1200)]),BASE) is None
assert replay(dict(t,marks=[row(181,'mark',900),row(183,'mark',930)]),BASE)<0
assert replay(dict(t,marks=[row(1801,'mark',1100)]),(*BASE[:4],30))>0
assert replay(dict(t,marks=[row(2012,'mark',1100)]),(*BASE[:4],30)) is None
assert stats([t],[None])==dict(n=0,unmatched=1,net=None)
assert stats([t,t],[None,net])['pairedB8']==round(net,6)
assert stats([t],[net])['exBest'] is None
windows=[dict(sec=s,net=10,buys=2 if s==30 else 3,bps=30,gross=11,out=1) for s in (30,90,180,300,900)]
c={key:dict(at=1000,key='ABC:rTest',sustained=True,continuation=False,windows=windows)}
d={key:dict(at=1000,key='ABC:rTest',signalAt=1000)}
assert features(t,c,d)['netAcceleration']
assert features(t,c,{key:dict(d[key],signalAt=999)})=='updated'
assert features(t,c,{key:dict(d[key],at=1001)})=='misaligned'
assert features(t,c,{})=='missing'
r=study(ts,c,d)
assert len(r['oneChange'])==15 and r['grid']['all']['tested']==243
assert r['costCapPct']['0.75']['n']==1
assert r['missingMarks']==1 and r['baseline']['net']==round(net,6)
for bad in (dict(t,actual=net+1),dict(t,marks=[dict(first,action='mark')]+t['marks'][1:])):
    try:
        replay(bad,BASE,True)
        raise AssertionError('accepted bad replay')
    except ValueError:
        pass
print('PASS B8.1 baseline, half sale, delayed exits, missing and stale quotes, cutoff, cost filters, exact signal matching and grid')
