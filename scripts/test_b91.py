from b91 import audit,bars,signal,replay,study

l=dict(type='launch',at=0,ledger=100,index=0,xrp=100,tokens=100,fee=0,currency='ABC',issuer='rTest')
def event(t,i,x,side='xrp_inflow',volume=1):
    return dict(type='swap',ledger=i+100,at=int(t*1000),side=side,volume=volume,xrp=x,tokens=10000/x)
def withdrawal(t,i,drop=None,removed=False):
    return dict(type='withdraw',ledger=i+100,at=t*1000,xrpDrop=drop,removed=removed)
def make(events):
    return bars(dict(launch=l,events=events))

events=[event(.02,0,125,volume=25),event(.03,0,130),event(4,1,120,'xrp_outflow'),
        event(8,2,100,'xrp_outflow'),event(32,8,103),event(36,9,108)]
bs=make(events)
assert audit(l,bs)[0]=='consistent_first_swap'
assert audit(dict(l,tokens=1),bs)[0]=='reserve_mismatch'
assert signal(l,bs,'confirmed')[0]==(30,100)
assert signal(l,bs,'recovery',30)[0]==(36000,109)
assert not signal(l,bs,'recovery',60)[0]
assert not signal(l,make(events[:-1]),'recovery',30)[0]
assert signal(l,make(events+[event(42,10,300)]),'recovery',30)[0]==(36000,109)
w=make(events[:3]+[withdrawal(6,2)]+[event(9,3,100)]+events[4:])
assert not signal(l,w,'recovery',30)[0]
assert signal(l,w,'recovery',30,True)[0]==(36000,109)
w=make(events[:3]+[withdrawal(6,2,.7)]+[event(9,3,100)]+events[4:])
assert not signal(l,w,'recovery',30,True)[0]
sig=(0,100)
assert replay(l,make(events[:2]),sig)['reason']=='no_entry_sample'
assert replay(l,bs,sig,lag=2)['entryLedger']==102
assert replay(l,bs,sig,lag=3)['reason']=='no_entry_sample'
assert replay(l,make([event(4,1,100),event(5.2,1,101)]),sig,5)['reason']=='no_entry_sample'
sample=make([event(6,1,100),event(6.1,1,105),event(10,2,130),event(13,2,135),
             event(17,3,120),event(17.1,3,117),event(17.2,3,119)])
a,b,c=[replay(l,sample,sig,5,1,o) for o in ('first','last','adverse')]
assert a['exitLedger']==103 and a['reason']=='target' and a['net']>b['net']>c['net']
assert replay(l,sample[:-1],sig,5)['reason']=='unpriced_exit'
assert replay(l,make([event(6,1,100),withdrawal(8,2,1,True)]),sig,5)['reason']=='pool_deleted'
assert replay(l,make([event(6,1,100),withdrawal(8,2),event(12,3,90)]),sig,5)['reason']=='withdrawal'
assert replay(l,make([event(6,1,100),event(189,45,102)]),sig,5)['reason']=='timeout'
assert replay(l,make([event(6,1,100),event(210,60,102)]),sig,5)['reason']=='unpriced_exit'
assert replay(l,make([event(6,1,5)]),sig,5)['reason']=='size_cap'
bad=study([dict(launch=dict(l,tokens=1),events=events)])
assert bad['consistentOnly']==[] and bad['profiles'][0]['diagnostics']
assert len(study([dict(launch=l,events=events)],detail=True)['consistentOnly'])==144
print('PASS B9.1 ledger order, timing, signal causality, partial withdrawals, reserve anomalies and exit stress')
