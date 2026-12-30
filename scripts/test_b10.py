"""Deterministic fixtures for the offline B10 study."""
import json
import tempfile
from pathlib import Path
from b10 import M, END, market, signals, trade, summary, independent, paths, files


def bar(m,p,x=2000,key='ABC:rA'):
    return dict(key=key,minute=m,at=m*M+1000,price=p,xrp=x,swaps=2,volume=10)


clock=set(range(200))
a={i:bar(i,p) for i,p in enumerate([100,100,100,103,100,92,93,96,101,102])}
found,_=signals(a,3,{3,8},clock)
assert found['pull3']==7 and found['pull10']==7 and found['nextBurst']==8
assert 'pull3' not in signals(a,3,set(),clock-{6})[0]
assert 'nextBurst' not in signals(a,3,{3},clock)[0]
assert 'pull10' not in signals(a,3,set(),clock,4*M)[0]
assert signals(a,3,set(),clock)[0]==signals({**a,19:bar(19,500)},3,set(),clock)[0]
ret={i:bar(i,p) for i,p in enumerate([100,100,100,104,101,103])}
assert signals(ret,3,set(),clock)[0]['retest']==5
assert 'retest' not in signals({**ret,4:bar(4,93)},3,set(),clock)[0]
tape={10:bar(10,1),11:bar(11,5),41:bar(41,6)}
out=trade(tape,10,clock)
assert out['entry']==11 and out['exit']==41 and 0<out['1000']<out['500']<.2
assert trade({10:tape[10]},10,clock)['reason']=='entry_missing'
assert trade({11:tape[11]},10,clock)['reason']=='exit_missing'
assert trade(tape,10,clock-{11})['reason']=='entry_tape_gap'
assert trade(tape,END,clock)['reason']=='entry_pending'
assert trade({11:bar(11,1,899)},10,clock)['reason']=='small_pool'
assert trade({11:bar(11,5),41:bar(41,5)},10,clock)['1000']<0
assert summary([('ABC:rA',out,None)])['paired']==0
assert summary([('ABC:rA',out,out)])['pairedDelta']==0
assert summary([('ABC:rA',out,out)])['exBest'] is None
series,minutes=market([dict(minute=10,bars=[bar(10,1),bar(10,2,key='ABC:rB')])],1)
assert series['ABC:rB'][10]['price']==2 and series['ABC:rA'][10]['price']==1
try:
    market([dict(minute=10,bars=[bar(10,1),bar(10,2)])],1)
    raise AssertionError('duplicate bar accepted')
except ValueError:
    pass
base={i:bar(i,100+i*.5,2000+i) for i in range(9)}
assert independent({'k':base},0,clock)['earlyReserveBuild']['n']==1
down={i:bar(i,x,x*10) for i,x in enumerate([200,180,185,190])}
assert independent({'k':down},0,clock)['reserveRebound']['n']==1
ident='ABC:rA:date:H:900000'
def quote(p):
    return dict(poolXRP=p,poolTokens=1,observedAtMs=15*M)
t=dict(id=ident,issue=('ABC','rA'),q=quote(100),at=15*M+1,actual=-1,
       marks=[dict(kind='mark',quote=quote(p)) for p in [120,90]])
d={ident:dict(key='ABC:rA',signalAt=15*M,at=15*M,signalPrice=110)}
r=paths([t],series,d)[0]
assert r['drawdownPct']==-25 and r['downsidePct']==-10 and r['upsidePct']==20
assert r['beforeEntry']['5']['price']==1 and '15' not in r['beforeEntry']
with tempfile.TemporaryDirectory() as td:
    f=Path(td)/'2026-12-29.jsonl'
    f.write_text(json.dumps({'minute':1,'bars':[]})+'\n')
    f.chmod(0o600)
    raw=f.read_bytes()
    assert list(files(Path(td),True))[0]['minute']==1 and f.read_bytes()==raw
    f.chmod(0o644)
    try:
        list(files(Path(td),True))
        raise AssertionError('unsafe tape accepted')
    except ValueError:
        pass
print('PASS B10 timing, pullbacks, retests, repeated bursts, missing observations, fees, issuer separation, paths and tape safety')
