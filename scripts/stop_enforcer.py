"""Antigravity Stop hook:
1. Auto-continues immediately after compaction (CHECKPOINT fallback if PostInvocation did not fire),
   so `/compact` never stalls into a blank response waiting for manual revival.
2. Mechanism-level firm-threshold enforcement with zero PreToolUse lag: when a top-level session
   finishes normally (NO_TOOL_CALL) at or past the firm threshold without durable §21 STATE or
   a recent pre-compaction handoff, asks the model ONCE to flush durable state before stopping.
"""
from __future__ import annotations

import json
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

import handoff_core as core  # noqa: E402

ABORT_REASONS = {
    "USER_CANCELED",
    "ERROR",
    "MAX_INVOCATIONS",
    "MAX_FORCED_INVOCATIONS",
    "MAX_TOKEN_BUDGET_EXCEEDED",
}


def _has_recent_handoff_file(artifact_dir: str, max_age_sec: int = 900) -> bool:
    if not artifact_dir:
        return False
    p = Path(artifact_dir) / "handoff-latest.md"
    try:
        return p.exists() and (time.time() - p.stat().st_mtime) <= max_age_sec
    except Exception:
        return False


def run_stop(payload: dict) -> dict:
    # Never loop when already continuing from a Stop hook, or on user cancel / error / budget limits
    if payload.get("continuationActive"):
        return {}

    term_reason = str(payload.get("terminationReason") or "")
    if term_reason in ABORT_REASONS:
        return {}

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

    cfg = core.load_config()
    state = core.load_state(conv_id)
    if state.get("isSubagent") is True:
        return {}
    if state.get("isSubagent") is None:
        sub = core.is_subagent_conversation(conv_id, transcript_path)
        if sub is True:
            state["isSubagent"] = True
            core.save_state_atomic(conv_id, state)
            return {}

    metrics = core.read_live_metrics(transcript_path, need_baseline=int(state.get("startTokens") or 0) == 0)
    cur = int(metrics["latestTokens"])
    latest_step = int(metrics.get("latestStepIndex", -1))
    ckpt_step = int(metrics.get("latestCheckpointStep", -1))
    prev_ckpt = int(state.get("lastCheckpointStep", -1))
    model = metrics["model"] or model_name

    # 1. Auto-continue right after compaction (if PostInvocation didn't already claim this CHECKPOINT)
    if bool(cfg.get("autoContinueAfterCompaction", True)) and ckpt_step >= 0 and ckpt_step > prev_ckpt and latest_step <= ckpt_step:
        injected_msg, user_banner = core.build_compaction_recovery(
            conv_id=conv_id,
            transcript_path=transcript_path,
            artifact_dir=artifact_dir,
            cwd=cwd,
            model=model,
            is_sub=False,
            state=state,
            metrics=metrics,
            cfg=cfg,
            via="Stop",
            checkpoint_triggered=True,
            auto_continue=True,
            extra_telemetry={"terminationReason": term_reason},
        )
        # Queue inline user_markdown banner for PreInvocation on the auto-continued invocation
        if user_banner:
            state["pendingUserBanner"] = user_banner
        if cur > 0:
            state["lastTokens"] = cur
        state["lastStepIndex"] = latest_step
        core.save_state_atomic(conv_id, state)
        if injected_msg:
            return {"decision": "continue", "reason": injected_msg}
        return {}

    if is_compact_cmd:
        core.log_telemetry(
            {
                "event": "stop_after_compact_noop",
                "conversationId": conv_id,
                "terminationReason": term_reason,
                "ckptStep": ckpt_step,
                "prevCkpt": prev_ckpt,
                "latestStep": latest_step,
            }
        )
        return {}

    # 2. Firm-threshold enforcement on normal turn completion (NO_TOOL_CALL)
    if not bool(cfg.get("enforceFirmOnStop", True)):
        return {}
    if term_reason != "NO_TOOL_CALL":
        return {}
    if state.get("stopEnforced") or state.get("awaitingPostCompactTokens"):
        return {}
    if cur <= 0:
        return {}

    soft, firm, _window = core.resolve_thresholds(model, cfg)
    baseline = int(state.get("startTokens") or 0) or int(metrics.get("baselineTokens") or 0) or cur
    min_growth = max(int(cfg.get("minGrowthAfterReset", 50000)), int(soft * 0.25))

    if cur < firm or (cur - baseline) < min_growth:
        return {}

    # Already satisfied if model wrote a STATE block in its last reply or saved handoff-latest.md recently
    if metrics.get("lastReplyHasState") or _has_recent_handoff_file(artifact_dir):
        state["stopEnforced"] = True
        core.save_state_atomic(conv_id, state)
        return {}

    state["stopEnforced"] = True
    state["firmNotified"] = True
    state["softNotified"] = True
    core.save_state_atomic(conv_id, state)
    core.log_telemetry(
        {
            "event": "stop_firm_enforced",
            "conversationId": conv_id,
            "model": model,
            "tokens": cur,
            "firmThreshold": firm,
        }
    )

    return {
        "decision": "continue",
        "reason": (
            f"[CONTEXT HANDOFF ENFORCEMENT] Live context is {cur:,} tokens (past firm threshold {firm:,}) "
            f"and no durable §21 STATE block or pre-compaction handoff was saved yet. Before stopping, "
            f"either append a compact §21 STATE block (Goal & Walls, Settled & Why, Verified vs. Open, Next) "
            f"or save an 8-section handoff via the `handoff` skill (`--for-compact`) and advise the user to run `/compact`."
        ),
    }


def main() -> None:
    try:
        if hasattr(sys.stdin, "reconfigure"):
            sys.stdin.reconfigure(encoding="utf-8", errors="replace")
        if hasattr(sys.stdout, "reconfigure"):
            sys.stdout.reconfigure(encoding="utf-8")
        raw = sys.stdin.read()
        payload = json.loads(raw) if raw.strip() else {}
        out = run_stop(payload)
        sys.stdout.write(json.dumps(out, ensure_ascii=True))
    except Exception:
        sys.stdout.write("{}")


if __name__ == "__main__":
    main()
