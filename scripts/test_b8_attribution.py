from b8_attribution import closed,summary,sell
import math
def q(t,x):
    return dict(observedAtMs=t*1000,poolXRP=x,poolTokens=1000000/x,tradingFeeUnits=500)
def row(t,kind,pos,**kw):
    return dict(at=t*1000,id='ABC:r:date:H:1',kind=kind,position=pos,**kw)
entry=row(1,'entry',dict(entry=q(1,1000),tokens=.99,cost=1))
a=q(910,1200)
b=q(3700,700)
net=sell(.495,a)+sell(.495,b)-.002-1.01
rows=[entry,row(181,'missing',{'left':1}),row(910,'mark',{'left':.5},quote=a,action='half'),
      row(3700,'mark',None,quote=b,action='trailing_exit',profitXRP=net)]
dec={entry['id']:dict(at=999,signalAt=998,signalPrice=.99)}
assert not list(closed(rows[:-1],dec))
s=summary(list(closed(rows,dec)))
assert s['pairedMinutes'][15]['n']==1 and s['pairedMinutes'][30]['n']==0
assert s['entryAboveSignal']['n']==1 and s['positiveMarkNonpositiveClose']==1
assert s['missingMarks']==1 and s['saleFees']==.002
assert math.isclose(s['spotMoveAtRecordedSales']-s['ammFeesAndImpact']-s['stress']-s['saleFees'],net,abs_tol=1e-7)
assert summary([])['closed']['net'] is None
try:
    list(closed(rows[:-1]+[dict(rows[-1],profitXRP=1)],dec))
    raise AssertionError('mismatch accepted')
except ValueError:pass
print('PASS B8 attribution, partial sales, pairing, missing marks, open exclusion and net reconciliation')
