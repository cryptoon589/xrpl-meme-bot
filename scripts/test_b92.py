from b92 import process, summary, withdrawal


def row(at, kind, **kw):
    return dict(schema=1, at=at*1000, type=kind, id='pool', **kw)


launch = row(0, 'launch', ledger=100, index=0, xrp=100, tokens=100,
             fee=0, currency='ABC', issuer='test')


def swap(t, n, x):
    return row(t,'swap',ledger=n,index=1,hash=str(n),xrp=x,tokens=10000/x,
               side='xrp_inflow',volume=25 if n==101 else 1)


def w(n, d):
    return row(n-90,'withdraw',ledger=n,index=1,hash=str(n),
               xrpDrop=d,removed=d==1)


prefix = [launch,swap(4,101,125),swap(280,170,100),swap(296,174,103),
          swap(300,175,108)]
seen = swap(304,176,110)
fills = [swap(308,177,110),swap(312,178,110),swap(324,181,130),swap(336,184,129)]
end = row(7201,'pulse')
rows = prefix+[seen]+fills+[end]
log = []
p = process(rows, send=log.append)
assert log[0]['type']=='watch' and log[1]['observedLedger']==176
assert log[1]['sourceLedger']==175 and log[1]['at']==304000
assert log[-1]['type']=='complete'
p = process(rows)[0]
s = p['primary']['scenarios']
assert s['1/last']['entryLedger']==177 and s['2/adverse']['entryLedger']==178
assert s['3/adverse']==dict(reason='no_entry_sample')
assert s['1/adverse']['reason']=='target' and s['1/adverse']['net']>0
assert summary([p])['primary']['3/last']['stressNetXRP'] is None
assert process(prefix+[end])[0]['primary']['reason']=='no_signal'
assert process(prefix+[seen,fills[0],end])[0]['primary']['scenarios']['1/last']['net']==-.2525
assert process(rows,start=1)==[]
assert process(prefix+[row(301,'gap')])[0]['status']=='interrupted'
assert process(rows,clock=lambda:321000)[0]['primary']['reason']=='late_observation'
assert process(rows,clock=lambda:309000)[0]['primary']['scenarios']['1/last']['entryLedger']==178
for d, name in [(None,'unknown'),(.02,'small'),(.05,'moderate'),(.25,'large'),(1,'deleted')]:
    assert withdrawal(w(102,d))==name
    result = process(rows[:2]+[w(102,d)]+rows[2:])[0]
    assert (result['primary']['reason']=='signal')==(name=='small')
    assert (result['sensitivity']['reason']=='signal')==(name in ('unknown','small','moderate'))
assert process(rows[:2]+[w(102,.03),w(103,.03)]+rows[2:])[0]['primary']['reason']=='cumulative_withdrawals'
bad = process([dict(launch,tokens=1)]+rows[1:])[0]
assert bad['audit']['kRatio']==100 and bad['primary']['reason']=='reserve_mismatch'
assert not bad['sensitivity']['scenarios']
assert process(prefix+[dict(w(176,1),at=304000)]+fills+[end])[0]['primary']['scenarios']['1/last']['reason']=='withdrawal_before_entry'
try:
    process(prefix+[prefix[-1]])
    raise AssertionError('duplicate allowed')
except ValueError:
    pass
print('PASS B9.2 recovery, ledger visibility, missed fills, stress, withdrawals, reserve mismatch, gaps and carry-in')

import json
import tempfile
from pathlib import Path
from datetime import datetime, timezone
from b92 import follow
with tempfile.TemporaryDirectory() as tmp:
    day = datetime.now(timezone.utc).date()
    f = Path(tmp)/(day.isoformat()+'.jsonl')
    f.touch(mode=0o600)
    f.write_text(json.dumps(launch)+'\n')
    stream = follow(Path(tmp), int(datetime.now(timezone.utc).timestamp()*1000))
    assert next(stream)==launch
    stream.close()
    f.chmod(0o644)
    try:
        next(follow(Path(tmp), int(datetime.now(timezone.utc).timestamp()*1000)))
        raise AssertionError('public journal allowed')
    except ValueError:
        pass
print('PASS B9.2 private journal follower')
