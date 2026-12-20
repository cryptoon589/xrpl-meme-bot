#!/usr/bin/env python3
"""Read-only B5/B5.3 comparison since first B5.3 session. No network or SQLite."""
import argparse
import collections
import datetime
import json
import statistics
from pathlib import Path

def read(folder):
    if folder.is_symlink() or not folder.is_dir():
        raise ValueError(f"Missing or unsafe {folder}")
    for f in sorted(folder.glob("????-??-??.jsonl")):
        datetime.date.fromisoformat(f.stem)
        if f.is_symlink() or not f.is_file() or f.stat().st_size>4194304:
            raise ValueError(f"Unsafe journal {f}")
        for line in f.read_text().splitlines():
            r=json.loads(line)
            if r["schema"]!=1:raise ValueError("unknown schema")
            yield r

def audit(root):
    extra=list(read(root/"b53-observations"))
    since=min(r["atMs"] for r in extra if r["type"]=="session")
    attempts={r["id"]:r for r in extra if r["type"]=="attempt"}
    counts=collections.defaultdict(collections.Counter)
    returns=collections.defaultdict(list)
    episodes={}
    for r in extra:
        if r["type"]=="skip":
            counts[r["lane"]]["skip/"+r["reason"]]+=1
    for folder,rows in [("A",read(root/"b5-observations")),("extra",extra)]:
        for r in rows:
            t=r["type"]
            if r["atMs"]<since or t not in ("watch","request","decision","expired","estimate","capacity","missing"):continue
            i=r["id"]
            lane="A" if folder=="A" else attempts[i]["lane"]
            k=(lane,i)
            if t=="watch":
                if k in episodes:raise ValueError("ambiguous episode")
                s=r["signal"]
                episodes[k]=dict(lane=lane,id=i,source=s["source"],pool=s["signalQuote"]["poolXRP"],
                    utc=datetime.datetime.fromtimestamp(s["signalAtMs"]/1000,datetime.timezone.utc).isoformat(),
                    outcome="pending_or_interrupted",samples={})
            if k not in episodes and t!="capacity":continue
            c=counts[lane]
            c[t]+=1
            if t=="capacity":continue
            e=episodes[k]
            if t=="decision":
                res=r["result"]
                e["outcome"]=res["status"]
                e["reason"]=res["reason"]
                c[res["status"]]+=1
            if t in ("missing","expired"):
                c["reason/"+r["reason"]]+=1
                if "minutes" not in r:e["outcome"]=r["reason"]
                else:e["samples"][r["minutes"]]=r["reason"]
            if t in ("request","expired"):
                snapshot=r.get("trigger") or r.get("final")
                if snapshot:
                    net=snapshot["inflowXRP"]-snapshot["outflowXRP"]
                    e.update(inflowTx=snapshot["distinctInflowTransactions"],netXRP=round(net,4),
                             pressurePct=round(100*net/e["pool"],4))
            if t=="estimate":
                m=r["minutes"]
                if m in e["samples"]:raise ValueError("duplicate sample")
                e["samples"][m]=round(r["returnPct"],4)
                e["sizeXRP"]=r["sizeXRP"]
                returns[lane,r["decision"],m].append(r["returnPct"])
    return dict(sinceMs=since,sessions=sum(r["type"]=="session" for r in extra),
        counts={k:counts[k] for k in "ABCD"},
        estimates=[dict(lane=k[0],decision=k[1],minutes=k[2],n=len(v),positive=sum(x>0 for x in v),
                    meanPct=round(statistics.mean(v),4),medianPct=round(statistics.median(v),4))
                   for k,v in sorted(returns.items())],episodes=list(episodes.values()))

if __name__=="__main__":
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--data",type=Path,default=Path("data"))
    parser.add_argument("--details",action="store_true")
    args=parser.parse_args()
    result=audit(args.data)
    if not args.details:del result["episodes"]
    print("A baseline | B repeat | C small pool | D outside dynamic list")
    print("Sampled reserve estimates only. Missing horizons excluded. Overlapping cohorts are not independent.")
    print(json.dumps(result,indent=2,allow_nan=False))
