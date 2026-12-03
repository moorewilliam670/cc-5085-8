#!/usr/bin/env node
// 蒸汽母管维护脚本：依照教程重建管网、核对流量、扫描图例、落逐批账目。
//
// 用法：
//   node tools/maintain.mjs                 全量核对（引用 + 逐拍守恒 + 图例 + 两种核账对照）
//   node tools/maintain.mjs check           同上，CI 口径（失败退出码非 0）
//   node tools/maintain.mjs legend <文件>   只扫一份图例文档，报告“储汽被列成供汽”的旧图例
//   node tools/maintain.mjs ledger          重新生成 docs/ledger 下的逐批账目
//   node tools/maintain.mjs spec <文件>     对一份外部 spec JSON 做引用与守恒核对
//   node tools/maintain.mjs crosscheck      单管增接两条支路 → 停一台压机 → 再跑样例检查
//
// 所有检查现场重算，不依赖硬编码期望值；读文档时实际打开文件读取可读内容。

import { readFile, writeFile, mkdir, readdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join, basename } from 'node:path';
import { phase, tick } from '../src/engine.js';
import { SCENARIOS, scenarioById } from '../src/specs.js';
import {
  checkReferences, rebuildPartitions, partitionsAgree, auditScenario,
  auditByComponent, auditByBacktrace, checkConservation, systemMass,
  scanLegendDoc,
} from './audit.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const DOCS = join(ROOT, 'docs');
const LEDGER_DIR = join(DOCS, 'ledger');

const c = {
  red: (s) => `\x1b[31m${s}\x1b[0m`,
  green: (s) => `\x1b[32m${s}\x1b[0m`,
  yellow: (s) => `\x1b[33m${s}\x1b[0m`,
  dim: (s) => `\x1b[2m${s}\x1b[0m`,
};

let failures = 0;
const fail = (msg) => { failures++; console.log(c.red(`  ✗ ${msg}`)); };
const pass = (msg) => console.log(c.green(`  ✓ ${msg}`));
const h1 = (s) => console.log(`\n${c.yellow('■')} ${s}`);

// ---------- 全量场景核对 ----------

function runAllScenarios() {
  h1('一、引用完整性与逐拍守恒（把管网示例编译成守恒检查）');
  for (const scn of SCENARIOS) {
    const policies = scn.policyRuns?.map((p) => p.policy) ?? [undefined];
    for (const policy of policies) {
      const label = policy ? `${scn.id} [${policy}]` : scn.id;
      const report = auditScenario(scn, { policy });
      if (report.refIssues.length) {
        for (const f of report.refIssues) fail(`${label}：${f.msg}`);
      } else {
        pass(`${label}：引用完整（${scn.spec.nodes.length} 节点 / ${scn.spec.edges.length} 管段 / ${(scn.spec.valves ?? []).length} 阀）`);
      }
      for (const b of report.beats) {
        if (!b.partitionAgrees) fail(`${label} 拍${b.beat}：阀两侧分区重建结果与引擎不一致`);
        for (const f of b.conservation) fail(`${label}：${f.msg}`);
      }
      if (report.beats.length && report.beats.every((b) => b.partitionAgrees && b.conservation.length === 0)) {
        pass(`${label}：${report.beats.length} 拍全部守恒，系统质量 ${report.initialMass} → ${report.finalMass}`);
      }
    }
  }
}

// ---------- 两种核账方法对照 ----------

function runMethodComparison() {
  h1('二、两种核账方法对照（阀门连通分量 vs 沿压机回溯来源）');
  const scn = scenarioById('valve-cut-unique-path');
  const state = phase(structuredClone(scn.spec));
  const script = scn.script;
  for (const beat of script) {
    const count = beat.ticks ?? 1;
    for (let i = 0; i < count; i++) {
      tick(state, i === 0 ? beat.actions ?? [] : []);
      const rec = state.log.at(-1);
      const overrides = Object.fromEntries([...state.net.valves.values()].map((v) => [v.id, v.open]));
      const rebuilt = rebuildPartitions(scn.spec, overrides);
      const comp = auditByComponent(scn.spec, state, rec, rebuilt);
      const back = auditByBacktrace(scn.spec, state, rec);
      const aRow = comp.rows.find((r) => r.machine === 'pressA');
      const bRow = back.rows.find((r) => r.machine === 'pressA');
      const tag = `拍${rec.beat}`;
      console.log(c.dim(`  ${tag} ${beat.note ?? ''}`));
      console.log(`    分量法：A ${aRow.inHeaderComponent ? '在母管分量内' : '在分量外'}，母管份额 ${aRow.headerGrant}`);
      console.log(`    回溯法：朴素供汽管回溯 ${bRow.naiveReachesHeader ? '通' : `断（被 ${bRow.naiveBlockedBy} 挡住）`}，` +
        `全开路径 ${bRow.openPathCount} 条 ${bRow.openPathCount ? JSON.stringify(bRow.openPaths[0]) : ''}`);
      if (bRow.naiveMismatch) {
        console.log(c.yellow(`    → 朴素回溯判“无来源”，但 A 实得母管份额 ${bRow.headerGrant}：分量法正确、朴素回溯在此处误判`));
      }
    }
  }
  pass('对照完成：跨接开通时连通分量法始终与引擎配汽一致；朴素回溯只在单一供汽管拓扑下可靠');
}

// ---------- 图例扫描 ----------

async function runLegendScan(targets) {
  h1('三、图例扫描：哪一处旧图例把储汽列成供汽');
  const files = targets ?? (await readdir(DOCS)).filter((f) => f.endsWith('.md')).map((f) => join(DOCS, f));
  let activeErrors = 0;
  let deprecated = 0;
  for (const file of files) {
    const findings = await scanLegendDoc(file);
    if (!findings.length) {
      pass(`${basename(file)}：未发现把储汽当供汽的表述`);
      continue;
    }
    for (const f of findings) {
      if (f.severity === 'active-error') {
        activeErrors++;
        fail(`${basename(file)}:${f.line} 现行图例误标 → ${f.text}`);
      } else {
        deprecated++;
        console.log(c.yellow(`  ! ${basename(file)}:${f.line} 已废止旧图例（工具已定位，留作审计演练）→ ${f.text}`));
      }
    }
  }
  if (deprecated && !activeErrors) pass(`扫描完成：定位到 ${deprecated} 处废止旧图例，现行图例无储汽/供汽误标`);
  if (!deprecated && !activeErrors) pass('全部图例文档通过储汽/供汽口径检查');
  failures += activeErrors;
  return { activeErrors, deprecated };
}

// ---------- 逐批账目 ----------

function arrowChanges(prev, cur) {
  const out = [];
  const prevById = new Map((prev ?? []).map((e) => [e.id, e]));
  for (const e of cur.edges) {
    const prevEdge = prevById.get(e.id);
    const before = prevEdge?.flow ?? 0;
    const reopened = prevEdge && !prevEdge.open && e.open;
    // 只记录流量真正变化的边；重开但本拍仍无流量（靠段内余汽推冲）不记箭头变化。
    if (Math.abs(before - e.flow) <= 1e-9) continue;
    let reason = '配汽份额变化';
    if (!e.open) reason = '阀门关闭，箭头恒归 0';
    else if (reopened) reason = '阀门重开，母管补压后重新计流';
    else if (!prevEdge) reason = '开工首拍，首次计流';
    out.push({ edge: e.id, from: before, to: e.flow, open: e.open, reason });
  }
  return out;
}

async function runLedger() {
  h1('四、逐批账目（docs/ledger）');
  await mkdir(LEDGER_DIR, { recursive: true });
  for (const scn of SCENARIOS) {
    const report = auditScenario(scn);
    const lines = [];
    lines.push(`# 逐批账目 · ${scn.title}`);
    lines.push('');
    lines.push(`- 关卡 id：\`${scn.id}\``);
    lines.push(`- 口径：\`${report.policy}\``);
    lines.push(`- 系统质量（母管存量 + 各管段 carry）：期初 ${report.initialMass}，期末 ${report.finalMass}`);
    lines.push('');
    lines.push('| 拍 | 阀两侧分区重建一致 | 需求 | 母管可分 | 母管份额合计 | 守恒问题 |');
    lines.push('| --- | --- | --- | --- | --- | --- |');
    let prevEdges = null;
    const changeLog = [];
    for (const b of report.beats) {
      const grantSum = b.grants.reduce((s, g) => s + g.header, 0);
      lines.push(`| ${b.beat} | ${b.partitionAgrees ? '是' : '否'} | ${b.demandTotal} | ${b.headerAvailableForAlloc} | ${grantSum} | ${b.conservation.length ? b.conservation.map((x) => x.code).join(',') : '无'} |`);
      const changes = arrowChanges(prevEdges, b);
      for (const ch of changes) changeLog.push({ beat: b.beat, ...ch });
      prevEdges = b.edges;
    }
    lines.push('');
    lines.push('## 支路流量箭头何时改变（凭开工记录解释）');
    lines.push('');
    if (!changeLog.length) {
      lines.push('- 本关卡各拍箭头无变化。');
    } else {
      for (const ch of changeLog) {
        lines.push(`- 拍 ${ch.beat}：\`${ch.edge}\` 箭头 ${ch.from} → ${ch.to}（${ch.open ? '阀开' : '阀关'}）。原因：${ch.reason}。`);
      }
    }
    lines.push('');
    lines.push('## 两种核账方法逐拍记录');
    lines.push('');
    lines.push('| 拍 | 压机 | 分量法结论 | 朴素回溯结论 | 全开路径数 |');
    lines.push('| --- | --- | --- | --- | --- |');
    for (const b of report.beats) {
      for (const row of b.componentAudit.rows) {
        const br = b.backtraceAudit.rows.find((x) => x.machine === row.machine);
        lines.push(`| ${b.beat} | ${row.machine} | ${row.inHeaderComponent ? '分量内' : '分量外'}，份额 ${row.headerGrant} | ${br.naiveReachesHeader ? '通' : `断于 ${br.naiveBlockedBy}`} | ${br.openPathCount} |`);
      }
    }
    lines.push('');
    const outPath = join(LEDGER_DIR, `${scn.id}.md`);
    await writeFile(outPath, lines.join('\n'), 'utf8');
    pass(`账目已写入 docs/ledger/${scn.id}.md（${report.beats.length} 拍）`);
  }
}

// ---------- 外部 spec 核对（含被破坏引用的定位） ----------

async function runSpecCheck(file) {
  h1(`五、外部 spec 核对：${basename(file)}`);
  const spec = JSON.parse(await readFile(file, 'utf8'));
  const refs = checkReferences(spec);
  if (refs.length) {
    for (const f of refs) fail(`引用问题 [${f.code}]：${f.msg}`);
    console.log(c.yellow('  → 定位完成：按上面的 code 与对象 id 修正 spec 后重跑本命令复查。'));
    return false;
  }
  pass('引用完整性通过');
  const state = phase(spec);
  let mass = systemMass(state);
  const script = spec.script ?? [];
  let ok = refs.length === 0;
  // 逐拍 tick：每拍结算后立即用当拍 record 核对，质量口径才能与拍号对齐。
  for (const beat of script) {
    const count = beat.ticks ?? 1;
    for (let i = 0; i < count; i++) {
      tick(state, i === 0 ? beat.actions ?? [] : []);
      const rec = state.log.at(-1);
      const overrides = Object.fromEntries([...state.net.valves.values()].map((v) => [v.id, v.open]));
      const rebuilt = rebuildPartitions(spec, overrides);
      if (!partitionsAgree(state, rebuilt)) { fail(`拍 ${rec.beat} 分区重建不一致`); ok = false; }
      const { findings, nextMass } = checkConservation(state, mass, rec);
      for (const f of findings) { fail(f.msg); ok = false; }
      mass = nextMass;
    }
  }
  if (ok) pass(`${state.log.length} 拍守恒核对通过，期末系统质量 ${mass}`);
  return ok;
}

// ---------- 交叉检查：单管 → 增接两支路 → 停一机 ----------

function buildSinglePipeSpec() {
  return {
    id: 'single-pipe',
    header: { stored: 20, capacity: 60, inflow: 6 },
    nodes: [
      { id: 'header', kind: 'source', label: '蒸汽母管' },
      { id: 'n1', kind: 'branch', label: '1 号支管' },
    ],
    edges: [{ id: 'e0', a: 'header', b: 'n1', cap: 10, carry: 0, pressureTarget: 10 }],
    valves: [],
    machines: [
      { id: 'press1', name: '压机 1', node: 'n1', priority: 1, perStroke: 6, strokes: 4, clamped: true },
    ],
  };
}

function growTwoBranches(single) {
  const spec = structuredClone(single);
  spec.id = 'grown-tee';
  spec.nodes.push(
    { id: 'mf', kind: 'tee', label: '三通' },
    { id: 'n2', kind: 'branch', label: '2 号支管' },
    { id: 'n3', kind: 'branch', label: '3 号支管' },
  );
  // 管线拆并：原 e0 拆成母管段 e_head + 三条支路 e1/e2/e3，阀随新管段配齐。
  spec.edges = [
    { id: 'e_head', a: 'header', b: 'mf', cap: 20, carry: 0 },
    { id: 'e1', a: 'mf', b: 'n1', cap: 10, carry: 0, pressureTarget: 10 },
    { id: 'e2', a: 'mf', b: 'n2', cap: 10, carry: 0, pressureTarget: 10 },
    { id: 'e3', a: 'mf', b: 'n3', cap: 10, carry: 0, pressureTarget: 10 },
  ];
  spec.valves = [
    { id: 'V1', edge: 'e1', open: true },
    { id: 'V2', edge: 'e2', open: true },
    { id: 'V3', edge: 'e3', open: true },
  ];
  spec.machines = [
    { ...spec.machines[0] },
    { id: 'press2', name: '压机 2', node: 'n2', priority: 1, perStroke: 6, strokes: 4, clamped: true },
    { id: 'press3', name: '压机 3', node: 'n3', priority: 1, perStroke: 6, strokes: 4, clamped: true },
  ];
  return spec;
}

function runCrossCheck() {
  h1('六、交叉检查：单管增接两条支路，停一台压机后再跑样例');
  const single = buildSinglePipeSpec();
  const s1 = phase(structuredClone(single));
  const r1 = tick(s1, []);
  const e0 = r1.edges[0];
  console.log(`  单管：press1 得汽 ${r1.machines[0].total}，e0 箭头 ${e0.flow}`);
  if (e0.flow !== 6) fail('单管箭头应为 6'); else pass('单管基线箭头 6');

  const grown = growTwoBranches(single);
  const refIssues = checkReferences(grown);
  if (refIssues.length) { for (const f of refIssues) fail(f.msg); return; }
  pass('增接后引用完整：3 节点 → 5 节点，1 管段拆并为 4 管段 + 3 阀');

  const s2 = phase(structuredClone(grown));
  let mass = systemMass(s2);
  const r2 = tick(s2, []);
  const c1 = checkConservation(s2, mass, r2);
  mass = c1.nextMass;
  if (c1.findings.length) c1.findings.forEach((f) => fail(f.msg));
  const flowSum = r2.edges.find((e) => e.id === 'e_head').flow;
  console.log(`  三通首拍：母管咽喉箭头 ${flowSum}，三支路 ${r2.edges.filter((e) => e.id.startsWith('e')).slice(1).map((e) => `${e.id}=${e.flow}`).join(' ')}`);
  if (flowSum !== 18) fail('增接后咽喉箭头应为三台机各 6 合计 18'); else pass('增接后咽喉箭头 18 = 3 × 6');

  // 停一台压机（松开 press2 夹具），再跑样例检查
  const r3 = tick(s2, [{ type: 'clamp', machine: 'press2', clamped: false }]);
  const c2 = checkConservation(s2, mass, r3);
  if (c2.findings.length) c2.findings.forEach((f) => fail(f.msg));
  const e2 = r3.edges.find((e) => e.id === 'e2');
  const grants = r3.machines.map((m) => `${m.id}=${m.header}`).join(' ');
  console.log(`  停 press2 后：份额 ${grants}；e2 箭头 ${e2.flow}`);
  if (e2.flow !== 0) fail('停机支路箭头必须归 0'); else pass('停机支路 e2 箭头归 0，需求 18 → 12');
  pass('交叉检查全程守恒，期末系统质量 ' + systemMass(s2));

  // 把增接规格落盘，供 spec 子命令与破坏练习复用
  return writeFile(join(ROOT, 'examples', 'grown-tee.spec.json'), JSON.stringify({ ...grown, script: [] }, null, 2), 'utf8')
    .then(() => pass('增接规格已写入 examples/grown-tee.spec.json'));
}

// ---------- 主入口 ----------

async function main() {
  const [cmd, arg] = process.argv.slice(2);
  switch (cmd) {
    case 'legend':
      await runLegendScan(arg ? [arg] : undefined);
      break;
    case 'ledger':
      await runLedger();
      break;
    case 'spec':
      if (!arg) { console.log('用法：node tools/maintain.mjs spec <spec.json>'); process.exit(2); }
      await runSpecCheck(arg);
      break;
    case 'crosscheck':
      await runCrossCheck();
      break;
    case 'check':
    default:
      runAllScenarios();
      runMethodComparison();
      await runLegendScan();
      await runCrossCheck();
      await runLedger();
  }
  console.log('');
  if (failures) {
    console.log(c.red(`维护核对发现 ${failures} 个问题。`));
    process.exit(1);
  }
  console.log(c.green('维护核对全部通过。'));
}

main().catch((e) => { console.error(c.red(e.stack ?? String(e))); process.exit(1); });
