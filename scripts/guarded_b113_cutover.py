#!/usr/bin/env python3
"""Upgrade B11.1 to B11.3 alongside B9.3.1, B9, B7.1 and B8 with shadow history retained in both directions.
Run from a separate pinned release worktree. Status checks pre-deploy state.
After an interrupted cutover inspect PM2, Git and SQLite before recovery.
"""
from __future__ import annotations

import argparse
import tempfile
import time
import json
import os
from pathlib import Path
import stat
import subprocess
import sys
from urllib import request
from guarded_flat_paper_cutover import (
    abort, cmd, git_head, pm2_process, require_safe_runtime,
    paper_state, acquire_stop_if_flat, coherent_backup, verify_health,
    PM2_NAME, EPOCH_NAME
)

BASE="351499526eccec16036a4c1d03a02abdcf76ac89"
B113_REQUIRED="fe86fdef91075a1ecf4967e0ef5e583016741541"
ACTIVE_DEFAULT=Path("/root/hunterix-vnext-stage-20261116")
REVIEW_DEFAULT=Path("/root/hunterix-b113-cutover-review")
SENTINEL="state/paper-entry-freeze.flag"
CAPTURE_ENV="BOT_PAPER_B7_SHADOW"
B8_ENV="BOT_PAPER_B8_SHADOW"
B9_ENV="BOT_PAPER_B9_LAUNCH"
B93_ENV="BOT_PAPER_B93_RECOVERY"
B111_ENV="BOT_PAPER_B111_SHADOW"
B113_ENV="BOT_PAPER_B113_EXITS"
CHECKS=(
    ("node","scripts/test_b113.js"),
    ("node","scripts/test_b111.js"),
    ("node","scripts/test_b93.js"),
    ("python3","scripts/test_b93_report.py"),
    ("python3","scripts/test_b92.py"),
    ("python3","scripts/test_b91.py"),
    ("node","scripts/test_b9.js"),
    ("python3","scripts/test_b9_report.py"),
    ("node","scripts/test_b8.js"),
    ("python3","scripts/test_b8_report.py"),
    ("node","scripts/test_b72_report.js"),
    ("node","scripts/test_b53_coverage.js"),
    ("node","scripts/test_forward.js"),
    ("python3","scripts/test_forward_evidence.py"),
    ("node","scripts/test_telegram_reporting_integrity.js"),
    ("node","scripts/test_b5_observer.js"),
    ("node","scripts/test_b7_paper.js"),
    ("python3","scripts/test_b6_exit_study.py"),
    ("node","scripts/test_b4_event_flow_probe.js"),
    ("node","scripts/test_b4_capture_feasibility.js"),
    ("node","scripts/test_b4_paper_event_journal.js"),
    ("node","scripts/test_b4_recorded_events.js"),
    ("node","scripts/test_paper_exit_only_restart.js"),
    ("node","scripts/test_priority_paper_exit_monitor.js"),
    ("node","scripts/test_xrpl_rpc_overload.js"),
    ("node","scripts/test_paper_stream_shadow_v2.js"),
    ("node","scripts/test_meme_entry_universe.js"),
)

def freeze_required(root:Path) -> None:
    p=root/SENTINEL
    if p.is_symlink() or not p.is_file():
        abort("Operator PAPER entry-freeze sentinel missing, not a file, or symlinked")
    st=p.stat()
    if stat.S_IMODE(st.st_mode)&0o077 or st.st_size>4096:
        abort("Operator freeze sentinel requires private mode 0600 and <=4096 bytes")

def check_checkout(active:Path,review:Path,pin:str,old_head:str) -> None:
    if len(pin)!=40 or any(c not in "0123456789abcdef" for c in pin):
        abort("Exact 40-character lowercase pin required")
    if active.resolve()==review.resolve() or not active.is_dir() or not review.is_dir():
        abort("Expected separate active and review checkout directories")
    if git_head(active)!=old_head:
        abort(f"Active code pin mismatch: expected {old_head}, got {git_head(active)}")
    if git_head(review)!=pin:
        abort("Review checkout is not at the exact operator PIN")
    for p in (active,review):
        if cmd(["git","status","--porcelain","--untracked-files=no"],cwd=p).strip():
            abort("Tracked working-tree modifications block cutover: "+str(p))
    cmd(["git","cat-file","-e",pin+"^{commit}"],cwd=active)
    cmd(["git","merge-base","--is-ancestor",BASE,pin],cwd=active)
    cmd(["git","merge-base","--is-ancestor",B113_REQUIRED,pin],cwd=active)
    cmd(["git","diff","--exit-code","--quiet",B113_REQUIRED,pin,"--","package.json","package-lock.json"],cwd=active)
    cmd(["git","diff","--exit-code","--quiet",B113_REQUIRED,pin,"--","src"],cwd=active)
    if Path(__file__).resolve()!=review/"scripts"/"guarded_b113_cutover.py":
        abort("Run the pinned review copy of the guard")

def check_runtime(active:Path, *, online:bool, b7:str | None,b113:str|None="0") -> None:
    p=pm2_process()
    require_safe_runtime(p,active,online=online)
    e=p.get("pm2_env") or {}
    freeze_required(active)
    for name,expected in {"BOT_PAPER_B53_COVERAGE":"1","BOT_PAPER_B5_OBSERVE":"1","BOT_USE_RESERVE_QUOTES":"1","BOT_PAPER_B4_EVENT_CAPTURE":"1",
            "BOT_PAPER_STREAM_SHADOW_ONLY":"1","MAX_OPEN_TRADES":"0",
            "BOT_PAPER_PRIORITY_EXIT_MONITOR":"0"}.items():
        if str(e.get(name))!=expected:abort("Unsafe PM2 setting: "+name)
    if str(e.get(B9_ENV))!="1":abort("B9 must remain enabled")
    if str(e.get(B93_ENV))!="1":abort("B9.3 must remain enabled")
    if str(e.get(B111_ENV))!="1":abort("B11.1 must remain on")
    if b113 is not None and str(e.get(B113_ENV,"0"))!=b113:abort("Unexpected B11.3 flag")
    if str(e.get(B8_ENV))!="1":abort("Unexpected B8 flag")
    if b7 is not None and str(e.get(CAPTURE_ENV,"0"))!=b7:
        abort("Unexpected B7 PM2 flag")

def read_health() -> dict:
    try:
        with request.urlopen("http://127.0.0.1:3000/health",timeout=5) as resp:
            h=json.load(resp)
    except Exception as exc:
        abort("PAPER health unavailable: "+str(exc))
    if not all([
        h.get("status")=="ok",
        h.get("positions")==0,
        h.get("paperEntryFrozen") is True,
        h.get("paperStreamShadowOnly") is True,
        h.get("xrplConnected") is True,
        h.get("xrplStreamConnected") is True,
    ]):
        abort("PAPER health not fully ready/frozen/flat/connected")
    return h

def confirm_state(active:Path, before:tuple[int,int,float]) -> None:
    actual=paper_state(active/"data"/EPOCH_NAME)
    if actual!=before:
        abort(f"PAPER checkpoint changed across deployment: {before!r} -> {actual!r}")

def stage_tests(review:Path) -> None:
    print("Running pinned review build and B4/PAPER offline regressions...")
    cmd(["npm","run","build"],cwd=review,timeout=160)
    for executable,script in CHECKS:
        cmd([executable,script],cwd=review,timeout=95)
    cmd(["node","-e","if(typeof fetch!=='function'||typeof AbortSignal.timeout!=='function')process.exit(1)"],cwd=review)
    cmd(["npm","audit","--omit=dev","--audit-level=high"],cwd=review,timeout=90)
    print("PASS: B7 and forward tests and dependency check")

def restart_with_feature(enabled:bool) -> None:
    # PM2 --update-env imports the deliberately selected operator flag.
    # Source ecosystem default remains OFF; do not permanently mutate it.
    # Do not let unrelated exports from an interactive root shell override
    # the reviewed PM2 PAPER safety configuration during --update-env.
    forbidden_prefixes=("BOT_","HUNTERIX_","XRPL_")
    forbidden_keys={"MODE","LIVE_TRADING","TRADING_WALLET_SEED",
                    "MAX_OPEN_TRADES","NODE_ENV"}
    env={k:v for k,v in os.environ.items()
         if not k.startswith(forbidden_prefixes) and k not in forbidden_keys}
    env.update({
        "BOT_PAPER_B4_EVENT_CAPTURE":"1",
        "BOT_PAPER_B5_OBSERVE":"1",
        "BOT_PAPER_B53_COVERAGE":"1","BOT_USE_RESERVE_QUOTES":"1",
        "BOT_PAPER_MEME_DISCOVERY":"1",
        CAPTURE_ENV:"1",B8_ENV:"1",B9_ENV:"1",B93_ENV:"1",B111_ENV:"1",B113_ENV:"1" if enabled else "0",
        "MODE":"PAPER","LIVE_TRADING":"false","TRADING_WALLET_SEED":"",
        "BOT_PAPER_STREAM_SHADOW_ONLY":"1","BOT_PAPER_MEME_ONLY":"1",
        "BOT_PAPER_PRIORITY_EXIT_MONITOR":"0","MAX_OPEN_TRADES":"0",
        "NODE_ENV":"production"
    })
    r=subprocess.run(
        ["pm2","restart",PM2_NAME,"--update-env"],
        capture_output=True,text=True,timeout=55,env=env
    )
    if r.returncode:
        abort("PM2 restart failed: "+(r.stderr or r.stdout)[-1500:])

def check_capture_root(active:Path, since:int|None=None) -> None:
    data=active/"data"
    output=data/"b53-observations"
    for folder in [data/"b5-observations",output,data/"market-tape"]:
        if folder.is_symlink() or (folder.exists() and (not folder.is_dir() or folder.stat().st_mode&0o077)):
            abort("Unsafe journal directory")
    if not (data/"b5-observations").is_dir():abort("Missing baseline journal")
    for d in [data,data/"b4-event-capture",output]:
        if d.is_symlink() or not d.is_dir() or (d==output and d.stat().st_mode&0o077):
            abort("Unsafe or missing capture directory: "+str(d))
    if not output.is_dir() or not (data/"market-tape").is_dir():
        abort("Missing B5.3 journals")
    shadow=data/"b7-shadow"
    if shadow.is_symlink() or not shadow.is_dir() or shadow.stat().st_mode&0o077:
        abort("Missing or unsafe B7 shadow directory")
    ledger=shadow/"portfolio.jsonl"
    st=ledger.lstat()
    if (not stat.S_ISREG(st.st_mode) or st.st_nlink!=1 or st.st_mode&0o077
            or not 0<st.st_size<33554432):
        abort("Expected nonempty private B7 ledger with space remaining")
    if since is None:return
    for name in ("b5-observations","b53-observations"):
        verify_marker(data/name,since)

def check_b8(root:Path,since:int|None=None,drain=False):
    d=root/"data"/"b8-shadow"
    if d.is_symlink() or not d.is_dir() or d.stat().st_mode&0o077:
        abort("Missing or unsafe B8 directory")
    st=(d/"portfolio.jsonl").lstat()
    if not stat.S_ISREG(st.st_mode) or st.st_nlink!=1 or st.st_mode&0o077 or st.st_size>=33554432:
        abort("Unsafe B8 portfolio")
    if since is None:return
    for file in sorted(d.glob("????-??-??.jsonl"),reverse=True)[:2]:
        st=file.lstat()
        if not stat.S_ISREG(st.st_mode) or st.st_nlink!=1 or st.st_mode&0o077 or st.st_size>33554432:
            abort("Unsafe B8 journal")
        for line in file.read_bytes().splitlines():
            row=json.loads(line)
            if (row.get("schema")==1 and row.get("type")=="session" and row.get("coldWindows") is True and row.get("drain",False) is drain
                    and since<=row["at"]<=time.time_ns()//1000000):
                return
    abort("Missing new B8 session")

def launch_history(root:Path, prior=None, backup=None, fresh=False, recovery=False):
    d=root/"data"/("b93-recovery" if recovery else "b9-launch")
    if d.is_symlink() or not d.is_dir() or d.stat().st_mode&0o077:
        abort("Unsafe or missing B9 directory")
    history={}
    pulse=None
    watches={}
    for f in sorted(d.glob("????-??-??.jsonl")):
        with os.fdopen(os.open(f,os.O_RDONLY|os.O_NOFOLLOW|os.O_NONBLOCK),"rb") as stream:
            st=os.fstat(stream.fileno())
            if not stat.S_ISREG(st.st_mode) or st.st_nlink!=1 or st.st_mode&0o077 or st.st_size>33554432:
                abort("Unsafe B9 history")
            raw=stream.read(33554433)
        if not raw.endswith(b"\n") or len(raw)>33554432:
            abort("Incomplete B9 history")
        for line in raw.splitlines():
            r=json.loads(line)
            if r.get("schema")!=1:abort("Unexpected B9 schema")
            if recovery:
                if r.get("simulationOnly") is not True:abort("Unexpected B93 history")
                continue
            if r["type"] in ("session","gap"):
                pulse=None
                watches.clear()
            elif r["type"]=="pulse":
                pulse=r["at"]
                watches={k:t for k,t in watches.items() if pulse-t<7200000}
            elif r["type"]=="launch":
                watches[r["id"]]=r["at"]
            elif r["type"]=="interrupted":
                watches.pop(r["id"],None)
        history[f.name]=raw
    if not history or any(not history.get(k,b"").startswith(v) for k,v in (prior or {}).items()):
        abort("Missing, truncated or changed B9 history")
    if fresh and (pulse is None or not 0<=time.time_ns()//1000000-pulse<=45000):
        abort("B9 stream pulse stale")
    if fresh and prior is None:
        print("Unfinished B9 launch windows that a restart would interrupt:",len(watches))
        if watches:abort("Wait for active B9 launch windows to finish before deployment")
    if backup:
        dest=backup.with_suffix(".b93" if recovery else ".b9")
        dest.mkdir(mode=0o700)
        for name,raw in history.items():write_private(dest/name,raw)
        print("B93 history backup:" if recovery else "B9 launch history backup:",dest)
    return history

def check_b111(root:Path,since=None,enabled=False,prefix=b"",target=None,recovering=False):
    d=root/"data"/"b111-shadow"
    if d.is_symlink() or not d.is_dir() or d.stat().st_mode&0o077:abort("Unsafe B111 directory")
    with os.fdopen(os.open(d/"events.jsonl",os.O_RDONLY|os.O_NOFOLLOW|os.O_NONBLOCK),"rb") as stream:
        st=os.fstat(stream.fileno())
        if not stat.S_ISREG(st.st_mode) or st.st_nlink!=1 or st.st_mode&0o077 or st.st_size>=33550000:
            abort("Unsafe B111 journal or insufficient space")
        raw=stream.read(33554432)
    if not raw.startswith(prefix) or not raw.endswith(b"\n"):abort("Changed or incomplete B111 journal")
    session=pulse=False
    last=0
    for seq,line in enumerate(raw.splitlines(),1):
        row=json.loads(line)
        if (row.get("schema")!=1 or row.get("simulationOnly") is not True or row.get("seq")!=seq
                or not last<=row["at"]<=time.time_ns()//1000000):abort("Invalid B111 sequence")
        last=row["at"]
        if row["type"]=="session":
            session=(row["holdSec"]==1800 and (since is None or
                    (last>=since and row.get("adaptive",False) is enabled)))
            pulse=False
        elif row["type"]=="pulse" and session:pulse=True
    if not session or (not pulse and not recovering):abort("Missing B111 session or validated pulse")
    if target:
        with tempfile.TemporaryDirectory() as td:
            folder=Path(td)/"data"/"b111-shadow"
            folder.mkdir(parents=True,mode=0o700)
            write_private(folder/"events.jsonl",raw)
            cmd(["node","-e","new (require('./dist/research/b111Shadow').B111Shadow)(process.argv[1],{allowed:()=>true,permit:()=>false})",td],cwd=target)
        print("PASS: private B111 history replay",seq,"events")
    return raw

def check_b93(root:Path,since:int|None=None):
    d=root/"data"/"b93-recovery"
    if since is None:
        if d.exists() or d.is_symlink():abort("Existing B9.3 path. Preserve history")
        return
    if d.is_symlink() or not d.is_dir() or d.stat().st_mode&0o077:abort("Unsafe B9.3 directory")
    for f in sorted(d.glob("????-??-??.jsonl"))[-2:]:
        st=f.lstat()
        if not stat.S_ISREG(st.st_mode) or st.st_nlink!=1 or st.st_mode&0o077 or st.st_size>33554432:
            abort("Unsafe B9.3 journal")
        for line in f.read_bytes().splitlines():
            r=json.loads(line)
            if (r.get("schema")==1 and r.get("simulationOnly") is True and r.get("type")=="session"
                and since<=r["at"]<=time.time_ns()//1000000 and r.get("size")==.25 and r.get("holdSec")==60):
                print("PASS: B9.3 simulation session")
                return
    abort("Missing fresh B9.3 simulation session")

def check_b9(root:Path,since:int,timeout=45):
    d=root/"data"/"b9-launch"
    deadline=time.monotonic()+timeout
    while True:
        if d.is_symlink() or not d.is_dir() or d.stat().st_mode&0o077:abort("Unsafe B9 directory")
        session=None
        for file in sorted(d.glob("????-??-??.jsonl"))[-2:]:
            st=file.lstat()
            if not stat.S_ISREG(st.st_mode) or st.st_nlink!=1 or st.st_mode&0o077 or st.st_size>33554432:
                abort("Unsafe B9 journal")
            for line in file.read_bytes().splitlines():
                row=json.loads(line)
                if row.get("schema")!=1 or not since<=row["at"]<=time.time_ns()//1000000:continue
                if row["type"]=="session":session=row["at"]
                if row["type"]=="pulse" and session is not None and row["at"]>session:
                    print("PASS: B9 session and validated stream pulse")
                    return
        if time.monotonic()>=deadline:abort("Missing fresh B9 session or stream pulse")
        time.sleep(1)

def snapshot(active:Path,target:Path,prefix:bytes=b"",lane="b7")->bytes:
    ledger=active/"data"/(lane+"-shadow")/"portfolio.jsonl"
    with os.fdopen(os.open(ledger,os.O_RDONLY|os.O_NOFOLLOW|os.O_NONBLOCK),"rb") as f:
        st=os.fstat(f.fileno())
        if not stat.S_ISREG(st.st_mode) or st.st_nlink!=1 or st.st_mode&0o077:
            abort("Unsafe shadow ledger")
        raw=f.read(33554432)
    if not raw.endswith(b"\n") or len(raw)>=33554432 or not raw.startswith(prefix):
        abort("Incomplete, truncated or changed shadow history")
    with tempfile.TemporaryDirectory() as td:
        folder=Path(td)/"data"/(lane+"-shadow")
        folder.mkdir(parents=True,mode=0o700)
        write_private(folder/"portfolio.jsonl",raw)
        cmd(["node","-e","new (require('./dist/research/b7Paper').B7Paper)(process.argv[1],{allowed:()=>true,tagged:()=>false,b8:process.argv[2]==='b8'})",td,lane],cwd=target)
    print(f"PASS: {lane} shadow replay on private copy,",raw.count(b"\n"),"events")
    return raw

def write_private(file:Path,raw:bytes):
    with os.fdopen(os.open(file,os.O_CREAT|os.O_EXCL|os.O_WRONLY,0o600),"wb") as f:
        f.write(raw)
        f.flush()
        os.fsync(f.fileno())

def verify_marker(output:Path,since:int):
    for file in sorted(output.glob("????-??-??.jsonl"),reverse=True)[:2]:
        st=file.lstat()
        if not stat.S_ISREG(st.st_mode) or st.st_nlink!=1 or st.st_mode&0o077 or st.st_size>4194304:
            abort("Unsafe B5 journal")
        for line in reversed(file.read_bytes().splitlines()):
            row=json.loads(line)
            if row.get("schema")==1 and row.get("type")=="session" and since<=row["atMs"]<=time.time_ns()//1000000:
                return
    abort("No new session marker in "+str(output)+" since restart")

def dependencies(active:Path,review:Path,pin:str,rollback:bool,move:bool=False):
    # A cold copy of the previous runtime stays outside the active project.
    backup=active.parent/("hunterix-before-b113-"+pin)
    if not rollback:
        if backup.exists() or backup.is_symlink():abort("Runtime backup already exists")
    elif backup.is_symlink() or not backup.is_dir() or backup.stat().st_mode&0o077:
        abort("Invalid dependency rollback location")
    source=backup if rollback else review
    dest=backup/"replaced" if rollback else backup
    if rollback and (dest.exists() or dest.is_symlink()):abort("Prior recovery exists")
    for name in ["node_modules","dist"]:
        for folder in (active,source):
            d=folder/name
            if d.is_symlink() or not d.is_dir() or d.stat().st_dev!=active.stat().st_dev:
                abort("Missing or unsafe runtime directory "+str(d))
    if not move:return
    dest.mkdir(mode=0o700)
    done=[]
    try:
        for name in ["node_modules","dist"]:
            for old,new in [(active/name,dest/name),(source/name,active/name)]:
                old.rename(new)
                done.append((old,new))
    except Exception:
        for old,new in reversed(done):new.rename(old)
        dest.rmdir()
        raise

def preflight(active:Path,review:Path,pin:str, *,
              rollback:bool=False) -> tuple[int,int,float]:
    old_head=pin if rollback else BASE
    check_checkout(active,review,pin,old_head)
    check_capture_root(active)
    check_b8(active)
    if not rollback:check_b111(active)
    launch_history(active,fresh=not rollback)
    launch_history(active,recovery=True)
    dependencies(active,review,pin,rollback)
    runtime=pm2_process().get("pm2_env",{}).get("status")
    if rollback and runtime not in ("online","stopped"):
        abort("Rollback requires known online or stopped PM2 record")
    online=runtime=="online"
    if not rollback and not online:
        abort("B11.3 deploy requires healthy online old PAPER process")
    check_runtime(active,online=online,b7="1",b113=None if rollback else "0")
    h=read_health() if online else None
    values=paper_state(active/"data"/EPOCH_NAME)
    if h is not None and h.get("positions")!=values[0]:
        abort("PAPER database positions differ from active health")
    if values[0]:
        abort("PAPER not flat; never restart with open/partial positions")
    print(f"READY: frozen flat PAPER, {values[1]} trades, {values[2]:.6f} XRP cash")
    return values

def run(active:Path,review:Path,pin:str,action:str)->int:
    rollback=action=="rollback"
    state=preflight(active,review,pin,rollback=rollback)
    if action=="status":
        print("STATUS ONLY: no filesystem, PM2, DB or wallet changes made")
        return 0
    if not rollback:
        stage_tests(review)
        cmd(["node","scripts/test_forward_restore.js",str(active)],cwd=review)
        cmd(["node","-e","const db=new (require('better-sqlite3'))(':memory:'); db.close()"],cwd=review)
        if state!=preflight(active,review,pin):abort("PAPER state changed during tests")
    target=active.parent/("hunterix-before-b113-"+pin) if rollback else review
    initial9=launch_history(active,fresh=not rollback)
    initial93=launch_history(active,recovery=True)
    initial=snapshot(active,target)
    initial8=snapshot(active,target,lane="b8")
    initial111=check_b111(active,target=target,recovering=rollback)
    freeze_required(active)
    # A lock closes the flat-state race with PM2 stop; it cannot prove
    # historical market fills, only ensure no inventory is interrupted.
    already_stopped=rollback and pm2_process().get("pm2_env",{}).get("status")=="stopped"
    if not already_stopped and not acquire_stop_if_flat(active/"data"/EPOCH_NAME):
        abort("Not flat at atomic stop gate")
    try:
        check_runtime(active,online=False,b7="1",b113=None if rollback else "0")
        confirm_state(active,state)
        check_checkout(active,review,pin,pin if rollback else BASE)
        check_capture_root(active)
        check_b8(active)
        stopped111=check_b111(active,prefix=initial111,target=target,recovering=rollback)
        stopped=snapshot(active,target,initial)
        stopped8=snapshot(active,target,initial8,"b8")
        backup=coherent_backup(active/"data"/EPOCH_NAME,active)
        stopped9=launch_history(active,initial9,backup)
        stopped93=launch_history(active,initial93,backup,recovery=True)
        write_private(backup.with_suffix(".b111.jsonl"),stopped111)
        print("B111 history backup:",backup.with_suffix(".b111.jsonl"))
        shadow_backup=backup.with_suffix(".b7.jsonl")
        write_private(shadow_backup,stopped)
        print("B7 history backup:",shadow_backup)
        write_private(backup.with_suffix(".b8.jsonl"),stopped8)
        print("B8 history backup:",backup.with_suffix(".b8.jsonl"))
        freeze_required(active)
        if rollback:
            # Current exact release PIN/clean tracked tree verified above.
            cmd(["git","reset","--keep",BASE],cwd=active,timeout=75)
            expected=BASE
        else:
            cmd(["git","merge","--ff-only",pin],cwd=active,timeout=75)
            expected=pin
        if git_head(active)!=expected:
            abort("Unexpected release code after Git operation")
        dependencies(active,review,pin,rollback,move=True)
        cmd(["node","-e","const db=new (require('better-sqlite3'))(':memory:'); db.close()"],cwd=active)
        cmd(["python3","scripts/check_paper_restart_safety.py",
             "--db",str(active/"data"/EPOCH_NAME)],cwd=active,timeout=45)
        freeze_required(active)
        confirm_state(active,state)
        since=time.time_ns()//1000000
        restart_with_feature(not rollback)
        check_runtime(active,online=True,b7="1",b113="0" if rollback else "1")
        verify_health(timeout_seconds=105)
        check_runtime(active,online=True,b7="1",b113="0" if rollback else "1")
        check_capture_root(active,since)
        check_b8(active,since,not rollback)
        check_b9(active,since)
        check_b93(active,since)
        launch_history(active,stopped93,recovery=True)
        check_b111(active,since,not rollback,stopped111,active)
        launch_history(active,stopped9,fresh=True)
        check_runtime(active,online=True,b7="1",b113="0" if rollback else "1")
        read_health()
        snapshot(active,active,stopped8,"b8")
        snapshot(active,active,stopped)
        confirm_state(active,state)
        freeze_required(active)
        cmd(["pm2","save"],timeout=25)
        print("SUCCESS:", "B11.1 restored, B11.3 off / rollback" if rollback else
              "B11.3 SHADOW ON, B8 exits only / observation only")
        print("Active code:",expected)
        print("Coherent pre-switch PAPER backup:",backup)
        print("PAPER remains flat, frozen and stream-shadow-only.")
        return 0
    except Exception:
        print("CUTOVER INCOMPLETE AFTER STOP. KEEP ENTRY FREEZE IN PLACE. "
              "Inspect PM2 / health / DB before manual recovery or --rollback-if-flat.",
              file=sys.stderr)
        raise

def main()->int:
    p=argparse.ArgumentParser()
    modes=p.add_mutually_exclusive_group(required=True)
    modes.add_argument("--status",action="store_true")
    modes.add_argument("--deploy-if-flat",action="store_true")
    modes.add_argument("--rollback-if-flat",action="store_true")
    p.add_argument("--pin",required=True)
    p.add_argument("--active",type=Path,default=ACTIVE_DEFAULT)
    p.add_argument("--review",type=Path,default=REVIEW_DEFAULT)
    args=p.parse_args()
    action=("status" if args.status else "rollback" if args.rollback_if_flat
            else "deploy")
    return run(args.active.resolve(),args.review.resolve(),args.pin.lower(),action)

if __name__=="__main__":
    try:raise SystemExit(main())
    except Exception as exc:
        print("B11.3 GUARDED CUTOVER BLOCKED:",exc,file=sys.stderr)
        raise SystemExit(2)

