# antigravity-context-handoff

**Antigravity sessions with live context visibility, zero-lag compaction recovery, auto-continue, and lossless multi-hop handoffs.**

An Antigravity-native plugin inspired by [NateMateS/context-handoff](https://github.com/NateMateS/context-handoff) (the Claude Code edition). Zero external runtime dependencies — only Python 3.10+ (stdlib only) and a prebuilt single-file MCP App UI.

---

## What it adds to Antigravity

1. **Live Context Window Monitor (MCP App UI — Side Pane & Left Sidebar)**
   - **Side pane (`+` menu → *Context Handoff*):** live token meter pinned beside your chat, auto-polling every 2.5 seconds at **zero model-token cost**.
   - **Left sidebar (*Context Handoff*):** full-page overview of all recent top-level conversations with mini gauges, stage pills, and lifecycle event feed.
   - Displays exact tokens (`101k / 1,000k`), % of window, visual **Soft (`300k`)** and **Firm (`450k`)** threshold markers, **Cached vs. New** token split (cache hit %), 20-step median `tok/step` pace, estimated steps remaining, peak tokens, compaction count, and saved handoff archives (with in-app Preview and 1-click Open in side pane).
   - **Live Settings Editor:** tune thresholds and toggles directly from the UI.
   - **One-Click Actions (in side pane):**
     - **Prepare 8-Section Handoff** (`--for-compact`)
     - **Chain to New Chat** — launches a fresh conversation in the same project directly via Antigravity's native MCP App `ui/message` (`target: "new"`) API with the full verbatim record + staged handoff
     - **Run `/compact`**

2. **Threshold Awareness (`PreInvocation` + `Stop`)**
   - **Soft notice (`300k` default, capped at `60%` of window):** informs the model how much room remains (in tokens and steps once ≥10 steps are measured) with disciplined stopping-point rules — finish what builds on loaded context, hand off before fresh reading, never stop right after reading/tracing or asking a question.
   - **Firm notice (`450k` default, capped at `80%` of window):** stops new large tasks and asks for durable `STATE` or a validated 8-section handoff + `/compact` or chained transfer.
   - **Mechanism-level `Stop` enforcement:** if a top-level turn finishes normally (`NO_TOOL_CALL`) past the firm threshold without a `STATE` block or recent `handoff-latest.md`, `Stop` asks the model **once** to flush durable state before stopping — zero `PreToolUse` per-tool latency.
   - **Inline UI banners (`metadata.user_markdown`):** surfaces Soft, Firm, and Compaction status banners cleanly in the chat timeline.
   - **Subagent-safe:** subagents are automatically identified (`ANTIGRAVITY_SOURCE_METADATA` + step-0 transcript check) and never spammed with soft/firm notices or chained-session prompts.

3. **Zero-Lag Compaction Recovery & Auto-Continue (`PostInvocation` + `Stop` + `PreInvocation`)**
   - Detects Antigravity's `type: "CHECKPOINT"` step immediately when `/compact` or auto-compaction finishes (zero 1-turn lag).
   - Automatically restores **both** the deterministic verbatim record **and** any pre-compaction 8-section handoff (`handoff-latest.md`).
   - Coordinates `PostInvocation` (`terminationBehavior: "force_continue"`) and `Stop` (`decision: "continue"`) with a single-fire `lastCheckpointStep` lock so compaction visibly announces itself and continues active work without leaving a dead blank response.

4. **Lossless Multi-Hop Handoff Skill (`skills/handoff/SKILL.md`)**
   - Validates all 8 required handoff sections (*Goal, Status, Decisions, Outputs, Verification, Open questions, Gotchas, Next step*).
   - Persists lossless lineage in `handoff-lineage.json` across Hop #1 → #2 → #3 so earlier verbatim user messages, approved plans, active tasks, loaded skills, and full transcript chains never wear away.

---

## What code records deterministically

Every compaction recovery and chained handoff includes these code-captured sections — none depend on what the model remembers:

| Section | What it captures |
|---|---|
| **Reading rules & provenance** | User's words always win (later beats earlier); recorded sections are exact as of capture; model handoff/summary is best understanding — check anything marked unverified. |
| **Skills loaded** | Loaded `SKILL.md` names & paths (excluding `handoff` itself); carries full skill text up to `40,000` chars on chained new-session transfers. |
| **Verbatim user messages** | Every `USER_EXPLICIT` message + structured `ask_question` answers across the full multi-hop chain, oldest first, multiline-indented so pasted `###` lines can never forge headings. First message always stays; newest fit up to `12,000` chars inline with full text archived in `handoff-messages.md`. |
| **Latest approved plan** | Latest artifact written with `RequestFeedback: true` or `implementation_plan.md`, verbatim up to `8,000` chars. |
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

Requires **Google Antigravity** and **Python 3.10+** on `PATH`. No `pip install` or `npm install` needed.

### Windows (PowerShell)

```powershell
git clone https://github.com/NateMateS/antigravity-context-handoff.git
cd antigravity-context-handoff
.\install.ps1
```

### macOS / Linux

```bash
git clone https://github.com/NateMateS/antigravity-context-handoff.git
cd antigravity-context-handoff
bash ./install.sh
```

Antigravity automatically discovers plugins in `~/.gemini/config/plugins/context-handoff/`. Open the **Context Handoff** monitor anytime from:
- A conversation's side pane **`+` menu → Context Handoff**,
- The **left sidebar → Context Handoff**, or
- Asking the agent to open the Context Handoff monitor (`open_context_monitor`).

---

## Configuration

Edit settings live from the **Settings** button inside the Context Handoff UI, or directly in `~/.gemini/config/plugins/context-handoff/config.json`:

| Key | Default | Meaning |
|---|---|---|
| `softTokens` | `300000` | Soft threshold for 1M-window models (capped at `softWindowRatio` of window). |
| `firmTokens` | `450000` | Firm threshold for 1M-window models (capped at `firmWindowRatio` of window). |
| `softWindowRatio` | `0.60` | Window cap for soft threshold (gives `120k` on 200k-window models). |
| `firmWindowRatio` | `0.80` | Window cap for firm threshold (gives `160k` on 200k-window models). |
| `minGrowthAfterReset` | `40000` | Minimum token growth after session start/compaction before another notice fires (also bounded by `25%` of `softTokens`). |
| `autoContinueAfterCompaction` | `true` | Auto-continue & visibly announce completion immediately after a `CHECKPOINT` step. |
| `enforceFirmOnStop` | `true` | Ask once on `NO_TOOL_CALL` turn end past firm threshold if no `STATE` or recent `handoff-latest.md` was saved. |
| `skipSubagentsForNotices` | `true` | Keep subagents free of soft/firm notices and stop enforcement. |
| `recoverSubagentsAfterCompaction` | `true` | Restore verbatim recovery record if a long-lived subagent compacts. |

---

## Architecture & Design Trade-Offs

- **O(1) steady-state hooks:** `PreInvocation` seeks only the last 128 KB of `transcript.jsonl` (~1 ms); `PostInvocation` checks raw tail bytes for `"CHECKPOINT"` (<0.1 ms) and exits `{}` on normal invocations. Full transcript parsing runs **only** on compaction recovery or explicit handoffs.
- **Why `Stop` enforcement instead of `PreToolUse "*"` tool gating:** Antigravity command hooks spawn a subprocess per invocation. Gating every tool call via `PreToolUse "*"` adds ~70–80 ms to every single tool call all session long. Using `Stop` (`NO_TOOL_CALL`) gives mechanism-level enforcement at turn boundaries with zero per-tool latency.
- **Windows encoding safety:** All hooks launch with `python -X utf8`, reconfigure `stdin`/`stdout` to UTF-8, and serialize JSON with `ensure_ascii=True` so Windows `cp1252` environments never drop Unicode banners or messages.

---

## Development & Testing

```bash
# Run the full hook, parity, cp1252, and MCP server test suite
python tests/test_context_handoff.py

# Rebuild the single-file MCP App UI bundle (ui/app.html) after editing ui-src/
cd ui-src
npm install
npm run build
```

See [PRIVACY.md](PRIVACY.md) and [SECURITY.md](SECURITY.md) for data-handling and vulnerability reporting details.

## License

MIT — see [LICENSE](LICENSE).
