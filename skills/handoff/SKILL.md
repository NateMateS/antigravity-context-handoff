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

Preserve 100% of verbatim user instructions, decisions, verification evidence, and workspace state across either a **chained fresh conversation (Mode A, default)** or **same-tab `/compact` (Mode B)**.

1-click monitor pill for the user: `[Context Handoff](sidecar://context-handoff/monitor/)`

**Hard guard:** Never invoke chained mode from inside a subagent (subagents report back via `send_message` and must not spawn orphan top-level conversations).

---

## When to Hand Off (Stopping-Point Rules)

* **Soft threshold (`300k` default, capped at `60%` of window):** Not urgent. Finish anything that relies on what is already loaded (current edit, its build/tests, result write-up). Hand off before work that needs fresh reading anyway (next task or next phase).
  * **NOT a stopping point:** right after reading, tracing, or designing (act on what you learned first so the next context doesn't re-read everything just to apply it); pausing to ask the user about in-progress work; waiting on a test/build run you started.
* **Firm threshold (`450k` default, capped at `80%` of window):** Start nothing new, bring the current atomic step to a clean resumable state, and hand off now.

---

## Procedure

### 1. Write the validated 8-section handoff draft
Write `<Artifact Directory Path>/handoff-draft.md` (with `Overwrite: true` in case an earlier draft exists) containing **all 8 required markdown headings** (`chain_handoff.mjs` rejects drafts missing any heading).

**Writing rules (make the next context immediately effective):**
- **Dense, self-contained, zero meta-narration:** Name files, repos, branches, symbols, and shorthand in full; do not narrate why a handoff is happening.
- **Don't duplicate deterministic sections:** `chain_handoff.mjs` already records verbatim user messages, approved plans, task lists, git state, touched file paths, commands, images, subagents, and wakeups. Write only what requires *understanding*.
- **Disambiguate working directory:** If the active work is in a repo/folder different from the default workspace CWD, state the exact repo path, branch, and build/test/install command.
- **Carry forward explicitly:** When continuing an earlier handoff, write out every still-valid decision, gotcha, and open question directly — drop only what is resolved, and note that it is resolved.

```markdown
## 1. Goal
What counts as done, active repo/workspace path (if not default CWD), standing user walls/preferences (wherever given, since older messages can drop out of the inline window), and what was approved or ruled out (committing, pushing, deleting, spending, publishing).

## 2. Status
Each workstream marked done / in progress / not started, exact state of anything half-done, and the remaining plan in order.

## 3. Decisions
What was decided and why, including approaches tried and rejected, so the next context never re-litigates them.

## 4. Outputs
What each changed file now does differently, plus any artifact, commit, tag, PR, or URL produced.

## 5. Verification
Only checks actually run and observed (exact commands + outcomes); explicitly list anything unverified or assumed.

## 6. Open questions
Anything unresolved, waiting on the user, or assumed without checking.

## 7. Gotchas
Subtle traps, invariants, or edge cases the next context would rediscover the hard way.

## 8. Next step
Directly executable on turn 1: exact next action + which file/lines or command to run first — OR `"Wait for the user: <specific status/question>"`. Never write "Wait for the user" if the user's latest request still has unfinished work. Answering the user's latest message comes first if not fully answered.
```

### 2. Run `chain_handoff.mjs`

Run with Antigravity's bundled `agy-node` (or `node` outside Antigravity). Pass `--title "<Custom Title>"` only if the user explicitly asked to rename the new chat (otherwise Mode A inherits the source title automatically):

| Mode | macOS / Linux | Windows (PowerShell) |
|---|---|---|
| **Mode A (default — chained fresh chat)** | `agy-node "$HOME/.gemini/config/plugins/context-handoff/scripts/chain_handoff.mjs" --handoff "<Artifact Directory Path>/handoff-draft.md"` | `agy-node "$env:USERPROFILE\.gemini\config\plugins\context-handoff\scripts\chain_handoff.mjs" --handoff "<Artifact Directory Path>\handoff-draft.md"` |
| **Mode B (`--for-compact` — same-tab staging)** | Same command + ` --for-compact` | Same command + ` --for-compact` |

* **Mode A exit `0`:** The fresh conversation is created and auto-continuing. Reply concisely with a link:
  `Handed off to a fresh context: [<Title>](conversation://<new-conversation-id>) (archived at <archive-path>).`
* **Mode A exit `4` (sandbox proxy blocked localhost `ConversationService`):** Do **not** retry blindly. Everything is staged and `handoff-pending-chain.json` lets an open sidecar auto-complete the transfer — reply concisely offering:
  1. Click **Hand off to new chat** in [Context Handoff](sidecar://context-handoff/monitor/), or
  2. Run `/compact` right here for automatic same-tab recovery.
* **Mode B (`--for-compact`) exit `0`:** `handoff-latest.md`, `handoff-chain-seed.md`, `handoff-<N>.md`, and `handoff-lineage.json` are staged without creating a new chat. Tell the user to either run `/compact` right here (automatic restore + auto-continue) or click **Hand off to new chat** in [Context Handoff](sidecar://context-handoff/monitor/).
