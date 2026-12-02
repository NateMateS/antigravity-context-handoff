/**
 * Antigravity PostInvocation hook — zero-stall auto-continue & visible banner after compaction.
 *
 * Fast-path (<0.1 ms): checks last 64 KB of transcript.jsonl for exact `"type":"CHECKPOINT"`
 * bytes; exits `{}` immediately on normal invocations with zero JSON parsing overhead.
 */
import * as core from './handoff_core.mjs';

export function runPostInvocation(payload) {
  const transcriptPath = String(payload.transcriptPath || '');
  if (!transcriptPath) return {};

  const lastUser = String(payload.lastUserInput || '').trim();
  const isCompactCmd = lastUser.toLowerCase().startsWith('/compact');

  if (!core.hasTailCheckpointBytes(transcriptPath)) {
    if (isCompactCmd) {
      core.logTelemetry({
        event: 'post_invocation_after_compact_noop',
        conversationId: String(payload.conversationId || ''),
        reason: 'no_tail_checkpoint',
      });
    }
    return {};
  }

  const cfg = core.loadConfig();
  if (!cfg.autoContinueAfterCompaction) return {};

  const convId = String(payload.conversationId || '');
  const artifactDir = String(payload.artifactDirectoryPath || '');
  const workspacePaths = Array.isArray(payload.workspacePaths) ? payload.workspacePaths : [];
  const cwd = String(payload.cwd || workspacePaths[0] || '');
  const modelName = String(payload.modelName || '');

  const state = core.loadState(convId);
  if (state.isSubagent === null || state.isSubagent === undefined) {
    const sub = core.isSubagentConversation(convId, transcriptPath);
    if (sub !== null) state.isSubagent = sub;
  }
  if (state.isSubagent === true) return {};

  const metrics = core.readLiveMetrics(transcriptPath, cfg, { needBaseline: false });
  const ckptStep = Number(metrics.latestCheckpointStep ?? -1);
  const latestStep = Number(metrics.latestStepIndex ?? -1);
  const prevCkpt = Number(state.lastCheckpointStep ?? -1);

  if (ckptStep < 0 || ckptStep <= prevCkpt || latestStep > ckptStep) {
    if (isCompactCmd) {
      core.logTelemetry({
        event: 'post_invocation_after_compact_noop',
        conversationId: convId,
        ckptStep,
        prevCkpt,
        latestStep,
      });
    }
    return {};
  }

  const model = metrics.model || modelName;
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
    via: 'PostInvocation',
    checkpointTriggered: true,
    autoContinue: true,
  });

  if (metrics.latestTokens > 0) state.lastTokens = Number(metrics.latestTokens);
  state.lastStepIndex = latestStep;
  core.saveStateAtomic(convId, state);

  if (!injectedMsg) return {};
  const sm = { systemMessage: injectedMsg };
  if (userBanner) sm.metadata = { user_markdown: userBanner };
  return {
    injectSteps: [{ systemMessage: sm }],
    terminationBehavior: 'force_continue',
  };
}

function main() {
  try {
    const raw = core.readStdinUtf8();
    const payload = raw.trim() ? JSON.parse(raw) : {};
    core.writeAsciiJson(runPostInvocation(payload));
  } catch {
    core.writeAsciiJson({});
  }
}

if (import.meta.url === `file://${process.argv[1]?.replace(/\\/g, '/')}` || process.argv[1]?.endsWith('post_invocation.mjs')) {
  main();
}
