// 维护审计库：依照教程从 spec 重建管网，并对每拍结算做独立核对。
//
// 本文件不参与沙盘渲染，只被 tools/maintain.mjs 与 tests/audit.test.mjs 使用。
// 所有核对都从“可读内容”出发：spec 的节点/管段/阀门/压机、引擎每拍记录，
// 以及 docs 下的图例文档文本。工具不硬编码期望值，全部现场重算。

import { phase, tick, partition as enginePartition, round } from '../src/engine.js';
import { SCENARIOS } from '../src/specs.js';

const EPS = 1e-6;
const approx = (a, b) => Math.abs(a - b) <= EPS;

// ---------- 1. 引用完整性：练习场景里每一个指针都必须指得到 ----------

export function checkReferences(spec) {
  const findings = [];
  const nodeIds = new Set(spec.nodes.map((n) => n.id));
  const edgeIds = new Set(spec.edges.map((e) => e.id));
  if (!nodeIds.has('header')) findings.push({ code: 'NO_HEADER', msg: '缺少 header 源节点' });

  for (const e of spec.edges) {
    if (!nodeIds.has(e.a)) findings.push({ code: 'DANGLING_EDGE_END', msg: `管段 ${e.id} 的端点 ${e.a} 不是已声明节点` });
    if (!nodeIds.has(e.b)) findings.push({ code: 'DANGLING_EDGE_END', msg: `管段 ${e.id} 的端点 ${e.b} 不是已声明节点` });
    if (e.a === e.b) findings.push({ code: 'SELF_LOOP', msg: `管段 ${e.id} 首尾相同` });
  }
  for (const v of spec.valves ?? []) {
    if (!edgeIds.has(v.edge)) findings.push({ code: 'BROKEN_VALVE_REF', msg: `阀门 ${v.id} 指向未知管段 ${v.edge}` });
  }
  const valveEdges = new Set((spec.valves ?? []).map((v) => v.edge));
  if (valveEdges.size !== (spec.valves ?? []).length) {
    findings.push({ code: 'DUPLICATE_VALVE', msg: '同一管段挂了多个阀门' });
  }
  for (const m of spec.machines ?? []) {
    if (!nodeIds.has(m.node)) findings.push({ code: 'BROKEN_MACHINE_REF', msg: `压机 ${m.id} 指向未知节点 ${m.node}` });
    const feed = spec.edges.find((e) => e.b === m.node);
    if (!feed) findings.push({ code: 'NO_FEED_EDGE', msg: `压机 ${m.id} 的节点 ${m.node} 没有供汽管段（无管段以它为 b 端）` });
  }
  return findings;
}

// ---------- 2. 阀两侧分区：管线拆并后先重建分区 ----------
//
// 关阀即拆管、开阀即并管。分区用开管段上的无向 BFS 重算，与引擎同一规则，
// 但这里独立实现一遍，避免“拿被测代码核对被测代码”。

export function rebuildPartitions(spec, valveOverrides = {}) {
  const adj = new Map(spec.nodes.map((n) => [n.id, []]));
  const closedValves = new Set((spec.valves ?? []).filter((v) => {
    const open = valveOverrides[v.id] ?? (v.open ?? true);
    return !open;
  }).map((v) => v.edge));

  const openEdges = [];
  for (const e of spec.edges) {
    if (closedValves.has(e.id)) continue;
    openEdges.push(e);
    adj.get(e.a)?.push(e.b);
    adj.get(e.b)?.push(e.a);
  }

  const componentOf = new Map();
  let componentCount = 0;
  for (const start of spec.nodes.map((n) => n.id)) {
    if (componentOf.has(start)) continue;
    const id = componentCount++;
    const queue = [start];
    componentOf.set(start, id);
    while (queue.length) {
      const cur = queue.shift();
      for (const nxt of adj.get(cur) ?? []) {
        if (!componentOf.has(nxt)) {
          componentOf.set(nxt, id);
          queue.push(nxt);
        }
      }
    }
  }
  const groups = [];
  for (const [nodeId, cid] of componentOf) {
    (groups[cid] ??= []).push(nodeId);
  }
  const headerComponent = componentOf.get('header');
  return {
    componentOf,
    groups: groups.map((g) => g.sort()),
    headerNodes: new Set(groups[headerComponent] ?? []),
    openEdges: openEdges.map((e) => e.id),
    closedEdges: spec.edges.filter((e) => closedValves.has(e.id)).map((e) => e.id),
  };
}

// 与引擎实时分区逐节点比对（引擎用边表，审计用 spec 重建）。
export function partitionsAgree(state, rebuilt) {
  const live = enginePartition(state.net);
  if (live.size !== rebuilt.headerNodes.size) return false;
  for (const id of live) if (!rebuilt.headerNodes.has(id)) return false;
  return true;
}

// ---------- 3. 核账方法 A：以阀门连通分量核账 ----------
//
// 规则：压机所在节点属于 header 连通分量 → 本拍可走母管份额；
// 不在分量内 → 只能花本段滞留余汽，母管份额必须为 0。

export function auditByComponent(spec, state, record, rebuilt) {
  const rows = [];
  for (const m of state.machines) {
    const row = record.machines.find((r) => r.id === m.id);
    // 完全够不着汽（分量外且段内无余汽）的压机本拍不进 record，按零份额补行。
    const headerGrant = row?.header ?? 0;
    const residual = row?.local ?? 0;
    const inHeaderComponent = rebuilt.headerNodes.has(m.node);
    const ok = inHeaderComponent ? true : approx(headerGrant, 0);
    rows.push({
      machine: m.id,
      node: m.node,
      inHeaderComponent,
      headerGrant,
      residual,
      ok,
      verdict: inHeaderComponent ? '分量内：允许母管份额' : '分量外：母管份额必须为 0，只许花段内余汽',
    });
  }
  return { method: 'valve-component', rows, ok: rows.every((r) => r.ok) };
}

// ---------- 4. 核账方法 B：沿压机回溯蒸汽来源 ----------
//
// 朴素回溯：沿“以压机节点为 b 端”的供汽管段一路回到 header，
// 遇到关阀就判“无来源”。这个方法在有跨接管时会误判——
// 真实来源可能绕经别的支管（见 docs/03-两种核账对照.md）。

export function naiveBacktrace(spec, machineNode, valveOverrides = {}) {
  const isOpen = (edgeId) => {
    const valve = (spec.valves ?? []).find((v) => v.edge === edgeId);
    if (!valve) return true;
    return valveOverrides[valve.id] ?? (valve.open ?? true);
  };
  const path = [];
  let cur = machineNode;
  const guard = new Set();
  while (cur !== 'header') {
    if (guard.has(cur)) return { reachesHeader: false, path, blockedBy: 'cycle' };
    guard.add(cur);
    const edge = spec.edges.find((e) => e.b === cur);
    if (!edge) return { reachesHeader: false, path, blockedBy: 'no-feed-edge' };
    path.push({ edge: edge.id, from: edge.a, open: isOpen(edge.id) });
    if (!isOpen(edge.id)) return { reachesHeader: false, path, blockedBy: edge.id };
    cur = edge.a;
  }
  return { reachesHeader: true, path, blockedBy: null };
}

// 完整回溯：枚举 header→节点的全部开路径（与引擎 pathsTo 同规则，独立实现）。
export function fullBacktrace(spec, machineNode, valveOverrides = {}) {
  const openIds = new Set(rebuildPartitions(spec, valveOverrides).openEdges);
  const byNode = new Map();
  for (const e of spec.edges) {
    if (!openIds.has(e.id)) continue;
    if (!byNode.has(e.a)) byNode.set(e.a, []);
    if (!byNode.has(e.b)) byNode.set(e.b, []);
    byNode.get(e.a).push({ next: e.b, edge: e.id });
    byNode.get(e.b).push({ next: e.a, edge: e.id });
  }
  const found = [];
  const walk = (cur, seen, path) => {
    if (cur === machineNode) { found.push([...path]); return; }
    for (const { next, edge } of byNode.get(cur) ?? []) {
      if (seen.has(next)) continue;
      seen.add(next);
      walk(next, seen, [...path, edge]);
      seen.delete(next);
    }
  };
  walk('header', new Set(['header']), []);
  return found;
}

export function auditByBacktrace(spec, state, record) {
  const overrides = {};
  for (const v of state.net.valves.values()) overrides[v.id] = v.open;
  const rows = [];
  for (const m of state.machines) {
    const naive = naiveBacktrace(spec, m.node, overrides);
    const full = fullBacktrace(spec, m.node, overrides);
    const headerGrant = record.machines.find((r) => r.id === m.id)?.header ?? 0;
    rows.push({
      machine: m.id,
      node: m.node,
      naiveReachesHeader: naive.reachesHeader,
      naiveBlockedBy: naive.blockedBy,
      openPathCount: full.length,
      openPaths: full,
      headerGrant,
      // 朴素回溯判“无源”但实际拿到母管份额 → 朴素方法在本拍误判
      naiveMismatch: !naive.reachesHeader && headerGrant > EPS,
    });
  }
  return { method: 'press-backtrace', rows, ok: rows.every((r) => !r.naiveMismatch) };
}

// ---------- 5. 守恒检查：把示例编译成可机器核对的收支 ----------

export function systemMass(state) {
  const inEdges = [...state.net.edges.values()].reduce((sum, e) => sum + e.carry, 0);
  return round(state.header.stored + inEdges);
}

export function checkConservation(state, prevMass, record) {
  const findings = [];
  const nextMass = systemMass(state);

  // 5.1 全局质量：母管 + 管段的总量只随源端补汽增加、随压机消耗减少。
  // 重开补压是母管→管段的内部转移，守恒口径下总量不变，但要显式入账，
  // 让“补了多少、转到哪段”可以逐项核对，不允许凭空造汽。
  const refill = record.refilled;
  const reboundTransfer = round(record.rebound.reduce((s, r) => s + r.transfer, 0));
  const machineConsumed = record.machines.reduce((s, m) => s + m.total, 0);
  const expected = round(prevMass + refill - machineConsumed);
  if (!approx(nextMass, expected)) {
    findings.push({
      code: 'MASS_BREAK',
      msg: `拍 ${record.beat} 质量不守恒：期初 ${prevMass} + 补汽 ${refill} - 压机消耗 ${round(machineConsumed)} 应为 ${expected}，实为 ${nextMass}（重开补压内部转移 ${reboundTransfer} 不改变总量）`,
    });
  }

  // 5.2 母管拨出总和：等于记录里的可分量，且不超过补汽后存量。
  const granted = round(record.machines.reduce((s, m) => s + m.header, 0));
  if (!approx(granted, record.headerAvailableForAlloc)) {
    findings.push({ code: 'GRANT_SUM', msg: `拍 ${record.beat} 母管份额合计 ${granted} 与可分口径 ${record.headerAvailableForAlloc} 不一致` });
  }
  if (granted > record.headerStored + record.headerAvailableForAlloc + EPS) {
    findings.push({ code: 'SUPPLY_CAP', msg: `拍 ${record.beat} 分配总量超出源端供给约束` });
  }

  // 5.3 关阀段流量箭头必须恒为 0。
  for (const e of record.edges) {
    if (!e.open && e.flow > EPS) findings.push({ code: 'FLOW_THROUGH_CLOSED', msg: `拍 ${record.beat} 关阀段 ${e.id} 出现流量箭头 ${e.flow}` });
  }

  // 5.4 分量外压机不得拿母管份额（与方法 A 同源，作为守恒红线保留）。
  const live = enginePartition(state.net);
  for (const m of record.machines) {
    if (!live.has(m.node) && m.header > EPS) {
      findings.push({ code: 'GRANT_OUTSIDE_PARTITION', msg: `拍 ${record.beat} 分量外压机 ${m.id} 拿到母管份额 ${m.header}` });
    }
  }

  // 5.5 树状管段（无并行路径）上，母管侧管段箭头 = 下游各机母管份额之和。
  // 有并行路径时箭头是“路径计数”，只核对 e_head（所有路径的共同咽喉）。
  const headEdge = record.edges.find((e) => e.a === 'header');
  if (headEdge) {
    const totalGrant = granted;
    if (!approx(headEdge.flow, totalGrant) && headEdge.open) {
      findings.push({ code: 'HEAD_FLOW_MISMATCH', msg: `拍 ${record.beat} 母管咽喉段 ${headEdge.id} 箭头 ${headEdge.flow} ≠ 母管拨出合计 ${totalGrant}` });
    }
  }
  return { findings, nextMass };
}

// ---------- 6. 图例扫描：旧图例不得把储汽列成供汽 ----------
//
// 读 docs 下的可读文本（工具实际打开文件读内容，不做文件名假设外的猜测）。
// 储汽（段内 carry / 滞留余汽）是存量，只能被本地压机消耗，不能列为供汽来源。

import { readFile } from 'node:fs/promises';

const SUPPLY_WORDS = ['供汽源', '蒸汽来源', '供汽来源', '当作供汽', '作为供汽', '视作第二供汽'];
const STORAGE_WORDS = ['储汽', '余汽', '滞留', 'carry', '存量'];
// 纯禁用/纠错句式：这些行是在告诫“不要这样做”，不算违规旧图例。
const NEGATION = /不得|禁止|不是|不能|不应|误标|废止原因|取代/;

export async function scanLegendDoc(filePath) {
  const text = await readFile(filePath, 'utf8');
  const findings = [];
  const lines = text.split('\n');
  lines.forEach((line, i) => {
    const mentionsStorage = STORAGE_WORDS.some((w) => line.includes(w));
    const claimsSupply = SUPPLY_WORDS.some((w) => line.includes(w));
    if (!mentionsStorage || !claimsSupply) return;
    // “header 是唯一供汽源”一类正确口径：同句出现“唯一/只有/一个”，
    // 且储汽词只是背景描述，不构成“储汽当供汽”。
    if (/唯一|只有|唯一一个|一个供汽源/.test(line) && !/储汽.{0,12}(供汽源|供汽来源)/.test(line)) return;
    const deprecatedQuote = /旧图例|已废止/.test(line);
    const isNegationOnly = NEGATION.test(line) && !/视作|可视作|当作|作为/.test(line);
    if (isNegationOnly) return;
    findings.push({
      code: 'STORAGE_AS_SUPPLY',
      severity: deprecatedQuote ? 'deprecated-legend' : 'active-error',
      file: filePath,
      line: i + 1,
      text: line.trim(),
    });
  });
  return findings;
}

// ---------- 7. 跑一个场景并产出逐拍核对结果（供逐批账目复用） ----------

export function auditScenario(scenario, { policy } = {}) {
  const spec = structuredClone(scenario.spec);
  if (policy) spec.policy = policy;
  const refIssues = checkReferences(spec);
  const state = phase(spec);
  const script = scenario.script ?? scenario.variants?.[0]?.script ?? [];

  const beats = [];
  let mass = systemMass(state);
  const initialMass = mass;
  for (const beat of script) {
    const count = beat.ticks ?? 1;
    for (let i = 0; i < count; i++) {
      const actions = i === 0 ? beat.actions ?? [] : [];
      tick(state, actions);
      const rec = state.log.at(-1);
      const after = snapshotValves(state);
      const rebuilt = rebuildPartitions(spec, after);
      const comp = auditByComponent(spec, state, rec, rebuilt);
      const back = auditByBacktrace(spec, state, rec);
      const cons = checkConservation(state, mass, rec);
      mass = cons.nextMass;
      beats.push({
        beat: rec.beat,
        note: beat.note ?? '',
        partitionAgrees: partitionsAgree(state, rebuilt),
        componentAudit: comp,
        backtraceAudit: back,
        conservation: cons.findings,
        massAfter: cons.nextMass,
        edges: rec.edges.map((e) => ({ id: e.id, open: e.open, flow: e.flow, carry: e.carry })),
        grants: rec.machines.map((m) => ({ id: m.id, header: m.header, local: m.local, total: m.total })),
        headerAvailableForAlloc: rec.headerAvailableForAlloc,
        demandTotal: rec.demandTotal,
      });
    }
  }
  return {
    scenarioId: scenario.id,
    title: scenario.title,
    policy: policy ?? spec.policy ?? 'keep-stock',
    refIssues,
    initialMass,
    finalMass: mass,
    beats,
    ok: refIssues.length === 0 &&
      beats.every((b) => b.partitionAgrees) &&
      beats.every((b) => b.conservation.length === 0),
  };
}

// 拍后阀门快照：重建分区用当拍结算后的阀态，与 record 的 partition 同口径。
function snapshotValves(state) {
  const out = {};
  for (const v of state.net.valves.values()) out[v.id] = v.open;
  return out;
}
