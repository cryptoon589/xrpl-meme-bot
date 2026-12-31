from b11 import lane, setups, trigger, sample, evaluate, audit, fee_at, stats, net


def bar(m,p,x=1000):
    return dict(price=p,minute=m,at=m*60000+40000,xrp=x,volume=x*.05,swaps=5)


clock=set(range(300))
def path(x):
    return {i:bar(i,p,x) for i,p in [(55,1),(56,1.05),(59,1.15)]}


for x,tag in ((99,None),(100,'C'),(199,'C'),(200,'B'),(899,'B'),(900,'A')):
    assert lane(list(path(x).values()))==tag

a=path(1000)
assert list(setups(a,clock,59,200))==[(59,'A')]
assert list(setups(a,clock-{30},59,200))==[]
assert trigger(a,clock,59,'confirm',200)==(None,'no_trigger')
a[60]=bar(60,1.2,1010)
a[61]=bar(61,1.3,1030)
a[91]=bar(91,1.5,1080)
assert trigger(a,clock,59,'confirm',200)==(60,None)
assert trigger(a,clock,59,'confirm',59)==(None,'pending')
assert sample(a,clock,62,200)==(None,'missing')
assert fee_at([(10,20),(1000,50)],999)==20
assert fee_at([(10,20)],300011) is None
def run(end=200,mins=clock):
    return evaluate(a,mins,59,'A','confirm',end,[(61*60000,400),(91*60000,500)])
v=run()
assert v['entry']==61 and v['exit']==91 and v['net']>0 and v['sparse']
assert v['recentFee']>v['lowFee']>v['net']
assert run(90)['reason']=='exit_pending'
assert run(200,clock-{88})['reason']=='exit_gap'
assert net(a[61],a[61],1,(1000,1000))<-.03
a[65]=bar(65,1,800)
assert run()['fell10BeforeHit'] and run()['reserveDrop']
del a[91]
miss=run()
assert miss['reason']=='exit_missing'
s=stats([('x',v),('y',miss)])
assert s['wins']==1 and s['missingExitLossCase']<0 and s['exBest'] is None
assert stats([])['net1'] is None
assert list(setups(a,clock,59,120))==[(59,'A')]
a[61]=bar(61,1.3,800)
assert run()['reason']=='reserve_guard'
b={i:bar(i,p,x) for i,(p,x) in enumerate([(100,1000),(94,960),(97,970)])}
assert trigger(b,clock,0,'recovery',200)==(2,None)
assert trigger(b,clock-{1},0,'recovery',200)==(None,'gap')
c={i:bar(i,p,1000+i) for i,p in enumerate([100,101,100,104])}
assert trigger(c,clock,0,'breakout',200)==(3,None)
assert audit({'A:r':a},clock,{},59,90)['A/confirm']['setups']==1
print('PASS B11 lanes, cutoff, candidate selection, delayed samples, fees, gaps, drawdowns, concentration and exit loss case')
