// 三通供汽管网工坊沙盘 —— 确定性结算引擎
//
// 每拍（beat）的结算顺序就是规则本身，顺序不可打乱：
//   1. 源端补汽：母管存量 = min(容量, 存量 + 本期给汽)
//   2. 阀门状态同步，从母管沿“开”的管段做连通分区（关阀是墙）
//   3. 用量请求：只有“已夹紧且未完成全部冲程”的压机才请求；请求量 = 每冲耗汽
//   4. 断阀段余汽：关阀前滞留在管段里的余汽留在原地，下游压机仍可凭它推一冲
//   5. 母管分配：只有连通分区内的压机参与；总量受源端存量约束
//   6. 供给不足才启用支路优先级；同优先级按稳定 id 次序（保证可复现）
//   7. 配汽分两部分：先本地余汽（不占母管），再母管份额
//   8. 只有完整冲程计入完成数；不足一冲记入“进行中”，不进仓库
//   9. 流量箭头 = 本拍从母管出发、经过该管段的汽量；断阀段恒为 0
//  10. 阀门瞬时动作与压力解释：关阀滞留 / 立即重分区 / 重开阀门补压
//
// 所有步进都只依赖 state 与 actions，无随机数；同输入严格同输出。

export const POLICY = {
  KEEP_STOCK: 'keep-stock', // 关阀后余汽留在旧段（默认）
  IMMEDIATE_REPARTITION: 'immediate-repartition', // 关阀即把余汽搬回母管口径
};

const EPS = 1e-9;

export const clamp01 = (v, lo = 0, hi = 1) => Math.max(lo, Math.min(hi, v));

export function phase(spec) {
  const net = { nodes: new Map(), edges: new Map(), valves: new Map(), header: spec.header };
  for (const n of spec.nodes) net.nodes.set(n.id, { ...n });
  for (const e of spec.edges) {
    net.edges.set(e.id, {
      ...e,
      cap: e.cap ?? 1,
      carry: e.carry ?? 0,
      pressureTarget: e.pressureTarget ?? e.cap ?? 1,
      flow: 0,
      residualUsed: 0,
      open: true,
      wasOpen: true,
    });
  }
  for (const v of spec.valves ?? []) {
    net.valves.set(v.id, { ...v, open: v.open ?? true, wasOpen: v.open ?? true });
    const edge = net.edges.get(v.edge);
    if (!edge) throw new Error(`阀门 ${v.id} 指向未知管段 ${v.edge}`);
    edge.valve = v.id;
  }
  const machines = (spec.machines ?? []).map((m) => ({
    inStroke: false,
    partial: 0,
    completed: 0,
    ...m,
    priority: m.priority ?? 0,
  }));
  const header = {
    stored: spec.header.stored,
    capacity: spec.header.capacity,
    inflow: spec.header.inflow,
    pressure: 0,
  };
  const state = {
    scenarioId: spec.id,
    net,
    machines,
    header,
    beats: 0,
    log: [],
    policy: spec.policy ?? POLICY.KEEP_STOCK,
    seed: spec.seed ?? 0,
    events: [],
  };
  refreshOpen(state);
  header.pressure = gaugePressure(header.stored, header.capacity);
  return state;
}

export const gaugePressure = (stored, capacity) => clamp01(stored / Math.max(EPS, capacity));

export function partition(net) {
  const seen = new Set(['header']);
  const queue = ['header'];
  while (queue.length) {
    const cur = queue.shift();
    for (const edge of net.edges.values()) {
      if (!edge.open) continue;
      if (edge.a !== cur && edge.b !== cur) continue;
      const other = edge.a === cur ? edge.b : edge.a;
      if (seen.has(other)) continue;
      seen.add(other);
      queue.push(other);
    }
  }
  return seen;
}

export function machineFeedEdge(net, machineNode) {
  for (const e of net.edges.values()) if (e.b === machineNode) return e;
  return null;
}

export function refreshOpen(state) {
  const { net } = state;
  for (const edge of net.edges.values()) {
    edge.open = edge.valve ? (net.valves.get(edge.valve)?.open ?? false) : true;
    edge.wasOpen = edge.open;
  }
}

export function pathsTo(net, target) {
  const found = [];
  const walk = (cur, visited, path) => {
    if (cur === target) { found.push([...path]); return; }
    for (const edge of net.edges.values()) {
      if (!edge.open) continue;
      if (edge.a !== cur && edge.b !== cur) continue;
      const other = edge.a === cur ? edge.b : edge.a;
      if (visited.has(other)) continue;
      visited.add(other);
      walk(other, visited, [...path, edge.id]);
      visited.delete(other);
    }
  };
  walk('header', new Set(['header']), []);
  return found;
}

export function demandOf(m) {
  return m.clamped && m.completed + (m.inStroke ? 0 : 0) < m.strokes ? m.perStroke : 0;
}

export function needsStroke(m) {
  // 已夹紧、尚有余下冲程，且没有一次完整冲程尚未入库
  return m.clamped && m.completed < m.strokes && (!m.inStroke || m.partial > 0);
}

// 把一次动作应用到管网；返回受影响的说明，供日志与 UI 显示。
export function applyAction(state, action) {
  const notes = [];
  switch (action.type) {
    case 'valve': {
      const v = state.net.valves.get(action.id);
      if (!v) throw new Error(`未知阀门 ${action.id}`);
      const wasOpen = v.open;
      v.open = !!action.open;
      const edge = state.net.edges.get(v.edge);
      if (wasOpen && !v.open) {
        edge.trapped = edge.carry;
        if (state.policy === POLICY.IMMEDIATE_REPARTITION) {
          state.header.stored += edge.carry;
          edge.carry = 0;
          notes.push({
            action: 'valve-close',
            valve: action.id,
            edge: edge.id,
            trapped: edge.trapped,
            repartitionedToHeader: edge.trapped,
          });
        } else {
          notes.push({ action: 'valve-close', valve: action.id, edge: edge.id, trapped: edge.trapped, keptInPlace: true });
        }
      } else if (!wasOpen && v.open) {
        notes.push({ action: 'valve-open', valve: action.id, edge: edge.id, willEqualize: true });
      }
      break;
    }
    case 'clamp': {
      const m = state.machines.find((x) => x.id === action.machine);
      if (!m) throw new Error(`未知压机 ${action.machine}`);
      m.clamped = !!action.clamped;
      if (!m.clamped) m.inStroke = false; // 松开夹具即放弃本次未完成冲程
      notes.push({ action: m.clamped ? 'clamp' : 'release', machine: m.id, clamped: m.clamped });
      break;
    }
    case 'idle':
      notes.push({ action: 'idle' });
      break;
    default:
      throw new Error(`未知动作类型 ${action.type}`);
  }
  return notes;
}

// 单拍结算。actions 先于结算执行。
// record 里的 quantitative 字段供测试与复盘核对。
export function tick(state, actions = []) {
  const applied = actions.map((a) => applyAction(state, a)).flat();

  // 1. 源端补汽（母管上限容量）
  const { header } = state;
  const beforeRefill = header.stored;
  header.stored = Math.min(header.capacity, header.stored + header.inflow);
  const refilled = header.stored - beforeRefill;

  // 2. 阀门状态与连通分区
  const prevOpen = new Map();
  for (const edge of state.net.edges.values()) prevOpen.set(edge.id, edge.open);
  refreshOpen(state);
  const parts = partition(state.net);

  // 3. 重开阀门：母管向该段补压（压力反弹来源）
  const rebound = [];
  for (const edge of state.net.edges.values()) {
    if (!prevOpen.get(edge.id) && edge.open) {
      const target = edge.pressureTarget;
      const gap = Math.max(0, target - edge.carry);
      const transfer = Math.min(state.header.stored, gap);
      const pBefore = gaugePressure(edge.carry, edge.cap);
      state.header.stored = Math.max(0, state.header.stored - transfer);
      edge.carry += transfer;
      const pAfter = gaugePressure(edge.carry, edge.cap);
      rebound.push({
        edge: edge.id,
        transfer,
        branchPressureBefore: pBefore,
        branchPressureAfter: pAfter,
        headerStoredAfter: state.header.stored,
      });
    }
  }

  // 4. 请求：夹紧 + 未完成全部冲程 + 物理上够得着汽
  const branchOf = new Map();
  for (const m of state.machines) {
    const e = machineFeedEdge(state.net, m.node);
    if (!e) throw new Error(`压机 ${m.id} 没有供汽管段`);
    branchOf.set(m.id, e);
  }
  // 关阀段里的压机只有在本段尚有余汽时才继续请求（余汽可推动，但不占母管）
  const requested = state.machines.filter((m) => {
    if (!needsStroke(m) || demandOf(m) <= 0) return false;
    if (parts.has(m.node)) return true;
    return branchOf.get(m.id).carry > 0;
  });

  // 5. 本地余汽（不占母管，关阀后仍可用）
  const local = new Map();
  for (const m of requested) {
    const edge = branchOf.get(m.id);
    const want = demandOf(m);
    const sealed = !edge.open; // 关阀段只动本段余汽
    const take = Math.min(want, edge.carry);
    edge.carry -= take;
    if (sealed) edge.residualUsed = take;
    local.set(m.id, { edge, take, sealed, carryLeft: edge.carry });
  }

  // 6. 母管分配：仅连通分区内；源端供给约束；不足才按优先级
  const reachable = requested.filter((m) => parts.has(m.node));
  const headerNeedOf = (m) => Math.max(0, demandOf(m) - (local.get(m.id)?.take ?? 0));
  const needTotal = reachable.reduce((s, m) => s + headerNeedOf(m), 0);
  const headerSupply = Math.min(header.stored, needTotal);
  const ranked = [...reachable].sort(
    (x, y) => y.priority - x.priority || (x.id < y.id ? -1 : 1),
  );
  const headerGrant = new Map();
  let pool = headerSupply;
  let shortChanged = false;
  for (const m of ranked) {
    const want = headerNeedOf(m);
    const grant = Math.min(want, pool);
    headerGrant.set(m.id, grant);
    pool -= grant;
    if (grant + EPS < want) shortChanged = true;
  }
  header.stored = Math.max(0, header.stored - headerSupply);

  // 7. 冲程累计：本地 + 母管份额；不足一冲只标“进行中”
  const perMachine = [];
  for (const m of requested) {
    const l = local.get(m.id);
    const hg = headerGrant.get(m.id) ?? 0;
    const total = l.take + hg;
    m.partial += total;
    let completedThisBeat = 0;
    while (m.partial + EPS >= m.perStroke) {
      m.partial -= m.perStroke;
      m.completed += 1;
      completedThisBeat += 1;
    }
    m.inStroke = m.partial > EPS && m.completed < m.strokes;
    const demand = demandOf(m);
    perMachine.push({
      id: m.id,
      node: m.node,
      clamped: m.clamped,
      demand,
      local: round(l.take),
      header: round(hg),
      total: round(total),
      sealed: l.sealed,
      completedThisBeat,
      completed: m.completed,
      inStroke: m.inStroke,
      partial: round(m.partial),
    });
  }

  // 8. 流量箭头：本拍从母管出发的汽量沿 open 路径累加
  for (const e of state.net.edges.values()) { e.flow = 0; e.residualUsed = e.residualUsed ?? 0; }
  for (const m of reachable) {
    const hg = headerGrant.get(m.id) ?? 0;
    if (hg <= 0) continue;
    for (const path of pathsTo(state.net, m.node)) {
      for (const eid of path) state.net.edges.get(eid).flow += hg;
    }
  }

  // 9. 仪表读数与记录
  header.pressure = gaugePressure(header.stored, header.capacity);
  const edges = [...state.net.edges.values()].map((e) => ({
    id: e.id,
    open: e.open,
    carry: round(e.carry),
    flow: round(e.flow),
    residualUsed: round(e.residualUsed),
    pressure: round(gaugePressure(e.carry, e.cap)),
  }));
  const record = {
    beat: state.beats,
    actions: applied,
    partition: [...parts],
    refilled: round(refilled),
    headerBeforeRefill: round(beforeRefill),
    headerStored: round(header.stored),
    headerPressure: round(header.pressure),
    headerAvailableForAlloc: round(headerSupply),
    demandTotal: round(requested.reduce((s, m) => s + demandOf(m), 0)),
    shortChanged,
    machines: perMachine,
    edges,
    rebound,
    policy: state.policy,
    notes: [],
  };
  state.log.push(record);
  state.beats += 1;
  return record;
}

// 按脚本逐步跑；脚本项为 { actions, ticks }，可固定复现。
export function runScript(state, script) {
  for (const beat of script) {
    const count = beat.ticks ?? 1;
    for (let i = 0; i < count; i++) tick(state, i === 0 ? beat.actions ?? [] : []);
  }
  return state.log;
}

export function snapshot(state) {
  refreshOpen(state);
  const parts = partition(state.net);
  return {
    scenarioId: state.scenarioId,
    beat: state.beats,
    seed: state.seed,
    policy: state.policy,
    partition: [...parts],
    header: { ...state.header, pressure: round(gaugePressure(state.header.stored, state.header.capacity)) },
    valves: [...state.net.valves.values()].map((v) => ({ ...v })),
    edges: [...state.net.edges.values()].map((e) => ({
      id: e.id, a: e.a, b: e.b, open: e.open, valve: e.valve ?? null,
      flow: round(e.flow), carry: round(e.carry), residualUsed: round(e.residualUsed),
      cap: e.cap, pressure: round(gaugePressure(e.carry, e.cap)),
    })),
    nodes: [...state.net.nodes.values()].map((n) => ({ ...n })),
    machines: state.machines.map((m) => ({
      id: m.id, name: m.name, node: m.node, clamped: m.clamped,
      strokes: m.strokes, perStroke: m.perStroke, priority: m.priority,
      completed: m.completed, inStroke: m.inStroke, partial: round(m.partial),
      inPartition: parts.has(m.node),
      demand: needsStroke(m) ? round(demandOf(m)) : 0,
    })),
    log: state.log,
  };
}

export function round(v, dp = 4) {
  const f = 10 ** dp;
  return Math.round(v * f) / f;
}

// 把一段结算转成一句话解释，供复盘面板显示。
export function explain(record) {
  const lines = [];
  if (record.refilled > 0) lines.push(`源端补汽 ${record.refilled}，母管存量 ${record.headerStored}。`);
  for (const r of record.rebound) {
    lines.push(
      `阀门重开：支管压力 ${pct(r.branchPressureBefore)}→${pct(r.branchPressureAfter)}，` +
        `母管以 ${r.transfer} 补压，重开后母管余 ${r.headerStoredAfter}。`,
    );
  }
  for (const m of record.machines) {
    if (m.total <= 0) continue;
    lines.push(
      `${m.id} 得汽 ${m.total}（余汽 ${m.local} + 母管 ${m.header}）` +
        (m.completedThisBeat ? `，完成 ${m.completedThisBeat} 冲入库。` : `，未足一冲，进行中 ${m.partial}，不计入库。`),
    );
  }
  if (record.shortChanged) lines.push('供给不足，按支路优先级分配；断开的支路未参与。');
  if (record.headerAvailableForAlloc > 0 && record.demandTotal > record.headerAvailableForAlloc) {
    lines.push(`分配总量 ${record.headerAvailableForAlloc} 受源端供给约束（需求 ${record.demandTotal}）。`);
  }
  return lines;
}

const pct = (v) => `${(v * 100).toFixed(1)}%`;
