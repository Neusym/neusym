import {
  BASE_STYLE,
  COLORS,
  STYLES,
  Screen,
  barHistory,
  bigText,
  bigWidth,
  box,
  dialog,
  displayWidth,
  formatDuration,
  inputLine,
  inset,
  kv,
  kvRow,
  listRow,
  meter,
  padEnd,
  panel,
  section,
  statusLook,
  toggle,
  truncate,
  wrap,
  type Rect,
  type Style,
} from '@neusym/lib-tui-primitives';
import {
  SCREENS,
  budgetView,
  envOpenCount,
  hourlyBuckets,
  ms,
  sortedTasks,
  taskCounts,
  taskElapsedMs,
  taskLabel,
  taskWorkspace,
  waitingRows,
  type Model,
  type ScreenId,
} from './model.js';
import { agentChoices, filterCommands, listLength } from './update.js';

export const MIN_COLS = 40;
export const MIN_ROWS = 12;

export interface Frame {
  readonly screen: Screen;
  /** Where the terminal cursor belongs (typing into a field), or undefined to hide it. */
  readonly cursor?: { readonly x: number; readonly y: number };
}

function windowStart(sel: number, len: number, h: number): number {
  return Math.max(0, Math.min(len - h, sel - Math.floor(h / 2)));
}

function clock(iso: string): string {
  const t = ms(iso);
  if (t === undefined) return '--:--:--';
  const d = new Date(t);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

function ago(nowMs: number, iso: string | undefined): string {
  const t = ms(iso);
  return t === undefined ? '-' : formatDuration(Math.max(0, nowMs - t));
}

function agentLabel(m: Model): string {
  if (m.agentDefId === undefined) return 'default';
  return agentChoices(m).find((d) => d.id === m.agentDefId)?.name ?? m.agentDefId;
}

// ---------------------------------------------------------------------------------------------
// Chrome: title, tabs, prompt, footer
// ---------------------------------------------------------------------------------------------

function drawTitle(s: Screen, m: Model): void {
  s.put(1, 0, '◆ neusym', STYLES.accentBold);
  s.put(10, 0, truncate(m.where, Math.max(0, s.cols - 30)), STYLES.muted);
  const badge =
    m.conn === 'live'
      ? { text: '● live', style: STYLES.ok }
      : m.conn === 'connecting'
        ? { text: '◌ connecting', style: STYLES.warn }
        : { text: `✕ offline${m.connError !== undefined ? `: ${m.connError}` : ''}`, style: STYLES.danger };
  const text = truncate(badge.text, Math.max(8, Math.floor(s.cols / 2)));
  s.put(s.cols - displayWidth(text) - 1, 0, text, badge.style);
}

function drawTabs(s: Screen, m: Model): void {
  let x = 1;
  SCREENS.forEach((sc, i) => {
    const waiting = sc.id === 'waiting' ? m.approvals.length + m.operations.length : 0;
    const label = `${i + 1} ${sc.label}${waiting > 0 ? ` ${waiting}` : ''}`;
    if (x + displayWidth(label) + 1 > s.cols) return;
    const active = sc.id === m.screen;
    s.put(x, 1, label, active ? STYLES.accentBold : waiting > 0 ? STYLES.warn : STYLES.muted);
    if (active) s.hline(x, 1, 0, ' ');
    x += displayWidth(label) + 2;
  });
}

function drawPrompt(s: Screen, m: Model): { x: number; y: number } | undefined {
  const y = s.rows - 2;
  const meta = `agent ${agentLabel(m)} · env ${m.envName ?? 'none'}`;
  const metaW = Math.min(displayWidth(meta), Math.max(0, Math.floor(s.cols / 2) - 2));
  if (metaW > 0) s.put(s.cols - metaW - 1, y, truncate(meta, metaW), STYLES.muted);
  const w = s.cols - 2 - (metaW > 0 ? metaW + 2 : 0);
  const cx = inputLine(s, 1, y, w, m.prompt.text, m.prompt.cursor, 'ask an agent to do something  (press i)', m.prompt.focused ? '> ' : '> ');
  return m.prompt.focused ? { x: cx, y } : undefined;
}

const HINTS: Readonly<Record<ScreenId, string>> = {
  home: 'enter open · c cancel · a approvals · n new agent · e new env · k kill switch · ctrl+p commands · ? keys',
  agents: 'enter open · t trace · c cancel · n new agent · [ ] pick agent · i ask · ctrl+p commands · ? keys',
  waiting: 'a approve · x reject · s sweep UNKNOWN · tab next screen · ctrl+p commands · ? keys',
  releases: 'b roll back · tab next screen · ctrl+p commands · ? keys',
  envs: 'enter use for prompt · e new · d delete · tab next screen · ctrl+p commands · ? keys',
  events: 'f follow on/off · ↑↓ scroll · home/end · tab next screen · ctrl+p commands · ? keys',
  refinements: 'b roll back · ↑↓ select · tab next screen · ctrl+p commands · ? keys',
};

function drawFooter(s: Screen, m: Model): void {
  const y = s.rows - 1;
  if (m.toast !== undefined) {
    const st: Style = m.toast.kind === 'error' ? STYLES.danger : m.toast.kind === 'ok' ? STYLES.ok : STYLES.accent;
    s.put(1, y, truncate(m.toast.text, s.cols - 2), st);
    return;
  }
  const hint = m.prompt.focused ? 'enter send · esc cancel typing' : HINTS[m.screen];
  s.put(1, y, truncate(hint, s.cols - 2), STYLES.dim);
}

// ---------------------------------------------------------------------------------------------
// Home
// ---------------------------------------------------------------------------------------------

function taskCells(m: Model, t: ReturnType<typeof sortedTasks>[number], statusW = 11) {
  const look = statusLook(t.status);
  const el = taskElapsedMs(t, m.nowMs);
  return [
    { text: look.glyph, width: 1, style: look.style },
    { text: taskLabel(t), width: 0 },
    { text: look.label, width: statusW, style: look.style },
    { text: el === undefined ? '-' : formatDuration(el), width: 7, align: 'right' as const, style: STYLES.muted },
  ];
}

function drawAgentsPanel(s: Screen, m: Model, r: Rect, focused: boolean): void {
  const c = taskCounts(m);
  const needsYou = m.approvals.length + m.operations.length;
  const content = panel(s, r, {
    title: 'Agents',
    sub: `${c.running} running · ${c.queued} queued · ${needsYou} waiting on you`,
    right: String(m.tasks.length),
    icon: '◆',
    focused,
  });
  if (content.w < 10 || content.h < 1) return;
  const tasks = sortedTasks(m);
  const envRows = Math.min(3, Math.max(1, m.envs.length));
  const reserve = content.h >= 12 ? 2 + envRows + 3 : 0;
  const listH = Math.max(1, content.h - reserve);
  if (tasks.length === 0) {
    s.put(content.x, content.y, truncate(m.loadedOnce ? 'No agents yet. Press i and ask one.' : 'Loading…', content.w), STYLES.muted);
  } else {
    const start = windowStart(m.sel.home, tasks.length, listH);
    for (let i = 0; i < listH; i++) {
      const t = tasks[start + i];
      if (t === undefined) break;
      listRow(s, content.x, content.y + i, content.w, start + i === m.sel.home && focused, taskCells(m, t));
    }
    if (tasks.length > listH) s.put(content.x + content.w - 1, content.y, '↕', STYLES.dim);
  }
  if (reserve === 0) return;
  let y = content.y + listH;
  y = section(s, content.x, y, content.w, 'Environments');
  if (m.envs.length === 0) {
    s.put(content.x, y, truncate('none yet · press e to create one', content.w), STYLES.muted);
    y += 1;
  } else {
    for (const e of m.envs.slice(0, envRows)) {
      const open = envOpenCount(m, e);
      s.put(content.x, y, e.name === m.envName ? '●' : ' ', STYLES.accent);
      s.put(content.x + 2, y, padEnd(e.name, Math.max(6, Math.floor(content.w * 0.35))), STYLES.text);
      const tail = e.workspace.split('/').filter((p) => p.length > 0).pop() ?? e.workspace;
      const right = open > 0 ? `${open} open` : 'idle';
      s.put(content.x + 3 + Math.max(6, Math.floor(content.w * 0.35)), y, truncate(tail, Math.max(1, content.w - Math.max(6, Math.floor(content.w * 0.35)) - 4 - displayWidth(right))), STYLES.muted);
      s.put(content.x + content.w - displayWidth(right), y, right, open > 0 ? STYLES.ok : STYLES.muted);
      y += 1;
    }
  }
  y = Math.max(y, content.y + content.h - 3);
  y = section(s, content.x, y, content.w);
  const waitText = needsYou === 0 ? 'nothing waiting on you' : `${m.approvals.length} approvals · ${m.operations.length} unknown operations`;
  s.put(content.x, y, truncate(`WAITING ON YOU  ${waitText}`, content.w), needsYou === 0 ? STYLES.muted : STYLES.warn);
}

function drawBudgetPanel(s: Screen, m: Model, r: Rect): void {
  const b = budgetView(m);
  const pct = b.ratio === undefined ? '--' : `${Math.min(999, Math.round(b.ratio * 100))}%`;
  const content = panel(s, r, {
    title: 'Budget',
    sub: b.scopeId === undefined ? 'no budget scope yet' : b.basis === 'none' ? `${b.scopeId} · no limit` : `${b.basis} of ${b.scopeId}`,
    icon: '▮',
  });
  if (content.w < 12) return;
  const headY = content.y - 3;
  if (headY >= r.y + 1 && bigWidth(pct) < content.w - 12) {
    bigText(s, content.x + content.w - bigWidth(pct), headY, pct, b.ratio !== undefined && b.ratio >= m.budgetMarker ? STYLES.dangerBold : STYLES.strong);
  }
  let y = content.y;
  const bottom = content.y + content.h;
  if (y < bottom) {
    meter(s, content.x, y, content.w, b.ratio ?? 0, { ...(b.ratio !== undefined ? { marker: m.budgetMarker } : {}), ...(b.ratio !== undefined && b.ratio >= m.budgetMarker ? { fill: STYLES.danger } : {}) });
    y += 2;
  }
  if (y + 1 < bottom) {
    kvRow(s, content.x, y, content.w, ['Limit', b.limitText], ['Spent', b.spentText]);
    kvRow(s, content.x, y + 1, content.w, ['Steps', b.stepsText], ['Tokens', b.tokensText]);
    y += 3;
  }
  if (y + 6 <= bottom) {
    y = section(s, content.x, y, content.w, 'Activity (24h)');
    const h = Math.max(2, Math.min(4, bottom - y - 7));
    const buckets = hourlyBuckets(m.snapshot?.recentActivity, m.nowMs);
    barHistory(s, content.x, y, content.w, h, buckets.counts, {
      muted: buckets.counts.map((n) => n === 0),
      marks: buckets.trouble,
    });
    y += h + 1;
    const total = buckets.counts.reduce((a, n) => a + n, 0);
    const troubled = buckets.trouble.filter(Boolean).length;
    kvRow(s, content.x, y, content.w, ['Changes (24h)', String(total)], ['Trouble hours', String(troubled)], );
    y += 2;
  }
  if (y + 4 <= bottom) {
    y = section(s, content.x, y, content.w, 'Guardrails');
    s.put(content.x, y, 'Kill switch', STYLES.muted);
    s.put(content.x + 12, y, m.killSwitch === undefined ? 'unavailable' : m.killSwitch ? 'ON: writes halted' : 'off', m.killSwitch === true ? STYLES.dangerBold : STYLES.dim);
    toggle(s, content.x + content.w - 4, y, m.killSwitch === true);
    s.put(content.x, y + 1, 'Follow live events', STYLES.muted);
    toggle(s, content.x + content.w - 4, y + 1, m.followEvents);
    if (y + 2 < bottom) {
      kv(
        s,
        content.x,
        y + 2,
        content.w,
        'Audit chain',
        m.audit === undefined ? 'unchecked' : m.audit.ok ? `verified · ${m.audit.count}` : 'BROKEN',
        m.audit === undefined ? STYLES.muted : m.audit.ok ? STYLES.ok : STYLES.dangerBold
      );
    }
  }
}

function drawHome(s: Screen, m: Model, body: Rect): void {
  if (body.w < 80) {
    drawAgentsPanel(s, m, body, true);
    return;
  }
  const left = Math.floor((body.w - 1) / 2);
  drawAgentsPanel(s, m, { x: body.x, y: body.y, w: left, h: body.h }, true);
  drawBudgetPanel(s, m, { x: body.x + left + 1, y: body.y, w: body.w - left - 1, h: body.h });
}

// ---------------------------------------------------------------------------------------------
// Other screens
// ---------------------------------------------------------------------------------------------

function drawTaskDetail(s: Screen, m: Model, r: Rect): void {
  const t = sortedTasks(m)[m.sel.agents];
  if (t === undefined) {
    const c = panel(s, r, { title: 'Detail', icon: '◇' });
    s.put(c.x, c.y, 'Select a task.', STYLES.muted);
    return;
  }
  const look = statusLook(t.status);
  const c = panel(s, r, { title: taskLabel(t), sub: `${look.label} · ${t.id}`, icon: '◇' });
  if (c.w < 8) return;
  let y = c.y;
  const bottom = c.y + c.h;
  const rows: [string, string][] = [
    ['Agent', t.agentDefId ?? 'default'],
    ['Role', t.workerRole ?? '-'],
    ['Folder', taskWorkspace(t) ?? '-'],
    ['Scope', t.scopeId ?? '-'],
    ['Started', t.createdAt !== undefined ? `${clock(t.createdAt)} (${ago(m.nowMs, t.createdAt)} ago)` : '-'],
  ];
  for (const [k, v] of rows) {
    if (y >= bottom) return;
    kv(s, c.x, y++, c.w, k, v);
  }
  const tree = m.trees[t.id];
  if (tree !== undefined && tree.nodes.length > 1 && y + 3 < bottom) {
    y = section(s, c.x, y, c.w, 'Sub-agents');
    for (const n of tree.nodes.slice(1, Math.max(1, bottom - y - 4))) {
      const l = statusLook(n.status);
      s.put(c.x + Math.min(6, n.depth) * 2, y, truncate(`${l.glyph} ${n.taskId} ${l.label}`, c.w), l.style);
      y++;
      if (y >= bottom - 4) break;
    }
  }
  const text = t.output ?? t.haltReason;
  if (text !== undefined && text.length > 0 && y + 3 < bottom) {
    y = section(s, c.x, y, c.w, t.output !== undefined ? 'Output' : `Halted ${t.haltCode ?? ''}`.trim());
    for (const line of wrap(text, c.w, Math.max(1, bottom - y))) {
      if (y >= bottom) break;
      s.put(c.x, y++, line, STYLES.text);
    }
  }
}

function drawAgents(s: Screen, m: Model, body: Rect): void {
  const wide = body.w >= 90;
  const listRect: Rect = wide ? { x: body.x, y: body.y, w: Math.floor(body.w * 0.46), h: body.h } : body;
  const c = panel(s, listRect, { title: 'Agents', sub: `${m.tasks.length} tasks · prompt runs ${agentLabel(m)}`, right: String(m.tasks.length), icon: '◆', focused: true });
  const tasks = sortedTasks(m);
  if (tasks.length === 0) s.put(c.x, c.y, truncate(m.loadedOnce ? 'No agents yet. Press i and ask one.' : 'Loading…', c.w), STYLES.muted);
  const start = windowStart(m.sel.agents, tasks.length, c.h);
  for (let i = 0; i < c.h; i++) {
    const t = tasks[start + i];
    if (t === undefined) break;
    listRow(s, c.x, c.y + i, c.w, start + i === m.sel.agents, taskCells(m, t));
  }
  if (wide) drawTaskDetail(s, m, { x: body.x + listRect.w + 1, y: body.y, w: body.w - listRect.w - 1, h: body.h });
}

function drawWaiting(s: Screen, m: Model, body: Rect): void {
  const rows = waitingRows(m);
  const c = panel(s, body, { title: 'Waiting on you', sub: `${m.approvals.length} approvals · ${m.operations.length} unknown operations`, right: String(rows.length), icon: '◐', focused: true });
  if (rows.length === 0) {
    s.put(c.x, c.y, 'Nothing is waiting on you.', STYLES.muted);
    return;
  }
  const detailH = c.h >= 12 ? 5 : 0;
  const listH = c.h - detailH;
  const start = windowStart(m.sel.waiting, rows.length, listH);
  for (let i = 0; i < listH; i++) {
    const row = rows[start + i];
    if (row === undefined) break;
    const sel = start + i === m.sel.waiting;
    if (row.kind === 'approval') {
      const a = row.approval;
      listRow(s, c.x, c.y + i, c.w, sel, [
        { text: 'APPROVAL', width: 10, style: STYLES.warn },
        { text: a.toolName, width: 22 },
        { text: a.args !== undefined ? JSON.stringify(a.args) : '', width: 0, style: STYLES.muted },
        { text: ago(m.nowMs, a.createdAt), width: 7, align: 'right', style: STYLES.muted },
      ]);
    } else {
      const o = row.operation;
      listRow(s, c.x, c.y + i, c.w, sel, [
        { text: 'UNKNOWN', width: 10, style: STYLES.danger },
        { text: o.toolName, width: 22 },
        { text: o.errorMessage ?? o.opKey, width: 0, style: STYLES.muted },
        { text: ago(m.nowMs, o.createdAt), width: 7, align: 'right', style: STYLES.muted },
      ]);
    }
  }
  const cur = rows[m.sel.waiting];
  if (cur !== undefined && detailH > 0) {
    const y = section(s, c.x, c.y + listH, c.w, cur.kind === 'approval' ? 'Request' : 'Operation');
    const text =
      cur.kind === 'approval'
        ? `${cur.approval.toolName} ${cur.approval.args !== undefined ? JSON.stringify(cur.approval.args) : ''}${cur.approval.reason !== undefined ? `  (${cur.approval.reason})` : ''}`
        : `${cur.operation.toolName} · ${cur.operation.opKey} · ${cur.operation.errorMessage ?? 'outcome unknown'}`;
    wrap(text, c.w, detailH - 2).forEach((line, i) => s.put(c.x, y + i, line, STYLES.text));
  }
}

function drawReleases(s: Screen, m: Model, body: Rect): void {
  const c = panel(s, body, { title: 'Releases', sub: `${m.releases.length} releases`, right: String(m.releases.length), icon: '▲', focused: true });
  if (m.releases.length === 0) {
    s.put(c.x, c.y, 'No releases yet.', STYLES.muted);
    return;
  }
  const start = windowStart(m.sel.releases, m.releases.length, c.h);
  for (let i = 0; i < c.h; i++) {
    const r = m.releases[start + i];
    if (r === undefined) break;
    const stateStyle: Style = r.state === 'active' ? STYLES.ok : r.state === 'canary' ? STYLES.warn : r.state === 'rolled_back' || r.state === 'revoked' ? STYLES.danger : STYLES.muted;
    const canary = r.canary !== undefined ? `${r.canary.currentStagePercent ?? 0}% · samples ${r.canary.stageSamples ?? 0} · failures ${r.canary.stageFailures ?? 0}` : '';
    listRow(s, c.x, c.y + i, c.w, start + i === m.sel.releases, [
      { text: `${r.name}@v${r.version}`, width: 26 },
      { text: r.state, width: 12, style: stateStyle },
      { text: canary, width: 0, style: STYLES.muted },
      { text: ago(m.nowMs, r.updatedAt), width: 7, align: 'right', style: STYLES.muted },
    ]);
  }
}

function drawEnvs(s: Screen, m: Model, body: Rect): void {
  const c = panel(s, body, { title: 'Environments', sub: `prompt launches in ${m.envName ?? 'no environment'}`, right: String(m.envs.length), icon: '▣', focused: true });
  if (m.envs.length === 0) {
    const lines = [
      'An environment is a saved place for agents to work: a folder, an agent, a worker role and a budget scope.',
      'You keep them here; agents never create or change one.',
      '',
      'Press e to create the first one.',
    ];
    let y = c.y;
    for (const l of lines) for (const w of wrap(l, c.w)) s.put(c.x, y++, w, STYLES.muted);
    return;
  }
  const listH = Math.max(1, c.h - (c.h >= 12 ? 6 : 0));
  const start = windowStart(m.sel.envs, m.envs.length, listH);
  for (let i = 0; i < listH; i++) {
    const e = m.envs[start + i];
    if (e === undefined) break;
    const open = envOpenCount(m, e);
    listRow(s, c.x, c.y + i, c.w, start + i === m.sel.envs, [
      { text: e.name === m.envName ? '●' : ' ', width: 1, style: STYLES.accent },
      { text: e.name, width: 18 },
      { text: e.workspace, width: 0, style: STYLES.muted },
      { text: open > 0 ? `${open} open` : 'idle', width: 8, align: 'right', style: open > 0 ? STYLES.ok : STYLES.muted },
    ]);
  }
  const cur = m.envs[m.sel.envs];
  if (cur !== undefined && c.h >= 12) {
    let y = section(s, c.x, c.y + listH, c.w, cur.name);
    kvRow(s, c.x, y, c.w, ['Folder', cur.workspace], ['Base dir', cur.baseDir ?? '-']);
    kvRow(s, c.x, y + 1, c.w, ['Agent', cur.agentDefId ?? 'default'], ['Worker role', cur.workerRole ?? 'any']);
    kv(s, c.x, y + 2, c.w, 'Budget scope', cur.scopeId ?? 'none');
  }
}

function drawEvents(s: Screen, m: Model, body: Rect): void {
  const c = panel(s, body, {
    title: 'Events',
    sub: m.followEvents ? 'following live' : 'paused (f to follow)',
    right: String(m.events.length),
    icon: '≡',
    focused: true,
  });
  if (m.events.length === 0) {
    s.put(c.x, c.y, m.conn === 'live' ? 'Waiting for events…' : 'Not connected.', STYLES.muted);
    return;
  }
  const end = m.events.length - m.eventScroll;
  const start = Math.max(0, end - c.h);
  for (let i = 0; i < c.h; i++) {
    const e = m.events[start + i];
    if (e === undefined) break;
    const typeStyle: Style = e.type.startsWith('approval') || e.type === 'guard.refused' ? STYLES.warn : e.type.includes('exceeded') || e.type.includes('failed') || e.type === 'kill_switch.changed' ? STYLES.danger : STYLES.accent;
    listRow(s, c.x, c.y + i, c.w, false, [
      { text: clock(e.at), width: 8, style: STYLES.dim },
      { text: e.type, width: 24, style: typeStyle },
      { text: e.taskId ?? '', width: 12, style: STYLES.muted },
      { text: e.text, width: 0, style: STYLES.text },
    ]);
  }
}

function drawRefinementDetail(s: Screen, m: Model, r: Rect): void {
  const ref = m.refinements[m.sel.refinements];
  if (ref === undefined) {
    const c = panel(s, r, { title: 'Detail', icon: '◇' });
    s.put(c.x, c.y, 'Select a refinement.', STYLES.muted);
    return;
  }
  const c = panel(s, r, { title: ref.id, sub: `${ref.scope} · ${ref.status}`, icon: '◇' });
  if (c.w < 8) return;
  let y = c.y;
  const bottom = c.y + c.h;
  const rows: [string, string][] = [
    ['Layer', `${ref.layer}:${ref.targetKey}`],
    ['Scope', ref.sessionId !== undefined ? `${ref.scope} (${ref.sessionId})` : ref.scope],
    ['Trigger', ref.triggerKind],
    ['Updated', `${clock(ref.updatedAt)} (${ago(m.nowMs, ref.updatedAt)} ago)`],
    ...(ref.noteId !== undefined ? [['Note', ref.noteId] as [string, string]] : []),
    ...(ref.proposalId !== undefined ? [['Proposal', ref.proposalId] as [string, string]] : []),
    ...(ref.releaseId !== undefined ? [['Release', ref.releaseId] as [string, string]] : []),
    ...(ref.errorCode !== undefined ? [['Error', `${ref.errorCode}${ref.errorMessage ? `: ${ref.errorMessage}` : ''}`] as [string, string]] : []),
    ...(ref.revertReason !== undefined ? [['Reverted', `${ref.revertReason}${ref.revertedBy ? ` (${ref.revertedBy})` : ''}`] as [string, string]] : []),
    ...(ref.operatorAction !== undefined ? [['Action', ref.operatorAction] as [string, string]] : []),
  ];
  for (const [k, v] of rows) {
    if (y >= bottom) return;
    kv(s, c.x, y++, c.w, k, v);
  }
  const matchedNote = ref.noteId !== undefined ? m.promptNotes.find((n) => n.id === ref.noteId) : undefined;
  if (matchedNote !== undefined && y + 2 < bottom) {
    y = section(s, c.x, y, c.w, `Note Content (${matchedNote.active ? 'active' : 'inactive'})`);
    if (y < bottom) kv(s, c.x, y++, c.w, 'Title', matchedNote.title);
    const maxNoteLines = Math.max(1, Math.min(4, bottom - y - 3));
    for (const line of wrap(matchedNote.content, c.w, maxNoteLines)) {
      if (y >= bottom) break;
      s.put(c.x, y++, line, STYLES.text);
    }
  }
  const matchedProposal = ref.proposalId !== undefined ? m.proposals[ref.proposalId] : undefined;
  if (matchedProposal?.diff !== undefined && y + 2 < bottom) {
    y = section(s, c.x, y, c.w, 'Proposal Diff');
    const changed = matchedProposal.diff.lines.filter((l) => l.op !== 'same');
    const preview = changed.length > 0 ? changed : matchedProposal.diff.lines;
    const maxDiffLines = Math.max(1, Math.min(5, bottom - y - 2));
    for (const d of preview.slice(0, maxDiffLines)) {
      if (y >= bottom) break;
      const prefix = d.op === 'added' ? '+ ' : d.op === 'removed' ? '- ' : '  ';
      const style = d.op === 'added' ? STYLES.ok : d.op === 'removed' ? STYLES.danger : STYLES.muted;
      s.put(c.x, y++, truncate(`${prefix}${d.text}`, c.w), style);
    }
  } else if (ref.proposalId !== undefined && y + 1 < bottom) {
    s.put(c.x, y++, truncate('Press enter to load and inspect proposal diff.', c.w), STYLES.dim);
  }
  if (y + 2 < bottom) {
    y = section(s, c.x, y, c.w, 'Evidence');
    if (ref.triggerEvidence.runIds.length > 0 && y < bottom) {
      kv(s, c.x, y++, c.w, 'Runs', ref.triggerEvidence.runIds.join(', '));
    }
    if (ref.triggerEvidence.defectIds.length > 0 && y < bottom) {
      kv(s, c.x, y++, c.w, 'Defects', ref.triggerEvidence.defectIds.join(', '));
    }
    for (const line of wrap(ref.triggerEvidence.reason, c.w, Math.max(1, bottom - y))) {
      if (y >= bottom) break;
      s.put(c.x, y++, line, STYLES.text);
    }
  }
}

function drawRefinements(s: Screen, m: Model, body: Rect): void {
  const wide = body.w >= 90;
  const listRect: Rect = wide ? { x: body.x, y: body.y, w: Math.floor(body.w * 0.52), h: body.h } : body;
  const c = panel(s, listRect, {
    title: 'Refinements',
    sub: 'enter inspect · b rollback',
    right: String(m.refinements.length),
    icon: '✦',
    focused: true,
  });
  if (m.refinements.length === 0) {
    s.put(c.x, c.y, truncate(m.loadedOnce ? 'No harness-refinement refinements recorded.' : 'Loading…', c.w), STYLES.muted);
    if (wide) drawRefinementDetail(s, m, { x: body.x + listRect.w + 1, y: body.y, w: body.w - listRect.w - 1, h: body.h });
    return;
  }
  const start = windowStart(m.sel.refinements, m.refinements.length, c.h);
  for (let i = 0; i < c.h; i++) {
    const ref = m.refinements[start + i];
    if (ref === undefined) break;
    const statusStyle: Style =
      ref.status === 'applied' || ref.status === 'proposed'
        ? STYLES.ok
        : ref.status === 'queued'
          ? STYLES.warn
          : ref.status === 'failed' || ref.status === 'reverted'
            ? STYLES.danger
            : STYLES.muted;
    listRow(s, c.x, c.y + i, c.w, start + i === m.sel.refinements, [
      { text: ref.id, width: 14 },
      { text: ref.status, width: 9, style: statusStyle },
      { text: `${ref.scope}:${ref.layer}:${ref.targetKey}`, width: 0, style: STYLES.muted },
      { text: ago(m.nowMs, ref.updatedAt), width: 7, align: 'right', style: STYLES.muted },
    ]);
  }
  if (wide) drawRefinementDetail(s, m, { x: body.x + listRect.w + 1, y: body.y, w: body.w - listRect.w - 1, h: body.h });
}

// ---------------------------------------------------------------------------------------------
// Modals
// ---------------------------------------------------------------------------------------------

function drawTaskModal(s: Screen, m: Model, taskId: string, scroll: number): void {
  const t = m.tasks.find((x) => x.id === taskId);
  const r: Rect = { x: 3, y: 2, w: Math.max(20, s.cols - 6), h: Math.max(8, s.rows - 5) };
  s.fill(r, { bg: COLORS.panelBg });
  const inner = box(s, r, true);
  const pad = inset(inner, 1, 0);
  if (t === undefined) {
    s.put(pad.x, pad.y, 'This task is gone.', STYLES.muted);
    return;
  }
  const look = statusLook(t.status);
  const lines: { text: string; style: Style }[] = [];
  const push = (text: string, style: Style = STYLES.text) => {
    for (const l of wrap(text, pad.w)) lines.push({ text: l, style });
  };
  push(`${look.glyph} ${look.label}  ·  ${t.id}`, look.style);
  lines.push({ text: '', style: STYLES.text });
  push('PROMPT', STYLES.label);
  push(t.prompt);
  const meta = [t.agentDefId !== undefined ? `agent ${t.agentDefId}` : '', t.workerRole !== undefined ? `role ${t.workerRole}` : '', t.scopeId !== undefined ? `scope ${t.scopeId}` : '', taskWorkspace(t) !== undefined ? `folder ${taskWorkspace(t)}` : ''].filter((x) => x.length > 0);
  if (meta.length > 0) push(meta.join(' · '), STYLES.muted);
  const tree = m.trees[t.id];
  if (tree !== undefined && tree.nodes.length > 1) {
    lines.push({ text: '', style: STYLES.text });
    push(`SUB-AGENTS${tree.truncated ? ' (cut short)' : ''}`, STYLES.label);
    for (const n of tree.nodes.slice(1)) {
      const l = statusLook(n.status);
      lines.push({ text: `${'  '.repeat(Math.min(6, n.depth))}${l.glyph} ${n.taskId}  ${l.label}${n.workerRole !== undefined ? `  ${n.workerRole}` : ''}`, style: l.style });
    }
  }
  if (t.output !== undefined && t.output.length > 0) {
    lines.push({ text: '', style: STYLES.text });
    push('OUTPUT', STYLES.label);
    push(t.output);
  }
  if (t.haltReason !== undefined) {
    lines.push({ text: '', style: STYLES.text });
    push(`HALTED ${t.haltCode ?? ''}`.trim(), STYLES.label);
    push(t.haltReason, STYLES.warn);
  }
  if (t.output === undefined && t.refusedAnswer !== undefined) {
    lines.push({ text: '', style: STYLES.text });
    push('ANSWER, NOT ACCEPTED AS THE RESULT', STYLES.label);
    push(t.refusedAnswer.output ?? JSON.stringify(t.refusedAnswer.structuredOutput));
  }
  const h = pad.h - 1;
  const maxScroll = Math.max(0, lines.length - h);
  const at = Math.min(scroll, maxScroll);
  lines.slice(at, at + h).forEach((l, i) => s.put(pad.x, pad.y + i, l.text, l.style));
  const open = ['queued', 'running', 'waiting', 'reconciling'].includes(t.status);
  const hint = `esc close · ↑↓ scroll${t.activeRunId !== undefined ? ' · t trace' : ''}${open ? ' · c cancel task' : ''}${maxScroll > 0 ? `  (${at + 1}-${Math.min(lines.length, at + h)} of ${lines.length})` : ''}`;
  s.put(pad.x, inner.y + inner.h - 1, truncate(hint, pad.w), STYLES.muted);
}

function drawTraceModal(s: Screen, m: Model, runId: string, scroll: number): void {
  const trace = m.traces[runId];
  const r: Rect = { x: 3, y: 2, w: Math.max(20, s.cols - 6), h: Math.max(8, s.rows - 5) };
  s.fill(r, { bg: COLORS.panelBg });
  const inner = box(s, r, true);
  const pad = inset(inner, 1, 0);
  if (trace === undefined) {
    s.put(pad.x, pad.y, truncate(`Loading trace for ${runId}…`, pad.w), STYLES.muted);
    s.put(pad.x, inner.y + inner.h - 1, truncate('esc close', pad.w), STYLES.muted);
    return;
  }
  const lines: { text: string; style: Style }[] = [];
  const push = (text: string, style: Style = STYLES.text) => {
    for (const l of wrap(text, pad.w)) lines.push({ text: l, style });
  };
  const status = trace.summary?.status ?? trace.trajectory?.status ?? 'unknown';
  const haltCode = trace.summary?.haltCode ?? trace.trajectory?.haltCode;
  const look = statusLook(status);
  push(`${look.glyph} Trace · ${trace.runId}${haltCode !== undefined ? ` (${haltCode})` : ''}`, look.style);
  const ids = [
    trace.taskId !== undefined ? `task ${trace.taskId}` : '',
    trace.traceId !== undefined ? `trace ${trace.traceId}` : '',
    trace.sessionId !== undefined ? `session ${trace.sessionId}` : '',
  ].filter((x) => x.length > 0);
  if (ids.length > 0) push(ids.join(' · '), STYLES.muted);

  if (trace.summary !== undefined) {
    const tokens = (trace.summary.inputTokens ?? 0) + (trace.summary.outputTokens ?? 0);
    const cost = trace.summary.costUsd !== undefined ? `$${trace.summary.costUsd.toFixed(4)}` : '-';
    push(`steps ${trace.summary.steps ?? 0} · tokens ${tokens} · cost ${cost} · refusals ${trace.summary.refusals ?? 0}`, STYLES.muted);
  }
  if (trace.audit !== undefined) {
    push(
      `Audit chain: ${trace.audit.valid ? 'verified' : 'BROKEN'} (${trace.audit.entriesCount} task entries, ${trace.audit.count} total)`,
      trace.audit.valid ? STYLES.ok : STYLES.dangerBold
    );
  }

  const refs = trace.trajectory?.activeHarnessRefs ?? [];
  if (refs.length > 0) {
    lines.push({ text: '', style: STYLES.text });
    push(`ACTIVE HARNESS REFS (${refs.length})`, STYLES.label);
    for (const ref of refs) {
      push(`  ${ref.kind}:${ref.id}${ref.version !== undefined ? `@v${ref.version}` : ''}`, STYLES.text);
    }
  } else if (trace.trajectoryOmittedReason !== undefined) {
    lines.push({ text: '', style: STYLES.text });
    push(`TRAJECTORY OMITTED (${trace.trajectoryOmittedReason})`, STYLES.warn);
  }

  if (trace.defects.length > 0) {
    lines.push({ text: '', style: STYLES.text });
    push(`DEFECTS (${trace.defects.length})`, STYLES.label);
    for (const d of trace.defects) {
      push(`  [${d.source}] ${d.defectId}${d.summary ? `: ${d.summary}` : ''}`, STYLES.warn);
    }
  }

  if (trace.spanTree.length > 0) {
    lines.push({ text: '', style: STYLES.text });
    push(`SPANS (${trace.spans.length})`, STYLES.label);
    const walk = (nodes: typeof trace.spanTree, depth: number) => {
      for (const node of nodes) {
        const prefix = '  '.repeat(Math.min(6, depth));
        const mark = node.span.status === 'error' ? '✕' : '·';
        const err = node.span.errorMessage !== undefined ? ` — ${node.span.errorMessage}` : '';
        push(`${prefix}${mark} ${node.span.name} (${node.span.durationMs}ms)${err}`, node.span.status === 'error' ? STYLES.danger : STYLES.text);
        walk(node.children, depth + 1);
      }
    };
    walk(trace.spanTree, 0);
  }

  if (trace.events.length > 0) {
    lines.push({ text: '', style: STYLES.text });
    push(`EVENTS (${trace.events.length})`, STYLES.label);
    for (const ev of trace.events.slice(0, 60)) {
      push(`  #${ev.seq} ${clock(ev.occurredAt)} ${ev.type} (${ev.source})`, STYLES.muted);
    }
    if (trace.events.length > 60) push(`  … ${trace.events.length - 60} more event(s)`, STYLES.dim);
  }

  const h = pad.h - 1;
  const maxScroll = Math.max(0, lines.length - h);
  const at = Math.min(scroll, maxScroll);
  lines.slice(at, at + h).forEach((l, i) => s.put(pad.x, pad.y + i, l.text, l.style));
  const hint = `esc close · ↑↓ scroll${maxScroll > 0 ? `  (${at + 1}-${Math.min(lines.length, at + h)} of ${lines.length})` : ''}`;
  s.put(pad.x, inner.y + inner.h - 1, truncate(hint, pad.w), STYLES.muted);
}

function drawRefinementModal(s: Screen, m: Model, refinementId: string, scroll: number): void {
  const ref = m.refinements.find((r) => r.id === refinementId);
  const r: Rect = { x: 3, y: 2, w: Math.max(20, s.cols - 6), h: Math.max(8, s.rows - 5) };
  s.fill(r, { bg: COLORS.panelBg });
  const inner = box(s, r, true);
  const pad = inset(inner, 1, 0);
  if (ref === undefined) {
    s.put(pad.x, pad.y, 'This refinement is gone.', STYLES.muted);
    s.put(pad.x, inner.y + inner.h - 1, truncate('esc close', pad.w), STYLES.muted);
    return;
  }
  const lines: { text: string; style: Style }[] = [];
  const push = (text: string, style: Style = STYLES.text) => {
    for (const l of wrap(text, pad.w)) lines.push({ text: l, style });
  };
  push(`✦ Refinement · ${ref.id} (${ref.status})`, ref.status === 'failed' || ref.status === 'reverted' ? STYLES.danger : STYLES.ok);
  push(
    `scope ${ref.scope}${ref.sessionId !== undefined ? ` (${ref.sessionId})` : ''} · layer ${ref.layer}:${ref.targetKey} · trigger ${ref.triggerKind}`,
    STYLES.muted
  );
  if (ref.noteId !== undefined) push(`note ${ref.noteId}`, STYLES.muted);
  if (ref.proposalId !== undefined) push(`proposal ${ref.proposalId}`, STYLES.muted);
  if (ref.releaseId !== undefined) push(`release ${ref.releaseId}`, STYLES.muted);
  if (ref.errorCode !== undefined) push(`error ${ref.errorCode}${ref.errorMessage ? `: ${ref.errorMessage}` : ''}`, STYLES.danger);
  if (ref.revertReason !== undefined) push(`reverted: ${ref.revertReason}${ref.revertedBy ? ` (${ref.revertedBy})` : ''}`, STYLES.warn);

  const note = ref.noteId !== undefined ? m.promptNotes.find((n) => n.id === ref.noteId) : undefined;
  if (note !== undefined) {
    lines.push({ text: '', style: STYLES.text });
    push(`PROMPT NOTE · ${note.title} (${note.active ? 'active' : 'inactive'}, v${note.version})`, STYLES.label);
    push(note.content);
  }

  if (ref.proposalId !== undefined) {
    const prop = m.proposals[ref.proposalId];
    lines.push({ text: '', style: STYLES.text });
    if (prop === undefined) {
      push(`PROPOSAL DIFF (${ref.proposalId}) — loading…`, STYLES.muted);
    } else if (prop.diff !== undefined) {
      push(`PROPOSAL DIFF · ${prop.id} (${prop.state})`, STYLES.label);
      for (const d of prop.diff.lines) {
        const prefix = d.op === 'added' ? '+ ' : d.op === 'removed' ? '- ' : '  ';
        const style = d.op === 'added' ? STYLES.ok : d.op === 'removed' ? STYLES.danger : STYLES.muted;
        push(`${prefix}${d.text}`, style);
      }
    } else {
      push(`PROPOSAL ${prop.id} (${prop.state}) — no diff recorded.`, STYLES.muted);
    }
  }

  lines.push({ text: '', style: STYLES.text });
  push('EVIDENCE', STYLES.label);
  if (ref.triggerEvidence.runIds.length > 0) push(`runs: ${ref.triggerEvidence.runIds.join(', ')}`, STYLES.muted);
  if (ref.triggerEvidence.defectIds.length > 0) push(`defects: ${ref.triggerEvidence.defectIds.join(', ')}`, STYLES.muted);
  push(ref.triggerEvidence.reason);

  const h = pad.h - 1;
  const maxScroll = Math.max(0, lines.length - h);
  const at = Math.min(scroll, maxScroll);
  lines.slice(at, at + h).forEach((l, i) => s.put(pad.x, pad.y + i, l.text, l.style));
  const rollbackable = ref.status === 'applied' || ref.status === 'proposed' || ref.status === 'queued';
  const hint = `esc close · ↑↓ scroll${rollbackable ? ' · b rollback' : ''}${maxScroll > 0 ? `  (${at + 1}-${Math.min(lines.length, at + h)} of ${lines.length})` : ''}`;
  s.put(pad.x, inner.y + inner.h - 1, truncate(hint, pad.w), STYLES.muted);
}

function drawForm(s: Screen, modal: Extract<NonNullable<Model['modal']>, { kind: 'form' }>): { x: number; y: number } | undefined {
  const w = Math.min(s.cols - 2, 72);
  const h = Math.min(s.rows - 2, modal.fields.length * 2 + 5);
  const r: Rect = { x: Math.floor((s.cols - w) / 2), y: Math.floor((s.rows - h) / 2), w, h };
  s.fill(r, { bg: COLORS.panelBg });
  const inner = box(s, r, true);
  const pad = inset(inner, 1, 0);
  s.put(pad.x, pad.y, truncate(modal.title, pad.w), STYLES.strong);
  let cursor: { x: number; y: number } | undefined;
  const labelW = Math.min(14, Math.max(...modal.fields.map((f) => displayWidth(f.label))) + 1);
  modal.fields.forEach((f, i) => {
    const y = pad.y + 2 + i * 2;
    if (y >= inner.y + inner.h - 2) return;
    const focused = i === modal.focus;
    s.put(pad.x, y, padEnd(f.label + (f.required === true ? '*' : ''), labelW), focused ? STYLES.accentBold : STYLES.muted);
    const fx = pad.x + labelW + 1;
    const fw = Math.max(4, pad.w - labelW - 1);
    if (f.value.length === 0) {
      s.put(fx, y, truncate(f.hint ?? '', fw), STYLES.dim);
      if (focused) cursor = { x: fx, y };
    } else {
      const flat = f.value.replace(/\n/g, '↵');
      const chars = [...flat];
      const cur = Math.min(f.cursor, chars.length);
      let start = 0;
      while (start < cur && displayWidth(chars.slice(start, cur).join('')) >= fw) start++;
      s.put(fx, y, truncate(chars.slice(start).join(''), fw, ''), STYLES.text);
      if (focused) cursor = { x: fx + displayWidth(chars.slice(start, cur).join('')), y };
    }
    if (focused) s.put(pad.x - 1, y, '▌', { fg: COLORS.focus });
  });
  const last = inner.y + inner.h - 1;
  if (modal.error !== undefined) s.put(pad.x, last - 1, truncate(modal.error, pad.w), STYLES.danger);
  s.put(pad.x, last, truncate('enter next / save on the last field · tab switch · esc cancel', pad.w), STYLES.muted);
  return cursor;
}

function drawPalette(s: Screen, modal: Extract<NonNullable<Model['modal']>, { kind: 'palette' }>): { x: number; y: number } {
  const items = filterCommands(modal.query);
  const w = Math.min(s.cols - 2, 56);
  const h = Math.min(s.rows - 2, Math.min(items.length, 10) + 5);
  const r: Rect = { x: Math.floor((s.cols - w) / 2), y: Math.max(1, Math.floor((s.rows - h) / 3)), w, h };
  s.fill(r, { bg: COLORS.panelBg });
  const inner = box(s, r, true);
  const pad = inset(inner, 1, 0);
  const cx = inputLine(s, pad.x, pad.y, pad.w, modal.query, [...modal.query].length, 'type a command', '› ');
  const shown = Math.max(0, inner.h - 3);
  const start = windowStart(modal.index, items.length, shown);
  for (let i = 0; i < shown; i++) {
    const c = items[start + i];
    if (c === undefined) break;
    listRow(s, pad.x, pad.y + 2 + i, pad.w, start + i === Math.min(modal.index, items.length - 1), [
      { text: c.label, width: 0 },
      { text: c.keys, width: 3, style: STYLES.muted },
    ]);
  }
  if (items.length === 0) s.put(pad.x, pad.y + 2, 'no command matches', STYLES.muted);
  return { x: cx, y: pad.y };
}

const HELP_LINES: readonly string[] = [
  '1-7 / tab         switch screen',
  'ctrl+p            command palette',
  'i or /            ask an agent (enter sends, esc stops typing)',
  '[ ]               pick the agent definition the prompt runs',
  'up/down  pgup/pgdn  move in a list     enter  open / use',
  'c                 cancel the selected task',
  't                 inspect the selected task run trace',
  'a / x             approve / reject (Waiting); on Home, a opens Waiting',
  's                 sweep UNKNOWN operations',
  'b                 roll back the selected release or refinement',
  'n / e             new agent definition / new environment',
  'd                 delete the selected environment',
  'k                 kill switch on or off',
  'f                 follow live events on or off',
  'r                 refresh now      q or ctrl+c  quit',
];

// ---------------------------------------------------------------------------------------------
// The frame
// ---------------------------------------------------------------------------------------------

export function view(m: Model): Frame {
  const s = new Screen(m.cols, m.rows, BASE_STYLE);
  if (m.cols < MIN_COLS || m.rows < MIN_ROWS) {
    s.put(1, 0, truncate(`Terminal too small: need ${MIN_COLS}x${MIN_ROWS}, have ${m.cols}x${m.rows}.`, m.cols - 2), STYLES.warn);
    return { screen: s };
  }
  drawTitle(s, m);
  drawTabs(s, m);
  const body: Rect = { x: 0, y: 2, w: s.cols, h: s.rows - 4 };
  switch (m.screen) {
    case 'home':
      drawHome(s, m, body);
      break;
    case 'agents':
      drawAgents(s, m, body);
      break;
    case 'waiting':
      drawWaiting(s, m, body);
      break;
    case 'releases':
      drawReleases(s, m, body);
      break;
    case 'envs':
      drawEnvs(s, m, body);
      break;
    case 'events':
      drawEvents(s, m, body);
      break;
    case 'refinements':
      drawRefinements(s, m, body);
      break;
  }
  const promptCursor = drawPrompt(s, m);
  drawFooter(s, m);
  let cursor = promptCursor;
  const modal = m.modal;
  if (modal !== undefined) {
    cursor = undefined;
    switch (modal.kind) {
      case 'confirm':
        dialog(s, modal.title, modal.body, 'enter / y confirm · esc / n cancel', { danger: modal.danger, width: Math.min(s.cols - 4, 70) });
        break;
      case 'help':
        dialog(s, 'Keys', HELP_LINES, 'esc closes', { width: 78 });
        break;
      case 'task':
        drawTaskModal(s, m, modal.taskId, modal.scroll);
        break;
      case 'trace':
        drawTraceModal(s, m, modal.runId, modal.scroll);
        break;
      case 'refinement':
        drawRefinementModal(s, m, modal.refinementId, modal.scroll);
        break;
      case 'form':
        cursor = drawForm(s, modal);
        break;
      case 'palette':
        cursor = drawPalette(s, modal);
        break;
    }
  }
  return { screen: s, ...(cursor !== undefined ? { cursor } : {}) };
}

export { listLength };
