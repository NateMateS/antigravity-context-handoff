"""Dual-mode Antigravity context handoff builder:
1. --for-compact : Validates 8-section handoff, writes deterministic archive + lineage.json +
   handoff-latest.md so same-tab `/compact` restores BOTH verbatim record AND 8-section handoff.
2. Default (chain): Does all of the above, then calls ConversationService/CreateConversation
   to launch a fresh chained conversation carrying lossless multi-hop lineage (#1 -> #2 -> #3).
   Handles terminal HTTP_PROXY 403 gracefully without losing the archive.
"""
from __future__ import annotations

import argparse
import datetime as dt
import json
import os
import sys
import urllib.error
import urllib.request
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

import handoff_core as core  # noqa: E402


def _find_transcript(conv_id: str) -> tuple[Path, Path]:
    brain = core.get_app_data_dir() / "brain" / conv_id
    transcript = brain / ".system_generated" / "logs" / "transcript.jsonl"
    return transcript, brain


def _next_archive_path(artifact_dir: Path, start_num: int) -> tuple[int, Path]:
    artifact_dir.mkdir(parents=True, exist_ok=True)
    n = max(1, start_num)
    while (artifact_dir / f"handoff-{n}.md").exists():
        n += 1
    return n, artifact_dir / f"handoff-{n}.md"


def _create_conversation(
    title: str,
    model: str,
    project_id: str,
    prompt_text: str,
    tags: list[str],
) -> dict:
    addr = os.environ.get("ANTIGRAVITY_LS_ADDRESS")
    csrf = os.environ.get("ANTIGRAVITY_CSRF_TOKEN")
    if not addr or not csrf:
        raise RuntimeError(
            "ANTIGRAVITY_LS_ADDRESS / ANTIGRAVITY_CSRF_TOKEN not set in environment. "
            "Run this script via Antigravity run_command."
        )
    payload: dict = {
        "title": title,
        "tags": tags,
        "prompt": [{"text": prompt_text}],
    }
    if project_id:
        payload["projectId"] = project_id
    if model:
        payload["model"] = model

    url = f"http://{addr}/product.v1.ConversationService/CreateConversation"
    req = urllib.request.Request(
        url,
        data=json.dumps(payload, ensure_ascii=False).encode("utf-8"),
        headers={
            "Content-Type": "application/json",
            "Connect-Protocol-Version": "1",
            "x-antigravity-csrf-token": csrf,
        },
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=15) as resp:
            return json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as e:
        body = e.read().decode("utf-8", errors="replace")
        raise RuntimeError(f"CreateConversation HTTP {e.code}: {body}") from e


def main() -> int:
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    if hasattr(sys.stderr, "reconfigure"):
        sys.stderr.reconfigure(encoding="utf-8", errors="replace")
    ap = argparse.ArgumentParser(description="Build an Antigravity context handoff (same-tab or chained).")
    ap.add_argument("--handoff", required=True, help="Path to the model-written 8-section handoff markdown file.")
    ap.add_argument("--title", default="", help="Title for a new chained conversation.")
    ap.add_argument("--model", default="", help="Override model ID (defaults to current conversation's model).")
    ap.add_argument("--cwd", default=os.getcwd(), help="Workspace directory for git status/log.")
    ap.add_argument("--conversation-id", default=os.environ.get("ANTIGRAVITY_CONVERSATION_ID", ""), help="Source conversation ID.")
    ap.add_argument("--for-compact", action="store_true", help="Save handoff-latest.md + archive for same-tab /compact (do not call CreateConversation).")
    ap.add_argument("--dry-run", action="store_true", help="Assemble and archive without calling CreateConversation.")
    args = ap.parse_args()

    handoff_path = Path(args.handoff)
    if not handoff_path.exists():
        print(f"ERROR: Handoff draft not found: {handoff_path}", file=sys.stderr)
        return 2

    model_handoff = handoff_path.read_text(encoding="utf-8").strip()
    if len(model_handoff) < 200:
        print(f"ERROR: Handoff draft too short ({len(model_handoff)} chars; minimum 200).", file=sys.stderr)
        return 2

    missing_sections = core.validate_handoff_sections(model_handoff)
    if missing_sections:
        print(
            "ERROR: Handoff draft is missing required section heading(s): "
            + ", ".join(missing_sections)
            + ". Include all 8 headings: Goal, Status, Decisions, Outputs, Verification, Open questions, Gotchas, Next step.",
            file=sys.stderr,
        )
        return 2

    conv_id = args.conversation_id
    if not conv_id:
        print("ERROR: ANTIGRAVITY_CONVERSATION_ID is not set (or pass --conversation-id).", file=sys.stderr)
        return 2

    transcript_path, artifact_dir = _find_transcript(conv_id)

    # Hard subagent guard (ANTIGRAVITY_SOURCE_METADATA -> LS -> transcript head)
    if not args.for_compact:
        sub = core.is_subagent_conversation(conv_id, transcript_path)
        if sub is True:
            print("ERROR: Refusing to chain handoff from inside a subagent conversation.", file=sys.stderr)
            return 3

    cfg = core.load_config()
    parsed = core.parse_transcript_full(transcript_path, max_commands=int(cfg.get("maxCommands", 12)))
    git_state = core.collect_git_state(args.cwd)
    # Include full skill bodies (up to 40k chars) for chained seeds so the new conversation inherits loaded skills
    recorded = core.format_recorded_block(
        parsed,
        git_state,
        str(artifact_dir),
        cfg,
        save_archive=True,
        include_skill_bodies=not args.for_compact,
    )

    prior_num = int(parsed.get("handoffNum") or 0)
    handoff_num, archive_path = _next_archive_path(artifact_dir, prior_num + 1)
    root_conv = parsed.get("rootConversationId") or conv_id

    earlier_handoffs = core._find_earlier_handoffs(str(artifact_dir), parsed.get("earlierHandoffs"))
    if str(archive_path) not in earlier_handoffs:
        earlier_handoffs.append(str(archive_path))

    # Persist lossless multi-hop lineage file (prevents seed truncation on Hop #2 -> #3)
    lineage_path = artifact_dir / "handoff-lineage.json"
    lineage_data = {
        "handoffNum": handoff_num,
        "rootConversationId": root_conv,
        "sourceConversationId": conv_id,
        "transcriptChain": parsed.get("transcriptChain") or [parsed.get("fullTranscriptPath", "")],
        "userMessages": parsed.get("userMessages") or [],
        "skillsLoaded": [[n, p] for n, p in (parsed.get("skillsLoaded") or [])],
        "approvedPlan": parsed.get("approvedPlan") or "",
        "approvedPlanPath": parsed.get("approvedPlanPath") or "",
        "taskList": parsed.get("taskList") or [],
        "earlierHandoffs": earlier_handoffs[-6:],
        "createdAtUtc": dt.datetime.now(dt.timezone.utc).isoformat(),
    }
    lineage_path.write_text(json.dumps(lineage_data, indent=2, ensure_ascii=False), encoding="utf-8")

    # Save handoff-latest.md so same-tab /compact post-compaction recovery injects it automatically
    latest_path = artifact_dir / "handoff-latest.md"
    latest_path.write_text(model_handoff + "\n", encoding="utf-8")

    now_utc = dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%d %H:%M UTC")
    cur_tokens = int(parsed.get("latestTokens") or 0)
    target_model = args.model or parsed.get("model") or "pro"
    project_id = os.environ.get("ANTIGRAVITY_PROJECT_ID", "")
    title = args.title.strip() or f"Handoff #{handoff_num} (from {root_conv[:8]})"

    # Reading order: lineage marker -> recorded verbatim facts first -> model's 8-section handoff last
    seed = (
        f"<!-- handoff-lineage: {lineage_path} -->\n"
        f"This session continues earlier work from a context handoff.\n"
        f"- Root conversation: `{root_conv}` | Source: `{conv_id}`\n"
        f"- Handoff #{handoff_num}, written {now_utc} at ~{cur_tokens:,} tokens ({cur_tokens // 1000}k)\n"
        f"- Archived at: `{archive_path}`\n\n"
        f"You are the same assistant continuing the same work for the same user. "
        f"Do not summarize or announce this handoff back to the user — pick up cleanly from **Next step** below "
        f"(if Next step says to wait for the user, state briefly where things stand and wait).\n\n"
        f"{recorded}\n\n"
        f"---\n\n"
        f"## The Handoff (written by the previous context)\n\n"
        f"{model_handoff}\n"
    )
    archive_path.write_text(seed, encoding="utf-8")
    # Also stage a ready-to-launch chain seed for the MCP App's 1-click "Chain to New Conversation" button
    chain_seed_path = artifact_dir / "handoff-chain-seed.md"
    if args.for_compact:
        recorded_with_skills = core.format_recorded_block(
            parsed, git_state, str(artifact_dir), cfg, save_archive=False, include_skill_bodies=True
        )
        chain_seed = seed.replace(recorded, recorded_with_skills, 1)
        chain_seed_path.write_text(chain_seed, encoding="utf-8")
    else:
        chain_seed_path.write_text(seed, encoding="utf-8")

    if args.for_compact or args.dry_run:
        mode = "FOR_COMPACT" if args.for_compact else "DRY_RUN"
        core.log_telemetry(
            {
                "event": "handoff_prepared_for_compact" if args.for_compact else "handoff_dry_run",
                "sourceConversationId": conv_id,
                "handoffNum": handoff_num,
                "model": target_model,
                "tokensAtHandoff": cur_tokens,
                "seedChars": len(seed),
            }
        )
        print(f"{mode} OK")
        print(f"HANDOFF_NUM={handoff_num}")
        print(f"LATEST={latest_path}")
        print(f"ARCHIVE={archive_path} ({len(seed):,} chars)")
        print(f"LINEAGE={lineage_path}")
        return 0

    try:
        resp = _create_conversation(
            title=title,
            model=target_model,
            project_id=project_id,
            prompt_text=seed,
            tags=["handoff", f"handoff-{handoff_num}", f"root-{root_conv[:8]}"],
        )
    except RuntimeError as e:
        print(f"HANDOFF_NUM={handoff_num}")
        print(f"LATEST={latest_path}")
        print(f"ARCHIVE={archive_path}")
        print(f"LINEAGE={lineage_path}")
        print(f"ERROR: {e}", file=sys.stderr)
        if "not allowed for HTTP" in str(e) or "HTTP 403" in str(e):
            print(
                "FALLBACK: Antigravity's terminal HTTP proxy blocked localhost ConversationService. "
                "Everything is already saved to LATEST and ARCHIVE — either ask the user to run `/compact` "
                "(which automatically restores the verbatim record + LATEST) or reference ARCHIVE in a new conversation.",
                file=sys.stderr,
            )
        return 4

    new_conv = (resp.get("conversation") or {}).get("id") or ""
    core.log_telemetry(
        {
            "event": "chained_handoff_created",
            "sourceConversationId": conv_id,
            "rootConversationId": root_conv,
            "newConversationId": new_conv,
            "handoffNum": handoff_num,
            "model": target_model,
            "tokensAtHandoff": cur_tokens,
            "seedChars": len(seed),
            "archivePath": str(archive_path),
        }
    )
    print(f"CREATED_CONVERSATION_ID={new_conv}")
    print(f"HANDOFF_NUM={handoff_num}")
    print(f"LINK=[{title}](conversation://{new_conv})")
    print(f"ARCHIVE={archive_path}")
    print(f"LINEAGE={lineage_path}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
