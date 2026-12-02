(function () {
  const sc = window.sidecar;
  const hostConvId = sc?.conversationId || '';
  let selectedConvId = hostConvId;
  let lastSnapshot = null;
  let lastEtag = '';
  let pollInFlight = false;
  let busyAction = false;
  let activeWorkspaceCwd = '';

  const $ = (id) => document.getElementById(id);

  function esc(s) {
    return String(s ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function fmtK(n) {
    if (!n) return '0';
    if (n >= 100000) return `${Math.round(n / 1000)}k`;
    if (n >= 1000) return `${(n / 1000).toFixed(1)}k`;
    return String(n);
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
    if (s < 10) return 'just now';
    if (s < 60) return `${s}s ago`;
    const m = Math.floor(s / 60);
    if (m < 60) return `${m}m ago`;
    const h = Math.floor(m / 60);
    if (h < 24) return `${h}h ago`;
    return `${Math.floor(h / 24)}d ago`;
  }

  function stageLabel(stage, compactions) {
    if (stage === 'firm') return 'Firm Threshold';
    if (stage === 'soft') return 'Soft Threshold';
    if (stage === 'compacted') return `Compacted #${compactions}`;
    return 'Healthy';
  }

  function showToast(kind, text, actionBtn = null) {
    const el = $('toast');
    el.className = `toast ${kind === 'ok' ? 'ok' : kind === 'err' ? 'err' : ''}`;
    el.innerHTML = `<span>${esc(text)}</span>`;
    if (actionBtn) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'btn sm';
      btn.textContent = actionBtn.label;
      btn.addEventListener('click', actionBtn.onClick);
      el.appendChild(btn);
    }
    el.classList.remove('hidden');
  }

  function describeEvent(ev) {
    const name = ev.event || 'event';
    if (name === 'compaction_auto_continue' || name === 'compaction_detected') {
      const before = fmtK(Number(ev.beforeTokens || 0));
      const after = ev.afterTokens ? ` -> ${fmtK(Number(ev.afterTokens))}` : ' (zero-lag)';
      return {
        title: `Compaction #${ev.compactionNum ?? 1}${ev.via ? ` via ${ev.via}` : ''}`,
        detail: `${before}${after} tokens`,
        badge: 'compacted',
      };
    }
    if (name === 'firm_notice') return { title: 'Firm threshold reached', detail: `${fmtK(Number(ev.tokens || 0))} tokens`, badge: 'firm' };
    if (name === 'soft_notice') return { title: 'Soft threshold reached', detail: `${fmtK(Number(ev.tokens || 0))} tokens`, badge: 'soft' };
    if (name === 'stop_firm_enforced') return { title: 'Stop hook requested STATE/handoff', detail: `${fmtK(Number(ev.tokens || 0))} tokens`, badge: 'firm' };
    if (name === 'handoff_prepared_for_compact') return { title: `Handoff #${ev.handoffNum ?? 1} staged`, detail: 'Ready for /compact or chaining', badge: 'healthy' };
    if (name === 'chained_handoff_created') return { title: `Chained handoff #${ev.handoffNum ?? 1}`, detail: 'Launched fresh conversation', badge: 'healthy' };
    return { title: name.replace(/_/g, ' '), detail: ev.conversationId ? ev.conversationId.slice(0, 8) : '', badge: 'neutral' };
  }

  function populateSettingsFromConfig(cfg) {
    if (!cfg) return;
    $('cfg-soft').value = String(Math.round(cfg.softTokens / 1000));
    $('cfg-firm').value = String(Math.round(cfg.firmTokens / 1000));
    $('cfg-growth').value = String(Math.round(cfg.minGrowthAfterReset / 1000));
    $('cfg-autocont').checked = Boolean(cfg.autoContinueAfterCompaction);
    $('cfg-stop').checked = Boolean(cfg.enforceFirmOnStop);
  }

  function renderSnapshot(snap) {
    lastSnapshot = snap;
    const act = snap.active;
    const stage = act?.stage || 'healthy';
    $('brand-dot').className = `brand-dot ${stage}`;

    // Session switcher (pinned to host tab by default, explicit Switch button if inspecting another)
    const sessions = snap.sessions || [];
    const bar = $('session-bar');
    const sel = $('session-select');
    const jumpBtn = $('btn-jump-tab');
    if (sessions.length > 1) {
      bar.classList.remove('hidden');
      const curVal = act?.conversationId || selectedConvId;
      sel.innerHTML = sessions
        .map((s) => {
          const isHost = hostConvId && s.conversationId === hostConvId;
          const tag = isHost ? '[This tab] ' : '';
          const selected = s.conversationId === curVal ? 'selected' : '';
          return `<option value="${esc(s.conversationId)}" ${selected}>${tag}${fmtK(s.latestTokens)} · ${esc(s.title.slice(0, 46))}</option>`;
        })
        .join('');
      const viewingOther = Boolean(hostConvId && curVal && curVal !== hostConvId);
      jumpBtn.classList.toggle('hidden', !viewingOther);
    } else {
      bar.classList.add('hidden');
    }

    // Telemetry hero + stats
    if (!act) {
      $('telemetry-root').innerHTML =
        '<div class="card"><div class="empty">Waiting for the first model step in this conversation...</div></div>';
      $('actions-root').innerHTML = '';
      $('artifacts-root').innerHTML = '';
    } else {
      const win = Math.max(1, act.window);
      const cachedPct = Math.min(100, (act.latestCached / win) * 100);
      const newPct = Math.min(100 - cachedPct, (act.latestInput / win) * 100);
      const softPct = Math.min(96, Math.max(4, (act.softTokens / win) * 100));
      const firmPct = Math.min(98, Math.max(softPct + 6, (act.firmTokens / win) * 100));

      const roomText =
        act.stage === 'firm'
          ? `Past firm (${fmtK(act.firmTokens)}) — hand off or run /compact now`
          : act.stage === 'soft'
          ? `${fmtK(act.roomToFirm)} before firm${act.stepsToFirm ? ` (~${act.stepsToFirm} steps)` : ''}`
          : `${fmtK(act.roomToSoft)} before soft${act.stepsToSoft ? ` (~${act.stepsToSoft} steps)` : ''} · ${fmtK(act.roomToFirm)} before firm`;

      $('telemetry-root').innerHTML = `
        <div class="card">
          <div class="hero-top">
            <div class="hero-tokens">
              <span class="hero-big num">${fmtK(act.latestTokens)}</span>
              <span class="hero-sub num">/ ${fmtK(act.window)} (${act.windowPct}%)</span>
            </div>
            <span class="pill ${esc(act.stage)}">${esc(stageLabel(act.stage, act.compactions))}</span>
          </div>
          <div class="hero-session" title="${esc(act.title)}">
            <span class="mono">${esc(act.model)}</span> · ${esc(act.title)}
          </div>
          <div class="gauge-wrap">
            <div class="tick" style="left:${softPct}%">
              <span class="tick-label soft num">Soft ${fmtK(act.softTokens)}</span>
              <span class="tick-line soft"></span>
            </div>
            <div class="tick" style="left:${firmPct}%">
              <span class="tick-label firm num">Firm ${fmtK(act.firmTokens)}</span>
              <span class="tick-line firm"></span>
            </div>
            <div class="gauge-track">
              <div class="gauge-cached ${esc(act.stage)}" style="width:${cachedPct.toFixed(2)}%"></div>
              <div class="gauge-new" style="left:${cachedPct.toFixed(2)}%;width:${newPct.toFixed(2)}%"></div>
            </div>
          </div>
          <div class="gauge-foot">
            <span class="num">${esc(roomText)}</span>
            <span class="num">Step #${act.lastStepIndex} · ${fmtAgo(act.updatedAt)}</span>
          </div>
          <div class="stats-grid">
            <div class="stat">
              <div class="stat-k">Cache Hit</div>
              <div class="stat-v num">${act.cacheHitPct}%</div>
              <div class="stat-s num">${fmtK(act.latestCached)} cached · ${fmtK(act.latestInput)} new</div>
            </div>
            <div class="stat">
              <div class="stat-k">Pace</div>
              <div class="stat-v num">${act.pacePerStep > 0 ? `${fmtK(act.pacePerStep)}/step` : 'Calibrating'}</div>
              <div class="stat-s">${act.pacePerStep > 0 ? '20-step median' : 'Needs >=10 steps'}</div>
            </div>
            <div class="stat">
              <div class="stat-k">Peak / Start</div>
              <div class="stat-v num">${fmtK(act.peakTokens)}</div>
              <div class="stat-s num">Started at ${fmtK(act.startTokens)}</div>
            </div>
            <div class="stat">
              <div class="stat-k">Compactions</div>
              <div class="stat-v num">${act.compactions}</div>
              <div class="stat-s">${act.hasLatestHandoff ? '8-section handoff staged' : 'No staged draft yet'}</div>
            </div>
          </div>
        </div>
      `;

      const targetTag = hostConvId && act.conversationId !== hostConvId ? `Targets session ${act.shortId}` : 'Targets active conversation';
      const subDisabled = act.isSubagent || busyAction;
      $('actions-root').innerHTML = `
        <div class="card">
          <div class="card-head">
            <span class="card-title">Actions</span>
            <span class="row-sub">${esc(act.isSubagent ? 'Subagent (actions disabled)' : targetTag)}</span>
          </div>
          <div class="btn-row">
            <button type="button" class="btn primary" id="btn-prepare" ${subDisabled ? 'disabled' : ''}>Prepare 8-Section Handoff</button>
            <button type="button" class="btn" id="btn-chain" ${subDisabled ? 'disabled' : ''}>${act.hasReadyChainSeed ? 'Chain Staged Handoff -> New Chat' : 'Transfer Record -> New Chat'}</button>
            <button type="button" class="btn" id="btn-compact" ${subDisabled ? 'disabled' : ''}>Run /compact</button>
          </div>
        </div>
      `;
      bindActionButtons(act);

      const files = act.handoffFiles || [];
      $('artifacts-root').innerHTML = `
        <div class="card">
          <div class="card-head">
            <span class="card-title">Handoff Archives</span>
            <span class="row-sub">${files.length} file${files.length === 1 ? '' : 's'}</span>
          </div>
          ${
            files.length
              ? `<div class="list">${files
                  .map(
                    (f) => `<div class="row">
                      <div class="row-main">
                        <span class="row-name mono">${esc(f.name)}</span>
                        <span class="row-sub num">${fmtBytes(f.bytes)} · ${fmtAgo(f.updatedAt)}</span>
                      </div>
                      <div class="btn-row">
                        <button type="button" class="btn sm" data-preview="${esc(f.name)}">Preview</button>
                        <button type="button" class="btn sm" data-open-uri="${esc(f.uri)}">Open</button>
                      </div>
                    </div>`,
                  )
                  .join('')}</div>`
              : '<div class="empty">No handoff files saved for this session yet.</div>'
          }
        </div>
      `;
      bindArtifactButtons(act.conversationId);
    }

    // Lifecycle events
    const evs = (snap.recentEvents || []).slice(0, 12);
    $('events-root').innerHTML = `
      <div class="card">
        <div class="card-head">
          <span class="card-title">Recent Lifecycle Events</span>
          <span class="row-sub">${evs.length} shown</span>
        </div>
        ${
          evs.length
            ? `<div class="list">${evs
                .map((e) => {
                  const d = describeEvent(e);
                  return `<div class="row">
                    <div class="row-main">
                      <span class="row-name">${esc(d.title)}</span>
                      <span class="row-sub num">${esc(d.detail)}${e.ts ? ` · ${fmtAgo(e.ts)}` : ''}</span>
                    </div>
                    <span class="pill ${esc(d.badge)}">${esc(d.badge)}</span>
                  </div>`;
                })
                .join('')}</div>`
            : '<div class="empty">No threshold or compaction events recorded yet.</div>'
        }
      </div>
    `;
  }

  function bindActionButtons(act) {
    $('btn-prepare')?.addEventListener('click', async () => {
      if (!sc?.agent) return;
      busyAction = true;
      renderSnapshot(lastSnapshot);
      try {
        await sc.agent.sendMessage(
          'Please run the `handoff` skill with `--for-compact` to stage a validated 8-section handoff draft so we can cleanly compact or chain into a fresh conversation.',
          act.conversationId,
        );
        showToast('ok', `Asked session ${act.shortId} to stage an 8-section handoff.`);
      } catch (err) {
        showToast('err', `Could not send message: ${err.message || err}`);
      } finally {
        busyAction = false;
        renderSnapshot(lastSnapshot);
      }
    });

    $('btn-compact')?.addEventListener('click', async () => {
      if (!sc?.agent) return;
      busyAction = true;
      renderSnapshot(lastSnapshot);
      try {
        await sc.agent.sendMessage('/compact', act.conversationId);
        showToast('info', `Sent /compact to session ${act.shortId}.`);
      } catch (err) {
        showToast('err', `Could not run /compact: ${err.message || err}`);
      } finally {
        busyAction = false;
        renderSnapshot(lastSnapshot);
      }
    });

    $('btn-chain')?.addEventListener('click', async () => {
      if (!sc?.agent) return;
      busyAction = true;
      renderSnapshot(lastSnapshot);
      try {
        const seedRes = await sc.fetch('/api/chain-seed', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ conversationId: act.conversationId, cwd: activeWorkspaceCwd }),
        });
        const seedData = await seedRes.json();
        if (!seedRes.ok || !seedData.seed) {
          throw new Error(seedData.error || 'Failed to build chain seed.');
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
        const kind = seedData.hasModelHandoff ? '8-section handoff + verbatim record' : 'deterministic verbatim record';
        if (newId && sc.ui?.toggleConversation) {
          showToast('ok', `Launched fresh session (${newId.slice(0, 8)}) with ${kind}.`, {
            label: 'Open chat',
            onClick: () => sc.ui.toggleConversation(newId),
          });
          sc.ui.toggleConversation(newId);
        } else {
          showToast('ok', `Launched fresh chained conversation with ${kind}.`);
        }
      } catch (err) {
        showToast('err', `Chain launch failed: ${err.message || err}`);
      } finally {
        busyAction = false;
        renderSnapshot(lastSnapshot);
      }
    });
  }

  function bindArtifactButtons(convId) {
    document.querySelectorAll('[data-preview]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const fname = btn.getAttribute('data-preview');
        if (!fname) return;
        try {
          const url = `/api/artifact?conversationId=${encodeURIComponent(convId)}&fileName=${encodeURIComponent(fname)}`;
          const res = await sc.fetch(url);
          const data = await res.json();
          if (!res.ok) throw new Error(data.error || 'Could not read artifact');
          $('preview-title').textContent = `${data.fileName} (${Number(data.chars || 0).toLocaleString()} chars)`;
          $('preview-box').textContent = data.content || '';
          $('preview-panel').classList.remove('hidden');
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
      renderSnapshot(data);
    } catch {
      // Keep last known snapshot on transient errors
    } finally {
      pollInFlight = false;
    }
  }

  // Static control bindings (never recreated by polls!)
  $('btn-refresh').addEventListener('click', () => void pollStatus(true));
  $('btn-settings').addEventListener('click', () => {
    const panel = $('settings-panel');
    const willOpen = panel.classList.contains('hidden');
    panel.classList.toggle('hidden', !willOpen);
    $('btn-settings').textContent = willOpen ? 'Hide Settings' : 'Settings';
    if (willOpen && lastSnapshot?.config) {
      populateSettingsFromConfig(lastSnapshot.config);
    }
  });
  $('btn-close-settings').addEventListener('click', () => {
    $('settings-panel').classList.add('hidden');
    $('btn-settings').textContent = 'Settings';
  });
  $('btn-close-preview').addEventListener('click', () => {
    $('preview-panel').classList.add('hidden');
  });
  $('session-select').addEventListener('change', (e) => {
    selectedConvId = e.target.value;
    lastEtag = '';
    $('preview-panel').classList.add('hidden');
    void pollStatus(true);
  });
  $('btn-jump-tab').addEventListener('click', () => {
    if (selectedConvId && sc?.ui?.toggleConversation) {
      sc.ui.toggleConversation(selectedConvId);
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
      if (!res.ok) throw new Error(data.error || 'Failed to save config');
      lastEtag = data.etag || '';
      renderSnapshot(data);
      populateSettingsFromConfig(data.config);
      showToast('ok', `Saved: soft ${Math.round(data.config.softTokens / 1000)}k, firm ${Math.round(data.config.firmTokens / 1000)}k, min growth ${Math.round(data.config.minGrowthAfterReset / 1000)}k.`);
    } catch (err) {
      showToast('err', `Save failed: ${err.message || err}`);
    }
  });

  // Resolve workspace path for git status during chaining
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

  void pollStatus(true);
  window.setInterval(() => {
    if (!document.hidden) void pollStatus(false);
  }, 2500);
})();
