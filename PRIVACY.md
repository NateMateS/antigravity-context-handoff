# Privacy Policy

`antigravity-context-handoff` runs **100% locally** on your machine.

## What it does NOT do

- It makes **no external network requests** and sends no telemetry, analytics, or conversation content to any third-party server.
- Its MCP App UI runs inside Antigravity's default strict CSP (`default-src 'none'`) with zero external scripts, styles, or network connections.
- Its `chain_handoff.py` CLI optionally talks only to Antigravity's own local `ANTIGRAVITY_LS_ADDRESS` when explicitly invoked in chained mode (and gracefully stays offline with `--for-compact`).

## Files it reads

- Antigravity's local session transcripts under `~/.gemini/antigravity/brain/<conversation-id>/.system_generated/logs/` (or `$ANTIGRAVITY_APP_DATA_DIR`).
- Local files inside each session's brain/artifact folder (`handoff-*.md`, `handoff-lineage.json`, `.user_uploaded/`).
- Loaded `SKILL.md` files (when building chained new-conversation handoff seeds).
- Its own configuration (`config.json`) and persistent state (`$PLUGIN_DATA/state-*.json`, `$PLUGIN_DATA/context-stats.jsonl`).

## Files it writes

- Per-session state (`state-<conversation-id>.json`, automatically pruned after 30 days) and local lifecycle telemetry (`context-stats.jsonl`, rotated at 2 MB) in Antigravity's `$PLUGIN_DATA` directory.
- Session handoff archives (`handoff-messages.md`, `handoff-latest.md`, `handoff-chain-seed.md`, `handoff-<N>.md`, `handoff-lineage.json`) inside Antigravity's per-conversation artifact directory (`brain/<conversation-id>/`), never inside your git working tree.

## Subprocesses it runs

- `git status --short --branch` and `git log --oneline -5` (read-only) in the active workspace when assembling a compaction recovery record or handoff archive.
