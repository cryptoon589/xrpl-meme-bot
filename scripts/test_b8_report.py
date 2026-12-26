from b8_report import report
from pathlib import Path
import tempfile,json
with tempfile.TemporaryDirectory() as td:
    root=Path(td)
    def save(name,rows):
        f=root/name
        f.parent.mkdir(exist_ok=True)
        f.write_text(''.join(json.dumps(dict(schema=1,**r))+'\n' for r in rows))
        f.chmod(0o600)
    save('b8-shadow/2026-12-25.jsonl',[dict(at=10,type='session'),dict(at=3800000,key='ABC:r',type='candidate')])
    def event(t,k,id,p=None,**kw):return dict(at=t,id=id,kind=k,position=p,**kw)
    save('b7-shadow/portfolio.jsonl',[event(1,'entry','old',dict(id='old',next=2)),event(20,'mark','old',profitXRP=99)])
    save('b8-shadow/portfolio.jsonl',[event(70000,'entry','ABC:r:H',dict(id='ABC:r:H',next=80000)),
        event(120000,'mark','ABC:r:H',profitXRP=-.1)])
    save('market-tape/2026-12-25.jsonl',[dict(minute=m,bars=[dict(at=m*60000,key='ABC:r',xrp=1000,price=m)]) for m in (1,61)])
    r=report(root,4000000)
    assert r['portfolios']['b7']['closed']==0
    assert r['portfolios']['b8']['late30s']==1
    assert r['coverage']['firstCrossingsPerUTCday'][0]['observed']==['entry']
    print('PASS B8 common start, carry-in exclusion, delays and no future mover attribution')
