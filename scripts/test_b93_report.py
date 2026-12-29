from b93_report import launches, report
from pathlib import Path
import tempfile,json

def ev(kind,t=1,**fields):
    return dict(type=kind,id='p',at=t,simulationOnly=True,**fields)

rows=[ev('session'),ev('launch',currency='ABC',issuer='r'),
      ev('AMMDeposit',beforeX=10,x=15,actor='a'),ev('AMMDeposit',beforeX=15,x=30,actor='b'),
      ev('swap',beforeX=30,x=20,issuerInitiated=True,creatorInitiated=False),
      ev('swap',61000,beforeX=20,x=15,issuerInitiated=True,creatorInitiated=False),
      ev('AMMWithdraw',62000,drop=.1)]
p=launches(rows+[ev('gap',63000)])['pools']['p']
assert p['status']=='interrupted' and p['earlyIssuerSells']==1 and p['earlyCreatorSells']==0
assert p['largestKnownActorFraction']==.75 and p['largestRemoval']==.1
assert launches(rows+[ev('finish',63000,reason='missing_quote',stressNetXRP=-.2525)])['stressNetXRP']==-.2525
with tempfile.TemporaryDirectory() as tmp:
    root=Path(tmp)
    def save(name,data):
        f=root/name
        f.parent.mkdir(exist_ok=True)
        f.write_text(''.join(json.dumps(dict(schema=1,**r))+'\n' for r in data))
        f.chmod(0o600)
    save('b8-shadow/2026-12-29.jsonl',[ev('session',100)])
    save('b7-shadow/portfolio.jsonl',[dict(kind='entry',at=1,id='old',position=None)])
    save('b8-shadow/portfolio.jsonl',[dict(kind='entry',at=110,id='new',position=None)])
    r=report(root,200)
    assert r['b93SeparateStudy']=='no_journal'
    assert r['portfolios']['b7']['entries']==0 and r['portfolios']['b8']['entries']==1
    save('b93-recovery/2026-12-29.jsonl',rows)
    assert report(root,200)['b93SeparateStudy']['pools']['p']['largestRemoval']==0
print('PASS B93 attribution, missing exits, timing, interruptions and common portfolio start')
