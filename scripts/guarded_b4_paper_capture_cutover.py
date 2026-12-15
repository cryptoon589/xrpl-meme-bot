#!/usr/bin/env python3
"""Guarded HUNTERIX B4 forensic recorder cutover and explicit flat rollback.

Strictly PAPER-only, no wallet seed, operator entry-frozen and zero inventory.
Does NOT enable trading or priority-exit monitor. In --status mode, no changes.
In --deploy-if-flat, tests pinned review, atomically stops PM2 under SQLite
BEGIN IMMEDIATE, makes a coherent backup, fast-forwards to exact commit,
then restarts PM2 with B4 capture only. Never edits operator manifests/DB.
If anything fails after stop, leaves PAPER frozen and requires inspection.
--rollback-if-flat returns only this exact release to its pinned prior base;
backs up SQLite again and restarts with capture explicitly disabled.
"""
from __future__ import annotations

import argparse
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

BASE="e06c9af1bb2ac967a6ead63a6c9a007400478141"
B4_REQUIRED="02f4c54df802b76020b710895f498608651f5eeb"
ACTIVE_DEFAULT=Path("/root/hunterix-vnext-stage-20261116")
REVIEW_DEFAULT=Path("/root/hunterix-b4-capture-cutover-review")
SENTINEL="state/paper-entry-freeze.flag"
CAPTURE_ENV="BOT_PAPER_B4_EVENT_CAPTURE"
CHECKS=(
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
    cmd(["git","merge-base","--is-ancestor",B4_REQUIRED,pin],cwd=active)
    # No drift in old code or a different chain of research commits.
    if old_head==BASE:
        cmd(["git","merge-base","--is-ancestor",old_head,pin],cwd=active)

def check_runtime(active:Path, *, online:bool, b4:str | None) -> None:
    p=pm2_process()
    require_safe_runtime(p,active,online=online)
    e=p.get("pm2_env") or {}
    freeze_required(active)
    if str(e.get("BOT_USE_RESERVE_QUOTES"))!="1":
        abort("Existing reserve-priced PAPER policy is not enabled")
    if str(e.get("BOT_PAPER_STREAM_SHADOW_ONLY"))=="0":
        abort("Stream PAPER entries are not known frozen")
    if str(e.get("BOT_PAPER_PRIORITY_EXIT_MONITOR") or "0")=="1":
        abort("Priority exit monitor must remain disabled for B4-only rollout")
    if b4 is not None:
        value=str(e.get(CAPTURE_ENV) or "0")
        if value!=b4:
            abort(f"B4 PM2 env must be {b4}, got {value}")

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
    print("PASS: pinned B4 release tests")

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

def check_capture_root(active:Path) -> None:
    p=active/"data"/"b4-event-capture"
    if not p.exists() or p.is_symlink() or not p.is_dir():
        abort("Opt-in B4 recorder did not create its own safe output directory")

def preflight(active:Path,review:Path,pin:str, *,
              rollback:bool=False) -> tuple[int,int,float]:
    old_head=pin if rollback else BASE
    check_checkout(active,review,pin,old_head)
    runtime=pm2_process().get("pm2_env",{}).get("status")
    if rollback and runtime not in ("online","stopped"):
        abort("Rollback requires known online or stopped PM2 record")
    online=runtime=="online"
    if not rollback and not online:
        abort("B4 deploy requires healthy online old PAPER process")
    check_runtime(active,online=online,b4=None if rollback else "0")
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
        state=preflight(active,review,pin)
    freeze_required(active)
    # A lock closes the flat-state race with PM2 stop; it cannot prove
    # historical market fills, only ensure no inventory is interrupted.
    already_stopped=rollback and pm2_process().get("pm2_env",{}).get("status")=="stopped"
    if not already_stopped and not acquire_stop_if_flat(active/"data"/EPOCH_NAME):
        abort("Not flat at atomic stop gate")
    try:
        check_runtime(active,online=False,b4=None if rollback else "0")
        confirm_state(active,state)
        backup=coherent_backup(active/"data"/EPOCH_NAME,active)
        freeze_required(active)
        if rollback:
            # Current exact release PIN/clean tracked tree verified above.
            cmd(["git","reset","--hard",BASE],cwd=active,timeout=75)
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
        restart_with_feature(not rollback)
        check_runtime(active,online=True,b4="0" if rollback else "1")
        verify_health(timeout_seconds=105)
        if not rollback:
            check_capture_root(active)
        confirm_state(active,state)
        freeze_required(active)
        cmd(["pm2","save"],timeout=25)
        print("SUCCESS:", "B4 CAPTURE DISABLED / rollback" if rollback else
              "B4 CAPTURE ON / observation only")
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
        print("B4 GUARDED CUTOVER BLOCKED:",exc,file=sys.stderr)
        raise SystemExit(2)
