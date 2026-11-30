export interface OperatorConsoleOptions {
  readonly title?: string;
  readonly apiBasePath?: string;
}

export const OPERATOR_CONSOLE_CSP =
  "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; frame-ancestors 'none'" as const;

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function renderOperatorConsoleHtml(options: OperatorConsoleOptions = {}): string {
  const title = escapeHtml(options.title?.trim() || 'Neusym Operator Control Plane');
  const apiBase = escapeHtml(options.apiBasePath?.trim() || '');
  return `<!doctype html>
<html lang="en" data-api-base="${apiBase}">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${title}</title>
  <style>
    :root {
      --bg: #0b1020;
      --panel: #131b33;
      --border: #26335c;
      --text: #e6ecff;
      --muted: #93a4d4;
      --accent: #4f8cff;
      --ok: #2ecc71;
      --warn: #f1c40f;
      --danger: #ff5c5c;
    }
    * { box-sizing: border-box; }
    body { margin: 0; font-family: system-ui, -apple-system, sans-serif; background: var(--bg); color: var(--text); }
    header { display: flex; align-items: center; justify-content: space-between; padding: 14px 20px; border-bottom: 1px solid var(--border); background: var(--panel); gap: 12px; flex-wrap: wrap; }
    h1 { margin: 0; font-size: 16px; font-weight: 600; letter-spacing: 0.2px; }
    .toolbar { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
    input, button { font: inherit; font-size: 13px; border-radius: 6px; padding: 6px 10px; border: 1px solid var(--border); background: #0e1529; color: var(--text); }
    button { cursor: pointer; background: #1a274b; font-weight: 500; }
    button.primary { background: var(--accent); color: #fff; border-color: var(--accent); }
    button.danger { background: var(--danger); color: #fff; border-color: var(--danger); }
    main { display: grid; grid-template-columns: repeat(auto-fit, minmax(360px, 1fr)); gap: 14px; padding: 16px 20px; }
    section { background: var(--panel); border: 1px solid var(--border); border-radius: 10px; padding: 14px; display: flex; flex-direction: column; gap: 10px; min-height: 220px; }
    h2 { margin: 0; font-size: 14px; color: var(--muted); text-transform: uppercase; letter-spacing: 0.6px; display: flex; justify-content: space-between; align-items: center; }
    .badge { padding: 2px 8px; border-radius: 999px; font-size: 11px; border: 1px solid var(--border); }
    .badge.ok { color: var(--ok); border-color: var(--ok); }
    .badge.warn { color: var(--warn); border-color: var(--warn); }
    .badge.danger { color: var(--danger); border-color: var(--danger); }
    .list { display: flex; flex-direction: column; gap: 8px; max-height: 320px; overflow-y: auto; font-size: 13px; }
    .card { padding: 9px 10px; border-radius: 7px; background: #0e1529; border: 1px solid var(--border); display: flex; flex-direction: column; gap: 6px; }
    .row { display: flex; justify-content: space-between; align-items: center; gap: 8px; flex-wrap: wrap; }
    pre { margin: 0; font-size: 11px; color: var(--muted); white-space: pre-wrap; word-break: break-all; }
    #status-banner { padding: 8px 20px; font-size: 12px; color: var(--muted); border-bottom: 1px solid var(--border); }
  </style>
</head>
<body>
  <header>
    <h1>${title}</h1>
    <div class="toolbar">
      <input id="token-input" type="password" placeholder="Bearer token (session-only)" autocomplete="off" />
      <button id="btn-connect" class="primary" type="button">Connect</button>
      <button id="btn-refresh" type="button">Refresh All</button>
      <button id="btn-kill-switch" class="danger" type="button">Toggle Kill-Switch</button>
    </div>
  </header>
  <div id="status-banner">Disconnected — enter an operator or approver Bearer token to inspect live workspace state.</div>
  <main>
    <section id="panel-tasks">
      <h2>Live Tasks &amp; Sub-Agent DAG <span id="tasks-count" class="badge">0</span></h2>
      <div id="tasks-list" class="list"></div>
    </section>
    <section id="panel-approvals">
      <h2>Pending Approvals (Bound Diff) <span id="approvals-count" class="badge">0</span></h2>
      <div id="approvals-list" class="list"></div>
    </section>
    <section id="panel-operations">
      <h2>UNKNOWN Reconcile Queue <button id="btn-sweep-ops" type="button">Sweep Probes</button></h2>
      <div id="operations-list" class="list"></div>
    </section>
    <section id="panel-releases">
      <h2>Canary &amp; Release Rollouts <span id="releases-count" class="badge">0</span></h2>
      <div id="releases-list" class="list"></div>
    </section>
    <section id="panel-audit">
      <h2>Audit Chain &amp; Budget Guardrails <span id="audit-badge" class="badge">unverified</span></h2>
      <div id="audit-summary" class="list"></div>
    </section>
  </main>
  <script src="/console/app.js" defer></script>
</body>
</html>
`;
}

export function renderOperatorConsoleJs(): string {
  return `(function () {
  'use strict';
  const root = document.documentElement;
  const apiBase = (root.getAttribute('data-api-base') || '').replace(/\\/$/, '');
  const tokenInput = document.getElementById('token-input');
  const banner = document.getElementById('status-banner');
  let killSwitchActive = false;

  function getToken() {
    return window.sessionStorage.getItem('neusym_bearer_token') || '';
  }

  function setBanner(msg) {
    if (banner) banner.textContent = msg;
  }

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = String(text);
    return node;
  }

  async function api(path, method, body) {
    const token = getToken();
    if (!token) throw new Error('Missing Bearer token');
    const headers = { Authorization: 'Bearer ' + token };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const resp = await fetch(apiBase + path, {
      method: method || 'GET',
      headers: headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const data = await resp.json().catch(function () { return {}; });
    if (!resp.ok) {
      throw new Error((data && (data.message || data.code)) || ('HTTP ' + resp.status));
    }
    return data;
  }

  function clearNode(id) {
    const node = document.getElementById(id);
    if (node) {
      while (node.firstChild) node.removeChild(node.firstChild);
    }
    return node;
  }

  async function loadTasks() {
    const listEl = clearNode('tasks-list');
    const countEl = document.getElementById('tasks-count');
    if (!listEl) return;
    try {
      const res = await api('/tasks?limit=25');
      const tasks = res.tasks || [];
      if (countEl) countEl.textContent = String(tasks.length);
      tasks.forEach(function (t) {
        const card = el('div', 'card');
        const head = el('div', 'row');
        head.appendChild(el('strong', '', t.id + ' [' + t.status + ']'));
        const dagBtn = el('button', '', 'View DAG');
        dagBtn.addEventListener('click', async function () {
          try {
            const tree = await api('/workspace/tasks/' + encodeURIComponent(t.id) + '/tree');
            card.appendChild(el('pre', '', JSON.stringify(tree, null, 2)));
          } catch (e) {
            setBanner('DAG error: ' + e.message);
          }
        });
        head.appendChild(dagBtn);
        card.appendChild(head);
        card.appendChild(el('pre', '', (t.prompt || '').slice(0, 180)));
        listEl.appendChild(card);
      });
    } catch (e) {
      listEl.appendChild(el('div', 'card', 'Unavailable: ' + e.message));
    }
  }

  async function loadApprovals() {
    const listEl = clearNode('approvals-list');
    const countEl = document.getElementById('approvals-count');
    if (!listEl) return;
    try {
      const res = await api('/approvals?status=pending');
      const items = res.approvals || [];
      if (countEl) countEl.textContent = String(items.length);
      items.forEach(function (apr) {
        const card = el('div', 'card');
        card.appendChild(el('strong', '', apr.id + ' · ' + apr.toolName));
        card.appendChild(el('pre', '', JSON.stringify({ args: apr.args, targetStateHash: apr.targetStateHash || null, requiredApprovers: apr.requiredApprovers || 1 }, null, 2)));
        const actions = el('div', 'row');
        const approveBtn = el('button', 'primary', 'Approve');
        approveBtn.addEventListener('click', async function () {
          try {
            const payload = { decision: 'approved', reason: 'Approved via Operator Console' };
            if (apr.targetStateHash) payload.currentTargetStateHash = apr.targetStateHash;
            await api('/approvals/' + encodeURIComponent(apr.id) + '/decide', 'POST', payload);
            await refreshAll();
          } catch (e) {
            setBanner('Approve failed: ' + e.message);
          }
        });
        const rejectBtn = el('button', 'danger', 'Reject');
        rejectBtn.addEventListener('click', async function () {
          try {
            await api('/approvals/' + encodeURIComponent(apr.id) + '/decide', 'POST', { decision: 'rejected', reason: 'Rejected via Operator Console' });
            await refreshAll();
          } catch (e) {
            setBanner('Reject failed: ' + e.message);
          }
        });
        actions.appendChild(approveBtn);
        actions.appendChild(rejectBtn);
        card.appendChild(actions);
        listEl.appendChild(card);
      });
    } catch (e) {
      listEl.appendChild(el('div', 'card', 'Unavailable: ' + e.message));
    }
  }

  async function loadOperations() {
    const listEl = clearNode('operations-list');
    if (!listEl) return;
    try {
      const res = await api('/operations?status=UNKNOWN');
      const ops = res.operations || [];
      ops.forEach(function (op) {
        const card = el('div', 'card');
        card.appendChild(el('strong', '', op.opKey + ' · ' + op.toolName));
        const actions = el('div', 'row');
        const confirmBtn = el('button', 'primary', 'Confirm');
        confirmBtn.addEventListener('click', async function () {
          try {
            await api('/operations/' + encodeURIComponent(op.opKey) + '/reconcile', 'POST', { status: 'CONFIRMED', note: 'Confirmed in console' });
            await refreshAll();
          } catch (e) {
            setBanner('Reconcile failed: ' + e.message);
          }
        });
        const rejectBtn = el('button', 'danger', 'Mark Rejected');
        rejectBtn.addEventListener('click', async function () {
          try {
            await api('/operations/' + encodeURIComponent(op.opKey) + '/reconcile', 'POST', { status: 'REJECTED', note: 'Rejected in console' });
            await refreshAll();
          } catch (e) {
            setBanner('Reconcile failed: ' + e.message);
          }
        });
        actions.appendChild(confirmBtn);
        actions.appendChild(rejectBtn);
        card.appendChild(actions);
        listEl.appendChild(card);
      });
    } catch (e) {
      listEl.appendChild(el('div', 'card', 'Unavailable: ' + e.message));
    }
  }

  async function loadReleases() {
    const listEl = clearNode('releases-list');
    const countEl = document.getElementById('releases-count');
    if (!listEl) return;
    try {
      const res = await api('/releases');
      const releases = res.releases || [];
      if (countEl) countEl.textContent = String(releases.length);
      releases.slice(0, 15).forEach(function (r) {
        const card = el('div', 'card');
        const row = el('div', 'row');
        row.appendChild(el('strong', '', r.name + '@v' + r.version + ' [' + r.state + ']'));
        if (r.state === 'active' || r.state === 'canary') {
          const rbBtn = el('button', 'danger', 'Rollback');
          rbBtn.addEventListener('click', async function () {
            try {
              await api('/releases/rollback', 'POST', { name: r.name, reason: 'Emergency console rollback' });
              await refreshAll();
            } catch (e) {
              setBanner('Rollback failed: ' + e.message);
            }
          });
          row.appendChild(rbBtn);
        }
        card.appendChild(row);
        if (r.canary) {
          card.appendChild(el('pre', '', 'Canary stage: ' + r.canary.currentStagePercent + '% · samples=' + r.canary.stageSamples + ' · failures=' + r.canary.stageFailures));
        }
        listEl.appendChild(card);
      });
    } catch (e) {
      listEl.appendChild(el('div', 'card', 'Unavailable: ' + e.message));
    }
  }

  async function loadAuditAndKillSwitch() {
    const listEl = clearNode('audit-summary');
    const badge = document.getElementById('audit-badge');
    if (!listEl) return;
    try {
      const ks = await api('/budget/kill-switch');
      killSwitchActive = Boolean(ks.enabled);
      listEl.appendChild(el('div', 'card', 'Kill-Switch: ' + (killSwitchActive ? 'ACTIVE (HALTING WRITES)' : 'off')));
    } catch (e) {
      listEl.appendChild(el('div', 'card', 'Kill-Switch status unavailable: ' + e.message));
    }
    try {
      const audit = await api('/audit/verify');
      const valid = Boolean(audit.auditChainVerified);
      if (badge) {
        badge.textContent = valid ? 'verified' : 'BROKEN';
        badge.className = 'badge ' + (valid ? 'ok' : 'danger');
      }
      listEl.appendChild(el('div', 'card', 'Audit chain entries: ' + ((audit.verification && audit.verification.count) || 0)));
    } catch (e) {
      listEl.appendChild(el('div', 'card', 'Audit verification unavailable: ' + e.message));
    }
  }

  async function refreshAll() {
    if (!getToken()) return;
    setBanner('Refreshing workspace state...');
    await Promise.all([loadTasks(), loadApprovals(), loadOperations(), loadReleases(), loadAuditAndKillSwitch()]);
    setBanner('Connected · last synced at ' + new Date().toISOString());
  }

  document.getElementById('btn-connect')?.addEventListener('click', function () {
    const val = (tokenInput && tokenInput.value || '').trim();
    if (val) {
      window.sessionStorage.setItem('neusym_bearer_token', val);
      tokenInput.value = '';
      void refreshAll();
    }
  });
  document.getElementById('btn-refresh')?.addEventListener('click', function () {
    void refreshAll();
  });
  document.getElementById('btn-sweep-ops')?.addEventListener('click', async function () {
    try {
      await api('/operations/sweep-unknown', 'POST', {});
      await refreshAll();
    } catch (e) {
      setBanner('Sweep failed: ' + e.message);
    }
  });
  document.getElementById('btn-kill-switch')?.addEventListener('click', async function () {
    try {
      await api('/budget/kill-switch', 'POST', { enabled: !killSwitchActive, reason: 'Operator Console toggle' });
      await refreshAll();
    } catch (e) {
      setBanner('Kill-switch toggle failed: ' + e.message);
    }
  });

  if (getToken()) void refreshAll();
})();
`;
}
