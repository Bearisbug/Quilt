import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import type { BrowserContext, Page } from 'playwright';
import { launch, seed, seedJson, apiJson, EVIDENCE, WEB, eventually } from './lib.ts';
import { connectMcp, callTool } from './mcp-client.ts';
import { suite, expect, sleep } from './harness.ts';

// docs/TEST.md 画布交互与键盘（v0.80）用例 TC-CORE-057~059 的 AI 执行脚本：Esc 由近及远、卡片标签与选中描边、
// 空格平移、框选与 iframe、交互态组件卡的捏合与滚轮、小地图拖框、⌘A、工具栏几何、卡片键盘可达、iframe 里的 ⌥ 快捷键、减少动态效果。
// 每一步各开一个新页面、各自记结果：修复前的复现轮要看到每条缺陷各自失败，不被前一步挡住。全程不调模型。
await mkdir(EVIDENCE, { recursive: true });
let current: Page | null = null;
let ctx: BrowserContext | null = null;
// 每一步自己开页面；单步超时时关掉卡住的那一页所在的上下文
const { RUN, step: stepOf, summary } = suite('CANVAS', { page: () => current ?? undefined, onTimeout: async () => { await current?.context().close(); } });
const step = (tc: string, n: string, fn: () => Promise<string | void>) => stepOf(tc, fn, { key: `${tc} 第 ${n} 步` });
type View = { x: number; y: number; zoom: number };
const seedProject = (name: string, ...args: string[]) => seedJson<{ projectId: string; screens: { id: string; route: string }[] }>('seed:project', '--name', name, ...args);
const addComponent = async (pid: string, name: string, html: string, x: number, y: number) => {
  const c = await apiJson<{ component: { id: string } }>(`/v1/projects/${pid}/components`, { method: 'POST', body: JSON.stringify({ name, html }) });
  expect(c.status === 201, `建组件 ${name} 返回 ${c.status}`);
  await apiJson(`/v1/components/${c.body.component.id}`, { method: 'PATCH', body: JSON.stringify({ x, y }) });
  return c.body.component.id;
};
// 项目里恰好一个在跑的种子作业（不入队、worker 不碰它）：上一步取消了就再种一个
const ensureJob = async (pid: string, prev: string | null) => {
  if (prev && (await apiJson<{ job: { status: string } }>(`/v1/jobs/${prev}`)).body.job.status === 'running') return prev;
  return seedJson<{ jobId: string }>('seed:job', '--project', pid, '--status', 'running').jobId;
};

seed('seed');
const browser = await launch();
// 每步一个新上下文：view 预置镜头（quilt:view:<pid>），reduced 模拟系统「减少动态效果」
const open = async (pid: string, opts: { view?: View; reduced?: boolean } = {}) => {
  await ctx?.close().catch(() => {});
  ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, reducedMotion: opts.reduced ? 'reduce' : 'no-preference' });
  await ctx.addInitScript('window.__name = window.__name || ((f) => f);');
  if (opts.view) await ctx.addInitScript(([k, v]) => { localStorage.setItem(k, v); }, [`quilt:view:${pid}`, JSON.stringify(opts.view)]);
  const page = await ctx.newPage();
  current = page;
  await page.goto(`${WEB}/p/${pid}`);
  await page.locator('[data-testid="screen-card"]').first().waitFor({ timeout: 15000 });
  await sleep(400);
  return page;
};
const world = (page: Page) => page.evaluate(() => {
  const m = (document.querySelector('.world') as HTMLElement).style.transform.match(/translate\(([-\d.]+)px, ([-\d.]+)px\) scale\(([-\d.]+)\)/)!;
  return { x: Number(m[1]), y: Number(m[2]), zoom: Number(m[3]) };
});
// 双击组件卡后镜头会摆过去（v1.23，250 ms）：等世界层的 transform 连续两次读到一样再量
const cameraSettled = async (page: Page) => { let a = JSON.stringify(await world(page)); for (let i = 0; i < 20; i++) { await sleep(100); const b = JSON.stringify(await world(page)); if (b === a) return; a = b; } };
const blur = (page: Page) => page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
const panelParam = (page: Page) => new URL(page.url()).searchParams.get('panel');
const card = (page: Page, route: string) => page.locator(`[data-testid="screen-card"][data-route="${route}"]`);
const center = async (page: Page, sel: string) => { const b = (await page.locator(sel).first().boundingBox())!; return { x: b.x + b.width / 2, y: b.y + b.height / 2 }; };
// 颜色一律画进 1×1 canvas 读回字节：计算样式可能是 oklab / lab，alpha 合成也交给浏览器（flow-verification「颜色与对比度」）
const contrastOverWhite = (page: Page, sel: string) => page.evaluate((s) => {
  const el = document.querySelector(s) as HTMLElement;
  const cs = getComputedStyle(el);
  const c = document.createElement('canvas'); c.width = c.height = 1;
  const g = c.getContext('2d', { willReadFrequently: true })!;
  const paint = (fill: string, over: [number, number, number]) => { g.clearRect(0, 0, 1, 1); g.fillStyle = `rgb(${over.join(',')})`; g.fillRect(0, 0, 1, 1); g.fillStyle = fill; g.fillRect(0, 0, 1, 1); const d = g.getImageData(0, 0, 1, 1).data; return [d[0], d[1], d[2]] as [number, number, number]; };
  const bg = paint(cs.backgroundColor, [255, 255, 255]);
  const fg = paint(cs.color, bg);
  const lum = ([r, gg, b]: number[]) => { const f = (v: number) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }; return 0.2126 * f(r) + 0.7152 * f(gg) + 0.0722 * f(b); };
  const [a, b] = [lum(fg), lum(bg)].sort((x, y) => y - x);
  return { ratio: (a + 0.05) / (b + 0.05), bg, fg, text: el.innerText };
}, sel);

// ---------- 前置 ----------
const esc = seedProject('EscChain', '--device', 'mobile', '--screens', '3', '--no-shot');
const escPid = esc.projectId;
await addComponent(escPid, 'Bar', '<nav class="h-16 flex items-center justify-around bg-surface border-t border-outline-variant"><span>A</span><span>B</span></nav>', 0, 1000);
let escJob: string | null = null;
const cancels: string[] = [];
const openEsc = async () => {
  escJob = await ensureJob(escPid, escJob);
  cancels.length = 0;
  const page = await open(escPid);
  page.on('request', (r) => { if (r.method() === 'POST' && /\/v1\/jobs\/[^/]+\/cancel$/.test(new URL(r.url()).pathname)) cancels.push(r.url()); });
  await page.locator(`[data-testid="job-chip"][data-job-id="${escJob}"]`).waitFor({ timeout: 10000 });
  await blur(page);
  return page;
};

// ---------- TC-CORE-057 Esc 由近及远（canvas-1 / panels-1 / panels-5 / cross-15 / canvas-10） ----------
await step('TC-CORE-057', '1', async () => {
  const page = await openEsc();
  for (const [key, name] of [['Alt+s', 'screens'], ['Alt+t', 'agent'], ['Alt+d', 'design']] as const) {
    await blur(page);
    await page.keyboard.press(key);
    // 等面板真的画出来再按：URL 先于这一轮渲染更新，键位表在渲染时才换成新状态
    await eventually(async () => expect(panelParam(page) === name && (await page.locator('.canvas-shell').getAttribute('data-panel')) === 'open', `${key} 没开出 ${name} 面板`));
    await page.keyboard.press('Escape');
    await sleep(500);
    expect(cancels.length === 0, `${name} 面板开着时按 Esc 取消了在跑作业（${cancels.length} 次）`);
    expect(panelParam(page) === null && (await page.locator('.canvas-shell').getAttribute('data-panel')) === 'closed', `${name} 面板开着时按 Esc 面板没关（panel=${panelParam(page)}）`);
  }
  return '屏列表 / 本机 agent / 设计系统三块面板各按一次 Esc 即关，作业未被取消';
});

await step('TC-CORE-057', '2', async () => {
  const page = await openEsc();
  await page.keyboard.press('Alt+d');
  const md = page.locator('#ds-md');
  await md.waitFor({ timeout: 5000 });
  await md.click();
  await page.keyboard.type('草稿 42');
  await page.keyboard.press('Escape');
  await sleep(500);
  expect(cancels.length === 0, `面板文本框里按 Esc 取消了在跑作业（${cancels.length} 次）`);
  expect(!(await md.evaluate((el) => el === document.activeElement)), '文本框里按 Esc 没失焦');
  expect(panelParam(page) === 'design' && (await md.inputValue()).includes('草稿 42'), '文本框里按 Esc 关掉了面板或丢了草稿');
  await page.keyboard.press('Escape');
  await sleep(500);
  expect(panelParam(page) === null && cancels.length === 0, `第二下 Esc 应关面板且不取消作业（panel=${panelParam(page)}，取消 ${cancels.length} 次）`);
  return '第一下只失焦、草稿与面板都在；第二下关面板；作业一直在跑';
});

await step('TC-CORE-057', '3', async () => {
  const page = await openEsc();
  const hint = page.getByTestId('armed-hint');
  await page.keyboard.press('ControlOrMeta+e');
  await eventually(async () => expect(panelParam(page) === 'inspect' && (await hint.count()) === 1, '⌘E 没进待命态'));
  await page.keyboard.press('Escape');
  await sleep(500);
  expect(cancels.length === 0, `待命态按 Esc 取消了在跑作业（${cancels.length} 次）`);
  expect(panelParam(page) === null && (await hint.count()) === 0, '待命态按 Esc 没退出模式');
  // 模式开着、聚焦了一屏：第一下退出聚焦、模式留着；第二下才退出模式
  await page.keyboard.press('ControlOrMeta+e');
  // 等待命提示画出来再点：URL 先于这一轮渲染更新，卡片的按下处理在渲染时才知道模式开了
  await eventually(async () => expect(panelParam(page) === 'inspect' && (await hint.count()) === 1, '⌘E 没进待命态'));
  const c = await center(page, '[data-testid="screen-card"][data-route="/s1"]');
  await page.mouse.click(c.x, c.y);
  await eventually(async () => expect((await page.locator('.card.focused').count()) === 1, '待命态点一屏没进去'));
  await blur(page);
  await page.keyboard.press('Escape');
  await eventually(async () => expect((await page.locator('.card.focused').count()) === 0, '第一下 Esc 没退出聚焦'));
  expect(panelParam(page) === 'inspect', '退出聚焦时模式也被关了');
  await page.keyboard.press('Escape');
  await sleep(500);
  expect(panelParam(page) === null && cancels.length === 0, `第二下 Esc 应退出模式且不取消作业（panel=${panelParam(page)}，取消 ${cancels.length} 次）`);
  return '待命态 Esc 退出模式；聚焦时先退聚焦、再退模式；作业一直在跑';
});

await step('TC-CORE-057', '4', async () => {
  const page = await openEsc();
  const c = await center(page, '[data-testid="screen-card"][data-route="/s2"]');
  await page.mouse.click(c.x, c.y);
  await eventually(async () => expect((await page.locator('[data-testid="screen-card"].selected').count()) === 1 && (await page.getByTestId('target-chip').count()) === 1, '单击没选中一屏'));
  await page.keyboard.press('Escape');
  await sleep(500);
  expect(cancels.length === 0, `有选中时按 Esc 取消了在跑作业（${cancels.length} 次）`);
  expect((await page.locator('[data-testid="screen-card"].selected').count()) === 0, 'Esc 没清空画布选中');
  expect((await page.getByTestId('target-chip').count()) === 1, 'Esc 连目标标签一起清了');
  await page.keyboard.press('Escape');
  await eventually(async () => expect(cancels.length === 1 && (await apiJson<{ job: { status: string } }>(`/v1/jobs/${escJob}`)).body.job.status === 'cancelled', `什么都没开时 Esc 应取消最新作业（取消请求 ${cancels.length} 次）`), 8000);
  return '第一下清选中（目标标签留着），第二下才取消作业';
});

// ---------- TC-CORE-058 卡片标签、选中描边、指针与小地图（load-10 / canvas-2 / 3 / 7 / 8 / 9 / 14 / 15 / 17） ----------
const ptr = seedProject('Pointer', '--device', 'mobile', '--screens', '4', '--no-shot');
const ptrPid = ptr.projectId;
await addComponent(ptrPid, 'Header Bar', '<header class="h-14 flex items-center px-4 bg-surface border-b border-outline-variant"><span class="font-semibold">Header</span></header>', 0, 1000);
await addComponent(ptrPid, 'Tab Bar', '<nav class="h-16 grid grid-cols-3 bg-surface border-t border-outline-variant"><span class="grid place-items-center">A</span><span class="grid place-items-center">B</span><span class="grid place-items-center">C</span></nav>', 470, 1000);

await step('TC-CORE-058', '1', async () => {
  const page = await open(ptrPid, { view: { x: 400, y: 120, zoom: 1 } });
  await page.locator('[data-testid="component-card"][data-ready]').first().waitFor({ timeout: 20000 }).catch(() => {});
  const probe = (sel: string) => page.evaluate((s) => {
    const label = document.querySelector(`${s} .label`) as HTMLElement;
    const r = label.getBoundingClientRect();
    const hit = document.elementFromPoint(r.left + Math.min(20, r.width / 2), r.top + r.height / 2);
    return { text: label.innerText, hit: !!hit && label.contains(hit), rect: [r.left, r.top, r.width, r.height].map(Math.round), card: Math.round(label.parentElement!.getBoundingClientRect().top) };
  }, sel);
  const s = await probe('[data-testid="screen-card"][data-route="/s1"]');
  expect(s.hit, `屏卡标签「${s.text}」画不出来：标签 ${s.rect.join(',')}，卡顶 ${s.card}，该点命中的不是标签`);
  const page2 = await open(ptrPid, { view: { x: 400, y: -760, zoom: 1 } });
  await page2.locator('[data-testid="component-card"][data-ready]').first().waitFor({ timeout: 20000 }).catch(() => {});
  const c = await page2.evaluate((s) => {
    const label = document.querySelector(`${s} .label`) as HTMLElement;
    const r = label.getBoundingClientRect();
    const hit = document.elementFromPoint(r.left + Math.min(20, r.width / 2), r.top + r.height / 2);
    return { text: label.innerText, hit: !!hit && label.contains(hit), rect: [r.left, r.top, r.width, r.height].map(Math.round), card: Math.round(label.parentElement!.getBoundingClientRect().top) };
  }, '[data-testid="component-card"][data-name="Header Bar"]');
  expect(c.hit, `组件卡标签「${c.text}」画不出来：标签 ${c.rect.join(',')}，卡顶 ${c.card}`);
  expect(c.text.includes('用于 0 屏'), `组件卡标签文字不对：${c.text}`);
  return `屏卡「${s.text}」与组件卡「${c.text}」的标签都在画面上（elementFromPoint 命中标签）`;
});

await step('TC-CORE-058', '2', async () => {
  const page = await open(ptrPid, { view: { x: 200, y: 60, zoom: 0.6 } });
  const patches: string[] = [];
  page.on('request', (r) => { if (r.method() === 'PATCH') patches.push(r.url()); });
  const before = { world: await world(page), card: await card(page, '/s2').evaluate((el) => (el as HTMLElement).style.transform) };
  const c = await center(page, '[data-testid="screen-card"][data-route="/s2"]');
  await blur(page);
  await page.mouse.move(c.x, c.y);
  await page.keyboard.down('Space');
  await page.mouse.down();
  for (let i = 1; i <= 10; i++) await page.mouse.move(c.x + 10 * i, c.y + 6 * i);
  await page.mouse.up();
  await page.keyboard.up('Space');
  await sleep(600);
  const after = { world: await world(page), card: await card(page, '/s2').evaluate((el) => (el as HTMLElement).style.transform) };
  expect(after.card === before.card, `空格拖拽从卡片起手把卡片拖走了：${before.card} → ${after.card}`);
  expect(patches.length === 0, `空格拖拽写了库：${patches.join(' ')}`);
  expect(Math.abs(after.world.x - before.world.x - 100) <= 3 && Math.abs(after.world.y - before.world.y - 60) <= 3, `空格拖拽没平移画布：${JSON.stringify(before.world)} → ${JSON.stringify(after.world)}`);
  return `世界层平移 (${Math.round(after.world.x - before.world.x)}, ${Math.round(after.world.y - before.world.y)})，卡片不动、没有 PATCH`;
});

await step('TC-CORE-058', '3', async () => {
  const page = await open(ptrPid, { view: { x: 600, y: 300, zoom: 0.1 } });
  await page.keyboard.press('ControlOrMeta+a');
  await sleep(600);
  const w = await world(page);
  const widths = await page.locator('[data-testid="screen-card"].selected').evaluateAll((els) => els.map((e) => parseFloat(getComputedStyle(e).outlineWidth)));
  expect(widths.length === 4, `⌘A 后应选中 4 屏，实际 ${widths.length}`);
  const px = widths.map((x) => x * w.zoom);
  expect(px.every((v) => v >= 1.5 && v <= 3), `10% 缩放下选中描边的屏幕宽度 ${px.map((v) => v.toFixed(2)).join(' / ')} px（应约 2 px）`);
  return `缩放 ${w.zoom} 下选中描边屏幕宽 ${px[0].toFixed(2)} px`;
});

await step('TC-CORE-058', '4', async () => {
  const page = await open(ptrPid, { view: { x: 420, y: 20, zoom: 0.5 } });
  await page.keyboard.press('ControlOrMeta+e');
  await page.getByTestId('armed-hint').waitFor({ timeout: 3000 });
  const r = await contrastOverWhite(page, '[data-testid="armed-hint"]');
  expect(r.ratio >= 4.5, `待命提示压在白卡上对比度 ${r.ratio.toFixed(2)}:1（字 ${r.fg}，底 ${r.bg}）`);
  expect(r.text.includes('Esc'), `待命提示没写 Esc 退出：${r.text}`);
  return `对比度 ${r.ratio.toFixed(1)}:1，文案「${r.text}」`;
});

await step('TC-CORE-058', '5', async () => {
  const page = await open(ptrPid, { view: { x: 400, y: -780, zoom: 1 } });
  const comp = page.locator('[data-testid="component-card"][data-name="Tab Bar"]');
  await page.locator('[data-testid="component-card"][data-name="Tab Bar"][data-ready]').waitFor({ timeout: 20000 });
  await comp.locator('.gesture').dblclick();
  await eventually(async () => expect((await page.locator('.comp.focused').count()) === 1, '双击组件卡没进交互态'));
  await cameraSettled(page);
  const f = (await comp.boundingBox())!;
  const start = { x: f.x - 150, y: f.y + f.height + 200 };
  const target = { x: f.x + f.width / 2, y: f.y + f.height / 2 };
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  for (let i = 1; i <= 20; i++) await page.mouse.move(start.x + ((target.x - start.x) * i) / 20, start.y + ((target.y - start.y) * i) / 20);
  await sleep(200);
  const m = await page.getByTestId('marquee').boundingBox();
  const want = [Math.min(start.x, target.x), Math.min(start.y, target.y), Math.max(start.x, target.x), Math.max(start.y, target.y)];
  const got = m ? [m.x, m.y, m.x + m.width, m.y + m.height] : null;
  expect(!!got && got.every((v, i) => Math.abs(v - want[i]) <= 4), `拖进组件 iframe 后选框没跟手：选框 ${got ? got.map(Math.round).join(',') : '无'}，应为 ${want.map(Math.round).join(',')}`);
  await page.mouse.up();
  await sleep(300);
  expect((await page.getByTestId('marquee').count()) === 0, '在 iframe 上松手后选框残留');
  expect((await page.locator('[data-testid="component-card"][data-name="Tab Bar"].selected').count()) === 1, '选框拖过的组件卡没被选中');
  return '选框拖进交互态组件卡的 iframe 仍跟手，在 iframe 上松手即结算、选中该组件';
});

await step('TC-CORE-058', '6', async () => {
  const page = await open(ptrPid, { view: { x: 400, y: -780, zoom: 1 } });
  const comp = page.locator('[data-testid="component-card"][data-name="Tab Bar"]');
  await page.locator('[data-testid="component-card"][data-name="Tab Bar"][data-ready]').waitFor({ timeout: 20000 });
  await comp.locator('.gesture').dblclick();
  await eventually(async () => expect((await page.locator('.comp.focused').count()) === 1, '双击组件卡没进交互态'));
  await cameraSettled(page);
  const c = await center(page, '[data-testid="component-card"][data-name="Tab Bar"]');
  await page.mouse.move(c.x, c.y);
  const w0 = await world(page);
  await page.keyboard.down('Control');
  for (let i = 0; i < 5; i++) { await page.mouse.wheel(0, -40); await sleep(30); }
  await page.keyboard.up('Control');
  await sleep(500);
  const w1 = await world(page);
  expect(w1.zoom > w0.zoom * 1.05, `交互态组件卡上捏合没缩放画布：${w0.zoom} → ${w1.zoom}`);
  return `捏合缩放 ${w0.zoom.toFixed(3)} → ${w1.zoom.toFixed(3)}`;
});

await step('TC-CORE-058', '7', async () => {
  const page = await open(ptrPid, { view: { x: 400, y: -780, zoom: 1 } });
  const comp = page.locator('[data-testid="component-card"][data-name="Tab Bar"]');
  await page.locator('[data-testid="component-card"][data-name="Tab Bar"][data-ready]').waitFor({ timeout: 20000 });
  await comp.locator('.gesture').dblclick();
  await eventually(async () => expect((await page.locator('.comp.focused').count()) === 1, '双击组件卡没进交互态'));
  await cameraSettled(page);
  const c = await center(page, '[data-testid="component-card"][data-name="Tab Bar"]');
  await page.mouse.move(c.x, c.y);
  const w1 = await world(page);
  for (let i = 0; i < 4; i++) { await page.mouse.wheel(0, 60); await sleep(30); }
  await sleep(500);
  const w2 = await world(page);
  expect(w2.y < w1.y - 20, `交互态组件卡上滚轮没平移画布：y ${w1.y} → ${w2.y}`);
  return `滚轮平移 y ${Math.round(w1.y)} → ${Math.round(w2.y)}`;
});

await step('TC-CORE-058', '8', async () => {
  const page = await open(ptrPid, { view: { x: 700, y: 380, zoom: 0.1 } });
  const mm = page.getByTestId('minimap');
  await mm.waitFor({ timeout: 3000 });
  await sleep(300);
  const frame = async () => (await mm.getAttribute('data-view'))!.split(' ').map(Number);
  const box = (await mm.boundingBox())!;
  const [fx, fy, fw, fh] = await frame();
  const g = { x: box.x + fx + fw / 2, y: box.y + fy + fh / 2 };
  await page.mouse.move(g.x, g.y);
  await page.mouse.down();
  const seen: number[][] = [];
  for (let i = 1; i <= 15; i++) { await page.mouse.move(g.x + 20 * i, g.y + 12 * i); await sleep(20); seen.push(await frame()); }
  await sleep(100);
  const last = await frame();
  await page.mouse.up();
  await sleep(400);
  const after = await frame();
  const out = seen.filter(([x, y, w, h]) => x < -0.5 || y < -0.5 || x + w > 176.5 || y + h > 112.5);
  expect(out.length === 0, `拖动中视口框跑出小地图 ${out.length} 次，如 ${out[0]?.map((n) => n.toFixed(1)).join(' ')}`);
  expect(after.every((v, i) => Math.abs(v - last[i]) <= 0.6), `松手后视口框跳了：${last.map((n) => n.toFixed(1)).join(' ')} → ${after.map((n) => n.toFixed(1)).join(' ')}`);
  return `拖动中框始终在小地图内，松手前后 ${last.map((n) => n.toFixed(1)).join(' ')}`;
});

await step('TC-CORE-058', '9', async () => {
  const page = await open(ptrPid, { view: { x: 400, y: 120, zoom: 0.4 } });
  await blur(page);
  await page.keyboard.press('ControlOrMeta+a');
  await sleep(400);
  const s = await page.locator('[data-testid="screen-card"].selected').count();
  const c = await page.locator('[data-testid="component-card"].selected').count();
  expect(s === 4 && c === 2, `⌘A 应选中 4 屏 + 2 个组件卡，实际 ${s} 屏 + ${c} 个组件`);
  return '⌘A 选中 4 屏 + 2 个组件卡';
});

await step('TC-CORE-058', '10', async () => {
  // 拖卡片拖过交互态组件卡的 iframe（与第 5 步同一类：指针进跨源 iframe 后父页收不到事件）
  const page = await open(ptrPid, { view: { x: 400, y: -780, zoom: 1 } });
  const tab = page.locator('[data-testid="component-card"][data-name="Tab Bar"]');
  const head = page.locator('[data-testid="component-card"][data-name="Header Bar"]');
  await page.locator('[data-testid="component-card"][data-name="Tab Bar"][data-ready]').waitFor({ timeout: 20000 });
  await tab.locator('.gesture').dblclick();
  await eventually(async () => expect((await page.locator('.comp.focused').count()) === 1, '双击组件卡没进交互态'));
  await cameraSettled(page);
  const t = (await tab.boundingBox())!; const h = (await head.boundingBox())!;
  const from = { x: h.x + 40, y: h.y + h.height / 2 };
  const to = { x: t.x + t.width / 2, y: t.y + t.height / 2 };
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  for (let i = 1; i <= 20; i++) await page.mouse.move(from.x + ((to.x - from.x) * i) / 20, from.y + ((to.y - from.y) * i) / 20);
  await sleep(200);
  const hb = (await head.boundingBox())!;
  await page.mouse.up();
  expect(Math.abs(hb.x - (h.x + to.x - from.x)) <= 4 && Math.abs(hb.y - (h.y + to.y - from.y)) <= 4, `拖卡片拖进组件 iframe 后卡片没跟手：卡片在 ${Math.round(hb.x)},${Math.round(hb.y)}，应在 ${Math.round(h.x + to.x - from.x)},${Math.round(h.y + to.y - from.y)}`);
  await page.keyboard.press('ControlOrMeta+z');
  return '拖卡片拖过交互态组件卡的 iframe 照样跟手（随后 ⌘Z 撤回）';
});

await step('TC-CORE-058', '11', async () => {
  // 拖过视口框、松手后落地一屏（卡片变化）：小地图按含新屏的外接框重算，不沿用拖动时冻结的那个
  const page = await open(ptrPid, { view: { x: 400, y: 120, zoom: 1 } });
  const mm = page.getByTestId('minimap');
  await mm.waitFor({ timeout: 3000 });
  await sleep(300);
  const frame = async (m = mm) => (await m.getAttribute('data-view'))!.split(' ').map(Number);
  const fmt = (f: number[]) => f.map((n) => n.toFixed(1)).join(' ');
  const box = (await mm.boundingBox())!;
  const [fx, fy, fw, fh] = await frame();
  const g = { x: box.x + fx + fw / 2, y: box.y + fy + fh / 2 };
  await page.mouse.move(g.x, g.y);
  await page.mouse.down();
  for (let i = 1; i <= 5; i++) await page.mouse.move(g.x + 2 * i, g.y + i);
  await page.mouse.up();
  await sleep(300);
  const cam = await world(page);
  const released = await frame();
  const mcp = await connectMcp();
  const created = await callTool(mcp, 'quilt.create_screen', { projectId: ptrPid, name: 'Landed', route: '/landed', html: '<main class="min-h-dvh bg-background p-6"><h1 class="text-lg font-semibold text-on-background">Landed</h1></main>' });
  await mcp.close();
  expect(!created.isError, `create_screen 出错：${created.text.slice(0, 200)}`);
  const sid = (created.json as { screenId: string }).screenId;
  try {
    await eventually(async () => expect((await mm.getAttribute('data-screens')) === '5', '新屏没落到画布上'), 10000);
    await sleep(300);
    const landed = await frame();
    const fresh = await open(ptrPid, { view: cam });
    const mm2 = fresh.getByTestId('minimap');
    await eventually(async () => expect((await mm2.getAttribute('data-screens')) === '5', '新开页面没有新屏'), 10000);
    await sleep(300);
    const want = await frame(mm2);
    expect(landed.every((v, i) => Math.abs(v - want[i]) <= 0.6), `新屏落地后小地图没重算外接框：松手时 ${fmt(released)}，落地后 ${fmt(landed)}，同一镜头新开页面是 ${fmt(want)}`);
    return `落地后视口框 ${fmt(released)} → ${fmt(landed)}，与同一镜头新开页面一致`;
  } finally { await apiJson(`/v1/screens/${sid}`, { method: 'DELETE' }); }
});

await step('TC-CORE-058', '12', async () => {
  // 框选拖到一半按下空格（视口的 className 随之重写）再拖进 iframe：选框照样跟手
  const page = await open(ptrPid, { view: { x: 400, y: -780, zoom: 1 } });
  const comp = page.locator('[data-testid="component-card"][data-name="Tab Bar"]');
  await page.locator('[data-testid="component-card"][data-name="Tab Bar"][data-ready]').waitFor({ timeout: 20000 });
  await comp.locator('.gesture').dblclick();
  await eventually(async () => expect((await page.locator('.comp.focused').count()) === 1, '双击组件卡没进交互态'));
  await cameraSettled(page);
  await blur(page);
  const f = (await comp.boundingBox())!;
  const start = { x: f.x - 150, y: f.y + f.height + 200 };
  const target = { x: f.x + f.width / 2, y: f.y + f.height / 2 };
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  for (let i = 1; i <= 20; i++) {
    await page.mouse.move(start.x + ((target.x - start.x) * i) / 20, start.y + ((target.y - start.y) * i) / 20);
    if (i === 10) { await page.keyboard.down('Space'); await sleep(100); }
  }
  await sleep(200);
  const m = await page.getByTestId('marquee').boundingBox();
  await page.mouse.up();
  await page.keyboard.up('Space');
  const want = [Math.min(start.x, target.x), Math.min(start.y, target.y), Math.max(start.x, target.x), Math.max(start.y, target.y)];
  const got = m ? [m.x, m.y, m.x + m.width, m.y + m.height] : null;
  expect(!!got && got.every((v, i) => Math.abs(v - want[i]) <= 4), `中途按空格后拖进 iframe，选框没跟手：选框 ${got ? got.map(Math.round).join(',') : '无'}，应为 ${want.map(Math.round).join(',')}`);
  await sleep(300);
  expect((await page.getByTestId('marquee').count()) === 0, '在 iframe 上松手后选框残留');
  return '框选中途按空格再拖进 iframe，选框仍跟手、松手即结算';
});

// 13 缩放速度（v1.31）：每个事件按 2^(−deltaY × 0.01)，一次最多 ±25%，绕指针
await step('TC-CORE-058', '13', async () => {
  const page = await open(ptrPid, { view: { x: 200, y: 100, zoom: 0.5 } });
  const box = (await page.locator('[data-testid="canvas"]').boundingBox())!;
  const px = box.x + box.width / 2; const py = box.y + box.height / 2;
  await page.mouse.move(px, py);
  const wheel = async (dy: number) => { await page.keyboard.down('Control'); await page.mouse.wheel(0, dy); await page.keyboard.up('Control'); await sleep(300); return world(page); };
  const w0 = await world(page);
  const w1 = await wheel(-20);
  const w2 = await wheel(-300);
  const r1 = w1.zoom / w0.zoom; const r2 = w2.zoom / w1.zoom;
  expect(Math.abs(r1 - Math.pow(2, 0.2)) < 0.012, `deltaY −20 一次应缩放 2^0.2 ≈ 1.149 倍：${r1.toFixed(4)}`);
  expect(Math.abs(r2 - 1.25) < 0.0125, `deltaY −300 一次应只放大 25%：${r2.toFixed(4)}`);
  // 指针下的世界点不动
  const at = (w: { x: number; y: number; zoom: number }) => ({ x: (px - box.x - w.x) / w.zoom, y: (py - box.y - w.y) / w.zoom });
  const a0 = at(w0); const a2 = at(w2);
  expect(Math.abs(a0.x - a2.x) < 1 && Math.abs(a0.y - a2.y) < 1, `指针下的世界点动了：${JSON.stringify(a0)} → ${JSON.stringify(a2)}`);
  return `缩放 ${w0.zoom.toFixed(3)} → ${w1.zoom.toFixed(3)}（×${r1.toFixed(3)}）→ ${w2.zoom.toFixed(3)}（×${r2.toFixed(3)}）`;
});

// ---------- TC-CORE-059 键盘、工具栏几何、iframe 里的 ⌥ 快捷键、减少动态效果（canvas-6 / 12 / 13、cross-12 / 13 / 17） ----------
const keys = seedProject('Keys', '--device', 'mobile', '--screens', '4', '--no-shot');
const keysPid = keys.projectId;
const activeInfo = (page: Page) => page.evaluate(() => {
  const a = document.activeElement as HTMLElement | null;
  const cardEl = a?.closest('[data-testid="screen-card"]') as HTMLElement | null;
  return { tag: a?.tagName ?? '', testid: a?.getAttribute('data-testid') ?? '', label: a?.getAttribute('aria-label') ?? '', route: cardEl?.dataset.route ?? null };
});

await step('TC-CORE-059', '1', async () => {
  const page = await open(keysPid, { view: { x: 3000, y: 2400, zoom: 0.5 } });
  await blur(page);
  await page.keyboard.press('Tab');
  const first = await activeInfo(page);
  expect(first.testid === 'project-switcher', `第一个 Tab 停靠点是 ${first.tag} ${first.label || first.testid}，不是项目切换器`);
  let sg = false;
  for (let i = 0; i < 8 && !sg; i++) { await page.keyboard.press('Tab'); sg = (await activeInfo(page)).label === '风格指南'; }
  expect(sg, '8 次 Tab 内没走到风格指南卡');
  await sleep(500);
  const st = await page.evaluate(() => {
    const el = document.activeElement as HTMLElement;
    const r = el.getBoundingClientRect(); const cs = getComputedStyle(el);
    return { inView: r.right > 0 && r.left < innerWidth && r.bottom > 0 && r.top < innerHeight, color: cs.outlineColor, style: cs.outlineStyle, width: parseFloat(cs.outlineWidth) };
  });
  expect(st.inView, '风格指南卡获焦时在视口外');
  expect(st.style !== 'none' && st.width > 0 && !/rgba\(0, 0, 0, 0\)|transparent/.test(st.color), `风格指南卡获焦时没有可见焦点环：${st.style} ${st.width} ${st.color}`);
  return `Tab 序：项目切换器 → … → 风格指南卡（获焦时进视口，焦点环 ${st.color}）`;
});

await step('TC-CORE-059', '2', async () => {
  const page = await open(keysPid, { view: { x: 200, y: 80, zoom: 0.5 } });
  await blur(page);
  let onCard = false;
  for (let i = 0; i < 10 && !onCard; i++) { await page.keyboard.press('Tab'); onCard = !!(await activeInfo(page)).route; }
  expect(onCard, '10 次 Tab 内走不到任何一张屏卡');
  const a = await activeInfo(page);
  expect(a.route === '/s1', `卡片停靠点应是阅读顺序第一张 /s1，实际 ${a.route}`);
  await page.keyboard.press('ArrowRight');
  const b = await activeInfo(page);
  expect(b.route === '/s2', `→ 应移到 /s2，实际 ${b.route}`);
  await page.keyboard.press('Space');
  await eventually(async () => expect((await page.locator('[data-testid="screen-card"].selected').count()) === 1 && (await card(page, '/s2').getAttribute('class'))!.includes('selected'), '空格没选中 /s2'));
  await page.keyboard.press('Enter');
  await eventually(async () => expect((await page.locator('.card.focused[data-route="/s2"]').count()) === 1, 'Enter 没进入 /s2 的交互'));
  await page.locator('.card.focused .badge', { hasText: '交互中' }).waitFor({ timeout: 30000 });
  await eventually(async () => expect((await activeInfo(page)).tag === 'IFRAME', '进入交互后焦点没移进 iframe'), 3000);
  await page.keyboard.press('Escape');
  await eventually(async () => expect((await page.locator('.card.focused').count()) === 0, 'iframe 里按 Esc 没退出交互'));
  await eventually(async () => expect((await activeInfo(page)).route === '/s2', `退出后焦点没回到 /s2 卡片：${JSON.stringify(await activeInfo(page))}`), 3000);
  // 画布外的 Enter：⌘K 选中一屏，再按 Enter 进去
  await blur(page);
  await page.keyboard.press('ControlOrMeta+k');
  await page.getByTestId('finder-input').fill('s3');
  await page.keyboard.press('Enter');
  await eventually(async () => expect((await card(page, '/s3').getAttribute('class'))!.includes('selected'), '⌘K 没选中 /s3'));
  await sleep(400);
  await page.keyboard.press('Enter');
  await eventually(async () => expect((await page.locator('.card.focused[data-route="/s3"]').count()) === 1, '选中一屏后按 Enter 没进入交互'));
  return 'Tab 到卡片（/s1）→ → 到 /s2 → 空格选中 → Enter 进交互、焦点进 iframe → Esc 退出、焦点回卡片；⌘K 选中 /s3 后 Enter 进入';
});

await step('TC-CORE-059', '3', async () => {
  const page = await open(keysPid, { view: { x: 200, y: 80, zoom: 0.5 } });
  const tools = ['适配视图', '选择元素', '设计系统', '本机 agent'];
  const tops = async () => Object.fromEntries(await Promise.all(tools.map(async (n) => [n, Math.round((await page.getByRole('toolbar', { name: '画布工具' }).getByRole('button', { name: n, exact: true }).boundingBox())!.y)])));
  const idle = await tops();
  const c = await center(page, '[data-testid="screen-card"][data-route="/s1"]');
  await page.mouse.click(c.x, c.y);
  await eventually(async () => expect((await page.locator('[data-testid="screen-card"].selected').count()) === 1, '单击没选中'));
  const sel = await tops();
  const shifted = tools.filter((n) => Math.abs(sel[n] - idle[n]) > 1);
  expect(shifted.length === 0, `选中一屏后基础工具移位：${shifted.map((n) => `${n} ${idle[n]}→${sel[n]}`).join('；')}`);
  const enter = page.getByRole('toolbar', { name: '画布工具' }).getByRole('button', { name: '进入交互', exact: true });
  expect((await enter.count()) === 1, '恰好选中一屏时工具栏没有「进入交互」');
  const eb = (await enter.boundingBox())!;
  const at = { x: eb.x + eb.width / 2, y: eb.y + eb.height / 2 };
  await page.mouse.click(at.x, at.y);
  await eventually(async () => expect((await page.locator('.card.focused[data-route="/s1"]').count()) === 1, '点「进入交互」没进去'));
  await sleep(400);
  const foc = await tops();
  const under = () => page.evaluate(({ x, y }) => (document.elementFromPoint(x, y)?.closest('button') as HTMLElement | null)?.getAttribute('aria-label') ?? '', at);
  expect((await under()) === '退出交互', `「进入交互」那一格进去之后是「${await under()}」，应是「退出交互」`);
  await page.mouse.click(at.x, at.y);
  await eventually(async () => expect((await page.locator('.card.focused').count()) === 0, '点「退出交互」没退出'));
  await sleep(400);
  const back = await tops();
  const u2 = await under();
  const focusLabel = (await activeInfo(page)).label;
  const moved = tools.filter((n) => [sel[n], foc[n], back[n]].some((v) => Math.abs(v - idle[n]) > 1));
  expect(moved.length === 0, `基础工具随选中 / 聚焦移位：${moved.map((n) => `${n} ${idle[n]}→${sel[n]}→${foc[n]}→${back[n]}`).join('；')}`);
  expect(u2 === '进入交互', `退出后指针下的工具是「${u2}」，应回到「进入交互」`);
  expect(focusLabel === '进入交互', `退出后焦点在「${focusLabel || 'body'}」，应留在这一格`);
  return `基础工具 4 个在空闲 / 选中 / 聚焦 / 退出后纵坐标不变（适配视图 ${idle['适配视图']}）；同一格 进入交互 ↔ 退出交互，焦点留在这一格`;
});

await step('TC-CORE-059', '4', async () => {
  const page = await open(keysPid, { view: { x: 200, y: 80, zoom: 0.5 } });
  await card(page, '/s1').locator('.gesture').dblclick();
  await page.locator('.card.focused .badge', { hasText: '交互中' }).waitFor({ timeout: 30000 });
  const fl = page.frameLocator('.card.focused iframe');
  await fl.locator('h1').first().click();
  expect((await activeInfo(page)).tag === 'IFRAME', '点屏里之后焦点不在 iframe');
  await page.keyboard.press('Alt+s');
  await eventually(() => expect(panelParam(page) === 'screens', `焦点在 iframe 里按 ⌥S 没开屏列表（panel=${panelParam(page)}）`), 3000);
  await page.keyboard.press('Alt+s');
  await sleep(300);
  await card(page, '/s2').locator('.gesture').dblclick();
  await page.locator('.card.focused .badge', { hasText: '交互中' }).waitFor({ timeout: 30000 });
  await page.frameLocator('.card.focused iframe').locator('h1').first().click();
  await page.keyboard.press('Alt+d');
  await eventually(() => expect(panelParam(page) === 'design', `焦点在 iframe 里按 ⌥D 没开设计系统（panel=${panelParam(page)}）`), 3000);
  return '焦点在预览 iframe 里 ⌥S 开屏列表、⌥D 开设计系统';
});

await step('TC-CORE-059', '5', async () => {
  const page = await open(keysPid, { view: { x: 900, y: 500, zoom: 1.2 }, reduced: true });
  // 记下世界层 transform 的每一次写入（MutationObserver，不靠 rAF 采样——负载高时 rAF 会漏帧）
  const sample = async (act: () => Promise<void>) => {
    await page.evaluate(() => {
      const w = window as unknown as { __t: string[]; __mo?: MutationObserver };
      const world = document.querySelector('.world') as HTMLElement;
      w.__t = [world.style.transform];
      w.__mo?.disconnect();
      w.__mo = new MutationObserver(() => { if (w.__t[w.__t.length - 1] !== world.style.transform) w.__t.push(world.style.transform); });
      w.__mo.observe(world, { attributes: true, attributeFilter: ['style'] });
    });
    await act();
    await sleep(700);
    return page.evaluate(() => (window as unknown as { __t: string[] }).__t);
  };
  await blur(page);
  const fit = await sample(() => page.keyboard.press('KeyF'));
  expect(fit.length === 2, fit.length < 2 ? '按 F 镜头没动' : `减少动态效果下按 F 镜头经过 ${fit.length - 2} 个中间值（应一步到位）`);
  const jump = await sample(async () => {
    await page.keyboard.press('ControlOrMeta+k');
    await page.getByTestId('finder-input').fill('s4');
    await eventually(async () => expect((await page.getByTestId('finder-row').count()) === 1, '找屏列表没筛到 /s4'));
    await page.keyboard.press('Enter');
  });
  expect(jump.length === 2, jump.length < 2 ? '⌘K 跳屏镜头没动' : `减少动态效果下 ⌘K 跳屏镜头经过 ${jump.length - 2} 个中间值`);
  return `适配视图与 ⌘K 跳屏都一步到位（${fit[1]}）`;
});

// ---------- TC-CORE-079 小地图拖完视口框之后的镜头变化不跳（canvas-15 残留，v0.83） ----------
// 视口框在小地图里该挪多少：屏幕上平移 d px，框挪 d × 框宽 / 画布视口宽（框宽就是视口宽按小地图比例换算的结果）
const miniFrame = async (page: Page) => (await page.getByTestId('minimap').getAttribute('data-view'))!.split(' ').map(Number);
const fmtFrame = (f: number[]) => f.map((n) => n.toFixed(1)).join(' ');
const dragFrame = async (page: Page, dx: number, dy: number, steps: number) => {
  const box = (await page.getByTestId('minimap').boundingBox())!;
  const [fx, fy, fw, fh] = await miniFrame(page);
  const g = { x: box.x + fx + fw / 2, y: box.y + fy + fh / 2 };
  await page.mouse.move(g.x, g.y);
  await page.mouse.down();
  for (let i = 1; i <= steps; i++) await page.mouse.move(g.x + (dx * i) / steps, g.y + (dy * i) / steps);
  await page.mouse.up();
  await sleep(300);
};

await step('TC-CORE-079', '1', async () => {
  // 拖完视口框、松手，再滚一下滚轮：框只按镜头的位移挪，不重新缩放、不跳
  const page = await open(ptrPid, { view: { x: 400, y: 120, zoom: 1 } });
  await page.getByTestId('minimap').waitFor({ timeout: 3000 });
  await sleep(300);
  await dragFrame(page, 24, 12, 6);
  const released = await miniFrame(page);
  const vb = (await page.getByTestId('canvas').boundingBox())!;
  await page.mouse.move(vb.x + vb.width / 2, vb.y + vb.height / 2);
  const w0 = await world(page);
  await page.mouse.wheel(0, 40);
  await sleep(400);
  const w1 = await world(page);
  const after = await miniFrame(page);
  const k = released[2] / vb.width;
  const want = [released[0] - (w1.x - w0.x) * k, released[1] - (w1.y - w0.y) * k, released[2], released[3]];
  expect(Math.abs(w1.y - w0.y) > 5, `滚轮没平移画布：${w0.y} → ${w1.y}`);
  expect(after.every((v, i) => Math.abs(v - want[i]) <= 1), `拖完视口框后第一次镜头变化，框跳了：松手 ${fmtFrame(released)}，镜头平移 ${(w1.y - w0.y).toFixed(0)} px 后 ${fmtFrame(after)}，应为 ${fmtFrame(want)}`);
  return `松手 ${fmtFrame(released)} → 平移 ${(w1.y - w0.y).toFixed(0)} px 后 ${fmtFrame(after)}（应为 ${fmtFrame(want)}）`;
});

await step('TC-CORE-079', '2', async () => {
  // 拖完之后一直往外平移：视口框到了小地图边上，外接框逐帧向外扩，每一步只挪「镜头位移」那么多，框始终在小地图里
  const page = await open(ptrPid, { view: { x: 400, y: 120, zoom: 1 } });
  await page.getByTestId('minimap').waitFor({ timeout: 3000 });
  await sleep(300);
  await dragFrame(page, 30, 16, 6);
  const vb = (await page.getByTestId('canvas').boundingBox())!;
  await page.mouse.move(vb.x + vb.width / 2, vb.y + vb.height / 2);
  let prev = await miniFrame(page);
  const bad: string[] = [];
  for (let i = 0; i < 24; i++) {
    const w0 = await world(page);
    await page.mouse.wheel(0, 200);
    await sleep(120);
    const w1 = await world(page);
    const f = await miniFrame(page);
    // 框在扩张的外接框里贴边时，位置随比例一起收；单步位移不超过镜头位移按上一步比例换算 + 2 px
    const allow = Math.abs(w1.y - w0.y) * (prev[2] / vb.width) + 2;
    const moved = Math.max(Math.abs(f[0] - prev[0]), Math.abs(f[1] - prev[1]));
    if (moved > allow) bad.push(`第 ${i + 1} 步框挪了 ${moved.toFixed(1)} px（镜头 ${(w1.y - w0.y).toFixed(0)} px，上限 ${allow.toFixed(1)}）：${fmtFrame(prev)} → ${fmtFrame(f)}`);
    if (f[0] < -0.5 || f[1] < -0.5 || f[0] + f[2] > 176.5 || f[1] + f[3] > 112.5) bad.push(`第 ${i + 1} 步框出了小地图：${fmtFrame(f)}`);
    prev = f;
  }
  expect(bad.length === 0, bad.slice(0, 3).join('；'));
  return `连续向外平移 24 步，每步框的位移都不超过镜头位移换算值 + 2 px、始终在小地图内，末了 ${fmtFrame(prev)}`;
});

await step('TC-CORE-079', '3', async () => {
  // 拖完之后来一次与卡片几何无关的整体重取（别处改了项目名 → 项目事件）：框不动
  const page = await open(ptrPid, { view: { x: 400, y: 120, zoom: 1 } });
  await page.getByTestId('minimap').waitFor({ timeout: 3000 });
  await sleep(300);
  await dragFrame(page, 24, 12, 6);
  const released = await miniFrame(page);
  const name = `Pointer ${Date.now() % 1000}`;
  const refetched = page.waitForResponse((r) => r.request().method() === 'GET' && new URL(r.url()).pathname === `/v1/projects/${ptrPid}`, { timeout: 10000 });
  await apiJson(`/v1/projects/${ptrPid}`, { method: 'PATCH', body: JSON.stringify({ name }) });
  await refetched;
  await sleep(500);
  const after = await miniFrame(page);
  await apiJson(`/v1/projects/${ptrPid}`, { method: 'PATCH', body: JSON.stringify({ name: 'Pointer' }) });
  expect(after.every((v, i) => Math.abs(v - released[i]) <= 0.6), `拖完视口框后一次与卡片无关的重取让框跳了：${fmtFrame(released)} → ${fmtFrame(after)}`);
  return `重取详情前后框都是 ${fmtFrame(after)}`;
});

// ---------- TC-CORE-097 外观三选一（v1.08，REQ-CORE-039）：切换即时生效、记在本机、跟随系统；画布标记与 canvas 颜色跟着换 ----------
// 颜色取 brand/ 的值（v1.15）：画布底浅 #EAEAEF / 深 #0A0A0B，标记色浅 #0071E3 / 深 #0A84FF（链去的连线与小地图的视口框都用它；连线只在交互时画，v1.29）
const THEME = {
  light: { canvas: 'rgb(234, 234, 239)', mark: 'rgb(0, 113, 227)', markRgb: [0, 113, 227] },
  dark: { canvas: 'rgb(10, 10, 11)', mark: 'rgb(10, 132, 255)', markRgb: [10, 132, 255] },
} as const;
const themePid = seedProject('Theme', '--device', 'mobile', '--screens', '3').projectId;
const shell = (page: Page) => page.evaluate(() => ({
  theme: document.documentElement.getAttribute('data-theme'), stored: localStorage.getItem('quilt:theme'),
  canvas: getComputedStyle(document.querySelector('.viewport')!).backgroundColor,
  card: getComputedStyle(document.querySelector('[data-testid="screen-card"]')!).backgroundColor,
}));
// 画在 <canvas> 上的颜色：数离目标色很近的像素（连线、小地图的视口框）。容差 12：深浅两套标记色都是蓝、通道和只差 57，
// 抗锯齿边混出来的颜色离另一套标记色只有 15 左右，容差放宽就会被数成另一套
const inkOn = (page: Page, sel: string, rgb: readonly number[]) => page.evaluate(([s, c]) => {
  const el = document.querySelector(s) as HTMLCanvasElement | null; if (!el) return -1;
  const d = el.getContext('2d')!.getImageData(0, 0, el.width, el.height).data; let n = 0;
  for (let i = 0; i < d.length; i += 4) if (d[i + 3] > 200 && Math.abs(d[i] - c[0]) + Math.abs(d[i + 1] - c[1]) + Math.abs(d[i + 2] - c[2]) < 12) n++;
  return n;
}, [sel, rgb] as const);

await step('TC-CORE-097', '1', async () => {
  // 系统浅色、没选过：不写 data-theme，外壳是浅色；设置里选「深色」当场换，不刷新页面
  const page = await open(themePid);
  await page.emulateMedia({ colorScheme: 'light' });
  const s0 = await shell(page);
  expect(s0.theme === null && s0.stored === null && s0.canvas === THEME.light.canvas, `没选过外观时应跟随系统浅色：${JSON.stringify(s0)}`);
  await page.evaluate(() => { (window as unknown as { __sameDoc: boolean }).__sameDoc = true; });
  await page.getByTestId('open-settings').click();
  await page.getByTestId('settings-tab-system').click();
  await page.getByTestId('theme-options').waitFor({ timeout: 8000 });
  await page.getByTestId('theme-dark').click();
  await sleep(500);
  const s1 = await shell(page);
  expect(s1.theme === 'dark' && s1.stored === 'dark' && s1.canvas === THEME.dark.canvas, `选「深色」后外壳没换成深色或没记住：${JSON.stringify(s1)}`);
  expect(await page.evaluate(() => (window as unknown as { __sameDoc?: boolean }).__sameDoc === true), '换外观时页面被刷新了');
  expect(s0.card === 'rgb(255, 255, 255)' && s1.card === 'rgb(255, 255, 255)', `卡片白底应不随外观变：${s0.card} → ${s1.card}`);
  await page.keyboard.press('Escape');
  await sleep(300);
  // 选中一屏：描边是深色的标记色；小地图按深色重画
  await card(page, '/s1').locator('.gesture').click();
  await sleep(400);
  const outline = await card(page, '/s1').evaluate((el) => getComputedStyle(el).outlineColor);
  expect(outline === THEME.dark.mark, `深色下选中描边是 ${outline}，应是 ${THEME.dark.mark}`);
  const miniDark = await inkOn(page, '[data-testid="minimap"]', THEME.dark.markRgb);
  expect(miniDark > 0, '小地图的视口框没按深色重画');
  // 再按 Enter 进交互：链去的连线按深色的标记色画
  await page.keyboard.press('Enter');
  await page.locator('.viewport > .edges[data-state="done"]').waitFor({ timeout: 10000 });
  const edgesDark = await inkOn(page, '.viewport > .edges', THEME.dark.markRgb); const edgesLightGone = await inkOn(page, '.viewport > .edges', THEME.light.markRgb);
  expect(edgesDark > 0 && edgesLightGone === 0, `连线没按深色重画：深色标记色 ${edgesDark} 像素、浅色标记色 ${edgesLightGone} 像素`);
  await page.keyboard.press('Escape');
  return `跟随系统（浅）→ 选深色：data-theme=dark、记在本机、画布底 ${s1.canvas}、描边 ${outline}、连线 ${edgesDark} 像素、卡片白底不变`;
});

await step('TC-CORE-097', '2', async () => {
  // 屏内的选中框用当前外观的标记色、外圈 halo；外观一换当场跟着换
  const page = await open(themePid);
  await page.evaluate(() => localStorage.setItem('quilt:theme', 'dark'));
  await page.reload();
  await page.locator('[data-testid="screen-card"]').first().waitFor({ timeout: 15000 });
  await page.keyboard.press('Meta+KeyE');
  await sleep(300);
  await card(page, '/s2').locator('.gesture').click();
  const frame = page.frameLocator('[data-testid="screen-card"] iframe').first();
  await frame.locator('[data-qid]').first().waitFor({ timeout: 15000 });
  await sleep(1200);
  await frame.locator('button, a').first().click();
  const box = () => frame.locator('[data-quilt-selection]').evaluate((el) => ({ border: getComputedStyle(el).borderTopColor, halo: getComputedStyle(el).boxShadow }));
  await eventually(async () => expect((await box()).border === THEME.dark.mark, '屏内选中框还没出现或颜色不对'), 8000);
  const b1 = await box();
  expect(/rgb\(0, 0, 0\) 0px 0px 0px 1px/.test(b1.halo), `深色下屏内选中框外圈应是深色 halo：${b1.halo}`);
  await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'light'));
  await eventually(async () => expect((await box()).border === THEME.light.mark, '换成浅色后屏内选中框没跟着换色'), 5000);
  const b2 = await box();
  expect(/rgb\(255, 255, 255\) 0px 0px 0px 1px/.test(b2.halo), `浅色下屏内选中框外圈应是白色 halo：${b2.halo}`);
  return `屏内选中框 深 ${b1.border} → 浅 ${b2.border}，halo 跟着换`;
});

await step('TC-CORE-097', '3', async () => {
  // 改回「跟随系统」：data-theme 与本机记录都清掉，外壳跟着系统偏好变
  const page = await open(themePid);
  await page.evaluate(() => localStorage.setItem('quilt:theme', 'light'));
  await page.goto(`${WEB}/p/${themePid}?settings=system`);
  await page.getByTestId('theme-options').waitFor({ timeout: 8000 });
  await page.emulateMedia({ colorScheme: 'dark' });
  const forced = await shell(page);
  expect(forced.theme === 'light' && forced.canvas === THEME.light.canvas, `固定浅色时系统偏好深色不该影响外壳：${JSON.stringify(forced)}`);
  await page.getByTestId('theme-system').click();
  await sleep(400);
  const s1 = await shell(page);
  expect(s1.theme === null && s1.stored === null && s1.canvas === THEME.dark.canvas, `跟随系统（深）时应去掉 data-theme 与本机记录并变深：${JSON.stringify(s1)}`);
  await page.emulateMedia({ colorScheme: 'light' });
  await sleep(300);
  const s2 = await shell(page);
  expect(s2.canvas === THEME.light.canvas, `系统偏好换成浅色后外壳没跟着变：${s2.canvas}`);
  const hint = await page.getByTestId('theme-system').innerText();
  expect(hint.includes('现在是浅色'), `「跟随系统」一行没写当前是哪一套：${hint}`);
  return '固定浅色压过系统深色；跟随系统时去掉 data-theme 与记录，系统偏好一变外壳跟着变';
});

// ---------- TC-CORE-124 输入框停靠、拖动、收起成胶囊与记忆（v1.16，PAGE-CANVAS「停靠与收起」） ----------
const dockPid = seedProject('Dock', '--device', 'mobile', '--screens', '3', '--no-shot').projectId;
const dockOf = (page: Page) => page.locator('form.composer:visible, [data-testid="composer-pill"]').first().getAttribute('data-dock');
const storedDock = (page: Page, key = 'quilt:composer:canvas') => page.evaluate((k) => JSON.parse(localStorage.getItem(k) ?? 'null') as { edge: string; at: number; collapsed: boolean } | null, key);
const overlap = (a: { x: number; y: number; width: number; height: number } | null, b: { x: number; y: number; width: number; height: number } | null) => !!a && !!b && a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;
// 按住之前先等它停下来：换边有 200 ms 落位动画，抓动画中途的盒子按下去会按在画布上，这一拖就成了平移画布
const settled = async (page: Page, testId: string) => {
  const loc = page.getByTestId(testId);
  let prev = (await loc.boundingBox())!;
  for (let i = 0; i < 20; i++) {
    await sleep(80);
    const now = (await loc.boundingBox())!;
    if (Math.abs(now.x - prev.x) < 1 && Math.abs(now.y - prev.y) < 1) return now;
    prev = now;
  }
  return prev;
};
// 按住输入框顶部那一行的空白处（收起按钮左边一点）拖到 (x, y)；胶囊就按住胶囊本身
async function dragDock(page: Page, from: 'composer' | 'pill', x: number, y: number) {
  const b = await settled(page, from === 'composer' ? 'composer-collapse' : 'composer-pill');
  const sx = from === 'composer' ? b.x - 30 : b.x + b.width / 2, sy = b.y + b.height / 2;
  await page.mouse.move(sx, sy);
  await page.mouse.down();
  for (let i = 1; i <= 12; i++) { await page.mouse.move(sx + (x - sx) * i / 12, sy + (y - sy) * i / 12); await sleep(16); }
  await page.mouse.up();
  await sleep(600);
}

await step('TC-CORE-124', '1', async () => {
  // 缺省停在底边；拖到左侧中部松手：停到左边，贴着左缘，不压住小地图与右侧工具栏；记在本机
  const page = await open(dockPid);
  expect((await dockOf(page)) === 'bottom', `缺省应停在底边：${await dockOf(page)}`);
  await dragDock(page, 'composer', 60, 460);
  expect((await dockOf(page)) === 'left', `拖到左侧松手应停到左边：${await dockOf(page)}`);
  const box = (await page.locator('form.composer').boundingBox())!;
  const mini = await page.getByTestId('minimap').boundingBox();
  const rail = await page.getByRole('toolbar', { name: '画布工具' }).boundingBox();
  expect(box.x <= 24 && !overlap(box, mini) && !overlap(box, rail), `左停的卡片应贴左缘、不压住小地图与右侧工具栏：${JSON.stringify({ box, mini, rail })}`);
  const st = await storedDock(page);
  expect(st?.edge === 'left' && st.collapsed === false, `本机记录：${JSON.stringify(st)}`);
  // 刷新：首帧就停在左边，位置不变
  await page.reload();
  await page.locator('[data-testid="screen-card"]').first().waitFor({ timeout: 15000 });
  expect((await dockOf(page)) === 'left', '刷新后应仍停在左边');
  await sleep(600);
  const box2 = (await page.locator('form.composer').boundingBox())!;
  expect(Math.abs(box2.x - box.x) <= 2 && Math.abs(box2.y - box.y) <= 2, `刷新后位置变了：${JSON.stringify([box, box2])}`);
  return `左停 x=${Math.round(box.x)} y=${Math.round(box.y)}，刷新不变`;
});

await step('TC-CORE-124', '2', async () => {
  // 把手：→ 换到右边（贴在工具栏内侧）、↓ 回底边；点它弹出三选一
  const page = await open(dockPid);
  await page.getByTestId('composer-grip').focus();
  await page.keyboard.press('ArrowRight');
  await sleep(500);
  expect((await dockOf(page)) === 'right', `→ 应换到右边：${await dockOf(page)}`);
  const box = (await page.locator('form.composer').boundingBox())!;
  const rail = (await page.locator('[role="toolbar"]').first().boundingBox())!;
  expect(box.x + box.width <= rail.x + 1, `右停的卡片应在工具栏内侧：${box.x + box.width} vs ${rail.x}`);
  await page.keyboard.press('ArrowDown');
  await sleep(500);
  expect((await dockOf(page)) === 'bottom', '↓ 应回底边');
  await page.getByTestId('composer-grip').click();
  await page.getByTestId('composer-dock-menu').waitFor({ timeout: 3000 });
  await page.getByTestId('composer-dock-left').click();
  await sleep(500);
  expect((await dockOf(page)) === 'left', '把手菜单选「左边」应停到左边');
  return '方向键换右边、回底边；菜单选左边';
});

await step('TC-CORE-124', '3', async () => {
  // 收起：在原来那条边留胶囊；胶囊能拖到右边；点胶囊在右边展开；收起状态记在本机
  const page = await open(dockPid);
  await page.getByTestId('composer-collapse').click();
  const pill = page.getByTestId('composer-pill');
  await pill.waitFor({ timeout: 3000 });
  expect(!(await page.locator('form.composer').isVisible()) && (await pill.getAttribute('data-dock')) === 'bottom' && (await pill.innerText()).includes('写一句'), '收起后底边应留「写一句」胶囊、输入框不可见');
  expect((await storedDock(page))?.collapsed === true, '收起应记在本机');
  await dragDock(page, 'pill', 1380, 500);
  expect((await pill.getAttribute('data-dock')) === 'right', `胶囊拖到右侧应停到右边：${await pill.getAttribute('data-dock')}`);
  await pill.click();
  await sleep(400);
  expect((await page.locator('form.composer').isVisible()) && (await dockOf(page)) === 'right', '点胶囊应在右边展开');
  expect(await page.evaluate(() => document.activeElement?.id === 'chat-input'), '展开后光标应落回输入区');
  return '底边胶囊 → 拖到右边 → 右边展开';
});

await step('TC-CORE-124', '4', async () => {
  // 窄视口只停底边（记录不变）；草稿本的记忆单独一份
  const page = await open(dockPid);
  await page.evaluate(() => localStorage.setItem('quilt:composer:canvas', JSON.stringify({ edge: 'right', at: 0.5, collapsed: false })));
  await page.setViewportSize({ width: 390, height: 844 });
  await page.reload();
  await page.locator('[data-testid="screen-card"]').first().waitFor({ timeout: 15000 });
  await sleep(500);
  expect((await dockOf(page)) === 'bottom' && (await storedDock(page))?.edge === 'right', `窄视口应停底边且不改记录：${await dockOf(page)} ${JSON.stringify(await storedDock(page))}`);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`${WEB}/sketch`);
  await page.getByTestId('sketch-page').waitFor({ timeout: 15000 });
  await sleep(500);
  expect((await dockOf(page)) === 'bottom' && (await storedDock(page, 'quilt:composer:sketch')) === null, '草稿本的输入框应按自己的记录（缺省底边），不跟画布');
  return '390 宽只停底边、记录仍是右边；草稿本缺省底边';
});

// ---------- TC-CORE-126 焦点在文本框里 ⌘E 照样开关选择元素（源自缺陷 2026-10-20） ----------
const keyPid = seedProject('Keys', '--device', 'mobile', '--screens', '2', '--no-shot').projectId;
await step('TC-CORE-126', '1', async () => {
  const page = await open(keyPid);
  const armed = () => page.getByTestId('armed-hint').isVisible().catch(() => false);
  // 1 焦点在画布上按 ⌘E：进选择元素
  await page.keyboard.press('ControlOrMeta+KeyE');
  await eventually(async () => expect(await armed(), '焦点在画布上按 ⌘E 没进选择元素'), 3000);
  // 2 点进底部输入框打几个字，按 ⌘E：退出选择元素，字和焦点都不动
  await page.locator('#chat-input').click();
  await page.keyboard.type('abc');
  await page.keyboard.press('ControlOrMeta+KeyE');
  await eventually(async () => expect(!(await armed()), '焦点在输入框里按 ⌘E 没退出选择元素'), 3000);
  expect((await page.locator('#chat-input').inputValue()) === 'abc' && (await page.evaluate(() => document.activeElement?.id === 'chat-input')), '⌘E 不该动输入框里的字和焦点');
  // 3 焦点仍在输入框里再按 ⌘E：重新进入
  await page.keyboard.press('ControlOrMeta+KeyE');
  await eventually(async () => expect(await armed(), '焦点在输入框里再按 ⌘E 没进选择元素'), 3000);
  return '画布上与输入框里 ⌘E 都能开关选择元素，输入框的字与焦点不变';
});

// ---------- TC-CORE-127 底边收起与展开就地换形，中线不横移（源自缺陷 2026-10-20） ----------
// 点击与逐帧量都在页面里做：从点下去那一帧开始量，不漏掉 200 ms 动画的前几帧
const sampleMids = (page: Page, click: string, watch: string) => page.evaluate(async ([c, w]) => {
  (document.querySelector(c) as HTMLElement).click();
  const mids: number[] = [];
  const t0 = performance.now();
  while (performance.now() - t0 < 320) {
    await new Promise((r) => requestAnimationFrame(r));
    const el = document.querySelector(w) as HTMLElement | null;
    if (el?.offsetWidth) { const b = el.getBoundingClientRect(); mids.push(Math.round(b.x + b.width / 2)); }
  }
  return mids;
}, [click, watch] as const);
await step('TC-CORE-127', '1', async () => {
  const page = await open(dockPid);
  await page.evaluate(() => localStorage.setItem('quilt:composer:canvas', JSON.stringify({ edge: 'bottom', at: 0.5, collapsed: false })));
  await page.reload();
  await page.locator('[data-testid="screen-card"]').first().waitFor({ timeout: 15000 });
  await sleep(600);
  const form = (await page.locator('form.composer').boundingBox())!;
  const mid = Math.round(form.x + form.width / 2);
  // 1 收起：胶囊从第一帧起中线就在输入框的中线上
  const down = await sampleMids(page, '[data-testid="composer-collapse"]', '[data-testid="composer-pill"]');
  const offDown = down.filter((x) => Math.abs(x - mid) > 2);
  expect(down.length > 0 && offDown.length === 0, `收起后胶囊横移了：输入框中线 ${mid}，胶囊逐帧中线 ${down.join(',')}`);
  // 2 展开：输入框从第一帧起中线就在胶囊的中线上
  const back = await sampleMids(page, '[data-testid="composer-pill"]', 'form.composer');
  const offBack = back.filter((x) => Math.abs(x - mid) > 2);
  expect(back.length > 0 && offBack.length === 0, `展开后输入框横移了：胶囊中线 ${mid}，输入框逐帧中线 ${back.join(',')}`);
  await page.evaluate(() => localStorage.removeItem('quilt:composer:canvas'));
  return `收起 ${down.length} 帧、展开 ${back.length} 帧，中线都在 ${mid}±2`;
});

// ---------- TC-CORE-139 双击组件卡把镜头摆过去（v1.23，PAGE-CANVAS「共享组件」） ----------
// 可用区取画布自己量的那块（safe-area 探针：四边是工具栏、顶栏与输入框的占位），镜头按它居中
const cfPid = seedProject('CompFocus', '--device', 'mobile', '--screens', '6', '--no-shot').projectId;
await addComponent(cfPid, 'Bar', '<nav class="h-16 flex items-center justify-around bg-surface border-t border-outline-variant"><span>A</span><span>B</span><span>C</span></nav>', 0, 1000);
const BAR = '[data-testid="component-card"][data-name="Bar"]';
const barBox = async (page: Page) => (await page.locator(BAR).boundingBox())!;
const safeBox = async (page: Page) => (await page.getByTestId('safe-area').boundingBox())!;
const barReady = (page: Page) => page.locator(`${BAR}[data-ready]`).waitFor({ timeout: 20000 });
// 双击卡片、等 400 ms（镜头 250 ms 到位）：卡片中心对可用区中心、宽对自然宽（卡片的 CSS 宽，不随镜头缩放）
const enterBar = async (page: Page) => {
  const before = await barBox(page);
  await page.locator(BAR).locator('.gesture').dblclick();
  await sleep(400);
  const after = await barBox(page); const safe = await safeBox(page);
  const natural = await page.locator(BAR).evaluate((el) => (el as HTMLElement).offsetWidth);
  const off = { dx: after.x + after.width / 2 - (safe.x + safe.width / 2), dy: after.y + after.height / 2 - (safe.y + safe.height / 2) };
  return { before, after, safe, natural, off, live: await page.locator(BAR).locator('.live-dot').count(), zoom: (await world(page)).zoom };
};
const checkCentered = (r: Awaited<ReturnType<typeof enterBar>>) => {
  expect(r.live === 1, '双击组件卡没进交互态（没有 live-dot）');
  expect(Math.abs(r.off.dx) <= 24 && Math.abs(r.off.dy) <= 24, `卡片中心偏离可用区中心 (${Math.round(r.off.dx)}, ${Math.round(r.off.dy)})：卡片 ${JSON.stringify(r.after)}，可用区 ${JSON.stringify(r.safe)}`);
  expect(Math.abs(r.after.width - r.natural) <= 1, `卡片宽 ${r.after.width.toFixed(1)} 不等于自然宽 ${r.natural}（镜头缩放 ${r.zoom}）`);
  expect(r.after.width > r.before.width, `卡片没比双击前大：${r.before.width.toFixed(1)} → ${r.after.width.toFixed(1)}`);
};
const openFit = async () => {
  const page = await open(cfPid);
  await barReady(page);
  await blur(page);
  await page.keyboard.press('KeyF');
  await sleep(800);
  return page;
};

await step('TC-CORE-139', '1', async () => {
  const page = await openFit();
  const r = await enterBar(page);
  checkCentered(r);
  return `宽 ${r.before.width.toFixed(0)} → ${r.after.width.toFixed(0)}（自然宽 ${r.natural}），中心偏差 (${Math.round(r.off.dx)}, ${Math.round(r.off.dy)})`;
});

await step('TC-CORE-139', '2', async () => {
  const page = await openFit();
  const r = await enterBar(page);
  expect(r.live === 1, '双击组件卡没进交互态，接不上 Esc 这一步');
  await page.keyboard.press('Escape');
  await eventually(async () => expect((await page.locator('.comp.focused').count()) === 0 && (await page.locator(BAR).locator('.live-dot').count()) === 0, 'Esc 没退出组件交互态'));
  await sleep(400);
  const b = await barBox(page);
  const d = [b.x - r.after.x, b.y - r.after.y, b.width - r.after.width, b.height - r.after.height];
  expect(d.every((v) => Math.abs(v) <= 1), `Esc 后镜头没留在那儿：卡片框 ${JSON.stringify(r.after)} → ${JSON.stringify(b)}`);
  return `Esc 后卡片框差 ${d.map((v) => v.toFixed(1)).join(' / ')} px`;
});

await step('TC-CORE-139', '3', async () => {
  // 先按 0.3 打开量出卡片与可用区，再按算好的平移重开：卡片右下角贴在可用区右下角内 24 px
  const probe = await open(cfPid, { view: { x: 0, y: 0, zoom: 0.3 } });
  await barReady(probe);
  const b0 = await barBox(probe); const a = await safeBox(probe);
  const view = { x: Math.round(a.x + a.width - 24 - (b0.x + b0.width)), y: Math.round(a.y + a.height - 24 - (b0.y + b0.height)), zoom: 0.3 };
  const page = await open(cfPid, { view });
  await barReady(page);
  const b1 = await barBox(page); const a1 = await safeBox(page);
  expect(b1.x + b1.width <= a1.x + a1.width && b1.y + b1.height <= a1.y + a1.height && b1.x + b1.width / 2 > a1.x + a1.width / 2 && b1.y + b1.height / 2 > a1.y + a1.height / 2, `卡片没摆到可用区右下角：卡片 ${JSON.stringify(b1)}，可用区 ${JSON.stringify(a1)}`);
  const r = await enterBar(page);
  checkCentered(r);
  return `0.3 下卡片在右下角 (${Math.round(b1.x)}, ${Math.round(b1.y)})，双击后宽 ${r.after.width.toFixed(0)}（自然宽 ${r.natural}），中心偏差 (${Math.round(r.off.dx)}, ${Math.round(r.off.dy)})`;
});

// ---------- TC-CORE-152 局域网 IP 用 http 打开画布（v1.30 §15「局域网访问」，源自缺陷）：非安全上下文里没有 crypto.randomUUID 与 navigator.clipboard ----------
// 无头浏览器从 localhost 打开时是安全上下文，这里在每个文档加载前把这两个接口删掉，与从 http://<局域网 IP> 打开时一致
const lanPid = seedProject('Lan', '--device', 'mobile', '--screens', '2', '--no-shot').projectId;
const PNG_1PX = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
await stepOf('TC-CORE-152', async () => {
  await ctx?.close().catch(() => {});
  ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN' });
  await ctx.addInitScript('window.__name = window.__name || ((f) => f);');
  await ctx.addInitScript(() => {
    delete (Crypto.prototype as { randomUUID?: unknown }).randomUUID;
    Object.defineProperty(Navigator.prototype, 'clipboard', { get: () => undefined, configurable: true });
  });
  const page = await ctx.newPage();
  current = page;
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  // 1 打开：屏卡出现、没有未捕获的异常
  await page.goto(`${WEB}/p/${lanPid}`);
  await page.locator('[data-testid="screen-card"]').first().waitFor({ timeout: 15000 }).catch(() => { throw new Error(`① 画布没出来：${errors.join(' | ') || '没有屏卡'}`); });
  expect((await page.locator('[data-testid="screen-card"]').count()) === 2 && !errors.length, `① 应有 2 张屏卡、没有异常：${errors.join(' | ')}`);
  // 2 接上跳转：建作业要生成幂等键
  const jobs = async () => (await apiJson<{ items: { kind: string }[] }>(`/v1/projects/${lanPid}/jobs`)).body.items.filter((j) => j.kind === 'edit_screens').length;
  const before = await jobs();
  await page.getByTestId('repair-links').click();
  await page.getByText('正在为 2 屏接上跳转').waitFor({ timeout: 5000 });
  await eventually(async () => expect((await jobs()) === before + 1, `② 应多出一个 edit_screens 作业：${before} → ${await jobs()}`));
  // 3 参考图：缩略图的键要生成 id
  await page.setInputFiles('input[type=file]', { name: 'ref.png', mimeType: 'image/png', buffer: PNG_1PX });
  await page.locator('ul[aria-label="本次参考图"] img').first().waitFor({ timeout: 10000 }).catch(() => { throw new Error(`③ 没出现参考图缩略图：${errors.join(' | ')}`); });
  // 4 复制：没有 clipboard 接口时退回旧的复制方式，提示已复制
  await page.goto(`${WEB}/p/${lanPid}?settings=models`);
  await page.getByTestId('mcp-add').waitFor({ timeout: 15000 });
  await page.getByTestId('mcp-add').locator('xpath=following-sibling::button').click();
  const toast = page.locator('[data-testid="toast"]');
  await toast.first().waitFor({ timeout: 3000 });
  const text = (await toast.allInnerTexts()).join(' | ');
  expect(text.includes('已复制') && !text.includes('复制失败'), `④ 应提示已复制：${text}`);
  expect(!errors.length, `出现未捕获的异常：${errors.join(' | ')}`);
  return '画布、接上跳转、参考图、复制在非安全上下文里都正常';
});

// ---------- TC-CORE-163 输入框里的目标标签排成一行、放不下时横向滚动（v1.44，PAGE-CANVAS 输入框「目标区」） ----------
const chipsPid = seedProject('Chips', '--device', 'mobile', '--screens', '8', '--no-shot').projectId;
type Strip = { n: number; tops: number; sw: number; cw: number; sl: number; gutter: number; bar: string; left: string; right: string; verb: string; verbCut: boolean; last: string; lastIn: boolean };
// 标签条的几何：一共几枚、有几种不同的上沿（1 = 排成一行）、内容宽对可见宽、滚动条槽、两侧的渐隐量、动词行截没截、最后一枚在不在可见区
const strip = (page: Page) => page.evaluate(() => {
  const ul = document.querySelector('[data-testid="chip-strip"]') as HTMLElement | null;
  const verb = document.querySelector('[data-testid="verb-line"]') as HTMLElement;
  const lis = ul ? [...ul.children] as HTMLElement[] : [];
  const a = ul?.getBoundingClientRect(); const z = lis.at(-1)?.getBoundingClientRect();
  return { n: lis.length, tops: new Set(lis.map((li) => Math.round(li.getBoundingClientRect().top))).size, sw: ul?.scrollWidth ?? 0, cw: ul?.clientWidth ?? 0, sl: Math.round(ul?.scrollLeft ?? 0), gutter: ul ? ul.offsetHeight - ul.clientHeight : -1, bar: ul ? getComputedStyle(ul).scrollbarWidth : '', left: ul ? getComputedStyle(ul).getPropertyValue('--fade-start').trim() : '', right: ul ? getComputedStyle(ul).getPropertyValue('--fade-end').trim() : '', verb: verb.innerText.trim(), verbCut: verb.scrollWidth > verb.clientWidth, last: lis.at(-1)?.innerText.trim() ?? '', lastIn: !!a && !!z && z.left >= a.left - 1 && z.right <= a.right + 1 };
}) as Promise<Strip>;

await step('TC-CORE-163', '1', async () => {
  // 1 选中 8 屏：只选 1 屏时放得下、两侧不渐隐；8 枚标签同一行，放不下、横向可滚，不显示滚动条；最后加的那枚在视野里，左侧渐隐、右侧不渐隐；动词行完整
  const page = await open(chipsPid);
  await page.getByRole('button', { name: '适配视图' }).click();
  await sleep(600);
  const cards = page.locator('[data-testid="screen-card"]');
  await cards.nth(0).locator('.gesture').click();
  let st = await strip(page);
  await eventually(async () => { st = await strip(page); expect(st.n === 1 && st.left === '0px' && st.right === '0px', `① 1 枚放得下时两侧都不该渐隐：${JSON.stringify(st)}`); }, 2000);
  for (let i = 1; i < 8; i++) await cards.nth(i).locator('.gesture').click({ modifiers: ['Shift'] });
  await eventually(async () => expect((await page.getByTestId('target-chip').count()) === 8, '应有 8 枚目标标签'), 3000);
  await eventually(async () => { st = await strip(page); expect(st.lastIn && st.left === '24px' && st.right === '0px', `① 最后一枚应在视野里、左侧渐隐、右侧不渐隐：${JSON.stringify(st)}`); }, 2000);
  expect(st.n === 8 && st.tops === 1 && st.sw > st.cw + 20, `① 8 枚应排成一行且放不下：${JSON.stringify(st)}`);
  expect(st.gutter === 0 && st.bar === 'none', `① 标签条不该有滚动条：${JSON.stringify(st)}`);
  expect(st.verb.startsWith('改全部 8 屏') && !st.verbCut, `① 动词行应以「改全部 8 屏」开头且没有截断：${JSON.stringify(st)}`);
  // 2 指针停在标签条上滚轮往上滚：标签条横着滚到最左，箭头换到右侧；动词行不动
  const verbBox = (await page.getByTestId('verb-line').boundingBox())!;
  const ul = (await page.getByTestId('chip-strip').boundingBox())!;
  await page.mouse.move(ul.x + ul.width / 2, ul.y + ul.height / 2);
  await page.mouse.wheel(0, -2000);
  await eventually(async () => { st = await strip(page); expect(st.sl === 0 && st.left === '0px' && st.right === '24px', `② 滚轮应把标签条滚到最左、渐隐换到右侧：${JSON.stringify(st)}`); }, 2000);
  const verbAfter = (await page.getByTestId('verb-line').boundingBox())!;
  expect(Math.abs(verbAfter.x - verbBox.x) < 1, `② 动词行不该跟着动：${verbBox.x} → ${verbAfter.x}`);
  // 3 Shift 点掉第 8 屏、标签条滚回最左，再加回来：标签按屏的先后排，「Screen 8」回到最后一枚，标签条自己滚到它
  await cards.nth(7).locator('.gesture').click({ modifiers: ['Shift'] });
  await eventually(async () => expect((await page.getByTestId('target-chip').count()) === 7, '③ 点掉后应剩 7 枚'), 3000);
  const ul7 = (await page.getByTestId('chip-strip').boundingBox())!;
  await page.mouse.move(ul7.x + ul7.width / 2, ul7.y + ul7.height / 2);
  await page.mouse.wheel(0, -2000);
  await eventually(async () => { st = await strip(page); expect(st.sl === 0, `③ 滚轮应把 7 枚的标签条滚到最左：${JSON.stringify(st)}`); }, 2000);
  await cards.nth(7).locator('.gesture').click({ modifiers: ['Shift'] });
  await eventually(async () => { st = await strip(page); expect(st.n === 8 && st.last === 'Screen 8' && st.lastIn && st.sl > 0 && st.right === '0px', `③ 加回的「Screen 8」应滚进视野、右侧不再渐隐：${JSON.stringify(st)}`); }, 3000);
  // 4 清空：标签条不再出现，动词行回到「造」
  await page.getByTestId('clear-targets').click();
  await eventually(async () => { const n = await page.getByTestId('chip-strip').count(); const v = (await page.getByTestId('verb-line').innerText()).trim(); expect(n === 0 && v.startsWith('造'), `④ 清空后不该有标签条、动词行应是造：${n} 条，「${v}」`); }, 2000);
  return `8 枚一行、内容宽 ${st.sw} px；滚轮横滚、新加的滚进视野`;
});

// ---------- TC-CORE-164 拖输入框的左右两边改宽（v1.45，PAGE-CANVAS「停靠与收起」） ----------
const widthPid = seedProject('Width', '--device', 'mobile', '--screens', '3', '--no-shot').projectId;
const storedWidth = (page: Page) => page.evaluate(() => (JSON.parse(localStorage.getItem('quilt:composer:canvas') ?? 'null') as { width?: number | null } | null)?.width ?? null);
const cardBox = async (page: Page) => { await sleep(300); return (await page.locator('form.composer').boundingBox())!; };
async function dragHandle(page: Page, side: 'left' | 'right', dx: number, opts: { esc?: boolean } = {}) {
  const h = (await page.locator(`[data-testid="composer-resize"][data-side="${side}"]`).boundingBox())!;
  const sx = h.x + h.width / 2, sy = h.y + h.height / 2;
  await page.mouse.move(sx, sy);
  await page.mouse.down();
  for (let i = 1; i <= 10; i++) { await page.mouse.move(sx + dx * i / 10, sy); await sleep(16); }
  if (opts.esc) await page.keyboard.press('Escape');
  await page.mouse.up();
  await sleep(300);
}

await step('TC-CORE-164', '1', async () => {
  // 1 停在底边：两条把手；右把手往外拖 200 px，宽 +200、左缘不动；记在本机；刷新后一样
  const page = await open(widthPid);
  expect((await page.getByTestId('composer-resize').count()) === 2, `底边应有两条把手：${await page.getByTestId('composer-resize').count()}`);
  const b0 = await cardBox(page);
  await dragHandle(page, 'right', 200);
  const b1 = await cardBox(page);
  expect(Math.abs(b1.width - b0.width - 200) <= 2 && Math.abs(b1.x - b0.x) <= 2, `① 右把手拖 200：宽 ${b0.width} → ${b1.width}，左缘 ${b0.x} → ${b1.x}`);
  const w1 = await storedWidth(page);
  expect(w1 !== null && Math.abs(w1 - b1.width) <= 1, `① 本机应记下 ${b1.width}：${w1}`);
  await page.reload();
  await page.locator('[data-testid="screen-card"]').first().waitFor();
  const b1r = await cardBox(page);
  expect(Math.abs(b1r.width - b1.width) <= 2 && Math.abs(b1r.x - b1.x) <= 2, `① 刷新后应同宽同位：${JSON.stringify(b1)} → ${JSON.stringify(b1r)}`);
  // 2 左把手往外拖 100 px：宽 +100、右缘不动
  await dragHandle(page, 'left', -100);
  const b2 = await cardBox(page);
  expect(Math.abs(b2.width - b1r.width - 100) <= 2 && Math.abs(b2.x + b2.width - (b1r.x + b1r.width)) <= 2, `② 左把手拖 100：宽 ${b1r.width} → ${b2.width}，右缘 ${b1r.x + b1r.width} → ${b2.x + b2.width}`);
  // 3 拖到一半按 Esc：回到按下时的宽，本机记录不变
  const saved = await storedWidth(page);
  await dragHandle(page, 'right', -150, { esc: true });
  const b3 = await cardBox(page);
  expect(Math.abs(b3.width - b2.width) <= 2 && (await storedWidth(page)) === saved, `③ Esc 应回到 ${b2.width}：${b3.width}，记录 ${saved} → ${await storedWidth(page)}`);
  // 4 键盘：聚焦右把手按两次 ←，窄 32 px，读屏值等于宽；按回车回到自动宽度
  const right = page.locator('[data-testid="composer-resize"][data-side="right"]');
  await right.focus();
  await page.keyboard.press('ArrowLeft');
  await page.keyboard.press('ArrowLeft');
  const b4 = await cardBox(page);
  const now = Number(await right.getAttribute('aria-valuenow'));
  expect(Math.abs(b4.width - (b2.width - 32)) <= 2 && Math.abs(now - b4.width) <= 1, `④ 两次 ← 应窄 32：${b2.width} → ${b4.width}，aria-valuenow ${now}`);
  await page.keyboard.press('Enter');
  const b5 = await cardBox(page);
  expect(Math.abs(b5.width - b0.width) <= 2 && (await storedWidth(page)) === null, `④ 回车应回到自动宽 ${b0.width}：${b5.width}，记录 ${await storedWidth(page)}`);
  // 5 往里拖过头：停在下限 384；双击把手回到自动宽度
  await dragHandle(page, 'right', -600);
  const b6 = await cardBox(page);
  expect(Math.abs(b6.width - 384) <= 1, `⑤ 宽度下限应是 384：${b6.width}`);
  await page.locator('[data-testid="composer-resize"][data-side="right"]').dblclick();
  const b7 = await cardBox(page);
  expect(Math.abs(b7.width - b0.width) <= 2, `⑤ 双击应回到自动宽 ${b0.width}：${b7.width}`);
  // 6 两行字时往里拖：框随字长高，不出滚动条
  const input = page.getByTestId('composer-input');
  await input.fill('把首页顶部的问候语改短一点，余额卡片改成深色并加一条本月预算进度，下面的列表按日期分组');
  await sleep(200);
  await dragHandle(page, 'right', -200);
  const fit = await input.evaluate((el) => el.scrollHeight - el.clientHeight);
  expect(fit <= 1, `⑥ 变窄后框里不该藏着一截：${fit} px`);
  await input.fill('');
  // 7 停到左边只剩右边那条；窄视口没有把手
  await page.getByTestId('composer-grip').focus();
  await page.keyboard.press('ArrowLeft');
  await sleep(400);
  const sides = await page.getByTestId('composer-resize').evaluateAll((els) => els.map((e) => e.getAttribute('data-side')).join());
  expect(sides === 'right', `⑦ 停在左边应只有右边那条把手：${sides}`);
  await page.setViewportSize({ width: 390, height: 844 });
  await sleep(400);
  expect((await page.getByTestId('composer-resize').count()) === 0, '⑦ 窄视口不该有把手');
  return `拖宽、对边不动、Esc 撤回、键盘与双击复位、下限 384 都对`;
});

// ---------- TC-CORE-193 屏与组件卡一起排列（v1.58，REQ-CORE-018） ----------
const mix = seedProject('ArrangeMix', '--device', 'mobile', '--screens', '1', '--no-shot');
const mixScreen = mix.screens[0].id;
await apiJson(`/v1/screens/${mixScreen}`, { method: 'PATCH', body: JSON.stringify({ x: 0, y: 0 }) });
const mixTab = await addComponent(mix.projectId, 'Tab Bar', '<nav class="h-16 grid grid-cols-3 bg-surface border-t border-outline-variant"><span class="grid place-items-center">A</span><span class="grid place-items-center">B</span><span class="grid place-items-center">C</span></nav>', 600, 300);
const mixHead = await addComponent(mix.projectId, 'Header Bar', '<header class="h-14 flex items-center px-4 bg-surface border-b border-outline-variant"><span class="font-semibold">Header</span></header>', 1200, -200);
const mixPos = async () => {
  const d = (await apiJson<{ screens: { id: string; x: number; y: number }[]; components: { id: string; x: number; y: number }[] }>(`/v1/projects/${mix.projectId}`)).body;
  return Object.fromEntries([...d.screens, ...d.components].map((e) => [e.id, e]));
};

await step('TC-CORE-193', '1', async () => {
  // 1 ⌘A 选中一屏 + 两张组件卡：排列条写「3 项」；上对齐后三张卡 y 都到 −200（屏与组件各走自己的 PATCH）
  const page = await open(mix.projectId, { view: { x: 200, y: 250, zoom: 0.5 } });
  await page.locator('[data-testid="component-card"][data-ready]').nth(1).waitFor({ timeout: 20000 });
  const bar = page.getByTestId('arrange-bar');
  await blur(page);
  await page.keyboard.press('ControlOrMeta+a');
  await bar.waitFor({ timeout: 3000 });
  expect((await bar.innerText()).includes('3 项') && (await bar.getByRole('button').count()) === 10, `① 排列条应有「3 项」与 10 个按钮：${await bar.innerText()}`);
  await bar.getByTestId('arrange-top').click();
  await page.getByText('已对齐 3 项').first().waitFor({ timeout: 3000 });
  await eventually(async () => { const p = await mixPos(); expect([mixScreen, mixTab, mixHead].every((id) => p[id].y === -200), `① 上对齐后 y：${[mixScreen, mixTab, mixHead].map((id) => p[id].y)}`); });
  // 2 只选两张组件卡：计数「2 个组件」，等距不可用并写「至少选 3 个组件」
  const tab = page.locator('[data-testid="component-card"][data-name="Tab Bar"]');
  const head = page.locator('[data-testid="component-card"][data-name="Header Bar"]');
  await tab.locator('.gesture').click();
  await head.locator('.gesture').click({ modifiers: ['Shift'] });
  await eventually(async () => expect((await bar.innerText()).includes('2 个组件') && (await bar.getByTestId('arrange-hspace').getAttribute('aria-disabled')) === 'true' && (await bar.innerText()).includes('至少选 3 个组件'), `② 只选两张组件卡时：${await bar.innerText()}`));
  // 3 下对齐：按量到的高度对齐下边——两张卡在屏幕上的下边齐平，落库的 y + 高也相等
  const zoom = (await world(page)).zoom;
  const h = { tab: (await tab.boundingBox())!.height / zoom, head: (await head.boundingBox())!.height / zoom };
  await bar.getByTestId('arrange-bottom').click();
  await page.getByText('已对齐 2 个组件').first().waitFor({ timeout: 3000 });
  await eventually(async () => {
    const p = await mixPos();
    expect(Math.abs(p[mixTab].y + h.tab - (p[mixHead].y + h.head)) <= 1 && p[mixHead].y !== -200, `③ 下对齐后落库：Tab Bar y ${p[mixTab].y} + ${h.tab}，Header Bar y ${p[mixHead].y} + ${h.head}`);
  });
  const tb = (await tab.boundingBox())!; const hb = (await head.boundingBox())!;
  expect(Math.abs(tb.y + tb.height - (hb.y + hb.height)) <= 1, `③ 两张卡在屏幕上的下边没对齐：${tb.y + tb.height} / ${hb.y + hb.height}`);
  // 4 ⌘Z：两张组件卡回到对齐前（y 都是 −200），提示「已撤销对齐」
  await blur(page);
  await page.keyboard.press('ControlOrMeta+z');
  await page.getByText('已撤销对齐').first().waitFor({ timeout: 3000 });
  await eventually(async () => { const p = await mixPos(); expect(p[mixTab].y === -200 && p[mixHead].y === -200, `④ 撤销后 y：${p[mixTab].y} / ${p[mixHead].y}`); });
  return `⌘A「3 项」上对齐三张到 −200；两张组件卡「2 个组件」、等距不可用；下对齐按量到的高 ${h.tab} / ${h.head} 齐下边；⌘Z 还原`;
});

await (ctx as BrowserContext | null)?.close().catch(() => {});
const counts = summary();
await browser.close();
process.exit(counts['失败'] ? 1 : 0);
