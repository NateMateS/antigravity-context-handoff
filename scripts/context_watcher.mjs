/**
 * Antigravity PreInvocation hook (O(1) tail-seek, Node ESM):
 * 1. Measures live context size & 20-step median pace in O(1).
 * 2. Recovers true baseline from transcript head/post-compaction on state loss.
 * 3. Emits Soft (300k) and Firm (450k) notices once per cycle with `metadata.user_markdown`
 *    banners (including a 1-click sidecar:// link), skipped for subagents & `/compact`.
 * 4. Zero-lag compaction recovery via CHECKPOINT step detection (plus token-drop fallback),
 *    and delivers any `pendingUserBanner` queued by the Stop auto-continue hook.
 */
import * as core from './handoff_core.mjs';

const SIDECAR_PILL = '[Context Handoff](sidecar://context-handoff/monitor/)';

export function runHook(payload) {
  const cfg = core.loadConfig();
  const convId = String(payload.conversationId || '');
  const transcriptPath = String(payload.transcriptPath || '');
  const artifactDir = String(payload.artifactDirectoryPath || '');
  const workspacePaths = Array.isArray(payload.workspacePaths) ? payload.workspacePaths : [];
  const cwd = String(payload.cwd || workspacePaths[0] || '');
  const modelName = String(payload.modelName || '');
  const lastUser = String(payload.lastUserInput || '').trim();
  const isCompactCmd = lastUser.toLowerCase().startsWith('/compact');

  if (!transcriptPath) return {};

  const state = core.loadState(convId);
  const needBaseline = Number(state.startTokens || 0) === 0;
  const hadCheckpointKey = Object.prototype.hasOwnProperty.call(state, 'lastCheckpointStep');
  const metrics = core.readLiveMetrics(transcriptPath, cfg, { needBaseline });

  const cur = Number(metrics.latestTokens || 0);
  const latestStep = Number(metrics.latestStepIndex ?? -1);
  const ckptStep = Number(metrics.latestCheckpointStep ?? -1);
  if (cur <= 0 && ckptStep < 0) return {};

  const model = metrics.model || modelName;
  const { soft, firm, window: win } = core.resolveThresholds(model, cfg, Math.max(cur, Number(state.peakTokens || 0)));

  if (state.isSubagent === null || state.isSubagent === undefined) {
    const sub = core.isSubagentConversation(convId, transcriptPath);
    if (sub !== null) state.isSubagent = sub;
  }
  const isSub = Boolean(state.isSubagent);

  if (needBaseline) {
    state.startTokens = Number(metrics.baselineTokens || 0) || cur;
    if (metrics.sawSoftNotice) state.softNotified = true;
    if (metrics.sawFirmNotice) {
      state.firmNotified = true;
      state.softNotified = true;
    }
    core.pruneOldStates(Number(cfg.stateTtlDays || 30));
  }

  if ((needBaseline || !hadCheckpointKey) && ckptStep >= 0 && latestStep > ckptStep) {
    state.lastCheckpointStep = ckptStep;
  }

  const prev = Number(state.lastTokens || 0);
  const prevCkpt = Number(state.lastCheckpointStep ?? -1);
  if (cur > Number(state.peakTokens || 0)) state.peakTokens = cur;

  const injectedSteps = [];

  const pendingBanner = String(state.pendingUserBanner || '').trim();
  if (pendingBanner) {
    state.pendingUserBanner = '';
    injectedSteps.push({
      systemMessage: {
        systemMessage: '',
        metadata: { user_markdown: pendingBanner },
      },
    });
  }

  let injectedMsg = '';
  let userBanner = '';
  const minBefore = Number(cfg.compactionMinBefore || 80_000);
  const dropRatio = Number(cfg.compactionDropRatio || 0.60);

  let awaiting = Boolean(state.awaitingPostCompactTokens);
  let justLatched = false;
  if (awaiting && latestStep > prevCkpt && cur > 0) {
    state.startTokens = cur;
    state.awaitingPostCompactTokens = false;
    awaiting = false;
    justLatched = true;
  }

  const checkpointTriggered = ckptStep >= 0 && ckptStep > prevCkpt;
  const dropTriggered =
    !awaiting &&
    !justLatched &&
    !checkpointTriggered &&
    prev >= minBefore &&
    cur > 0 &&
    cur <= Math.floor(prev * dropRatio);

  if (checkpointTriggered || dropTriggered) {
    const res = core.buildCompactionRecovery({
      convId,
      transcriptPath,
      artifactDir,
      cwd,
      model,
      isSub,
      state,
      metrics,
      cfg,
      via: 'PreInvocation',
      checkpointTriggered,
      autoContinue: false,
    });
    injectedMsg = res.injectedMsg;
    userBanner = res.userBanner;
  } else if (!awaiting && !isCompactCmd && cur > 0 && !(isSub && cfg.skipSubagentsForNotices)) {
    const minGrowth = Math.max(10_000, Number(cfg.minGrowthAfterReset || 40_000));
    const eligible = cur - Number(state.startTokens || 0) >= minGrowth;
    const pace = Number(metrics.pacePerStep || 0);

    if (eligible && cur >= firm && !state.firmNotified) {
      state.firmNotified = true;
      state.softNotified = true;
      core.logTelemetry({
        event: 'firm_notice',
        conversationId: convId,
        model,
        tokens: cur,
        firmThreshold: firm,
        pacePerStep: pace,
      });
      injectedMsg =
        `[CONTEXT NOTICE — FIRM THRESHOLD REACHED]\n` +
        `Live context: ${core.fmtK(cur)} of ${Math.floor(win / 1000)}k window ` +
        `(cached: ${metrics.latestCached.toLocaleString('en-US')}, new: ${metrics.latestInput.toLocaleString('en-US')}; ` +
        `firm threshold: ${Math.floor(firm / 1000)}k).\n` +
        `Do not start new large tasks in this context. Finish only the immediate atomic step ` +
        `if nearly done, then run the \`handoff\` skill in **Mode A (direct auto-handoff)** to write a validated ` +
        `8-section handoff and automatically create + start a fresh conversation. If Mode A returns exit code 4 ` +
        `(localhost blocked), surface ${SIDECAR_PILL} so the user can click **Hand off to new chat** or **Prepare for /compact**.`;
      userBanner =
        `**Context Firm Threshold:** \`${Math.floor(cur / 1000)}k / ${Math.floor(win / 1000)}k\` tokens ` +
        `(firm \`${Math.floor(firm / 1000)}k\`). Good time to run \`/compact\` or hand off · ${SIDECAR_PILL}`;
    } else if (eligible && cur >= soft && !state.softNotified) {
      state.softNotified = true;
      const room = Math.max(0, firm - cur);
      const paceStr = pace > 0 ? ` (~${Math.max(1, Math.floor(room / pace))} steps at ${pace.toLocaleString('en-US')} tok/step)` : '';
      core.logTelemetry({
        event: 'soft_notice',
        conversationId: convId,
        model,
        tokens: cur,
        softThreshold: soft,
        firmThreshold: firm,
        pacePerStep: pace,
      });
      injectedMsg =
        `[CONTEXT NOTICE — SOFT THRESHOLD]\n` +
        `Live context: ${core.fmtK(cur)} of ${Math.floor(win / 1000)}k window ` +
        `(cached: ${metrics.latestCached.toLocaleString('en-US')}, new: ${metrics.latestInput.toLocaleString('en-US')}). ` +
        `Room before firm threshold (${Math.floor(firm / 1000)}k): ~${room.toLocaleString('en-US')} tokens${paceStr}.\n` +
        `Not urgent — keep working on anything that uses what you already have loaded ` +
        `(the rest of the current edit, its build/tests, write-up of results). ` +
        `Hand off before work that needs fresh reading anyway (next task or next part of a multi-part job). ` +
        `The moment right after reading, tracing, or designing is NOT a stopping point (act on what you learned first); ` +
        `pausing to ask the user about in-progress work or waiting for a test run is NOT a stopping point either. ` +
        `At the next real stopping point, run the \`handoff\` skill (Mode A to transfer to a fresh chat, or \`--for-compact\` ` +
        `if staying in this tab) so full context is preserved before the firm threshold.`;
      userBanner =
        `**Context Soft Threshold:** \`${Math.floor(cur / 1000)}k / ${Math.floor(win / 1000)}k\` tokens ` +
        `(~${Math.floor(room / 1000)}k before firm \`${Math.floor(firm / 1000)}k\`) · ${SIDECAR_PILL}`;
    }
  }

  if (cur > 0) state.lastTokens = cur;
  state.lastStepIndex = latestStep;
  core.saveStateAtomic(convId, state);

  if (injectedMsg) {
    const sm = { systemMessage: injectedMsg };
    if (userBanner) sm.metadata = { user_markdown: userBanner };
    injectedSteps.push({ systemMessage: sm });
  }

  return injectedSteps.length ? { injectSteps: injectedSteps } : {};
}

function main() {
  try {
    const raw = core.readStdinUtf8();
    const payload = raw.trim() ? JSON.parse(raw) : {};
    core.writeAsciiJson(runHook(payload));
  } catch {
    core.writeAsciiJson({});
  }
}

if (import.meta.url === `file://${process.argv[1]?.replace(/\\/g, '/')}` || process.argv[1]?.endsWith('context_watcher.mjs')) {
  main();
}
