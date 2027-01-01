#!/usr/bin/env python3
"""Synthetic flat/frozen B7 shadow cutover and rollback safety. No PM2 actions."""
import importlib.util
from pathlib import Path
import os
import sys
import tempfile
from unittest.mock import patch

HERE=Path(__file__).resolve().parent
sys.path.insert(0,str(HERE))
spec=importlib.util.spec_from_file_location("b7_guard",HERE/"guarded_b113_cutover.py")
m=importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)

def run_tests():
    assert m.BASE=="351499526eccec16036a4c1d03a02abdcf76ac89"
    assert m.B113_REQUIRED=="fe86fdef91075a1ecf4967e0ef5e583016741541"
    assert m.CAPTURE_ENV=="BOT_PAPER_B7_SHADOW"
    for name in (
        ("node","scripts/test_b5_observer.js"),
        ("node","scripts/test_b7_paper.js"),
        ("python3","scripts/test_b6_exit_study.py"),
        ("node","scripts/test_b4_event_flow_probe.js"),
        ("node","scripts/test_b4_paper_event_journal.js"),
        ("node","scripts/test_b4_recorded_events.js"),
        ("node","scripts/test_paper_exit_only_restart.js"),
        ("node","scripts/test_priority_paper_exit_monitor.js"),
        ("node","scripts/test_xrpl_rpc_overload.js"),
    ):
        assert name in m.CHECKS,name
    with tempfile.TemporaryDirectory() as td:
        root=Path(td)
        (root/"state").mkdir()
        try:
            m.freeze_required(root)
            raise AssertionError("Missing sentinel was not rejected")
        except RuntimeError:pass
        freeze=root/m.SENTINEL
        freeze.write_text("operator-owned freeze\n")
        freeze.chmod(0o600)
        m.freeze_required(root)
        freeze.chmod(0o644)
        try:
            m.freeze_required(root)
            raise AssertionError("Public sentinel permissions not rejected")
        except RuntimeError:pass
        freeze.chmod(0o600)

        data=root/"data"
        (data/"b4-event-capture").mkdir(parents=True)
        (data/"b5-observations").mkdir(mode=0o700)
        out=data/"b53-observations"
        out.mkdir(mode=0o700)
        f=out/"2026-12-19.jsonl"
        f.write_text('{"schema":1,"type":"session","atMs":1000}\n')
        f.chmod(0o600)
        (data/"market-tape").mkdir(mode=0o700)
        baseline=data/"b5-observations"/f.name
        baseline.write_bytes(f.read_bytes())
        baseline.chmod(0o600)
        shadow=data/"b7-shadow"
        shadow.mkdir(mode=0o700)
        ledger=shadow/"portfolio.jsonl"
        ledger.touch(mode=0o600)
        try:
            m.check_capture_root(root)
            raise AssertionError("Empty ledger accepted")
        except RuntimeError:pass
        project=HERE.parent
        m.cmd(["node","-e","""
const {B7Paper}=require('./dist/research/b7Paper');
const b=new B7Paper(process.argv[1],{allowed:()=>true,tagged:()=>true});
b.enter('ABC:rpYYe5GQWX7hEPkyMGuDnaCvYM74BxtBLL:2026-12-25:B:123',
{source:'amm',observedAtMs:Date.now(),poolXRP:2000,poolTokens:100000,tradingFeeUnits:500});
""",str(root)],cwd=project)
        m.check_capture_root(root,999)
        original=m.snapshot(root,project)
        assert original==ledger.read_bytes() and b'"left":1' in original
        for raw in (original[:-1],original.replace(b'"left":1',b'"left":0'),original+original):
            ledger.write_bytes(raw)
            try:
                m.snapshot(root,project)
                raise AssertionError("Invalid replay accepted")
            except RuntimeError:pass
        ledger.write_bytes(original)
        try:
            m.snapshot(root,project,original+original)
            raise AssertionError("Truncated prefix accepted")
        except RuntimeError:pass
        for since,mode in [(None,0o644),(999,0o644)]:
            ledger.chmod(mode)
            try:
                m.check_capture_root(root,since)
                raise AssertionError("Existing, public or stale ledger accepted")
            except RuntimeError:pass
        ledger.chmod(0o600)
        try:
            m.check_capture_root(root,1001)
            raise AssertionError("Stale session accepted")
        except RuntimeError:pass
        f.chmod(0o644)
        try:
            m.check_capture_root(root,999)
            raise AssertionError("Unsafe journal accepted")
        except RuntimeError:pass
        env=dict(BOT_PAPER_B9_LAUNCH="1",BOT_PAPER_B93_RECOVERY="1",BOT_PAPER_B111_SHADOW="1",BOT_PAPER_B113_EXITS="0",BOT_PAPER_B8_SHADOW="1",BOT_PAPER_B7_SHADOW="1",BOT_PAPER_B53_COVERAGE="1",BOT_PAPER_B5_OBSERVE="1",BOT_PAPER_B4_EVENT_CAPTURE="1",BOT_USE_RESERVE_QUOTES="1",
                 MAX_OPEN_TRADES="0",BOT_PAPER_PRIORITY_EXIT_MONITOR="0",
                 BOT_PAPER_STREAM_SHADOW_ONLY="1")
        with patch.object(m,"pm2_process",return_value={"pm2_env":env}), patch.object(m,"require_safe_runtime"):
            m.check_runtime(root,online=True,b7="1")
            for key in list(env)+[m.CAPTURE_ENV]:
                with patch.dict(env,{key:"bad"}):
                    try:
                        m.check_runtime(root,online=True,b7="1")
                        raise AssertionError(key)
                    except RuntimeError:pass

        f.chmod(0o600)
        d=data/"b8-shadow"
        d.mkdir(mode=0o700)
        (d/"portfolio.jsonl").touch(mode=0o600)
        journal=d/"2026-12-25.jsonl"
        journal.write_text('{"schema":1,"type":"session","coldWindows":true,"at":1000}\n')
        journal.chmod(0o600)
        m.check_b8(root,999)
        for since in [1001]:
            try:
                m.check_b8(root,since)
                raise AssertionError("Existing or stale B8 session accepted")
            except RuntimeError:pass
        journal.chmod(0o644)
        try:
            m.check_b8(root,999)
            raise AssertionError("Public B8 journal accepted")
        except RuntimeError:pass
        journal.chmod(0o600)
        raw8=original.replace(b":B:",b":H:")
        (d/"portfolio.jsonl").write_bytes(raw8)
        assert m.snapshot(root,project,lane="b8")==raw8
        m.check_b93(root)
        launch=data/"b9-launch"
        launch.mkdir(mode=0o700)
        j=launch/"2026-12-27.jsonl"
        j.write_text('{"schema":1,"type":"session","at":1000}\n')
        j.chmod(0o600)
        for since in [999,1001]:
            try:
                m.check_b9(root,since,0)
                raise AssertionError("Missing pulse or existing directory accepted")
            except RuntimeError:pass
        with j.open("a") as out:out.write('{"schema":1,"type":"pulse","at":11000}\n')
        m.check_b9(root,999,0)
        history=m.launch_history(root)
        try:
            m.launch_history(root,fresh=True)
            raise AssertionError("stale B9 pulse accepted")
        except RuntimeError:pass
        j.write_bytes(history[j.name].splitlines(keepends=True)[0])
        try:
            m.launch_history(root,history)
            raise AssertionError("truncated B9 accepted")
        except RuntimeError:pass
        j.write_bytes(history[j.name])
        recovery=data/"b93-recovery"
        recovery.mkdir(mode=0o700)
        marker93=recovery/j.name
        marker93.write_text('{"schema":1,"type":"session","at":1000,"simulationOnly":true,"size":0.25,"holdSec":60}\n')
        marker93.chmod(0o600)
        m.check_b93(root,999)
        for since in [None,1001]:
            try:
                m.check_b93(root,since)
                raise AssertionError("existing or stale B93 journal accepted")
            except RuntimeError:pass
        marker93.chmod(0o644)
        try:
            m.check_b93(root,999)
            raise AssertionError("public B93 journal accepted")
        except RuntimeError:pass
        marker93.chmod(0o600)
        study=data/"b111-shadow"
        study.mkdir(mode=0o700)
        journal=study/"events.jsonl"
        import json
        journal.write_text("".join(json.dumps(dict(type=k,at=1000,holdSec=1800,restored=0,schema=1,seq=i,simulationOnly=True))+"\n" for i,k in enumerate(("session","pulse"),1)))
        journal.chmod(0o600)
        initial111=m.check_b111(root,999,target=project)
        assert initial111==journal.read_bytes()
        for t in [1001]:
            try:
                m.check_b111(root,t)
                raise AssertionError("existing or stale B111 accepted")
            except RuntimeError:pass
        try:
            m.check_b111(root,999,True)
            raise AssertionError("accepted absent adaptive flag")
        except RuntimeError:pass
        try:
            m.check_b111(root,prefix=initial111+b"x")
            raise AssertionError("accepted truncated study")
        except RuntimeError:pass
        journal.write_bytes(initial111.replace(b'"restored": 0',b'"restored": 0, "adaptive": true'))
        m.check_b111(root,999,True)
        journal.write_bytes(initial111.splitlines(keepends=True)[0])
        m.check_b111(root,recovering=True)
        try:
            m.check_b111(root)
            raise AssertionError("missing pulse accepted at deployment")
        except RuntimeError:pass
        journal.write_bytes(initial111)
        import time
        with j.open("a") as out:out.write('{"schema":1,"type":"pulse","at":%d}\n'%(time.time_ns()//1000000))
        clean=j.read_bytes()
        with j.open("a") as out:out.write('{"schema":1,"type":"launch","id":"pending","at":%d}\n'%(time.time_ns()//1000000))
        try:
            m.launch_history(root,fresh=True)
            raise AssertionError("active window accepted")
        except RuntimeError as e:
            assert "active B9" in str(e)
        j.write_bytes(clean)
        # Pure dry-run: preflight status must NOT stop/restart/bak/merge.
        state=(0,72,103.65)
        with patch.object(m,"preflight",return_value=state), \
             patch.object(m,"acquire_stop_if_flat",side_effect=AssertionError("stop during status")), \
             patch.object(m,"stage_tests",side_effect=AssertionError("tests during status")):
            assert m.run(root,root/"review","f"*40,"status")==0

        # Unverified flatness blocks deployment BEFORE any PM2 stop or Git.
        with patch.object(m,"preflight",side_effect=RuntimeError("not flat")), \
             patch.object(m,"acquire_stop_if_flat",side_effect=AssertionError("PM2 changed on bad preflight")):
            try:
                m.run(root,root/"review","f"*40,"deploy")
                raise AssertionError("Unsafe deployment was allowed")
            except RuntimeError as e:assert str(e)=="not flat"

        # Full deploy sequencing with all external effects stubbed, including PM2.
        calls=[]
        pin="f"*40
        active=root/"active"
        review=root/"review"
        for d in (active,review):
            for name in ("node_modules","dist"):
                (d/name).mkdir(parents=True)
                (d/name/"marker").write_text(d.name)
        m.dependencies(active,review,pin,False,True)
        assert (active/"node_modules/marker").read_text()=="review"
        m.dependencies(active,review,pin,True,True)
        assert (active/"dist/marker").read_text()=="active"
        assert (active/"node_modules/marker").read_text()=="active"
        def command(args,**_):
            calls.append(tuple(args))
            return ""
        with patch.object(m,"preflight",side_effect=[state,state]) as p, \
             patch.object(m,"stage_tests") as tests, \
             patch.object(m,"acquire_stop_if_flat",return_value=True) as stop, \
             patch.object(m,"check_runtime"), patch.object(m,"check_checkout"), patch.object(m,"dependencies"), \
             patch.object(m,"confirm_state"), \
             patch.object(m,"coherent_backup",return_value=root/"before.db") as backup, \
             patch.object(m,"freeze_required"), \
             patch.object(m,"cmd",side_effect=command), \
             patch.object(m,"git_head",return_value=pin), \
             patch.object(m,"restart_with_feature") as restart, \
             patch.object(m,"verify_health",return_value={"status":"ok"}), \
             patch.object(m,"check_capture_root") as capture, patch.object(m,"check_b9"), patch.object(m,"check_b93"), patch.object(m,"check_b111",return_value=initial111) as shadowcheck, patch.object(m,"check_b8"), patch.object(m,"read_health"):
            assert m.run(root,root/"review",pin,"deploy")==0
            assert p.call_count==2 and tests.call_count==1
            assert stop.call_count==1 and backup.call_count==1
            restart.assert_called_once_with(True)
            assert shadowcheck.call_count==3
            assert (root/"before.b111.jsonl").read_bytes()==initial111
            assert (root/"before.b93"/j.name).read_bytes()==marker93.read_bytes()
            assert (root/"before.b9"/j.name).read_bytes()==j.read_bytes()
            assert capture.call_count==2
            assert capture.call_args.args[0]==root and capture.call_args.args[1]>0
        assert ("git","merge","--ff-only",pin) in calls
        assert ("pm2","save") in calls
        assert (root/("rollback.b8.jsonl" if ("git","reset","--keep",m.BASE) in calls else "before.b8.jsonl")).read_bytes()==raw8
        assert (root/("rollback.b7.jsonl" if ("git","reset","--keep",m.BASE) in calls else "before.b7.jsonl")).read_bytes()==original
        assert not any(c[:2]==("git","reset") for c in calls)

        # Explicit rollback with already stopped PM2 is safe; no second stop.
        calls=[]
        with patch.object(m,"check_b111",return_value=initial111), patch.object(m,"check_b93"), patch.object(m,"check_b9"), patch.object(m,"check_b8"), patch.object(m,"read_health"), patch.object(m,"check_capture_root") as marker, patch.object(m,"preflight",return_value=state), \
             patch.object(m,"pm2_process",return_value={"pm2_env":{"status":"stopped"}}), \
             patch.object(m,"acquire_stop_if_flat",side_effect=AssertionError("PM2 already stopped")), \
             patch.object(m,"check_runtime"), patch.object(m,"check_checkout"), patch.object(m,"dependencies"), \
             patch.object(m,"confirm_state"), \
             patch.object(m,"coherent_backup",return_value=root/"rollback.db"), \
             patch.object(m,"freeze_required"), \
             patch.object(m,"cmd",side_effect=command), \
             patch.object(m,"git_head",return_value=m.BASE), \
             patch.object(m,"restart_with_feature") as restart, \
             patch.object(m,"verify_health",return_value={"status":"ok"}):
            assert m.run(root,root/"review",pin,"rollback")==0
            restart.assert_called_once_with(False)
            assert marker.call_count==2
        assert ("git","reset","--keep",m.BASE) in calls
        assert ("pm2","save") in calls
        assert (root/("rollback.b8.jsonl" if ("git","reset","--keep",m.BASE) in calls else "before.b8.jsonl")).read_bytes()==raw8
        assert (root/("rollback.b7.jsonl" if ("git","reset","--keep",m.BASE) in calls else "before.b7.jsonl")).read_bytes()==original

    # Never inherit live settings or a wallet seed from a root SSH shell.
    with patch.dict(os.environ,{
        "MODE":"AUTO","LIVE_TRADING":"true",
        "TRADING_WALLET_SEED":"synthetic-secret-do-not-propagate",
        "BOT_PAPER_PRIORITY_EXIT_MONITOR":"1",
        "BOT_PAPER_B53_COVERAGE":"0",
        "HUNTERIX_ENABLE_DYNAMIC_MEME_DISCOVERY":"0"
    }):
        with patch.object(m.subprocess,"run") as sub:
            sub.return_value.returncode=0
            m.restart_with_feature(True)
            kwargs=sub.call_args.kwargs
            env=kwargs["env"]
            assert env[m.CAPTURE_ENV]=="1"
            assert env["MODE"]=="PAPER"
            assert env["LIVE_TRADING"]=="false"
            assert env["TRADING_WALLET_SEED"]==""
            assert env["BOT_PAPER_PRIORITY_EXIT_MONITOR"]=="0"
            assert env["BOT_PAPER_B53_COVERAGE"]=="1"
            assert env["BOT_PAPER_B4_EVENT_CAPTURE"]=="1"
            m.restart_with_feature(False)
            restored=sub.call_args.kwargs["env"]
            assert restored["BOT_PAPER_B53_COVERAGE"]=="1"
            assert restored["BOT_PAPER_B5_OBSERVE"]=="1"
            assert env[m.B8_ENV]=="1" and restored[m.B8_ENV]=="1"
            assert env[m.B9_ENV]=="1" and restored[m.B9_ENV]=="1"
            assert env[m.B93_ENV]=="1" and restored[m.B93_ENV]=="1"
            assert env[m.B111_ENV]=="1" and restored[m.B111_ENV]=="1"
            assert env[m.B113_ENV]=="1" and restored[m.B113_ENV]=="0"
            assert restored[m.CAPTURE_ENV]=="1" and restored["BOT_PAPER_B4_EVENT_CAPTURE"]=="1"
            assert "HUNTERIX_ENABLE_DYNAMIC_MEME_DISCOVERY" not in env
            assert sub.call_args.args[0]==[
                "pm2","restart",m.PM2_NAME,"--update-env"]
    print("PASS B11.3 guarded release: private freeze, no-stop on unsafe preflight, status read-only, atomic-stop backup/git sequence, stopped PM2 rollback, and sanitized PM2 env")

if __name__=="__main__":
    run_tests()

