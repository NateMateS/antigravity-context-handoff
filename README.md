# antigravity-context-handoff

**Antigravity sessions with a live native Sidecar context monitor, zero-lag compaction recovery, auto-continue, and lossless multi-hop handoffs.**

An Antigravity-native plugin inspired by [NateMateS/context-handoff](https://github.com/NateMateS/context-handoff) (the Claude Code edition). **Pure Node.js ESM running on Antigravity's bundled `agy-node`** — zero Python dependency, zero `npm install`, zero build step, identical across **Windows, macOS, and Linux**.

---

## What it adds to Antigravity

1. **Native Sidecar Monitor UI (`sidecars/monitor/` — zero MCP prompt-token overhead)**
   - **Exact active-tab binding:** Antigravity injects the current tab's `conversationId` directly into the panel (never guessing by file timestamps).
   - **1-click open anywhere:** open from the side pane **`+` menu → Context Handoff**, or click the `[Context Handoff](sidecar://context-handoff/monitor/)` pill directly in chat or threshold banners.
   - **Live telemetry (ETag + mtime-cached 2.5s polling, zero model tokens):** exact tokens (`101k / 1,000k`), % of window, visual **Soft (`300k`)** and **Firm (`450k`)** threshold pins, **Cached vs. New** token split (cache hit %), 20-step median `tok/step` pace (once ≥10 steps exist), estimated steps remaining, peak tokens, compaction count, and saved archives (with in-panel Preview and 1-click Open in side pane).
   - **One-Click Actions (explicitly bound to target session):**
     - **Hand off to new chat** — writes a validated 8-section summary + full record, starts a fresh chained conversation on the **same model & project**, and switches straight into it (`toggleConversation`; auto-completes via the unsandboxed sidecar API if terminal HTTP is blocked)
     - **Prepare for `/compact`** — stages (or refreshes) a validated 8-section `--for-compact` draft so `/compact` restores full context in the same tab
     - **Copy context (portable markdown)** — read-only clipboard export with customizable `Messages`, `Files`, `Git`, `Skills`, `Commands`, and (when fresh, default-off) `8-section draft` pills for second-opinion prompts, manual branching, PRs, or external tools
   - **Chain Navigation, Subagents, Search & Archives:** branch-aware Chain timeline with collapsible subagent pills, VSCode-style `Ctrl+F` cross-chain + subagent search, and chain-wide Archives preview.
   - **Live Settings Panel:** edit thresholds & toggles live without polling ever clobbering unsaved inputs. Overrides persist in `PLUGIN_DATA/config.json` and survive plugin updates.

2. **Threshold Awareness (`PreInvocation` + `Stop`)**
   - **Soft notice (`300k` default, capped at `60%` of window):** shows room remaining (tokens + steps once ≥10 steps measured) with disciplined stopping-point rules — finish what builds on loaded context, hand off before fresh reading, never stop right after reading/tracing or asking a question.
   - **Firm notice (`450k` default, capped at `80%` of window):** stops new large tasks and triggers a validated 8-section handoff (Mode A direct transfer or `--for-compact`).
   - **Mechanism-level `Stop` enforcement:** if a top-level turn finishes normally (`NO_TOOL_CALL`) past the firm threshold without a recent validated `handoff-latest.md`, `Stop` asks **once** before stopping — zero `PreToolUse` per-tool latency.
   - **Inline UI banners (`metadata.user_markdown`):** surfaces Soft, Firm, and Compaction status banners cleanly in the chat timeline alongside a 1-click `[Context Handoff](sidecar://context-handoff/monitor/)` pill.
   - **Subagent-safe:** subagents are automatically detected (`ANTIGRAVITY_SOURCE_METADATA` matched strictly to `conversationId`, plus step-0 transcript check) and never spammed with soft/firm notices or chained-session prompts.

3. **Zero-Lag Compaction Recovery & Auto-Continue (`PostInvocation` + `Stop` + `PreInvocation`)**
   - Detects Antigravity's `type: "CHECKPOINT"` step immediately when `/compact` or auto-compaction finishes (zero 1-turn lag).
   - Automatically restores **both** the deterministic verbatim record **and** any pre-compaction 8-section handoff (`handoff-latest.md`).
   - Coordinates `PostInvocation` (`terminationBehavior: "force_continue"`) and `Stop` (`decision: "continue"`) with a single-fire `lastCheckpointStep` lock so compaction visibly confirms completion and continues active work instead of leaving a dead blank response.

4. **Lossless Multi-Hop Handoff Skill (`skills/handoff/SKILL.md`)**
   - Validates all 8 required handoff sections (*Goal, Status, Decisions, Outputs, Verification, Open questions, Gotchas, Next step*).
   - Persists lossless lineage in `handoff-lineage.json` across Hop #1 → #2 → #3 so earlier verbatim user messages, approved plans, active tasks, loaded skills, earlier handoffs, and full transcript chains never wear away.

---

## What code records deterministically

| Section | What it captures |
|---|---|
| **Reading rules & provenance** | User's words always win (later beats earlier); recorded sections are exact as of capture; model handoff/summary is best understanding — verify anything marked unverified. |
| **Skills loaded** | Smart hybrid carrying (excluding `handoff` itself): skills loaded in the **current hop** are carried inline newest-first up to `16,000` chars (with a non-triggering guard); earlier-hop skills are carried as compact `SKILL.md` paths to re-read on demand. |
| **Verbatim user messages** | Every `USER_EXPLICIT` message + structured `ask_question` answers across the full multi-hop chain, oldest first, multiline-indented so pasted `###` lines can never forge headings. First message always stays; newest fit up to `12,000` chars inline with full text archived in `handoff-messages.md`. |
| **Latest approved plan** | Latest artifact written with `RequestFeedback: true` or `implementation_plan.md`, verbatim up to `8,000` chars, carried across hops. |
| **Active task checklist** | Latest `update_steps` list carried across hops (capped at 30 dropping oldest finished first; automatically cleared once all items are `done`/`skipped`). |
| **Git state** | `git status --short --branch` and `git log --oneline -5` (each line clipped to 200 chars). |
| **Files touched** | Paths edited/written (`edit_file`, `write_file`) and read (`read_file`); explicitly notes shell edits aren't tracked and to re-read before editing. |
| **Recent shell commands** | Last 12 `run_command` summaries, commands, and exit codes. |
| **Images attached by user** | Files in `<artifactDir>/.user_uploaded/` (latest 6) with paths & sizes so the fresh context can `read_file` them on demand at zero idle token cost. |
| **Background processes & wakeups** | Active `IsDaemon` shell tasks and `schedule` timers/crons (minus tasks killed via `manage_task`). |
| **Earlier subagents** | Subagent roles, types, and `conversationId`s so `send_message` can continue them. |
| **Earlier handoffs & artifacts** | Prior `handoff-1.md..handoff-N.md` archives and non-plumbing session artifacts on disk. |
| **Last assistant reply (tail)** | Tail of your last visible reply before reset so closing questions aren't lost. |
| **Full transcript chain** | Paths to every `transcript_full.jsonl` across the multi-hop chain for targeted search. |

---

## Install

Requires **Google Antigravity** (uses Antigravity's bundled `agy-node` runtime — no Python, no `npm install`, no build step).

### macOS / Linux

```bash
git clone https://github.com/NateMateS/antigravity-context-handoff.git
cd antigravity-context-handoff
bash ./install.sh
```

### Windows (PowerShell)

```powershell
git clone https://github.com/NateMateS/antigravity-context-handoff.git
cd antigravity-context-handoff
.\install.ps1
```

Antigravity discovers plugins in `~/.gemini/config/plugins/context-handoff/` automatically. Open the monitor from the side pane **`+` menu → Context Handoff**, or click `[Context Handoff](sidecar://context-handoff/monitor/)` in chat.

---

## Configuration

Edit settings live from the **Settings** panel inside the Context Handoff sidecar (saved to `PLUGIN_DATA/config.json`, layered over `PLUGIN_ROOT/config.json` defaults so updates never overwrite your settings):

| Key | Default | Meaning |
|---|---|---|
| `softTokens` | `300000` | Soft threshold for 1M-window models (capped at `softWindowRatio` of window). |
| `firmTokens` | `450000` | Firm threshold for 1M-window models (capped at `firmWindowRatio` of window). |
| `softWindowRatio` | `0.60` | Window cap for soft threshold (`120k` on 200k-window models). |
| `firmWindowRatio` | `0.80` | Window cap for firm threshold (`160k` on 200k-window models). |
| `minGrowthAfterReset` | `40000` | Minimum token growth after session start/compaction before another notice fires (honored directly down to a 10k floor). |
| `minPaceSteps` / `paceWindow` | `10` / `20` | Minimum deltas required before reporting step estimates, computed as median over the last 20 steps. |
| `autoContinueAfterCompaction` | `true` | Auto-continue & visibly confirm completion immediately after a `CHECKPOINT` step. |
| `enforceFirmOnStop` | `true` | Ask once on `NO_TOOL_CALL` turn end past firm threshold if no recent `handoff-latest.md` was saved. |
| `archiveSourceOnHandoff` | `true` | Automatically archive the superseded source chat after a chained handoff succeeds. |
| `skipSubagentsForNotices` | `true` | Keep subagents free of soft/firm notices and stop enforcement. |
| `recoverSubagentsAfterCompaction` | `true` | Restore verbatim recovery record if a long-lived subagent compacts. |

---

## Architecture & Design Trade-Offs

- **Zero-dependency bundled Node ESM:** Both the Sidecar UI (`sidecars/monitor/main.mjs`) and all 3 hooks (`scripts/*.mjs`) run on Antigravity's bundled `agy-node` (`v24+`) with zero external packages — eliminating Windows vs. macOS/Linux `python`/`python3` incompatibilities and Windows `cp1252` issues.
- **O(1) steady-state hooks & ETag-cached sidecar:** `PreInvocation` seeks only the last 128 KB of `transcript.jsonl`; `PostInvocation` checks raw tail bytes for `"type":"CHECKPOINT"` (<0.1 ms) and exits `{}` on normal steps; the Sidecar caches per-session summaries by `(mtimeMs, size, ino)` and returns `{ unchanged: true }` on matching ETag.
- **Why `Stop` enforcement instead of `PreToolUse "*"` tool gating:** Command hooks spawn per event; gating every tool call adds subprocess overhead to every single tool call all session long. `Stop` (`NO_TOOL_CALL`) gives mechanism-level enforcement at turn boundaries with zero per-tool lag.

---

## Testing

```bash
agy-node --test tests/test_context_handoff.mjs
# (or `node --test tests/test_context_handoff.mjs` on Node 20+)
```

See [PRIVACY.md](PRIVACY.md) and [SECURITY.md](SECURITY.md) for data-handling and vulnerability reporting details.

## License

MIT — see [LICENSE](LICENSE).
