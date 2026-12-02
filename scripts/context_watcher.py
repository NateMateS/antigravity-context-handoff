"""Antigravity PreInvocation hook (O(1) steady-state tail-reader):
1. Measures live context size & step pace in O(1) via tail-seek (~1 ms parse).
2. Recovers true baseline from transcript head/post-compaction on state loss (never freezes startTokens=cur).
3. Emits Soft (300k) and Firm (450k) notices once per cycle with `metadata.user_markdown` inline banners
   (skipped for subagents and suppressed when the user is literally invoking `/compact`).
4. Zero-lag compaction recovery via CHECKPOINT step detection (plus token-drop fallback), restoring
   both deterministic verbatim record AND any pre-compaction 8-section handoff (`handoff-latest.md`),
   and delivering any queued `pendingUserBanner` from the Stop auto-continue hook.
"""
from __future__ import annotations

import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

import handoff_core as core  # noqa: E402


def _fmt_k(n: int) -> str:
    return f"{n:,} ({n // 1000}k)"


def run_hook(payload: dict) -> dict:
    cfg = core.load_config()
    conv_id = payload.get("conversationId") or ""
    transcript_path = payload.get("transcriptPath") or ""
    artifact_dir = payload.get("artifactDirectoryPath") or ""
    workspace_paths = payload.get("workspacePaths") or []
    cwd = payload.get("cwd") or (workspace_paths[0] if workspace_paths else "")
    model_name = payload.get("modelName") or ""
    last_user = str(payload.get("lastUserInput") or "").strip()
    is_compact_cmd = last_user.lower().startswith("/compact")

    if not transcript_path:
        return {}

    state = core.load_state(conv_id)
    need_baseline = int(state.get("startTokens") or 0) == 0
    had_checkpoint_key = "lastCheckpointStep" in state
    metrics = core.read_live_metrics(transcript_path, need_baseline=need_baseline)

    cur = int(metrics["latestTokens"])
    latest_step = int(metrics.get("latestStepIndex", -1))
    ckpt_step = int(metrics.get("latestCheckpointStep", -1))
    if cur <= 0 and ckpt_step < 0:
        return {}

    model = metrics["model"] or model_name
    soft, firm, window = core.resolve_thresholds(model, cfg)

    # Cache subagent determination once per conversation (env -> LS -> transcript head)
    if state.get("isSubagent") is None:
        sub = core.is_subagent_conversation(conv_id, transcript_path)
        if sub is not None:
            state["isSubagent"] = sub
    is_sub = bool(state.get("isSubagent"))

    # Restart-resilient baseline & notice-flag recovery (fixes P0 startTokens=cur bug)
    if need_baseline:
        baseline = int(metrics.get("baselineTokens") or 0) or cur
        state["startTokens"] = baseline
        if metrics.get("sawSoftNotice"):
            state["softNotified"] = True
        if metrics.get("sawFirmNotice"):
            state["firmNotified"] = True
            state["softNotified"] = True
        core.prune_old_states(int(cfg.get("stateTtlDays", 30)))

    # Initialize lastCheckpointStep on fresh or pre-migration state so historical checkpoints
    # that already have newer PLANNER_RESPONSE steps do not spuriously re-trigger recovery.
    if (need_baseline or not had_checkpoint_key) and ckpt_step >= 0 and latest_step > ckpt_step:
        state["lastCheckpointStep"] = ckpt_step

    prev = int(state.get("lastTokens") or 0)
    prev_ckpt = int(state.get("lastCheckpointStep", -1))
    if cur > int(state.get("peakTokens") or 0):
        state["peakTokens"] = cur

    injected_steps: list[dict] = []

    # Deliver any inline user_markdown banner queued by the Stop auto-continue hook
    pending_banner = str(state.get("pendingUserBanner") or "").strip()
    if pending_banner:
        state["pendingUserBanner"] = ""
        injected_steps.append(
            {
                "systemMessage": {
                    "systemMessage": "",
                    "metadata": {"user_markdown": pending_banner},
                }
            }
        )

    injected_msg: str | None = None
    user_banner: str | None = None
    min_before = int(cfg.get("compactionMinBefore", 80000))
    drop_ratio = float(cfg.get("compactionDropRatio", 0.60))

    # If zero-lag CHECKPOINT recovery already fired before the first post-compact PLANNER_RESPONSE,
    # latch the real post-compact baseline once that PLANNER_RESPONSE arrives (without double-firing).
    awaiting = bool(state.get("awaitingPostCompactTokens"))
    just_latched = False
    if awaiting and latest_step > prev_ckpt and cur > 0:
        state["startTokens"] = cur
        state["awaitingPostCompactTokens"] = False
        awaiting = False
        just_latched = True

    checkpoint_triggered = ckpt_step >= 0 and ckpt_step > prev_ckpt
    drop_triggered = (
        (not awaiting)
        and (not just_latched)
        and (not checkpoint_triggered)
        and prev >= min_before
        and cur > 0
        and cur <= int(prev * drop_ratio)
    )

    # 1. Compaction detected (zero-lag via CHECKPOINT step, or fallback via token drop)
    if checkpoint_triggered or drop_triggered:
        msg, banner = core.build_compaction_recovery(
            conv_id=conv_id,
            transcript_path=transcript_path,
            artifact_dir=artifact_dir,
            cwd=cwd,
            model=model,
            is_sub=is_sub,
            state=state,
            metrics=metrics,
            cfg=cfg,
            via="PreInvocation",
            checkpoint_triggered=checkpoint_triggered,
            auto_continue=False,
        )
        if msg:
            injected_msg = msg
            user_banner = banner

    # 2. Soft & Firm threshold notices (skipped for subagents, `/compact` turns, and while awaiting post-compact tokens)
    elif (
        (not awaiting)
        and (not is_compact_cmd)
        and cur > 0
        and not (is_sub and bool(cfg.get("skipSubagentsForNotices", True)))
    ):
        min_growth = max(int(cfg.get("minGrowthAfterReset", 50000)), int(soft * 0.25))
        eligible = (cur - int(state.get("startTokens") or 0)) >= min_growth
        pace = int(metrics.get("pacePerStep") or 0)

        if eligible and cur >= firm and not state.get("firmNotified"):
            state["firmNotified"] = True
            state["softNotified"] = True
            core.log_telemetry(
                {
                    "event": "firm_notice",
                    "conversationId": conv_id,
                    "model": model,
                    "tokens": cur,
                    "firmThreshold": firm,
                    "pacePerStep": pace,
                }
            )
            injected_msg = (
                f"[CONTEXT NOTICE — FIRM THRESHOLD REACHED]\n"
                f"Live context: {_fmt_k(cur)} of {window // 1000}k window "
                f"(cached: {metrics['latestCached']:,}, new: {metrics['latestInput']:,}; "
                f"firm threshold: {firm // 1000}k).\n"
                f"Do not start new large tasks in this context. Finish only the immediate atomic step "
                f"if nearly done, flush your durable §21 STATE (or run the `handoff` skill with `--for-compact` "
                f"to save an 8-section handoff), and advise the user to run `/compact` or chain into a fresh conversation."
            )
            user_banner = (
                f"**Context Firm Threshold:** `{cur // 1000}k / {window // 1000}k` tokens "
                f"(firm `{firm // 1000}k`). Good time to run `/compact` or ask for a `handoff`."
            )

        elif eligible and cur >= soft and not state.get("softNotified"):
            state["softNotified"] = True
            room = max(0, firm - cur)
            pace_str = f" (~{max(1, room // pace)} steps at {pace:,} tok/step)" if pace > 0 else ""
            core.log_telemetry(
                {
                    "event": "soft_notice",
                    "conversationId": conv_id,
                    "model": model,
                    "tokens": cur,
                    "softThreshold": soft,
                    "firmThreshold": firm,
                    "pacePerStep": pace,
                }
            )
            injected_msg = (
                f"[CONTEXT NOTICE — SOFT THRESHOLD]\n"
                f"Live context: {_fmt_k(cur)} of {window // 1000}k window "
                f"(cached: {metrics['latestCached']:,}, new: {metrics['latestInput']:,}). "
                f"Room before firm threshold ({firm // 1000}k): ~{room:,} tokens{pace_str}.\n"
                f"Not urgent — keep working on anything that uses what you already have loaded "
                f"(the rest of the current edit, its build/tests, write-up of results). "
                f"Hand off before work that needs fresh reading anyway (next task or next part of a multi-part job). "
                f"The moment right after reading, tracing, or designing is NOT a stopping point (act on what you learned first); "
                f"pausing to ask the user about in-progress work or waiting for a test run is NOT a stopping point either. "
                f"At the next real stopping point, flush durable §21 STATE (or run the `handoff` skill with `--for-compact`) "
                f"and offer `/compact` or a chained handoff."
            )
            user_banner = (
                f"**Context Soft Threshold:** `{cur // 1000}k / {window // 1000}k` tokens "
                f"(~`{room // 1000}k` room before firm `{firm // 1000}k`)."
            )

    if cur > 0:
        state["lastTokens"] = cur
    state["lastStepIndex"] = latest_step
    core.save_state_atomic(conv_id, state)

    if injected_msg:
        sm: dict = {"systemMessage": injected_msg}
        if user_banner:
            sm["metadata"] = {"user_markdown": user_banner}
        injected_steps.append({"systemMessage": sm})

    if injected_steps:
        return {"injectSteps": injected_steps}
    return {}


def main() -> None:
    try:
        if hasattr(sys.stdin, "reconfigure"):
            sys.stdin.reconfigure(encoding="utf-8", errors="replace")
        if hasattr(sys.stdout, "reconfigure"):
            sys.stdout.reconfigure(encoding="utf-8")
        raw = sys.stdin.read()
        payload = json.loads(raw) if raw.strip() else {}
        out = run_hook(payload)
        sys.stdout.write(json.dumps(out, ensure_ascii=True))
    except Exception:
        sys.stdout.write("{}")


if __name__ == "__main__":
    main()
