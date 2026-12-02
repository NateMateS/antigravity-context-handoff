"""Antigravity PostInvocation hook — zero-stall auto-continue & visible banner after compaction.

Fast-path (<0.1 ms): scans the last 64 KB of transcript.jsonl for raw CHECKPOINT bytes;
exits `{}` immediately on normal invocations with zero JSON parsing overhead.

When a fresh unhandled CHECKPOINT step lands on a top-level session with
`autoContinueAfterCompaction` enabled, injects the deterministic verbatim record +
pre-compaction handoff + inline `user_markdown` banner and returns
`terminationBehavior: "force_continue"` so `/compact` never leaves a blank dead turn.
"""
from __future__ import annotations

import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

import handoff_core as core  # noqa: E402


def run_post_invocation(payload: dict) -> dict:
    transcript_path = payload.get("transcriptPath") or ""
    if not transcript_path:
        return {}

    last_user = str(payload.get("lastUserInput") or "").strip()
    is_compact_cmd = last_user.lower().startswith("/compact")

    # Fast path: skip all JSON/state work on 99.9% of invocations
    if not core.has_tail_checkpoint_bytes(transcript_path):
        if is_compact_cmd:
            core.log_telemetry(
                {
                    "event": "post_invocation_after_compact_noop",
                    "conversationId": payload.get("conversationId") or "",
                    "reason": "no_tail_checkpoint",
                }
            )
        return {}

    cfg = core.load_config()
    if not bool(cfg.get("autoContinueAfterCompaction", True)):
        return {}

    conv_id = payload.get("conversationId") or ""
    artifact_dir = payload.get("artifactDirectoryPath") or ""
    workspace_paths = payload.get("workspacePaths") or []
    cwd = payload.get("cwd") or (workspace_paths[0] if workspace_paths else "")
    model_name = payload.get("modelName") or ""

    state = core.load_state(conv_id)
    if state.get("isSubagent") is None:
        sub = core.is_subagent_conversation(conv_id, transcript_path)
        if sub is not None:
            state["isSubagent"] = sub
    if state.get("isSubagent") is True:
        return {}

    metrics = core.read_live_metrics(transcript_path, need_baseline=False)
    ckpt_step = int(metrics.get("latestCheckpointStep", -1))
    latest_step = int(metrics.get("latestStepIndex", -1))
    prev_ckpt = int(state.get("lastCheckpointStep", -1))

    # Only auto-continue when a brand-new CHECKPOINT is the latest event (no post-compact reply yet)
    if ckpt_step < 0 or ckpt_step <= prev_ckpt or latest_step > ckpt_step:
        if is_compact_cmd:
            core.log_telemetry(
                {
                    "event": "post_invocation_after_compact_noop",
                    "conversationId": conv_id,
                    "ckptStep": ckpt_step,
                    "prevCkpt": prev_ckpt,
                    "latestStep": latest_step,
                }
            )
        return {}

    model = metrics["model"] or model_name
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
        via="PostInvocation",
        checkpoint_triggered=True,
        auto_continue=True,
    )
    if metrics["latestTokens"] > 0:
        state["lastTokens"] = int(metrics["latestTokens"])
    state["lastStepIndex"] = latest_step
    core.save_state_atomic(conv_id, state)

    if not injected_msg:
        return {}

    sm: dict = {"systemMessage": injected_msg}
    if user_banner:
        sm["metadata"] = {"user_markdown": user_banner}
    return {
        "injectSteps": [{"systemMessage": sm}],
        "terminationBehavior": "force_continue",
    }


def main() -> None:
    try:
        if hasattr(sys.stdin, "reconfigure"):
            sys.stdin.reconfigure(encoding="utf-8", errors="replace")
        if hasattr(sys.stdout, "reconfigure"):
            sys.stdout.reconfigure(encoding="utf-8")
        raw = sys.stdin.read()
        payload = json.loads(raw) if raw.strip() else {}
        out = run_post_invocation(payload)
        sys.stdout.write(json.dumps(out, ensure_ascii=True))
    except Exception:
        sys.stdout.write("{}")


if __name__ == "__main__":
    main()
