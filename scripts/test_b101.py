from b101 import M, scan, metrics, audit93, compare


def series(price=1,liquidity=1500):
    return {m:dict(price=price if m>60 else 1,xrp=liquidity,at=m*M+500,
                   swaps=2,volume=3) for m in range(91)}


a=series(1.10)
b=series(1)
c=series(.95,9000)
keys={'ABC:rA':a,'ABC:rB':b,'XYZ:rC':c}
clock=set(range(91))
s=scan(keys,clock,{},30,10,True)
assert s['pairs']==1 and s['matches']==[(60,'ABC:rA','ABC:rB')]
assert s['features']['swaps5']==[1,10,10,0]
assert scan(keys,clock-{75},{},30,10)['pairs']==0
assert scan({'a':a,'c':c},clock,{},30,10)['pairs']==0
assert scan({'a':a,'b':{60:b[60]}},clock,{},30,10)['counts']['noLaterSwap']==1
sparse={m:v for m,v in b.items() if m<=60 or m==90}
assert scan({'a':a,'b':sparse},clock,{},30,10)['counts']['sparseOthers']==1
assert scan({'a':a,'b':sparse},clock,{},30,10)['pairs']==0
before=metrics(a,sorted(a),61,[60*M,61*M])
assert before['bursts60']==1 and before['active60']==60 and before['sampledMovePct']==0
a[61].update(price=99,xrp=30000,swaps=500)
assert metrics(a,sorted(a),61,[60*M,61*M])==before
assert metrics({},[],61,[])['swaps15']==0
assert compare([({'a':1},{'b':2})])=={}
for h,p in ((30,10),(60,20),(240,50),(1440,100)):
    test={k:{m:dict(price=1+int(k=='a' and m>60)*2,xrp=1000,at=m*M,swaps=1,volume=1)
              for m in range(61+h*2)} for k in ('a','b')}
    assert scan(test,set(range(61+h*2)),{},h,p)['pairs']==1
r=audit93([dict(type='finish',id='a',at=1,reason='expired'),dict(type='other',id='a',at=2,bad=True),
           dict(type='other',id='b',at=3,bad=True),dict(type='gap',at=4)])
assert [x['priorFinish'] for x in r['flagged']]==['expired',None]
assert len(r['gaps'])==1
print('PASS B10.1 time boundaries, matched controls, missing swaps, gaps, repeated windows and reserve flag order')
