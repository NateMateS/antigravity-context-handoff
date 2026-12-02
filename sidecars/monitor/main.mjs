/**
 * Native Antigravity Sidecar backend for Context Handoff.
 *
 * Uses Antigravity's built-in `sidecar_sdk` (bundled with `agy-node`) and shares
 * the exact same `handoff_core.mjs` module as the lifecycle hooks.
 */
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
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

// Non-blocking conversation title lookup via agentapi (same pattern as Antigravity's swarm_board)
const titleCache = new Map(); // convId -> string | Promise
function fetchTitleAsync(convId) {
  const exe = process.env.ANTIGRAVITY_AGENTAPI_EXE;
  if (!exe && !process.env.ANTIGRAVITY_LS_ADDRESS) return Promise.resolve('');
  const file = exe || 'agentapi';
  const args = [...(exe ? ['agentapi'] : []), 'get-conversation-metadata', convId];
  return new Promise((res) => {
    execFile(file, args, { encoding: 'utf-8', timeout: 4000 }, (err, stdout) => {
      if (err) return res('');
      try {
        const md = JSON.parse(stdout || '{}');
        const ev = md?.response?.conversationMetadata || md?.response?.conversation_metadata || md;
        const meta = ev?.metadata || md?.metadata || md?.conversation || md;
        const t = String(meta?.title || meta?.summary || meta?.name || '').trim();
        res(t);
      } catch {
        res('');
      }
    });
  });
}

function resolveRealTitle(convId, fallback) {
  if (!convId) return fallback;
  const cached = titleCache.get(convId);
  if (typeof cached === 'string') return cached || fallback;
  if (!cached) {
    titleCache.set(
      convId,
      fetchTitleAsync(convId).then((t) => {
        titleCache.set(convId, t || '');
      }),
    );
  }
  return fallback;
}

function enrichTitles(snapshot) {
  if (snapshot.active) {
    snapshot.active.title = resolveRealTitle(snapshot.active.conversationId, snapshot.active.title);
  }
  for (const s of snapshot.sessions || []) {
    s.title = resolveRealTitle(s.conversationId, s.title);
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
          act.trajectory?.points?.length || 0,
          (act.handoffFiles || []).map((f) => `${f.name}:${f.bytes}:${f.updatedAt}`),
        ]
      : null,
    sessions: (snapshot.sessions || []).map((s) => `${s.conversationId}:${s.title}:${s.latestTokens}:${s.stage}`),
    events: (snapshot.recentEvents || []).slice(0, 12).map((e) => `${e.ts}:${e.event}`),
    config: snapshot.config,
  });
  return createHash('sha256').update(sig).digest('hex').slice(0, 24);
}

export function createMonitorHandlers() {
  return {
    getStatus(data = {}) {
      const convId = String(data.conversationId || '').trim() || null;
      const includeSubagents = data.includeSubagents === '1' || data.includeSubagents === true;
      const snapshot = enrichTitles(core.buildStatusSnapshot({ conversationId: convId, includeSubagents }));
      const etag = computeEtag(snapshot);
      if (data.etag && String(data.etag) === etag) {
        return { unchanged: true, etag };
      }
      return { ...snapshot, etag };
    },

    saveConfig(data = {}) {
      core.saveUserConfig(data);
      const convId = String(data.conversationId || '').trim() || null;
      const snapshot = enrichTitles(core.buildStatusSnapshot({ conversationId: convId }));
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
      try {
        return core.buildFreshChainSeed(convId, { cwd });
      } catch (err) {
        return new Response(JSON.stringify({ error: err.message }), {
          status: 400,
          contentType: 'application/json',
        });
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

  app.run();
}

if (import.meta.url === `file://${process.argv[1]?.replace(/\\/g, '/')}` || process.argv[1]?.endsWith('main.mjs')) {
  startSidecar();
}
