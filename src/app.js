// 工坊沙盘：把三通供汽管网画成可操作的关卡
//
// 布局约定：
//   - 左侧画布是“沙盘”，按节点坐标画母管、支管、阀门、压机与流量箭头；
//   - 右侧是仪表：母管压力/存量、夹具状态、仓库完成件数、每拍结算表；
//   - 顶部是关卡选择与可复现输入（动作脚本 + 种子）；
//   - 底部是结算台：选择“立即重分区 / 保留旧段存量”，点“下一拍”。

import {
  phase, tick, snapshot, runScript, explain, POLICY, gaugePressure, pathsTo,
} from './engine.js';
import { SCENARIOS, scenarioById, scriptJson } from './specs.js';

const $ = (id) => document.getElementById(id);
let state = null;
let scenario = null;
let variant = null;
let beatQueue = [];

const LAYOUT = {
  header: { x: 90, y: 300, w: 120, h: 56 },
  mf: { x: 300, y: 300 },
  a: { x: 520, y: 170 },
  b: { x: 520, y: 300 },
  c: { x: 520, y: 430 },
  d: { x: 700, y: 430 },
};

function machineForNode(nodeId) {
  return state.machines.find((m) => m.node === nodeId) ?? null;
}

function loadScenario(id, opts = {}) {
  scenario = scenarioById(id);
  if (!scenario) throw new Error(`未知关卡 ${id}`);
  variant = scenario.variants?.find((v) => v.id === opts.variantId) ?? null;
  const spec = structuredClone(scenario.spec);
  if (opts.policy) spec.policy = opts.policy;
  state = phase(spec);
  beatQueue = (variant ? variant.script : (scenario.script ?? [])).map((b) => structuredClone(b));
  $('scenario-title').textContent = scenario.title;
  $('scenario-blurb').textContent = scenario.blurb;
  $('scenario-focus').textContent = scenario.focus ?? '';
  renderScenarioPicker();
  renderVariantPicker();
  renderScriptPanel();
  render();
}

function renderScenarioPicker() {
  const wrap = $('scenario-picker');
  wrap.innerHTML = '';
  for (const sc of SCENARIOS) {
    const btn = document.createElement('button');
    btn.className = 'scenario-btn' + (sc.id === scenario.id ? ' active' : '');
    btn.textContent = sc.title;
    btn.onclick = () => loadScenario(sc.id, { policy: state?.policy });
    wrap.appendChild(btn);
  }
}

function renderVariantPicker() {
  const wrap = $('variant-picker');
  wrap.innerHTML = '';
  if (!scenario.variants) { wrap.hidden = true; return; }
  wrap.hidden = false;
  for (const v of scenario.variants) {
    const btn = document.createElement('button');
    btn.className = 'variant-btn' + (v.id === variant?.id ? ' active' : '');
    btn.textContent = v.title;
    btn.onclick = () => loadScenario(scenario.id, { variantId: v.id, policy: state.policy });
    wrap.appendChild(btn);
  }
}

function renderScriptPanel() {
  const json = scriptJson({ ...scenario, script: variant ? variant.script : (scenario.script ?? []) });
  $('script-json').textContent = json;
  $('seed-input').value = scenario.spec.seed ?? 0;
}

// 手工“下一拍”：从队列取一拍；队列空则空转一拍。
function stepOnce(actions = null) {
  const queued = beatQueue.length ? beatQueue[0] : null;
  const act = actions ?? (queued?.actions ?? []);
  const rec = tick(state, act);
  if (queued) {
    if ((queued.ticks ?? 1) <= 1) beatQueue.shift();
    else queued.ticks -= 1;
  }
  render(rec);
}

function runAll() {
  while (beatQueue.length) {
    const b = beatQueue[0];
    const acts = b.actions ?? [];
    tick(state, acts);
    if ((b.ticks ?? 1) <= 1) beatQueue.shift();
    else b.ticks -= 1;
  }
  render(state.log.at(-1));
}

function resetRun() {
  loadScenario(scenario.id, { variantId: variant?.id, policy: state.policy });
}

// ------- 画布 -------

function render(rec = state.log.at(-1)) {
  const snap = snapshot(state);
  drawSandbox(snap, rec);
  renderGauges(snap, rec);
  renderMachines(snap, rec);
  renderArrowsTable(snap, rec);
  renderLog(snap);
  renderExplain(rec);
  renderControls(snap);
}

function drawSandbox(snap, rec) {
  const cv = $('sandbox');
  const g = cv.getContext('2d');
  const W = cv.width, H = cv.height;
  g.clearRect(0, 0, W, H);
  g.fillStyle = '#0b1420';
  g.fillRect(0, 0, W, H);

  // 网格
  g.strokeStyle = '#14202f';
  g.lineWidth = 1;
  for (let x = 0; x < W; x += 40) { g.beginPath(); g.moveTo(x, 0); g.lineTo(x, H); g.stroke(); }
  for (let y = 0; y < H; y += 40) { g.beginPath(); g.moveTo(0, y); g.lineTo(W, y); g.stroke(); }

  const pos = (id) => LAYOUT[id] ?? { x: 300, y: 300 };
  const edgeById = new Map(snap.edges.map((e) => [e.id, e]));

  // 管段
  for (const e of snap.edges) {
    const p1 = pos(e.a), p2 = pos(e.b);
    const open = e.open;
    const flow = e.flow;
    g.strokeStyle = flow > 0 ? '#ffb03a' : open ? '#3a6f8f' : '#5a2a2a';
    g.lineWidth = flow > 0 ? 4 + Math.min(6, flow / 3) : 3;
    if (!open) g.setLineDash([8, 8]);
    g.beginPath();
    g.moveTo(p1.x, p1.y);
    g.lineTo(p2.x, p2.y);
    g.stroke();
    g.setLineDash([]);

    // 流量箭头（只在本拍有流量时画）
    if (flow > 0) drawFlowArrows(g, p1, p2, flow);

    // 阀门图标
    const valve = snap.valves.find((v) => v.id === e.valve);
    if (valve) drawValve(g, mid(p1, p2), valve.open, valve.id);

    // 管段余汽
    if (e.carry > 0) {
      const m = mid(p1, p2);
      g.fillStyle = 'rgba(255,176,58,0.18)';
      g.fillRect(m.x - 14, m.y - 14, 28, 28);
      g.fillStyle = '#ffb03a';
      g.font = '11px ui-monospace, monospace';
      g.fillText(`余${e.carry}`, m.x - 13, m.y + 4);
    }
    if (e.residualUsed > 0) {
      const m = mid(p1, p2);
      g.fillStyle = '#7fe3a0';
      g.font = '11px ui-monospace, monospace';
      g.fillText(`用余${e.residualUsed}`, m.x - 16, m.y + 22);
    }
  }

  // 节点
  drawHeader(g, snap);
  drawTee(g, pos('mf'));
  for (const id of ['a', 'b', 'c', 'd']) drawBranchNode(g, pos(id), id, snap);

  // 压机
  for (const id of ['a', 'b', 'c']) {
    const m = machineForNode(id);
    if (m) drawMachine(g, pos(id), m, rec);
  }

  // 关阀段：标出“压力滞留”
  for (const e of snap.edges) {
    if (!e.open && e.carry > 0) {
      const m = mid(pos(e.a), pos(e.b));
      g.fillStyle = '#ff6b6b';
      g.font = 'bold 11px ui-monospace, monospace';
      g.fillText(`滞留 ${e.carry}`, m.x - 24, m.y - 18);
    }
  }

  // 图例
  g.fillStyle = '#8aa4b8';
  g.font = '12px ui-monospace, monospace';
  g.fillText('橙色箭头 = 本拍支路流量（由母管出发）', 20, H - 34);
  g.fillText('虚线 = 阀门关闭，流量恒为 0；红色 = 段内滞留余汽', 20, H - 16);
}

function mid(p1, p2) { return { x: (p1.x + p2.x) / 2, y: (p1.y + p2.y) / 2 }; }

function drawFlowArrows(g, p1, p2, flow) {
  const dx = p2.x - p1.x, dy = p2.y - p1.y;
  const len = Math.hypot(dx, dy);
  if (len < 1) return;
  const ux = dx / len, uy = dy / len;
  const count = Math.max(1, Math.min(4, Math.round(flow / 3)));
  g.fillStyle = '#ffd166';
  for (let i = 1; i <= count; i++) {
    const t = (i * len) / (count + 1);
    const x = p1.x + ux * t, y = p1.y + uy * t;
    const s = 7;
    g.beginPath();
    g.moveTo(x + ux * s, y + uy * s);
    g.lineTo(x - uy * s * 0.6 - ux * s * 0.4, y + ux * s * 0.6 - uy * s * 0.4);
    g.lineTo(x + uy * s * 0.6 - ux * s * 0.4, y - ux * s * 0.6 - uy * s * 0.4);
    g.closePath();
    g.fill();
  }
}

function drawValve(g, p, open, label) {
  g.fillStyle = open ? '#7fe3a0' : '#ff6b6b';
  g.strokeStyle = open ? '#7fe3a0' : '#ff6b6b';
  g.lineWidth = 2;
  g.beginPath();
  g.rect(p.x - 8, p.y - 8, 16, 16);
  g.stroke();
  g.beginPath();
  if (open) { g.moveTo(p.x - 12, p.y - 12); g.lineTo(p.x + 12, p.y + 12); }
  else { g.moveTo(p.x - 12, p.y); g.lineTo(p.x + 12, p.y); }
  g.stroke();
  g.fillStyle = open ? '#7fe3a0' : '#ff6b6b';
  g.font = 'bold 10px ui-monospace, monospace';
  g.fillText(label, p.x - 10, p.y + 24);
}

function drawHeader(g, snap) {
  const h = LAYOUT.header;
  const p = snap.header.pressure;
  g.fillStyle = '#12283b';
  g.strokeStyle = '#3a6f8f';
  g.lineWidth = 2;
  roundRect(g, h.x - h.w / 2, h.y - h.h / 2, h.w, h.h, 10);
  g.fill(); g.stroke();
  // 压力条
  g.fillStyle = '#0a1926';
  roundRect(g, h.x - h.w / 2 + 8, h.y + 4, h.w - 16, 10, 4); g.fill();
  g.fillStyle = p > 0.6 ? '#7fe3a0' : p > 0.3 ? '#ffb03a' : '#ff6b6b';
  roundRect(g, h.x - h.w / 2 + 8, h.y + 4, (h.w - 16) * Math.min(1, p), 10, 4); g.fill();
  g.fillStyle = '#cfe3f2';
  g.font = 'bold 12px ui-monospace, monospace';
  g.fillText('蒸汽母管', h.x - 30, h.y - 14);
  g.fillText(`存量 ${snap.header.stored}`, h.x - 34, h.y - 1);
}

function roundRect(g, x, y, w, h, r) {
  g.beginPath();
  g.moveTo(x + r, y);
  g.arcTo(x + w, y, x + w, y + h, r);
  g.arcTo(x + w, y + h, x, y + h, r);
  g.arcTo(x, y + h, x, y, r);
  g.arcTo(x, y, x + w, y, r);
  g.closePath();
}

function drawTee(g, p) {
  g.fillStyle = '#173a52';
  g.beginPath();
  g.arc(p.x, p.y, 14, 0, Math.PI * 2);
  g.fill();
  g.strokeStyle = '#4b86a8';
  g.lineWidth = 2;
  g.stroke();
  g.fillStyle = '#cfe3f2';
  g.font = 'bold 11px ui-monospace, monospace';
  g.fillText('三通', p.x - 12, p.y + 4);
}

function drawBranchNode(g, p, id, snap) {
  const e = snap.edges.find((x) => x.b === id);
  const open = e?.open;
  g.fillStyle = open ? '#0f2a3d' : '#2a1414';
  g.beginPath();
  g.arc(p.x, p.y, 11, 0, Math.PI * 2);
  g.fill();
  g.strokeStyle = open ? '#4b86a8' : '#ff6b6b';
  g.stroke();
  g.fillStyle = '#cfe3f2';
  g.font = '11px ui-monospace, monospace';
  g.fillText(id.toUpperCase(), p.x - 4, p.y + 4);
}

function drawMachine(g, p, m, rec) {
  const w = 96, h = 54;
  const x = p.x - w / 2, y = p.y + 22;
  const recM = rec?.machines?.find((x) => x.id === m.id);
  g.fillStyle = m.clamped ? '#123a2a' : '#241a12';
  g.strokeStyle = m.clamped ? '#7fe3a0' : '#8a6a3a';
  g.lineWidth = 2;
  roundRect(g, x, y, w, h, 8);
  g.fill(); g.stroke();
  // 夹具
  g.fillStyle = m.clamped ? '#7fe3a0' : '#8a6a3a';
  g.beginPath();
  g.arc(x + 14, y + 14, 5, 0, Math.PI * 2);
  g.fill();
  g.fillStyle = '#cfe3f2';
  g.font = 'bold 11px ui-monospace, monospace';
  g.fillText(m.name, x + 24, y + 17);
  g.font = '10px ui-monospace, monospace';
  g.fillStyle = '#9db6c8';
  g.fillText(`${m.clamped ? '已夹紧' : '未夹紧'} · 仓 ${m.completed}/${m.strokes}`, x + 8, y + 34);
  // 本拍得汽
  if (recM && recM.total > 0) {
    g.fillStyle = '#ffd166';
    g.fillText(`+${recM.total}`, x + 8, y + 48);
  }
  if (m.inStroke) {
    g.fillStyle = '#ff6b6b';
    g.fillText(`进行中 ${m.partial}`, x + 46, y + 48);
  }
  // 进度条
  const prog = m.strokes ? Math.min(1, m.completed / m.strokes) : 0;
  g.fillStyle = '#0a1926';
  g.fillRect(x + 8, y + h - 8, w - 16, 4);
  g.fillStyle = '#7fe3a0';
  g.fillRect(x + 8, y + h - 8, (w - 16) * prog, 4);
}

// ------- 仪表与表格 -------

function renderGauges(snap, rec) {
  const p = snap.header.pressure;
  $('gauge-pressure').style.width = `${Math.min(100, p * 100)}%`;
  $('gauge-pressure').className = 'bar-fill ' + (p > 0.6 ? 'ok' : p > 0.3 ? 'warn' : 'bad');
  $('gauge-stored').textContent = `${snap.header.stored} / ${snap.header.capacity}`;
  $('gauge-pressure-num').textContent = `${(p * 100).toFixed(1)}%`;
  $('gauge-avail').textContent = rec ? `${rec.headerAvailableForAlloc}` : '0';
  $('gauge-demand').textContent = rec ? `${rec.demandTotal}` : '0';
  $('gauge-beat').textContent = `${snap.beat}`;
  const parts = snap.partition;
  $('gauge-partition').textContent = parts.map((x) => x === 'header' ? '母管' : x).join(' · ');
}

function renderMachines(snap, rec) {
  const wrap = $('machine-rows');
  wrap.innerHTML = '';
  for (const m of snap.machines) {
    const recM = rec?.machines?.find((x) => x.id === m.id);
    const row = document.createElement('tr');
    const ok = m.completed >= m.strokes;
    row.innerHTML = `
      <td>${m.name}</td>
      <td>${m.clamped ? '已夹紧' : '未夹紧'}</td>
      <td>${m.inPartition ? '在分区' : '断开'}</td>
      <td>${m.demand}</td>
      <td>${recM ? recM.local : 0}</td>
      <td>${recM ? recM.header : 0}</td>
      <td>${m.completed} / ${m.strokes}</td>
      <td>${m.inStroke ? m.partial : '—'}</td>
    `;
    if (ok) row.classList.add('done');
    wrap.appendChild(row);
  }
  const total = snap.machines.reduce((s, m) => s + m.completed, 0);
  $('warehouse-total').textContent = `${total}`;
}

function renderArrowsTable(snap, rec) {
  const wrap = $('arrow-rows');
  wrap.innerHTML = '';
  for (const e of snap.edges) {
    const row = document.createElement('tr');
    row.innerHTML = `
      <td>${e.id}</td>
      <td>${e.a} → ${e.b}</td>
      <td>${e.open ? '开' : '关'}</td>
      <td>${e.flow === 0 ? '—' : arrowStr(e.flow)}</td>
      <td>${e.carry}</td>
      <td>${e.residualUsed || 0}</td>
    `;
    if (!e.open) row.classList.add('closed');
    wrap.appendChild(row);
  }
}

function arrowStr(flow) {
  if (flow <= 0) return '—';
  const n = Math.max(1, Math.min(5, Math.round(flow / 3)));
  return '▶'.repeat(n) + ` ${flow}`;
}

function renderLog(snap) {
  const wrap = $('log-list');
  wrap.innerHTML = '';
  const logs = snap.log.slice(-14).reverse();
  for (const r of logs) {
    const li = document.createElement('li');
    li.innerHTML = `<b>拍 ${r.beat}</b> ${r.actions.map(fmtAction).join(' · ') || '空转'}
      <span class="log-meta">分区 {${r.partition.join(',')}} 供汽 ${r.headerAvailableForAlloc}/${r.demandTotal}${r.shortChanged ? ' 不足' : ''}</span>
      <span class="log-grants">${r.machines.map((m) => `${m.id}=${m.total}(+${m.completedThisBeat}仓)`).join(' ')}</span>`;
    wrap.appendChild(li);
  }
}

function fmtAction(a) {
  if (a.action === 'valve-close') return `关 ${a.valve}`;
  if (a.action === 'valve-open') return `开 ${a.valve}`;
  if (a.action === 'clamp') return `夹紧 ${a.machine}`;
  if (a.action === 'release') return `松开 ${a.machine}`;
  return a.action;
}

function renderExplain(rec) {
  const wrap = $('explain');
  if (!rec) { wrap.textContent = '尚未结算。点“下一拍”。'; return; }
  wrap.innerHTML = '';
  for (const line of explain(rec)) {
    const div = document.createElement('div');
    div.textContent = line;
    wrap.appendChild(div);
  }
  if (rec.rebound.length) {
    for (const rb of rec.rebound) {
      const div = document.createElement('div');
      div.className = 'rebound';
      div.textContent =
        `阀门重开 ${rb.edge}：支管压力 ${(rb.branchPressureBefore * 100).toFixed(1)}% → ` +
        `${(rb.branchPressureAfter * 100).toFixed(1)}%（母管补压 ${rb.transfer}，母管余 ${rb.headerStoredAfter}）`;
      wrap.appendChild(div);
    }
  }
}

function renderControls(snap) {
  const queued = beatQueue[0];
  $('beat-note').textContent = queued ? queued.note : '队列已走完，可继续空转或手工操作阀门/夹具。';
  $('policy-keep').classList.toggle('active', state.policy === POLICY.KEEP_STOCK);
  $('policy-immediate').classList.toggle('active', state.policy === POLICY.IMMEDIATE_REPARTITION);
  // 阀门按钮
  const vwrap = $('valve-controls');
  vwrap.innerHTML = '';
  for (const v of snap.valves) {
    const btn = document.createElement('button');
    btn.className = 'chip ' + (v.open ? 'open' : 'closed');
    btn.textContent = `${v.label ?? v.id}：${v.open ? '开' : '关'}`;
    btn.onclick = () => { tick(state, [{ type: 'valve', id: v.id, open: !v.open }]); render(); };
    vwrap.appendChild(btn);
  }
  // 夹具按钮
  const mwrap = $('clamp-controls');
  mwrap.innerHTML = '';
  for (const m of snap.machines) {
    const btn = document.createElement('button');
    btn.className = 'chip ' + (m.clamped ? 'open' : 'closed');
    btn.textContent = `${m.name}：${m.clamped ? '夹紧' : '松开'}`;
    btn.onclick = () => { tick(state, [{ type: 'clamp', machine: m.id, clamped: !m.clamped }]); render(); };
    mwrap.appendChild(btn);
  }
}

// ------- 引导 -------

function init() {
  $('btn-step').onclick = () => stepOnce();
  $('btn-run').onclick = runAll;
  $('btn-reset').onclick = resetRun;
  $('policy-keep').onclick = () => { state.policy = POLICY.KEEP_STOCK; render(); };
  $('policy-immediate').onclick = () => { state.policy = POLICY.IMMEDIATE_REPARTITION; render(); };
  $('btn-copy-script').onclick = async () => {
    await navigator.clipboard.writeText($('script-json').textContent);
    $('copy-note').textContent = '已复制';
    setTimeout(() => { $('copy-note').textContent = ''; }, 1500);
  };
  loadScenario(SCENARIOS[0].id);
}

init();
