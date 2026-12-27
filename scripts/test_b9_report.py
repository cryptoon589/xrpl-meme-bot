from b9_report import simulate,report
def row(t,kind='swap',ledger=1,x=100,**kw):
    return dict(at=t*1000,type=kind,ledger=ledger,index=0,id='a',schema=1,xrp=x,
                tokens=1000,hash=str(ledger),side='xrp_inflow',**kw)
launch=row(0,'launch',fee=500)
def run(events,mode='launch'):
    return simulate(dict(launch=launch,events=events),mode,5,.1,'short')
entry=row(5,ledger=2)
trigger=row(9,ledger=3,x=130)
fill=row(13,ledger=4,x=115)
assert run([])[0]=='no_entry_sample'
assert run([row(5)])[0]=='no_entry_sample'
assert run([row(21,ledger=2)])[0]=='no_entry_sample'
assert run([entry,trigger])[1]==-.1*1.01
assert run([entry,trigger,fill])[0]=='target'
assert run([entry,trigger,row(13,ledger=3,x=115)])[0]=='unpriced_exit'
assert run([entry,row(6,'withdraw',3,removed=True)])[0]=='pool_deleted'
assert run([entry,row(6,'withdraw',3,removed=False),fill])[0]=='withdraw'
assert run([entry,trigger,fill],'confirmed')[0]=='no_entry_sample'
assert run([entry,trigger,row(14,ledger=4),row(70,ledger=5,x=80),row(73,ledger=6,x=80)],'confirmed')[0]=='stop'
assert run([entry,row(68,ledger=3)])[0]=='timeout'
assert run([entry,row(7,ledger=3,x=109),row(12,ledger=4,x=102),row(16,ledger=5,x=100)])[0]=='trail'
r=report([launch,row(7201,'pulse')],7202000)
assert len(r['scenarios'])==72 and r['observations']['no_swaps']==1
assert report([launch,row(2,'gap')],7202000)['coverage']['interrupted']==1
assert report([launch],7202000)['coverage']['pending']==1
print('PASS B9 72 scenarios, delayed fills, withdrawal, full loss stress, missing and quiet launches')
