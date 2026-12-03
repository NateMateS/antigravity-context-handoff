# Privacy Policy

`antigravity-context-handoff` runs **100% locally** on your machine.

## What it does NOT do

- It makes **no external network requests** and sends no telemetry, analytics, or conversation content to any third-party server.
- Its Sidecar UI serves only static HTML/CSS/JS on `127.0.0.1` authenticated with Antigravity's per-session `x-sidecar-token`, loading zero external fonts, scripts, or CDNs.
- Its `chain_handoff.mjs` CLI optionally talks only to Antigravity's own local `ANTIGRAVITY_LS_ADDRESS` when explicitly invoked in chained mode (and stays completely offline with `--for-compact`).

## Files it reads

- Antigravity's local session transcripts under `<appData>/brain/<conversation-id>/.system_generated/logs/` (auto-detected across Antigravity 2.0, IDE, and CLI via `ANTIGRAVITY_APP_DATA_DIR`, `PLUGIN_DATA`, or `ANTIGRAVITY_EXECUTABLE_DATA_DIR`).
- Local files inside each session's brain/artifact folder (`handoff-*.md`, `handoff-lineage.json`, `.user_uploaded/`).
- Loaded `SKILL.md` files (when building chained new-conversation handoff seeds).
- Default configuration (`PLUGIN_ROOT/config.json`), user config overrides (`PLUGIN_DATA/config.json`), and persistent hook state (`PLUGIN_DATA/state-*.json`, `PLUGIN_DATA/context-stats.jsonl`).

## Files it writes

- User threshold/toggle overrides (`PLUGIN_DATA/config.json`, survives plugin updates), per-session state (`PLUGIN_DATA/state-<conversation-id>.json`, automatically pruned after 30 days), and local lifecycle telemetry (`PLUGIN_DATA/context-stats.jsonl`, rotated at 2 MB).
- Session handoff archives (`handoff-messages.md`, `handoff-latest.md`, `handoff-chain-seed.md`, `handoff-<N>.md`, `handoff-lineage.json`) inside Antigravity's per-conversation artifact directory (`brain/<conversation-id>/`), never inside your git working tree.

## Subprocesses it runs

- `git status --short --branch` and `git log --oneline -5` (read-only) in the active workspace when assembling a compaction recovery record or handoff archive.
- Antigravity's own local `agentapi` binary (via `sidecar_sdk`) only when you explicitly click **Hand off to new chat**, **Prepare for `/compact`**, or **Quick transfer** in the Sidecar UI.
