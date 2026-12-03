---
name: handoff
description: >-
  Cleanly hand off a large Antigravity conversation — either preparing a same-tab
  pre-compaction flush (`--for-compact`, automatically restored after `/compact`) or
  chaining to a fresh conversation carrying lossless multi-hop lineage (verbatim user
  messages, approved plan, active skills, task list, git state, files touched, recent
  commands, uploaded images, background tasks, scheduled wakeups, subagent IDs, earlier
  handoffs, and full transcript chain) plus a validated 8-section handoff. Use when the
  user asks to "hand off", "/handoff", or prepare for `/compact`, or when the
  PreInvocation/Stop context watcher hits the soft/firm threshold. NEVER invoke chained
  mode from inside a subagent.
---

# Context Handoff — Same-Tab Pre-Compaction & Chained Fresh Session

Use this skill to preserve 100% of your verbatim user instructions, decisions, verification evidence, and workspace state across either **same-tab `/compact`** or a **chained fresh conversation**.

You can also offer the user a 1-click pill to open the live context monitor panel anytime:
`[Context Handoff](sidecar://context-handoff/monitor/)`

**Hard guard:** Never invoke chained mode from inside a subagent (subagents report back via `send_message` and must not spawn orphan top-level conversations).

---

## When to Hand Off (Stopping-Point Rules)

* **At the soft threshold (`300k` by default, capped at `60%` of window):** Not urgent. Keep working on anything that uses what you already have loaded (the rest of a change you started, its build/tests, write-up of results). Hand off before work that needs fresh reading anyway (the next task or next part of a multi-part job).
  * **NOT a stopping point:** right after reading, tracing, or designing something (act on what you learned first, otherwise the next context must re-read everything just to apply it).
  * **NOT a stopping point:** pausing to ask the user a question about in-progress work, or waiting for a test/build run you started (the answer/result needs what you have loaded).
* **At the firm threshold (`450k` by default, capped at `80%` of window):** Start nothing new, bring the current atomic step to a clean resumable state, and prepare the handoff now.

---

## Procedure

### 1. Write the validated 8-section handoff draft
Write `<Artifact Directory Path>/handoff-draft.md` containing **all 8 required markdown headings** (`chain_handoff.mjs` rejects drafts missing any heading). Name things fully and define any shorthand (the next context has not seen prior prose). Focus only on what requires understanding — do *not* duplicate verbatim user messages, approved plans, task lists, git state, file paths, commands, images, or wakeups, which the script records deterministically:

```markdown
## 1. Goal
What counts as done, standing user walls/preferences (wherever given, since older messages can drop out of the inline window), and what was approved or ruled out (committing, pushing, deleting, spending, publishing).

## 2. Status
Each task/workstream marked done / in progress / not started, exact state of what is half-done, and the remaining plan in order.

## 3. Decisions
What was decided and why, including approaches tried and rejected, so the next context never re-litigates them.

## 4. Outputs
What each changed file now does differently, and any artifact, commit, PR, or URL produced.

## 5. Verification
What is proven (exact commands + observed outcomes) vs. unverified inferences.

## 6. Open questions
Anything unresolved, waiting on the user, or assumed without checking.

## 7. Gotchas
Subtle traps, invariants, or edge cases the next context would rediscover the hard way.

## 8. Next step
The exact immediate next action and which files/lines to read first (or "Wait for the user: <question>"). Answering the user's latest message comes first if not fully answered.
```

*(When continuing an earlier handoff, carry forward every still-valid decision, gotcha, and open question written out directly — drop only what is resolved, and say so.)*

### 2. Run `chain_handoff.mjs`

Run with Antigravity's bundled `agy-node` (or `node` if outside Antigravity) pointing to the plugin script next to this skill (`~/.gemini/config/plugins/context-handoff/scripts/chain_handoff.mjs`):

* **Mode A — Direct Auto-Handoff (`CreateConversation`, recommended default — inherits source title automatically):**
  * **macOS / Linux:**
    ```bash
    agy-node "$HOME/.gemini/config/plugins/context-handoff/scripts/chain_handoff.mjs" \
      --handoff "<Artifact Directory Path>/handoff-draft.md"
    ```
  * **Windows (PowerShell):**
    ```powershell
    agy-node "$env:USERPROFILE\.gemini\config\plugins\context-handoff\scripts\chain_handoff.mjs" `
      --handoff "<Artifact Directory Path>\handoff-draft.md"
    ```
  *(Pass `--title "<Custom Title>"` only if the user explicitly asked to rename the new chat.)*
  * **On exit code `0`:** The fresh conversation is already created and auto-continuing. Reply concisely linking straight to it:
    `Handed off to a fresh context: [<Title>](conversation://<new-conversation-id>) (archived at <archive-path>).`
  * **On exit code `4` (terminal HTTP proxy blocked localhost `ConversationService` with HTTP 403):** Do **not** retry blindly. Everything is already staged to `handoff-latest.md`, `handoff-chain-seed.md`, and `handoff-<N>.md` (and `handoff-pending-chain.json` lets an open Sidecar auto-complete the transfer) — tell the user concisely and offer:
    1. Click **Hand off to new chat** in [Context Handoff](sidecar://context-handoff/monitor/) (launches immediately via Antigravity's unsandboxed sidecar API and switches over), or
    2. Run `/compact` right here for automatic same-tab recovery.

* **Mode B — Same-Tab Pre-Compaction & Sidecar Staging (`--for-compact`, fallback or explicit same-tab):**
  * **macOS / Linux:**
    ```bash
    agy-node "$HOME/.gemini/config/plugins/context-handoff/scripts/chain_handoff.mjs" \
      --handoff "<Artifact Directory Path>/handoff-draft.md" \
      --for-compact
    ```
  * **Windows (PowerShell):**
    ```powershell
    agy-node "$env:USERPROFILE\.gemini\config\plugins\context-handoff\scripts\chain_handoff.mjs" `
      --handoff "<Artifact Directory Path>\handoff-draft.md" `
      --for-compact
    ```
  This saves `handoff-latest.md`, `handoff-chain-seed.md`, a numbered archive `handoff-<N>.md`, and `handoff-lineage.json` without creating a new conversation. Then tell the user to either:
  1. Open [Context Handoff](sidecar://context-handoff/monitor/) and click **Hand off to new chat** (launches a fresh auto-continuing conversation on the same model & project via the unsandboxed sidecar API and jumps straight into it), or
  2. Run `/compact` right here (the plugin automatically restores the verbatim record + `handoff-latest.md` and auto-continues).
