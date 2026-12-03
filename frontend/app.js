'use strict';

(function () {
  const MAX_BYTES = 262144;

  const SAMPLE_PRESETS = {
    env: [
      'NODE_ENV=production',
      'DATABASE_URL=postgres://app_ro:9f8kL2mQ4xR7@db.internal:5432/payments',
      'REDIS_PASSWORD=vP3nZ8wK1cM5tY0b',
      'JWT_SIGNING_SECRET=eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9'
    ].join('\n'),
    json: JSON.stringify(
      {
        service: 'billing-worker',
        region: 'ap-south-1',
        credentials: {
          accessKeyId: 'AKIAIOSFODNN7EXAMPLE',
          secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY'
        },
        expiresInHours: 1
      },
      null,
      2
    ),
    key: 'example_secret_token_123'
  };

  const els = {
    telemetryNode: document.getElementById('telemetry-node'),
    telemetryRedis: document.getElementById('telemetry-redis'),
    telemetryPostgres: document.getElementById('telemetry-postgres'),
    telemetryLatency: document.getElementById('telemetry-latency'),
    dotRedis: document.getElementById('dot-redis'),
    dotPostgres: document.getElementById('dot-postgres'),
    btnProbe: document.getElementById('btn-probe'),
    btnLbTest: document.getElementById('btn-lb-test'),

    lbPanel: document.getElementById('lb-panel'),
    lbSummaryMeta: document.getElementById('lb-summary-meta'),
    lbBars: document.getElementById('lb-bars'),
    btnCloseLb: document.getElementById('btn-close-lb'),

    kpiTotal: document.getElementById('kpi-total'),
    kpiActive: document.getElementById('kpi-active'),
    kpiBurned: document.getElementById('kpi-burned'),
    kpiExpired: document.getElementById('kpi-expired'),

    createForm: document.getElementById('create-form'),
    secretInput: document.getElementById('secret-input'),
    payloadStats: document.getElementById('payload-stats'),
    burnToggle: document.getElementById('burn-toggle'),
    btnCreate: document.getElementById('btn-create'),
    createError: document.getElementById('create-error'),
    createResult: document.getElementById('create-result'),
    createdUrl: document.getElementById('created-url'),
    createdCurl: document.getElementById('created-curl'),
    createdMetaDetail: document.getElementById('created-meta-detail'),
    btnCopyLink: document.getElementById('btn-copy-link'),
    btnCopyCurl: document.getElementById('btn-copy-curl'),
    btnOpenCreated: document.getElementById('btn-open-created'),

    retrieveForm: document.getElementById('retrieve-form'),
    pasteIdInput: document.getElementById('paste-id-input'),
    btnRetrieve: document.getElementById('btn-retrieve'),
    retrieveNodeBadge: document.getElementById('retrieve-node-badge'),
    retrieveEmpty: document.getElementById('retrieve-empty'),
    retrieveSuccess: document.getElementById('retrieve-success'),
    retrieve404: document.getElementById('retrieve-404'),
    retrieve404Detail: document.getElementById('retrieve-404-detail'),
    burnBanner: document.getElementById('burn-banner'),
    ttlBanner: document.getElementById('ttl-banner'),
    ttlCountdown: document.getElementById('ttl-countdown'),
    viewerMeta: document.getElementById('viewer-meta'),
    decryptedOutput: document.getElementById('decrypted-output'),
    btnWrapToggle: document.getElementById('btn-wrap-toggle'),
    btnDownloadContent: document.getElementById('btn-download-content'),
    btnCopyContent: document.getElementById('btn-copy-content'),

    auditTbody: document.getElementById('audit-tbody'),
    auditCount: document.getElementById('audit-count'),
    auditSearch: document.getElementById('audit-search'),
    btnRefreshAudit: document.getElementById('btn-refresh-audit')
  };

  let ttlTimerId = null;
  let lastCreatedId = null;
  let currentDecryptedId = null;
  let currentDecryptedContent = '';
  let wrapEnabled = true;

  let allAuditRecords = [];
  let activeStatusFilter = 'ALL';
  let searchQuery = '';

  function formatBytes(bytes) {
    if (bytes < 1024) return `${bytes} B`;
    return `${(bytes / 1024).toFixed(1)} KiB`;
  }

  function formatTtlPolicy(seconds) {
    if (seconds === 60) return '60s';
    if (seconds === 600) return '10m';
    if (seconds === 3600) return '1h';
    if (seconds === 86400) return '24h';
    return `${seconds}s`;
  }

  function formatCountdown(seconds) {
    const clamped = Math.max(0, Math.floor(seconds));
    const hrs = Math.floor(clamped / 3600);
    const mins = Math.floor((clamped % 3600) / 60);
    const secs = clamped % 60;
    const pad = (n) => String(n).padStart(2, '0');
    if (hrs > 0) return `${pad(hrs)}:${pad(mins)}:${pad(secs)}`;
    return `${pad(mins)}:${pad(secs)}`;
  }

  function formatTimestamp(isoString) {
    const date = new Date(isoString);
    if (Number.isNaN(date.getTime())) return isoString;
    return date.toLocaleString(undefined, {
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false
    });
  }

  function updatePayloadMeter() {
    const text = els.secretInput.value || '';
    const bytes = new TextEncoder().encode(text).length;
    const lines = text.length === 0 ? 0 : text.split('\n').length;
    els.payloadStats.textContent = `${formatBytes(bytes)} / 256 KiB · ${lines} ${lines === 1 ? 'line' : 'lines'}`;
    els.payloadStats.style.color = bytes > MAX_BYTES ? 'var(--status-danger)' : '';
  }

  function setStatusDot(dotEl, state) {
    dotEl.classList.remove('status-dot--active', 'status-dot--danger', 'status-dot--neutral');
    if (state === 'healthy') {
      dotEl.classList.add('status-dot--active');
    } else if (state === 'down') {
      dotEl.classList.add('status-dot--danger');
    } else {
      dotEl.classList.add('status-dot--neutral');
    }
  }

  function updateTelemetryBar(nodeName, latencyMs) {
    if (nodeName) {
      els.telemetryNode.textContent = nodeName;
    }
    if (typeof latencyMs === 'number') {
      els.telemetryLatency.textContent = `${latencyMs.toFixed(1)} ms`;
    }
  }

  async function apiRequest(url, options) {
    const start = performance.now();
    const response = await fetch(url, {
      cache: 'no-store',
      ...options
    });
    const latencyMs = performance.now() - start;
    const handledByHeader = response.headers.get('X-Handled-By');

    let payload = null;
    try {
      payload = await response.json();
    } catch (_err) {
      payload = {};
    }

    const handledBy = handledByHeader || (payload && payload.handledBy) || null;
    updateTelemetryBar(handledBy, latencyMs);

    return {
      ok: response.ok,
      status: response.status,
      data: payload,
      handledBy,
      latencyMs
    };
  }

  async function copyText(text, buttonEl, defaultLabel) {
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(text);
      } else {
        const temp = document.createElement('textarea');
        temp.value = text;
        temp.setAttribute('readonly', '');
        temp.style.position = 'fixed';
        temp.style.opacity = '0';
        document.body.appendChild(temp);
        temp.select();
        document.execCommand('copy');
        document.body.removeChild(temp);
      }
      buttonEl.textContent = 'Copied';
      setTimeout(() => {
        buttonEl.textContent = defaultLabel;
      }, 1600);
    } catch (_err) {
      buttonEl.textContent = 'Copy Failed';
      setTimeout(() => {
        buttonEl.textContent = defaultLabel;
      }, 1600);
    }
  }

  function renderCodeLines(text) {
    els.decryptedOutput.innerHTML = '';
    const lines = String(text || '').split('\n');
    const fragment = document.createDocumentFragment();

    lines.forEach((lineText, idx) => {
      const row = document.createElement('div');
      row.className = 'code-line';

      const num = document.createElement('span');
      num.className = 'code-line-num';
      num.textContent = String(idx + 1);

      const content = document.createElement('span');
      content.className = 'code-line-text';
      content.textContent = lineText === '' ? ' ' : lineText;

      row.appendChild(num);
      row.appendChild(content);
      fragment.appendChild(row);
    });

    els.decryptedOutput.appendChild(fragment);
  }

  function clearCountdown() {
    if (ttlTimerId !== null) {
      clearInterval(ttlTimerId);
      ttlTimerId = null;
    }
  }

  function startCountdown(initialSeconds) {
    clearCountdown();
    let remaining = Math.max(0, Math.floor(initialSeconds));
    els.ttlCountdown.textContent = formatCountdown(remaining);

    ttlTimerId = setInterval(() => {
      remaining -= 1;
      if (remaining <= 0) {
        clearCountdown();
        els.ttlBanner.classList.remove('banner--active');
        els.ttlBanner.classList.add('banner--danger');
        els.ttlBanner.innerHTML =
          '<span class="status-dot status-dot--danger"></span>' +
          '<span>TTL ELAPSED — Secret automatically purged from Redis</span>';
        loadAuditLedger();
      } else {
        els.ttlCountdown.textContent = formatCountdown(remaining);
      }
    }, 1000);
  }

  async function probeHealth() {
    try {
      const res = await apiRequest('/api/health');
      const deps = (res.data && res.data.dependencies) || {};
      const redisStatus = deps.redis ? deps.redis.status : 'down';
      const pgStatus = deps.postgres ? deps.postgres.status : 'down';

      setStatusDot(els.dotRedis, redisStatus);
      setStatusDot(els.dotPostgres, pgStatus);

      els.telemetryRedis.textContent =
        redisStatus === 'healthy' ? `online (${deps.redis.latencyMs}ms)` : 'unreachable';
      els.telemetryPostgres.textContent =
        pgStatus === 'healthy' ? `online (${deps.postgres.latencyMs}ms)` : 'unreachable';
    } catch (_err) {
      setStatusDot(els.dotRedis, 'down');
      setStatusDot(els.dotPostgres, 'down');
      els.telemetryRedis.textContent = 'error';
      els.telemetryPostgres.textContent = 'error';
    }
  }

  async function runLoadBalancerTest() {
    const totalProbes = 10;
    els.btnLbTest.disabled = true;
    els.btnLbTest.textContent = 'Testing...';
    els.lbPanel.classList.remove('hidden');
    els.lbSummaryMeta.textContent = `Sending ${totalProbes} sequential probes...`;
    els.lbBars.innerHTML = '';

    const counts = {};
    const latencies = [];

    for (let i = 0; i < totalProbes; i += 1) {
      try {
        const res = await apiRequest('/api/health');
        const node = res.handledBy || 'unknown';
        counts[node] = (counts[node] || 0) + 1;
        latencies.push(res.latencyMs);
      } catch (_err) {
        counts.error = (counts.error || 0) + 1;
      }
    }

    const avgMs = latencies.length
      ? (latencies.reduce((sum, v) => sum + v, 0) / latencies.length).toFixed(1)
      : '--';
    const minMs = latencies.length ? Math.min(...latencies).toFixed(1) : '--';
    const maxMs = latencies.length ? Math.max(...latencies).toFixed(1) : '--';

    els.lbSummaryMeta.textContent = `${totalProbes} probes completed · min ${minMs}ms / avg ${avgMs}ms / max ${maxMs}ms`;

    const nodes = Object.keys(counts).sort();
    nodes.forEach((node) => {
      const hitCount = counts[node];
      const pct = Math.round((hitCount / totalProbes) * 100);

      const row = document.createElement('div');
      row.className = 'lb-row';

      const nameEl = document.createElement('span');
      nameEl.className = 'lb-node-name mono';
      nameEl.textContent = node;

      const trackEl = document.createElement('div');
      trackEl.className = 'lb-track';

      const fillEl = document.createElement('div');
      fillEl.className = 'lb-fill';
      fillEl.style.width = `${pct}%`;
      trackEl.appendChild(fillEl);

      const countEl = document.createElement('span');
      countEl.className = 'lb-count mono';
      countEl.textContent = `${hitCount}/${totalProbes} (${pct}%)`;

      row.appendChild(nameEl);
      row.appendChild(trackEl);
      row.appendChild(countEl);
      els.lbBars.appendChild(row);
    });

    els.btnLbTest.disabled = false;
    els.btnLbTest.textContent = 'Run LB Test (10x)';
  }

  async function handleCreateSubmit(event) {
    event.preventDefault();
    els.createError.textContent = '';

    const content = els.secretInput.value;
    const ttlRadio = els.createForm.querySelector('input[name="ttlSeconds"]:checked');
    const ttlSeconds = ttlRadio ? Number(ttlRadio.value) : 600;
    const burnAfterRead = els.burnToggle.checked;

    if (!content.trim()) {
      els.createError.textContent = 'Enter a secret payload before generating a link.';
      return;
    }

    els.btnCreate.disabled = true;
    els.btnCreate.textContent = 'Encrypting...';

    try {
      const res = await apiRequest('/api/pastes', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content, ttlSeconds, burnAfterRead })
      });

      if (!res.ok) {
        els.createError.textContent = (res.data && res.data.error) || 'Failed to create secret.';
        return;
      }

      lastCreatedId = res.data.id;
      const shareUrl = `${window.location.origin}/?id=${encodeURIComponent(res.data.id)}`;
      const curlCmd = `curl -s ${window.location.origin}/api/pastes/${encodeURIComponent(res.data.id)}`;

      els.createdUrl.value = shareUrl;
      els.createdCurl.value = curlCmd;
      els.createdMetaDetail.textContent =
        `ID ${res.data.id} / ${formatTtlPolicy(res.data.ttlSeconds)} / ${res.data.burnAfterRead ? 'ONE-TIME' : 'TTL-ONLY'} / ${res.handledBy || 'api'}`;
      els.createResult.classList.remove('hidden');
      els.secretInput.value = '';
      updatePayloadMeter();

      await loadAuditLedger();
    } catch (_err) {
      els.createError.textContent = 'Network error communicating with PasteVault API.';
    } finally {
      els.btnCreate.disabled = false;
      els.btnCreate.textContent = 'Generate Secure Link';
    }
  }

  async function retrieveSecret(pasteId) {
    const trimmed = String(pasteId || '').trim();
    if (!trimmed) return;

    clearCountdown();
    els.pasteIdInput.value = trimmed;
    els.btnRetrieve.disabled = true;
    els.btnRetrieve.textContent = 'Decrypting...';

    els.ttlBanner.classList.remove('banner--danger');
    els.ttlBanner.classList.add('banner--active');
    els.ttlBanner.innerHTML =
      '<span class="status-dot status-dot--active"></span>' +
      '<span>ACTIVE IN MEMORY — Expires in <strong id="ttl-countdown" class="mono">--</strong></span>';
    els.ttlCountdown = document.getElementById('ttl-countdown');

    try {
      const res = await apiRequest(`/api/pastes/${encodeURIComponent(trimmed)}`);
      els.retrieveNodeBadge.textContent = res.handledBy || 'API';
      els.retrieveEmpty.classList.add('hidden');

      if (res.status === 404 || !res.ok) {
        currentDecryptedId = null;
        currentDecryptedContent = '';
        els.retrieveSuccess.classList.add('hidden');
        els.retrieve404.classList.remove('hidden');

        const reason = (res.data && res.data.reason) || 'NOT_FOUND';
        const reasonMap = {
          BURNED: `Paste ${trimmed} was already read and atomically purged via Redis GETDEL.`,
          EXPIRED: `Paste ${trimmed} exceeded its configured TTL and was automatically evicted from Redis.`,
          NOT_FOUND: `No active secret matches identifier "${trimmed}". It may have expired, been burned, or never existed.`
        };
        els.retrieve404Detail.textContent = reasonMap[reason] || reasonMap.NOT_FOUND;
        await loadAuditLedger();
        return;
      }

      currentDecryptedId = res.data.id;
      currentDecryptedContent = res.data.content;

      els.retrieve404.classList.add('hidden');
      els.retrieveSuccess.classList.remove('hidden');
      renderCodeLines(currentDecryptedContent);
      els.viewerMeta.textContent = `ID ${res.data.id} / ${res.data.cipher} / served by ${res.handledBy || 'api'}`;

      if (res.data.burned) {
        els.burnBanner.classList.remove('hidden');
        els.ttlBanner.classList.add('hidden');
      } else {
        els.burnBanner.classList.add('hidden');
        els.ttlBanner.classList.remove('hidden');
        startCountdown(res.data.remainingTtlSeconds);
      }

      await loadAuditLedger();
    } catch (_err) {
      els.retrieveEmpty.classList.add('hidden');
      els.retrieveSuccess.classList.add('hidden');
      els.retrieve404.classList.remove('hidden');
      els.retrieve404Detail.textContent = 'Unable to reach PasteVault API to retrieve this secret.';
    } finally {
      els.btnRetrieve.disabled = false;
      els.btnRetrieve.textContent = 'Decrypt';
    }
  }

  function updateKpis(records) {
    let active = 0;
    let burned = 0;
    let expired = 0;

    records.forEach((item) => {
      if (item.status === 'ACTIVE') active += 1;
      else if (item.status === 'BURNED') burned += 1;
      else if (item.status === 'EXPIRED') expired += 1;
    });

    els.kpiTotal.textContent = String(records.length);
    els.kpiActive.textContent = String(active);
    els.kpiBurned.textContent = String(burned);
    els.kpiExpired.textContent = String(expired);
  }

  function renderFilteredAuditRows() {
    const query = searchQuery.trim().toLowerCase();
    const filtered = allAuditRecords.filter((item) => {
      const statusOk = activeStatusFilter === 'ALL' || item.status === activeStatusFilter;
      const searchOk =
        query === '' ||
        item.id.toLowerCase().includes(query) ||
        item.handled_by_node.toLowerCase().includes(query);
      return statusOk && searchOk;
    });

    els.auditTbody.innerHTML = '';
    els.auditCount.textContent = `${filtered.length} / ${allAuditRecords.length} records`;

    if (filtered.length === 0) {
      const row = document.createElement('tr');
      const cell = document.createElement('td');
      cell.colSpan = 6;
      cell.className = 'table-empty';
      cell.textContent =
        allAuditRecords.length === 0
          ? 'No ephemeral secrets recorded yet.'
          : 'No audit records match the current filter.';
      row.appendChild(cell);
      els.auditTbody.appendChild(row);
      return;
    }

    for (const item of filtered) {
      const tr = document.createElement('tr');

      const tdId = document.createElement('td');
      const idBtn = document.createElement('button');
      idBtn.type = 'button';
      idBtn.className = 'paste-link-btn';
      idBtn.textContent = item.id;
      idBtn.addEventListener('click', () => {
        const nextUrl = `${window.location.pathname}?id=${encodeURIComponent(item.id)}`;
        window.history.replaceState({}, '', nextUrl);
        retrieveSecret(item.id);
      });
      tdId.appendChild(idBtn);

      const tdTtl = document.createElement('td');
      tdTtl.className = 'mono';
      tdTtl.textContent = formatTtlPolicy(item.ttl_seconds);

      const tdBurn = document.createElement('td');
      const modeSpan = document.createElement('span');
      modeSpan.className = 'mode-badge';
      modeSpan.textContent = item.burn_after_read ? 'ONE-TIME' : 'TTL-ONLY';
      tdBurn.appendChild(modeSpan);

      const tdStatus = document.createElement('td');
      const statusWrap = document.createElement('span');
      statusWrap.className = 'status-inline';
      const dot = document.createElement('span');
      const statusText = document.createElement('span');
      const isActive = item.status === 'ACTIVE';
      dot.className = `status-dot ${isActive ? 'status-dot--active' : 'status-dot--danger'}`;
      statusText.className = `status-text ${isActive ? 'status-text--active' : 'status-text--danger'}`;
      statusText.textContent = item.status;
      statusWrap.appendChild(dot);
      statusWrap.appendChild(statusText);
      tdStatus.appendChild(statusWrap);

      const tdNode = document.createElement('td');
      tdNode.className = 'mono';
      tdNode.textContent = item.handled_by_node;

      const tdTime = document.createElement('td');
      tdTime.className = 'mono';
      tdTime.textContent = formatTimestamp(item.created_at);

      tr.appendChild(tdId);
      tr.appendChild(tdTtl);
      tr.appendChild(tdBurn);
      tr.appendChild(tdStatus);
      tr.appendChild(tdNode);
      tr.appendChild(tdTime);
      els.auditTbody.appendChild(tr);
    }
  }

  async function loadAuditLedger() {
    try {
      const res = await apiRequest('/api/audit');
      if (res.ok && res.data && Array.isArray(res.data.records)) {
        allAuditRecords = res.data.records;
        updateKpis(allAuditRecords);
        renderFilteredAuditRows();
      }
    } catch (_err) {
      els.auditTbody.innerHTML =
        '<tr><td colspan="6" class="table-empty">Failed to fetch audit metadata from PostgreSQL.</td></tr>';
    }
  }

  // Event bindings
  els.secretInput.addEventListener('input', updatePayloadMeter);

  document.querySelectorAll('.preset-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const type = btn.getAttribute('data-preset');
      els.secretInput.value = type === 'clear' ? '' : (SAMPLE_PRESETS[type] || '');
      updatePayloadMeter();
      els.secretInput.focus();
    });
  });

  els.createForm.addEventListener('submit', handleCreateSubmit);

  els.retrieveForm.addEventListener('submit', (event) => {
    event.preventDefault();
    const id = els.pasteIdInput.value.trim();
    if (!id) return;
    const nextUrl = `${window.location.pathname}?id=${encodeURIComponent(id)}`;
    window.history.replaceState({}, '', nextUrl);
    retrieveSecret(id);
  });

  els.btnCopyLink.addEventListener('click', () => {
    if (els.createdUrl.value) {
      copyText(els.createdUrl.value, els.btnCopyLink, 'Copy Link');
    }
  });

  els.btnCopyCurl.addEventListener('click', () => {
    if (els.createdCurl.value) {
      copyText(els.createdCurl.value, els.btnCopyCurl, 'Copy curl');
    }
  });

  els.btnOpenCreated.addEventListener('click', () => {
    if (lastCreatedId) {
      const nextUrl = `${window.location.pathname}?id=${encodeURIComponent(lastCreatedId)}`;
      window.history.replaceState({}, '', nextUrl);
      retrieveSecret(lastCreatedId);
    }
  });

  els.btnCopyContent.addEventListener('click', () => {
    copyText(currentDecryptedContent, els.btnCopyContent, 'Copy Content');
  });

  els.btnWrapToggle.addEventListener('click', () => {
    wrapEnabled = !wrapEnabled;
    els.decryptedOutput.classList.toggle('code-viewer--wrap', wrapEnabled);
    els.btnWrapToggle.textContent = wrapEnabled ? 'Wrap: ON' : 'Wrap: OFF';
  });

  els.btnDownloadContent.addEventListener('click', () => {
    if (!currentDecryptedContent) return;
    const blob = new Blob([currentDecryptedContent], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `pastevault-${currentDecryptedId || 'secret'}.txt`;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
  });

  document.querySelectorAll('.filter-tab').forEach((tab) => {
    tab.addEventListener('click', () => {
      document.querySelectorAll('.filter-tab').forEach((t) => t.classList.remove('is-active'));
      tab.classList.add('is-active');
      activeStatusFilter = tab.getAttribute('data-status') || 'ALL';
      renderFilteredAuditRows();
    });
  });

  els.auditSearch.addEventListener('input', (event) => {
    searchQuery = event.target.value || '';
    renderFilteredAuditRows();
  });

  els.btnProbe.addEventListener('click', probeHealth);
  els.btnLbTest.addEventListener('click', runLoadBalancerTest);
  els.btnCloseLb.addEventListener('click', () => els.lbPanel.classList.add('hidden'));
  els.btnRefreshAudit.addEventListener('click', loadAuditLedger);

  // Initial bootstrap
  (async function init() {
    updatePayloadMeter();
    await probeHealth();
    const params = new URLSearchParams(window.location.search);
    const initialId = params.get('id');
    if (initialId) {
      await retrieveSecret(initialId);
    } else {
      await loadAuditLedger();
    }
  })();
})();