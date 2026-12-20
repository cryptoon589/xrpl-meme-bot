from b6_exit_study import replay,MIN,report
import json,tempfile
from pathlib import Path
entry=dict(poolXRP=1000,poolTokens=1000,tradingFeeUnits=0,observedAtMs=MIN)
q={60:entry,240:entry}
def bar(m,p,x=1000):return dict(at=m*MIN+1,price=p,xrp=x,key='ABC:issuer')
def test(bars,policy='trail'):return replay(policy,entry,5,q,bars)
assert test({2:bar(2,1.4),3:bar(3,1.2)})['reason']=='missing_next_bar'
assert test({2:bar(2,1.4),3:bar(3,1.2),5:bar(5,2)})['reason']=='missing_next_bar'
r=test({2:bar(2,1.4),3:bar(3,1.2),4:bar(4,.8)})
assert r['reason']=='trailing_exit' and r['stressedXRP']<0
assert test({2:bar(2,1,800),3:bar(3,1)})['reason']=='reserve_drop'
assert test({2:bar(2,.8),3:bar(3,.6)})['reason']=='loss_limit'
assert test({2:bar(2,1.3),3:bar(3,1.25)},'half_then_trail')['stressedXRP']>0
with tempfile.TemporaryDirectory() as tmp:
    root=Path(tmp)
    for d in ('b5-observations','b53-observations','market-tape'):(root/d).mkdir()
    def write(d,rows):
        (root/d/'2026-12-20.jsonl').write_text(''.join(json.dumps(r)+'\n' for r in rows))
    write('b53-observations',[dict(type='session',atMs=1,schema=1)])
    rows=[dict(type='watch',atMs=2),dict(type='decision',atMs=MIN,result=dict(status='eligible'),entry=entry)]
    for h in (60,240):
        t=(h+1)*MIN
        rows.append(dict(type='estimate',atMs=t,quote={**entry,'observedAtMs':t},minutes=h))
    write('b5-observations',[dict(r,schema=1,id='ABC:issuer:day') for r in rows])
    write('market-tape',[dict(minute=2,bars=[bar(2,1)])])
    assert report(root,3*MIN)['lanes']['A']['counts']=={'pending':1}
    assert report(root,242*MIN)['lanes']['A']['counts']=={'paired':1}
print('PASS B6 next-minute estimates, gaps, adverse moves, paired samples and pending windows')
