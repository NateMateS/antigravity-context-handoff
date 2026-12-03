/**
 * Dual-mode Antigravity context handoff CLI (Node ESM, zero external dependencies):
 * 1. --for-compact : Validates 8-section handoff, writes handoff-latest.md, handoff-chain-seed.md,
 *    numbered archive handoff-N.md, and lossless multi-hop handoff-lineage.json.
 * 2. Default (chain): Does all of the above, then attempts ConversationService/CreateConversation
 *    (falling back cleanly with exit code 4 if sandbox proxy blocks localhost HTTP).
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import * as core from './handoff_core.mjs';

function parseArgs(argv) {
  const args = {
    handoff: '',
    title: '',
    model: '',
    cwd: process.cwd(),
    conversationId: process.env.ANTIGRAVITY_CONVERSATION_ID || '',
    forCompact: false,
    dryRun: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--handoff' && argv[i + 1]) args.handoff = argv[++i];
    else if (a === '--title' && argv[i + 1]) args.title = argv[++i];
    else if (a === '--model' && argv[i + 1]) args.model = argv[++i];
    else if (a === '--cwd' && argv[i + 1]) args.cwd = argv[++i];
    else if (a === '--conversation-id' && argv[i + 1]) args.conversationId = argv[++i];
    else if (a === '--for-compact') args.forCompact = true;
    else if (a === '--dry-run') args.dryRun = true;
  }
  return args;
}

function nextArchivePath(artifactDir, startNum) {
  mkdirSync(artifactDir, { recursive: true });
  let n = Math.max(1, startNum);
  while (existsSync(join(artifactDir, `handoff-${n}.md`))) n++;
  return { num: n, path: join(artifactDir, `handoff-${n}.md`) };
}

async function callConvService(method, payload) {
  const addr = process.env.ANTIGRAVITY_LS_ADDRESS;
  const csrf = process.env.ANTIGRAVITY_CSRF_TOKEN;
  if (!addr || !csrf) {
    throw new Error('ANTIGRAVITY_LS_ADDRESS / ANTIGRAVITY_CSRF_TOKEN not set in environment.');
  }
  const res = await fetch(`http://${addr}/product.v1.ConversationService/${method}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Connect-Protocol-Version': '1',
      'x-antigravity-csrf-token': csrf,
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(15_000),
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`${method} HTTP ${res.status}: ${text}`);
  }
  return text ? JSON.parse(text) : {};
}

async function createConversation({ title, model, projectId, promptText, tags }) {
  const payload = { title, tags, prompt: [{ text: promptText }] };
  if (projectId) payload.projectId = projectId;
  if (model) payload.model = model;
  return callConvService('CreateConversation', payload);
}

async function groupAndArchiveChain(sourceId, newId, rootId, { archiveSource = true } = {}) {
  if (!sourceId || !newId) return { groupId: '', archived: false };
  try {
    let groupId = '';
    try {
      const src = await callConvService('GetConversation', { conversationId: sourceId });
      groupId = src?.annotations?.conversationGroupId || src?.conversation?.annotations?.conversationGroupId || '';
    } catch {
      // ignore
    }
    if (!groupId) groupId = `handoff-${String(rootId || sourceId).slice(0, 12)}`;
    const srcAnn = archiveSource ? { conversationGroupId: groupId, archived: true } : { conversationGroupId: groupId };
    await Promise.allSettled([
      callConvService('UpdateConversation', { conversationId: sourceId, annotations: srcAnn }),
      callConvService('UpdateConversation', { conversationId: newId, annotations: { conversationGroupId: groupId } }),
    ]);
    return { groupId, archived: Boolean(archiveSource) };
  } catch {
    return { groupId: '', archived: false };
  }
}

async function fetchSourceTitle(sourceId) {
  if (!sourceId) return '';
  try {
    const src = await callConvService('GetConversation', { conversationId: sourceId });
    const conv = src?.conversation || src || {};
    return String(conv?.annotations?.title || '').trim();
  } catch {
    return '';
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.handoff) {
    console.error('ERROR: --handoff <path> is required.');
    return 2;
  }
  const handoffPath = resolve(args.handoff);
  if (!existsSync(handoffPath)) {
    console.error(`ERROR: Handoff draft not found: ${handoffPath}`);
    return 2;
  }

  const modelHandoff = readFileSync(handoffPath, 'utf-8').trim();
  if (modelHandoff.length < 200) {
    console.error(`ERROR: Handoff draft too short (${modelHandoff.length} chars; minimum 200).`);
    return 2;
  }
  const missing = core.validateHandoffSections(modelHandoff);
  if (missing.length) {
    console.error(
      `ERROR: Handoff draft is missing required section heading(s): ${missing.join(', ')}. ` +
        'Include all 8 headings: Goal, Status, Decisions, Outputs, Verification, Open questions, Gotchas, Next step.',
    );
    return 2;
  }

  const convId = args.conversationId;
  if (!convId) {
    console.error('ERROR: ANTIGRAVITY_CONVERSATION_ID is not set (or pass --conversation-id).');
    return 2;
  }

  const artifactDir = join(core.resolveAppDataDir(), 'brain', convId);
  const transcriptPath = join(artifactDir, '.system_generated', 'logs', 'transcript.jsonl');

  if (!args.forCompact && core.isSubagentConversation(convId, transcriptPath) === true) {
    console.error('ERROR: Refusing to chain handoff from inside a subagent conversation.');
    return 3;
  }

  const cfg = core.loadConfig();
  const parsed = core.parseTranscriptFull(transcriptPath, cfg);
  const gitState = core.collectGitState(args.cwd);
  const recordedCompact = core.formatRecordedBlock(parsed, gitState, artifactDir, cfg, {
    saveArchive: true,
    includeSkillBodies: 'active',
  });
  const recordedChain = core.formatRecordedBlock(parsed, gitState, artifactDir, cfg, {
    saveArchive: false,
    includeSkillBodies: 'active',
  });

  const priorNum = Number(parsed.handoffNum || 0);
  const { num: handoffNum, path: archivePath } = nextArchivePath(artifactDir, priorNum + 1);
  const rootConv = parsed.rootConversationId || convId;
  const earlierHandoffs = core.findEarlierHandoffs(artifactDir, parsed.earlierHandoffs);
  if (!earlierHandoffs.includes(archivePath)) earlierHandoffs.push(archivePath);

  const lineagePath = join(artifactDir, 'handoff-lineage.json');
  const lineageData = {
    handoffNum,
    rootConversationId: rootConv,
    sourceConversationId: convId,
    transcriptChain: parsed.transcriptChain.length ? parsed.transcriptChain : [parsed.fullTranscriptPath],
    userMessages: parsed.userMessages,
    skillsLoaded: parsed.skillsLoaded,
    approvedPlan: parsed.approvedPlan || '',
    approvedPlanPath: parsed.approvedPlanPath || '',
    taskList: parsed.taskList || [],
    earlierHandoffs: earlierHandoffs.slice(-6),
    createdAtUtc: new Date().toISOString(),
  };
  writeFileSync(lineagePath, JSON.stringify(lineageData, null, 2) + '\n', 'utf-8');

  const latestPath = join(artifactDir, 'handoff-latest.md');
  writeFileSync(latestPath, `${modelHandoff}\n`, 'utf-8');
  try {
    const st = core.loadState(convId);
    const live = core.readLiveMetrics(transcriptPath, cfg, { needBaseline: false });
    st.draftStagedAtStep = Number(live.latestStepIndex ?? -1);
    st.draftStagedAt = Date.now();
    core.saveStateAtomic(convId, st);
  } catch {
    // ignore state stamp errors
  }

  const nowUtc = new Date().toISOString().replace('T', ' ').slice(0, 16) + ' UTC';
  const curTokens = Number(parsed.latestTokens || 0);
  const targetModel = args.model || parsed.model || 'pro';
  const projectId = process.env.ANTIGRAVITY_PROJECT_ID || '';
  const inheritedTitle = args.title.trim() || (!args.forCompact && !args.dryRun ? await fetchSourceTitle(convId) : '');
  const title = inheritedTitle || `Handoff #${handoffNum} (from ${rootConv.slice(0, 8)})`;

  const makeSeed = (recordedBlock) =>
    `<!-- handoff-lineage: ${lineagePath} -->\n` +
    'This session continues earlier work from a context handoff.\n' +
    `- Root conversation: \`${rootConv}\` | Source: \`${convId}\`\n` +
    `- Handoff #${handoffNum}, written ${nowUtc} at ~${curTokens.toLocaleString('en-US')} tokens (${Math.floor(curTokens / 1000)}k)\n` +
    `- Archived at: \`${archivePath}\`\n\n` +
    'You are the same assistant continuing the same work for the same user. ' +
    'Auto-continue immediately: execute **Next step** below without waiting for the user to revive you ' +
    '(only pause if Next step explicitly says to wait for the user, in which case state briefly where things stand). ' +
    'Do not summarize or expose this internal handoff wrapper.\n\n' +
    `${recordedBlock}\n\n---\n\n## The Handoff (written by the previous context)\n\n${modelHandoff}\n`;

  const archiveSeed = makeSeed(args.forCompact ? recordedCompact : recordedChain);
  const chainSeed = makeSeed(recordedChain);
  writeFileSync(archivePath, archiveSeed, 'utf-8');
  writeFileSync(join(artifactDir, 'handoff-chain-seed.md'), chainSeed, 'utf-8');

  if (args.forCompact || args.dryRun) {
    const mode = args.forCompact ? 'FOR_COMPACT' : 'DRY_RUN';
    core.logTelemetry({
      event: args.forCompact ? 'handoff_prepared_for_compact' : 'handoff_dry_run',
      sourceConversationId: convId,
      handoffNum,
      model: targetModel,
      tokensAtHandoff: curTokens,
      seedChars: archiveSeed.length,
    });
    console.log(`${mode} OK`);
    console.log(`HANDOFF_NUM=${handoffNum}`);
    console.log(`LATEST=${latestPath}`);
    console.log(`ARCHIVE=${archivePath} (${archiveSeed.length.toLocaleString('en-US')} chars)`);
    console.log(`LINEAGE=${lineagePath}`);
    return 0;
  }

  try {
    const resp = await createConversation({
      title,
      model: targetModel,
      projectId,
      promptText: chainSeed,
      tags: ['handoff', `handoff-${handoffNum}`, `root-${rootConv.slice(0, 8)}`],
    });
    const newConv = resp?.conversation?.id || '';
    const { groupId, archived } = await groupAndArchiveChain(convId, newConv, rootConv, {
      archiveSource: Boolean(cfg.archiveSourceOnHandoff),
    });
    if (newConv) {
      try {
        writeFileSync(
          join(artifactDir, 'handoff-redirect.json'),
          JSON.stringify({ targetId: newConv, title, groupId, archived, createdAt: Date.now() }) + '\n',
          'utf-8',
        );
      } catch {
        // ignore
      }
    }
    core.logTelemetry({
      event: 'chained_handoff_created',
      sourceConversationId: convId,
      rootConversationId: rootConv,
      newConversationId: newConv,
      groupId,
      sourceArchived: archived,
      handoffNum,
      model: targetModel,
      tokensAtHandoff: curTokens,
      seedChars: chainSeed.length,
      archivePath,
    });
    console.log(`CREATED_CONVERSATION_ID=${newConv}`);
    if (groupId) console.log(`GROUP_ID=${groupId}`);
    if (archived) console.log(`SOURCE_ARCHIVED=true`);
    console.log(`HANDOFF_NUM=${handoffNum}`);
    console.log(`LINK=[${title}](conversation://${newConv})`);
    console.log(`ARCHIVE=${archivePath}`);
    console.log(`LINEAGE=${lineagePath}`);
    return 0;
  } catch (err) {
    console.log(`HANDOFF_NUM=${handoffNum}`);
    console.log(`LATEST=${latestPath}`);
    console.log(`ARCHIVE=${archivePath}`);
    console.log(`LINEAGE=${lineagePath}`);
    console.error(`ERROR: ${err.message}`);
    if (String(err.message).includes('not allowed for HTTP') || String(err.message).includes('HTTP 403')) {
      try {
        writeFileSync(
          join(artifactDir, 'handoff-pending-chain.json'),
          JSON.stringify({
            sourceId: convId,
            rootId: rootConv,
            title,
            model: targetModel,
            handoffNum,
            archivePath,
            createdAt: Date.now(),
          }) + '\n',
          'utf-8',
        );
      } catch {
        // ignore
      }
      console.error(
        'FALLBACK: Terminal HTTP proxy blocked localhost ConversationService. ' +
          'Queued handoff-pending-chain.json for automatic pickup by the Context Handoff side pane ' +
          '(or click Hand off to new chat / run `/compact` right here).',
      );
    }
    return 4;
  }
}

process.exitCode = await main();
