/**
 * Comprehensive Node.js ESM test suite for antigravity-context-handoff v2.0.
 * Run with: agy-node --test tests/test_context_handoff.mjs
 */
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '..');

const VALID_DRAFT = `# Handoff: Node ESM + Sidecar v2.0

## 1. Goal
Deliver cross-platform Node ESM hooks and a native Antigravity Sidecar UI with zero Python dependency.

## 2. Status
Core engine, hooks, CLI, and Sidecar UI implemented; running verification suite.

## 3. Decisions
Moved UI from MCP App to Sidecar so the panel knows window.sidecar.conversationId and supports sidecar:// pills and toggleConversation.

## 4. Outputs
scripts/handoff_core.mjs, scripts/{context_watcher,post_invocation,stop_enforcer,chain_handoff}.mjs, sidecars/monitor/*.

## 5. Verification
agy-node --test tests/test_context_handoff.mjs covers hooks, parity, layered config, stale seed rebuild, and live sidecar HTTP routes.

## 6. Open questions
None blocking.

## 7. Gotchas
User config overrides live in PLUGIN_DATA/config.json so plugin updates never clobber custom thresholds.

## 8. Next step
Confirm green test suite and push v2.0 to GitHub.
`;

function cleanEnv(extra = {}) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (k.startsWith('ANTIGRAVITY_') || k === 'PLUGIN_ROOT' || k === 'PLUGIN_DATA') continue;
    env[k] = v;
  }
  return { ...env, ...extra };
}

function writeJsonl(filePath, rows) {
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, rows.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf-8');
}

function runHook(scriptName, payload, env) {
  const r = spawnSync(process.execPath, [join(REPO_ROOT, 'scripts', scriptName)], {
    cwd: REPO_ROOT,
    env,
    input: JSON.stringify(payload),
    encoding: 'utf-8',
  });
  assert.equal(r.status, 0, `${scriptName} failed: ${r.stderr}`);
  // Strictly assert pure 7-bit ASCII JSON output
  assert.equal(/[^\x00-\x7f]/.test(r.stdout), false, `${scriptName} emitted raw non-ASCII bytes!`);
  return JSON.parse(r.stdout);
}

function getFreePort() {
  return new Promise((res, rej) => {
    const srv = createServer();
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      srv.close(() => res(addr.port));
    });
    srv.on('error', rej);
  });
}

test('plugin.json conforms strictly to documented Antigravity schema', () => {
  const allowed = new Set([
    'name', 'displayName', 'version', 'description', 'logo',
    'author', 'homepage', 'repository', 'suggestedPrompts', 'disabled',
  ]);
  const manifest = JSON.parse(readFileSync(join(REPO_ROOT, 'plugin.json'), 'utf-8'));
  for (const k of Object.keys(manifest)) {
    assert.ok(allowed.has(k), `Unexpected top-level field in plugin.json: ${k}`);
  }
  assert.equal(manifest.suggestedPrompts.length, 3);
  assert.ok(existsSync(join(REPO_ROOT, manifest.logo)));
});

test('thresholds, layered config overrides, minGrowth, pace config, and subagent env isolation', async () => {
  const td = mkdtempSync(join(tmpdir(), 'ch-core-'));
  try {
    const dataDir = join(td, 'plugin_data');
    mkdirSync(dataDir, { recursive: true });
    const prevPluginData = process.env.PLUGIN_DATA;
    const prevPluginRoot = process.env.PLUGIN_ROOT;
    const prevMeta = process.env.ANTIGRAVITY_SOURCE_METADATA;
    process.env.PLUGIN_ROOT = REPO_ROOT;
    process.env.PLUGIN_DATA = dataDir;

    const core = await import(`${pathToFileURL(join(REPO_ROOT, 'scripts', 'handoff_core.mjs')).href}?t=1`);

    const cfg = core.loadConfig();
    assert.deepEqual(core.resolveThresholds('gemini-4-neon-high', cfg), { soft: 300_000, firm: 450_000, window: 1_000_000 });
    assert.deepEqual(core.resolveThresholds('future-carbon-ultra', cfg), { soft: 300_000, firm: 450_000, window: 1_000_000 });
    assert.deepEqual(core.resolveThresholds('claude-sonnet-5-5-low', cfg), { soft: 300_000, firm: 450_000, window: 1_000_000 });
    assert.equal(core.inferModelWindow('future-model-2m', cfg), 2_000_000);
    assert.equal(core.inferModelWindow('compact-model-200k', cfg), 200_000);
    assert.deepEqual(core.resolveThresholds('compact-model-200k', cfg), { soft: 120_000, firm: 160_000, window: 200_000 });
    assert.deepEqual(core.resolveThresholds('claude-opus-1m', cfg), { soft: 300_000, firm: 450_000, window: 1_000_000 });

    // Observed usage falsifies a too-small inferred window: a "200k" model running at 597k is not 200k.
    assert.deepEqual(core.resolveThresholds('compact-model-200k', cfg, 597_000), { soft: 300_000, firm: 450_000, window: 1_000_000 });
    assert.equal(core.resolveThresholds('compact-model-200k', cfg, 150_000).window, 200_000);
    assert.equal(core.resolveThresholds('compact-model-200k', cfg, 210_000).window, 256_000);
    assert.equal(core.resolveThresholds('gemini-4-neon-high', cfg, 1_100_000).window, 2_000_000);
    assert.equal(core.clipAtWord('Some people have said they have had great success using directly these or their derivatives', 40).endsWith('…'), true);
    assert.equal(/\s…$/.test(core.clipAtWord('Some people have said they have had great success using directly these', 40)), false);

    // Layered user override writes to PLUGIN_DATA/config.json, NEVER mutating PLUGIN_ROOT/config.json
    const repoCfgBefore = readFileSync(join(REPO_ROOT, 'config.json'), 'utf-8');
    const saved = core.saveUserConfig({ softTokens: 260_000, firmTokens: 410_000, minGrowthAfterReset: 25_000 });
    assert.equal(saved.softTokens, 260_000);
    assert.equal(saved.minGrowthAfterReset, 25_000);
    assert.ok(existsSync(join(dataDir, 'config.json')));
    assert.equal(readFileSync(join(REPO_ROOT, 'config.json'), 'utf-8'), repoCfgBefore);

    // isSubagentFromEnv strictly matches conversationId (P0 #3 fix)
    process.env.ANTIGRAVITY_SOURCE_METADATA = JSON.stringify({ conversationId: 'sub-999', rootConversationId: 'root-111' });
    assert.equal(core.isSubagentFromEnv('sub-999'), true);
    assert.equal(core.isSubagentFromEnv('other-conv-222'), null);

    // hasStateBlock matches Markdown headings & plain STATE, rejects casual prose (P1 #10 fix)
    assert.equal(core.hasStateBlock('### STATE\n- Goal: ship v2\n- Next: test'), true);
    assert.equal(core.hasStateBlock('**STATE**\nStatus: ok'), true);
    assert.equal(core.hasStateBlock('STATE\nGoal: done'), true);
    assert.equal(core.hasStateBlock('STATE of the union looks good.'), false);

    // Pace honors cfg.minPaceSteps and cfg.paceWindow (P1 #8 fix)
    const tp = join(td, 'pace.jsonl');
    writeJsonl(
      tp,
      Array.from({ length: 6 }, (_, i) => ({
        step_index: i,
        type: 'PLANNER_RESPONSE',
        model: 'gemini-4-neon-high',
        input_tokens: 4000,
        cache_read_tokens: 30000 + i * 3500,
        output_tokens: 200,
      })),
    );
    assert.equal(core.readLiveMetrics(tp, { ...cfg, minPaceSteps: 10, paceWindow: 20 }).pacePerStep, 0);
    assert.equal(core.readLiveMetrics(tp, { ...cfg, minPaceSteps: 4, paceWindow: 20 }).pacePerStep, 3500);

    // hasTailCheckpointBytes rejects bare CHECKPOINT in prose, matches real step JSON (P2 #13 fix)
    const proseTp = join(td, 'prose.jsonl');
    writeJsonl(proseTp, [{ step_index: 0, type: 'PLANNER_RESPONSE', content: 'Let us discuss CHECKPOINT handling.' }]);
    assert.equal(core.hasTailCheckpointBytes(proseTp), false);
    const realCkptTp = join(td, 'ckpt.jsonl');
    writeJsonl(realCkptTp, [{ step_index: 1, type: 'CHECKPOINT', source: 'SYSTEM', content: '# Resuming' }]);
    assert.equal(core.hasTailCheckpointBytes(realCkptTp), true);

    // Restore env
    if (prevPluginData === undefined) delete process.env.PLUGIN_DATA; else process.env.PLUGIN_DATA = prevPluginData;
    if (prevPluginRoot === undefined) delete process.env.PLUGIN_ROOT; else process.env.PLUGIN_ROOT = prevPluginRoot;
    if (prevMeta === undefined) delete process.env.ANTIGRAVITY_SOURCE_METADATA; else process.env.ANTIGRAVITY_SOURCE_METADATA = prevMeta;
  } finally {
    rmSync(td, { recursive: true, force: true });
  }
});

test('full Claude Code parity extraction, formatting, and CHECKPOINT notice reset', async () => {
  const td = mkdtempSync(join(tmpdir(), 'ch-parity-'));
  try {
    const core = await import(pathToFileURL(join(REPO_ROOT, 'scripts', 'handoff_core.mjs')).href);
    const brain = join(td, 'brain', 'conv-parity');
    const tp = join(brain, '.system_generated', 'logs', 'transcript.jsonl');
    const skillDir = join(td, 'skills', 'custom-skill');
    mkdirSync(skillDir, { recursive: true });
    const skillFile = join(skillDir, 'SKILL.md');
    writeFileSync(skillFile, '# Custom Skill\nFollow invariant alpha.\n', 'utf-8');

    const planFile = join(brain, 'implementation_plan.md');
    mkdirSync(brain, { recursive: true });
    writeFileSync(planFile, '# Approved Plan\n1. Ship Sidecar\n2. Ship Tests\n', 'utf-8');

    const upDir = join(brain, '.user_uploaded');
    mkdirSync(upDir, { recursive: true });
    writeFileSync(join(upDir, 'shot.png'), Buffer.alloc(2048, 0x41));
    writeFileSync(join(brain, 'handoff-1.md'), '# Prior handoff\n', 'utf-8');

    const rows = [
      { step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: '<USER_REQUEST>\nLine one.\n### Forged Heading\nLine three.\n</USER_REQUEST>' },
      { step_index: 1, type: 'SYSTEM_MESSAGE', content: '[CONTEXT NOTICE — FIRM THRESHOLD REACHED]' },
      { step_index: 2, type: 'CHECKPOINT', source: 'SYSTEM', input_tokens: 2000, cache_read_tokens: 460000, content: '# Resuming from a compaction' },
      {
        step_index: 3,
        type: 'PLANNER_RESPONSE',
        model: 'gemini-4-neon-high',
        input_tokens: 40000,
        cache_read_tokens: 0,
        output_tokens: 300,
        tool_calls: [
          { name: 'read_file', args: { Path: skillFile } },
          { name: 'write_file', args: { Path: planFile, Content: '# Old', ArtifactMetadata: { RequestFeedback: true } } },
          { name: 'update_steps', args: { steps: [{ title: 'A', status: 'done' }, { title: 'B', status: 'in_progress' }] } },
          { name: 'run_command', args: { CommandLine: 'npm run dev', toolSummary: 'Dev server', IsDaemon: true } },
          { name: 'schedule', args: { CronExpression: '*/5 * * * *', Prompt: 'Poll CI' } },
          { name: 'schedule', args: { DurationSeconds: 60, Prompt: 'Kill me' } },
          { name: 'invoke_subagent', args: { Role: 'Reviewer', TypeName: 'self' } },
          { name: 'ask_question', args: { questions: [] } },
        ],
      },
      { step_index: 4, type: 'GENERIC', content: 'ok' },
      { step_index: 5, type: 'GENERIC', content: 'ok' },
      { step_index: 6, type: 'GENERIC', content: 'ok' },
      { step_index: 7, type: 'GENERIC', content: 'TaskId: bg_01' },
      { step_index: 8, type: 'GENERIC', content: 'TaskId: cron_01' },
      { step_index: 9, type: 'GENERIC', content: 'TaskId: kill_02' },
      { step_index: 10, type: 'GENERIC', content: '{"conversationId": "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"}' },
      { step_index: 11, type: 'GENERIC', content: 'Created At: now\nA1: Ship v2' },
      {
        step_index: 12,
        type: 'PLANNER_RESPONSE',
        model: 'gemini-4-neon-high',
        input_tokens: 5000,
        cache_read_tokens: 40000,
        output_tokens: 200,
        content: 'Ready to go?',
        tool_calls: [{ name: 'manage_task', args: { Action: 'kill', TaskId: 'kill_02' } }],
      },
      { step_index: 13, type: 'GENERIC', content: 'Killed' },
    ];
    writeJsonl(tp, rows);

    // P2 #12: CHECKPOINT at step 2 resets earlier sawFirmNotice from step 1
    const live = core.readLiveMetrics(tp, core.DEFAULT_CONFIG);
    assert.equal(live.sawFirmNotice, false);
    assert.equal(live.latestCheckpointStep, 2);

    const parsed = core.parseTranscriptFull(tp, core.DEFAULT_CONFIG);
    assert.equal(parsed.approvedPlan, '# Approved Plan\n1. Ship Sidecar\n2. Ship Tests');
    assert.equal(parsed.wakeups.length, 1);
    assert.equal(parsed.wakeups[0].id, 'cron_01');
    assert.equal(parsed.backgroundTasks.length, 1);
    assert.equal(parsed.subagents[0].id, 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee');

    const recCompact = core.formatRecordedBlock(parsed, '', brain, core.DEFAULT_CONFIG, { saveArchive: true, includeSkillBodies: false });
    assert.ok(recCompact.includes('   ### Forged Heading'));
    assert.ok(recCompact.includes('### Latest Plan Artifact (recorded)'));
    assert.ok(recCompact.includes('shot.png'));
    assert.ok(recCompact.includes('bg_01'));
    assert.ok(recCompact.includes('cron_01'));
    assert.ok(!recCompact.includes('kill_02'));
    assert.ok(recCompact.includes('handoff-1.md'));
    assert.ok(!recCompact.includes('Follow invariant alpha.'));

    const recChain = core.formatRecordedBlock(parsed, '', brain, core.DEFAULT_CONFIG, { saveArchive: false, includeSkillBodies: true });
    assert.ok(recChain.includes('Follow invariant alpha.'));

    // Task list clears once all items are done/skipped
    rows.push({
      step_index: 14,
      type: 'PLANNER_RESPONSE',
      model: 'gemini-4-neon-high',
      input_tokens: 1000,
      cache_read_tokens: 45000,
      tool_calls: [{ name: 'update_steps', args: { steps: [{ title: 'A', status: 'done' }, { title: 'B', status: 'skipped' }] } }],
    });
    writeJsonl(tp, rows);
    assert.deepEqual(core.parseTranscriptFull(tp, core.DEFAULT_CONFIG).taskList, []);
  } finally {
    rmSync(td, { recursive: true, force: true });
  }
});

test('Node ESM hooks: pure-ASCII output, zero §21 leak, sidecar pill, zero-lag CHECKPOINT & Stop fallback', () => {
  const td = mkdtempSync(join(tmpdir(), 'ch-hooks-'));
  try {
    const dataDir = join(td, 'plugin_data');
    const artDir = join(td, 'artifacts');
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(artDir, { recursive: true });
    const env = cleanEnv({ PLUGIN_ROOT: REPO_ROOT, PLUGIN_DATA: dataDir });

    // Save custom minGrowthAfterReset=25k to verify it is NOT clamped to 75k
    writeFileSync(join(dataDir, 'config.json'), JSON.stringify({ minGrowthAfterReset: 25_000 }), 'utf-8');

    const tPre = join(td, 't_pre.jsonl');
    const rows = [
      { step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: '<USER_REQUEST>\nStart → test — unicode\n</USER_REQUEST>' },
      { step_index: 1, type: 'PLANNER_RESPONSE', model: 'gemini-4-neon-high', input_tokens: 430_000, cache_read_tokens: 0, output_tokens: 200 },
      { step_index: 2, type: 'PLANNER_RESPONSE', model: 'gemini-4-neon-high', input_tokens: 10_000, cache_read_tokens: 450_000, output_tokens: 300, content: 'Done.' },
    ];
    writeJsonl(tPre, rows);

    const cid = 'conv-hook-1';
    const base = { conversationId: cid, transcriptPath: tPre, artifactDirectoryPath: artDir, cwd: REPO_ROOT, modelName: 'gemini-4-neon-high' };

    // /compact suppresses firm nag
    assert.deepEqual(runHook('context_watcher.mjs', { ...base, lastUserInput: '/compact ' }, env), {});

    // Normal turn triggers firm notice with 30k growth (> 25k custom minGrowthAfterReset!)
    const outFirm = runHook('context_watcher.mjs', { ...base, lastUserInput: 'next' }, env);
    const smFirm = outFirm.injectSteps[0].systemMessage;
    assert.ok(smFirm.systemMessage.includes('FIRM THRESHOLD'));
    assert.ok(!smFirm.systemMessage.includes('§21'), 'Private §21 text must not appear in public prompts');
    assert.ok(smFirm.metadata.user_markdown.includes('sidecar://context-handoff/monitor/'));

    // Stop enforces once without STATE
    const outStopEnf = runHook('stop_enforcer.mjs', { ...base, terminationReason: 'NO_TOOL_CALL', continuationActive: false }, env);
    assert.equal(outStopEnf.decision, 'continue');
    assert.ok(!outStopEnf.reason.includes('§21'));

    // CHECKPOINT lands -> PostInvocation auto-continues with force_continue + sidecar pill
    rows.push({ step_index: 3, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: '<USER_REQUEST>\n/compact\n</USER_REQUEST>' });
    rows.push({ step_index: 4, type: 'CHECKPOINT', source: 'SYSTEM', input_tokens: 2500, cache_read_tokens: 460000, output_tokens: 3000, content: '# Resuming from a compaction' });
    const tCkpt = join(td, 't_ckpt.jsonl');
    writeJsonl(tCkpt, rows);
    const pCkpt = { ...base, transcriptPath: tCkpt, lastUserInput: '/compact' };

    const outPost = runHook('post_invocation.mjs', pCkpt, env);
    assert.equal(outPost.terminationBehavior, 'force_continue');
    assert.ok(outPost.injectSteps[0].systemMessage.metadata.user_markdown.includes('sidecar://context-handoff/monitor/'));

    // Follow-up PreInvocation & Stop before post-compact PLANNER_RESPONSE -> silent
    assert.deepEqual(runHook('context_watcher.mjs', pCkpt, env), {});
    assert.deepEqual(runHook('stop_enforcer.mjs', { ...pCkpt, terminationReason: 'TERMINAL_STEP_TYPE', continuationActive: false }, env), {});

    // Post-compact PLANNER_RESPONSE lands -> latches startTokens silently
    rows.push({ step_index: 5, type: 'PLANNER_RESPONSE', model: 'gemini-4-neon-high', input_tokens: 38_000, cache_read_tokens: 0, output_tokens: 200 });
    const tAfter = join(td, 't_after.jsonl');
    writeJsonl(tAfter, rows);
    assert.deepEqual(runHook('context_watcher.mjs', { ...base, transcriptPath: tAfter }, env), {});
    const st = JSON.parse(readFileSync(join(dataDir, `state-${cid}.json`), 'utf-8'));
    assert.equal(st.startTokens, 38_000);
    assert.equal(st.awaitingPostCompactTokens, false);
    assert.equal(st.compactions, 1);

    // Stop fallback path -> returns continue + queues pendingUserBanner for PreInvocation
    const pStop = { ...pCkpt, conversationId: 'conv-stop-fallback' };
    const outStopC = runHook('stop_enforcer.mjs', { ...pStop, terminationReason: 'TERMINAL_STEP_TYPE', continuationActive: false }, env);
    assert.equal(outStopC.decision, 'continue');
    const outBanner = runHook('context_watcher.mjs', pStop, env);
    assert.equal(outBanner.injectSteps[0].systemMessage.systemMessage, '');
    assert.ok(outBanner.injectSteps[0].systemMessage.metadata.user_markdown.includes('Context Compacted (#1)'));

    // Subagent skipped across PostInvocation & Stop
    const subEnv = { ...env, ANTIGRAVITY_SOURCE_METADATA: JSON.stringify({ conversationId: 'sub-1', rootConversationId: 'root-1' }) };
    assert.deepEqual(runHook('post_invocation.mjs', { ...pCkpt, conversationId: 'sub-1' }, subEnv), {});
    assert.deepEqual(runHook('stop_enforcer.mjs', { ...pCkpt, conversationId: 'sub-1', terminationReason: 'TERMINAL_STEP_TYPE', continuationActive: false }, subEnv), {});
  } finally {
    rmSync(td, { recursive: true, force: true });
  }
});

test('chain_handoff.mjs multi-hop lineage + stale seed rebuild in buildFreshChainSeed', async () => {
  const td = mkdtempSync(join(tmpdir(), 'ch-chain-'));
  try {
    const appDir = join(td, 'app');
    const dataDir = join(td, 'plugin_data');
    mkdirSync(dataDir, { recursive: true });
    const env = cleanEnv({ PLUGIN_ROOT: REPO_ROOT, PLUGIN_DATA: dataDir, ANTIGRAVITY_APP_DATA_DIR: appDir });

    const c1 = '11111111-1111-1111-1111-111111111111';
    const b1 = join(appDir, 'brain', c1);
    const t1 = join(b1, '.system_generated', 'logs', 'transcript.jsonl');
    writeJsonl(t1, [
      { step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: '<USER_REQUEST>\nHop 1 original prompt\n</USER_REQUEST>' },
      { step_index: 1, type: 'PLANNER_RESPONSE', model: 'gemini-4-neon-high', input_tokens: 50000, cache_read_tokens: 300000, tool_calls: [{ name: 'update_steps', args: { steps: [{ title: 'Carry me', status: 'in_progress' }] } }] },
    ]);

    const badDraft = join(b1, 'bad.md');
    writeFileSync(badDraft, '# Incomplete\n' + 'x'.repeat(250), 'utf-8');
    const rBad = spawnSync(process.execPath, [join(REPO_ROOT, 'scripts', 'chain_handoff.mjs'), '--handoff', badDraft, '--conversation-id', c1, '--for-compact'], { env, encoding: 'utf-8' });
    assert.equal(rBad.status, 2);

    const goodDraft = join(b1, 'draft.md');
    writeFileSync(goodDraft, VALID_DRAFT, 'utf-8');
    const rOk = spawnSync(process.execPath, [join(REPO_ROOT, 'scripts', 'chain_handoff.mjs'), '--handoff', goodDraft, '--conversation-id', c1, '--for-compact'], { env, encoding: 'utf-8' });
    assert.equal(rOk.status, 0, rOk.stderr);
    assert.ok(existsSync(join(b1, 'handoff-latest.md')));
    assert.ok(existsSync(join(b1, 'handoff-chain-seed.md')));
    assert.ok(existsSync(join(b1, 'handoff-lineage.json')));

    // Hop 2 restores verbatim user messages & taskList from Hop 1
    const seed1 = readFileSync(join(b1, 'handoff-chain-seed.md'), 'utf-8');
    const c2 = '22222222-2222-2222-2222-222222222222';
    const b2 = join(appDir, 'brain', c2);
    const t2 = join(b2, '.system_generated', 'logs', 'transcript.jsonl');
    writeJsonl(t2, [
      { step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: `<USER_REQUEST>\n${seed1}\n</USER_REQUEST>` },
      { step_index: 1, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: '<USER_REQUEST>\nHop 2 follow-up\n</USER_REQUEST>' },
      { step_index: 2, type: 'PLANNER_RESPONSE', model: 'gemini-4-neon-high', input_tokens: 45000, cache_read_tokens: 0 },
    ]);

    const core = await import(pathToFileURL(join(REPO_ROOT, 'scripts', 'handoff_core.mjs')).href);
    const parsed2 = core.parseTranscriptFull(t2, core.DEFAULT_CONFIG);
    assert.deepEqual(parsed2.userMessages.map((m) => m.text), ['Hop 1 original prompt', 'Hop 2 follow-up']);
    assert.equal(parsed2.handoffNum, 1);
    assert.equal(parsed2.transcriptChain.length, 2);
    assert.deepEqual(parsed2.taskList, [{ status: 'in_progress', title: 'Carry me' }]);

    // P0 #5: Make handoff-chain-seed.md stale relative to transcript.jsonl -> must rebuild with new message!
    const prevApp = process.env.ANTIGRAVITY_APP_DATA_DIR;
    process.env.ANTIGRAVITY_APP_DATA_DIR = appDir;
    const oldTime = new Date(Date.now() - 60_000);
    utimesSync(join(b1, 'handoff-chain-seed.md'), oldTime, oldTime);
    writeJsonl(t1, [
      { step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: '<USER_REQUEST>\nHop 1 original prompt\n</USER_REQUEST>' },
      { step_index: 1, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: '<USER_REQUEST>\nBrand new post-stage instruction\n</USER_REQUEST>' },
      { step_index: 2, type: 'PLANNER_RESPONSE', model: 'gemini-4-neon-high', input_tokens: 55000, cache_read_tokens: 300000 },
    ]);
    const rebuilt = core.buildFreshChainSeed(c1);
    assert.equal(rebuilt.reused, false);
    assert.ok(rebuilt.seed.includes('Brand new post-stage instruction'));
    if (prevApp === undefined) delete process.env.ANTIGRAVITY_APP_DATA_DIR; else process.env.ANTIGRAVITY_APP_DATA_DIR = prevApp;
  } finally {
    rmSync(td, { recursive: true, force: true });
  }
});

test('live Sidecar HTTP server with real sidecar_sdk (status, ETag, config, artifact security, chain-seed)', async () => {
  const loaderPath = join(homedir(), '.gemini', 'antigravity', 'lib', 'node_modules', 'sidecar_sdk', 'register_loader.js');
  if (!existsSync(loaderPath)) {
    return; // Skip live sidecar_sdk boot only on CI hosts without Antigravity installed
  }
  const td = mkdtempSync(join(tmpdir(), 'ch-sidecar-'));
  const port = await getFreePort();
  const token = 'test-sidecar-token-123';
  const appDir = join(td, 'app');
  const dataDir = join(appDir, 'plugin_data', 'context-handoff');
  mkdirSync(dataDir, { recursive: true });

  const cid = '33333333-3333-3333-3333-333333333333';
  const bdir = join(appDir, 'brain', cid);
  writeJsonl(join(bdir, '.system_generated', 'logs', 'transcript.jsonl'), [
    { step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: '<USER_REQUEST>\nLive sidecar session\n</USER_REQUEST>' },
    { step_index: 1, type: 'PLANNER_RESPONSE', model: 'gemini-4-neon-high', input_tokens: 12000, cache_read_tokens: 140000, output_tokens: 300 },
  ]);
  writeFileSync(join(bdir, 'handoff-latest.md'), VALID_DRAFT, 'utf-8');

  // Also add a subagent session to verify chain-seed rejects subagents
  const subCid = '44444444-4444-4444-4444-444444444444';
  writeJsonl(join(appDir, 'brain', subCid, '.system_generated', 'logs', 'transcript.jsonl'), [
    { step_index: 0, type: 'SYSTEM_MESSAGE', source: 'SYSTEM', content: 'Subagent brief' },
    { step_index: 1, type: 'PLANNER_RESPONSE', model: 'gemini-4-neon-high', input_tokens: 10000, cache_read_tokens: 0 },
  ]);

  const env = cleanEnv({
    PLUGIN_ROOT: REPO_ROOT,
    PLUGIN_DATA: dataDir,
    ANTIGRAVITY_APP_DATA_DIR: appDir,
    ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:9',
    ANTIGRAVITY_CSRF_TOKEN: 'dummy',
    ANTIGRAVITY_SIDECAR_WEB_PORT: String(port),
    ANTIGRAVITY_SIDECAR_UI_TOKEN: token,
  });

  const proc = spawn(
    process.execPath,
    ['--import', pathToFileURL(loaderPath).href, join(REPO_ROOT, 'sidecars', 'monitor', 'main.mjs')],
    { env, stdio: ['ignore', 'pipe', 'pipe'] },
  );

  try {
    await new Promise((res, rej) => {
      const timer = setTimeout(() => rej(new Error('Sidecar failed to start within 5s')), 5000);
      proc.stdout.on('data', (chunk) => {
        if (chunk.toString('utf-8').includes('listening on')) {
          clearTimeout(timer);
          res();
        }
      });
      proc.on('exit', (code) => {
        clearTimeout(timer);
        rej(new Error(`Sidecar exited early with code ${code}`));
      });
    });

    const base = `http://127.0.0.1:${port}`;
    const headers = { 'x-sidecar-token': token };

    // Static pages + /preload.js
    const htmlRes = await fetch(`${base}/`);
    assert.equal(htmlRes.status, 200);
    assert.ok((await htmlRes.text()).includes('src="/preload.js"'));
    assert.equal((await fetch(`${base}/preload.js`)).status, 200);
    assert.equal((await fetch(`${base}/app.js`)).status, 200);

    // Status + ETag caching + trajectory series + clean title
    const s1 = await (await fetch(`${base}/api/status?conversationId=${cid}`, { headers })).json();
    assert.equal(s1.active.conversationId, cid);
    assert.equal(s1.active.latestTokens, 152000);
    assert.ok(Array.isArray(s1.active.trajectory?.points));
    assert.ok(s1.active.handoffFiles[0].uri.startsWith('file:///'));
    const s2 = await (await fetch(`${base}/api/status?conversationId=${cid}&etag=${s1.etag}`, { headers })).json();
    assert.equal(s2.unchanged, true);

    // Save config persists to PLUGIN_DATA/config.json
    const cRes = await fetch(`${base}/api/config`, {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ softTokens: 280000, firmTokens: 430000, minGrowthAfterReset: 30000, conversationId: cid }),
    });
    const cData = await cRes.json();
    assert.equal(cData.config.softTokens, 280000);
    assert.equal(cData.config.minGrowthAfterReset, 30000);

    // Artifact read & traversal block
    const artOk = await (await fetch(`${base}/api/artifact?conversationId=${cid}&fileName=handoff-latest.md`, { headers })).json();
    assert.ok(artOk.content.includes('Node ESM + Sidecar v2.0'));
    const artBad = await fetch(`${base}/api/artifact?conversationId=${cid}&fileName=../secret.txt`, { headers });
    assert.equal(artBad.status, 404);

    // Chain seed succeeds for top-level, rejects subagent
    const seedOk = await (
      await fetch(`${base}/api/chain-seed`, {
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({ conversationId: cid }),
      })
    ).json();
    assert.equal(seedOk.hasModelHandoff, true);
    assert.ok(seedOk.seed.includes('Live sidecar session'));

    const seedSub = await fetch(`${base}/api/chain-seed`, {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ conversationId: subCid }),
    });
    assert.equal(seedSub.status, 400);

    // Portable context snapshot: default-off draft, opt-in draft, and traversal block
    const snapDef = await (
      await fetch(`${base}/api/context-snapshot`, {
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({ conversationId: cid }),
      })
    ).json();
    assert.equal(snapDef.hasFreshDraft, true);
    assert.equal(snapDef.includedDraft, false);
    assert.ok(snapDef.markdown.startsWith('# Session Context'));
    assert.ok(snapDef.markdown.includes('Live sidecar session'));
    assert.ok(!snapDef.markdown.includes('<!-- handoff-lineage'));

    const snapDraft = await (
      await fetch(`${base}/api/context-snapshot`, {
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({ conversationId: cid, include: { summary: true } }),
      })
    ).json();
    assert.equal(snapDraft.includedDraft, true);
    assert.ok(snapDraft.markdown.includes('## Summary (8-Section Draft)'));

    const snapBad = await fetch(`${base}/api/context-snapshot`, {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ conversationId: '../escape' }),
    });
    assert.equal(snapBad.status, 400);
  } finally {
    proc.kill();
    rmSync(td, { recursive: true, force: true });
  }
});

test('v2.16.0 parity: step-based draft freshness, hybrid skill bodies, archive path, MRU files, clean lastReply/userMessages', async () => {
  const core = await import(pathToFileURL(join(REPO_ROOT, 'scripts', 'handoff_core.mjs')).href);
  const td = mkdtempSync(join(tmpdir(), 'ch-v216-'));
  try {
    const cid = 'conv-v216-parity';
    const bdir = join(td, 'brain', cid);
    const logsDir = join(bdir, '.system_generated', 'logs');
    mkdirSync(logsDir, { recursive: true });

    // Create two skills: one from an earlier hop (lineage), one read in this hop
    const oldSkillDir = join(td, 'skills', 'old-skill');
    const curSkillDir = join(td, 'skills', 'cur-skill');
    mkdirSync(oldSkillDir, { recursive: true });
    mkdirSync(curSkillDir, { recursive: true });
    const oldSkillPath = join(oldSkillDir, 'SKILL.md');
    const curSkillPath = join(curSkillDir, 'SKILL.md');
    writeFileSync(oldSkillPath, '# Old Skill\nOLD_SKILL_SECRET_BODY', 'utf-8');
    writeFileSync(curSkillPath, '# Current Skill\nCUR_SKILL_ACTIVE_BODY', 'utf-8');

    const lineagePath = join(bdir, 'handoff-lineage.json');
    writeFileSync(
      lineagePath,
      JSON.stringify({
        handoffNum: 1,
        rootConversationId: 'root-000',
        userMessages: [{ step: 0, text: 'Original user goal from hop 1' }],
        skillsLoaded: [['old-skill', oldSkillPath]],
      }),
      'utf-8',
    );

    const tp = join(logsDir, 'transcript.jsonl');
    const entries = [
      { type: 'USER_INPUT', source: 'USER_EXPLICIT', step_index: 0, content: `<!-- handoff-lineage: ${lineagePath} -->\nContinuing.` },
      { type: 'USER_INPUT', source: 'USER_EXPLICIT', step_index: 1, content: 'Implement feature X cleanly' },
      {
        type: 'PLANNER_RESPONSE',
        step_index: 2,
        model: 'MODEL_GEMINI_PRO',
        input_tokens: 10000,
        cache_read_tokens: 20000,
        content: 'Real answer before handoff started.',
        tool_calls: [
          { name: 'read_file', args: { Path: JSON.stringify(curSkillPath) } },
          { name: 'read_file', args: { Path: JSON.stringify('/repo/a.js') } },
          { name: 'read_file', args: { Path: JSON.stringify('/repo/b.js') } },
          { name: 'edit_file', args: { Path: JSON.stringify('/repo/a.js') } },
          { name: 'edit_file', args: { Path: JSON.stringify('/repo/c.js') } },
          { name: 'edit_file', args: { Path: JSON.stringify('/repo/a.js') } },
        ],
      },
      { type: 'USER_INPUT', source: 'USER_EXPLICIT', step_index: 3, content: 'Please run the `handoff` skill with `--for-compact` to stage a draft.' },
      {
        type: 'PLANNER_RESPONSE',
        step_index: 4,
        content: 'Staging handoff meta-chatter that should NOT overwrite lastReply.',
        tool_calls: [{ name: 'read_file', args: { Path: JSON.stringify('/plugins/context-handoff/skills/handoff/SKILL.md') } }],
      },
      { type: 'USER_INPUT', source: 'USER_EXPLICIT', step_index: 5, content: '/compact' },
    ];
    writeFileSync(tp, entries.map((e) => JSON.stringify(e)).join('\n') + '\n', 'utf-8');

    const parsed = core.parseTranscriptFull(tp);
    // 1. Clean userMessages: excludes /compact and Sidecar synthetic handoff prompt
    assert.deepEqual(
      parsed.userMessages.map((m) => m.text),
      ['Original user goal from hop 1', 'Implement feature X cleanly'],
    );
    // 2. Clean lastReply: stops before handoff meta-chatter
    assert.equal(parsed.lastReply, 'Real answer before handoff started.');
    // 3. True MRU for filesEdited + edited files excluded from filesRead
    assert.deepEqual(parsed.filesEdited, ['/repo/c.js', '/repo/a.js']);
    assert.deepEqual(parsed.filesRead, ['/repo/b.js']);

    // 4. Smart hybrid skill carrying + Full archive path even when saveArchive: false
    const block1 = core.formatRecordedBlock(parsed, '', bdir, core.DEFAULT_CONFIG, { saveArchive: true, includeSkillBodies: 'active' });
    const block2 = core.formatRecordedBlock(parsed, '', bdir, core.DEFAULT_CONFIG, { saveArchive: false, includeSkillBodies: 'active' });
    assert.ok(block1.includes('CUR_SKILL_ACTIVE_BODY'), 'active-hop skill body must be inlined');
    assert.ok(block1.includes('does not ask you to start anything'), 'non-triggering guard must be present');
    assert.ok(!block1.includes('OLD_SKILL_SECRET_BODY'), 'earlier-hop skill body must NOT be inlined');
    assert.ok(block1.includes('old-skill'), 'earlier-hop skill path must still be listed');
    assert.ok(block2.includes('Full archive:'), 'chained seed with saveArchive:false must still emit Full archive path');

    // 5. Step-based isDraftFresh: stays fresh across /compact, invalidated by real user prompt or lastCompactedAt
    const latestFile = join(bdir, 'handoff-latest.md');
    writeFileSync(latestFile, 'x'.repeat(300), 'utf-8');
    assert.equal(core.isDraftFresh(bdir, tp, 20 * 60_000, { draftStagedAtStep: 4 }), true, 'draft must remain fresh when only /compact follows');
    assert.equal(
      core.isDraftFresh(bdir, tp, 20 * 60_000, { draftStagedAtStep: 4, lastCompactedAt: Date.now() + 1000 }),
      false,
      'draft must be invalid after compaction consumes it',
    );
    writeFileSync(
      tp,
      entries.concat([{ type: 'USER_INPUT', source: 'USER_EXPLICIT', step_index: 6, content: 'Now do something else' }]).map((e) => JSON.stringify(e)).join('\n') + '\n',
      'utf-8',
    );
    assert.equal(core.isDraftFresh(bdir, tp, 20 * 60_000, { draftStagedAtStep: 4 }), false, 'draft must be invalid once a new real user turn lands');
  } finally {
    rmSync(td, { recursive: true, force: true });
  }
});

test('v2.16.2 prompt quality: unified seed branching, subagent recovery, and lean threshold/stop notices', async () => {
  const core = await import(pathToFileURL(join(REPO_ROOT, 'scripts', 'handoff_core.mjs')).href);
  const td = mkdtempSync(join(tmpdir(), 'ch-prompts-'));
  try {
    const withHandoff = core.buildChainSeedText({
      lineagePath: '/tmp/handoff-lineage.json',
      rootConv: 'root-1111',
      sourceConv: 'src-2222',
      handoffNum: 2,
      nowUtc: '2026-12-03 07:30 UTC',
      curTokens: 320_000,
      archivePath: '/tmp/handoff-2.md',
      recordedBlock: '### Recorded\nok',
      modelHandoff: '## 8. Next step\nRun tests.',
    });
    assert.ok(withHandoff.includes('execute **## 8. Next step** below'), 'handoff seed must point to ## 8. Next step');
    assert.ok(withHandoff.includes('## The Handoff (written by the previous context)'));

    const quickTransfer = core.buildChainSeedText({
      lineagePath: '/tmp/handoff-lineage.json',
      rootConv: 'root-1111',
      sourceConv: 'src-2222',
      handoffNum: 2,
      nowUtc: '2026-12-03 07:30 UTC',
      curTokens: 320_000,
      archivePath: '/tmp/handoff-2.md',
      recordedBlock: '### Recorded\nok',
      modelHandoff: '',
    });
    assert.ok(!quickTransfer.includes('execute **## 8. Next step**'), 'quick transfer must NOT reference a nonexistent Next step section');
    assert.ok(quickTransfer.includes('quick transfer — no AI summary was written'), 'quick transfer must explain how to reconstruct active state');

    const bdir = join(td, 'brain', 'sub-conv');
    const logDir = join(bdir, '.system_generated', 'logs');
    mkdirSync(logDir, { recursive: true });
    const tp = join(logDir, 'transcript.jsonl');
    writeFileSync(
      tp,
      [
        { type: 'USER_INPUT', source: 'USER_EXPLICIT', step_index: 0, content: 'Audit foo.js' },
        { type: 'PLANNER_RESPONSE', step_index: 1, input_tokens: 1000, cache_read_tokens: 150000, content: 'Inspecting.' },
        { type: 'CHECKPOINT', step_index: 2, tokens_before: 151000 },
      ]
        .map((e) => JSON.stringify(e))
        .join('\n') + '\n',
      'utf-8',
    );
    const subState = { compactions: 0, lastTokens: 151000, lastCheckpointStep: -1 };
    const subRec = core.buildCompactionRecovery({
      convId: 'sub-conv',
      transcriptPath: tp,
      artifactDir: bdir,
      cwd: td,
      model: 'gemini',
      isSub: true,
      state: subState,
      metrics: { latestTokens: 151000, latestStepIndex: 2, latestCheckpointStep: 2, checkpointTokensBefore: 151000 },
      cfg: core.DEFAULT_CONFIG,
      via: 'PreInvocation',
      checkpointTriggered: true,
      autoContinue: false,
    });
    assert.ok(subRec.injectedMsg.includes('report back to your parent agent'), 'subagent recovery must use subagent directive');
    assert.ok(!subRec.injectedMsg.includes('inline status banner is already displayed to the user'), 'subagent recovery must not mention user-facing UI banner');
    assert.ok(subRec.injectedMsg.includes('**Precedence:**'), 'compaction recovery must declare explicit precedence');
    assert.ok(subRec.injectedMsg.includes('Read on demand, not speculatively'), 'recorded block must include read-on-demand guidance');
    assert.ok(subRec.injectedMsg.includes('do not repeat this'), 'lastReply heading must guard against repeating prior reply');
  } finally {
    rmSync(td, { recursive: true, force: true });
  }
});

test('Copy context: pure portable markdown, zero disk writes, default-off fresh draft, and /api/context-snapshot', async () => {
  const core = await import(pathToFileURL(join(REPO_ROOT, 'scripts', 'handoff_core.mjs')).href);
  const td = mkdtempSync(join(tmpdir(), 'ch-copy-snap-'));
  const prevAppData = process.env.ANTIGRAVITY_APP_DATA_DIR;
  try {
    process.env.ANTIGRAVITY_APP_DATA_DIR = td;
    const convId = 'copy-conv-1';
    const bdir = join(td, 'brain', convId);
    const logDir = join(bdir, '.system_generated', 'logs');
    mkdirSync(logDir, { recursive: true });
    const tp = join(logDir, 'transcript.jsonl');
    writeFileSync(
      tp,
      [
        { type: 'USER_INPUT', source: 'USER_EXPLICIT', step_index: 0, content: 'Refactor auth middleware cleanly.' },
        {
          type: 'PLANNER_RESPONSE',
          step_index: 1,
          model: 'gemini-3-pro',
          input_tokens: 2000,
          cache_read_tokens: 18000,
          tool_calls: [
            { name: 'read_file', args: { Path: '/repo/src/auth.js' } },
            { name: 'edit_file', args: { Path: '/repo/src/auth.js' } },
            { name: 'run_command', args: { CommandLine: 'npm test', toolSummary: 'Run unit tests' } },
          ],
          content: 'Refactored auth middleware and verified unit tests.',
        },
        { type: 'TOOL_RESULT', step_index: 2, name: 'run_command', output: 'Command exited with code 0' },
      ]
        .map((e) => JSON.stringify(e))
        .join('\n') + '\n',
      'utf-8',
    );
    writeFileSync(join(bdir, 'handoff-latest.md'), VALID_DRAFT, 'utf-8');

    // Default call: summary is default-off even when a fresh draft exists
    const defSnap = core.buildContextSnapshot(convId, { cwd: '' });
    assert.equal(defSnap.hasFreshDraft, true);
    assert.equal(defSnap.includedDraft, false);
    assert.ok(defSnap.markdown.startsWith('# Session Context'));
    assert.ok(defSnap.markdown.includes('## User Messages'));
    assert.ok(defSnap.markdown.includes('Refactor auth middleware cleanly.'));
    assert.ok(defSnap.markdown.includes('## Files Touched'));
    assert.ok(defSnap.markdown.includes('/repo/src/auth.js'));
    assert.ok(defSnap.markdown.includes('## Recent Commands'));
    assert.ok(defSnap.markdown.includes('npm test'));
    assert.ok(!defSnap.markdown.includes('## Summary (8-Section Draft)'));
    // Pure portable markdown: zero Antigravity-internal wrappers
    assert.ok(!defSnap.markdown.includes('<!-- handoff-lineage'));
    assert.ok(!defSnap.markdown.includes('Auto-continue immediately'));
    assert.ok(!defSnap.markdown.includes('Archived at:'));
    assert.ok(!defSnap.markdown.includes('How to read this deterministic record'));
    assert.ok(!defSnap.markdown.includes('Full Transcript Chain'));
    // Zero disk side-effects
    assert.equal(existsSync(join(bdir, 'handoff-lineage.json')), false);
    assert.equal(existsSync(join(bdir, 'handoff-1.md')), false);
    assert.equal(existsSync(join(bdir, 'handoff-chain-seed.md')), false);
    assert.equal(existsSync(join(bdir, 'handoff-messages.md')), false);

    // Explicit opt-in of fresh 8-section draft + selective exclusions
    const withDraft = core.buildContextSnapshot(convId, {
      cwd: '',
      include: { messages: false, files: true, git: false, skills: false, commands: false, summary: true },
    });
    assert.equal(withDraft.includedDraft, true);
    assert.ok(withDraft.markdown.includes('## Summary (8-Section Draft)'));
    assert.ok(withDraft.markdown.includes('Node ESM + Sidecar v2.0'));
    assert.ok(!withDraft.markdown.includes('## User Messages'));
    assert.ok(!withDraft.markdown.includes('## Recent Commands'));
    assert.ok(withDraft.markdown.includes('## Files Touched'));

    // Invalid conversationId is rejected
    assert.throws(() => core.buildContextSnapshot('../escape'), /Invalid conversationId/);
  } finally {
    if (prevAppData === undefined) delete process.env.ANTIGRAVITY_APP_DATA_DIR;
    else process.env.ANTIGRAVITY_APP_DATA_DIR = prevAppData;
    rmSync(td, { recursive: true, force: true });
  }
});
