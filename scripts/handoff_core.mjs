/**
 * Shared O(1) live-metric reader, full transcript/lineage parser, git collector,
 * deterministic record formatter, compaction recovery builder, and mtime-cached
 * session snapshot engine for antigravity-context-handoff.
 *
 * Pure Node.js ESM (stdlib only). Zero external dependencies.
 */
import { execFileSync } from 'node:child_process';
import {
  appendFileSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, extname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

export const PLUGIN_ROOT = resolve(process.env.PLUGIN_ROOT || join(__dirname, '..'));

export function resolveAppDataDir() {
  if (process.env.ANTIGRAVITY_APP_DATA_DIR) {
    return resolve(process.env.ANTIGRAVITY_APP_DATA_DIR);
  }
  for (const envKey of ['PLUGIN_DATA', 'ANTIGRAVITY_EXECUTABLE_DATA_DIR']) {
    const val = process.env[envKey];
    if (!val) continue;
    for (let d = resolve(val); d !== dirname(d); d = dirname(d)) {
      const base = basename(d);
      if (base === 'plugin_data' || base === 'sidecar_data') {
        return dirname(d);
      }
    }
  }
  const geminiRoot = join(homedir(), '.gemini');
  for (const candidate of ['antigravity', 'antigravity-ide', 'antigravity-cli']) {
    const p = join(geminiRoot, candidate);
    if (existsSync(join(p, 'brain'))) return p;
  }
  return join(geminiRoot, 'antigravity');
}

export function resolveDataDir() {
  if (process.env.PLUGIN_DATA) {
    return resolve(process.env.PLUGIN_DATA);
  }
  return join(resolveAppDataDir(), 'plugin_data', 'context-handoff');
}

export const DEFAULT_CONFIG = {
  softTokens: 300_000,
  firmTokens: 450_000,
  minGrowthAfterReset: 40_000,
  softWindowRatio: 0.60,
  firmWindowRatio: 0.80,
  compactionDropRatio: 0.60,
  compactionMinBefore: 80_000,
  skipSubagentsForNotices: true,
  recoverSubagentsAfterCompaction: true,
  autoContinueAfterCompaction: true,
  enforceFirmOnStop: true,
  archiveSourceOnHandoff: true,
  maxUserMessagesChars: 12_000,
  maxSingleMessageChars: 2_000,
  maxSkillChars: 40_000,
  maxActiveSkillChars: 16_000,
  maxPlanChars: 8_000,
  maxCommands: 12,
  minPaceSteps: 10,
  paceWindow: 20,
  stateTtlDays: 30,
  defaultUnknownModelWindow: 1_000_000,
  modelWindows: {},
};

const USER_REQ_RE = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/;
const EXIT_CODE_RE = /Command exited with code\s+(-?\d+)/;
const LINEAGE_MARKER_RE = /<!--\s*handoff-lineage:\s*(.+?)\s*-->/;
const SUBAGENT_ID_RE = /"conversationId"\s*:\s*"([0-9a-f-]{16,})"/i;
const TASK_ID_RE = /(?:TaskId|task[_\s]?id)\s*[:=]\s*["']?([a-zA-Z0-9._-]{4,})["']?/i;
export const HANDOFF_ARCHIVE_RE = /^handoff-(\d+)\.md$/i;
export const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp']);
const SIDECAR_PILL = '[Context Handoff](sidecar://context-handoff/monitor/)';

export const REQUIRED_HANDOFF_SECTIONS = [
  ['Goal', /^#{1,4}\s*(?:\d+\.?\s*)?goal\b/im],
  ['Status', /^#{1,4}\s*(?:\d+\.?\s*)?status\b/im],
  ['Decisions', /^#{1,4}\s*(?:\d+\.?\s*)?decisions?\b/im],
  ['Outputs', /^#{1,4}\s*(?:\d+\.?\s*)?outputs?\b/im],
  ['Verification', /^#{1,4}\s*(?:\d+\.?\s*)?verification\b/im],
  ['Open questions', /^#{1,4}\s*(?:\d+\.?\s*)?open\s+questions?\b/im],
  ['Gotchas', /^#{1,4}\s*(?:\d+\.?\s*)?gotchas?\b/im],
  ['Next step', /^#{1,4}\s*(?:\d+\.?\s*)?next\s+steps?\b/im],
];

function readJsonSafe(filePath) {
  try {
    if (!existsSync(filePath)) return null;
    const parsed = JSON.parse(readFileSync(filePath, 'utf-8'));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

export function ensureDataDir() {
  const dir = resolveDataDir();
  mkdirSync(dir, { recursive: true });
  return dir;
}

/**
 * Layered config: DEFAULT_CONFIG -> PLUGIN_ROOT/config.json -> PLUGIN_DATA/config.json.
 * User edits persist in PLUGIN_DATA/config.json so plugin updates never clobber them.
 */
export function loadConfig() {
  const cfg = {
    ...DEFAULT_CONFIG,
    modelWindows: { ...DEFAULT_CONFIG.modelWindows },
  };
  for (const p of [join(PLUGIN_ROOT, 'config.json'), join(resolveDataDir(), 'config.json')]) {
    const loaded = readJsonSafe(p);
    if (!loaded) continue;
    const { modelWindows, ...rest } = loaded;
    Object.assign(cfg, rest);
    if (modelWindows && typeof modelWindows === 'object') {
      cfg.modelWindows = { ...cfg.modelWindows, ...modelWindows };
    }
  }
  return cfg;
}

export function saveUserConfig(updates) {
  const cur = loadConfig();
  const overrides = readJsonSafe(join(resolveDataDir(), 'config.json')) || {};
  const next = { ...cur, ...overrides };

  if (updates.softTokens !== undefined) {
    next.softTokens = Math.max(40_000, Math.min(900_000, Math.round(Number(updates.softTokens))));
  }
  if (updates.firmTokens !== undefined) {
    next.firmTokens = Math.max(next.softTokens + 30_000, Math.min(960_000, Math.round(Number(updates.firmTokens))));
  }
  if (updates.minGrowthAfterReset !== undefined) {
    next.minGrowthAfterReset = Math.max(10_000, Math.min(200_000, Math.round(Number(updates.minGrowthAfterReset))));
  }
  for (const bkey of [
    'autoContinueAfterCompaction',
    'enforceFirmOnStop',
    'archiveSourceOnHandoff',
    'skipSubagentsForNotices',
    'recoverSubagentsAfterCompaction',
  ]) {
    if (updates[bkey] !== undefined) {
      next[bkey] = Boolean(updates[bkey]);
    }
  }

  const outObj = {
    softTokens: next.softTokens,
    firmTokens: next.firmTokens,
    minGrowthAfterReset: next.minGrowthAfterReset,
    autoContinueAfterCompaction: next.autoContinueAfterCompaction,
    enforceFirmOnStop: next.enforceFirmOnStop,
    archiveSourceOnHandoff: next.archiveSourceOnHandoff,
    skipSubagentsForNotices: next.skipSubagentsForNotices,
    recoverSubagentsAfterCompaction: next.recoverSubagentsAfterCompaction,
  };
  const dir = ensureDataDir();
  const target = join(dir, 'config.json');
  const tmp = `${target}.tmp.${process.pid}.${Date.now()}`;
  writeFileSync(tmp, JSON.stringify(outObj, null, 2) + '\n', 'utf-8');
  renameSync(tmp, target);
  return loadConfig();
}

export function statePathFor(convId) {
  const safe = String(convId || 'default').replace(/[^a-zA-Z0-9_-]/g, '_');
  return join(ensureDataDir(), `state-${safe}.json`);
}

export function loadState(convId) {
  const loaded = readJsonSafe(statePathFor(convId));
  if (loaded) return loaded;
  return {
    lastTokens: 0,
    startTokens: 0,
    peakTokens: 0,
    softNotified: false,
    firmNotified: false,
    stopEnforced: false,
    compactions: 0,
    isSubagent: null,
    lastStepIndex: -1,
    lastCheckpointStep: -1,
    awaitingPostCompactTokens: false,
    pendingUserBanner: '',
  };
}

export function saveStateAtomic(convId, state) {
  try {
    const p = statePathFor(convId);
    const tmp = `${p}.tmp.${process.pid}.${Date.now()}`;
    writeFileSync(tmp, JSON.stringify(state, null, 2) + '\n', 'utf-8');
    renameSync(tmp, p);
  } catch {
    // Fail open cleanly
  }
}

export function pruneOldStates(ttlDays = 30) {
  try {
    const dir = ensureDataDir();
    const cutoff = Date.now() - Math.max(1, ttlDays) * 86_400_000;
    for (const name of readdirSync(dir)) {
      if (!name.startsWith('state-') || !name.endsWith('.json')) continue;
      const p = join(dir, name);
      try {
        if (statSync(p).mtimeMs < cutoff) unlinkSync(p);
      } catch {
        // ignore
      }
    }
  } catch {
    // ignore
  }
}

export function logTelemetry(event) {
  try {
    const dir = ensureDataDir();
    const stats = join(dir, 'context-stats.jsonl');
    if (existsSync(stats) && statSync(stats).size > 2_000_000) {
      try {
        renameSync(stats, join(dir, 'context-stats.prev.jsonl'));
      } catch {
        // ignore
      }
    }
    const rec = { ts: new Date().toISOString(), ...event };
    appendFileSync(stats, JSON.stringify(rec) + '\n', 'utf-8');
  } catch {
    // ignore
  }
}

export function fmtK(n) {
  const v = Number(n || 0);
  return `${v.toLocaleString('en-US')} (${Math.floor(v / 1000)}k)`;
}

export function validateHandoffSections(text) {
  const missing = [];
  for (const [label, rx] of REQUIRED_HANDOFF_SECTIONS) {
    if (!rx.test(text || '')) missing.push(label);
  }
  return missing;
}

export function inferModelWindow(modelName, cfg) {
  const m = String(modelName || '').toLowerCase();
  const mMatch = m.match(/(?:^|[^a-z0-9])(\d+)m(?:[^a-z0-9]|$)/);
  if (mMatch) {
    const n = Number(mMatch[1]);
    if (n >= 1 && n <= 10) return n * 1_000_000;
  }
  const kMatch = m.match(/(?:^|[^a-z0-9])(\d+)k(?:[^a-z0-9]|$)/);
  if (kMatch) {
    const n = Number(kMatch[1]);
    if (n >= 32 && n <= 2000) return n * 1_000;
  }
  const mapping = cfg.modelWindows || DEFAULT_CONFIG.modelWindows;
  for (const [key, val] of Object.entries(mapping)) {
    if (m.includes(key.toLowerCase())) return Number(val);
  }
  return Number(cfg.defaultUnknownModelWindow || 1_000_000);
}

// Standard context-window tiers. If observed usage ever exceeds the window we inferred from the
// model name, that inference is falsified (the model demonstrably accepted those tokens), so the
// window is promoted to the next tier above what was actually observed.
export const WINDOW_TIERS = [200_000, 256_000, 400_000, 500_000, 1_000_000, 2_000_000];

export function resolveThresholds(modelName, cfg, observedTokens = 0) {
  let win = inferModelWindow(modelName, cfg);
  const seen = Number(observedTokens || 0);
  if (seen >= win) {
    win = WINDOW_TIERS.find((t) => t > seen) || Math.ceil((seen * 1.25) / 100_000) * 100_000;
  }
  const soft = Math.min(Number(cfg.softTokens), Math.floor(win * Number(cfg.softWindowRatio)));
  let firm = Math.min(Number(cfg.firmTokens), Math.floor(win * Number(cfg.firmWindowRatio)));
  if (firm <= soft + 20_000) {
    firm = Math.min(win - 20_000, soft + 50_000);
  }
  return { soft, firm, window: win };
}

function decodeArg(val) {
  if (typeof val !== 'string') return val;
  const s = val.trim();
  if (
    (s.startsWith('"') && s.endsWith('"')) ||
    (s.startsWith('[') && s.endsWith(']')) ||
    (s.startsWith('{') && s.endsWith('}'))
  ) {
    try {
      return JSON.parse(s);
    } catch {
      return val;
    }
  }
  if (s.startsWith('"') && s.length > 1) {
    return s.slice(1).replace(/\\"/g, '"').replace(/\\\\/g, '\\');
  }
  return val;
}

function extractUserText(raw) {
  if (!raw) return '';
  const m = USER_REQ_RE.exec(raw);
  return (m ? m[1] : raw).trim();
}

function normPathKey(p) {
  const norm = String(p || '').replace(/\\/g, '/');
  return process.platform === 'win32' ? norm.toLowerCase() : norm;
}

export function hasStateBlock(text) {
  if (!text) return false;
  const headerRe = /^(?:#{1,4}\s*|\*\*)?state(?:\*\*|\s*:)?\s*$/im;
  if (!headerRe.test(text)) return false;
  // Require at least one structured STATE sub-label so casual prose doesn't false-positive
  return /(?:goal|status|settled|verified|next\b)/i.test(text);
}

function readHeadLines(filePath, maxBytes = 32_768) {
  let fd;
  try {
    const st = statSync(filePath);
    const len = Math.min(st.size, maxBytes);
    const buf = Buffer.allocUnsafe(len);
    fd = openSync(filePath, 'r');
    readSync(fd, buf, 0, len, 0);
    const lines = buf.toString('utf-8').split(/\r?\n/);
    if (st.size > maxBytes && lines.length) lines.pop();
    return lines;
  } catch {
    return [];
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function readTailLines(filePath, maxBytes = 131_072) {
  let fd;
  try {
    const st = statSync(filePath);
    const start = Math.max(0, st.size - maxBytes);
    const len = st.size - start;
    const buf = Buffer.allocUnsafe(len);
    fd = openSync(filePath, 'r');
    readSync(fd, buf, 0, len, start);
    const lines = buf.toString('utf-8').split(/\r?\n/);
    return start > 0 && lines.length > 1 ? lines.slice(1) : lines;
  } catch {
    return [];
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

export function hasTailCheckpointBytes(transcriptPath, maxBytes = 65_536) {
  let fd;
  try {
    const st = statSync(transcriptPath);
    const start = Math.max(0, st.size - maxBytes);
    const len = st.size - start;
    const buf = Buffer.allocUnsafe(len);
    fd = openSync(transcriptPath, 'r');
    readSync(fd, buf, 0, len, start);
    return buf.includes('"type":"CHECKPOINT"') || buf.includes('"type": "CHECKPOINT"');
  } catch {
    return false;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/**
 * Only trust ANTIGRAVITY_SOURCE_METADATA when its conversationId matches the
 * conversation being queried (prevents subagent env leaking onto other conv IDs).
 */
export function isSubagentFromEnv(conversationId = '') {
  const raw = process.env.ANTIGRAVITY_SOURCE_METADATA;
  if (!raw) return null;
  try {
    const d = JSON.parse(raw);
    const cid = String(d.conversationId || '');
    const root = String(d.rootConversationId || '');
    if (!cid || !root) return null;
    if (conversationId && cid !== conversationId) return null;
    return cid !== root;
  } catch {
    return null;
  }
}

export function isSubagentConversation(conversationId, transcriptPath = null) {
  const envSub = isSubagentFromEnv(conversationId);
  if (envSub !== null) return envSub;
  if (transcriptPath && existsSync(transcriptPath)) {
    let firstType = null;
    let hasUserExplicit = false;
    for (const line of readHeadLines(transcriptPath, 65_536)) {
      if (!line.trim()) continue;
      let d;
      try {
        d = JSON.parse(line);
      } catch {
        continue;
      }
      if (!firstType) firstType = `${d.type || ''}:${d.source || ''}`;
      if (d.type === 'USER_INPUT' && d.source === 'USER_EXPLICIT') {
        hasUserExplicit = true;
        break;
      }
    }
    if (hasUserExplicit) return false;
    if (firstType === 'SYSTEM_MESSAGE:SYSTEM') return true;
  }
  return null;
}

function medianInt(nums) {
  if (!nums.length) return 0;
  const sorted = [...nums].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : Math.floor((sorted[mid - 1] + sorted[mid]) / 2);
}

export function readLiveMetrics(transcriptPath, cfg = DEFAULT_CONFIG, { needBaseline = false } = {}) {
  const out = {
    latestTokens: 0,
    latestInput: 0,
    latestCached: 0,
    latestOutput: 0,
    latestStepIndex: -1,
    model: '',
    pacePerStep: 0,
    baselineTokens: 0,
    sawSoftNotice: false,
    sawFirmNotice: false,
    sawCompactMarker: false,
    latestCheckpointStep: -1,
    checkpointTokensBefore: 0,
    lastReplyHasState: false,
    lastReply: '',
  };
  if (!transcriptPath || !existsSync(transcriptPath)) return out;

  const paceWindow = Math.max(2, Number(cfg.paceWindow || 20));
  const minPaceSteps = Math.max(1, Number(cfg.minPaceSteps || 10));
  const minBefore = Number(cfg.compactionMinBefore || 80_000);
  const dropRatio = Number(cfg.compactionDropRatio || 0.60);

  const tailSeries = [];
  for (const line of readTailLines(transcriptPath, 131_072)) {
    if (!line.trim()) continue;
    let d;
    try {
      d = JSON.parse(line);
    } catch {
      continue;
    }
    const etype = String(d.type || '');
    const sidx = typeof d.step_index === 'number' ? d.step_index : -1;

    if (etype === 'CHECKPOINT' || etype.toLowerCase().includes('compact')) {
      out.sawCompactMarker = true;
      // Reset earlier-cycle notice flags when a newer compaction appears in tail
      out.sawSoftNotice = false;
      out.sawFirmNotice = false;
      if (sidx >= out.latestCheckpointStep) {
        out.latestCheckpointStep = sidx;
        const ckptTok = Number(d.input_tokens || 0) + Number(d.cache_read_tokens || 0);
        if (ckptTok > 0) out.checkpointTokensBefore = ckptTok;
      }
    } else if (etype === 'SYSTEM_MESSAGE') {
      const c = String(d.content || '');
      if (c.includes('[CONTEXT NOTICE') && c.includes('SOFT THRESHOLD')) out.sawSoftNotice = true;
      if (c.includes('[CONTEXT NOTICE') && c.includes('FIRM THRESHOLD')) out.sawFirmNotice = true;
    } else if (etype === 'PLANNER_RESPONSE') {
      const inp = Number(d.input_tokens || 0);
      const cache = Number(d.cache_read_tokens || 0);
      const outTok = Number(d.output_tokens || 0);
      const tot = inp + cache;
      if (d.model) out.model = String(d.model);
      if (tot > 0) {
        tailSeries.push({ total: tot, input: inp, cached: cache, output: outTok, step: sidx });
        out.latestTokens = tot;
        out.latestInput = inp;
        out.latestCached = cache;
        out.latestOutput = outTok;
        out.latestStepIndex = sidx;
      }
      const vis = String(d.content || '').trim();
      if (vis) {
        out.lastReply = vis;
        out.lastReplyHasState = hasStateBlock(vis);
      }
    }
  }

  const recent = tailSeries.slice(-paceWindow);
  const deltas = [];
  for (let i = 1; i < recent.length; i++) {
    const diff = recent[i].total - recent[i - 1].total;
    if (diff > 0 && diff < 80_000) deltas.push(diff);
  }
  if (deltas.length >= minPaceSteps) {
    out.pacePerStep = medianInt(deltas);
  }

  if (needBaseline) {
    if (out.latestCheckpointStep >= 0) {
      const firstAfter = tailSeries.find((item) => item.step > out.latestCheckpointStep);
      if (firstAfter) out.baselineTokens = firstAfter.total;
    }
    if (out.baselineTokens === 0) {
      for (let i = 1; i < tailSeries.length; i++) {
        const a = tailSeries[i - 1];
        const b = tailSeries[i];
        if (a.total >= minBefore && b.total <= Math.floor(a.total * dropRatio)) {
          out.baselineTokens = b.total;
        }
      }
    }
    if (out.baselineTokens === 0) {
      for (const line of readHeadLines(transcriptPath, 65_536)) {
        if (!line.trim()) continue;
        let d;
        try {
          d = JSON.parse(line);
        } catch {
          continue;
        }
        if (d.type === 'PLANNER_RESPONSE') {
          const t = Number(d.input_tokens || 0) + Number(d.cache_read_tokens || 0);
          if (t > 0) {
            out.baselineTokens = t;
            break;
          }
        }
      }
    }
    if (out.baselineTokens === 0 && tailSeries.length) {
      out.baselineTokens = tailSeries[0].total;
    }
  }
  return out;
}

function loadFullEntries(fullPath, neededSteps) {
  const map = new Map();
  if (!neededSteps.size || !existsSync(fullPath)) return map;
  try {
    const raw = readFileSync(fullPath, 'utf-8');
    for (const line of raw.split(/\r?\n/)) {
      if (!line.trim()) continue;
      let d;
      try {
        d = JSON.parse(line);
      } catch {
        continue;
      }
      if (neededSteps.has(d.step_index)) {
        map.set(d.step_index, d);
        if (map.size === neededSteps.size) break;
      }
    }
  } catch {
    // ignore
  }
  return map;
}

function loadPriorLineage(firstUserText) {
  const m = LINEAGE_MARKER_RE.exec(firstUserText || '');
  if (!m) return null;
  return readJsonSafe(m[1].trim());
}

function capTasks(items, limit = 30) {
  if (items.length && items.every((t) => t.status === 'done' || t.status === 'skipped')) {
    return [];
  }
  if (items.length <= limit) return items;
  const trimmed = [...items];
  while (trimmed.length > limit) {
    const doneIdx = trimmed.findIndex((t) => t.status === 'done' || t.status === 'skipped');
    trimmed.splice(doneIdx >= 0 ? doneIdx : 0, 1);
  }
  return trimmed;
}

export function parseTranscriptFull(transcriptPath, cfg = DEFAULT_CONFIG) {
  const tp = resolve(transcriptPath);
  const fullPath = join(dirname(tp), 'transcript_full.jsonl');
  const fullResolved = existsSync(fullPath) ? fullPath : tp;
  const maxCommands = Number(cfg.maxCommands || 12);
  const paceWindow = Math.max(2, Number(cfg.paceWindow || 20));
  const minPaceSteps = Math.max(1, Number(cfg.minPaceSteps || 10));

  const result = {
    transcriptPath: tp,
    fullTranscriptPath: fullResolved,
    transcriptChain: [fullResolved],
    handoffNum: 0,
    rootConversationId: '',
    tokenSeries: [],
    latestTokens: 0,
    latestInput: 0,
    latestCached: 0,
    latestOutput: 0,
    peakTokens: 0,
    model: '',
    pacePerStep: 0,
    userMessages: [],
    filesEdited: [],
    filesRead: [],
    skillsLoaded: [],
    commands: [],
    taskList: [],
    approvedPlan: '',
    approvedPlanPath: '',
    wakeups: [],
    backgroundTasks: [],
    earlierHandoffs: [],
    subagents: [],
    lastReply: '',
  };
  if (!existsSync(tp)) return result;

  const entries = [];
  const truncatedSteps = new Set();
  try {
    for (const line of readFileSync(tp, 'utf-8').split(/\r?\n/)) {
      if (!line.trim()) continue;
      let d;
      try {
        d = JSON.parse(line);
      } catch {
        continue;
      }
      entries.push(d);
      const tfields = Array.isArray(d.truncated_fields) ? d.truncated_fields : [];
      if (typeof d.step_index !== 'number') continue;
      if (d.type === 'USER_INPUT' && d.source === 'USER_EXPLICIT' && tfields.includes('content')) {
        truncatedSteps.add(d.step_index);
      } else if (d.type === 'PLANNER_RESPONSE' && tfields.includes('tool_calls')) {
        truncatedSteps.add(d.step_index);
      }
    }
  } catch {
    return result;
  }

  const fullMap = loadFullEntries(fullPath, truncatedSteps);

  const filesEdited = [];
  const filesEditedKeys = new Set();
  const filesRead = [];
  const filesReadKeys = new Set();
  const skillsLoaded = [];
  const skillsKeys = new Set();
  const activeHopSkillKeys = new Set();
  const commands = [];
  const subagents = [];
  const wakeups = [];
  const backgroundTasks = [];
  const killedTaskIds = new Set();

  const touchMru = (list, keySet, p) => {
    const k = normPathKey(p);
    if (keySet.has(k)) {
      const idx = list.findIndex((x) => normPathKey(x) === k);
      if (idx !== -1) list.splice(idx, 1);
    } else {
      keySet.add(k);
    }
    list.push(p);
  };

  const isPlumbingUserMsg = (txt) => {
    const t = String(txt || '').trim();
    if (!t) return true;
    if (/^\/compact(?:\s|$)/i.test(t)) return true;
    if (/^Please run the `handoff` skill\b/i.test(t)) return true;
    return false;
  };

  let pendingTools = [];
  let firstUserSeen = false;
  let handoffStarted = false;

  for (const d of entries) {
    const etype = d.type;
    const source = d.source;
    const si = d.step_index;
    const resolved = fullMap.get(si) || d;

    if (etype === 'SYSTEM_MESSAGE') {
      const sc = String(resolved.content || '');
      if (sc.includes('[CONTEXT NOTICE — FIRM THRESHOLD') || sc.includes('[CONTEXT HANDOFF —')) {
        handoffStarted = true;
      }
      continue;
    }

    if (etype === 'USER_INPUT' && source === 'USER_EXPLICIT') {
      const txt = extractUserText(String(resolved.content || ''));
      if (!txt) continue;
      if (!firstUserSeen) {
        firstUserSeen = true;
        const lineage = loadPriorLineage(txt);
        if (lineage) {
          result.handoffNum = Number(lineage.handoffNum || 1);
          result.rootConversationId = String(lineage.rootConversationId || '');
          for (const prevTp of lineage.transcriptChain || []) {
            if (prevTp && !result.transcriptChain.includes(prevTp)) {
              result.transcriptChain.splice(result.transcriptChain.length - 1, 0, prevTp);
            }
          }
          for (const prevM of lineage.userMessages || []) {
            if (prevM && typeof prevM === 'object' && prevM.text && !isPlumbingUserMsg(prevM.text)) {
              result.userMessages.push(prevM);
            }
          }
          for (const prevSk of lineage.skillsLoaded || []) {
            if (Array.isArray(prevSk) && prevSk.length === 2) {
              const skName = String(prevSk[0]);
              const skPath = String(prevSk[1]);
              if (skName.toLowerCase() !== 'handoff' && !skillsKeys.has(skName.toLowerCase())) {
                skillsKeys.add(skName.toLowerCase());
                skillsLoaded.push([skName, skPath]);
              }
            }
          }
          if (typeof lineage.approvedPlan === 'string' && lineage.approvedPlan.trim()) {
            result.approvedPlan = lineage.approvedPlan.trim();
            result.approvedPlanPath = String(lineage.approvedPlanPath || '');
          }
          if (Array.isArray(lineage.taskList)) {
            result.taskList = capTasks(
              lineage.taskList
                .filter((t) => t && typeof t === 'object' && t.title)
                .map((t) => ({ status: String(t.status || ''), title: String(t.title || '') })),
            );
          }
          for (const eh of lineage.earlierHandoffs || []) {
            if (typeof eh === 'string' && eh && !result.earlierHandoffs.includes(eh)) {
              result.earlierHandoffs.push(eh);
            }
          }
          continue;
        }
      }
      if (isPlumbingUserMsg(txt)) {
        if (/^Please run the `handoff` skill\b/i.test(txt)) handoffStarted = true;
        continue;
      }
      handoffStarted = false;
      result.userMessages.push({ step: si, text: txt });
    } else if (etype === 'PLANNER_RESPONSE') {
      const inp = Number(d.input_tokens || 0);
      const cache = Number(d.cache_read_tokens || 0);
      const outTok = Number(d.output_tokens || 0);
      const tot = inp + cache;
      if (d.model) result.model = String(d.model);
      if (tot > 0) {
        result.tokenSeries.push({ step: si, total: tot, input: inp, cached: cache, output: outTok, model: result.model });
        result.latestTokens = tot;
        result.latestInput = inp;
        result.latestCached = cache;
        result.latestOutput = outTok;
        if (tot > result.peakTokens) result.peakTokens = tot;
      }

      const calls = resolved.tool_calls || [];
      for (const tc of calls) {
        const name = tc.name || '';
        const args = tc.args || {};
        if (name === 'read_file') {
          const p = String(decodeArg(args.Path) || '').replace(/\\/g, '/').toLowerCase();
          if (p.endsWith('/handoff/skill.md')) handoffStarted = true;
        } else if (name === 'run_command') {
          const cmd = String(decodeArg(args.CommandLine) || '');
          if (cmd.includes('chain_handoff.mjs')) handoffStarted = true;
        }
      }

      const vis = String(d.content || '').trim();
      if (vis && !handoffStarted) result.lastReply = vis;

      pendingTools = [];
      for (const tc of calls) {
        const name = tc.name || '';
        const args = tc.args || {};

        if (name === 'edit_file' || name === 'write_file') {
          const p = decodeArg(args.Path);
          if (typeof p === 'string' && p) {
            touchMru(filesEdited, filesEditedKeys, p);
            const meta = decodeArg(args.ArtifactMetadata);
            const isPlan =
              (meta && typeof meta === 'object' && Boolean(meta.RequestFeedback)) ||
              basename(p).toLowerCase() === 'implementation_plan.md';
            if (isPlan) {
              result.approvedPlanPath = p;
              const content = decodeArg(args.Content);
              if (typeof content === 'string' && content.trim()) {
                result.approvedPlan = content.trim();
              }
            }
          }
          pendingTools.push([name, -1]);
        } else if (name === 'read_file') {
          const p = decodeArg(args.Path);
          if (typeof p === 'string' && p) {
            const norm = p.replace(/\\/g, '/');
            if (norm.toLowerCase().endsWith('/skill.md')) {
              const skName = basename(dirname(p));
              const skKey = skName.toLowerCase();
              if (skKey !== 'handoff') {
                activeHopSkillKeys.add(skKey);
                if (skillsKeys.has(skKey)) {
                  const idx = skillsLoaded.findIndex(([n]) => n.toLowerCase() === skKey);
                  if (idx !== -1) skillsLoaded.splice(idx, 1);
                } else {
                  skillsKeys.add(skKey);
                }
                skillsLoaded.push([skName, p]);
              }
            } else {
              touchMru(filesRead, filesReadKeys, p);
            }
          }
          pendingTools.push([name, -1]);
        } else if (name === 'update_steps') {
          const steps = decodeArg(args.steps);
          if (Array.isArray(steps)) {
            const cleaned = steps
              .filter((s) => s && typeof s === 'object' && s.title)
              .map((s) => ({ status: String(s.status || ''), title: String(s.title || '') }));
            result.taskList = capTasks(cleaned);
          }
          pendingTools.push([name, -1]);
        } else if (name === 'run_command') {
          const cmd = String(decodeArg(args.CommandLine) || '');
          const summary = String(decodeArg(args.toolSummary) || '');
          const isDaemon = Boolean(decodeArg(args.IsDaemon));
          commands.push({
            summary: summary.slice(0, 100),
            command: cmd.replace(/\r?\n/g, ' ').slice(0, 180),
            exitCode: null,
          });
          if (isDaemon) {
            backgroundTasks.push({
              id: '',
              summary: summary.slice(0, 100) || 'background command',
              command: cmd.replace(/\r?\n/g, ' ').slice(0, 180),
            });
            pendingTools.push(['run_command_daemon', backgroundTasks.length - 1]);
          } else {
            pendingTools.push(['run_command', commands.length - 1]);
          }
        } else if (name === 'schedule') {
          const cron = String(decodeArg(args.CronExpression) || '');
          const dur = decodeArg(args.DurationSeconds);
          const prompt = String(decodeArg(args.Prompt) || '').replace(/\r?\n/g, ' ').slice(0, 240);
          const isDaemon = Boolean(decodeArg(args.IsDaemon));
          wakeups.push({
            id: '',
            kind: cron ? 'recurring' : 'once',
            when: cron || `${dur}s`,
            daemon: isDaemon,
            prompt,
          });
          pendingTools.push(['schedule', wakeups.length - 1]);
        } else if (name === 'manage_task') {
          const action = String(decodeArg(args.Action) || '').toLowerCase();
          const tid = String(decodeArg(args.TaskId) || '');
          if (action === 'kill' && tid) killedTaskIds.add(tid);
          pendingTools.push([name, -1]);
        } else if (name === 'invoke_subagent') {
          subagents.push({
            role: String(decodeArg(args.Role) || ''),
            type: String(decodeArg(args.TypeName) || ''),
            id: '',
          });
          pendingTools.push(['invoke_subagent', subagents.length - 1]);
        } else if (name === 'ask_question') {
          pendingTools.push(['ask_question', -1]);
        } else {
          pendingTools.push([name, -1]);
        }
      }
    } else if (etype === 'GENERIC' && pendingTools.length) {
      const [toolName, idx] = pendingTools.shift();
      const content = String(d.content || '');
      if (toolName === 'run_command' && idx >= 0) {
        const m = EXIT_CODE_RE.exec(content);
        if (m) commands[idx].exitCode = Number(m[1]);
      } else if (toolName === 'run_command_daemon' && idx >= 0) {
        const m = TASK_ID_RE.exec(content);
        if (m) backgroundTasks[idx].id = m[1];
      } else if (toolName === 'schedule' && idx >= 0) {
        const m = TASK_ID_RE.exec(content);
        if (m) wakeups[idx].id = m[1];
      } else if (toolName === 'invoke_subagent' && idx >= 0) {
        const m = SUBAGENT_ID_RE.exec(content);
        if (m) subagents[idx].id = m[1];
      } else if (toolName === 'ask_question' && content.trim()) {
        const ans = content.replace(/^(?:Created At|Completed At):[^\n]*\n?/gm, '').trim();
        if (ans) result.userMessages.push({ step: si, text: `(answering ask_question) ${ans}` });
      }
    }
  }

  if (result.approvedPlanPath && existsSync(result.approvedPlanPath)) {
    try {
      const diskPlan = readFileSync(result.approvedPlanPath, 'utf-8').trim();
      if (diskPlan) result.approvedPlan = diskPlan;
    } catch {
      // ignore
    }
  }

  const recent = result.tokenSeries.slice(-paceWindow);
  const deltas = [];
  for (let i = 1; i < recent.length; i++) {
    const diff = recent[i].total - recent[i - 1].total;
    if (diff > 0 && diff < 80_000) deltas.push(diff);
  }
  if (deltas.length >= minPaceSteps) {
    result.pacePerStep = medianInt(deltas);
  }

  result.filesEdited = filesEdited;
  result.filesRead = filesRead.filter((p) => !filesEditedKeys.has(normPathKey(p)));
  result.skillsLoaded = skillsLoaded;
  result.activeHopSkillKeys = [...activeHopSkillKeys];
  result.commands = commands.slice(-maxCommands);
  result.subagents = subagents.slice(-8);
  result.wakeups = wakeups.filter((w) => !(w.id && killedTaskIds.has(w.id))).slice(-8);
  result.backgroundTasks = backgroundTasks.filter((b) => !(b.id && killedTaskIds.has(b.id))).slice(-8);
  return result;
}

export function collectGitState(workspaceDir) {
  if (!workspaceDir || !existsSync(workspaceDir)) return '';
  try {
    const st = execFileSync('git', ['status', '--short', '--branch'], {
      cwd: workspaceDir,
      encoding: 'utf-8',
      timeout: 3000,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    let lg = '';
    try {
      lg = execFileSync('git', ['log', '--oneline', '-5'], {
        cwd: workspaceDir,
        encoding: 'utf-8',
        timeout: 3000,
        stdio: ['ignore', 'pipe', 'ignore'],
      });
    } catch {
      lg = '';
    }
    const statusLines = st.split(/\r?\n/).filter(Boolean).slice(0, 25).map((l) => l.slice(0, 200));
    const logLines = lg.split(/\r?\n/).filter(Boolean).slice(0, 5).map((l) => l.slice(0, 200));
    const parts = [];
    if (statusLines.length) parts.push(statusLines.join('\n'));
    if (logLines.length) parts.push(`Recent commits:\n${logLines.join('\n')}`);
    return parts.join('\n').trim();
  } catch {
    return '';
  }
}

export function findSessionArtifacts(artifactDir) {
  if (!artifactDir || !existsSync(artifactDir)) return [];
  const found = [];
  try {
    for (const name of readdirSync(artifactDir).sort()) {
      if (name.startsWith('.') || name.startsWith('handoff-')) continue;
      const ext = extname(name).toLowerCase();
      if (!['.md', '.txt', '.json'].includes(ext)) continue;
      const p = join(artifactDir, name);
      if (statSync(p).isFile()) found.push(p);
    }
  } catch {
    // ignore
  }
  return found.slice(0, 12);
}

export function findUploadedImages(artifactDir, limit = 6) {
  if (!artifactDir) return [];
  const up = join(artifactDir, '.user_uploaded');
  if (!existsSync(up)) return [];
  try {
    const entries = readdirSync(up)
      .filter((n) => IMAGE_EXTS.has(extname(n).toLowerCase()))
      .map((name) => {
        const p = join(up, name);
        const st = statSync(p);
        return { name, path: p, bytes: st.size, mtimeMs: st.mtimeMs, isFile: st.isFile() };
      })
      .filter((e) => e.isFile)
      .sort((a, b) => a.mtimeMs - b.mtimeMs);
    return entries.slice(-limit).map(({ name, path, bytes }) => ({ name, path, bytes }));
  } catch {
    return [];
  }
}

export function findEarlierHandoffs(artifactDir, priorList = [], limit = 6) {
  const out = [];
  const seen = new Set();
  for (const p of priorList || []) {
    const k = normPathKey(p);
    if (!seen.has(k)) {
      seen.add(k);
      out.push(p);
    }
  }
  if (artifactDir && existsSync(artifactDir)) {
    try {
      const numbered = [];
      for (const name of readdirSync(artifactDir)) {
        const m = HANDOFF_ARCHIVE_RE.exec(name);
        if (!m) continue;
        const p = join(artifactDir, name);
        if (statSync(p).isFile()) numbered.push([Number(m[1]), p]);
      }
      numbered.sort((a, b) => a[0] - b[0]);
      for (const [, p] of numbered) {
        const k = normPathKey(p);
        if (!seen.has(k)) {
          seen.add(k);
          out.push(p);
        }
      }
    } catch {
      // ignore
    }
  }
  return out.slice(-limit);
}

export function formatRecordedBlock(
  parsed,
  gitState,
  artifactDir,
  cfg = DEFAULT_CONFIG,
  { saveArchive = true, includeSkillBodies = 'active', include = {} } = {},
) {
  const incMessages = include.messages !== false;
  const incFiles = include.files !== false;
  const incGit = include.git !== false;
  const incSkills = include.skills !== false;
  const incCommands = include.commands !== false;

  const msgs = incMessages ? parsed.userMessages || [] : [];
  const mp = artifactDir ? join(artifactDir, 'handoff-messages.md') : '';
  let archivePath = '';
  if (saveArchive && mp && msgs.length) {
    try {
      mkdirSync(artifactDir, { recursive: true });
      const lines = ['# Verbatim User Messages (Full Session Chain Archive)\n'];
      msgs.forEach((m, i) => {
        lines.push(`## Message ${i + 1} (step ${m.step})\n\n${m.text}\n`);
      });
      writeFileSync(mp, lines.join('\n'), 'utf-8');
      archivePath = mp;
    } catch {
      // ignore
    }
  } else if (mp && msgs.length && existsSync(mp)) {
    archivePath = mp;
  }

  const maxTotal = Number(cfg.maxUserMessagesChars || 12_000);
  const maxSingle = Number(cfg.maxSingleMessageChars || 2_000);
  const formattedMsgs = [];
  let omitted = 0;

  if (msgs.length) {
    const clip = (t) => (t.length <= maxSingle ? t : `${t.slice(0, maxSingle)} ...[truncated; full text in archive]`);
    const firstTxt = clip(msgs[0].text);
    let used = firstTxt.length;
    const tail = [];
    for (let idx = msgs.length - 1; idx >= 1; idx--) {
      const c = clip(msgs[idx].text);
      if (used + c.length > maxTotal) {
        omitted = idx;
        break;
      }
      tail.push([idx + 1, c]);
      used += c.length;
    }
    tail.reverse();
    formattedMsgs.push([1, firstTxt], ...tail);
  }

  const sections = [];
  sections.push(
    '### How to read this deterministic record\n' +
      "- **Precedence:** user's latest verbatim words > recorded facts (code-captured from transcript/git) > handoff or compaction prose.\n" +
      '- **Read on demand, not speculatively:** trust the handoff for orientation; re-read a file on disk only before editing it or when a specific detail is missing, and skip earlier handoffs/transcripts unless you hit a real gap.\n' +
      '- **Stay seamless:** verify anything marked unverified before relying on it, and never recap or expose this internal wrapper to the user.',
  );

  if (incSkills && parsed.skillsLoaded?.length) {
    const mode = includeSkillBodies === true ? 'all' : includeSkillBodies === 'active' ? 'active' : 'paths';
    if (mode === 'all' || mode === 'active') {
      const activeSet = new Set((parsed.activeHopSkillKeys || []).map((k) => String(k).toLowerCase()));
      const maxSkillChars = Number(
        mode === 'active' ? cfg.maxActiveSkillChars || 16_000 : cfg.maxSkillChars || 40_000,
      );
      const inlineCandidates = [];
      const pathOnly = [];
      for (const [name, spath] of parsed.skillsLoaded) {
        if (mode === 'all' || activeSet.has(name.toLowerCase())) {
          inlineCandidates.push([name, spath]);
        } else {
          pathOnly.push(`- \`${name}\` (\`${spath}\`)`);
        }
      }
      // Newest-first inline carrying within budget
      const carried = [];
      const overflow = [];
      let used = 0;
      for (const [name, spath] of inlineCandidates.slice().reverse()) {
        let body = '';
        try {
          if (existsSync(spath)) body = readFileSync(spath, 'utf-8').trim();
        } catch {
          body = '';
        }
        if (body && used + body.length <= maxSkillChars) {
          carried.unshift(`#### \`${name}\` (\`${spath}\`)\n${body}`);
          used += body.length;
        } else {
          overflow.unshift(`- \`${name}\` (\`${spath}\`)`);
        }
      }
      const parts = [];
      if (carried.length) {
        parts.push(
          'Loaded in this hop and still in force (apply only where the active task calls for them; ' +
            'being carried here does not ask you to start anything — the active task / Next step says what to do next):\n\n' +
            carried.join('\n\n'),
        );
      }
      const rest = [...pathOnly, ...overflow];
      if (rest.length) {
        parts.push('Earlier-hop / additional skills (re-read `SKILL.md` via `read_file` only if the active task returns to them):\n' + rest.join('\n'));
      }
      if (parts.length) sections.push(`### Skills Still in Use (recorded)\n${parts.join('\n\n')}`);
    } else {
      const sk = parsed.skillsLoaded.map(([name, spath]) => `- \`${name}\` (\`${spath}\`)`).join('\n');
      sections.push(`### Skills Loaded Earlier (recorded — re-read \`SKILL.md\` only if applicable to the active task)\n${sk}`);
    }
  }

  if (formattedMsgs.length) {
    let hdr = '### Verbatim User Messages, Oldest First (recorded)';
    if (archivePath) hdr += `\nFull archive: \`${archivePath}\``;
    if (omitted) {
      hdr += ` *(first message + latest ${formattedMsgs.length - 1}; ${omitted} middle message(s) omitted here, full text in archive)*`;
    }
    const body = formattedMsgs
      .map(([n, t]) => `${n}. ${t.replace(/\r?\n/g, '\n   ')}`)
      .join('\n');
    sections.push(`${hdr}\n${body}`);
  }

  if (parsed.approvedPlan) {
    const maxPlan = Number(cfg.maxPlanChars || 8_000);
    let planTxt = String(parsed.approvedPlan).trim();
    if (planTxt.length > maxPlan) {
      planTxt = `${planTxt.slice(0, maxPlan)}\n...[plan truncated; read full artifact on disk]`;
    }
    let pHdr = '### Latest Plan Artifact (recorded)';
    if (parsed.approvedPlanPath) pHdr += `\nPath: \`${parsed.approvedPlanPath}\``;
    sections.push(`${pHdr}\n${planTxt}`);
  }

  if (parsed.taskList?.length) {
    const tl = parsed.taskList.slice(-30).map((t) => `- [${t.status}] ${t.title}`).join('\n');
    sections.push(`### Active Task Checklist (\`update_steps\`, recorded)\n${tl}`);
  }

  if (incGit && gitState) {
    sections.push(`### Git State (recorded)\n\`\`\`text\n${gitState}\n\`\`\``);
  }

  const edited = incFiles ? parsed.filesEdited || [] : [];
  const read = incFiles ? parsed.filesRead || [] : [];
  if (edited.length || read.length) {
    const fl = [];
    if (edited.length) {
      const extra = edited.length > 25 ? ` *(+${edited.length - 25} earlier omitted)*` : '';
      fl.push(`**Edited/Written (re-read before editing)${extra}:**\n${edited.slice(-25).map((p) => `- \`${p}\``).join('\n')}`);
    }
    if (read.length) {
      const extra = read.length > 25 ? ` *(+${read.length - 25} earlier omitted)*` : '';
      fl.push(`**Read${extra}:**\n${read.slice(-25).map((p) => `- \`${p}\``).join('\n')}`);
    }
    sections.push(`### Files Touched (recorded; paths only, shell edits not tracked)\n${fl.join('\n')}`);
  }

  if (incCommands && parsed.commands?.length) {
    const cmdLines = parsed.commands.map((c) => {
      const tag = c.exitCode === 0 ? 'ok' : c.exitCode !== null ? `exit ${c.exitCode}` : 'run';
      const label = c.summary || c.command;
      return `- [${tag}] ${label}: \`${c.command}\``;
    });
    sections.push(`### Recent Shell Commands (recorded)\n${cmdLines.join('\n')}`);
  }

  const images = findUploadedImages(artifactDir);
  if (images.length) {
    const imLines = images.map((im) => `- \`${im.name}\` (${Math.floor(im.bytes / 1024)} KB) — \`${im.path}\``);
    sections.push(`### Images Attached by User (recorded — inspect via \`read_file\` only when needed)\n${imLines.join('\n')}`);
  }

  if (parsed.backgroundTasks?.length) {
    const bgLines = parsed.backgroundTasks.map((b) => {
      const bid = b.id ? ` (id \`${b.id}\`)` : '';
      return `- ${b.summary}${bid}: \`${b.command}\``;
    });
    sections.push(`### Background Processes Started Earlier (recorded)\n${bgLines.join('\n')}`);
  }

  if (parsed.wakeups?.length) {
    const wkLines = parsed.wakeups.map((w) => {
      const wid = w.id ? ` (id \`${w.id}\`)` : '';
      return `- ${w.kind} \`${w.when}\`${wid}: ${w.prompt}`;
    });
    sections.push(`### Scheduled Wakeups (recorded)\n${wkLines.join('\n')}`);
  }

  if (parsed.subagents?.length) {
    const saLines = parsed.subagents.map((s) => {
      const sid = s.id ? ` (\`${s.id}\`)` : '';
      return `- ${s.role || s.type} [${s.type}]${sid}`;
    });
    sections.push(`### Earlier Subagents (recorded — \`send_message\` with id continues one)\n${saLines.join('\n')}`);
  }

  const artifacts = findSessionArtifacts(artifactDir);
  if (artifacts.length) {
    sections.push(`### Session Artifacts on Disk (recorded)\n${artifacts.map((a) => `- \`${a}\``).join('\n')}`);
  }

  const earlier = findEarlierHandoffs(artifactDir, parsed.earlierHandoffs);
  if (earlier.length) {
    sections.push(`### Earlier Handoffs in This Session (recorded)\n${earlier.map((p) => `- \`${p}\``).join('\n')}`);
  }

  if (parsed.lastReply) {
    let lr = parsed.lastReply;
    if (lr.length > 2500) lr = `...[earlier lines truncated]\n${lr.slice(-2500)}`;
    sections.push(`### What the User Last Read From You (recorded tail — do not repeat this)\n${lr}`);
  }

  const chain = parsed.transcriptChain?.length ? parsed.transcriptChain : [parsed.fullTranscriptPath];
  const searchHint = process.platform === 'win32'
    ? 'Search these files with `rg`, `Select-String`, or a short Node script if an earlier detail is missing.'
    : 'Search these files with `rg`, `grep`, or a short Node script if an earlier detail is missing.';
  sections.push(
    `### Full Transcript Chain (recorded)\n${chain.filter(Boolean).map((p) => `- \`${p}\``).join('\n')}\n(${searchHint})`,
  );
  return sections.join('\n\n');
}

export function readLatestHandoffArtifact(artifactDir) {
  if (!artifactDir) return '';
  const p = join(artifactDir, 'handoff-latest.md');
  try {
    if (existsSync(p)) return readFileSync(p, 'utf-8').trim();
  } catch {
    // ignore
  }
  return '';
}

export function buildCompactionRecovery({
  convId,
  transcriptPath,
  artifactDir,
  cwd,
  model,
  isSub,
  state,
  metrics,
  cfg,
  via,
  checkpointTriggered,
  autoContinue = false,
  extraTelemetry = null,
}) {
  const cur = Number(metrics.latestTokens || 0);
  const prev = Number(state.lastTokens || 0);
  const latestStep = Number(metrics.latestStepIndex ?? -1);
  const ckptStep = Number(metrics.latestCheckpointStep ?? -1);

  state.compactions = Number(state.compactions || 0) + 1;
  if (ckptStep >= 0) state.lastCheckpointStep = ckptStep;
  const zeroLag = checkpointTriggered && latestStep <= ckptStep;
  let beforeToks = checkpointTriggered ? Number(metrics.checkpointTokensBefore || 0) : prev;
  if (beforeToks <= 0) beforeToks = prev || cur;
  const afterToks = zeroLag ? 0 : cur;

  if (zeroLag) {
    state.awaitingPostCompactTokens = true;
  } else {
    state.startTokens = cur;
    state.awaitingPostCompactTokens = false;
  }
  state.softNotified = false;
  state.firmNotified = false;
  state.stopEnforced = false;

  logTelemetry({
    event: autoContinue ? 'compaction_auto_continue' : 'compaction_detected',
    via,
    conversationId: convId,
    model,
    isSubagent: isSub,
    beforeTokens: beforeToks,
    afterTokens: afterToks,
    compactionNum: state.compactions,
    sawCompactMarker: Boolean(metrics.sawCompactMarker),
    zeroLag,
    checkpointStep: ckptStep,
    ...(extraTelemetry || {}),
  });

  if (isSub && !cfg.recoverSubagentsAfterCompaction) {
    return { injectedMsg: '', userBanner: '' };
  }

  const parsed = parseTranscriptFull(transcriptPath, cfg);
  const gitState = collectGitState(cwd);
  const recorded = formatRecordedBlock(parsed, gitState, artifactDir, cfg, { saveArchive: true, includeSkillBodies: 'active' });
  const preHandoff = isDraftFresh(artifactDir, transcriptPath, 20 * 60_000, state) ? readLatestHandoffArtifact(artifactDir) : '';
  state.lastCompactedAt = Date.now();
  const preBlock = preHandoff ? `\n\n---\n\n## Pre-Compaction Handoff (written before compaction)\n\n${preHandoff}` : '';

  const deltaHdr = zeroLag
    ? `compacted from ${fmtK(beforeToks)} tokens (CHECKPOINT step ${ckptStep})`
    : `${fmtK(beforeToks)} -> ${fmtK(afterToks)} tokens`;

  const precedence = preHandoff
    ? "latest verbatim user message > recorded state > Pre-Compaction Handoff > Antigravity's compaction summary"
    : "latest verbatim user message > recorded state > Antigravity's compaction summary";

  let directive;
  if (isSub) {
    directive =
      'Antigravity compacted earlier turns of this subagent. The deterministic record below restores exact instructions and workspace state.\n' +
      `- **Precedence:** ${precedence}.\n` +
      '- Resume your delegated task immediately and report back to your parent agent when done.\n' +
      '- Re-read a file on disk only before editing it or if a plan/archive was truncated below; do not mention compaction or this wrapper.';
  } else if (autoContinue) {
    directive =
      'Antigravity just completed context compaction and this hook auto-continued the turn so you do not stall.\n' +
      `- **Precedence:** ${precedence}.\n` +
      '- **Do NOT announce or recap compaction** — an inline status banner is already displayed to the user.\n' +
      '- **If there is an active in-progress task / pending next step:** resume and execute it immediately without asking permission.\n' +
      '- **If prior work was already finished and you were waiting on the user:** state where things stand in 1-2 lines so the user never sees a blank response (do not repeat your last reply).\n' +
      '- Re-read a file on disk only before editing it or if a plan/archive was truncated below; never expose this internal recovery wrapper.';
  } else {
    directive =
      'Antigravity compacted earlier turns. The deterministic record below restores exact verbatim user instructions and workspace state.\n' +
      `- **Precedence:** ${precedence}.\n` +
      '- **Do NOT announce or recap compaction** (an inline status banner is already displayed to the user) and never expose this internal recovery wrapper.\n' +
      '- Re-read a file on disk only before editing it or if a plan/archive was truncated below.';
  }

  const injectedMsg =
    `[CONTEXT RECOVERY${autoContinue ? ' + AUTO-CONTINUE' : ''} — Compaction #${state.compactions} detected: ${deltaHdr}]\n\n` +
    `${directive}\n\n${recorded}${preBlock}`;

  const userBanner =
    `> **Context Compacted (#${state.compactions}):** ${deltaHdr} — restored ` +
    `${preHandoff ? 'pre-compaction handoff + verbatim record' : 'verbatim record'}` +
    `${autoContinue ? ' · continuing automatically' : ''} · ${SIDECAR_PILL}`;

  return { injectedMsg, userBanner };
}

export function readRecentTelemetry(limit = 25) {
  const stats = join(ensureDataDir(), 'context-stats.jsonl');
  if (!existsSync(stats)) return [];
  const out = [];
  for (const line of readTailLines(stats, 65_536)) {
    if (!line.trim()) continue;
    try {
      const d = JSON.parse(line);
      if (d && typeof d === 'object') out.push(d);
    } catch {
      // ignore
    }
  }
  return out.slice(-limit).reverse();
}

function cleanPreviewText(raw) {
  let s = String(raw || '');
  // Strip pasted <context> wrappers, role prefixes, and @[path] mentions
  s = s.replace(/<\/?context>/gi, ' ');
  s = s.replace(/\b(?:USER|ASSISTANT)\s*:/g, ' ');
  s = s.replace(/@\[[^\]]+\]/g, ' ');
  s = s.replace(/`([^`]+)`/g, '$1');
  s = s.replace(/\s+/g, ' ').trim();
  return clipAtWord(s, 64);
}

/** Truncate on a word boundary with an ellipsis so fallback titles never end mid-word. */
export function clipAtWord(text, max = 64) {
  const s = String(text || '').trim();
  if (s.length <= max) return s;
  // Prefer the first sentence if it fits comfortably
  const sentence = /^(.{18,}?[.!?])(\s|$)/.exec(s);
  if (sentence && sentence[1].length <= max) return sentence[1];
  const cut = s.slice(0, max + 1);
  const lastSpace = cut.lastIndexOf(' ');
  const base = (lastSpace > max * 0.55 ? cut.slice(0, lastSpace) : s.slice(0, max)).replace(/[\s,;:.\-–—(]+$/, '');
  return `${base}…`;
}

function firstUserPreview(transcriptPath) {
  for (const line of readHeadLines(transcriptPath, 32_768)) {
    if (!line.trim()) continue;
    let d;
    try {
      d = JSON.parse(line);
    } catch {
      continue;
    }
    if (d.type === 'USER_INPUT' && d.source === 'USER_EXPLICIT') {
      const txt = extractUserText(String(d.content || ''));
      if (!txt) continue;
      if (txt.includes('<!-- handoff-lineage:')) {
        for (const ln of txt.split(/\r?\n/)) {
          const t = ln.trim();
          if (t && !t.startsWith('<!--')) {
            const cleaned = cleanPreviewText(t);
            if (cleaned) return cleaned;
          }
        }
      }
      const cleaned = cleanPreviewText(txt);
      if (cleaned) return cleaned;
    }
  }
  return '';
}

function readChainMeta(transcriptPath, brainDir) {
  let rootConversationId = '';
  let sourceConversationId = '';
  let handoffNum = 0;
  for (const line of readHeadLines(transcriptPath, 32_768)) {
    if (!line.trim()) continue;
    let d;
    try {
      d = JSON.parse(line);
    } catch {
      continue;
    }
    if (d.type === 'USER_INPUT' && d.source === 'USER_EXPLICIT') {
      const txt = extractUserText(String(d.content || ''));
      if (!txt) continue;
      const rm = /Root conversation:\s*`([^`]+)`\s*\|\s*Source:\s*`([^`]+)`/i.exec(txt);
      if (rm) {
        rootConversationId = rm[1].trim();
        sourceConversationId = rm[2].trim();
      }
      const hm = /Handoff #(\d+)/i.exec(txt);
      if (hm) handoffNum = Number(hm[1]) || 0;
      break;
    }
  }
  if (!rootConversationId && brainDir) {
    try {
      const lp = join(brainDir, 'handoff-lineage.json');
      if (existsSync(lp)) {
        const ld = JSON.parse(readFileSync(lp, 'utf-8'));
        if (ld?.rootConversationId) rootConversationId = String(ld.rootConversationId);
      }
    } catch {
      // ignore
    }
  }
  return { rootConversationId, sourceConversationId, handoffNum };
}

const seriesCache = new Map();

/**
 * Downsampled session token trajectory (<= 72 points + compaction cliff steps),
 * cached by (mtimeMs, size, ino) so 2.5s polls cost O(1).
 */
export function readTokenSeriesCached(transcriptPath, maxPoints = 72) {
  const empty = { points: [], checkpoints: [], preserved: { messages: 0, files: 0, skills: 0 } };
  if (!transcriptPath || !existsSync(transcriptPath)) {
    return empty;
  }
  let st;
  try {
    st = statSync(transcriptPath);
  } catch {
    return empty;
  }
  const key = `${st.mtimeMs}:${st.size}:${st.ino}`;
  const hit = seriesCache.get(transcriptPath);
  if (hit && hit.key === key) return hit.value;

  const rawPoints = [];
  const checkpoints = [];
  let msgCount = 0;
  let firstUserSeen = false;
  const filesSet = new Set();
  const skillsSet = new Set();
  try {
    for (const line of readFileSync(transcriptPath, 'utf-8').split(/\r?\n/)) {
      if (!line.trim()) continue;
      let d;
      try {
        d = JSON.parse(line);
      } catch {
        continue;
      }
      const step = typeof d.step_index === 'number' ? d.step_index : rawPoints.length;
      if (d.type === 'USER_INPUT' && d.source === 'USER_EXPLICIT') {
        if (!firstUserSeen) {
          firstUserSeen = true;
          const txt = extractUserText(String(d.content || ''));
          const lineage = loadPriorLineage(txt);
          if (lineage) {
            msgCount += Array.isArray(lineage.userMessages) ? lineage.userMessages.length : 0;
            for (const prevSk of lineage.skillsLoaded || []) {
              if (Array.isArray(prevSk) && prevSk.length === 2) {
                const sk = String(prevSk[0]).toLowerCase();
                if (sk && sk !== 'handoff') skillsSet.add(sk);
              }
            }
            continue;
          }
        }
        msgCount++;
      } else if (d.type === 'CHECKPOINT') {
        checkpoints.push(step);
      } else if (d.type === 'PLANNER_RESPONSE') {
        const inp = Number(d.input_tokens || 0);
        const cache = Number(d.cache_read_tokens || 0);
        const total = inp + cache;
        if (total > 0) {
          rawPoints.push({ step, total, cached: cache });
        }
        for (const tc of d.tool_calls || []) {
          const nm = tc.name || '';
          const p = decodeArg(tc.args?.Path);
          if (typeof p === 'string' && p) {
            if (nm === 'edit_file' || nm === 'write_file') {
              filesSet.add(normPathKey(p));
            } else if (nm === 'read_file' && p.replace(/\\/g, '/').toLowerCase().endsWith('/skill.md')) {
              const sk = basename(dirname(p)).toLowerCase();
              if (sk !== 'handoff') skillsSet.add(sk);
            }
          }
        }
      }
    }
  } catch {
    return empty;
  }

  let points = rawPoints;
  if (rawPoints.length > maxPoints) {
    // Preserve first, last, local extrema around compaction cliffs, and uniform stride
    const keepIdx = new Set([0, rawPoints.length - 1]);
    for (let i = 1; i < rawPoints.length; i++) {
      if (rawPoints[i - 1].total >= 80_000 && rawPoints[i].total <= rawPoints[i - 1].total * 0.65) {
        keepIdx.add(i - 1);
        keepIdx.add(i);
      }
    }
    const stride = (rawPoints.length - 1) / (maxPoints - 1);
    for (let k = 0; k < maxPoints; k++) {
      keepIdx.add(Math.round(k * stride));
    }
    points = [...keepIdx].sort((a, b) => a - b).map((i) => rawPoints[i]);
  }

  const value = {
    points,
    checkpoints,
    preserved: { messages: msgCount, files: filesSet.size, skills: skillsSet.size },
  };
  seriesCache.set(transcriptPath, { key, value });
  if (seriesCache.size > 32) seriesCache.delete(seriesCache.keys().next().value);
  return value;
}

// Per-conversation mtime/size/ino cache so 2.5s sidecar polls do O(1) stat checks
const summaryCache = new Map();

export function isDraftFresh(brainDir, transcriptPath, maxAgeMs = 20 * 60_000, state = null) {
  const latestPath = join(brainDir, 'handoff-latest.md');
  if (!existsSync(latestPath)) return false;
  try {
    const lStat = statSync(latestPath);
    if (!lStat.isFile() || lStat.size < 200) return false;
    const age = Date.now() - lStat.mtimeMs;
    if (age > maxAgeMs) return false;
    // Once a compaction has consumed this draft, it is no longer fresh.
    const st = state || loadState(basename(brainDir));
    if (st?.lastCompactedAt && lStat.mtimeMs <= Number(st.lastCompactedAt)) {
      return false;
    }
    // Step-based freshness: if the user sent a real (non-/compact) prompt after the draft was staged,
    // the conversation has moved on and this draft is stale — while pausing minutes before `/compact` stays fresh.
    if (
      transcriptPath &&
      existsSync(transcriptPath) &&
      typeof st?.draftStagedAtStep === 'number' &&
      st.draftStagedAtStep >= 0
    ) {
      for (const line of readTailLines(transcriptPath, 65_536)) {
        if (!line.trim()) continue;
        let d;
        try {
          d = JSON.parse(line);
        } catch {
          continue;
        }
        if (
          d.type === 'USER_INPUT' &&
          d.source === 'USER_EXPLICIT' &&
          typeof d.step_index === 'number' &&
          d.step_index > st.draftStagedAtStep
        ) {
          const txt = extractUserText(String(d.content || '')).trim();
          if (txt && !/^\/compact(?:\s|$)/i.test(txt)) {
            return false;
          }
        }
      }
    }
    return true;
  } catch {
    return false;
  }
}

function inferFallbackCwd(parsed) {
  const candidates = [...(parsed.filesEdited || []).slice().reverse(), ...(parsed.filesRead || []).slice().reverse()];
  for (const fp of candidates) {
    if (!fp || typeof fp !== 'string') continue;
    let dir = dirname(fp);
    for (let i = 0; i < 6; i++) {
      if (!dir || dir === dirname(dir)) break;
      if (existsSync(join(dir, '.git'))) return dir;
      dir = dirname(dir);
    }
  }
  return '';
}

export function listHandoffFilesForConv(convId) {
  if (!convId || /[/\\]|\.\./.test(convId)) return [];
  const brainDir = join(resolveAppDataDir(), 'brain', convId);
  if (!existsSync(brainDir)) return [];
  const earlier = findEarlierHandoffs(brainDir);
  const hasNumberedArchive = earlier.length > 0;
  const handoffFiles = [];
  const fixedNames = hasNumberedArchive
    ? ['handoff-latest.md', 'handoff-messages.md']
    : ['handoff-latest.md', 'handoff-chain-seed.md', 'handoff-messages.md'];
  for (const fname of fixedNames) {
    const fp = join(brainDir, fname);
    try {
      if (existsSync(fp)) {
        const st = statSync(fp);
        if (st.isFile()) {
          handoffFiles.push({
            name: fname,
            path: fp,
            uri: pathToFileURL(fp).href,
            bytes: st.size,
            updatedAt: new Date(st.mtimeMs).toISOString(),
            conversationId: convId,
          });
        }
      }
    } catch {
      // ignore
    }
  }
  for (const eh of earlier.slice().reverse()) {
    try {
      if (existsSync(eh)) {
        const st = statSync(eh);
        if (st.isFile()) {
          handoffFiles.push({
            name: basename(eh),
            path: eh,
            uri: pathToFileURL(eh).href,
            bytes: st.size,
            updatedAt: new Date(st.mtimeMs).toISOString(),
            conversationId: convId,
          });
        }
      }
    } catch {
      // ignore
    }
  }
  return handoffFiles;
}

function summarizeConversationCached(convId, brainDir, cfg, includeArtifacts = false) {
  const tp = join(brainDir, '.system_generated', 'logs', 'transcript.jsonl');
  if (!existsSync(tp)) return null;
  let tpStat;
  try {
    tpStat = statSync(tp);
  } catch {
    return null;
  }

  const sp = statePathFor(convId);
  let spKey = 'none';
  try {
    if (existsSync(sp)) {
      const ss = statSync(sp);
      spKey = `${ss.mtimeMs}:${ss.size}`;
    }
  } catch {
    // ignore
  }
  const cfgKey = `${cfg.softTokens}:${cfg.firmTokens}:${cfg.minGrowthAfterReset}:${cfg.softWindowRatio}:${cfg.firmWindowRatio}`;
  const cacheKey = `${tpStat.mtimeMs}:${tpStat.size}:${tpStat.ino}|${spKey}|${cfgKey}`;

  let base = null;
  const hit = summaryCache.get(convId);
  if (hit && hit.key === cacheKey) {
    base = hit.value;
  } else {
    const state = loadState(convId);
    let isSub = state.isSubagent;
    if (isSub === null || isSub === undefined) {
      isSub = isSubagentConversation(convId, tp);
    }
    const metrics = readLiveMetrics(tp, cfg, { needBaseline: Number(state.startTokens || 0) === 0 });
    const cur = Number(metrics.latestTokens || 0);
    const model = String(metrics.model || 'unknown');
    const { soft, firm, window: win } = resolveThresholds(model, cfg, Math.max(cur, Number(state.peakTokens || 0)));
    const cached = Number(metrics.latestCached || 0);
    const inp = Number(metrics.latestInput || 0);
    const outTok = Number(metrics.latestOutput || 0);
    const cachePct = cur > 0 ? Math.round((cached / cur) * 1000) / 10 : 0;
    const pace = Number(metrics.pacePerStep || 0);
    const startToks = Number(state.startTokens || 0) || Number(metrics.baselineTokens || 0) || cur;
    const peakToks = Math.max(Number(state.peakTokens || 0), cur);
    let compactions = Number(state.compactions || 0);
    if (compactions === 0 && Number(metrics.latestCheckpointStep ?? -1) >= 0) compactions = 1;

    const roomSoft = Math.max(0, soft - cur);
    const roomFirm = Math.max(0, firm - cur);
    const stepsToSoft = pace > 0 && roomSoft > 0 ? Math.max(1, Math.floor(roomSoft / pace)) : 0;
    const stepsToFirm = pace > 0 && roomFirm > 0 ? Math.max(1, Math.floor(roomFirm / pace)) : 0;

    let stage = 'healthy';
    if (cur >= firm) stage = 'firm';
    else if (cur >= soft) stage = 'soft';
    else if (compactions > 0 && cur < Math.max(Math.floor(soft / 2), 120_000)) stage = 'compacted';

    const chainMeta = readChainMeta(tp, brainDir);
    const hopSubagents = isSub ? [] : findHopSubagents(tp);

    base = {
      conversationId: convId,
      shortId: convId.slice(0, 8),
      title: firstUserPreview(tp) || `Session ${convId.slice(0, 8)}`,
      isSubagent: Boolean(isSub),
      rootConversationId: chainMeta.rootConversationId,
      sourceConversationId: chainMeta.sourceConversationId,
      handoffNum: chainMeta.handoffNum,
      subagents: hopSubagents,
      model,
      latestTokens: cur,
      latestInput: inp,
      latestCached: cached,
      latestOutput: outTok,
      cacheHitPct: cachePct,
      window: win,
      windowPct: win > 0 ? Math.round((cur / win) * 1000) / 10 : 0,
      softTokens: soft,
      firmTokens: firm,
      startTokens: startToks,
      peakTokens: peakToks,
      pacePerStep: pace,
      roomToSoft: roomSoft,
      roomToFirm: roomFirm,
      stepsToSoft,
      stepsToFirm,
      stage,
      compactions,
      softNotified: Boolean(state.softNotified),
      firmNotified: Boolean(state.firmNotified),
      stopEnforced: Boolean(state.stopEnforced),
      lastStepIndex: Number(metrics.latestStepIndex ?? -1),
      latestCheckpointStep: Number(metrics.latestCheckpointStep ?? -1),
      updatedAt: new Date(tpStat.mtimeMs).toISOString(),
      updatedEpoch: tpStat.mtimeMs,
      artifactDir: brainDir,
      transcriptPath: tp,
    };
    summaryCache.set(convId, { key: cacheKey, value: base });
    if (summaryCache.size > 256) {
      summaryCache.delete(summaryCache.keys().next().value);
    }
  }

  if (!includeArtifacts) return base;

  const earlier = findEarlierHandoffs(brainDir);
  const hasNumberedArchive = earlier.length > 0;
  const handoffFiles = [];
  const fixedNames = hasNumberedArchive
    ? ['handoff-latest.md', 'handoff-messages.md']
    : ['handoff-latest.md', 'handoff-chain-seed.md', 'handoff-messages.md'];
  for (const fname of fixedNames) {
    const fp = join(brainDir, fname);
    try {
      if (existsSync(fp)) {
        const st = statSync(fp);
        if (st.isFile()) {
          handoffFiles.push({
            name: fname,
            path: fp,
            uri: pathToFileURL(fp).href,
            bytes: st.size,
            updatedAt: new Date(st.mtimeMs).toISOString(),
          });
        }
      }
    } catch {
      // ignore
    }
  }
  for (const eh of earlier.slice().reverse()) {
    try {
      if (existsSync(eh)) {
        const st = statSync(eh);
        if (st.isFile()) {
          handoffFiles.push({
            name: basename(eh),
            path: eh,
            uri: pathToFileURL(eh).href,
            bytes: st.size,
            updatedAt: new Date(st.mtimeMs).toISOString(),
          });
        }
      }
    } catch {
      // ignore
    }
  }
  const hasLatest = isDraftFresh(brainDir, tp);
  const hasChainSeed = existsSync(join(brainDir, 'handoff-chain-seed.md'));
  const trajectory = readTokenSeriesCached(tp, 72);
  let handoffRedirect = null;
  try {
    const rp = join(brainDir, 'handoff-redirect.json');
    if (existsSync(rp)) {
      const rd = JSON.parse(readFileSync(rp, 'utf-8'));
      if (rd?.targetId && Date.now() - Number(rd.createdAt || 0) <= 25_000) {
        handoffRedirect = { targetId: String(rd.targetId), title: String(rd.title || ''), createdAt: Number(rd.createdAt) };
      }
    }
  } catch {
    // ignore
  }
  let pendingChain = null;
  try {
    const pp = join(brainDir, 'handoff-pending-chain.json');
    if (existsSync(pp)) {
      const pd = JSON.parse(readFileSync(pp, 'utf-8'));
      if (pd?.createdAt && Date.now() - Number(pd.createdAt || 0) <= 45_000) {
        pendingChain = {
          sourceId: String(pd.sourceId || convId),
          rootId: String(pd.rootId || ''),
          title: String(pd.title || ''),
          model: String(pd.model || ''),
          handoffNum: Number(pd.handoffNum || 1),
          archivePath: String(pd.archivePath || ''),
          createdAt: Number(pd.createdAt),
        };
      }
    }
  } catch {
    // ignore
  }
  return {
    ...base,
    handoffFiles,
    hasLatestHandoff: hasLatest,
    hasReadyChainSeed: hasChainSeed || hasLatest,
    handoffRedirect,
    pendingChain,
    uploadedImages: findUploadedImages(brainDir),
    trajectory,
  };
}

export function buildStatusSnapshot({ conversationId = null, includeSubagents = false, maxSessions = 15 } = {}) {
  const cfg = loadConfig();
  const brainRoot = join(resolveAppDataDir(), 'brain');
  const candidates = [];
  if (existsSync(brainRoot)) {
    for (const cid of readdirSync(brainRoot)) {
      const bdir = join(brainRoot, cid);
      const tp = join(bdir, '.system_generated', 'logs', 'transcript.jsonl');
      try {
        if (existsSync(tp)) {
          candidates.push([statSync(tp).mtimeMs, cid, bdir]);
        }
      } catch {
        // ignore
      }
    }
  }
  candidates.sort((a, b) => b[0] - a[0]);

  const sessions = [];
  for (const [, cid, bdir] of candidates.slice(0, maxSessions * 3)) {
    const s = summarizeConversationCached(cid, bdir, cfg, false);
    if (!s) continue;
    if (s.isSubagent && !includeSubagents && cid !== conversationId) continue;
    if (s.latestTokens <= 0 && cid !== conversationId) continue;
    sessions.push(s);
    if (sessions.length >= maxSessions) break;
  }

  const activeId = conversationId || (sessions[0]?.conversationId || '');
  let active = null;
  if (activeId) {
    const bdir = join(brainRoot, activeId);
    if (existsSync(bdir)) {
      active = summarizeConversationCached(activeId, bdir, cfg, true);
    }
  }

  // Ensure every conversation in the active chat's handoff chain is present in `sessions`,
  // even if older than `maxSessions`.
  const seenIds = new Set(sessions.map((s) => s.conversationId));
  if (active && !seenIds.has(active.conversationId)) {
    sessions.unshift(active);
    seenIds.add(active.conversationId);
  }
  const activeRoot = active?.rootConversationId || active?.conversationId || '';
  if (activeRoot) {
    for (const [, cid, bdir] of candidates) {
      if (seenIds.has(cid)) continue;
      if (cid === activeRoot || cid === active?.sourceConversationId) {
        const s = summarizeConversationCached(cid, bdir, cfg, false);
        if (s) {
          sessions.push(s);
          seenIds.add(cid);
        }
      }
    }
  }

  return {
    generatedAt: new Date().toISOString(),
    active,
    sessions,
    recentEvents: readRecentTelemetry(25),
    config: {
      softTokens: Number(cfg.softTokens),
      firmTokens: Number(cfg.firmTokens),
      minGrowthAfterReset: Number(cfg.minGrowthAfterReset),
      softWindowRatio: Number(cfg.softWindowRatio),
      firmWindowRatio: Number(cfg.firmWindowRatio),
      autoContinueAfterCompaction: Boolean(cfg.autoContinueAfterCompaction),
      enforceFirmOnStop: Boolean(cfg.enforceFirmOnStop),
      archiveSourceOnHandoff: Boolean(cfg.archiveSourceOnHandoff),
      skipSubagentsForNotices: Boolean(cfg.skipSubagentsForNotices),
      recoverSubagentsAfterCompaction: Boolean(cfg.recoverSubagentsAfterCompaction),
    },
  };
}

export function buildChainSeedText({
  lineagePath,
  rootConv,
  sourceConv,
  handoffNum,
  nowUtc,
  curTokens,
  archivePath,
  recordedBlock,
  modelHandoff = '',
}) {
  const hasHandoff = Boolean(String(modelHandoff || '').trim());
  const wakeupDirective = hasHandoff
    ? 'You are the same assistant continuing the same work for the same user.\n' +
      '- **Auto-continue immediately:** execute **## 8. Next step** below without waiting to be revived (pause only if Next step explicitly says to wait for the user, in which case reply concisely in 1-2 lines).\n' +
      '- **Act seamlessly:** respond as if you never lost context — do not summarize, acknowledge, or expose this internal handoff wrapper.'
    : 'You are the same assistant continuing the same work for the same user (quick transfer — no AI summary was written).\n' +
      '- **Reconstruct active state** from the latest verbatim user message, *What the User Last Read From You*, *Active Task Checklist*, and *Files Touched* below.\n' +
      '- **Auto-continue immediately:** if the latest user request has unfinished work, resume it right away without asking permission; if it was already completed, confirm readiness briefly in 1-2 lines.\n' +
      '- **Act seamlessly:** do not repeat your last reply or expose this internal transfer wrapper.';

  const tailBlock = hasHandoff
    ? `\n\n---\n\n## The Handoff (written by the previous context)\n\n${String(modelHandoff).trim()}\n`
    : '\n';

  return (
    `<!-- handoff-lineage: ${lineagePath} -->\n` +
    `This session continues earlier work from a ${hasHandoff ? 'context handoff' : 'Context Handoff quick transfer'}.\n` +
    `- Root conversation: \`${rootConv}\` | Source: \`${sourceConv}\`\n` +
    `- Handoff #${handoffNum}, written ${nowUtc} at ~${Number(curTokens || 0).toLocaleString('en-US')} tokens (${Math.floor(Number(curTokens || 0) / 1000)}k)\n` +
    `- Archived at: \`${archivePath}\`\n\n` +
    `${wakeupDirective}\n\n` +
    `${recordedBlock}${tailBlock}`
  );
}

export function buildFreshChainSeed(convId, { cwd = '', include = {} } = {}) {
  if (!convId || /[/\\]|\.\./.test(convId)) {
    throw new Error('Invalid conversationId.');
  }
  const brainDir = join(resolveAppDataDir(), 'brain', convId);
  const tp = join(brainDir, '.system_generated', 'logs', 'transcript.jsonl');
  if (!existsSync(tp)) {
    throw new Error('Transcript not found for conversation.');
  }
  if (isSubagentConversation(convId, tp) === true) {
    throw new Error('Refusing to chain handoff from inside a subagent conversation.');
  }

  const hasCustomFilter = Object.values(include).some((v) => v === false);
  const chainSeedFile = join(brainDir, 'handoff-chain-seed.md');
  const latestFile = join(brainDir, 'handoff-latest.md');
  const tpMtime = statSync(tp).mtimeMs;
  const freshDraft = include.summary !== false && isDraftFresh(brainDir, tp);
  const latestMtime = freshDraft ? statSync(latestFile).mtimeMs : 0;

  // Reuse handoff-chain-seed.md only when no custom filter is set and strictly fresher than transcript
  if (!hasCustomFilter && existsSync(chainSeedFile)) {
    const seedMtime = statSync(chainSeedFile).mtimeMs;
    if (seedMtime >= tpMtime && seedMtime >= latestMtime) {
      const seedTxt = readFileSync(chainSeedFile, 'utf-8').trim();
      if (seedTxt) {
        const meta = readChainMeta(tp, brainDir);
        return {
          hasModelHandoff: freshDraft,
          chars: seedTxt.length,
          seed: seedTxt,
          reused: true,
          rootConversationId: meta.rootConversationId || convId,
          handoffNum: Number(meta.handoffNum || 0) + 1,
        };
      }
    }
  }

  const cfg = loadConfig();
  const parsed = parseTranscriptFull(tp, cfg);
  const effectiveCwd = include.git === false ? '' : cwd || inferFallbackCwd(parsed);
  const gitState = effectiveCwd ? collectGitState(effectiveCwd) : '';
  const recorded = formatRecordedBlock(parsed, gitState, brainDir, cfg, {
    saveArchive: true,
    includeSkillBodies: 'active',
    include,
  });
  const priorNum = Number(parsed.handoffNum || 0);
  let handoffNum = priorNum + 1;
  while (existsSync(join(brainDir, `handoff-${handoffNum}.md`))) handoffNum++;
  const archivePath = join(brainDir, `handoff-${handoffNum}.md`);
  const rootConv = parsed.rootConversationId || convId;
  const lineagePath = join(brainDir, 'handoff-lineage.json');
  const earlierHandoffs = findEarlierHandoffs(brainDir, parsed.earlierHandoffs);
  if (!earlierHandoffs.includes(archivePath)) earlierHandoffs.push(archivePath);

  const lineageData = {
    handoffNum,
    rootConversationId: rootConv,
    sourceConversationId: convId,
    transcriptChain: parsed.transcriptChain.length ? parsed.transcriptChain : [parsed.fullTranscriptPath],
    userMessages: include.messages === false ? [] : parsed.userMessages,
    skillsLoaded: include.skills === false ? [] : parsed.skillsLoaded,
    approvedPlan: parsed.approvedPlan || '',
    approvedPlanPath: parsed.approvedPlanPath || '',
    taskList: parsed.taskList || [],
    earlierHandoffs: earlierHandoffs.slice(-6),
    createdAtUtc: new Date().toISOString(),
  };
  writeFileSync(lineagePath, JSON.stringify(lineageData, null, 2) + '\n', 'utf-8');

  const modelHandoff = freshDraft ? readFileSync(latestFile, 'utf-8').trim() : '';
  const nowUtc = new Date().toISOString().replace('T', ' ').slice(0, 16) + ' UTC';
  const curTokens = Number(parsed.latestTokens || 0);
  const seedTxt = buildChainSeedText({
    lineagePath,
    rootConv,
    sourceConv: convId,
    handoffNum,
    nowUtc,
    curTokens,
    archivePath,
    recordedBlock: recorded,
    modelHandoff,
  });

  writeFileSync(archivePath, seedTxt, 'utf-8');
  writeFileSync(chainSeedFile, seedTxt, 'utf-8');
  return {
    hasModelHandoff: Boolean(modelHandoff),
    chars: seedTxt.length,
    seed: seedTxt,
    reused: false,
    handoffNum,
    rootConversationId: rootConv,
    archivePath,
    model: parsed.model || 'pro',
    curTokens,
  };
}

export function formatPortableContextSnapshot({
  parsed,
  gitState = '',
  cwd = '',
  model = '',
  curTokens = 0,
  nowUtc = '',
  modelHandoff = '',
  cfg = DEFAULT_CONFIG,
  include = {},
}) {
  const incSummary = include.summary === true && Boolean(String(modelHandoff || '').trim());
  const incMessages = include.messages !== false;
  const incFiles = include.files !== false;
  const incGit = include.git !== false;
  const incSkills = include.skills !== false;
  const incCommands = include.commands !== false;

  const metaParts = [];
  if (model && model !== 'unknown') metaParts.push(`**Model:** ${model}`);
  if (Number(curTokens || 0) > 0) {
    metaParts.push(`**Context:** ~${Number(curTokens).toLocaleString('en-US')} tokens`);
  }
  if (nowUtc) metaParts.push(`**Captured:** ${nowUtc}`);

  const headerLines = ['# Session Context'];
  const bullets = [];
  if (metaParts.length) bullets.push(`- ${metaParts.join(' | ')}`);
  if (cwd) bullets.push(`- **Workspace:** \`${cwd}\``);
  if (bullets.length) headerLines.push('', ...bullets);

  const sections = [headerLines.join('\n')];
  const includedSections = [];

  if (incSummary) {
    sections.push(`## Summary (8-Section Draft)\n\n${String(modelHandoff).trim()}`);
    includedSections.push('summary');
  }

  if (incMessages) {
    const msgs = parsed.userMessages || [];
    const maxTotal = Number(cfg.maxUserMessagesChars || 12_000);
    const maxSingle = Number(cfg.maxSingleMessageChars || 2_000);
    const formattedMsgs = [];
    let omitted = 0;

    if (msgs.length) {
      const clip = (t) => (t.length <= maxSingle ? t : `${t.slice(0, maxSingle)} ...[truncated]`);
      const firstTxt = clip(msgs[0].text);
      let used = firstTxt.length;
      const tail = [];
      for (let idx = msgs.length - 1; idx >= 1; idx--) {
        const c = clip(msgs[idx].text);
        if (used + c.length > maxTotal) {
          omitted = idx;
          break;
        }
        tail.push([idx + 1, c]);
        used += c.length;
      }
      tail.reverse();
      formattedMsgs.push([1, firstTxt], ...tail);
    }

    if (formattedMsgs.length) {
      let hdr = '## User Messages';
      if (omitted) {
        hdr += `\n*(first message + latest ${formattedMsgs.length - 1}; ${omitted} middle message(s) omitted)*`;
      }
      const body = formattedMsgs
        .map(([n, t]) => `${n}. ${t.replace(/\r?\n/g, '\n   ')}`)
        .join('\n');
      sections.push(`${hdr}\n${body}`);
      includedSections.push('messages');
    }

    if (parsed.approvedPlan) {
      const maxPlan = Number(cfg.maxPlanChars || 8_000);
      let planTxt = String(parsed.approvedPlan).trim();
      if (planTxt.length > maxPlan) {
        planTxt = `${planTxt.slice(0, maxPlan)}\n...[truncated]`;
      }
      sections.push(`## Active Plan\n${planTxt}`);
    }

    if (parsed.taskList?.length) {
      const tl = parsed.taskList.slice(-30).map((t) => `- [${t.status}] ${t.title}`).join('\n');
      sections.push(`## Task Checklist\n${tl}`);
    }

    if (parsed.lastReply) {
      let lr = parsed.lastReply;
      if (lr.length > 2500) lr = `...[earlier lines truncated]\n${lr.slice(-2500)}`;
      sections.push(`## Latest Assistant Reply\n${lr}`);
    }
  }

  if (incGit && gitState) {
    sections.push(`## Git State\n\`\`\`text\n${gitState}\n\`\`\``);
    includedSections.push('git');
  }

  const edited = incFiles ? parsed.filesEdited || [] : [];
  const read = incFiles ? parsed.filesRead || [] : [];
  if (edited.length || read.length) {
    const fl = [];
    if (edited.length) {
      const extra = edited.length > 25 ? ` *(+${edited.length - 25} earlier omitted)*` : '';
      fl.push(`**Edited/Written${extra}:**\n${edited.slice(-25).map((p) => `- \`${p}\``).join('\n')}`);
    }
    if (read.length) {
      const extra = read.length > 25 ? ` *(+${read.length - 25} earlier omitted)*` : '';
      fl.push(`**Read${extra}:**\n${read.slice(-25).map((p) => `- \`${p}\``).join('\n')}`);
    }
    sections.push(`## Files Touched\n${fl.join('\n\n')}`);
    includedSections.push('files');
  }

  if (incCommands && parsed.commands?.length) {
    const cmdLines = parsed.commands.map((c) => {
      const tag = c.exitCode === 0 ? 'ok' : c.exitCode !== null ? `exit ${c.exitCode}` : 'run';
      const label = c.summary || c.command;
      return `- [${tag}] ${label}: \`${c.command}\``;
    });
    sections.push(`## Recent Commands\n${cmdLines.join('\n')}`);
    includedSections.push('commands');
  }

  if (incSkills && parsed.skillsLoaded?.length) {
    const sk = parsed.skillsLoaded.map(([name, spath]) => `- \`${name}\` (\`${spath}\`)`).join('\n');
    sections.push(`## Active Skills\n${sk}`);
    includedSections.push('skills');
  }

  return {
    markdown: `${sections.join('\n\n')}\n`,
    sections: includedSections,
  };
}

export function buildContextSnapshot(convId, { cwd = '', include = {} } = {}) {
  if (!convId || /[/\\]|\.\./.test(convId)) {
    throw new Error('Invalid conversationId.');
  }
  const brainDir = join(resolveAppDataDir(), 'brain', convId);
  const tp = join(brainDir, '.system_generated', 'logs', 'transcript.jsonl');
  if (!existsSync(tp)) {
    throw new Error('Transcript not found for conversation.');
  }

  const cfg = loadConfig();
  const parsed = parseTranscriptFull(tp, cfg);
  const effectiveCwd = cwd || inferFallbackCwd(parsed);
  const gitState = include.git !== false && effectiveCwd ? collectGitState(effectiveCwd) : '';
  const hasFreshDraft = isDraftFresh(brainDir, tp);
  const modelHandoff = include.summary === true && hasFreshDraft ? readLatestHandoffArtifact(brainDir) : '';
  const nowUtc = new Date().toISOString().replace('T', ' ').slice(0, 16) + ' UTC';
  const curTokens = Number(parsed.latestTokens || 0);
  const model = parsed.model || '';

  const { markdown, sections } = formatPortableContextSnapshot({
    parsed,
    gitState,
    cwd: effectiveCwd,
    model,
    curTokens,
    nowUtc,
    modelHandoff,
    cfg,
    include,
  });

  return {
    markdown,
    chars: markdown.length,
    hasFreshDraft,
    includedDraft: Boolean(modelHandoff),
    model,
    curTokens,
    sections,
  };
}

export function findHopSubagents(transcriptPath) {
  const out = [];
  const seen = new Set();
  if (!transcriptPath || !existsSync(transcriptPath)) return out;
  let pending = [];
  try {
    for (const line of readFileSync(transcriptPath, 'utf-8').split(/\r?\n/)) {
      if (!line.trim()) continue;
      let d;
      try {
        d = JSON.parse(line);
      } catch {
        continue;
      }
      if (d.type === 'PLANNER_RESPONSE') {
        pending = [];
        for (const tc of d.tool_calls || []) {
          if (tc.name === 'invoke_subagent') {
            const args = tc.args || {};
            pending.push({
              role: String(decodeArg(args.Role) || '').trim(),
              type: String(decodeArg(args.TypeName) || '').trim(),
            });
          } else {
            pending.push(null);
          }
        }
      } else if (d.type === 'GENERIC' && pending.length) {
        const info = pending.shift();
        if (info) {
          const m = SUBAGENT_ID_RE.exec(String(d.content || ''));
          if (m && m[1] && !seen.has(m[1])) {
            seen.add(m[1]);
            out.push({
              conversationId: m[1],
              shortId: m[1].slice(0, 8),
              role: info.role || info.type || 'Subagent',
              type: info.type || 'subagent',
            });
          }
        }
      }
    }
  } catch {
    // ignore
  }
  return out;
}

export function searchChainTranscripts(
  hops,
  { query = '', includeSubagents = true, caseSensitive = false, maxPerConv = 25, maxResults = 200 } = {},
) {
  const q = String(query || '').trim();
  const empty = { query: q, totalMatches: 0, truncated: false, hopCount: hops.length, subagentCount: 0, groups: [] };
  if (!q || q.length < 2) return empty;

  const brainRoot = join(resolveAppDataDir(), 'brain');
  const needle = caseSensitive ? q : q.toLowerCase();
  const targets = [];
  const seenIds = new Set();
  let subagentCount = 0;

  for (const h of hops) {
    if (!h?.conversationId || seenIds.has(h.conversationId)) continue;
    seenIds.add(h.conversationId);
    const label = Number(h.handoffNum || 0) > 0 ? `Handoff #${h.handoffNum}` : 'Original';
    targets.push({
      conversationId: h.conversationId,
      hopLabel: label,
      isSubagent: false,
      parentHopLabel: '',
      roleTitle: h.title || label,
    });
    if (includeSubagents) {
      const tp = join(brainRoot, h.conversationId, '.system_generated', 'logs', 'transcript.jsonl');
      for (const sa of findHopSubagents(tp)) {
        if (seenIds.has(sa.conversationId)) continue;
        seenIds.add(sa.conversationId);
        subagentCount += 1;
        targets.push({
          conversationId: sa.conversationId,
          hopLabel: sa.role,
          isSubagent: true,
          parentHopLabel: label,
          roleTitle: sa.role,
        });
      }
    }
  }

  const groups = [];
  let totalMatches = 0;
  let truncated = false;

  for (const tgt of targets) {
    if (totalMatches >= maxResults) {
      truncated = true;
      break;
    }
    const logDir = join(brainRoot, tgt.conversationId, '.system_generated', 'logs');
    const fullTp = join(logDir, 'transcript_full.jsonl');
    const compactTp = join(logDir, 'transcript.jsonl');
    const tp = existsSync(fullTp) ? fullTp : compactTp;
    if (!existsSync(tp)) continue;

    const matches = [];
    let groupTotal = 0;
    let skippedFirstSeed = false;
    try {
      for (const line of readFileSync(tp, 'utf-8').split(/\r?\n/)) {
        if (!line.trim()) continue;
        let d;
        try {
          d = JSON.parse(line);
        } catch {
          continue;
        }
        let role = '';
        let text = '';
        if (d.type === 'USER_INPUT' && d.source === 'USER_EXPLICIT') {
          role = 'user';
          text = extractUserText(String(d.content || ''));
          if (!skippedFirstSeed && text.includes('<!-- handoff-lineage:')) {
            skippedFirstSeed = true;
            continue;
          }
        } else if (d.type === 'PLANNER_RESPONSE') {
          role = 'assistant';
          text = String(d.content || '').trim();
        } else {
          continue;
        }
        if (!text) continue;

        const hay = caseSensitive ? text : text.toLowerCase();
        let pos = 0;
        let perMsg = 0;
        while (perMsg < 3) {
          const idx = hay.indexOf(needle, pos);
          if (idx === -1) break;
          groupTotal += 1;
          if (matches.length < maxPerConv && totalMatches < maxResults) {
            const start = Math.max(0, idx - 54);
            const end = Math.min(text.length, idx + q.length + 78);
            const clean = (s) => s.replace(/\s+/g, ' ');
            const before = (start > 0 ? '…' : '') + clean(text.slice(start, idx));
            const match = clean(text.slice(idx, idx + q.length));
            const after = clean(text.slice(idx + q.length, end)) + (end < text.length ? '…' : '');
            matches.push({ role, step: Number(d.step_index ?? 0), before, match, after });
            totalMatches += 1;
          } else {
            truncated = true;
          }
          perMsg += 1;
          pos = idx + q.length;
        }
      }
    } catch {
      // ignore
    }
    if (matches.length) {
      groups.push({
        conversationId: tgt.conversationId,
        hopLabel: tgt.hopLabel,
        isSubagent: tgt.isSubagent,
        parentHopLabel: tgt.parentHopLabel,
        totalInConv: groupTotal,
        matches,
      });
    }
  }

  return { query: q, totalMatches, truncated, hopCount: hops.length, subagentCount, groups };
}

export function readStdinUtf8() {
  try {
    return readFileSync(0, 'utf-8');
  } catch {
    return '';
  }
}

export function writeAsciiJson(obj) {
  // Pure 7-bit ASCII JSON escapes all non-ASCII chars as \uXXXX — bulletproof across every OS/locale
  const json = JSON.stringify(obj).replace(/[\u007f-\uffff]/g, (ch) =>
    '\\u' + ch.charCodeAt(0).toString(16).padStart(4, '0'),
  );
  process.stdout.write(json);
}
