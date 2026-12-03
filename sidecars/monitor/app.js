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
  let failedPolls = 0;

  const $ = (id) => document.getElementById(id);

  const SPINNER =
    '<svg class="run-spin" viewBox="0 0 12 12" aria-hidden="true"><circle class="track" cx="6" cy="6" r="4.6"/><path d="M6 1.4a4.6 4.6 0 0 1 4.6 4.6"/></svg>';

  // Silent when idle; spinner + "Working" only while the agent runs; amber when the link drops.
  let lastRunStateKey = '';
  function renderRunState(runState, offline) {
    const el = $('run-state');
    if (!el) return;
    const key = offline ? 'offline' : runState === 'cancelling' ? 'cancelling' : runState === 'running' ? 'running' : 'idle';
    if (key === lastRunStateKey) return;
    lastRunStateKey = key;
    if (key === 'offline') {
      el.className = 'run offline';
      el.innerHTML = `${SPINNER}<span>Reconnecting</span>`;
    } else if (key === 'running' || key === 'cancelling') {
      el.className = 'run';
      el.innerHTML = `${SPINNER}<span>${key === 'cancelling' ? 'Stopping' : 'Working'}</span>`;
    } else {
      el.className = 'run hidden';
      el.innerHTML = '';
    }
  }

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

  function archiveDescription(name) {
    if (name === 'handoff-messages.md') return 'Verbatim user message archive across session';
    if (name === 'handoff-latest.md') return 'Staged handoff summary (restored automatically after /compact)';
    if (name === 'handoff-chain-seed.md') return 'Complete new-chat transfer payload with skills & lineage';
    if (/^handoff-\d+\.md$/i.test(name)) return 'Numbered session handoff archive';
    return 'Session handoff artifact';
  }

  let toastTimer = null;
  function hideToast() {
    clearTimeout(toastTimer);
    toastTimer = null;
    $('toast')?.classList.add('hidden');
  }

  function showToast(kind, text, actionBtn = null) {
    const el = $('toast');
    clearTimeout(toastTimer);
    el.className = `toast ${kind === 'ok' ? 'ok' : kind === 'err' ? 'err' : ''}`;
    el.innerHTML = `<span class="toast-msg">${esc(text)}</span>`;
    if (actionBtn) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'link-btn';
      btn.textContent = actionBtn.label;
      btn.addEventListener('click', () => {
        hideToast();
        actionBtn.onClick();
      });
      el.appendChild(btn);
    }
    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'toast-close';
    closeBtn.setAttribute('aria-label', 'Dismiss notification');
    closeBtn.textContent = '×';
    closeBtn.addEventListener('click', hideToast);
    el.appendChild(closeBtn);
    el.classList.remove('hidden');
    const ttl = actionBtn ? 12_000 : kind === 'err' ? 9_000 : 6_000;
    toastTimer = setTimeout(hideToast, ttl);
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
    if (e.data?.type === 'theme-change') queueMicrotask(syncThemeFromHost);
  });
  queueMicrotask(syncThemeFromHost);

  function describeEvent(ev) {
    const name = ev.event || 'event';
    if (name === 'compaction_auto_continue' || name === 'compaction_detected') {
      const before = fmtTokens(ev.beforeTokens);
      const after = ev.afterTokens ? ` → ${fmtTokens(ev.afterTokens)}` : ' (zero-lag)';
      return { label: `Compaction #${ev.compactionNum ?? 1}`, detail: `${before}${after}`, kind: 'compacted' };
    }
    if (name === 'firm_notice') return { label: 'Firm threshold reached', detail: fmtTokens(ev.tokens), kind: 'firm' };
    if (name === 'soft_notice') return { label: 'Soft threshold reached', detail: fmtTokens(ev.tokens), kind: 'soft' };
    if (name === 'stop_firm_enforced') return { label: 'Stop guard prompted state flush', detail: fmtTokens(ev.tokens), kind: 'firm' };
    if (name === 'handoff_prepared_for_compact') return { label: `Handoff #${ev.handoffNum ?? 1} staged`, detail: 'Ready to compact or chain', kind: 'healthy' };
    if (name === 'chained_handoff_created') return { label: `Chained handoff #${ev.handoffNum ?? 1}`, detail: 'Fresh chat started', kind: 'healthy' };
    return { label: name.replace(/_/g, ' '), detail: '', kind: 'neutral' };
  }

  let hoveredPresetBtn = null;

  function renderPresetCaption() {
    const cap = $('preset-caption');
    if (!cap) return;
    const activeBtn = document.querySelector('#threshold-presets .preset-btn.is-active');
    const targetBtn = hoveredPresetBtn || activeBtn;
    const nextText = targetBtn?.dataset.desc || 'Custom thresholds — select any preset above to apply.';
    if (cap.textContent !== nextText) cap.textContent = nextText;
    cap.classList.toggle('is-preview', Boolean(hoveredPresetBtn && hoveredPresetBtn !== activeBtn));
  }

  function syncThresholdPresetUI() {
    const softK = Math.round(Number($('cfg-soft')?.value || 0));
    const firmK = Math.round(Number($('cfg-firm')?.value || 0));
    document.querySelectorAll('#threshold-presets .preset-btn').forEach((btn) => {
      const match = Number(btn.dataset.soft) === softK && Number(btn.dataset.firm) === firmK;
      btn.classList.toggle('is-active', match);
      btn.setAttribute('aria-pressed', String(match));
    });
    renderPresetCaption();
  }

  let lastSavedCfgKey = '';

  function currentSettingsKey() {
    const softK = Math.round(Number($('cfg-soft')?.value || 0));
    const firmK = Math.round(Number($('cfg-firm')?.value || 0));
    const growthK = Math.round(Number($('cfg-growth')?.value || 0));
    const autoCont = Boolean($('cfg-autocont')?.checked);
    const stopEnf = Boolean($('cfg-stop')?.checked);
    const archive = $('cfg-archive') ? Boolean($('cfg-archive').checked) : true;
    return `${softK}|${firmK}|${growthK}|${autoCont}|${stopEnf}|${archive}`;
  }

  function populateSettings(cfg) {
    if (!cfg) return;
    $('cfg-soft').value = String(Math.round(cfg.softTokens / 1000));
    $('cfg-firm').value = String(Math.round(cfg.firmTokens / 1000));
    $('cfg-growth').value = String(Math.round(cfg.minGrowthAfterReset / 1000));
    $('cfg-autocont').checked = Boolean(cfg.autoContinueAfterCompaction);
    $('cfg-stop').checked = Boolean(cfg.enforceFirmOnStop);
    if ($('cfg-archive')) $('cfg-archive').checked = Boolean(cfg.archiveSourceOnHandoff);
    lastSavedCfgKey = currentSettingsKey();
    syncThresholdPresetUI();
  }

  // Build smooth cubic path for continuous growth, preserving sharp vertical drops at compaction cliffs
  function buildSmoothPath(coords) {
    if (coords.length < 2) return '';
    let d = `M${coords[0].x.toFixed(1)},${coords[0].y.toFixed(1)}`;
    for (let i = 1; i < coords.length; i++) {
      const p0 = coords[i - 1];
      const p1 = coords[i];
      const isCliff = p0.total >= 80_000 && p1.total <= p0.total * 0.65;
      if (isCliff) {
        d += ` L${p1.x.toFixed(1)},${p1.y.toFixed(1)}`;
      } else {
        const dx = (p1.x - p0.x) * 0.42;
        d += ` C${(p0.x + dx).toFixed(1)},${p0.y.toFixed(1)} ${(p1.x - dx).toFixed(1)},${p1.y.toFixed(1)} ${p1.x.toFixed(1)},${p1.y.toFixed(1)}`;
      }
    }
    return d;
  }

  const CHART_H = 92;
  let lastChartAnim = { convId: '', stepCount: 0, pathLen: 0, lastX: 0, lastY: 0 };

  function buildTrajectorySvg(act) {
    const pts = act.trajectory?.points || [];
    const ckpts = act.trajectory?.checkpoints || [];
    if (pts.length < 2) return '';

    const containerW = $('monitor-root')?.clientWidth || 540;
    const W = Math.max(240, Math.round(containerW - 34));
    const H = CHART_H;
    const padT = 14;
    const padB = 8;
    const padR = 6;
    const plotW = W - padR;
    const plotH = H - padT - padB;

    const maxData = Math.max(...pts.map((p) => p.total), act.firmTokens * 1.08);
    const yMax = Math.min(act.window, Math.max(maxData * 1.1, act.softTokens * 1.18));
    const minStep = pts[0].step;
    const maxStep = Math.max(minStep + 1, pts[pts.length - 1].step);

    const xOf = (step) => ((step - minStep) / (maxStep - minStep)) * plotW;
    const yOf = (tok) => padT + plotH - Math.min(1, Math.max(0, tok / yMax)) * plotH;

    const coords = pts.map((p) => ({ ...p, x: xOf(p.step), y: yOf(p.total) }));
    const lineD = buildSmoothPath(coords);
    const areaD = `${lineD} L${coords[coords.length - 1].x.toFixed(1)},${H - padB} L${coords[0].x.toFixed(1)},${H - padB} Z`;

    const ySoft = yOf(act.softTokens);
    const yFirm = yOf(act.firmTokens);
    const strokeCol = stageColorVar(act.stage);
    const last = coords[coords.length - 1];
    const lastPct = last.total > 0 ? Math.round((last.cached / last.total) * 100) : 0;

    // Subtle vertical quarter gridlines
    const vGrid = [0.25, 0.5, 0.75]
      .map((f) => `<line x1="${(plotW * f).toFixed(1)}" y1="${padT}" x2="${(plotW * f).toFixed(1)}" y2="${H - padB}" stroke="var(--fg)" stroke-opacity="0.045" stroke-width="1"/>`)
      .join('');

    const ckptLines = ckpts
      .filter((s) => s >= minStep && s <= maxStep)
      .map((s, idx) => {
        const cx = xOf(s);
        const lx = cx > plotW - 28 ? cx - 20 : cx + 5;
        return `
          <line x1="${cx.toFixed(1)}" y1="${padT}" x2="${cx.toFixed(1)}" y2="${H - padB}" stroke="var(--info)" stroke-opacity="0.55" stroke-width="1" stroke-dasharray="2 3"/>
          <text x="${lx.toFixed(1)}" y="${padT + 9}" fill="var(--info)" font-size="9.5" font-family="var(--mono)">C${idx + 1}</text>
        `;
      })
      .join('');

    return `
      <div class="chart-block">
        <div class="chart-head">
          <span class="chart-title">Context trajectory</span>
          <span id="chart-readout" class="chart-readout num">Step #${last.step} · ${fmtTokens(last.total)} (${lastPct}% cached)</span>
        </div>
        <div class="chart-stage">
          <div id="chart-tip" class="chart-tip num"></div>
          <svg id="trajectory-svg" class="chart-svg" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" width="100%" height="${H}" data-w="${W}" role="img" aria-label="Context token trajectory">
            <defs>
              <linearGradient id="chAreaGrad" x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" stop-color="${strokeCol}" stop-opacity="0.22"/>
                <stop offset="100%" stop-color="${strokeCol}" stop-opacity="0.0"/>
              </linearGradient>
              <radialGradient id="chDotGlow" cx="50%" cy="50%" r="50%">
                <stop offset="0%" stop-color="${strokeCol}" stop-opacity="0.55"/>
                <stop offset="100%" stop-color="${strokeCol}" stop-opacity="0"/>
              </radialGradient>
            </defs>
            ${vGrid}
            <line x1="0" y1="${(H - padB).toFixed(1)}" x2="${plotW}" y2="${(H - padB).toFixed(1)}" stroke="var(--fg)" stroke-opacity="0.08" stroke-width="1"/>
            <line x1="0" y1="${yFirm.toFixed(1)}" x2="${plotW}" y2="${yFirm.toFixed(1)}" stroke="var(--danger)" stroke-opacity="0.34" stroke-width="1" stroke-dasharray="3 4"/>
            <text x="2" y="${Math.max(10, yFirm - 4).toFixed(1)}" text-anchor="start" fill="var(--danger)" fill-opacity="0.82" font-size="9.5" font-family="var(--mono)">firm ${fmtTokens(act.firmTokens)}</text>
            <line x1="0" y1="${ySoft.toFixed(1)}" x2="${plotW}" y2="${ySoft.toFixed(1)}" stroke="var(--warn)" stroke-opacity="0.38" stroke-width="1" stroke-dasharray="3 4"/>
            <text x="2" y="${Math.max(10, ySoft - 4).toFixed(1)}" text-anchor="start" fill="var(--warn)" fill-opacity="0.85" font-size="9.5" font-family="var(--mono)">soft ${fmtTokens(act.softTokens)}</text>
            ${ckptLines}
            <path id="chart-area" d="${areaD}" fill="url(#chAreaGrad)"/>
            <path id="chart-line" d="${lineD}" fill="none" stroke="${strokeCol}" stroke-width="1.8" stroke-linejoin="round" stroke-linecap="round"/>
            <line id="chart-cursor" x1="0" y1="${padT}" x2="0" y2="${H - padB}" stroke="var(--fg)" stroke-opacity="0" stroke-width="1" style="transform:translateX(${last.x.toFixed(1)}px)"/>
            <circle id="chart-glow" cx="0" cy="0" r="10" fill="url(#chDotGlow)" style="transform:translate(${last.x.toFixed(1)}px, ${last.y.toFixed(1)}px)"/>
            <circle id="chart-dot" cx="0" cy="0" r="3.4" fill="${strokeCol}" stroke="var(--bg)" stroke-width="1.75" style="transform:translate(${last.x.toFixed(1)}px, ${last.y.toFixed(1)}px)"/>
          </svg>
        </div>
      </div>
    `;
  }

  function bindTrajectoryHover(act) {
    const svg = $('trajectory-svg');
    const readout = $('chart-readout');
    const tip = $('chart-tip');
    const dot = $('chart-dot');
    const glow = $('chart-glow');
    const cursor = $('chart-cursor');
    const lineEl = $('chart-line');
    const areaEl = $('chart-area');
    const pts = act.trajectory?.points || [];
    if (!svg || !readout || pts.length < 2) return;

    const W = Number(svg.getAttribute('data-w')) || 540;
    const H = CHART_H;
    const padT = 14;
    const padB = 8;
    const plotW = W - 6;
    const plotH = H - padT - padB;
    const maxData = Math.max(...pts.map((p) => p.total), act.firmTokens * 1.08);
    const yMax = Math.min(act.window, Math.max(maxData * 1.1, act.softTokens * 1.18));
    const minStep = pts[0].step;
    const maxStep = Math.max(minStep + 1, pts[pts.length - 1].step);
    const coords = pts.map((p, i) => ({
      ...p,
      delta: i > 0 ? p.total - pts[i - 1].total : 0,
      x: ((p.step - minStep) / (maxStep - minStep)) * plotW,
      y: padT + plotH - Math.min(1, Math.max(0, p.total / yMax)) * plotH,
    }));
    const lastPt = coords[coords.length - 1];

    // Calm one-time draw-in per conversation OR smooth tail-append on new steps (never replays on idle polls)
    const reducedMotion =
      typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    const pathLen = lineEl && typeof lineEl.getTotalLength === 'function' ? lineEl.getTotalLength() : 0;
    const isNewConv = lastChartAnim.convId !== act.conversationId;
    const isAppended = !isNewConv && pts.length > lastChartAnim.stepCount && lastChartAnim.pathLen > 0;

    if (!reducedMotion && lineEl && pathLen > 0) {
      if (isNewConv) {
        lineEl.style.transition = 'none';
        lineEl.style.strokeDasharray = `${pathLen}`;
        lineEl.style.strokeDashoffset = `${pathLen}`;
        if (areaEl) {
          areaEl.style.transition = 'none';
          areaEl.style.opacity = '0';
        }
        requestAnimationFrame(() => {
          lineEl.style.transition = 'stroke-dashoffset 480ms cubic-bezier(0.22, 1, 0.36, 1)';
          lineEl.style.strokeDashoffset = '0';
          if (areaEl) {
            areaEl.style.transition = 'opacity 380ms cubic-bezier(0.22, 1, 0.36, 1)';
            areaEl.style.opacity = '1';
          }
          setTimeout(() => {
            if (lineEl.isConnected) {
              lineEl.style.strokeDasharray = '';
              lineEl.style.strokeDashoffset = '';
            }
          }, 520);
        });
      } else if (isAppended) {
        const tailLen = Math.min(pathLen * 0.28, Math.max(6, pathLen - lastChartAnim.pathLen + 4));
        const prevX = lastChartAnim.lastX;
        const prevY = lastChartAnim.lastY;
        lineEl.style.transition = 'none';
        lineEl.style.strokeDasharray = `${pathLen}`;
        lineEl.style.strokeDashoffset = `${tailLen}`;
        if (dot && glow) {
          dot.style.transition = 'none';
          glow.style.transition = 'none';
          dot.style.transform = `translate(${prevX.toFixed(1)}px, ${prevY.toFixed(1)}px)`;
          glow.style.transform = `translate(${prevX.toFixed(1)}px, ${prevY.toFixed(1)}px)`;
        }
        requestAnimationFrame(() => {
          lineEl.style.transition = 'stroke-dashoffset 360ms cubic-bezier(0.22, 1, 0.36, 1)';
          lineEl.style.strokeDashoffset = '0';
          if (dot && glow) {
            dot.style.transition = 'transform 360ms cubic-bezier(0.22, 1, 0.36, 1)';
            glow.style.transition = 'transform 360ms cubic-bezier(0.22, 1, 0.36, 1)';
            dot.style.transform = `translate(${lastPt.x.toFixed(1)}px, ${lastPt.y.toFixed(1)}px)`;
            glow.style.transform = `translate(${lastPt.x.toFixed(1)}px, ${lastPt.y.toFixed(1)}px)`;
          }
          setTimeout(() => {
            if (lineEl.isConnected) {
              lineEl.style.strokeDasharray = '';
              lineEl.style.strokeDashoffset = '';
            }
            if (dot?.isConnected) dot.style.transition = '';
            if (glow?.isConnected) glow.style.transition = '';
          }, 400);
        });
      }
    }
    lastChartAnim = {
      convId: act.conversationId,
      stepCount: pts.length,
      pathLen,
      lastX: lastPt.x,
      lastY: lastPt.y,
    };

    let cachedRect = null;
    let cachedTipW = 120;
    let activePoint = null;
    let pendingRaf = 0;
    let lastClientX = 0;

    const showPoint = (c, hovering) => {
      if (hovering && c === activePoint) return;
      activePoint = hovering ? c : null;
      const pct = c.total > 0 ? Math.round((c.cached / c.total) * 100) : 0;
      const dStr = c.delta > 0 ? ` · +${fmtTokens(c.delta)}` : c.delta < -10000 ? ` · compacted` : '';
      readout.textContent = `Step #${c.step} · ${fmtTokens(c.total)} (${pct}% cached)`;
      const tx = `translate(${c.x.toFixed(1)}px, ${c.y.toFixed(1)}px)`;
      dot.style.transform = tx;
      glow.style.transform = tx;
      cursor.style.transform = `translateX(${c.x.toFixed(1)}px)`;
      cursor.setAttribute('stroke-opacity', hovering ? '0.24' : '0');
      if (tip) {
        if (hovering) {
          tip.textContent = `#${c.step} · ${fmtTokens(c.total)}${dStr}`;
          const stageW = cachedRect?.width || W;
          const px = (c.x / W) * stageW;
          const clampedPx = Math.max(cachedTipW / 2 + 4, Math.min(stageW - cachedTipW / 2 - 4, px));
          tip.style.setProperty('--tip-x', `${clampedPx.toFixed(1)}px`);
          tip.classList.add('show');
        } else {
          tip.classList.remove('show');
        }
      }
    };

    svg.addEventListener('pointerenter', () => {
      cachedRect = svg.getBoundingClientRect();
      if (tip) cachedTipW = Math.max(96, tip.offsetWidth || 120);
    });

    svg.addEventListener('pointermove', (e) => {
      lastClientX = e.clientX;
      if (pendingRaf) return;
      pendingRaf = requestAnimationFrame(() => {
        pendingRaf = 0;
        const rect = cachedRect || svg.getBoundingClientRect();
        if (!rect.width) return;
        const rx = ((lastClientX - rect.left) / rect.width) * W;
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
    });

    svg.addEventListener('pointerleave', () => {
      if (pendingRaf) {
        cancelAnimationFrame(pendingRaf);
        pendingRaf = 0;
      }
      showPoint(coords[coords.length - 1], false);
    });
  }

  // Strictly symmetric 16x16 optical-grid icons centered at (8.0, 8.0)
  const ICONS = {
    handoff:
      '<svg class="act-ico" viewBox="0 0 16 16" aria-hidden="true">' +
      '<rect x="3" y="2.5" width="10" height="11" rx="1.75"/>' +
      '<path d="M5.5 6h5"/>' +
      '<path d="M5.5 8.5h5"/>' +
      '<path d="M5.5 11h3"/>' +
      '</svg>',
    newChat:
      '<svg class="act-ico" viewBox="0 0 16 16" aria-hidden="true">' +
      '<path d="M4.5 11.5 11.5 4.5"/>' +
      '<path d="M6 4.5h5.5V10"/>' +
      '</svg>',
    compact:
      '<svg class="act-ico" viewBox="0 0 16 16" aria-hidden="true">' +
      '<path d="M3 8h10"/>' +
      '<path d="M8 2.5v3.5m0 0-2-2m2 2 2-2"/>' +
      '<path d="M8 13.5V10m0 0-2 2m2-2 2 2"/>' +
      '</svg>',
    chevron:
      '<svg class="act-chev" viewBox="0 0 16 16" aria-hidden="true">' +
      '<path d="M6.25 4.25 10 8l-3.75 3.75"/>' +
      '</svg>',
    shield:
      '<svg class="pres-ico" viewBox="0 0 16 16" aria-hidden="true">' +
      '<path d="M8 2.25 12.75 4v3.75c0 2.95-2.02 5.3-4.75 6-2.73-.7-4.75-3.05-4.75-6V4L8 2.25Z"/>' +
      '<path d="m6 8.1 1.4 1.4 2.7-2.8"/>' +
      '</svg>',
    check:
      '<svg class="act-ico" viewBox="0 0 16 16" aria-hidden="true">' +
      '<path d="M3.5 8.4 6.6 11.5 12.5 4.8"/>' +
      '</svg>',
    copy:
      '<svg class="act-ico" viewBox="0 0 16 16" aria-hidden="true">' +
      '<rect x="5.5" y="5.5" width="7.5" height="8" rx="1.5"/>' +
      '<path d="M10.5 5.5V4a1.5 1.5 0 0 0-1.5-1.5H4.5A1.5 1.5 0 0 0 3 4v6a1.5 1.5 0 0 0 1.5 1.5h1"/>' +
      '</svg>',
  };

  let historyOpen = false;
  let copyCustomizeOpen = false;
  let copyBusy = false;
  let copyFeedback = null;
  let copyFeedbackTimer = null;
  const copyInclude = {
    messages: true,
    files: true,
    git: true,
    skills: true,
    commands: true,
    summary: false,
  };
  const COPY_OPTS = [
    ['messages', 'Messages'],
    ['files', 'Files'],
    ['git', 'Git'],
    ['skills', 'Skills'],
    ['commands', 'Commands'],
    ['summary', '8-section draft'],
  ];
  function formatCopySummary(hasDraft) {
    const count = COPY_OPTS.filter(([k]) => (k === 'summary' ? hasDraft && copyInclude.summary : copyInclude[k])).length;
    if (count === 0) return 'Header only · pure markdown';
    return `${count} ${count === 1 ? 'section' : 'sections'} · pure markdown`;
  }

  function formatCopyMeta() {
    return 'Portable markdown snapshot to paste anywhere.';
  }

  function renderMonitor(snap) {
    const act = snap.active;
    if (!act) {
      document.body.dataset.stage = 'healthy';
      $('monitor-root').innerHTML = '<div class="empty">Waiting for the first model step in this conversation.</div>';
      return;
    }

    document.body.dataset.stage = act.stage || 'healthy';
    renderRunState(act.runState, failedPolls >= 2);

    const win = Math.max(1, act.window);
    const cachedPct = Math.min(100, (act.latestCached / win) * 100);
    const newPct = Math.min(100 - cachedPct, (act.latestInput / win) * 100);
    const totalPct = Math.min(100, cachedPct + newPct);
    const softPct = Math.min(88, Math.max(10, (act.softTokens / win) * 100));
    const firmPct = Math.min(92, Math.max(softPct + 14, (act.firmTokens / win) * 100));

    const minorTicks = [10, 20, 30, 40, 50, 60, 70, 80, 90]
      .filter((p) => Math.abs(p - softPct) > 3 && Math.abs(p - firmPct) > 3)
      .map((p) => `<span class="ruler-minor" style="left:${p}%"></span>`)
      .join('');

    const roomLine =
      act.stage === 'firm'
        ? `Past firm by ${fmtTokens(act.latestTokens - act.firmTokens)}`
        : act.stage === 'soft'
        ? `${fmtTokens(act.roomToFirm)} to firm${act.stepsToFirm ? ` · ~${act.stepsToFirm} steps` : ''}`
        : `${fmtTokens(act.roomToSoft)} to soft${act.stepsToSoft ? ` · ~${act.stepsToSoft} steps` : ''}`;

    const hasDraft = Boolean(act.hasLatestHandoff);
    if (!hasDraft && copyInclude.summary) copyInclude.summary = false;
    const urgent = act.stage === 'soft' || act.stage === 'firm';
    const isRunning = act.runState === 'running' || act.runState === 'cancelling';
    const disabled = act.isSubagent || busyAction;
    const msgDisabled = disabled || isRunning;
    const autoResumeOn = snap.config ? Boolean(snap.config.autoContinueAfterCompaction) : true;

    const pres = act.trajectory?.preserved;
    const presParts = [];
    if (pres?.messages) presParts.push(`<strong>${pres.messages}</strong> ${pres.messages === 1 ? 'message' : 'messages'}`);
    if (pres?.files) presParts.push(`<strong>${pres.files}</strong> ${pres.files === 1 ? 'file' : 'files'}`);
    if (pres?.skills) presParts.push(`<strong>${pres.skills}</strong> ${pres.skills === 1 ? 'skill' : 'skills'}`);
    const presTip = 'Carried on Compact or Hand off: full chain messages & skill paths, plus files touched in this hop';

    const allEvs = (snap.recentEvents || []).filter(
      (e) => !e.conversationId || e.conversationId === act.conversationId,
    );
    const listEvs = allEvs.slice(0, 12);
    const latestEv = listEvs.length ? describeEvent(listEvs[0]) : null;

    const wfActive = pendingWorkflow && pendingWorkflow.convId === act.conversationId ? pendingWorkflow.kind : '';
    const handoffWorking = wfActive === 'handoff' || Boolean(act.pendingChain);
    const compactWorking = wfActive === 'compact';
    const justCopied = Boolean(copyFeedback && copyFeedback.convId === act.conversationId);

    const handoffBadge = handoffWorking
      ? '<span class="wf-tag is-accent">Working…</span>'
      : hasDraft
      ? '<span class="wf-tag is-ok">Draft ready</span>'
      : urgent && !isRunning
      ? '<span class="wf-tag is-accent">Recommended</span>'
      : '';

    const handoffDesc = handoffWorking
      ? busyAction || act.pendingChain
        ? 'Starting a fresh chained chat and switching over…'
        : 'Writing 8-section summary and preparing the fresh chained chat…'
      : isRunning
      ? 'Agent is currently working — wait for the turn to finish.'
      : hasDraft
      ? 'Launch a fresh chained chat immediately using your ready 8-section summary + full record.'
      : 'Write an 8-section summary of decisions & next steps, start a fresh chained chat, and switch over.';

    const compactTitle = 'Prepare for /compact';
    const compactBadge = compactWorking
      ? '<span class="wf-tag is-accent">Staging…</span>'
      : hasDraft
      ? '<span class="wf-tag is-ok">Ready</span>'
      : '';
    const compactDesc = compactWorking
      ? 'Writing 8-section summary — once ready, type /compact in chat.'
      : hasDraft
      ? '8-section summary is staged — type /compact in chat to compact here, or click to refresh.'
      : autoResumeOn
      ? 'Stage an 8-section summary before you type /compact in chat (auto-resumes after compaction).'
      : 'Stage an 8-section summary before you type /compact in chat for full recovery.';

    const copyMeta = copyBusy
      ? 'Building markdown snapshot…'
      : justCopied
      ? `Copied · ${fmtTokens(copyFeedback.chars)} chars`
      : formatCopyMeta();
    const copySummary = formatCopySummary(hasDraft);

    $('monitor-root').innerHTML = `
      <!-- ZONE 1: UNIFIED TELEMETRY INSTRUMENT -->
      <section class="instrument" aria-label="Context telemetry">
        <div class="inst-body">
          <div class="inst-head">
            <span class="inst-title" title="${esc(act.title || 'Context Handoff')}">${esc(act.title || 'Context Handoff')}</span>
            <span class="status-chip">
              <span class="status-dot"></span>
              <span>${esc(stageLabel(act.stage, act.compactions))}</span>
            </span>
          </div>

          <div class="hero-grid">
            <div class="hero-figure">
              <span class="hero-num num">${fmtTokens(act.latestTokens)}</span>
              <span class="hero-denom num">/ ${fmtTokens(act.window)}</span>
              <span class="hero-pct num">${act.windowPct}%</span>
            </div>
            <div class="hero-right">
              <span class="hero-model">${esc(act.model)}</span>
              <span class="hero-runway num">${esc(roomLine)}</span>
            </div>
          </div>

          <div class="gauge">
            <div class="gauge-track">
              <div class="gauge-zone-soft" style="left:${softPct}%;width:${Math.max(0, firmPct - softPct)}%"></div>
              <div class="gauge-zone-firm" style="left:${firmPct}%;right:0"></div>
              <div class="gauge-fill-cached" style="width:${cachedPct.toFixed(2)}%"></div>
              ${newPct >= 0.15 ? `<div class="gauge-fill-new" style="left:${cachedPct.toFixed(2)}%;width:${newPct.toFixed(2)}%"></div>` : ''}
              ${totalPct > 0.5 ? `<div class="gauge-cap" style="left:${totalPct.toFixed(2)}%"></div>` : ''}
            </div>
            <div class="gauge-ruler">
              ${minorTicks}
              <span class="ruler-end left">0</span>
              <div class="ruler-pin soft" style="left:${softPct}%">
                <span class="ruler-pin-line"></span>
                <span class="ruler-pin-lbl">${firmPct - softPct < 18 ? fmtTokens(act.softTokens) : `${fmtTokens(act.softTokens)} soft`}</span>
              </div>
              <div class="ruler-pin firm" style="left:${firmPct}%">
                <span class="ruler-pin-line"></span>
                <span class="ruler-pin-lbl">${firmPct - softPct < 18 ? fmtTokens(act.firmTokens) : `${fmtTokens(act.firmTokens)} firm`}</span>
              </div>
              <span class="ruler-end right">${fmtTokens(act.window)}</span>
            </div>
          </div>

          ${buildTrajectorySvg(act)}
        </div>

        <div class="inst-footer">
          <div class="stat-cell">
            <div class="stat-k">Cache hit</div>
            <div class="stat-v num">${act.cacheHitPct}%</div>
            <div class="stat-s num">${fmtTokens(act.latestCached)} cached</div>
          </div>
          <div class="stat-cell">
            <div class="stat-k">Pace</div>
            <div class="stat-v num">${act.pacePerStep > 0 ? `~${fmtTokens(act.pacePerStep)}` : '—'}</div>
            <div class="stat-s">${act.pacePerStep > 0 ? 'median / step' : 'calibrating'}</div>
          </div>
          <div class="stat-cell">
            <div class="stat-k">Peak</div>
            <div class="stat-v num">${fmtTokens(act.peakTokens)}</div>
            <div class="stat-s num">start ${fmtTokens(act.startTokens)}</div>
          </div>
          <div class="stat-cell">
            <div class="stat-k">Compactions</div>
            <div class="stat-v num">${act.compactions}</div>
            <div class="stat-s">${hasDraft ? 'draft ready' : autoResumeOn ? 'auto-resume on' : 'auto-resume off'}</div>
          </div>
        </div>
      </section>

      <!-- ZONE 2: 2+1 HANDOFF & RECOVERY ACTIONS -->
      <section class="workflow" aria-label="Handoff and recovery actions">
        <div class="zone-head">
          <h2 class="zone-title">Handoff &amp; Recovery</h2>
          ${
            presParts.length
              ? `<span class="pres-pill num" title="${esc(presTip)}">${ICONS.shield}<span>${presParts.join(' · ')}</span></span>`
              : ''
          }
        </div>

        ${
          act.isSubagent
            ? '<div class="subagent-note">Subagent session — handoff controls are disabled here.</div>'
            : `
          <div class="action-list">
            <button type="button" class="action-row ${urgent && !isRunning && !handoffWorking ? 'is-recommended' : ''} ${hasDraft && !handoffWorking ? 'is-staged' : ''}" id="btn-handoff" ${hasDraft && !handoffWorking ? (disabled ? 'disabled' : '') : (msgDisabled || handoffWorking ? 'disabled' : '')}>
              <div class="wf-icon ${hasDraft && !handoffWorking ? 'is-ok' : ''}">${handoffWorking ? SPINNER : hasDraft ? ICONS.check : ICONS.newChat}</div>
              <div class="wf-copy">
                <div class="wf-row">
                  <span class="wf-name">Hand off to new chat</span>
                  ${handoffBadge}
                </div>
                <p class="wf-desc">${handoffDesc}</p>
              </div>
              <span class="wf-end">${ICONS.chevron}</span>
            </button>

            <button type="button" class="action-row ${hasDraft && !compactWorking ? 'is-staged' : ''}" id="btn-compact" ${msgDisabled || compactWorking ? 'disabled' : ''}>
              <div class="wf-icon ${hasDraft && !compactWorking ? 'is-ok' : ''}">${compactWorking ? SPINNER : hasDraft ? ICONS.check : ICONS.compact}</div>
              <div class="wf-copy">
                <div class="wf-row">
                  <span class="wf-name">${compactTitle}</span>
                  ${compactBadge}
                </div>
                <p class="wf-desc">${compactDesc}</p>
              </div>
              <span class="wf-end">${ICONS.chevron}</span>
            </button>
          </div>

          <div class="copy-box ${copyCustomizeOpen ? 'is-open' : ''} ${justCopied ? 'is-copied' : ''}" id="copy-box">
            <button type="button" class="copy-head" id="btn-copy-toggle" aria-expanded="${copyCustomizeOpen ? 'true' : 'false'}" aria-controls="copy-fold" ${act.isSubagent ? 'disabled' : ''}>
              <div class="wf-icon ${justCopied ? 'is-ok' : ''}" id="copy-icon">${copyBusy ? SPINNER : justCopied ? ICONS.check : ICONS.copy}</div>
              <div class="copy-text">
                <span class="copy-title" id="copy-title">${copyBusy ? 'Copying context…' : justCopied ? 'Copied to clipboard' : 'Copy context'}</span>
                <span class="copy-meta" id="copy-meta-text">${esc(copyMeta)}</span>
              </div>
              <span class="copy-end"><svg class="copy-chev" viewBox="0 0 16 16" aria-hidden="true"><path d="M4.25 6.25 8 10l3.75-3.75"/></svg></span>
            </button>
            <div class="copy-fold" id="copy-fold">
              <div class="copy-fold-inner">
                <div class="copy-body">
                  <div class="copy-opts" id="copy-opts-tray" role="group" aria-label="Sections to include">
                    ${COPY_OPTS.map(([key, lbl]) => {
                      const locked = key === 'summary' && !hasDraft;
                      const on = !locked && copyInclude[key];
                      const tip = locked ? ' title="Stage a fresh 8-section summary via Prepare for /compact first"' : '';
                      return `<button type="button" class="copy-pill ${on ? 'is-on' : ''}" data-copy-opt="${key}" aria-pressed="${on ? 'true' : 'false'}"${locked ? ' disabled' : ''}${tip}><span class="copy-pill-check" aria-hidden="true"><svg viewBox="0 0 12 12"><path d="M2.5 6.2 5 8.7 9.5 3.5"/></svg></span><span>${lbl}</span></button>`;
                    }).join('')}
                  </div>
                  <div class="copy-footer">
                    <span class="copy-summary" id="copy-summary-text">${esc(copySummary)}</span>
                    <button type="button" class="copy-exec-btn ${justCopied ? 'is-copied' : ''}" id="btn-copy-context" ${act.isSubagent || copyBusy ? 'disabled' : ''}>
                      ${copyBusy ? SPINNER : justCopied ? ICONS.check : ICONS.copy}
                      <span>${copyBusy ? 'Copying…' : justCopied ? `Copied · ${fmtTokens(copyFeedback.chars)} chars` : 'Copy markdown'}</span>
                    </button>
                  </div>
                </div>
              </div>
            </div>
          </div>
        `
        }
      </section>

      <!-- BOTTOM RAIL: CONSISTENT COLLAPSIBLE HISTORY DISCLOSURE -->
      <footer class="history-rail" aria-label="Session history">
        <button type="button" class="history-toggle ${historyOpen && listEvs.length ? 'is-open' : ''} ${!listEvs.length ? 'is-empty' : ''}" id="btn-toggle-history" aria-expanded="${historyOpen && listEvs.length ? 'true' : 'false'}" ${!listEvs.length ? 'disabled' : ''}>
          <span class="history-summary">
            <span class="tl-dot ${latestEv ? esc(latestEv.kind) : 'neutral'}"></span>
            ${
              latestEv
                ? `<span class="history-last">${esc(latestEv.label)}${latestEv.detail ? ` <span class="tl-detail num">${esc(latestEv.detail)}</span>` : ''}</span>
                   <span class="tl-time num">· ${fmtAgo(listEvs[0].ts)}</span>`
                : '<span class="history-last">No compaction or threshold events yet</span>'
            }
          </span>
          <span class="history-right num">
            <span>History (${listEvs.length})</span>
            ${listEvs.length ? '<svg class="history-chev" viewBox="0 0 16 16" aria-hidden="true"><path d="M4.25 6.25 8 10l3.75-3.75"/></svg>' : ''}
          </span>
        </button>
        ${
          listEvs.length
            ? `<div class="history-fold ${historyOpen ? 'is-open' : ''}" id="history-drawer"><div class="history-fold-inner"><div class="history-drawer">${listEvs
                .map((e) => {
                  const d = describeEvent(e);
                  return `<div class="tl-row">
                    <span class="tl-rail"><span class="tl-dot ${esc(d.kind)}"></span></span>
                    <div class="tl-body">
                      <span class="tl-lbl">${esc(d.label)}</span>
                      ${d.detail ? `<span class="tl-detail num">${esc(d.detail)}</span>` : ''}
                    </div>
                    <span class="tl-time num">${fmtAgo(e.ts)}</span>
                  </div>`;
                })
                .join('')}</div></div></div>`
            : ''
        }
      </footer>
    `;

    $('btn-toggle-history')?.addEventListener('click', () => {
      if (!listEvs.length) return;
      historyOpen = !historyOpen;
      const btn = $('btn-toggle-history');
      btn?.classList.toggle('is-open', historyOpen);
      btn?.setAttribute('aria-expanded', String(historyOpen));
      $('history-drawer')?.classList.toggle('is-open', historyOpen);
    });

    bindTrajectoryHover(act);
    bindActionButtons(act);
  }

  function archiveTitle(name) {
    if (name === 'handoff-latest.md') return '8-section summary';
    if (name === 'handoff-messages.md') return 'Full message archive';
    if (name === 'handoff-chain-seed.md') return 'Transfer prompt';
    const m = /^handoff-(\d+)\.md$/i.exec(name);
    if (m) return `Handoff #${m[1]} (combined transfer)`;
    return name;
  }

  let lastArchivesSig = '';

  let activePreviewKey = '';
  let previewCopyTimer = null;

  function syncArchivePreviewUI() {
    document.querySelectorAll('[data-preview-row]').forEach((row) => {
      const active = Boolean(activePreviewKey && row.getAttribute('data-preview-row') === activePreviewKey);
      row.classList.toggle('is-selected', active);
      const btn = row.querySelector('[data-preview]');
      if (btn) btn.textContent = active ? 'Hide' : 'Preview';
    });
  }

  function closePreview() {
    activePreviewKey = '';
    const wrap = $('preview-wrap');
    if (wrap) {
      wrap.classList.remove('is-open');
      wrap.setAttribute('aria-hidden', 'true');
    }
    syncArchivePreviewUI();
  }

  function renderArchives(snap) {
    const act = snap.active;
    const groups =
      Array.isArray(act?.chainArchives) && act.chainArchives.length
        ? act.chainArchives
        : act?.handoffFiles?.length
        ? [{ conversationId: act.conversationId, hopLabel: 'This session', isCurrent: true, files: act.handoffFiles }]
        : [];
    const totalFiles = groups.reduce((acc, g) => acc + (g.files?.length || 0), 0);
    $('cnt-archives').textContent = totalFiles ? String(totalFiles) : '';

    if (!act || !totalFiles) {
      if (lastArchivesSig !== 'empty') {
        lastArchivesSig = 'empty';
        $('archives-list').innerHTML = `
          <div class="empty-card">
            <div class="empty-ico">${ICONS.handoff}</div>
            <div class="empty-title">No archives yet</div>
            <p class="empty-desc">Handoff summaries and message archives appear here automatically after staging a handoff or compacting.</p>
          </div>`;
      }
      return;
    }

    const sig = groups
      .map((g) => `${g.conversationId}:${g.files.map((f) => `${f.name}:${f.bytes}:${fmtAgo(f.updatedAt)}`).join(',')}`)
      .join('|');
    if (sig === lastArchivesSig) return;
    lastArchivesSig = sig;

    const showGroupHeaders = groups.length > 1 || !groups[0].isCurrent;
    $('archives-list').innerHTML = groups
      .map(
        (g) => `<div class="arch-group">
          ${
            showGroupHeaders
              ? `<div class="arch-group-head">
                  <span>${esc(g.hopLabel)}</span>
                  ${g.isCurrent ? '<span class="tag-here">This tab</span>' : ''}
                </div>`
              : ''
          }
          <div class="arch-card">
            ${g.files
              .map((f) => {
                const cid = f.conversationId || g.conversationId;
                const key = `${cid}::${f.name}`;
                const isActive = key === activePreviewKey;
                return `<div class="arch-row ${isActive ? 'is-selected' : ''}" data-preview-row="${esc(key)}" data-preview="${esc(f.name)}" data-conv-id="${esc(cid)}">
                  <span class="arch-ico" aria-hidden="true">${ICONS.handoff}</span>
                  <div class="arch-main">
                    <div class="arch-title">${esc(archiveTitle(f.name))}</div>
                    <div class="arch-sub num"><span class="mono">${esc(f.name)}</span><span>·</span><span>${fmtBytes(f.bytes)}</span><span>·</span><span>${fmtAgo(f.updatedAt)}</span></div>
                  </div>
                  <div class="arch-actions">
                    <button type="button" class="arch-pill" data-preview="${esc(f.name)}" data-conv-id="${esc(cid)}">${isActive ? 'Hide' : 'Preview'}</button>
                    <button type="button" class="arch-open-btn" data-open-uri="${esc(f.uri)}" title="Open file in editor pane" aria-label="Open ${esc(f.name)} in editor pane">${ICONS.newChat}</button>
                  </div>
                </div>`;
              })
              .join('')}
          </div>
        </div>`,
      )
      .join('');

    async function toggleArchivePreview(cid, fname) {
      if (!fname || !cid) return;
      const key = `${cid}::${fname}`;
      if (activePreviewKey === key && $('preview-wrap')?.classList.contains('is-open')) {
        closePreview();
        return;
      }
      try {
        const url = `/api/artifact?conversationId=${encodeURIComponent(cid)}&fileName=${encodeURIComponent(fname)}`;
        const res = await sc.fetch(url);
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Could not read file');
        previewText = data.content || '';
        activePreviewKey = key;
        const lines = previewText ? previewText.split('\n').length : 0;
        $('preview-title').textContent = data.fileName || fname;
        const statsEl = $('preview-stats');
        if (statsEl) statsEl.textContent = `${fmtTokens(Number(data.chars || 0))} chars · ${lines} ${lines === 1 ? 'line' : 'lines'}`;
        $('preview-box').textContent = previewText;
        const wrap = $('preview-wrap');
        if (wrap) {
          wrap.classList.add('is-open');
          wrap.setAttribute('aria-hidden', 'false');
        }
        syncArchivePreviewUI();
      } catch (err) {
        showToast('err', `Preview failed: ${err.message || err}`);
      }
    }

    document.querySelectorAll('[data-preview-row]').forEach((row) => {
      row.addEventListener('click', (e) => {
        if (e.target.closest('[data-open-uri]')) return;
        const fname = row.getAttribute('data-preview');
        const cid = row.getAttribute('data-conv-id') || act.conversationId;
        void toggleArchivePreview(cid, fname);
      });
    });

    document.querySelectorAll('[data-open-uri]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const uri = btn.getAttribute('data-open-uri');
        if (uri && sc?.ui?.toggleAuxPane) {
          sc.ui.toggleAuxPane({ tabType: 'fileView', uri });
        }
      });
    });
  }

  const chainExpanded = new Map();

  function groupSessionChains(sessions) {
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
        if (byGroup.has(s.conversationGroupId)) {
          union(byGroup.get(s.conversationGroupId), s.conversationId);
        } else {
          byGroup.set(s.conversationGroupId, s.conversationId);
        }
      }
      if (s.rootConversationId && byId.has(s.rootConversationId)) {
        union(s.rootConversationId, s.conversationId);
      }
      if (s.sourceConversationId && byId.has(s.sourceConversationId)) {
        union(s.sourceConversationId, s.conversationId);
      }
    }

    const buckets = new Map();
    for (const s of sessions) {
      const root = find(s.conversationId);
      if (!buckets.has(root)) buckets.set(root, []);
      buckets.get(root).push(s);
    }

    const groups = [];
    for (const [key, list] of buckets.entries()) {
      list.sort((a, b) => {
        if (Boolean(a.archived) !== Boolean(b.archived)) return a.archived ? 1 : -1;
        const ha = Number(a.handoffNum || 0);
        const hb = Number(b.handoffNum || 0);
        if (ha !== hb) return hb - ha;
        return Number(b.updatedEpoch || 0) - Number(a.updatedEpoch || 0);
      });
      groups.push({ key, head: list[0], children: list.slice(1), all: list });
    }
    groups.sort((a, b) => Number(b.head.updatedEpoch || 0) - Number(a.head.updatedEpoch || 0));
    return groups;
  }

  function findCurrentChain(sessions, anchorId) {
    if (!sessions.length) return [];
    const groups = groupSessionChains(sessions);
    if (anchorId) {
      const match = groups.find((g) => g.all.some((s) => s.conversationId === anchorId));
      if (match) return match.all;
    }
    return groups[0]?.all || [];
  }

  function hopLabelOf(s) {
    return Number(s.handoffNum || 0) > 0 ? `Handoff #${s.handoffNum}` : 'Original';
  }

  const subagentsOpen = new Set();
  let lastChainSig = '';

  function renderSessions(snap) {
    const sessions = snap.sessions || [];
    const curId = snap.active?.conversationId || selectedConvId;
    const anchorId = hostConvId || curId;
    const chain = findCurrentChain(sessions, anchorId);
    $('cnt-sessions').textContent = chain.length > 1 ? String(chain.length) : '';

    if (!chain.length) {
      if (lastChainSig !== 'empty') {
        lastChainSig = 'empty';
        $('sessions-list').innerHTML = '<div class="empty">No handoff lineage recorded for this conversation yet.</div>';
      }
      return;
    }

    const sig = chain
      .map(
        (s) =>
          `${s.conversationId}:${s.runState}:${s.archived ? 1 : 0}:${s.latestTokens}:${s.stage}:${fmtAgo(s.updatedAt)}:${(s.subagents || []).length}:${s.conversationId === curId ? 1 : 0}`,
      )
      .join('|');
    if (sig === lastChainSig) return;
    lastChainSig = sig;

    const byId = new Map(chain.map((s) => [s.conversationId, s]));
    const childCountBySource = new Map();
    for (const s of chain) {
      if (s.sourceConversationId && byId.has(s.sourceConversationId)) {
        childCountBySource.set(s.sourceConversationId, (childCountBySource.get(s.sourceConversationId) || 0) + 1);
      }
    }

    const headTitle = chain[0]?.title || 'Current conversation';
    const hasBranch = [...childCountBySource.values()].some((n) => n > 1);
    const totalSubs = chain.reduce((acc, s) => acc + (Array.isArray(s.subagents) ? s.subagents.length : 0), 0);
    const chainMetaParts = [`${chain.length} ${chain.length === 1 ? 'hop' : 'hops'}`];
    if (totalSubs) chainMetaParts.push(`${totalSubs} ${totalSubs === 1 ? 'subagent' : 'subagents'}`);
    if (hasBranch) chainMetaParts.push('branched');

    $('sessions-list').innerHTML = `
      <div class="chain-head">
        <div class="chain-head-title" title="${esc(headTitle)}">${esc(headTitle)}</div>
        <span class="chain-head-meta num">${esc(chainMetaParts.join(' · '))}</span>
      </div>
      <div class="chain-timeline">
        ${chain
          .map((s, idx) => {
            const isHost = Boolean(hostConvId && s.conversationId === hostConvId);
            const isSel = s.conversationId === curId;
            const pct = Math.min(100, Math.max(2, s.windowPct));
            const pctLabel = `${Math.round(s.windowPct || 0)}%`;
            const src = s.sourceConversationId ? byId.get(s.sourceConversationId) : null;
            const showFrom = Boolean(src && hasBranch);
            const isLast = idx === chain.length - 1;
            const nodeCls = isHost ? 'is-current' : s.archived ? 'is-archived' : '';
            const subs = Array.isArray(s.subagents) ? s.subagents : [];
            const subsExpanded = subagentsOpen.has(s.conversationId);
            const subsPill = subs.length
              ? `<button type="button" class="sub-toggle ${subsExpanded ? 'is-open' : ''}" data-toggle-subs="${esc(s.conversationId)}" aria-expanded="${subsExpanded ? 'true' : 'false'}"><span>${subs.length} ${subs.length === 1 ? 'subagent' : 'subagents'}</span><svg class="sub-chev" viewBox="0 0 16 16" aria-hidden="true"><path d="M4.25 6.25 8 10l3.75-3.75"/></svg></button>`
              : '';
            const subsHtml = subs.length
              ? `<div class="sub-fold ${subsExpanded ? 'is-open' : ''}" data-subs-for="${esc(s.conversationId)}"><div class="sub-fold-inner"><div class="sub-list">${subs
                  .map(
                    (sa) => `<button type="button" class="sub-row" data-jump-conv="${esc(sa.conversationId)}" title="Open subagent conversation">
                      <span class="sub-role">${esc(sa.role)}</span>
                      <span class="sub-id num">${esc(sa.shortId)}</span>
                    </button>`,
                  )
                  .join('')}</div></div></div>`
              : '';
            return `<div class="chain-item ${isLast ? 'is-last' : ''}">
              <div class="chain-rail" aria-hidden="true">
                <span class="chain-node ${nodeCls}"></span>
                ${!isLast ? '<span class="chain-line"></span>' : ''}
              </div>
              <div class="chain-col">
                <div class="chain-card ${isHost ? 'is-host' : ''} ${isSel ? 'is-selected' : ''} ${s.archived ? 'is-archived' : ''}" data-open-conv="${esc(s.conversationId)}" title="${isHost ? 'Current tab' : 'Click to switch to this chat'}">
                  <div class="chain-card-top">
                    <div class="chain-card-title">
                      ${s.runState === 'running' ? SPINNER : ''}
                      <span class="t">${esc(hopLabelOf(s))}</span>
                      ${isHost ? '<span class="tag-here">This tab</span>' : ''}
                      ${isSel && !isHost ? '<span class="tag-inspect">Inspecting</span>' : ''}
                      ${s.archived ? '<span class="tag-arch">Archived</span>' : ''}
                    </div>
                    <div class="chain-card-end">
                      ${
                        !isHost
                          ? `<button type="button" class="chain-inspect-btn" data-inspect-conv="${esc(s.conversationId)}" title="Inspect telemetry without leaving this tab">Inspect</button>`
                          : `<span class="chain-pct num">${pctLabel}</span>`
                      }
                    </div>
                  </div>
                  <div class="chain-card-sub num">
                    <span>${fmtTokens(s.latestTokens)} / ${fmtTokens(s.window)}</span>
                    <span>·</span>
                    <span>${fmtAgo(s.updatedAt)}</span>
                    ${showFrom ? `<span>·</span><span class="chain-from">from ${esc(hopLabelOf(src))}</span>` : ''}
                    ${subsPill}
                  </div>
                  <span class="chain-bar" aria-hidden="true"><span class="sess-bar-fill ${esc(s.stage)}" style="width:${pct}%"></span></span>
                </div>
                ${subsHtml}
              </div>
            </div>`;
          })
          .join('')}
      </div>
      ${
        chain.length === 1
          ? '<p class="chain-note">No earlier hops yet. Once this conversation hands off to a fresh chat, the full lineage appears here.</p>'
          : ''
      }
    `;

    document.querySelectorAll('[data-open-conv]').forEach((row) => {
      row.addEventListener('click', (e) => {
        if (e.target.closest('[data-inspect-conv]') || e.target.closest('[data-toggle-subs]')) return;
        const cid = row.getAttribute('data-open-conv');
        if (!cid) return;
        if (hostConvId && cid === hostConvId) {
          if (selectedConvId !== hostConvId) {
            selectedConvId = hostConvId;
            lastEtag = '';
            void pollStatus(true);
          }
          return;
        }
        if (sc?.ui?.toggleConversation) {
          sc.ui.toggleConversation(cid);
        }
      });
    });

    document.querySelectorAll('[data-inspect-conv]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const cid = btn.getAttribute('data-inspect-conv');
        if (!cid) return;
        selectedConvId = cid;
        lastEtag = '';
        closePreview();
        switchTab('monitor');
        void pollStatus(true);
      });
    });

    document.querySelectorAll('[data-toggle-subs]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const cid = btn.getAttribute('data-toggle-subs');
        if (!cid) return;
        const open = !subagentsOpen.has(cid);
        if (open) subagentsOpen.add(cid);
        else subagentsOpen.delete(cid);
        btn.classList.toggle('is-open', open);
        btn.setAttribute('aria-expanded', String(open));
        const foldEl = document.querySelector(`[data-subs-for="${CSS.escape(cid)}"]`);
        if (foldEl) foldEl.classList.toggle('is-open', open);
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

  let searchTimer = null;
  let searchSeq = 0;
  let searchCaseSensitive = false;
  let searchIncludeSubagents = true;
  let lastSearchData = null;
  const searchExpandedGroups = new Set();
  const searchCollapsedGroups = new Set();
  const DEFAULT_HITS_PER_GROUP = 3;

  function renderSearchResults(data) {
    const box = $('chain-search-results');
    const list = $('sessions-list');
    if (!box || !list) return;
    const q = ($('chain-search-input')?.value || '').trim();
    if (!q) {
      lastSearchData = null;
      box.classList.add('hidden');
      box.innerHTML = '';
      list.classList.remove('hidden');
      return;
    }
    list.classList.add('hidden');
    box.classList.remove('hidden');
    if (q.length < 2) {
      box.innerHTML = '<div class="search-meta">Type at least 2 characters to search across this chain…</div>';
      return;
    }
    if (!data) {
      box.innerHTML = '<div class="search-meta">Searching…</div>';
      return;
    }
    lastSearchData = data;
    if (!data.totalMatches) {
      const scope = `${data.hopCount} ${data.hopCount === 1 ? 'hop' : 'hops'}${searchIncludeSubagents && data.subagentCount ? ` + ${data.subagentCount} subagents` : ''}`;
      box.innerHTML = `<div class="search-meta">No matches for “${esc(data.query)}” across ${scope}.</div>`;
      return;
    }
    const grandTotal = data.groups.reduce((acc, g) => acc + Number(g.totalInConv || g.matches.length), 0);
    const summary = `${grandTotal} ${grandTotal === 1 ? 'match' : 'matches'} across ${data.groups.length} ${data.groups.length === 1 ? 'conversation' : 'conversations'}`;
    box.innerHTML = `
      <div class="search-meta num">${esc(summary)}</div>
      <div class="search-groups">
        ${data.groups
          .map((g) => {
            const isCollapsed = searchCollapsedGroups.has(g.conversationId);
            const isExpanded = searchExpandedGroups.has(g.conversationId);
            const extraCount = Math.max(0, g.matches.length - DEFAULT_HITS_PER_GROUP);
            const totalInConv = Number(g.totalInConv || g.matches.length);
            const moreThanLoaded = Math.max(0, totalInConv - g.matches.length);
            const moreLabel = `Show ${extraCount} more${moreThanLoaded ? ` (${totalInConv} total)` : ''}`;
            return `<div class="search-group">
              <div class="search-group-head">
                <button type="button" class="sg-toggle" data-sg-collapse="${esc(g.conversationId)}" aria-expanded="${!isCollapsed}">
                  <svg class="sg-chev ${isCollapsed ? 'is-collapsed' : ''}" viewBox="0 0 16 16" aria-hidden="true"><path d="M4.25 6.25 8 10l3.75-3.75"/></svg>
                  <span class="sg-title">
                    ${g.isSubagent ? '<span class="tag-arch">Subagent</span>' : ''}
                    <span>${esc(g.hopLabel)}</span>
                    ${g.isSubagent && g.parentHopLabel ? `<span class="sg-parent">in ${esc(g.parentHopLabel)}</span>` : ''}
                  </span>
                </button>
                <div class="sg-right">
                  <span class="sg-count num">${totalInConv}</span>
                  <button type="button" class="link-btn link-muted" data-search-open="${esc(g.conversationId)}">Open</button>
                </div>
              </div>
              <div class="sg-fold ${isCollapsed ? 'is-collapsed' : ''}" data-sg-fold="${esc(g.conversationId)}">
                <div class="sg-fold-inner">
                  <div class="search-hits" data-sg-hits="${esc(g.conversationId)}">
                    ${g.matches
                      .map((m, idx) => {
                        const isExtra = idx >= DEFAULT_HITS_PER_GROUP;
                        return `<button type="button" class="search-hit ${isExtra ? 'is-extra' : ''} ${isExtra && !isExpanded ? 'hidden' : ''}" data-search-open="${esc(g.conversationId)}">
                          <span class="hit-role ${m.role === 'user' ? 'is-user' : ''}">${m.role === 'user' ? 'You' : 'AI'}</span>
                          <span class="hit-snip">${esc(m.before)}<mark>${esc(m.match)}</mark>${esc(m.after)}</span>
                        </button>`;
                      })
                      .join('')}
                    ${
                      extraCount > 0
                        ? `<button type="button" class="search-more" data-sg-more="${esc(g.conversationId)}" data-more-label="${esc(moreLabel)}">${isExpanded ? 'Show fewer' : esc(moreLabel)}</button>`
                        : ''
                    }
                  </div>
                </div>
              </div>
            </div>`;
          })
          .join('')}
      </div>
    `;
    box.querySelectorAll('[data-search-open]').forEach((el) => {
      el.addEventListener('click', () => {
        const cid = el.getAttribute('data-search-open');
        if (cid && sc?.ui?.toggleConversation) sc.ui.toggleConversation(cid);
      });
    });
    box.querySelectorAll('[data-sg-collapse]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const cid = btn.getAttribute('data-sg-collapse');
        if (!cid) return;
        const collapsed = !searchCollapsedGroups.has(cid);
        if (collapsed) searchCollapsedGroups.add(cid);
        else searchCollapsedGroups.delete(cid);
        btn.setAttribute('aria-expanded', String(!collapsed));
        btn.querySelector('.sg-chev')?.classList.toggle('is-collapsed', collapsed);
        box.querySelector(`[data-sg-fold="${CSS.escape(cid)}"]`)?.classList.toggle('is-collapsed', collapsed);
      });
    });
    box.querySelectorAll('[data-sg-more]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const cid = btn.getAttribute('data-sg-more');
        if (!cid) return;
        const expanded = !searchExpandedGroups.has(cid);
        if (expanded) searchExpandedGroups.add(cid);
        else searchExpandedGroups.delete(cid);
        const hitsBox = box.querySelector(`[data-sg-hits="${CSS.escape(cid)}"]`);
        hitsBox?.querySelectorAll('.is-extra').forEach((el) => el.classList.toggle('hidden', !expanded));
        btn.textContent = expanded ? 'Show fewer' : btn.getAttribute('data-more-label') || 'Show more';
      });
    });
  }

  async function runChainSearch() {
    const q = ($('chain-search-input')?.value || '').trim();
    $('btn-search-clear')?.classList.toggle('hidden', !q);
    if (!q || q.length < 2) {
      renderSearchResults(null);
      return;
    }
    const seq = ++searchSeq;
    // Keep previous results visible while fetching so typing never flashes "Searching…"
    if (!lastSearchData) renderSearchResults(null);
    try {
      const params = new URLSearchParams({
        q,
        includeSubagents: searchIncludeSubagents ? '1' : '0',
        caseSensitive: searchCaseSensitive ? '1' : '0',
      });
      const anchor = hostConvId || selectedConvId || lastSnapshot?.active?.conversationId || '';
      if (anchor) params.set('conversationId', anchor);
      const res = await sc.fetch(`/api/search?${params.toString()}`);
      if (seq !== searchSeq) return;
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error || 'Search failed');
      renderSearchResults(data);
    } catch {
      if (seq === searchSeq) {
        $('chain-search-results').innerHTML = '<div class="search-meta">Search unavailable.</div>';
      }
    }
  }

  function scheduleChainSearch() {
    const q = ($('chain-search-input')?.value || '').trim();
    $('btn-search-clear')?.classList.toggle('hidden', !q);
    searchExpandedGroups.clear();
    searchCollapsedGroups.clear();
    clearTimeout(searchTimer);
    if (!q) {
      searchSeq += 1;
      renderSearchResults(null);
      return;
    }
    searchTimer = setTimeout(() => {
      void runChainSearch();
    }, 180);
  }

  let lastRedirectTarget = '';
  let lastPendingChainTs = 0;
  let pendingWorkflow = null; // { kind, convId, startedAt, sawRunning, initialDraftUpdatedAt, initialCompactions }

  function startWorkflow(kind, act) {
    const draftUpdatedAt = (act.handoffFiles || []).find((f) => f.name === 'handoff-latest.md')?.updatedAt || '';
    pendingWorkflow = {
      kind,
      convId: act.conversationId,
      startedAt: Date.now(),
      sawRunning: act.runState === 'running' || act.runState === 'cancelling',
      initialDraftUpdatedAt: draftUpdatedAt,
      initialCompactions: Number(act.compactions || 0),
    };
  }

  function reconcileWorkflow(act) {
    if (!pendingWorkflow) return;
    if (!act || act.conversationId !== pendingWorkflow.convId) {
      pendingWorkflow = null;
      return;
    }
    const runningNow = act.runState === 'running' || act.runState === 'cancelling';
    if (runningNow) pendingWorkflow.sawRunning = true;
    const draftUpdatedAt = (act.handoffFiles || []).find((f) => f.name === 'handoff-latest.md')?.updatedAt || '';
    const expired = Date.now() - pendingWorkflow.startedAt > 180_000;
    const compacted = Number(act.compactions || 0) > pendingWorkflow.initialCompactions;
    const draftLanded =
      pendingWorkflow.kind === 'compact' &&
      Boolean(act.hasLatestHandoff) &&
      Boolean(draftUpdatedAt) &&
      draftUpdatedAt !== pendingWorkflow.initialDraftUpdatedAt;
    const turnEnded =
      pendingWorkflow.sawRunning &&
      !runningNow &&
      !busyAction &&
      !act.pendingChain;
    if (expired || compacted || draftLanded || turnEnded) {
      pendingWorkflow = null;
    }
  }

  async function executeSidecarTransfer(act, include = {}) {
    if (!sc?.agent || busyAction) return;
    busyAction = true;
    renderMonitor(lastSnapshot);
    try {
      const seedRes = await sc.fetch('/api/chain-seed', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ conversationId: act.conversationId, cwd: activeWorkspaceCwd, include }),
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
      if (newId) {
        // Await grouping/title/archiving/telemetry before switching tabs so webview reload never aborts it
        try {
          await Promise.race([
            sc.fetch('/api/group-chain', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                sourceId: act.conversationId,
                targetId: newId,
                rootId: seedData.rootConversationId || act.rootConversationId || act.conversationId,
                handoffNum: seedData.handoffNum || 1,
                archivePath: seedData.archivePath || '',
                model: seedData.model || act.model || '',
                curTokens: seedData.curTokens || act.latestTokens || 0,
              }),
            }),
            new Promise((r) => setTimeout(r, 3500)),
          ]);
        } catch {
          // ignore
        }
      }
      const kind = seedData.hasModelHandoff ? '8-section handoff + full record' : 'context transfer';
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
      pendingWorkflow = null;
      renderMonitor(lastSnapshot);
    }
  }

  function renderAll(snap) {
    lastSnapshot = snap;
    reconcileWorkflow(snap.active);
    const viewingOther = Boolean(hostConvId && snap.active && snap.active.conversationId !== hostConvId);
    $('other-banner').classList.toggle('hidden', !viewingOther);
    if (viewingOther) {
      $('other-banner-text').textContent = `Inspecting ${snap.active.shortId} (not this tab)`;
    }
    const redir = snap.active?.handoffRedirect;
    if (
      redir?.targetId &&
      !viewingOther &&
      hostConvId &&
      redir.targetId !== hostConvId &&
      redir.targetId !== lastRedirectTarget &&
      sc?.ui?.toggleConversation
    ) {
      lastRedirectTarget = redir.targetId;
      pendingWorkflow = null;
      sc.ui.toggleConversation(redir.targetId);
    }
    // Auto-pickup Mode A exit-4 fallback (sandbox proxy blocked terminal HTTP)
    const pending = snap.active?.pendingChain;
    if (
      pending?.createdAt &&
      !viewingOther &&
      !busyAction &&
      pending.createdAt !== lastPendingChainTs
    ) {
      lastPendingChainTs = pending.createdAt;
      startWorkflow('handoff', snap.active);
      void executeSidecarTransfer(snap.active, { summary: true });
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
    $('btn-handoff')?.addEventListener('click', async () => {
      if (!sc?.agent) return;
      startWorkflow('handoff', act);
      if (act.hasLatestHandoff) {
        await executeSidecarTransfer(act, { summary: true });
        return;
      }
      busyAction = true;
      renderMonitor(lastSnapshot);
      try {
        await sc.agent.sendMessage(
          'Please run the `handoff` skill (Mode A) to write a validated 8-section handoff and transfer directly into a fresh chained conversation.',
          act.conversationId,
        );
      } catch (err) {
        pendingWorkflow = null;
        showToast('err', `Could not send message: ${err.message || err}`);
      } finally {
        busyAction = false;
        renderMonitor(lastSnapshot);
      }
    });

    $('btn-compact')?.addEventListener('click', async () => {
      if (!sc?.agent) return;
      startWorkflow('compact', act);
      busyAction = true;
      renderMonitor(lastSnapshot);
      try {
        await sc.agent.sendMessage(
          'Please run the `handoff` skill with `--for-compact` to stage a validated 8-section handoff draft before I run `/compact`.',
          act.conversationId,
        );
      } catch (err) {
        pendingWorkflow = null;
        showToast('err', `Could not send message: ${err.message || err}`);
      } finally {
        busyAction = false;
        renderMonitor(lastSnapshot);
      }
    });

    function syncCopyCardUI() {
      const box = $('copy-box');
      if (!box) return;
      const hasDraft = Boolean(act.hasLatestHandoff);
      const justCopied = Boolean(copyFeedback && copyFeedback.convId === act.conversationId);
      box.classList.toggle('is-copied', justCopied);
      const iconEl = $('copy-icon');
      if (iconEl) {
        iconEl.classList.toggle('is-ok', justCopied);
        iconEl.innerHTML = copyBusy ? SPINNER : justCopied ? ICONS.check : ICONS.copy;
      }
      const titleEl = $('copy-title');
      if (titleEl) {
        titleEl.textContent = copyBusy ? 'Copying context…' : justCopied ? 'Copied to clipboard' : 'Copy context';
      }
      const metaEl = $('copy-meta-text');
      if (metaEl) {
        metaEl.textContent = copyBusy
          ? 'Building markdown snapshot…'
          : justCopied
          ? `Copied · ${fmtTokens(copyFeedback.chars)} chars`
          : formatCopyMeta();
      }
      const summaryEl = $('copy-summary-text');
      if (summaryEl) {
        summaryEl.textContent = formatCopySummary(hasDraft);
      }
      const execBtn = $('btn-copy-context');
      if (execBtn) {
        execBtn.disabled = Boolean(act.isSubagent || copyBusy);
        execBtn.classList.toggle('is-copied', justCopied);
        execBtn.innerHTML =
          `${copyBusy ? SPINNER : justCopied ? ICONS.check : ICONS.copy}` +
          `<span>${copyBusy ? 'Copying…' : justCopied ? `Copied · ${fmtTokens(copyFeedback.chars)} chars` : 'Copy markdown'}</span>`;
      }
    }

    $('btn-copy-context')?.addEventListener('click', async () => {
      if (copyBusy) return;
      copyBusy = true;
      copyFeedback = null;
      clearTimeout(copyFeedbackTimer);
      syncCopyCardUI();
      try {
        const hasDraft = Boolean(act.hasLatestHandoff);
        const res = await sc.fetch('/api/context-snapshot', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            conversationId: act.conversationId,
            cwd: activeWorkspaceCwd,
            include: { ...copyInclude, summary: hasDraft && copyInclude.summary },
          }),
        });
        const data = await res.json();
        if (!res.ok || !data.markdown) {
          throw new Error(data.error || 'Failed to build context snapshot.');
        }
        await navigator.clipboard.writeText(data.markdown);
        copyFeedback = { convId: act.conversationId, chars: data.chars || data.markdown.length };
        copyFeedbackTimer = setTimeout(() => {
          copyFeedback = null;
          syncCopyCardUI();
        }, 2400);
      } catch (err) {
        showToast('err', `Could not copy context: ${err.message || err}`);
      } finally {
        copyBusy = false;
        syncCopyCardUI();
      }
    });

    $('btn-copy-toggle')?.addEventListener('click', () => {
      copyCustomizeOpen = !copyCustomizeOpen;
      $('copy-box')?.classList.toggle('is-open', copyCustomizeOpen);
      $('btn-copy-toggle')?.setAttribute('aria-expanded', String(copyCustomizeOpen));
    });

    document.querySelectorAll('[data-copy-opt]').forEach((pill) => {
      pill.addEventListener('click', () => {
        const key = pill.getAttribute('data-copy-opt');
        if (!key || !(key in copyInclude)) return;
        copyInclude[key] = !copyInclude[key];
        pill.classList.toggle('is-on', copyInclude[key]);
        pill.setAttribute('aria-pressed', String(copyInclude[key]));
        const summaryEl = $('copy-summary-text');
        if (summaryEl) {
          summaryEl.textContent = formatCopySummary(Boolean(act.hasLatestHandoff));
        }
      });
    });
  }

  function switchTab(name, { persist = true } = {}) {
    activeTab = name;
    delete document.documentElement.dataset.initTab;
    if (persist) {
      try {
        localStorage.setItem('ch.activeTab', name);
      } catch {
        // ignore
      }
    }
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
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      failedPolls = 0;
      if (data.unchanged) {
        renderRunState(lastSnapshot?.active?.runState, false);
        return;
      }
      lastEtag = data.etag || '';
      if (!selectedConvId && data.active) selectedConvId = data.active.conversationId;
      renderAll(data);
    } catch {
      failedPolls += 1;
      if (failedPolls >= 2) renderRunState('', true);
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
  $('btn-close-preview').addEventListener('click', closePreview);
  $('btn-copy-preview').addEventListener('click', async () => {
    if (!previewText) return;
    const btn = $('btn-copy-preview');
    const lbl = $('btn-copy-preview-lbl');
    try {
      await navigator.clipboard.writeText(previewText);
      if (btn) {
        clearTimeout(previewCopyTimer);
        if (lbl) lbl.textContent = 'Copied';
        btn.classList.add('is-ok');
        previewCopyTimer = setTimeout(() => {
          if (lbl) lbl.textContent = 'Copy';
          btn.classList.remove('is-ok');
        }, 1800);
      }
    } catch {
      showToast('err', 'Clipboard access unavailable in this pane.');
    }
  });
  let cfgSaveSeq = 0;
  let cfgStatusTimer = null;

  function setCfgSaveStatus(kind, text, detail = '') {
    const el = $('cfg-save-status');
    if (!el) return;
    clearTimeout(cfgStatusTimer);
    el.textContent = text;
    el.title = detail;
    el.classList.toggle('is-visible', Boolean(text));
    el.classList.toggle('is-ok', kind === 'ok');
    el.classList.toggle('is-err', kind === 'err');
    if (kind === 'ok') {
      cfgStatusTimer = setTimeout(() => {
        el.classList.remove('is-visible');
      }, 1800);
    }
  }

  async function saveSettings({ force = false } = {}) {
    const rawSoft = $('cfg-soft')?.value?.trim() ?? '';
    const rawFirm = $('cfg-firm')?.value?.trim() ?? '';
    const rawGrowth = $('cfg-growth')?.value?.trim() ?? '';
    const softK = Number(rawSoft);
    const firmK = Number(rawFirm);
    const growthK = Number(rawGrowth);
    if (!rawSoft || !rawFirm || !rawGrowth || !Number.isFinite(softK) || !Number.isFinite(firmK) || !Number.isFinite(growthK)) {
      if (lastSnapshot?.config) populateSettings(lastSnapshot.config);
      return;
    }
    const nextKey = currentSettingsKey();
    if (!force && nextKey === lastSavedCfgKey) return;

    const seq = ++cfgSaveSeq;
    const autoCont = Boolean($('cfg-autocont')?.checked);
    const stopEnf = Boolean($('cfg-stop')?.checked);
    const archive = $('cfg-archive') ? Boolean($('cfg-archive').checked) : true;
    setCfgSaveStatus('pending', 'Saving…');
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
          archiveSourceOnHandoff: archive,
          conversationId: selectedConvId || undefined,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Save failed');
      if (seq !== cfgSaveSeq) return;
      lastEtag = data.etag || '';
      renderAll(data);
      populateSettings(data.config);
      setCfgSaveStatus('ok', 'Saved');
    } catch (err) {
      if (seq !== cfgSaveSeq) return;
      setCfgSaveStatus('err', 'Save failed', err?.message || String(err));
    }
  }

  document.querySelectorAll('#threshold-presets .preset-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      if ($('cfg-soft')) $('cfg-soft').value = btn.dataset.soft || '300';
      if ($('cfg-firm')) $('cfg-firm').value = btn.dataset.firm || '450';
      if ($('cfg-growth') && btn.dataset.growth) $('cfg-growth').value = btn.dataset.growth;
      syncThresholdPresetUI();
      void saveSettings();
    });
    btn.addEventListener('pointerenter', () => {
      hoveredPresetBtn = btn;
      renderPresetCaption();
    });
    btn.addEventListener('pointerleave', () => {
      if (hoveredPresetBtn === btn) {
        hoveredPresetBtn = null;
        renderPresetCaption();
      }
    });
    btn.addEventListener('focus', () => {
      hoveredPresetBtn = btn;
      renderPresetCaption();
    });
    btn.addEventListener('blur', () => {
      if (hoveredPresetBtn === btn) {
        hoveredPresetBtn = null;
        renderPresetCaption();
      }
    });
  });
  $('threshold-presets')?.addEventListener('pointerleave', () => {
    if (hoveredPresetBtn) {
      hoveredPresetBtn = null;
      renderPresetCaption();
    }
  });
  $('cfg-soft')?.addEventListener('input', syncThresholdPresetUI);
  $('cfg-firm')?.addEventListener('input', syncThresholdPresetUI);
  ['cfg-soft', 'cfg-firm', 'cfg-growth'].forEach((id) => {
    const inp = $(id);
    if (!inp) return;
    inp.addEventListener('change', () => void saveSettings());
    inp.addEventListener('blur', () => void saveSettings());
    inp.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        inp.blur();
      }
    });
  });
  ['cfg-autocont', 'cfg-stop', 'cfg-archive'].forEach((id) => {
    $(id)?.addEventListener('change', () => void saveSettings());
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

  $('chain-search-input')?.addEventListener('input', scheduleChainSearch);
  $('btn-search-clear')?.addEventListener('click', () => {
    const inp = $('chain-search-input');
    if (inp) {
      inp.value = '';
      inp.focus();
    }
    scheduleChainSearch();
  });
  $('btn-search-case')?.addEventListener('click', () => {
    searchCaseSensitive = !searchCaseSensitive;
    const btn = $('btn-search-case');
    btn.classList.toggle('is-on', searchCaseSensitive);
    btn.setAttribute('aria-pressed', String(searchCaseSensitive));
    if (($('chain-search-input')?.value || '').trim().length >= 2) void runChainSearch();
  });
  $('btn-search-subagents')?.addEventListener('click', () => {
    searchIncludeSubagents = !searchIncludeSubagents;
    const btn = $('btn-search-subagents');
    btn.classList.toggle('is-on', searchIncludeSubagents);
    btn.setAttribute('aria-pressed', String(searchIncludeSubagents));
    if (($('chain-search-input')?.value || '').trim().length >= 2) void runChainSearch();
  });

  window.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'f') {
      e.preventDefault();
      switchTab('sessions');
      const inp = $('chain-search-input');
      if (inp) {
        inp.focus();
        inp.select();
      }
    } else if (e.key === 'Escape' && document.activeElement === $('chain-search-input')) {
      const inp = $('chain-search-input');
      if (inp && inp.value) {
        inp.value = '';
        scheduleChainSearch();
      } else {
        inp?.blur();
      }
    } else if (e.key === 'Escape' && activeTab === 'archives' && $('preview-wrap')?.classList.contains('is-open')) {
      closePreview();
    }
  });

  const params = new URLSearchParams(location.search);
  let savedTab = '';
  try {
    savedTab = localStorage.getItem('ch.activeTab') || '';
  } catch {
    savedTab = '';
  }
  const initialTab = params.get('tab') || savedTab;
  if (initialTab && document.getElementById(`tab-${initialTab}`)) {
    switchTab(initialTab, { persist: false });
  }

  void pollStatus(true);
  if (params.get('static') !== '1') {
    window.setInterval(() => {
      if (!document.hidden) void pollStatus(false);
    }, 2500);
  }
})();
