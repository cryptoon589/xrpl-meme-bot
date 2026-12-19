#!/usr/bin/env python3
"""Opt-in B5 observation deployment from frozen B4. Rollback retains B4.
Run from a separate pinned release worktree. Status checks pre-deploy state.
After an interrupted cutover inspect PM2, Git and SQLite before recovery.
"""
from __future__ import annotations

import argparse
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

BASE="ec07dc7e45b8f4eb68e9a75266f61c30ef41fe2d"
B5_REQUIRED="4f81eaabdd98b912722abe8d371ac3145a70645c"
ACTIVE_DEFAULT=Path("/root/hunterix-vnext-stage-20261116")
REVIEW_DEFAULT=Path("/root/hunterix-b5-cutover-review")
SENTINEL="state/paper-entry-freeze.flag"
CAPTURE_ENV="BOT_PAPER_B5_OBSERVE"
CHECKS=(
    ("node","scripts/test_b5_observer.js"),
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
    cmd(["git","merge-base","--is-ancestor",B5_REQUIRED,pin],cwd=active)
    cmd(["git","diff","--exit-code","--quiet",BASE,pin,"--","package.json","package-lock.json"],cwd=active)
    cmd(["git","diff","--exit-code","--quiet",B5_REQUIRED,pin,"--","src"],cwd=active)
    if Path(__file__).resolve()!=review/"scripts"/"guarded_b5_paper_cutover.py":
        abort("Run the pinned review copy of the guard")

def check_runtime(active:Path, *, online:bool, b5:str | None) -> None:
    p=pm2_process()
    require_safe_runtime(p,active,online=online)
    e=p.get("pm2_env") or {}
    freeze_required(active)
    for name,expected in {"BOT_USE_RESERVE_QUOTES":"1","BOT_PAPER_B4_EVENT_CAPTURE":"1",
            "BOT_PAPER_STREAM_SHADOW_ONLY":"1","MAX_OPEN_TRADES":"0",
            "BOT_PAPER_PRIORITY_EXIT_MONITOR":"0"}.items():
        if str(e.get(name))!=expected:abort("Unsafe PM2 setting: "+name)
    if b5 is not None and str(e.get(CAPTURE_ENV,"0"))!=b5:
        abort("Unexpected B5 PM2 flag")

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
    print("PASS: pinned B5 release tests")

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
        CAPTURE_ENV:"1" if enabled else "0",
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
    output=data/"b5-observations"
    for d in [data,data/"b4-event-capture",output]:
        if d==output and not d.exists() and not d.is_symlink() and since is None:continue
        if d.is_symlink() or not d.is_dir() or (d==output and d.stat().st_mode&0o077):
            abort("Unsafe or missing capture directory: "+str(d))
    if since is None:return
    for file in sorted(output.glob("????-??-??.jsonl"),reverse=True)[:2]:
        st=file.lstat()
        if not stat.S_ISREG(st.st_mode) or st.st_nlink!=1 or st.st_mode&0o077 or st.st_size>4194304:
            abort("Unsafe B5 journal")
        for line in reversed(file.read_bytes().splitlines()):
            row=json.loads(line)
            if row.get("schema")==1 and row.get("type")=="session" and since<=row["atMs"]<=time.time_ns()//1000000:
                return
    abort("No new B5 session marker since restart")

def preflight(active:Path,review:Path,pin:str, *,
              rollback:bool=False) -> tuple[int,int,float]:
    old_head=pin if rollback else BASE
    check_checkout(active,review,pin,old_head)
    if not rollback:check_capture_root(active)
    runtime=pm2_process().get("pm2_env",{}).get("status")
    if rollback and runtime not in ("online","stopped"):
        abort("Rollback requires known online or stopped PM2 record")
    online=runtime=="online"
    if not rollback and not online:
        abort("B5 deploy requires healthy online old PAPER process")
    check_runtime(active,online=online,b5=None if rollback else "0")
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
        if state!=preflight(active,review,pin):abort("PAPER state changed during tests")
    freeze_required(active)
    # A lock closes the flat-state race with PM2 stop; it cannot prove
    # historical market fills, only ensure no inventory is interrupted.
    already_stopped=rollback and pm2_process().get("pm2_env",{}).get("status")=="stopped"
    if not already_stopped and not acquire_stop_if_flat(active/"data"/EPOCH_NAME):
        abort("Not flat at atomic stop gate")
    try:
        check_runtime(active,online=False,b5=None if rollback else "0")
        confirm_state(active,state)
        check_checkout(active,review,pin,pin if rollback else BASE)
        backup=coherent_backup(active/"data"/EPOCH_NAME,active)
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
        cmd(["npm","run","build"],cwd=active,timeout=160)
        cmd(["python3","scripts/check_paper_restart_safety.py",
             "--db",str(active/"data"/EPOCH_NAME)],cwd=active,timeout=45)
        freeze_required(active)
        confirm_state(active,state)
        since=time.time_ns()//1000000
        restart_with_feature(not rollback)
        check_runtime(active,online=True,b5="0" if rollback else "1")
        verify_health(timeout_seconds=105)
        check_runtime(active,online=True,b5="0" if rollback else "1")
        if not rollback:
            check_capture_root(active,since)
        confirm_state(active,state)
        freeze_required(active)
        cmd(["pm2","save"],timeout=25)
        print("SUCCESS:", "B5 OBSERVER DISABLED / rollback" if rollback else
              "B5 OBSERVER ON / observation only")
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
        print("B5 GUARDED CUTOVER BLOCKED:",exc,file=sys.stderr)
        raise SystemExit(2)
