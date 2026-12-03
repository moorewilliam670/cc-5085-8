import test from 'node:test';
import assert from 'node:assert/strict';
import { phase, tick } from '../src/engine.js';
import { scenarioById, cloneSpec } from '../src/specs.js';
import {
  checkReferences, rebuildPartitions, partitionsAgree, naiveBacktrace,
  fullBacktrace, auditByComponent, auditByBacktrace, checkConservation,
  systemMass, auditScenario, scanLegendDoc,
} from '../tools/audit.js';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readFile } from 'node:fs/promises';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

test('引用完整性：能定位被破坏的阀门引用', () => {
  const good = cloneSpec();
  assert.deepEqual(checkReferences(good), []);
  const broken = cloneSpec();
  broken.valves[0].edge = 'e_typo';
  const findings = checkReferences(broken);
  assert.equal(findings.some((f) => f.code === 'BROKEN_VALVE_REF'), true);
  assert.match(findings[0].msg, /e_typo/);
});

test('引用完整性：压机节点悬空与缺失供汽管都能报出', () => {
  const spec = cloneSpec();
  spec.machines[0].node = 'ghost';
  const findings = checkReferences(spec);
  assert.equal(findings.some((f) => f.code === 'BROKEN_MACHINE_REF'), true);
  assert.equal(findings.some((f) => f.code === 'NO_FEED_EDGE'), true);
});

test('阀两侧分区：关 VA 且 VAB 开时 a 仍在 header 分量，双关后移出', () => {
  const scn = scenarioById('valve-cut-unique-path');
  const spec = scn.spec;
  const onlyVaClosed = rebuildPartitions(spec, { VA: false, VB: true, VC: true, VD: true, VAB: true });
  assert.equal(onlyVaClosed.headerNodes.has('a'), true);
  assert.deepEqual(onlyVaClosed.closedEdges, ['e_a']);
  const bothClosed = rebuildPartitions(spec, { VA: false, VB: true, VC: true, VD: true, VAB: false });
  assert.equal(bothClosed.headerNodes.has('a'), false);
  assert.equal(bothClosed.headerNodes.has('b'), true);
});

test('重建分区与引擎实时分区逐节点一致', () => {
  const scn = scenarioById('valve-cut-unique-path');
  const state = phase(structuredClone(scn.spec));
  tick(state, [{ type: 'valve', id: 'VA', open: false }]);
  const overrides = Object.fromEntries([...state.net.valves.values()].map((v) => [v.id, v.open]));
  const rebuilt = rebuildPartitions(scn.spec, overrides);
  assert.equal(partitionsAgree(state, rebuilt), true);
});

test('朴素回溯在跨接供汽时误判，完整回溯给出绕行路径', () => {
  const scn = scenarioById('valve-cut-unique-path');
  const overrides = { VA: false, VB: true, VC: true, VD: true, VAB: true };
  const naive = naiveBacktrace(scn.spec, 'a', overrides);
  assert.equal(naive.reachesHeader, false);
  assert.equal(naive.blockedBy, 'e_a');
  const full = fullBacktrace(scn.spec, 'a', overrides);
  assert.deepEqual(full, [['e_head', 'e_b', 'e_ab']]);
});

test('两种核账方法对照：分量法与引擎一致，朴素回溯标出误判拍', () => {
  const scn = scenarioById('valve-cut-unique-path');
  const state = phase(structuredClone(scn.spec));
  tick(state, scn.script[0].actions); // 夹紧 A
  tick(state, scn.script[1].actions); // 关 VA，经跨接
  const rec = state.log.at(-1);
  const overrides = Object.fromEntries([...state.net.valves.values()].map((v) => [v.id, v.open]));
  const rebuilt = rebuildPartitions(scn.spec, overrides);
  const comp = auditByComponent(scn.spec, state, rec, rebuilt);
  const back = auditByBacktrace(scn.spec, state, rec);
  const aComp = comp.rows.find((r) => r.machine === 'pressA');
  const aBack = back.rows.find((r) => r.machine === 'pressA');
  assert.equal(aComp.inHeaderComponent, true);
  assert.equal(aComp.headerGrant, 8);
  assert.equal(aBack.naiveMismatch, true);
});

test('守恒检查：全局质量随补汽与消耗平账，关阀段零箭头', () => {
  const spec = cloneSpec({ header: { stored: 30, capacity: 60, inflow: 12 } });
  const state = phase(spec);
  const before = systemMass(state);
  const rec = tick(state, [{ type: 'clamp', machine: 'pressA', clamped: true }]);
  const { findings, nextMass } = checkConservation(state, before, rec);
  assert.deepEqual(findings, []);
  const consumed = rec.machines.reduce((s, m) => s + m.total, 0);
  assert.ok(Math.abs(nextMass - (before + rec.refilled - consumed)) < 1e-6);
});

test('守恒检查：关阀段出现箭头会被 FLOW_THROUGH_CLOSED 抓住', () => {
  const spec = cloneSpec();
  const state = phase(spec);
  state.machines.find((m) => m.id === 'pressA').clamped = true;
  const rec = tick(state, []);
  // 手工篡改记录模拟坏箭头
  const closed = rec.edges.find((e) => e.id === 'e_c');
  closed.open = false;
  closed.flow = 3;
  const findings = checkConservation(state, systemMass(state), rec).findings;
  assert.equal(findings.some((f) => f.code === 'FLOW_THROUGH_CLOSED'), true);
});

test('守恒检查：咽喉段箭头必须等于母管拨出合计', () => {
  const spec = cloneSpec({ header: { stored: 40, capacity: 60, inflow: 0 } });
  const state = phase(spec);
  for (const m of state.machines) m.clamped = true;
  const rec = tick(state, []);
  const findings = checkConservation(state, systemMass(state), rec).findings;
  assert.equal(findings.some((f) => f.code === 'HEAD_FLOW_MISMATCH'), false);
});

test('源端供给约束：分配总量不得超过补汽后母管存量', () => {
  // 三台机需求 22，母管只有 5 + 补汽 0，可分量必须被钳到 5
  const spec = cloneSpec({ header: { stored: 5, capacity: 60, inflow: 0 } });
  const state = phase(spec);
  for (const e of state.net.edges.values()) e.carry = 0;
  for (const m of state.machines) m.clamped = true;
  const massBefore = systemMass(state);
  const rec = tick(state, []);
  const granted = rec.machines.reduce((s, m) => s + m.header, 0);
  assert.equal(granted, 5);
  assert.equal(rec.headerAvailableForAlloc, 5);
  const findings = checkConservation(state, massBefore, rec).findings;
  assert.deepEqual(findings, []);
});

test('阀门切断唯一通路：切断拍分量外压机零份额，重开后补压回流', () => {
  const scn = scenarioById('valve-cut-unique-path');
  const state = phase(structuredClone(scn.spec));
  runAllTicks(state, scn.script);
  const cutRec = state.log[3]; // 关 VAB 当拍
  const openByEdge = new Map(cutRec.edges.map((e) => [e.id, e.open]));
  const valveOpen = Object.fromEntries(
    scn.spec.valves.map((v) => [v.id, openByEdge.get(v.edge)]),
  );
  const rebuiltCut = rebuildPartitions(scn.spec, valveOpen);
  assert.equal(rebuiltCut.headerNodes.has('a'), false);
  // 分量外红线：A 本拍不在 record 里（无汽可请求），即便在也必须零母管份额
  const cutA = cutRec.machines.find((m) => m.id === 'pressA');
  assert.equal(cutA === undefined || cutA.header === 0, true);
  assert.equal(cutRec.edges.find((e) => e.id === 'e_ab').flow, 0);
  const reopen = state.log[5];
  assert.ok(reopen.rebound.some((r) => r.edge === 'e_a' && r.transfer > 0));
});

function runAllTicks(state, script) {
  for (const beat of script) {
    const count = beat.ticks ?? 1;
    for (let i = 0; i < count; i++) tick(state, i === 0 ? beat.actions ?? [] : []);
  }
}

test('auditScenario：全部内置场景引用与守恒通过', () => {
  for (const scn of ['clamp-gate', 'valve-cut-unique-path', 'shortage-priority',
    'residual-reopen', 'dead-end-branch', 'reopen-cycle', 'clamp-valve-order']) {
    const report = auditScenario(scenarioById(scn));
    assert.deepEqual(report.refIssues, [], `${scn} 不应有引用问题`);
    assert.equal(report.beats.every((b) => b.conservation.length === 0), true, `${scn} 守恒`);
    assert.equal(report.beats.every((b) => b.partitionAgrees), true, `${scn} 分区一致`);
  }
});

test('auditScenario：立即重分区口径同样守恒', () => {
  const report = auditScenario(scenarioById('residual-reopen'), { policy: 'immediate-repartition' });
  assert.equal(report.ok, true);
});

test('图例扫描：定位废止旧图例，放过现行正确表述', async () => {
  const findings = await scanLegendDoc(join(ROOT, 'docs', '01-图例.md'));
  const hit = findings.find((f) => f.code === 'STORAGE_AS_SUPPLY');
  assert.ok(hit, '应当扫描出旧图例原文');
  assert.equal(hit.severity, 'deprecated-legend');
  assert.match(hit.text, /第二供汽源/);
  const clean = await scanLegendDoc(join(ROOT, 'docs', '02-三通管网来源与更新办法.md'));
  assert.deepEqual(clean, []);
});

test('破坏练习规格：broken 报 BROKEN_VALVE_REF，fixed 干净', async () => {
  const broken = JSON.parse(await readFile(join(ROOT, 'examples', 'exercise.broken.spec.json'), 'utf8'));
  assert.equal(checkReferences(broken).some((f) => f.code === 'BROKEN_VALVE_REF'), true);
  const fixed = JSON.parse(await readFile(join(ROOT, 'examples', 'exercise.fixed.spec.json'), 'utf8'));
  assert.deepEqual(checkReferences(fixed), []);
});
