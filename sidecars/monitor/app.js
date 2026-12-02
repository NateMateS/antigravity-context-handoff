(function () {
  const sc = window.sidecar;
  const hostConvId = sc?.conversationId || '';
  let selectedConvId = hostConvId;
  let activeTab = 'monitor';
  let lastSnapshot = null;
  let lastEtag = '';
  let pollInFlight = false;
  let busyAction = false;
  let settingsInitialized = false;
  let activeWorkspaceCwd = '';
  let previewText = '';

  const $ = (id) => document.getElementById(id);

  function esc(s) {
    return String(s ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function fmtTokens(n) {
    const v = Number(n || 0);
    if (!v) return '0';
    if (v >= 1_000_000) {
      const m = v / 1_000_000;
      return Number.isInteger(m) ? `${m}M` : `${m.toFixed(1)}M`;
    }
    if (v >= 100_000) return `${Math.round(v / 1000)}k`;
    if (v >= 1000) return `${(v / 1000).toFixed(1)}k`;
    return String(v);
  }

  function fmtBytes(b) {
    if (b >= 1024 * 1024) return `${(b / (1024 * 1024)).toFixed(1)} MB`;
    if (b >= 1024) return `${Math.round(b / 1024)} KB`;
    return `${b} B`;
  }

  function fmtAgo(iso) {
    if (!iso) return '';
    const ms = Date.now() - Date.parse(iso);
    if (!Number.isFinite(ms) || ms < 0) return 'now';
    const s = Math.floor(ms / 1000);
    if (s < 12) return 'just now';
    if (s < 60) return `${s}s ago`;
    const m = Math.floor(s / 60);
    if (m < 60) return `${m}m ago`;
    const h = Math.floor(m / 60);
    if (h < 24) return `${h}h ago`;
    return `${Math.floor(h / 24)}d ago`;
  }

  function stageLabel(stage, compactions) {
    if (stage === 'firm') return 'Firm threshold';
    if (stage === 'soft') return 'Soft threshold';
    if (stage === 'compacted') return `Compacted #${compactions}`;
    return 'Healthy';
  }

  function stageColorVar(stage) {
    if (stage === 'firm') return 'var(--danger)';
    if (stage === 'soft') return 'var(--warn)';
    if (stage === 'compacted') return 'var(--info)';
    return 'var(--ok)';
  }

  function showToast(kind, text, actionBtn = null) {
    const el = $('toast');
    el.className = `toast ${kind === 'ok' ? 'ok' : kind === 'err' ? 'err' : ''}`;
    el.innerHTML = `<span>${esc(text)}</span>`;
    if (actionBtn) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'link-btn';
      btn.textContent = actionBtn.label;
      btn.addEventListener('click', actionBtn.onClick);
      el.appendChild(btn);
    }
    el.classList.remove('hidden');
  }

  function describeEvent(ev) {
    const name = ev.event || 'event';
    if (name === 'compaction_auto_continue' || name === 'compaction_detected') {
      const before = fmtTokens(ev.beforeTokens);
      const after = ev.afterTokens ? ` → ${fmtTokens(ev.afterTokens)}` : ' (zero-lag)';
      return {
        label: `Compaction #${ev.compactionNum ?? 1}`,
        detail: `${before}${after}`,
        kind: 'compacted',
      };
    }
    if (name === 'firm_notice') {
      return { label: 'Firm threshold reached', detail: fmtTokens(ev.tokens), kind: 'firm' };
    }
    if (name === 'soft_notice') {
      return { label: 'Soft threshold reached', detail: fmtTokens(ev.tokens), kind: 'soft' };
    }
    if (name === 'stop_firm_enforced') {
      return { label: 'Stop guard prompted state flush', detail: fmtTokens(ev.tokens), kind: 'firm' };
    }
    if (name === 'handoff_prepared_for_compact') {
      return { label: `Handoff #${ev.handoffNum ?? 1} staged`, detail: 'Ready to compact or chain', kind: 'healthy' };
    }
    if (name === 'chained_handoff_created') {
      return { label: `Chained handoff #${ev.handoffNum ?? 1}`, detail: 'Fresh conversation started', kind: 'healthy' };
    }
    return { label: name.replace(/_/g, ' '), detail: '', kind: 'neutral' };
  }

  function populateSettings(cfg) {
    if (!cfg) return;
    $('cfg-soft').value = String(Math.round(cfg.softTokens / 1000));
    $('cfg-firm').value = String(Math.round(cfg.firmTokens / 1000));
    $('cfg-growth').value = String(Math.round(cfg.minGrowthAfterReset / 1000));
    $('cfg-autocont').checked = Boolean(cfg.autoContinueAfterCompaction);
    $('cfg-stop').checked = Boolean(cfg.enforceFirmOnStop);
  }

  function syncThemeFromHost() {
    const raw = getComputedStyle(document.documentElement).getPropertyValue('--background').trim();
    if (!raw) return;
    const m = /^#([0-9a-f]{6})$/i.exec(raw);
    let r, g, b;
    if (m) {
      r = parseInt(m[1].slice(0, 2), 16);
      g = parseInt(m[1].slice(2, 4), 16);
      b = parseInt(m[1].slice(4, 6), 16);
    } else {
      const rgb = /rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/.exec(raw);
      if (!rgb) return;
      r = Number(rgb[1]);
      g = Number(rgb[2]);
      b = Number(rgb[3]);
    }
    const lum = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
    document.documentElement.dataset.theme = lum < 0.5 ? 'dark' : 'light';
  }

  window.addEventListener('message', (e) => {
    if (e.data?.type === 'theme-change') {
      queueMicrotask(syncThemeFromHost);
    }
  });
  queueMicrotask(syncThemeFromHost);

  function buildTrajectorySvg(act, widthPx) {
    const pts = act.trajectory?.points || [];
    const ckpts = act.trajectory?.checkpoints || [];
    if (pts.length < 2) return '';

    const W = Math.max(240, Math.round(widthPx || $('monitor-root')?.clientWidth || 440));
    const H = 108;
    const padT = 14;
    const padB = 8;
    const padR = 4;
    const plotW = W - padR;
    const plotH = H - padT - padB;

    const maxData = Math.max(...pts.map((p) => p.total), act.firmTokens * 1.08);
    const yMax = Math.min(act.window, Math.max(maxData * 1.08, act.softTokens * 1.15));
    const minStep = pts[0].step;
    const maxStep = Math.max(minStep + 1, pts[pts.length - 1].step);

    const xOf = (step) => ((step - minStep) / (maxStep - minStep)) * plotW;
    const yOf = (tok) => padT + plotH - Math.min(1, Math.max(0, tok / yMax)) * plotH;

    const coords = pts.map((p) => ({ ...p, x: xOf(p.step), y: yOf(p.total) }));
    const lineD = coords.map((c, i) => `${i === 0 ? 'M' : 'L'}${c.x.toFixed(1)},${c.y.toFixed(1)}`).join(' ');
    const areaD = `${lineD} L${coords[coords.length - 1].x.toFixed(1)},${H - padB} L${coords[0].x.toFixed(1)},${H - padB} Z`;

    const ySoft = yOf(act.softTokens);
    const yFirm = yOf(act.firmTokens);
    const strokeCol = stageColorVar(act.stage);
    const last = coords[coords.length - 1];
    const lastPct = last.total > 0 ? Math.round((last.cached / last.total) * 100) : 0;

    const ckptLines = ckpts
      .filter((s) => s >= minStep && s <= maxStep)
      .map((s, idx) => {
        const cx = xOf(s);
        const labelX = cx > plotW - 26 ? cx - 18 : cx + 5;
        return `
          <line x1="${cx.toFixed(1)}" y1="${padT}" x2="${cx.toFixed(1)}" y2="${H - padB}" stroke="var(--info)" stroke-opacity="0.48" stroke-width="1" stroke-dasharray="2 3"/>
          <text x="${labelX.toFixed(1)}" y="${padT + 9}" fill="var(--info)" font-size="10" font-family="var(--mono)">C${idx + 1}</text>
        `;
      })
      .join('');

    return `
      <div class="chart-block">
        <div class="chart-head">
          <span>Session trajectory</span>
          <span id="chart-readout" class="chart-readout num">Step #${last.step} · ${fmtTokens(last.total)} (${lastPct}% cached)</span>
        </div>
        <svg id="trajectory-svg" class="chart-svg" viewBox="0 0 ${W} ${H}" width="100%" height="${H}" data-w="${W}" role="img" aria-label="Context token trajectory over session steps">
          <defs>
            <linearGradient id="chAreaGrad" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stop-color="${strokeCol}" stop-opacity="0.18"/>
              <stop offset="100%" stop-color="${strokeCol}" stop-opacity="0.0"/>
            </linearGradient>
          </defs>
          <line x1="0" y1="${yFirm.toFixed(1)}" x2="${plotW}" y2="${yFirm.toFixed(1)}" stroke="var(--danger)" stroke-opacity="0.30" stroke-width="1" stroke-dasharray="3 4"/>
          <text x="${plotW - 2}" y="${Math.max(10, yFirm - 4).toFixed(1)}" text-anchor="end" fill="var(--danger)" fill-opacity="0.72" font-size="10" font-family="var(--mono)">firm ${fmtTokens(act.firmTokens)}</text>
          <line x1="0" y1="${ySoft.toFixed(1)}" x2="${plotW}" y2="${ySoft.toFixed(1)}" stroke="var(--warn)" stroke-opacity="0.34" stroke-width="1" stroke-dasharray="3 4"/>
          <text x="${plotW - 2}" y="${Math.max(10, ySoft - 4).toFixed(1)}" text-anchor="end" fill="var(--warn)" fill-opacity="0.78" font-size="10" font-family="var(--mono)">soft ${fmtTokens(act.softTokens)}</text>
          ${ckptLines}
          <path d="${areaD}" fill="url(#chAreaGrad)"/>
          <path d="${lineD}" fill="none" stroke="${strokeCol}" stroke-width="1.75" stroke-linejoin="round" stroke-linecap="round"/>
          <line id="chart-cursor" x1="${last.x.toFixed(1)}" y1="${padT}" x2="${last.x.toFixed(1)}" y2="${H - padB}" stroke="var(--fg)" stroke-opacity="0" stroke-width="1"/>
          <circle id="chart-dot" cx="${last.x.toFixed(1)}" cy="${last.y.toFixed(1)}" r="3.5" fill="${strokeCol}" stroke="var(--bg)" stroke-width="1.75"/>
        </svg>
      </div>
    `;
  }

  function bindTrajectoryHover(act) {
    const svg = $('trajectory-svg');
    const readout = $('chart-readout');
    const dot = $('chart-dot');
    const cursor = $('chart-cursor');
    const pts = act.trajectory?.points || [];
    if (!svg || !readout || pts.length < 2) return;

    const W = Number(svg.getAttribute('data-w')) || 440;
    const H = 108;
    const padT = 14;
    const padB = 8;
    const plotW = W - 4;
    const plotH = H - padT - padB;
    const maxData = Math.max(...pts.map((p) => p.total), act.firmTokens * 1.08);
    const yMax = Math.min(act.window, Math.max(maxData * 1.08, act.softTokens * 1.15));
    const minStep = pts[0].step;
    const maxStep = Math.max(minStep + 1, pts[pts.length - 1].step);
    const coords = pts.map((p) => ({
      ...p,
      x: ((p.step - minStep) / (maxStep - minStep)) * plotW,
      y: padT + plotH - Math.min(1, Math.max(0, p.total / yMax)) * plotH,
    }));

    const showPoint = (c, hovering) => {
      const pct = c.total > 0 ? Math.round((c.cached / c.total) * 100) : 0;
      readout.textContent = `Step #${c.step} · ${fmtTokens(c.total)} (${pct}% cached)`;
      dot.setAttribute('cx', c.x.toFixed(1));
      dot.setAttribute('cy', c.y.toFixed(1));
      cursor.setAttribute('x1', c.x.toFixed(1));
      cursor.setAttribute('x2', c.x.toFixed(1));
      cursor.setAttribute('stroke-opacity', hovering ? '0.22' : '0');
    };

    svg.addEventListener('pointermove', (e) => {
      const rect = svg.getBoundingClientRect();
      if (!rect.width) return;
      const rx = ((e.clientX - rect.left) / rect.width) * W;
      let best = coords[0];
      let bestDist = Infinity;
      for (const c of coords) {
        const d = Math.abs(c.x - rx);
        if (d < bestDist) {
          bestDist = d;
          best = c;
        }
      }
      showPoint(best, true);
    });

    svg.addEventListener('pointerleave', () => {
      showPoint(coords[coords.length - 1], false);
    });
  }

  const ICONS = {
    handoff: '<svg viewBox="0 0 16 16"><path d="M3 4.5h10M3 8h7M3 11.5h5M11.5 9.5 14 12l-2.5 2.5"/></svg>',
    newChat: '<svg viewBox="0 0 16 16"><path d="M5 11 11.5 4.5M6.5 4.5h5v5"/></svg>',
    compact: '<svg viewBox="0 0 16 16"><path d="M3 5.5h10M5 8h6M3 10.5h10"/></svg>',
  };

  function renderMonitor(snap) {
    const act = snap.active;
    if (!act) {
      $('hdr-title').textContent = 'Context Handoff';
      $('monitor-root').innerHTML = '<div class="empty">Waiting for the first model step in this conversation.</div>';
      return;
    }

    $('hdr-title').textContent = act.title || 'Context Handoff';
    $('hdr-title').title = act.title || '';

    const win = Math.max(1, act.window);
    const cachedPct = Math.min(100, (act.latestCached / win) * 100);
    const newPct = Math.min(100 - cachedPct, (act.latestInput / win) * 100);
    const softPct = Math.min(92, Math.max(8, (act.softTokens / win) * 100));
    const firmPct = Math.min(95, Math.max(softPct + 12, (act.firmTokens / win) * 100));

    const roomLine =
      act.stage === 'firm'
        ? `Past firm by ${fmtTokens(act.latestTokens - act.firmTokens)}`
        : act.stage === 'soft'
        ? `${fmtTokens(act.roomToFirm)} before firm${act.stepsToFirm ? ` (~${act.stepsToFirm} steps)` : ''}`
        : `${fmtTokens(act.roomToSoft)} before soft${act.stepsToSoft ? ` (~${act.stepsToSoft} steps)` : ''}`;

    const advice =
      act.isSubagent
        ? 'Subagent context — handoff actions are disabled here.'
        : act.stage === 'firm'
        ? 'Past firm threshold. Stage a handoff now, then compact or continue in a fresh chat.'
        : act.stage === 'soft'
        ? 'Inside soft zone. Finish the current unit of work, then stage a handoff or compact before fresh reading.'
        : 'Healthy headroom. Stage a handoff anytime if you want a clean checkpoint before a major phase.';

    const evs = (snap.recentEvents || [])
      .filter((e) => !e.conversationId || e.conversationId === act.conversationId)
      .slice(0, 8);
    const fallbackEvs = evs.length ? evs : (snap.recentEvents || []).slice(0, 6);

    const primaryPrepare = act.stage === 'soft' || act.stage === 'firm';
    const disabled = act.isSubagent || busyAction;

    $('monitor-root').innerHTML = `
      <div class="hero">
        <div class="hero-row">
          <div class="hero-figure">
            <span class="hero-num num">${fmtTokens(act.latestTokens)}</span>
            <span class="hero-denom num">/ ${fmtTokens(act.window)}</span>
            <span class="hero-pct num">${act.windowPct}%</span>
          </div>
          <span class="status-ind">
            <span class="status-dot ${esc(act.stage)}"></span>
            <span>${esc(stageLabel(act.stage, act.compactions))}</span>
          </span>
        </div>

        <div class="hero-meta">
          <span class="hero-model">${esc(act.model)}</span>
          <span class="num">${esc(roomLine)} · ${fmtAgo(act.updatedAt)}</span>
        </div>

        <div class="gauge">
          <div class="gauge-track">
            <div class="gauge-fill-cached ${esc(act.stage)} ${newPct < 0.2 ? 'solo' : ''}" style="width:${cachedPct.toFixed(2)}%"></div>
            ${newPct >= 0.2 ? `<div class="gauge-fill-new" style="left:${cachedPct.toFixed(2)}%;width:${newPct.toFixed(2)}%"></div>` : ''}
            <span class="gauge-tick soft" style="left:${softPct}%"></span>
            <span class="gauge-tick firm" style="left:${firmPct}%"></span>
          </div>
          <div class="gauge-axis num">
            <span class="axis-mark left">0</span>
            <span class="axis-mark soft" style="left:${softPct}%">${fmtTokens(act.softTokens)} soft</span>
            <span class="axis-mark firm" style="left:${firmPct}%">${fmtTokens(act.firmTokens)} firm</span>
            <span class="axis-mark right">${fmtTokens(act.window)}</span>
          </div>
        </div>

        ${buildTrajectorySvg(act)}
      </div>

      <div class="metrics">
        <div class="metric">
          <div class="m-label">Cache</div>
          <div class="m-val num">${act.cacheHitPct}%</div>
          <div class="m-sub num">${fmtTokens(act.latestCached)} cached</div>
        </div>
        <div class="metric">
          <div class="m-label">Pace</div>
          <div class="m-val num">${act.pacePerStep > 0 ? `${fmtTokens(act.pacePerStep)}` : '—'}</div>
          <div class="m-sub">${act.pacePerStep > 0 ? 'per step (med)' : 'calibrating'}</div>
        </div>
        <div class="metric">
          <div class="m-label">Peak</div>
          <div class="m-val num">${fmtTokens(act.peakTokens)}</div>
          <div class="m-sub num">start ${fmtTokens(act.startTokens)}</div>
        </div>
        <div class="metric">
          <div class="m-label">Compactions</div>
          <div class="m-val num">${act.compactions}</div>
          <div class="m-sub">${act.hasLatestHandoff ? 'draft staged' : 'no draft'}</div>
        </div>
      </div>

      <div class="actions-sec">
        <p class="advice">${esc(advice)}</p>
        <div class="act-row">
          <button type="button" class="act-btn ${primaryPrepare ? 'tonal' : ''}" id="btn-prepare" ${disabled ? 'disabled' : ''}>
            ${ICONS.handoff}<span>Prepare handoff</span>
          </button>
          <button type="button" class="act-btn" id="btn-chain" ${disabled ? 'disabled' : ''}>
            ${act.hasReadyChainSeed ? '<span class="ready-pip"></span>' : ''}${ICONS.newChat}<span>${act.hasReadyChainSeed ? 'Continue in new chat' : 'New chat with record'}</span>
          </button>
          <button type="button" class="act-btn" id="btn-compact" ${disabled ? 'disabled' : ''}>
            ${ICONS.compact}<span>Compact</span>
          </button>
        </div>
      </div>

      <div class="timeline-sec">
        <div class="sec-kicker">Activity</div>
        ${
          fallbackEvs.length
            ? `<div class="timeline">${fallbackEvs
                .map((e) => {
                  const d = describeEvent(e);
                  return `<div class="tl-item">
                    <span class="tl-dot ${esc(d.kind)}"></span>
                    <div class="tl-text"><strong>${esc(d.label)}</strong>${d.detail ? ` · <span class="num">${esc(d.detail)}</span>` : ''}</div>
                    <span class="tl-time num">${fmtAgo(e.ts)}</span>
                  </div>`;
                })
                .join('')}</div>`
            : '<div class="empty">No threshold or compaction events recorded yet.</div>'
        }
      </div>
    `;

    bindTrajectoryHover(act);
    bindActionButtons(act);
  }

  function renderArchives(snap) {
    const act = snap.active;
    const files = act?.handoffFiles || [];
    $('cnt-archives').textContent = files.length ? String(files.length) : '';

    if (!act || !files.length) {
      $('archives-list').innerHTML =
        '<div class="empty">No handoff archives saved for this session yet. They appear automatically after compaction or preparing a handoff.</div>';
      return;
    }

    $('archives-list').innerHTML = `
      <div class="flat-list">
        ${files
          .map(
            (f) => `<div class="flat-row">
              <div class="flat-main">
                <div class="flat-title mono">${esc(f.name)}</div>
                <div class="flat-sub num"><span>${fmtBytes(f.bytes)}</span><span>·</span><span>${fmtAgo(f.updatedAt)}</span></div>
              </div>
              <div class="flat-right">
                <button type="button" class="link-btn" data-preview="${esc(f.name)}">Preview</button>
                <button type="button" class="link-btn" data-open-uri="${esc(f.uri)}">Open</button>
              </div>
            </div>`,
          )
          .join('')}
      </div>
    `;

    document.querySelectorAll('[data-preview]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const fname = btn.getAttribute('data-preview');
        if (!fname) return;
        try {
          const url = `/api/artifact?conversationId=${encodeURIComponent(act.conversationId)}&fileName=${encodeURIComponent(fname)}`;
          const res = await sc.fetch(url);
          const data = await res.json();
          if (!res.ok) throw new Error(data.error || 'Could not read file');
          previewText = data.content || '';
          $('preview-title').textContent = `${data.fileName} · ${Number(data.chars || 0).toLocaleString()} chars`;
          $('preview-box').textContent = previewText;
          $('preview-wrap').classList.remove('hidden');
        } catch (err) {
          showToast('err', `Preview failed: ${err.message || err}`);
        }
      });
    });

    document.querySelectorAll('[data-open-uri]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const uri = btn.getAttribute('data-open-uri');
        if (uri && sc?.ui?.toggleAuxPane) {
          sc.ui.toggleAuxPane({ tabType: 'fileView', uri });
        }
      });
    });
  }

  function renderSessions(snap) {
    const sessions = snap.sessions || [];
    $('cnt-sessions').textContent = sessions.length ? String(sessions.length) : '';

    if (!sessions.length) {
      $('sessions-list').innerHTML = '<div class="empty">No active sessions found.</div>';
      return;
    }

    const curId = snap.active?.conversationId || selectedConvId;
    $('sessions-list').innerHTML = `
      <div class="flat-list">
        ${sessions
          .map((s) => {
            const isHost = hostConvId && s.conversationId === hostConvId;
            const isSel = s.conversationId === curId;
            const pct = Math.min(100, Math.max(2, s.windowPct));
            return `<div class="flat-row interactive ${isSel ? 'is-selected' : ''}" data-select-conv="${esc(s.conversationId)}">
              <div class="flat-main">
                <div class="flat-title">${esc(s.title)}</div>
                <div class="flat-sub num">
                  <span>${fmtTokens(s.latestTokens)} / ${fmtTokens(s.window)}</span>
                  <span>·</span>
                  <span>${fmtAgo(s.updatedAt)}</span>
                  ${isHost ? '<span class="tag-here">This tab</span>' : ''}
                </div>
              </div>
              <div class="flat-right">
                <span class="sess-bar-wrap"><span class="sess-bar-fill ${esc(s.stage)}" style="width:${pct}%"></span></span>
                ${!isHost ? `<button type="button" class="link-btn" data-jump-conv="${esc(s.conversationId)}">Open</button>` : ''}
              </div>
            </div>`;
          })
          .join('')}
      </div>
    `;

    document.querySelectorAll('[data-select-conv]').forEach((row) => {
      row.addEventListener('click', (e) => {
        if (e.target.closest('[data-jump-conv]')) return;
        const cid = row.getAttribute('data-select-conv');
        if (!cid) return;
        selectedConvId = cid;
        lastEtag = '';
        $('preview-wrap').classList.add('hidden');
        switchTab('monitor');
        void pollStatus(true);
      });
    });

    document.querySelectorAll('[data-jump-conv]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const cid = btn.getAttribute('data-jump-conv');
        if (cid && sc?.ui?.toggleConversation) sc.ui.toggleConversation(cid);
      });
    });
  }

  function renderAll(snap) {
    lastSnapshot = snap;
    const viewingOther = Boolean(hostConvId && snap.active && snap.active.conversationId !== hostConvId);
    $('other-banner').classList.toggle('hidden', !viewingOther);
    if (viewingOther) {
      $('other-banner-text').textContent = `Inspecting ${snap.active.shortId} (not this tab)`;
    }
    renderMonitor(snap);
    renderArchives(snap);
    renderSessions(snap);
    if (!settingsInitialized && snap.config) {
      populateSettings(snap.config);
      settingsInitialized = true;
    }
  }

  function bindActionButtons(act) {
    $('btn-prepare')?.addEventListener('click', async () => {
      if (!sc?.agent) return;
      busyAction = true;
      renderMonitor(lastSnapshot);
      try {
        await sc.agent.sendMessage(
          'Please run the `handoff` skill with `--for-compact` to stage a validated 8-section handoff draft so we can cleanly compact or continue in a fresh chat.',
          act.conversationId,
        );
        showToast('ok', 'Requested a handoff draft in this conversation.');
      } catch (err) {
        showToast('err', `Could not send message: ${err.message || err}`);
      } finally {
        busyAction = false;
        renderMonitor(lastSnapshot);
      }
    });

    $('btn-compact')?.addEventListener('click', async () => {
      if (!sc?.agent) return;
      busyAction = true;
      renderMonitor(lastSnapshot);
      try {
        await sc.agent.sendMessage('/compact', act.conversationId);
        showToast('info', 'Sent /compact to this conversation.');
      } catch (err) {
        showToast('err', `Could not run /compact: ${err.message || err}`);
      } finally {
        busyAction = false;
        renderMonitor(lastSnapshot);
      }
    });

    $('btn-chain')?.addEventListener('click', async () => {
      if (!sc?.agent) return;
      busyAction = true;
      renderMonitor(lastSnapshot);
      try {
        const seedRes = await sc.fetch('/api/chain-seed', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ conversationId: act.conversationId, cwd: activeWorkspaceCwd }),
        });
        const seedData = await seedRes.json();
        if (!seedRes.ok || !seedData.seed) {
          throw new Error(seedData.error || 'Failed to build handoff seed.');
        }

        let projectId = '';
        try {
          const md = await sc.agent.getConversationMetadata(act.conversationId);
          const metaEvent = md?.response?.conversationMetadata || md?.response?.conversation_metadata;
          const meta = metaEvent?.metadata;
          projectId = meta?.projectId || meta?.project_id || '';
        } catch {
          projectId = '';
        }

        const createRes = await sc.fetch('/_sidecar/new-conversation', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            message: seedData.seed,
            model: act.model && act.model !== 'unknown' ? act.model : 'pro',
            projectId,
          }),
        });
        const created = await createRes.json();
        if (!createRes.ok || created?.error) {
          throw new Error(created?.error || `HTTP ${createRes.status}`);
        }
        const newId =
          created?.conversationId ||
          created?.conversation_id ||
          created?.id ||
          created?.conversation?.id ||
          '';
        const kind = seedData.hasModelHandoff ? 'staged handoff + verbatim record' : 'verbatim record';
        if (newId && sc.ui?.toggleConversation) {
          showToast('ok', `Started fresh chat (${newId.slice(0, 8)}) with ${kind}.`, {
            label: 'Open chat',
            onClick: () => sc.ui.toggleConversation(newId),
          });
          sc.ui.toggleConversation(newId);
        } else {
          showToast('ok', `Started fresh chat with ${kind}.`);
        }
      } catch (err) {
        showToast('err', `Could not start new chat: ${err.message || err}`);
      } finally {
        busyAction = false;
        renderMonitor(lastSnapshot);
      }
    });
  }

  function switchTab(name) {
    activeTab = name;
    document.querySelectorAll('.tab').forEach((t) => {
      const on = t.getAttribute('data-tab') === name;
      t.classList.toggle('active', on);
      t.setAttribute('aria-selected', String(on));
    });
    document.querySelectorAll('.tab-body').forEach((body) => {
      body.classList.toggle('active', body.id === `tab-${name}`);
    });
  }

  async function pollStatus(force = false) {
    if (pollInFlight) return;
    pollInFlight = true;
    try {
      const params = new URLSearchParams();
      if (selectedConvId) params.set('conversationId', selectedConvId);
      if (!force && lastEtag) params.set('etag', lastEtag);
      const res = await sc.fetch(`/api/status?${params.toString()}`);
      if (!res.ok) return;
      const data = await res.json();
      if (data.unchanged) return;
      lastEtag = data.etag || '';
      if (!selectedConvId && data.active) selectedConvId = data.active.conversationId;
      renderAll(data);
    } catch {
      // Keep last known view on transient errors
    } finally {
      pollInFlight = false;
    }
  }

  // Static bindings (persist across live polls)
  document.querySelectorAll('.tab').forEach((t) => {
    t.addEventListener('click', () => switchTab(t.getAttribute('data-tab')));
  });
  $('btn-switch-tab').addEventListener('click', () => {
    if (selectedConvId && sc?.ui?.toggleConversation) sc.ui.toggleConversation(selectedConvId);
  });
  $('btn-back-host').addEventListener('click', () => {
    selectedConvId = hostConvId;
    lastEtag = '';
    void pollStatus(true);
  });
  $('btn-close-preview').addEventListener('click', () => {
    $('preview-wrap').classList.add('hidden');
  });
  $('btn-copy-preview').addEventListener('click', async () => {
    if (!previewText) return;
    try {
      await navigator.clipboard.writeText(previewText);
      showToast('ok', 'Copied archive text to clipboard.');
    } catch {
      showToast('err', 'Clipboard access unavailable in this pane.');
    }
  });
  $('btn-save-cfg').addEventListener('click', async () => {
    const softK = Number($('cfg-soft').value);
    const firmK = Number($('cfg-firm').value);
    const growthK = Number($('cfg-growth').value);
    const autoCont = $('cfg-autocont').checked;
    const stopEnf = $('cfg-stop').checked;
    try {
      const res = await sc.fetch('/api/config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          softTokens: Math.round(softK * 1000),
          firmTokens: Math.round(firmK * 1000),
          minGrowthAfterReset: Math.round(growthK * 1000),
          autoContinueAfterCompaction: autoCont,
          enforceFirmOnStop: stopEnf,
          conversationId: selectedConvId || undefined,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Save failed');
      lastEtag = data.etag || '';
      renderAll(data);
      populateSettings(data.config);
      showToast('ok', `Saved — soft ${Math.round(data.config.softTokens / 1000)}k, firm ${Math.round(data.config.firmTokens / 1000)}k.`);
    } catch (err) {
      showToast('err', `Save failed: ${err.message || err}`);
    }
  });

  if (sc?.onWorkspaceChange) {
    sc.onWorkspaceChange((uris) => {
      const first = Array.isArray(uris) && uris[0] ? String(uris[0]) : '';
      if (first.startsWith('file://')) {
        try {
          let p = decodeURIComponent(new URL(first).pathname);
          if (/^\/[A-Za-z]:\//.test(p)) p = p.slice(1);
          activeWorkspaceCwd = p;
        } catch {
          activeWorkspaceCwd = '';
        }
      }
    });
  }

  if (typeof ResizeObserver === 'function') {
    let lastW = 0;
    const ro = new ResizeObserver(() => {
      const w = Math.round($('monitor-root')?.clientWidth || 0);
      if (w && Math.abs(w - lastW) > 12 && lastSnapshot && activeTab === 'monitor') {
        lastW = w;
        renderMonitor(lastSnapshot);
      }
    });
    ro.observe($('monitor-root'));
  }

  void pollStatus(true);
  window.setInterval(() => {
    if (!document.hidden) void pollStatus(false);
  }, 2500);
})();
