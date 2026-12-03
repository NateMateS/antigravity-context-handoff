/**
 * Antigravity Stop hook:
 * 1. Auto-continues immediately after compaction (CHECKPOINT fallback if PostInvocation did not fire),
 *    queuing an inline `user_markdown` banner for PreInvocation so `/compact` never stalls silently.
 * 2. Mechanism-level firm-threshold enforcement with zero PreToolUse lag: when a top-level session
 *    finishes normally (NO_TOOL_CALL) at or past the firm threshold without a STATE block or recent
 *    handoff-latest.md, asks the model ONCE to flush durable state before stopping.
 */
import { existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import * as core from './handoff_core.mjs';

const ABORT_REASONS = new Set([
  'USER_CANCELED',
  'ERROR',
  'MAX_INVOCATIONS',
  'MAX_FORCED_INVOCATIONS',
  'MAX_TOKEN_BUDGET_EXCEEDED',
]);

function hasRecentHandoffFile(artifactDir, maxAgeSec = 900) {
  if (!artifactDir) return false;
  const p = join(artifactDir, 'handoff-latest.md');
  try {
    return existsSync(p) && (Date.now() - statSync(p).mtimeMs) / 1000 <= maxAgeSec;
  } catch {
    return false;
  }
}

export function runStop(payload) {
  if (payload.continuationActive) return {};
  const termReason = String(payload.terminationReason || '');
  if (ABORT_REASONS.has(termReason)) return {};

  const convId = String(payload.conversationId || '');
  const transcriptPath = String(payload.transcriptPath || '');
  const artifactDir = String(payload.artifactDirectoryPath || '');
  const workspacePaths = Array.isArray(payload.workspacePaths) ? payload.workspacePaths : [];
  const cwd = String(payload.cwd || workspacePaths[0] || '');
  const modelName = String(payload.modelName || '');
  const lastUser = String(payload.lastUserInput || '').trim();
  const isCompactCmd = lastUser.toLowerCase().startsWith('/compact');

  if (!transcriptPath) return {};

  const cfg = core.loadConfig();
  const state = core.loadState(convId);
  if (state.isSubagent === true) return {};
  if (state.isSubagent === null || state.isSubagent === undefined) {
    const sub = core.isSubagentConversation(convId, transcriptPath);
    if (sub === true) {
      state.isSubagent = true;
      core.saveStateAtomic(convId, state);
      return {};
    }
  }

  const metrics = core.readLiveMetrics(transcriptPath, cfg, { needBaseline: Number(state.startTokens || 0) === 0 });
  const cur = Number(metrics.latestTokens || 0);
  const latestStep = Number(metrics.latestStepIndex ?? -1);
  const ckptStep = Number(metrics.latestCheckpointStep ?? -1);
  const prevCkpt = Number(state.lastCheckpointStep ?? -1);
  const model = metrics.model || modelName;

  // 1. Auto-continue right after compaction (if PostInvocation didn't already claim this CHECKPOINT)
  if (cfg.autoContinueAfterCompaction && ckptStep >= 0 && ckptStep > prevCkpt && latestStep <= ckptStep) {
    const { injectedMsg, userBanner } = core.buildCompactionRecovery({
      convId,
      transcriptPath,
      artifactDir,
      cwd,
      model,
      isSub: false,
      state,
      metrics,
      cfg,
      via: 'Stop',
      checkpointTriggered: true,
      autoContinue: true,
      extraTelemetry: { terminationReason: termReason },
    });
    if (userBanner) state.pendingUserBanner = userBanner;
    if (cur > 0) state.lastTokens = cur;
    state.lastStepIndex = latestStep;
    core.saveStateAtomic(convId, state);
    if (injectedMsg) return { decision: 'continue', reason: injectedMsg };
    return {};
  }

  if (isCompactCmd) {
    core.logTelemetry({
      event: 'stop_after_compact_noop',
      conversationId: convId,
      terminationReason: termReason,
      ckptStep,
      prevCkpt,
      latestStep,
    });
    return {};
  }

  // 2. Firm-threshold enforcement on normal turn completion (NO_TOOL_CALL)
  if (!cfg.enforceFirmOnStop) return {};
  if (termReason !== 'NO_TOOL_CALL') return {};
  if (state.stopEnforced || state.awaitingPostCompactTokens) return {};
  if (cur <= 0) return {};

  const { firm } = core.resolveThresholds(model, cfg, Math.max(cur, Number(state.peakTokens || 0)));
  const baseline = Number(state.startTokens || 0) || Number(metrics.baselineTokens || 0) || cur;
  const minGrowth = Math.max(10_000, Number(cfg.minGrowthAfterReset || 40_000));

  if (cur < firm || cur - baseline < minGrowth) return {};

  if (hasRecentHandoffFile(artifactDir)) {
    state.stopEnforced = true;
    core.saveStateAtomic(convId, state);
    return {};
  }

  state.stopEnforced = true;
  state.firmNotified = true;
  state.softNotified = true;
  core.saveStateAtomic(convId, state);
  core.logTelemetry({
    event: 'stop_firm_enforced',
    conversationId: convId,
    model,
    tokens: cur,
    firmThreshold: firm,
  });

  return {
    decision: 'continue',
    reason:
      `[CONTEXT HANDOFF ENFORCEMENT] Live context is ${cur.toLocaleString('en-US')} tokens ` +
      `(past firm threshold ${firm.toLocaleString('en-US')}) and no validated 8-section handoff (\`handoff-latest.md\`) ` +
      `has been created yet. Before stopping, run the \`handoff\` skill in **Mode A (direct auto-handoff)** to save ` +
      `\`handoff-latest.md\` and automatically create + start a fresh conversation (falling back to Mode B / ` +
      `[Context Handoff](sidecar://context-handoff/monitor/) -> **Move to a new chat** only on exit code 4).`,
  };
}

function main() {
  try {
    const raw = core.readStdinUtf8();
    const payload = raw.trim() ? JSON.parse(raw) : {};
    core.writeAsciiJson(runStop(payload));
  } catch {
    core.writeAsciiJson({});
  }
}

if (import.meta.url === `file://${process.argv[1]?.replace(/\\/g, '/')}` || process.argv[1]?.endsWith('stop_enforcer.mjs')) {
  main();
}
