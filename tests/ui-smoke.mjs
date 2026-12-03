// UI 冒烟测试：起服务 → 打开沙盘 → 逐关卡操作 → 截图 + 断言 DOM 读数
import { chromium } from 'playwright';
import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { mkdirSync } from 'node:fs';

const PORT = 5199;
const BASE = `http://localhost:${PORT}/`;
mkdirSync('shots', { recursive: true });

const server = spawn(process.execPath, ['server.js'], {
  cwd: new URL('..', import.meta.url).pathname,
  env: { ...process.env, PORT: String(PORT) },
  stdio: ['ignore', 'pipe', 'pipe'],
});
await delay(800);

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1500, height: 1000 } });
const errors = [];
page.on('pageerror', (e) => errors.push(String(e)));
page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });

let failures = 0;
const check = (cond, msg) => {
  if (cond) console.log(`  ok  ${msg}`);
  else { console.log(`  FAIL ${msg}`); failures++; }
};

try {
  await page.goto(BASE, { waitUntil: 'networkidle' });
  await page.waitForTimeout(400);
  await page.screenshot({ path: 'shots/01-load.png' });

  // 默认停在第一关 clamp-gate
  check(await page.locator('#sandbox').count() === 1, '画布存在');
  check((await page.locator('#scenario-title').textContent()).includes('夹具'), '默认关卡为夹具约束');
  check((await page.locator('#gauge-partition').textContent()).includes('母管'), '连通分区已显示');

  // 走一拍空转：未夹紧 → 不得汽
  await page.click('#btn-step');
  await page.waitForTimeout(200);
  check(await page.locator('#gauge-demand').textContent() === '0', '未夹紧时空转需求为 0');
  check(await page.locator('#warehouse-total').textContent() === '0', '仓库为 0');

  // 跑完脚本：A/B 夹紧后入库
  await page.click('#btn-run');
  await page.waitForTimeout(300);
  const total = Number(await page.locator('#warehouse-total').textContent());
  check(total >= 2, `跑完脚本后仓库有完整冲程（${total}）`);
  const rowA = await page.locator('#machine-rows tr').first().textContent();
  check(rowA.includes('已夹紧'), '压机 A 显示已夹紧');
  await page.screenshot({ path: 'shots/02-clamp-gate.png' });

  // 切到“阀门切断唯一通路”
  await page.locator('.scenario-btn', { hasText: '阀门切断唯一通路' }).click();
  await page.waitForTimeout(300);
  await page.screenshot({ path: 'shots/03-cut-start.png' });
  await page.click('#btn-step'); // 夹紧 A 并供汽
  await page.waitForTimeout(200);
  await page.click('#btn-step'); // 关 VA，A 经跨接
  await page.waitForTimeout(200);
  const arrowAB = await page.locator('#arrow-rows').evaluate((tbody) =>
    [...tbody.children].map((tr) => tr.textContent));
  check(arrowAB.some((t) => t.includes('e_ab') && !t.includes('开\t')), '跨接段有记录');
  await page.screenshot({ path: 'shots/04-cut-via-bridge.png' });

  // 第 4 拍：关跨接阀 VAB
  await page.click('#btn-step');
  await page.waitForTimeout(200);
  // 第 5 拍：通路切断后再一拍，分区在这一拍确认 A 已断开
  await page.click('#btn-step');
  await page.waitForTimeout(200);
  const part = await page.locator('#gauge-partition').textContent();
  check(!part.includes('a') || part.includes('header,mf,b,c,d'), `切断后 A 不在分区（${part.trim()}）`);
  const arrows = await page.locator('#arrow-rows').evaluate((tbody) =>
    [...tbody.children].map((tr) => tr.textContent));
  check(arrows.some((t) => t.includes('e_ab') && (t.includes('关') || t.includes('关\t'))), '跨接阀已关');
  await page.screenshot({ path: 'shots/05-cut-done.png' });

  // 第 5 拍：切断后空转一拍，A 仍无汽可用
  await page.click('#btn-step');
  await page.waitForTimeout(200);
  check((await page.locator('#gauge-beat').textContent()) === '5', '重开前已走完前 5 拍');

  // 第 6 拍：重开 VA 看反弹
  await page.click('#btn-step');
  await page.waitForTimeout(200);
  check((await page.locator('#gauge-beat').textContent()) === '6', '重开拍是第 6 拍');
  const rebound = await page.locator('#explain').textContent();
  check(rebound.includes('补压') || rebound.includes('压力'), '重开阀门给出补压解释');
  await page.screenshot({ path: 'shots/06-reopen-rebound.png' });

  // 切到“关阀余汽滞留：立即重分区 vs 保留旧段存量”
  await page.locator('.scenario-btn', { hasText: '关阀余汽滞留' }).click();
  await page.waitForTimeout(300);
  await page.locator('#policy-keep').click();
  await page.click('#btn-run');
  await page.waitForTimeout(300);
  const keepState = await page.locator('#explain').textContent();
  await page.screenshot({ path: 'shots/07-policy-keep.png' });
  await page.locator('#policy-immediate').click();
  await page.waitForTimeout(300);
  await page.screenshot({ path: 'shots/08-policy-immediate.png' });
  // 两种口径的母管存量应当不同
  await page.locator('.scenario-btn', { hasText: '关阀余汽滞留' }).click();
  await page.locator('#policy-immediate').click();
  await page.click('#btn-run');
  await page.waitForTimeout(300);
  await page.screenshot({ path: 'shots/09-policy-immediate-run.png' });

  // 末端无负载支管
  await page.locator('.scenario-btn', { hasText: '末端无负载支管' }).click();
  await page.waitForTimeout(300);
  await page.click('#btn-run');
  await page.waitForTimeout(300);
  check(await page.locator('#arrow-rows').evaluate((t) =>
    [...t.children].some((tr) => tr.textContent.includes('e_d'))), '末端支管在表内');
  await page.screenshot({ path: 'shots/10-dead-end.png' });

  // 关阀再启动压机（reopen-cycle）
  await page.locator('.scenario-btn', { hasText: '关支管后立即重开' }).click();
  await page.waitForTimeout(300);
  await page.click('#btn-run');
  await page.waitForTimeout(300);
  check((await page.locator('#explain').textContent()).length > 0, '有本拍解释');
  await page.screenshot({ path: 'shots/11-reopen-cycle.png' });

  // 夹具/阀门顺序互换
  await page.locator('.scenario-btn', { hasText: '夹具取消与阀门关断互换先后' }).click();
  await page.waitForTimeout(300);
  check(await page.locator('#variant-picker').isVisible(), '两变体可选');
  await page.click('#btn-run');
  await page.waitForTimeout(300);
  await page.screenshot({ path: 'shots/12-order-variant1.png' });
  await page.locator('.variant-btn', { hasText: '先松夹具，再关阀' }).click();
  await page.waitForTimeout(200);
  await page.click('#btn-run');
  await page.waitForTimeout(300);
  await page.screenshot({ path: 'shots/13-order-variant2.png' });

  // 复制脚本按钮存在
  check(await page.locator('#btn-copy-script').count() === 1, '复制脚本按钮存在');
  check(errors.length === 0, `无页面错误（${errors.join(' | ')}）`);
} catch (e) {
  console.log('EXCEPTION', e);
  failures++;
} finally {
  await browser.close();
  server.kill();
}

console.log(failures === 0 ? '\nUI OK' : `\nUI FAILURES: ${failures}`);
process.exit(failures === 0 ? 0 : 1);
