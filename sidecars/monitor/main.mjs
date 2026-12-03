/**
 * Native Antigravity Sidecar backend for Context Handoff.
 *
 * Uses Antigravity's built-in `sidecar_sdk` (bundled with `agy-node`) and shares
 * the exact same `handoff_core.mjs` module as the lifecycle hooks.
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, realpathSync, statSync, unlinkSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Response, SidecarApp } from 'sidecar_sdk';
import * as core from '../../scripts/handoff_core.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ALLOWED_EXACT = new Set([
  'handoff-latest.md',
  'handoff-messages.md',
  'handoff-chain-seed.md',
  'handoff-draft.md',
]);

// Real conversation titles + live run state from Antigravity's ConversationService.
// The sidecar runs unsandboxed, so it can reach the language server directly
// (annotations.title, state.summary, state.runState, metadata.projectId).
const convIndex = new Map(); // convId -> { title, runState, projectId }
let convIndexAt = 0;
let convIndexInflight = null;
const INDEX_TTL_MS = 2000;

async function lsCall(method, body) {
  const addr = process.env.ANTIGRAVITY_LS_ADDRESS;
  const csrf = process.env.ANTIGRAVITY_CSRF_TOKEN;
  if (!addr || !csrf) return null;
  try {
    const res = await fetch(`http://${addr}/product.v1.ConversationService/${method}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Connect-Protocol-Version': '1',
        'x-antigravity-csrf-token': csrf,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(2500),
    });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

function indexEntryFrom(conv) {
  const titleRaw = String(conv?.annotations?.title || '').trim();
  const summaryRaw = String(conv?.state?.summary || '').trim();
  // Auto summaries can be placeholder junk like "<context>"; only trust human-looking text.
  const summary = summaryRaw && !/^<[^>]+>$/.test(summaryRaw) ? summaryRaw : '';
  const state = String(conv?.state?.runState || '');
  return {
    title: titleRaw || (summary ? core.clipAtWord(summary, 64) : ''),
    runState: state.replace(/^RUN_STATE_/, '').toLowerCase(), // idle | running | cancelling
    projectId: String(conv?.metadata?.projectId || ''),
    archived: Boolean(conv?.annotations?.archived),
    conversationGroupId: String(conv?.annotations?.conversationGroupId || ''),
    fetchedAt: Date.now(),
  };
}

async function refreshConvIndex() {
  if (Date.now() - convIndexAt < INDEX_TTL_MS) return;
  if (convIndexInflight) return convIndexInflight;
  convIndexInflight = (async () => {
    const list = await lsCall('ListConversations', { pageSize: 100, includeArchived: true });
    if (list?.conversations) {
      for (const c of list.conversations) {
        if (c?.id) convIndex.set(c.id, indexEntryFrom(c));
      }
      convIndexAt = Date.now();
    }
  })().finally(() => {
    convIndexInflight = null;
  });
  return convIndexInflight;
}

function resolveChainHops(sessions, anchorId) {
  const byId = new Map(sessions.map((s) => [s.conversationId, s]));
  const parent = new Map(sessions.map((s) => [s.conversationId, s.conversationId]));
  const find = (id) => {
    let cur = id;
    while (parent.get(cur) !== cur) {
      parent.set(cur, parent.get(parent.get(cur)));
      cur = parent.get(cur);
    }
    return cur;
  };
  const union = (a, b) => {
    if (!a || !b || !parent.has(a) || !parent.has(b)) return;
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent.set(rb, ra);
  };
  const byGroup = new Map();
  for (const s of sessions) {
    if (s.conversationGroupId) {
      if (byGroup.has(s.conversationGroupId)) union(byGroup.get(s.conversationGroupId), s.conversationId);
      else byGroup.set(s.conversationGroupId, s.conversationId);
    }
    if (s.rootConversationId && byId.has(s.rootConversationId)) union(s.rootConversationId, s.conversationId);
    if (s.sourceConversationId && byId.has(s.sourceConversationId)) union(s.sourceConversationId, s.conversationId);
  }
  const anchorRoot = anchorId && parent.has(anchorId) ? find(anchorId) : '';
  return sessions
    .filter((s) => !anchorRoot || find(s.conversationId) === anchorRoot)
    .sort((a, b) => {
      if (Boolean(a.archived) !== Boolean(b.archived)) return a.archived ? 1 : -1;
      const ha = Number(a.handoffNum || 0);
      const hb = Number(b.handoffNum || 0);
      if (ha !== hb) return hb - ha;
      return Number(b.updatedEpoch || 0) - Number(a.updatedEpoch || 0);
    });
}

async function enrichWithConversationInfo(snapshot) {
  await refreshConvIndex();
  const ids = [snapshot.active?.conversationId, ...(snapshot.sessions || []).map((s) => s.conversationId)].filter(Boolean);
  const now = Date.now();
  // Conversations missing from top-100 (or stale while previously running) get a direct lookup
  for (const id of new Set(ids)) {
    const existing = convIndex.get(id);
    const stale = !existing || (now - (existing.fetchedAt || 0) > INDEX_TTL_MS * 3);
    if (stale) {
      const conv = await lsCall('GetConversation', { conversationId: id });
      const c = conv?.conversation || conv;
      if (c?.id) convIndex.set(id, indexEntryFrom(c));
    }
  }
  const apply = (s) => {
    if (!s) return;
    const info = convIndex.get(s.conversationId);
    if (info) {
      if (info.title) s.title = info.title;
      s.runState = info.runState || 'idle';
      s.projectId = info.projectId || '';
      s.archived = Boolean(info.archived);
      s.conversationGroupId = info.conversationGroupId || '';
    } else {
      s.runState = 'unknown';
      s.archived = false;
      s.conversationGroupId = '';
    }
  };
  apply(snapshot.active);
  (snapshot.sessions || []).forEach(apply);

  // Attach chain-wide archives so the Archives tab shows every saved handoff across the chain
  if (snapshot.active) {
    const hops = resolveChainHops(snapshot.sessions || [], snapshot.active.conversationId);
    const chainArchives = [];
    for (const h of hops) {
      const files = core.listHandoffFilesForConv(h.conversationId);
      if (files.length) {
        chainArchives.push({
          conversationId: h.conversationId,
          hopLabel: Number(h.handoffNum || 0) > 0 ? `Handoff #${h.handoffNum}` : 'Original',
          isCurrent: h.conversationId === snapshot.active.conversationId,
          files,
        });
      }
    }
    snapshot.active.chainArchives = chainArchives;
  }
  return snapshot;
}

function safeArtifactPath(convId, fileName) {
  if (!convId || /[/\\]|\.\./.test(convId)) return null;
  if (!fileName || /[/\\]|\.\./.test(fileName)) return null;
  if (!ALLOWED_EXACT.has(fileName) && !core.HANDOFF_ARCHIVE_RE.test(fileName)) return null;
  const brainDir = resolve(core.resolveAppDataDir(), 'brain', convId);
  const target = resolve(brainDir, fileName);
  const rel = relative(brainDir, target);
  if (rel.startsWith('..') || rel.includes('..') || !existsSync(target)) return null;
  try {
    const realBrain = realpathSync(brainDir);
    const realTarget = realpathSync(target);
    if (relative(realBrain, realTarget).startsWith('..')) return null;
  } catch {
    return null;
  }
  return target;
}

function computeEtag(snapshot) {
  const act = snapshot.active;
  const sig = JSON.stringify({
    active: act
      ? [
          act.conversationId,
          act.title,
          act.latestTokens,
          act.latestCached,
          act.latestInput,
          act.pacePerStep,
          act.stage,
          act.compactions,
          act.lastStepIndex,
          act.softTokens,
          act.firmTokens,
          act.runState,
          act.hasLatestHandoff ? 1 : 0,
          act.handoffRedirect?.targetId || '',
          act.pendingChain?.createdAt || 0,
          act.trajectory?.points?.length || 0,
          (act.handoffFiles || []).map((f) => `${f.name}:${f.bytes}:${f.updatedAt}`),
          (act.chainArchives || []).map((g) => `${g.conversationId}:${g.files.map((f) => `${f.name}:${f.bytes}`).join(',')}`),
        ]
      : null,
    sessions: (snapshot.sessions || []).map(
      (s) => `${s.conversationId}:${s.title}:${s.runState}:${s.archived ? 1 : 0}:${s.conversationGroupId || ''}:${s.rootConversationId || ''}:${s.handoffNum || 0}:${s.latestTokens}:${s.stage}`,
    ),
    events: (snapshot.recentEvents || []).slice(0, 12).map((e) => `${e.ts}:${e.event}`),
    config: snapshot.config,
  });
  return createHash('sha256').update(sig).digest('hex').slice(0, 24);
}

export function createMonitorHandlers() {
  return {
    async getStatus(data = {}) {
      const convId = String(data.conversationId || '').trim() || null;
      const includeSubagents = data.includeSubagents === '1' || data.includeSubagents === true;
      const snapshot = await enrichWithConversationInfo(core.buildStatusSnapshot({ conversationId: convId, includeSubagents }));
      const etag = computeEtag(snapshot);
      if (data.etag && String(data.etag) === etag) {
        return { unchanged: true, etag };
      }
      return { ...snapshot, etag };
    },

    async saveConfig(data = {}) {
      core.saveUserConfig(data);
      const convId = String(data.conversationId || '').trim() || null;
      const snapshot = await enrichWithConversationInfo(core.buildStatusSnapshot({ conversationId: convId }));
      return { ...snapshot, etag: computeEtag(snapshot) };
    },

    readArtifact(data = {}) {
      const convId = String(data.conversationId || '').trim();
      const fileName = String(data.fileName || '').trim();
      const target = safeArtifactPath(convId, fileName);
      if (!target || !statSync(target).isFile()) {
        return new Response(JSON.stringify({ error: `Artifact not found or not permitted: ${fileName}` }), {
          status: 404,
          contentType: 'application/json',
        });
      }
      const raw = readFileSync(target, 'utf-8');
      const truncated = raw.length > 200_000;
      return {
        fileName,
        path: target,
        chars: raw.length,
        truncated,
        content: truncated ? `${raw.slice(0, 200_000)}\n\n...[truncated at 200 KB]` : raw,
      };
    },

    buildChainSeed(data = {}) {
      const convId = String(data.conversationId || '').trim();
      const cwd = String(data.cwd || '').trim();
      const include = data.include && typeof data.include === 'object' ? data.include : {};
      try {
        return core.buildFreshChainSeed(convId, { cwd, include });
      } catch (err) {
        return new Response(JSON.stringify({ error: err.message }), {
          status: 400,
          contentType: 'application/json',
        });
      }
    },

    async searchChain(data = {}) {
      const convId = String(data.conversationId || '').trim() || null;
      const query = String(data.q || '').trim();
      const includeSubagents = data.includeSubagents !== '0' && data.includeSubagents !== false;
      const caseSensitive = data.caseSensitive === '1' || data.caseSensitive === true;
      const snapshot = await enrichWithConversationInfo(
        core.buildStatusSnapshot({ conversationId: convId, maxSessions: 30 }),
      );
      const sessions = snapshot.sessions || [];
      const byId = new Map(sessions.map((s) => [s.conversationId, s]));
      const parent = new Map(sessions.map((s) => [s.conversationId, s.conversationId]));
      const find = (id) => {
        let cur = id;
        while (parent.get(cur) !== cur) {
          parent.set(cur, parent.get(parent.get(cur)));
          cur = parent.get(cur);
        }
        return cur;
      };
      const union = (a, b) => {
        if (!a || !b || !parent.has(a) || !parent.has(b)) return;
        const ra = find(a);
        const rb = find(b);
        if (ra !== rb) parent.set(rb, ra);
      };
      const byGroup = new Map();
      for (const s of sessions) {
        if (s.conversationGroupId) {
          if (byGroup.has(s.conversationGroupId)) union(byGroup.get(s.conversationGroupId), s.conversationId);
          else byGroup.set(s.conversationGroupId, s.conversationId);
        }
        if (s.rootConversationId && byId.has(s.rootConversationId)) union(s.rootConversationId, s.conversationId);
        if (s.sourceConversationId && byId.has(s.sourceConversationId)) union(s.sourceConversationId, s.conversationId);
      }
      const anchor = convId || snapshot.active?.conversationId || sessions[0]?.conversationId || '';
      const anchorRoot = anchor && parent.has(anchor) ? find(anchor) : '';
      const hops = sessions
        .filter((s) => !anchorRoot || find(s.conversationId) === anchorRoot)
        .sort((a, b) => {
          if (Boolean(a.archived) !== Boolean(b.archived)) return a.archived ? 1 : -1;
          const ha = Number(a.handoffNum || 0);
          const hb = Number(b.handoffNum || 0);
          if (ha !== hb) return hb - ha;
          return Number(b.updatedEpoch || 0) - Number(a.updatedEpoch || 0);
        });
      return core.searchChainTranscripts(hops, { query, includeSubagents, caseSensitive });
    },

    async groupChain(data = {}) {
      const sourceId = String(data.sourceId || '').trim();
      const targetId = String(data.targetId || '').trim();
      const rootId = String(data.rootId || '').trim();
      if (!sourceId || !targetId) return { ok: false };
      try {
        const cfg = core.loadConfig();
        const src = await lsCall('GetConversation', { conversationId: sourceId });
        const conv = src?.conversation || src || {};
        const existing = conv?.annotations?.conversationGroupId || '';
        const srcTitle = String(conv?.annotations?.title || '').trim();
        const groupId = existing || `handoff-${String(rootId || sourceId).slice(0, 12)}`;
        const srcAnn = cfg.archiveSourceOnHandoff
          ? { conversationGroupId: groupId, archived: true }
          : { conversationGroupId: groupId };
        const tgtAnn = srcTitle
          ? { conversationGroupId: groupId, title: srcTitle }
          : { conversationGroupId: groupId };
        await Promise.allSettled([
          lsCall('UpdateConversation', { conversationId: sourceId, annotations: srcAnn }),
          lsCall('UpdateConversation', { conversationId: targetId, annotations: tgtAnn }),
        ]);
        // Clear pending-chain marker if this transfer fulfilled an exit-4 queue
        try {
          const pp = join(core.resolveAppDataDir(), 'brain', sourceId, 'handoff-pending-chain.json');
          if (existsSync(pp)) unlinkSync(pp);
        } catch {
          // ignore
        }
        core.logTelemetry({
          event: 'chained_handoff_created',
          sourceConversationId: sourceId,
          rootConversationId: rootId || sourceId,
          newConversationId: targetId,
          groupId,
          sourceArchived: Boolean(cfg.archiveSourceOnHandoff),
          handoffNum: Number(data.handoffNum || 1),
          model: String(data.model || ''),
          tokensAtHandoff: Number(data.curTokens || 0),
          archivePath: String(data.archivePath || ''),
        });
        convIndexAt = 0;
        return { ok: true, groupId, archived: Boolean(cfg.archiveSourceOnHandoff) };
      } catch {
        return { ok: false };
      }
    },
  };
}

function startSidecar() {
  const app = new SidecarApp();
  const handlers = createMonitorHandlers();

  const serveFile = (name, contentType) => () =>
    new Response(readFileSync(join(__dirname, name), 'utf-8'), {
      contentType,
      headers: { 'Cache-Control': 'no-store' },
    });

  app.page('/', serveFile('index.html', 'text/html; charset=utf-8'));
  app.page('/styles.css', serveFile('styles.css', 'text/css; charset=utf-8'));
  app.page('/app.js', serveFile('app.js', 'application/javascript; charset=utf-8'));

  app.api('/api/status', (data) => handlers.getStatus(data), 'GET');
  app.api('/api/config', (data) => handlers.saveConfig(data), 'POST');
  app.api('/api/artifact', (data) => handlers.readArtifact(data), 'GET');
  app.api('/api/chain-seed', (data) => handlers.buildChainSeed(data), 'POST');
  app.api('/api/group-chain', (data) => handlers.groupChain(data), 'POST');
  app.api('/api/search', (data) => handlers.searchChain(data), 'GET');

  app.run();
}

if (import.meta.url === `file://${process.argv[1]?.replace(/\\/g, '/')}` || process.argv[1]?.endsWith('main.mjs')) {
  startSidecar();
}
