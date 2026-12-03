// 管网规格与可复现场景
//
// 三通管网（teeing manifold）：
//   header ── e_head ── mf（三通母管节点）
//   mf ─┬─ e_a（阀 VA）── a ── 压机 A
//       ├─ e_b（阀 VB）── b ── 压机 B
//       ├─ e_c（阀 VC）── c ── 压机 C
//       └─ e_d（阀 VD）── d（末端无负载支管，不接压机）
//   a ── e_ab（阀 VAB）── b   （跨接：A、B 之间可互供，制造“唯一通路”问题）
//
// 每段带的 carry 是“关阀后仍滞留在本段的余汽”。cap 是段内容量，
// 重开阀门时母管会向该段补压至 pressureTarget，形成压力反弹的可解释来源。

export const BASE_SPEC = {
  id: 'tee-main',
  seed: 20261203,
  header: { stored: 30, capacity: 60, inflow: 12 },
  nodes: [
    { id: 'header', kind: 'source', label: '蒸汽母管' },
    { id: 'mf', kind: 'tee', label: '三通母管' },
    { id: 'a', kind: 'branch', label: 'A 支管' },
    { id: 'b', kind: 'branch', label: 'B 支管' },
    { id: 'c', kind: 'branch', label: 'C 支管' },
    { id: 'd', kind: 'branch', label: 'D 末端无负载支管' },
  ],
  edges: [
    { id: 'e_head', a: 'header', b: 'mf', cap: 20, carry: 0 },
    { id: 'e_a', a: 'mf', b: 'a', cap: 10, carry: 4, pressureTarget: 10 },
    { id: 'e_b', a: 'mf', b: 'b', cap: 10, carry: 3, pressureTarget: 10 },
    { id: 'e_c', a: 'mf', b: 'c', cap: 10, carry: 3, pressureTarget: 10 },
    { id: 'e_d', a: 'mf', b: 'd', cap: 10, carry: 2, pressureTarget: 10 },
    { id: 'e_ab', a: 'a', b: 'b', cap: 8, carry: 0, pressureTarget: 8 },
  ],
  valves: [
    { id: 'VA', edge: 'e_a', open: true, label: 'A 支管阀门' },
    { id: 'VB', edge: 'e_b', open: true, label: 'B 支管阀门' },
    { id: 'VC', edge: 'e_c', open: true, label: 'C 支管阀门' },
    { id: 'VD', edge: 'e_d', open: true, label: 'D 末端阀门' },
    { id: 'VAB', edge: 'e_ab', open: true, label: 'A-B 跨接阀' },
  ],
  machines: [
    { id: 'pressA', name: '压机 A', node: 'a', priority: 2, perStroke: 8, strokes: 3, clamped: false },
    { id: 'pressB', name: '压机 B', node: 'b', priority: 1, perStroke: 6, strokes: 3, clamped: false },
    { id: 'pressC', name: '压机 C', node: 'c', priority: 1, perStroke: 8, strokes: 2, clamped: false },
  ],
};

// 只要是“三通供汽管网”的按钮，任何场景都从同一 BASE_SPEC 克隆，保证拓扑一致。
export function cloneSpec(overrides = {}) {
  const spec = structuredClone(BASE_SPEC);
  Object.assign(spec, overrides);
  if (overrides.header) spec.header = { ...BASE_SPEC.header, ...overrides.header };
  return spec;
}

// 场景 = 输入（拓扑参数 / 策略）+ 可复现动作脚本。
// 脚本里每一项：{ note, actions, ticks }。
export const SCENARIOS = [
  {
    id: 'clamp-gate',
    title: '夹具未夹紧不得请求用汽',
    blurb: '未夹紧的压机不产生用量请求；夹紧后同一拍才进入配汽。只有完整冲程计入仓库。',
    spec: cloneSpec({ id: 'clamp-gate', header: { stored: 30, capacity: 60, inflow: 12 } }),
    script: [
      { note: '一拍空转：三台压机未夹紧', ticks: 1 },
      { note: '只夹紧 A，其余仍松开', ticks: 1, actions: [{ type: 'clamp', machine: 'pressA', clamped: true }] },
      { note: '再夹紧 B', ticks: 1, actions: [{ type: 'clamp', machine: 'pressB', clamped: true }] },
    ],
    focus: '看 C 是否请求；看 A/B 是否只累计完整冲程。',
  },
  {
    id: 'valve-cut-unique-path',
    title: '阀门切断唯一通路',
    blurb: 'A 支管有两条通路：经 A 阀，或经 A-B 跨接阀。先只关 VA（仍可跨接），再关跨接阀，才真正切断唯一通路。',
    spec: cloneSpec({
      id: 'valve-cut-unique-path',
      header: { stored: 40, capacity: 60, inflow: 10 },
      machines: [
        { id: 'pressA', name: '压机 A', node: 'a', priority: 2, perStroke: 8, strokes: 6, clamped: false },
        { id: 'pressB', name: '压机 B', node: 'b', priority: 1, perStroke: 6, strokes: 3, clamped: false },
        { id: 'pressC', name: '压机 C', node: 'c', priority: 1, perStroke: 8, strokes: 2, clamped: false },
      ],
    }),
    script: [
      { note: '夹紧 A 并供汽', ticks: 1, actions: [{ type: 'clamp', machine: 'pressA', clamped: true }] },
      { note: '关 VA，A 仍经跨接阀得汽', ticks: 1, actions: [{ type: 'valve', id: 'VA', open: false }] },
      { note: '保持只关 VA，观察跨接流量', ticks: 1 },
      { note: '关跨接阀 VAB，A 通路被真正切断', ticks: 1, actions: [{ type: 'valve', id: 'VAB', open: false }] },
      { note: '通路切断后再一拍：A 无汽可用', ticks: 1 },
      { note: '重开 VA，注意重开补压', ticks: 1, actions: [{ type: 'valve', id: 'VA', open: true }] },
    ],
    focus: '看 A 的得汽、A 的完成数与 e_ab 的流量箭头。',
  },
  {
    id: 'shortage-priority',
    title: '供给不足才按优先级分配',
    blurb: '需求 22 > 源端供给时，优先级高的 A 先足额，剩余按 id 稳定次序给 B/C；断开的支路不参与余量。',
    spec: cloneSpec({
      id: 'shortage-priority',
      header: { stored: 0, capacity: 60, inflow: 18 },
      edges: [
        { id: 'e_head', a: 'header', b: 'mf', cap: 20, carry: 0 },
        { id: 'e_a', a: 'mf', b: 'a', cap: 10, carry: 0, pressureTarget: 10 },
        { id: 'e_b', a: 'mf', b: 'b', cap: 10, carry: 0, pressureTarget: 10 },
        { id: 'e_c', a: 'mf', b: 'c', cap: 10, carry: 0, pressureTarget: 10 },
        { id: 'e_d', a: 'mf', b: 'd', cap: 10, carry: 0, pressureTarget: 10 },
        { id: 'e_ab', a: 'a', b: 'b', cap: 8, carry: 0, pressureTarget: 8 },
      ],
    }),
    script: [
      {
        note: '三台全部夹紧，本拍只有 10 汽可分配',
        ticks: 1,
        actions: [
          { type: 'clamp', machine: 'pressA', clamped: true },
          { type: 'clamp', machine: 'pressB', clamped: true },
          { type: 'clamp', machine: 'pressC', clamped: true },
        ],
      },
      { note: '关 C 支管，余量不得流向它', ticks: 1, actions: [{ type: 'valve', id: 'VC', open: false }] },
      { note: '打开 C 支管，C 重新参与', ticks: 1, actions: [{ type: 'valve', id: 'VC', open: true }] },
    ],
    focus: '看每拍 grant 总和是否等于源端供给；关 VC 后余量是否仍只给 A/B。',
  },
  {
    id: 'residual-reopen',
    title: '关阀余汽滞留：立即重分区 vs 保留旧段存量',
    blurb: 'A 已完成半冲（partial 4），A 段有 4 余汽。关 VA 后两种口径让同一冲完成，但母管存量不同：保留旧段存量不动母管；立即重分区把 4 搬回母管再供出，母管存量少 4。重开阀门会补压，压力反弹可逐项核对。',
    spec: cloneSpec({
      id: 'residual-reopen',
      header: { stored: 10, capacity: 60, inflow: 0 },
      machines: [
        { id: 'pressA', name: '压机 A', node: 'a', priority: 2, perStroke: 8, strokes: 3, clamped: true, partial: 4 },
        { id: 'pressB', name: '压机 B', node: 'b', priority: 1, perStroke: 6, strokes: 3, clamped: false },
        { id: 'pressC', name: '压机 C', node: 'c', priority: 1, perStroke: 8, strokes: 2, clamped: false },
      ],
      valves: [
        { id: 'VA', edge: 'e_a', open: true, label: 'A 支管阀门' },
        { id: 'VB', edge: 'e_b', open: true, label: 'B 支管阀门' },
        { id: 'VC', edge: 'e_c', open: true, label: 'C 支管阀门' },
        { id: 'VD', edge: 'e_d', open: true, label: 'D 末端阀门' },
        { id: 'VAB', edge: 'e_ab', open: false, label: 'A-B 跨接阀（本场景默认关，A 无旁路）' },
      ],
      edges: [
        { id: 'e_head', a: 'header', b: 'mf', cap: 20, carry: 0 },
        { id: 'e_a', a: 'mf', b: 'a', cap: 10, carry: 4, pressureTarget: 10 },
        { id: 'e_b', a: 'mf', b: 'b', cap: 10, carry: 0, pressureTarget: 10 },
        { id: 'e_c', a: 'mf', b: 'c', cap: 10, carry: 0, pressureTarget: 10 },
        { id: 'e_d', a: 'mf', b: 'd', cap: 10, carry: 0, pressureTarget: 10 },
        { id: 'e_ab', a: 'a', b: 'b', cap: 8, carry: 0, pressureTarget: 8 },
      ],
    }),
    script: [
      { note: '关 VA：半冲靠段内余汽 4 补完', ticks: 1, actions: [{ type: 'valve', id: 'VA', open: false }] },
      { note: '重开 VA：观察补压与反弹', ticks: 1, actions: [{ type: 'valve', id: 'VA', open: true }] },
    ],
    focus: '比较两种口径下 beat0 的母管存量与 e_a 的 carry；重开前后支管压力。',
    policyRuns: [
      { id: 'keep-stock', policy: 'keep-stock', title: '保留旧段存量（默认）' },
      { id: 'immediate-repartition', policy: 'immediate-repartition', title: '立即重分区' },
    ],
  },
  {
    id: 'clamp-valve-order',
    title: '夹具取消与阀门关断互换先后',
    blurb: 'A 段余汽恰好够一冲（8）。先关阀后松夹具：关阀后 A 仍夹紧，可用段内余汽补完这一冲；先松夹具后关阀：A 不再请求，余汽滞留但无人使用。核对压力、夹具状态与完成件数。',
    spec: cloneSpec({
      id: 'clamp-valve-order',
      header: { stored: 0, capacity: 60, inflow: 0 },
      machines: [
        { id: 'pressA', name: '压机 A', node: 'a', priority: 2, perStroke: 8, strokes: 3, clamped: true },
        { id: 'pressB', name: '压机 B', node: 'b', priority: 1, perStroke: 6, strokes: 3, clamped: false },
        { id: 'pressC', name: '压机 C', node: 'c', priority: 1, perStroke: 8, strokes: 2, clamped: false },
      ],
      edges: [
        { id: 'e_head', a: 'header', b: 'mf', cap: 20, carry: 0 },
        { id: 'e_a', a: 'mf', b: 'a', cap: 10, carry: 8, pressureTarget: 10 },
        { id: 'e_b', a: 'mf', b: 'b', cap: 10, carry: 0, pressureTarget: 10 },
        { id: 'e_c', a: 'mf', b: 'c', cap: 10, carry: 0, pressureTarget: 10 },
        { id: 'e_d', a: 'mf', b: 'd', cap: 10, carry: 0, pressureTarget: 10 },
        { id: 'e_ab', a: 'a', b: 'b', cap: 8, carry: 0, pressureTarget: 8 },
      ],
    }),
    variants: [
      {
        id: 'valve-then-release',
        title: '先关阀，再松夹具',
        script: [
          { note: 'A 已夹紧；本拍先关 VA 再结算', ticks: 1, actions: [{ type: 'valve', id: 'VA', open: false }] },
          { note: '关阀后松夹具', ticks: 1, actions: [{ type: 'clamp', machine: 'pressA', clamped: false }] },
        ],
      },
      {
        id: 'release-then-valve',
        title: '先松夹具，再关阀',
        script: [
          { note: 'A 已夹紧；本拍先松夹具再结算', ticks: 1, actions: [{ type: 'clamp', machine: 'pressA', clamped: false }] },
          { note: '松夹具后关 VA', ticks: 1, actions: [{ type: 'valve', id: 'VA', open: false }] },
        ],
      },
    ],
    focus: '逐拍比较 A 的完成件数、partial 与 e_a 的 carry；两变体结果应不同。',
  },
  {
    id: 'dead-end-branch',
    title: '末端无负载支管：关它前后比压机得汽',
    blurb: 'D 是末端无负载支管。关 VD 前后，正在工作的压机得汽应完全一致——无负载支路本来就不分汽，断开的支路也不得截留余量。',
    spec: cloneSpec({
      id: 'dead-end-branch',
      header: { stored: 24, capacity: 60, inflow: 16 },
      machines: [
        { id: 'pressA', name: '压机 A', node: 'a', priority: 2, perStroke: 8, strokes: 9, clamped: false },
        { id: 'pressB', name: '压机 B', node: 'b', priority: 1, perStroke: 6, strokes: 3, clamped: false },
        { id: 'pressC', name: '压机 C', node: 'c', priority: 1, perStroke: 8, strokes: 9, clamped: false },
      ],
    }),
    script: [
      {
        note: '夹紧 A/C，D 端空载',
        ticks: 1,
        actions: [
          { type: 'clamp', machine: 'pressA', clamped: true },
          { type: 'clamp', machine: 'pressC', clamped: true },
        ],
      },
      { note: '关 VD', ticks: 2, actions: [{ type: 'valve', id: 'VD', open: false }] },
      { note: '重开 VD，读数应回到原值', ticks: 1, actions: [{ type: 'valve', id: 'VD', open: true }] },
    ],
    focus: '逐拍比较 A/C 的 total；关 VD 不应让它们多拿或少拿。',
  },
  {
    id: 'reopen-cycle',
    title: '关支管后立即重开：余汽推动一个周期',
    blurb: '关闭支管本拍，余汽留在段内；下一拍立即重开，本地余汽继续推动一冲。用流量箭头与仪表读数解释这一拍的出力。',
    spec: cloneSpec({
      id: 'reopen-cycle',
      header: { stored: 4, capacity: 60, inflow: 4 },
      machines: [
        { id: 'pressA', name: '压机 A', node: 'a', priority: 2, perStroke: 8, strokes: 3, clamped: true, partial: 2 },
        { id: 'pressB', name: '压机 B', node: 'b', priority: 1, perStroke: 6, strokes: 3, clamped: false },
        { id: 'pressC', name: '压机 C', node: 'c', priority: 1, perStroke: 8, strokes: 2, clamped: false },
      ],
      edges: [
        { id: 'e_head', a: 'header', b: 'mf', cap: 20, carry: 0 },
        { id: 'e_a', a: 'mf', b: 'a', cap: 10, carry: 6, pressureTarget: 10 },
        { id: 'e_b', a: 'mf', b: 'b', cap: 10, carry: 0, pressureTarget: 10 },
        { id: 'e_c', a: 'mf', b: 'c', cap: 10, carry: 0, pressureTarget: 10 },
        { id: 'e_d', a: 'mf', b: 'd', cap: 10, carry: 0, pressureTarget: 10 },
        { id: 'e_ab', a: 'a', b: 'b', cap: 8, carry: 0, pressureTarget: 8 },
      ],
    }),
    script: [
      { note: 'A 已完成半冲；本拍关 VA，段内余汽 6 继续补完这一冲', ticks: 1, actions: [{ type: 'valve', id: 'VA', open: false }] },
      { note: '立即重开 VA：母管补压 + 段内余汽推下一冲', ticks: 1, actions: [{ type: 'valve', id: 'VA', open: true }] },
    ],
    focus: '看 e_a 的 residualUsed 与 pressA 的 total；看重开补压。',
  },
];

export function scenarioById(id) {
  return SCENARIOS.find((s) => s.id === id) ?? null;
}

// 供“可复现输入”面板显示：只含动作与节拍，不含结算。
export function scriptJson(scenario) {
  return JSON.stringify(
    {
      scenario: scenario.id,
      spec: {
        header: scenario.spec.header,
        policy: scenario.spec.policy ?? 'keep-stock',
        seed: scenario.spec.seed,
      },
      script: scenario.script,
    },
    null,
    2,
  );
}
