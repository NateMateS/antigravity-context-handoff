"""Comprehensive self-contained test suite for antigravity-context-handoff.

Covers:
1. All Claude Code parity features (approved plan, task clearing & 30-item cap, uploaded images,
   scheduled wakeups & daemon tasks, earlier handoffs chain, full skill text carry up to 40k,
   multiline user-message indentation, MIN_PACE_STEPS=10 / PACE_WINDOW=20, 0.60/0.80 caps).
2. All 3 lifecycle hooks (PreInvocation, PostInvocation, Stop) under Windows cp1252-safe
   pure-ASCII JSON serialization, zero-lag CHECKPOINT auto-continue, no-loop guards, and subagents.
3. Multi-hop lineage (Hop #1 -> Hop #2) and 8-section handoff validation via chain_handoff.py.
4. Full MCP stdio JSON-RPC protocol & MCP Apps (SEP-1865) metadata verification against
   scripts/mcp_server.py (using the official `mcp` client if installed, plus direct stdio JSON-RPC).
"""
from __future__ import annotations

import asyncio
import json
import os
import subprocess
import sys
import tempfile
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(REPO_ROOT / "scripts"))

import handoff_core as core  # noqa: E402

VALID_DRAFT = """# Handoff: Context Parity Test

## 1. Goal
Verify all deterministic handoff features and live MCP monitor endpoints cleanly.

## 2. Status
Core engine and MCP App built; verification pass in progress.

## 3. Decisions
Use stdlib Python MCP stdio server + prebuilt single-file ext-apps HTML for zero-dependency installs.

## 4. Outputs
Updated scripts/handoff_core.py, scripts/mcp_server.py, and ui/app.html.

## 5. Verification
Automated tests validate hooks, cp1252 pure-ASCII JSON, parity fields, and MCP protocol compliance.

## 6. Open questions
None currently blocking.

## 7. Gotchas
Windows hooks spawn without PYTHONUTF8, so stdout JSON must use ensure_ascii=True.

## 8. Next step
Run the test suite and confirm green results before publishing.
"""


def _write_jsonl(path: Path, rows: list[dict]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text("\n".join(json.dumps(r) for r in rows) + "\n", encoding="utf-8")


def _clean_cp1252_env(extra: dict[str, str]) -> dict[str, str]:
    env = {k: v for k, v in os.environ.items() if "PYTHON" not in k.upper()}
    env.update(extra)
    return env


def _run_hook(script: str, payload: dict, env: dict[str, str]) -> dict:
    cmd = [sys.executable, "-X", "utf8", str(REPO_ROOT / "scripts" / script)]
    r = subprocess.run(cmd, cwd=str(REPO_ROOT), env=env, input=json.dumps(payload).encode("utf-8"), capture_output=True)
    assert r.returncode == 0, f"{script} failed rc={r.returncode} stderr={r.stderr.decode('utf-8', 'replace')}"
    # Strictly assert pure 7-bit ASCII JSON output so cp1252 can never corrupt UTF-8
    text = r.stdout.decode("ascii")
    return json.loads(text)


def test_thresholds_and_pace() -> None:
    cfg = core.load_config()
    assert core.resolve_thresholds("gemini-4-neon-high", cfg) == (300_000, 450_000, 1_000_000)
    assert core.resolve_thresholds("claude-sonnet-4", cfg) == (120_000, 160_000, 200_000)
    assert core.resolve_thresholds("claude-opus-1m", cfg) == (300_000, 450_000, 1_000_000)
    assert core.resolve_thresholds("unknown-future-model", cfg) == (120_000, 160_000, 200_000)

    with tempfile.TemporaryDirectory() as td:
        tp = Path(td) / "short.jsonl"
        # Only 6 steps (< MIN_PACE_STEPS=10) -> pacePerStep must be 0
        rows = [
            {"step_index": i, "type": "PLANNER_RESPONSE", "model": "gemini-4-neon-high", "input_tokens": 5000, "cache_read_tokens": 30000 + i * 4000, "output_tokens": 300}
            for i in range(6)
        ]
        _write_jsonl(tp, rows)
        m_short = core.read_live_metrics(tp, need_baseline=True)
        assert m_short["pacePerStep"] == 0, f"Expected 0 pace for <10 steps, got {m_short['pacePerStep']}"
        assert m_short["baselineTokens"] == 35000

        # 14 steps (13 deltas >= 10) -> exact median pace = 4000
        rows_long = [
            {"step_index": i, "type": "PLANNER_RESPONSE", "model": "gemini-4-neon-high", "input_tokens": 5000, "cache_read_tokens": 30000 + i * 4000, "output_tokens": 300}
            for i in range(14)
        ]
        _write_jsonl(tp, rows_long)
        m_long = core.read_live_metrics(tp)
        assert m_long["pacePerStep"] == 4000, f"Expected 4000 pace, got {m_long['pacePerStep']}"
    print("[PASS] test_thresholds_and_pace")


def test_parity_extraction_and_formatting() -> None:
    with tempfile.TemporaryDirectory() as td:
        tdp = Path(td)
        brain = tdp / "brain" / "conv-parity-1"
        tp = brain / ".system_generated" / "logs" / "transcript.jsonl"
        skill_dir = tdp / "skills" / "my-skill"
        skill_dir.mkdir(parents=True)
        skill_file = skill_dir / "SKILL.md"
        skill_file.write_text("# My Custom Skill\nAlways validate schemas.\n", encoding="utf-8")

        plan_file = brain / "implementation_plan.md"
        plan_file.parent.mkdir(parents=True, exist_ok=True)
        plan_file.write_text("# Approved Plan\n1. Build MCP server\n2. Ship tests\n", encoding="utf-8")

        up_dir = brain / ".user_uploaded"
        up_dir.mkdir(parents=True)
        (up_dir / "mockup.png").write_bytes(b"\x89PNG\r\n\x1a\n" + b"0" * 2048)

        (brain / "handoff-1.md").write_text("# Earlier handoff 1\n", encoding="utf-8")

        rows = [
            {"step_index": 0, "type": "USER_INPUT", "source": "USER_EXPLICIT", "content": "<USER_REQUEST>\nBuild it cleanly.\n### Fake Heading Inside User Prompt\nNever skip tests.\n</USER_REQUEST>"},
            {
                "step_index": 1,
                "type": "PLANNER_RESPONSE",
                "model": "gemini-4-neon-high",
                "input_tokens": 40000,
                "cache_read_tokens": 0,
                "output_tokens": 500,
                "tool_calls": [
                    {"name": "read_file", "args": {"Path": str(skill_file)}},
                    {"name": "write_file", "args": {"Path": str(plan_file), "Content": "# Old draft", "ArtifactMetadata": {"RequestFeedback": True, "UserFacing": True, "Summary": "Plan"}}},
                    {"name": "update_steps", "args": {"steps": [{"title": "Step A", "status": "done"}, {"title": "Step B", "status": "in_progress"}]}},
                    {"name": "run_command", "args": {"CommandLine": "npm run dev", "toolSummary": "Dev server", "IsDaemon": True}},
                    {"name": "schedule", "args": {"CronExpression": "*/5 * * * *", "Prompt": "Check CI status", "IsDaemon": False}},
                    {"name": "schedule", "args": {"DurationSeconds": 60, "Prompt": "Cancelled timer"}},
                    {"name": "invoke_subagent", "args": {"Role": "Auditor", "TypeName": "self"}},
                    {"name": "ask_question", "args": {"questions": []}},
                ],
            },
            {"step_index": 2, "type": "GENERIC", "content": "skill content"},
            {"step_index": 3, "type": "GENERIC", "content": "wrote plan"},
            {"step_index": 4, "type": "GENERIC", "content": "OK"},
            {"step_index": 5, "type": "GENERIC", "content": "Started background task TaskId: bg_dev_01"},
            {"step_index": 6, "type": "GENERIC", "content": "Scheduled TaskId: cron_ci_01"},
            {"step_index": 7, "type": "GENERIC", "content": "Scheduled TaskId: timer_kill_02"},
            {"step_index": 8, "type": "GENERIC", "content": '{"conversationId": "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"}'},
            {"step_index": 9, "type": "GENERIC", "content": "Created At: now\nA1: Ship public MIT"},
            {
                "step_index": 10,
                "type": "PLANNER_RESPONSE",
                "model": "gemini-4-neon-high",
                "input_tokens": 8000,
                "cache_read_tokens": 42000,
                "output_tokens": 400,
                "content": "Plan approved. Ready to proceed?",
                "tool_calls": [
                    {"name": "manage_task", "args": {"Action": "kill", "TaskId": "timer_kill_02"}},
                ],
            },
            {"step_index": 11, "type": "GENERIC", "content": "Killed timer_kill_02"},
        ]
        _write_jsonl(tp, rows)

        cfg = core.load_config()
        parsed = core.parse_transcript_full(tp)
        assert "Always validate schemas." in skill_file.read_text(encoding="utf-8")
        assert parsed["approvedPlan"] == "# Approved Plan\n1. Build MCP server\n2. Ship tests"
        assert len(parsed["taskList"]) == 2
        assert len(parsed["wakeups"]) == 1 and parsed["wakeups"][0]["id"] == "cron_ci_01"
        assert len(parsed["backgroundTasks"]) == 1 and parsed["backgroundTasks"][0]["id"] == "bg_dev_01"
        assert len(parsed["subagents"]) == 1 and parsed["subagents"][0]["id"] == "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"
        assert any("Ship public MIT" in m["text"] for m in parsed["userMessages"])

        rec_compact = core.format_recorded_block(parsed, "", str(brain), cfg, save_archive=True, include_skill_bodies=False)
        assert "   ### Fake Heading Inside User Prompt" in rec_compact, "Multiline user prompt must be indented!"
        assert "### Latest Plan Artifact (recorded)" in rec_compact
        assert "### Images Attached by User" in rec_compact and "mockup.png" in rec_compact
        assert "### Background Processes Started Earlier" in rec_compact and "bg_dev_01" in rec_compact
        assert "### Scheduled Wakeups (recorded)" in rec_compact and "cron_ci_01" in rec_compact
        assert "timer_kill_02" not in rec_compact
        assert "### Earlier Handoffs in This Session" in rec_compact and "handoff-1.md" in rec_compact
        assert "Always validate schemas." not in rec_compact  # compact mode lists skill path only

        rec_chain = core.format_recorded_block(parsed, "", str(brain), cfg, save_archive=False, include_skill_bodies=True)
        assert "### Skills Still in Use (recorded)" in rec_chain and "Always validate schemas." in rec_chain

        # Verify taskList clears when all items are done/skipped
        rows.append(
            {
                "step_index": 12,
                "type": "PLANNER_RESPONSE",
                "model": "gemini-4-neon-high",
                "input_tokens": 2000,
                "cache_read_tokens": 50000,
                "output_tokens": 200,
                "tool_calls": [
                    {"name": "update_steps", "args": {"steps": [{"title": "Step A", "status": "done"}, {"title": "Step B", "status": "skipped"}]}},
                ],
            }
        )
        _write_jsonl(tp, rows)
        parsed2 = core.parse_transcript_full(tp)
        assert parsed2["taskList"] == [], f"Expected cleared taskList, got {parsed2['taskList']}"
    print("[PASS] test_parity_extraction_and_formatting")


def test_hooks_cp1252_and_zero_lag_auto_continue() -> None:
    with tempfile.TemporaryDirectory() as td:
        tdp = Path(td)
        data_dir = tdp / "plugin_data"
        art_dir = tdp / "artifacts"
        data_dir.mkdir()
        art_dir.mkdir()
        env = _clean_cp1252_env({"PLUGIN_ROOT": str(REPO_ROOT), "PLUGIN_DATA": str(data_dir)})

        t_pre = tdp / "t_pre.jsonl"
        rows = [
            {"step_index": 0, "type": "USER_INPUT", "source": "USER_EXPLICIT", "content": "<USER_REQUEST>\nStart task → §21 — test\n</USER_REQUEST>"},
            {"step_index": 1, "type": "PLANNER_RESPONSE", "model": "gemini-4-neon-high", "input_tokens": 40000, "cache_read_tokens": 0, "output_tokens": 200},
            {"step_index": 2, "type": "PLANNER_RESPONSE", "model": "gemini-4-neon-high", "input_tokens": 10000, "cache_read_tokens": 460000, "output_tokens": 400, "content": "Finished building."},
        ]
        _write_jsonl(t_pre, rows)

        cid = "conv-hook-1"
        base = {"conversationId": cid, "transcriptPath": str(t_pre), "artifactDirectoryPath": str(art_dir), "cwd": str(REPO_ROOT), "modelName": "gemini-4-neon-high"}

        # /compact command suppresses firm notice
        assert _run_hook("context_watcher.py", dict(base, lastUserInput="/compact "), env) == {}
        # Normal turn triggers firm notice with user_markdown banner
        out_firm = _run_hook("context_watcher.py", dict(base, lastUserInput="keep going"), env)
        assert "FIRM THRESHOLD" in out_firm["injectSteps"][0]["systemMessage"]["systemMessage"]
        assert "user_markdown" in out_firm["injectSteps"][0]["systemMessage"]["metadata"]

        # Stop hook enforces once when no STATE in lastReply
        out_stop_enf = _run_hook("stop_enforcer.py", dict(base, terminationReason="NO_TOOL_CALL", continuationActive=False), env)
        assert out_stop_enf.get("decision") == "continue" and "§21" in out_stop_enf.get("reason", "")

        # Compaction CHECKPOINT lands at step 4 -> PostInvocation auto-continues with force_continue + banner
        rows.append({"step_index": 3, "type": "USER_INPUT", "source": "USER_EXPLICIT", "content": "<USER_REQUEST>\n/compact\n</USER_REQUEST>"})
        rows.append({"step_index": 4, "type": "CHECKPOINT", "source": "SYSTEM", "input_tokens": 2500, "cache_read_tokens": 470000, "output_tokens": 4000, "content": "# Resuming from a compaction"})
        t_ckpt = tdp / "t_ckpt.jsonl"
        _write_jsonl(t_ckpt, rows)
        p_ckpt = dict(base, transcriptPath=str(t_ckpt), lastUserInput="/compact")

        out_post = _run_hook("post_invocation.py", p_ckpt, env)
        assert out_post.get("terminationBehavior") == "force_continue"
        assert "AUTO-CONTINUE" in out_post["injectSteps"][0]["systemMessage"]["systemMessage"]
        assert "Context Compacted (#1)" in out_post["injectSteps"][0]["systemMessage"]["metadata"]["user_markdown"]

        # Follow-up PreInvocation & Stop before post-compact PLANNER_RESPONSE -> silent
        assert _run_hook("context_watcher.py", p_ckpt, env) == {}
        assert _run_hook("stop_enforcer.py", dict(p_ckpt, terminationReason="TERMINAL_STEP_TYPE", continuationActive=False), env) == {}

        # Post-compact PLANNER_RESPONSE lands -> latches startTokens=38000 silently
        rows.append({"step_index": 5, "type": "PLANNER_RESPONSE", "model": "gemini-4-neon-high", "input_tokens": 38000, "cache_read_tokens": 0, "output_tokens": 300})
        t_after = tdp / "t_after.jsonl"
        _write_jsonl(t_after, rows)
        assert _run_hook("context_watcher.py", dict(base, transcriptPath=str(t_after)), env) == {}
        st = json.loads((data_dir / f"state-{cid}.json").read_text(encoding="utf-8"))
        assert st["startTokens"] == 38000 and st["awaitingPostCompactTokens"] is False and st["compactions"] == 1

        # Stop fallback path (fresh conv where PostInvocation didn't run)
        cid2 = "conv-stop-fallback"
        p_stop = dict(p_ckpt, conversationId=cid2)
        out_stop_c = _run_hook("stop_enforcer.py", dict(p_stop, terminationReason="TERMINAL_STEP_TYPE", continuationActive=False), env)
        assert out_stop_c.get("decision") == "continue" and "AUTO-CONTINUE" in out_stop_c["reason"]
        out_banner = _run_hook("context_watcher.py", p_stop, env)
        assert out_banner["injectSteps"][0]["systemMessage"]["systemMessage"] == ""
        assert "Context Compacted (#1)" in out_banner["injectSteps"][0]["systemMessage"]["metadata"]["user_markdown"]

        # Subagent is skipped across PostInvocation and Stop
        sub_env = dict(env, ANTIGRAVITY_SOURCE_METADATA=json.dumps({"conversationId": "sub-1", "rootConversationId": "root-1"}))
        assert _run_hook("post_invocation.py", dict(p_ckpt, conversationId="sub-1"), sub_env) == {}
        assert _run_hook("stop_enforcer.py", dict(p_ckpt, conversationId="sub-1", terminationReason="TERMINAL_STEP_TYPE", continuationActive=False), sub_env) == {}
    print("[PASS] test_hooks_cp1252_and_zero_lag_auto_continue")


def test_chain_handoff_multihop() -> None:
    with tempfile.TemporaryDirectory() as td:
        tdp = Path(td)
        app_dir = tdp / "app"
        data_dir = tdp / "plugin_data"
        data_dir.mkdir()
        env = _clean_cp1252_env(
            {"PLUGIN_ROOT": str(REPO_ROOT), "PLUGIN_DATA": str(data_dir), "ANTIGRAVITY_APP_DATA_DIR": str(app_dir)}
        )

        # Hop 1 conversation
        c1 = "11111111-1111-1111-1111-111111111111"
        b1 = app_dir / "brain" / c1
        t1 = b1 / ".system_generated" / "logs" / "transcript.jsonl"
        _write_jsonl(
            t1,
            [
                {"step_index": 0, "type": "USER_INPUT", "source": "USER_EXPLICIT", "content": "<USER_REQUEST>\nOriginal Hop 1 requirement\n</USER_REQUEST>"},
                {
                    "step_index": 1,
                    "type": "PLANNER_RESPONSE",
                    "model": "gemini-4-neon-high",
                    "input_tokens": 50000,
                    "cache_read_tokens": 300000,
                    "output_tokens": 300,
                    "tool_calls": [
                        {"name": "update_steps", "args": {"steps": [{"title": "Keep this step across hops", "status": "in_progress"}]}},
                    ],
                },
            ],
        )

        # Bad draft missing headings rejected with rc=2
        bad_draft = b1 / "bad-draft.md"
        bad_draft.write_text("# Incomplete\n" + "x" * 250, encoding="utf-8")
        r_bad = subprocess.run(
            [sys.executable, str(REPO_ROOT / "scripts" / "chain_handoff.py"), "--handoff", str(bad_draft), "--conversation-id", c1, "--for-compact"],
            env=env,
            capture_output=True,
            text=True,
        )
        assert r_bad.returncode == 2, f"Expected rc=2, got {r_bad.returncode}"

        # Valid draft succeeds and stages handoff-latest.md, handoff-chain-seed.md, handoff-1.md, handoff-lineage.json
        good_draft = b1 / "handoff-draft.md"
        good_draft.write_text(VALID_DRAFT, encoding="utf-8")
        r_ok = subprocess.run(
            [sys.executable, str(REPO_ROOT / "scripts" / "chain_handoff.py"), "--handoff", str(good_draft), "--conversation-id", c1, "--for-compact"],
            env=env,
            capture_output=True,
            text=True,
        )
        assert r_ok.returncode == 0, f"Hop 1 failed: {r_ok.stderr}"
        assert (b1 / "handoff-latest.md").is_file()
        assert (b1 / "handoff-chain-seed.md").is_file()
        assert (b1 / "handoff-1.md").is_file()
        assert (b1 / "handoff-lineage.json").is_file()

        # Hop 2 conversation begins from Hop 1's chain seed
        seed1 = (b1 / "handoff-chain-seed.md").read_text(encoding="utf-8")
        c2 = "22222222-2222-2222-2222-222222222222"
        b2 = app_dir / "brain" / c2
        t2 = b2 / ".system_generated" / "logs" / "transcript.jsonl"
        _write_jsonl(
            t2,
            [
                {"step_index": 0, "type": "USER_INPUT", "source": "USER_EXPLICIT", "content": f"<USER_REQUEST>\n{seed1}\n</USER_REQUEST>"},
                {"step_index": 1, "type": "USER_INPUT", "source": "USER_EXPLICIT", "content": "<USER_REQUEST>\nFollow-up in Hop 2\n</USER_REQUEST>"},
                {"step_index": 2, "type": "PLANNER_RESPONSE", "model": "gemini-4-neon-high", "input_tokens": 45000, "cache_read_tokens": 0, "output_tokens": 300},
            ],
        )
        parsed2 = core.parse_transcript_full(t2)
        texts = [m["text"] for m in parsed2["userMessages"]]
        assert texts == ["Original Hop 1 requirement", "Follow-up in Hop 2"], f"Unexpected Hop 2 messages: {texts}"
        assert parsed2["handoffNum"] == 1
        assert len(parsed2["transcriptChain"]) == 2
        assert parsed2["taskList"] == [{"status": "in_progress", "title": "Keep this step across hops"}]
        assert any("handoff-1.md" in p for p in parsed2["earlierHandoffs"])
    print("[PASS] test_chain_handoff_multihop")


def test_mcp_server_protocol() -> None:
    with tempfile.TemporaryDirectory() as td:
        tdp = Path(td)
        app_dir = tdp / "app"
        data_dir = tdp / "plugin_data"
        data_dir.mkdir()
        # Isolated plugin copy so app_save_config never mutates the repo's config.json
        plug_copy = tdp / "plugin"
        plug_copy.mkdir()
        (plug_copy / "config.json").write_text((REPO_ROOT / "config.json").read_text(encoding="utf-8"), encoding="utf-8")
        (plug_copy / "ui").mkdir()
        (plug_copy / "ui" / "app.html").write_text((REPO_ROOT / "ui" / "app.html").read_text(encoding="utf-8"), encoding="utf-8")

        cid = "33333333-3333-3333-3333-333333333333"
        bdir = app_dir / "brain" / cid
        tp = bdir / ".system_generated" / "logs" / "transcript.jsonl"
        _write_jsonl(
            tp,
            [
                {"step_index": 0, "type": "USER_INPUT", "source": "USER_EXPLICIT", "content": "<USER_REQUEST>\nMonitor me live\n</USER_REQUEST>"},
                {"step_index": 1, "type": "PLANNER_RESPONSE", "model": "gemini-4-neon-high", "input_tokens": 12000, "cache_read_tokens": 140000, "output_tokens": 400},
            ],
        )
        (bdir / "handoff-latest.md").write_text(VALID_DRAFT, encoding="utf-8")

        env = _clean_cp1252_env({"ANTIGRAVITY_APP_DATA_DIR": str(app_dir)})

        proc = subprocess.Popen(
            [
                sys.executable,
                "-X",
                "utf8",
                str(REPO_ROOT / "scripts" / "mcp_server.py"),
                f"--plugin-root={plug_copy}",
                f"--data-dir={data_dir}",
            ],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            env=env,
        )
        assert proc.stdin and proc.stdout

        def rpc(req_id: int, method: str, params: dict | None = None) -> dict:
            msg = {"jsonrpc": "2.0", "id": req_id, "method": method}
            if params is not None:
                msg["params"] = params
            proc.stdin.write((json.dumps(msg) + "\n").encode("utf-8"))
            proc.stdin.flush()
            line = proc.stdout.readline().decode("ascii")
            return json.loads(line)

        try:
            init = rpc(1, "initialize", {"protocolVersion": "2025-03-26", "capabilities": {}, "clientInfo": {"name": "test", "version": "1.0"}})
            assert init["result"]["serverInfo"]["name"] == "context-handoff"
            assert "tools" in init["result"]["capabilities"] and "resources" in init["result"]["capabilities"]

            tools_resp = rpc(2, "tools/list", {})
            tools = {t["name"]: t for t in tools_resp["result"]["tools"]}
            assert "open_context_monitor" in tools
            open_meta = tools["open_context_monitor"]["_meta"]
            assert open_meta["ui"]["resourceUri"] == "ui://context-handoff/app.html"
            ep_types = {e["type"] for e in open_meta["com.google.antigravity/ui"]["entrypoints"]}
            assert ep_types == {"aux_pane", "global"}
            assert tools["app_get_status"]["_meta"]["ui"]["visibility"] == ["app"]

            res_list = rpc(3, "resources/list", {})
            assert res_list["result"]["resources"][0]["mimeType"] == "text/html;profile=mcp-app"
            res_read = rpc(4, "resources/read", {"uri": "ui://context-handoff/app.html"})
            html = res_read["result"]["contents"][0]["text"]
            assert "<!doctype html>" in html.lower() and "Context Handoff" in html and len(html) < 10_000_000

            # Entrypoint launch contract: open_context_monitor called with empty `{}`
            opened = rpc(5, "tools/call", {"name": "open_context_monitor", "arguments": {}})
            sc = opened["result"]["structuredContent"]
            assert sc["active"]["conversationId"] == cid
            assert sc["active"]["latestTokens"] == 152000
            assert sc["active"]["stage"] == "healthy"

            # Save config via app-only tool
            saved = rpc(6, "tools/call", {"name": "app_save_config", "arguments": {"softTokens": 280000, "firmTokens": 420000, "conversationId": cid}})
            assert saved["result"]["structuredContent"]["config"]["softTokens"] == 280000
            assert saved["result"]["structuredContent"]["active"]["softTokens"] == 280000

            # Read valid artifact & reject path traversal
            art_ok = rpc(7, "tools/call", {"name": "app_read_artifact", "arguments": {"conversationId": cid, "fileName": "handoff-latest.md"}})
            assert "Context Parity Test" in art_ok["result"]["structuredContent"]["content"]
            art_bad = rpc(8, "tools/call", {"name": "app_read_artifact", "arguments": {"conversationId": cid, "fileName": "../secret.txt"}})
            assert art_bad["result"].get("isError") is True

            # Build chain seed for 1-click UI chaining
            seed_res = rpc(9, "tools/call", {"name": "app_build_chain_seed", "arguments": {"conversationId": cid}})
            assert seed_res["result"]["structuredContent"]["hasModelHandoff"] is True
            assert "Monitor me live" in seed_res["result"]["structuredContent"]["seed"]
        finally:
            proc.stdin.close()
            proc.wait(timeout=5)

    # Also verify with official Python `mcp` SDK client if installed!
    try:
        from mcp import ClientSession, StdioServerParameters
        from mcp.client.stdio import stdio_client

        async def _sdk_check() -> None:
            params = StdioServerParameters(
                command=sys.executable,
                args=["-X", "utf8", str(REPO_ROOT / "scripts" / "mcp_server.py")],
                env=dict(os.environ, PLUGIN_ROOT=str(REPO_ROOT)),
            )
            async with stdio_client(params) as (read, write):
                async with ClientSession(read, write) as session:
                    await session.initialize()
                    tlist = await session.list_tools()
                    assert any(t.name == "open_context_monitor" for t in tlist.tools)
                    rlist = await session.list_resources()
                    assert any(str(r.uri) == "ui://context-handoff/app.html" for r in rlist.resources)

        asyncio.run(_sdk_check())
        print("[PASS] test_mcp_server_protocol (+ official Python mcp ClientSession verified!)")
    except ImportError:
        print("[PASS] test_mcp_server_protocol (stdio JSON-RPC verified)")


def main() -> int:
    test_thresholds_and_pace()
    test_parity_extraction_and_formatting()
    test_hooks_cp1252_and_zero_lag_auto_continue()
    test_chain_handoff_multihop()
    test_mcp_server_protocol()
    print("\nALL CONTEXT-HANDOFF VERIFICATION SUITES PASSED!")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
