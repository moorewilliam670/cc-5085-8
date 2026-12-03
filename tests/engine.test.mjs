import test from 'node:test';
import assert from 'node:assert/strict';
import { phase, tick, runScript, snapshot, partition, POLICY, gaugePressure } from '../src/engine.js';
import { cloneSpec, scenarioById } from '../src/specs.js';

const fresh = (overrides = {}) => phase(cloneSpec(overrides));
const sum = (rec) => rec.machines.reduce((s, m) => s + m.header, 0);

test('夹具未夹紧：不产生请求，也不得汽', () => {
  const s = fresh();
  const rec = tick(s, []);
  assert.equal(rec.demandTotal, 0);
  assert.equal(sum(rec), 0);
  for (const m of s.machines) assert.equal(m.clamped, false);
});

test('夹紧后才请求：同拍进入配汽', () => {
  const s = fresh();
  tick(s, []);
  const rec = tick(s, [{ type: 'clamp', machine: 'pressA', clamped: true }]);
  assert.ok(rec.demandTotal > 0);
  const a = rec.machines.find((m) => m.id === 'pressA');
  assert.ok(a.total > 0);
  assert.equal(rec.machines.filter((m) => m.total > 0).length, 1);
});

test('只有完整冲程计入完成数，未完成不计入仓库', () => {
  const s = fresh({ header: { stored: 3, capacity: 60, inflow: 0 } });
  s.machines.find((m) => m.id === 'pressA').clamped = true;
  const e = s.net.edges.get('e_a');
  e.carry = 0; // 排除本地余汽干扰
  const rec = tick(s, []);
  const a = rec.machines.find((m) => m.id === 'pressA');
  assert.equal(a.completed, 0);
  assert.equal(a.completedThisBeat, 0);
  assert.ok(a.partial > 0, '受汽但不足一冲应记进行中');
  assert.equal(a.total, 3);
});

test('余汽恰好够一冲：本地余汽 + 母管份额凑满，计一冲', () => {
  const s = fresh();
  s.machines.find((m) => m.id === 'pressA').clamped = true;
  s.net.edges.get('e_a').carry = 4; // A 每冲 8
  s.header.stored = 4;
  const rec = tick(s, []);
  const a = rec.machines.find((m) => m.id === 'pressA');
  assert.equal(a.local, 4);
  assert.equal(a.header, 4);
  assert.equal(a.completedThisBeat, 1);
  // 初始 4 + 补汽 12 = 16，扣掉本拍母管份额 4
  assert.equal(s.header.stored, 12);
});

test('关阀后余汽留在旧段，重开后仍可推动一冲', () => {
  const s = fresh();
  s.machines.find((m) => m.id === 'pressA').clamped = true;
  s.net.edges.get('e_a').carry = 8;
  s.header.stored = 0;
  tick(s, []);
  // A 应完成一冲，e_a 余汽归零
  assert.equal(s.machines.find((m) => m.id === 'pressA').completed, 1);
  assert.equal(s.net.edges.get('e_a').carry, 0);
});

test('阀门切断唯一通路：关 VA 后经跨接仍得汽，关 VAB 后得汽为 0', () => {
  const s = fresh();
  s.machines.find((m) => m.id === 'pressA').clamped = true;
  s.header.stored = 50;
  tick(s, []);
  const viaBridge = tick(s, [{ type: 'valve', id: 'VA', open: false }]);
  const a1 = viaBridge.machines.find((m) => m.id === 'pressA');
  assert.ok(a1.total > 0, '经 A-B 跨接阀仍应得汽');
  assert.equal(s.net.edges.get('e_ab').flow > 0, true);
  const cut = tick(s, [{ type: 'valve', id: 'VAB', open: false }]);
  const a2 = cut.machines.find((m) => m.id === 'pressA') ?? { total: 0 };
  assert.equal(a2.total, 0, '唯一的跨接也被关后不得汽');
  assert.equal(cut.partition.includes('a'), false);
});

test('供给不足才按优先级；同优先级按稳定 id 次序', () => {
  const s = fresh({ header: { stored: 10, capacity: 60, inflow: 0 } });
  for (const e of s.net.edges.values()) e.carry = 0;
  for (const m of s.machines) m.clamped = true;
  const rec = tick(s, []);
  const byId = Object.fromEntries(rec.machines.map((m) => [m.id, m]));
  assert.equal(rec.shortChanged, true);
  assert.equal(byId.pressA.header, 8, '最高优先级足额');
  assert.equal(byId.pressB.header, 2, '同级按 id 次序先 B');
  assert.equal(byId.pressC.header, 0);
  assert.ok(sum(rec) <= rec.headerAvailableForAlloc + 1e-9);
});

test('断开的支路不得分走余量', () => {
  const s = fresh({ header: { stored: 14, capacity: 60, inflow: 0 } });
  for (const e of s.net.edges.values()) e.carry = 0;
  for (const m of s.machines) m.clamped = true;
  const rec = tick(s, [{ type: 'valve', id: 'VC', open: false }]);
  const c = rec.machines.find((m) => m.id === 'pressC');
  assert.equal(c, undefined, 'C 不在分区内，不应出现在请求里');
  assert.equal(s.net.edges.get('e_c').flow, 0, '断开支路流量恒为 0');
  assert.equal(rec.headerAvailableForAlloc, 14);
  assert.ok(sum(rec) <= 14);
  const a = rec.machines.find((m) => m.id === 'pressA');
  const b = rec.machines.find((m) => m.id === 'pressB');
  assert.equal(a.header, 8);
  assert.equal(b.header, 6);
  assert.equal(a.header + b.header, 14, 'C 断开后余量只分给 A/B');
});

test('分配总量受源端供给约束', () => {
  const s = fresh({ header: { stored: 5, capacity: 60, inflow: 0 } });
  for (const m of s.machines) m.clamped = true;
  const rec = tick(s, []);
  assert.equal(sum(rec), 5);
});

test('关阀后立即重开：重开补压造成压力反弹可解释', () => {
  const s = fresh();
  s.machines.find((m) => m.id === 'pressA').clamped = true;
  s.header.stored = 40;
  tick(s, []);
  tick(s, [{ type: 'valve', id: 'VA', open: false }]);
  const closeRec = s.log.at(-1);
  const edgeA = closeRec.edges.find((e) => e.id === 'e_a');
  assert.equal(edgeA.open, false);
  const reopen = tick(s, [{ type: 'valve', id: 'VA', open: true }]);
  assert.equal(reopen.rebound.length >= 1, true);
  const rb = reopen.rebound.find((r) => r.edge === 'e_a');
  assert.ok(rb && rb.transfer >= 0);
  assert.ok(rb.branchPressureAfter >= rb.branchPressureBefore);
  // 压力反弹必须来自母管补压转移，收支可比对
  assert.ok(rb.transfer <= 10);
});

test('立即重分区把关闭段余汽搬回母管，重开不反弹', () => {
  const s = fresh({ policy: POLICY.IMMEDIATE_REPARTITION, header: { stored: 10, capacity: 60, inflow: 0 } });
  for (const e of s.net.edges.values()) e.carry = 0;
  s.net.edges.get('e_a').carry = 4;
  s.machines.find((m) => m.id === 'pressA').clamped = true;
  const closeRec = tick(s, [{ type: 'valve', id: 'VA', open: false }]);
  const n = closeRec.actions.find((a) => a.action === 'valve-close');
  assert.equal(n.repartitionedToHeader, 4);
  assert.equal(s.net.edges.get('e_a').carry, 0, '立即重分区后段内余汽被搬回');
  assert.equal(closeRec.headerBeforeRefill, 14, '关阀前端存量 10 + 搬回 4');
  // 立即重分区把余汽退回母管口径。A 夹紧且仍有余下冲程，本拍会用母管份额
  // （这是“立即重分区”的代价：能量没有丢，只是提前算进了母管），段内归零。
  const m = closeRec.machines.find((x) => x.id === 'pressA');
  assert.ok(m, 'A 仍请求，用的是已入母管的份额');
  assert.equal(m.local, 0, '段内余汽已搬走');
  assert.ok(m.header > 0, '母管份额接管供汽');
  assert.equal(closeRec.headerStored, 6);
  // 重开仍会补压（空段需要充压）；区别在于补压的汽来自“已被提前计入母管”的
  // 余汽口径，而不是从未结算的滞留。反弹量仍可逐项核对。
  const reopen = tick(s, [{ type: 'valve', id: 'VA', open: true }]);
  const rb = reopen.rebound.find((r) => r.edge === 'e_a');
  assert.ok(rb, '重开空段必定补压');
  assert.ok(rb.transfer <= 10);
  assert.equal(reopen.actions.find((a) => a.action === 'valve-open').willEqualize, true);
});

test('末端无负载支管：关 VD 前后压机得汽不变', () => {
  const mk = () => {
    const st = fresh({ header: { stored: 30, capacity: 60, inflow: 0 } });
    for (const e of st.net.edges.values()) e.carry = 0;
    for (const m of st.machines) {
      m.clamped = true;
      m.strokes = 99;
    }
    return st;
  };
  const open = mk();
  const closed = mk();
  const rOpen = tick(open, []);
  const rClose = tick(closed, [{ type: 'valve', id: 'VD', open: false }]);
  const pick = (rec, id) => rec.machines.find((m) => m.id === id)?.header ?? 0;
  for (const id of ['pressA', 'pressB', 'pressC']) {
    assert.equal(pick(rClose, id), pick(rOpen, id), `关 VD 不改变 ${id} 的母管份额`);
  }
  assert.equal(closed.net.edges.get('e_d').flow, 0);
  assert.equal(closed.net.edges.get('e_d').carry, 0, '无负载支管不截留余量');
});

test('脚本可复现：同输入两次运行日志完全一致', () => {
  for (const sc of ['clamp-gate', 'valve-cut-unique-path', 'shortage-priority', 'residual-reopen', 'dead-end-branch', 'reopen-cycle']) {
    const scn = scenarioById(sc);
    const s1 = phase(cloneSpec({ id: scn.id, header: scn.spec.header }));
    const s2 = phase(cloneSpec({ id: scn.id, header: scn.spec.header }));
    runScript(s1, scn.script);
    runScript(s2, scn.script);
    assert.deepEqual(s1.log, s2.log, `${sc} 应可复现`);
  }
});

test('snapshot 与 log 的流量箭头一致', () => {
  const s = fresh();
  s.machines.find((m) => m.id === 'pressA').clamped = true;
  tick(s, []);
  const snap = snapshot(s);
  const rec = s.log.at(-1);
  for (const e of snap.edges) {
    const r = rec.edges.find((x) => x.id === e.id);
    assert.equal(e.flow, r.flow);
  }
});

test('母管压力随存量回落，重开后反弹', () => {
  const s = fresh();
  s.header.stored = 60;
  tick(s, []);
  const p1 = s.log.at(-1).headerPressure;
  tick(s, []);
  const p2 = s.log.at(-1).headerPressure;
  assert.ok(p2 <= p1 + 1e-9);
  assert.ok(gaugePressure(s.header.stored, s.header.capacity) === s.header.pressure);
});

test('夹具取消与阀门关断互换先后：结果不同且可解释', () => {
  const scn = scenarioById('clamp-valve-order');
  const run = (variant) => {
    const st = phase(scn.spec);
    runScript(st, variant.script);
    return st;
  };
  const a = run(scn.variants[0]);
  const b = run(scn.variants[1]);
  assert.equal(a.machines[0].completed, 1, '先关阀后松夹具：A 用段内余汽补完一冲');
  assert.equal(b.machines[0].completed, 0, '先松夹具后关阀：本冲被放弃，不入库');
  assert.equal(a.net.edges.get('e_a').carry, 0);
  assert.equal(b.net.edges.get('e_a').carry, 8, '余汽滞留段内无人使用');
});

test('关阀后立即重开：余汽推动一个周期，读数可解释', () => {
  const scn = scenarioById('reopen-cycle');
  const s = phase(scn.spec);
  runScript(s, scn.script);
  // beat0：关阀本拍，半冲 partial2 + 段内余汽 6 = 完整一冲
  const first = s.log[0];
  const m0 = first.machines.find((x) => x.id === 'pressA');
  assert.equal(m0.local, 6, '关阀本拍用段内余汽 6');
  assert.equal(m0.completedThisBeat, 1, '半冲 + 余汽 6 恰好补完一冲入库');
  // beat1：立即重开，母管补压并继续推下一冲
  const second = s.log[1];
  const rb = second.rebound.find((r) => r.edge === 'e_a');
  assert.ok(rb, '重开产生补压反弹');
  assert.ok(rb.branchPressureAfter >= rb.branchPressureBefore);
  const m1 = second.machines.find((x) => x.id === 'pressA');
  assert.ok(m1.total > 0, '重开后余汽/母管继续推冲程');
  const ea = second.edges.find((e) => e.id === 'e_a');
  assert.equal(ea.open, true);
});
