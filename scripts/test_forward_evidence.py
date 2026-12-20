from forward_evidence import movers,portfolio,HOUR
def bar(m,p):
    return dict(minute=m,bars=[dict(key='ABC:issuer',at=m*60000,xrp=200,price=p)])
rows=[bar(0,1),bar(1,1),bar(60,1.3),bar(61,1.4)]
r=movers(rows,{'ABC:issuer':[(3600001,'eligible')]})
assert len(r['firstCrossingsPerUTCday'])==1
assert r['firstCrossingsPerUTCday'][0]['observed']==['no_matching_record_in_window']
assert movers([bar(0,1),bar(61,2)],{})['firstCrossingsPerUTCday']==[]
s=portfolio([(0,'A',5,50),(1,'B',5,99),(2*HOUR,'C',5,-5),(4*HOUR,'A',5,None),(6*HOUR,'D',5,20)],6*HOUR)
assert s['overlapExcluded']==s['pending']==s['missing']==1
assert s['evaluated']==2 and s['withoutBestIssueXRP']==-.301
print('PASS forward evidence: exact endpoints, no future attribution, chronological selection, missing and concentration')
