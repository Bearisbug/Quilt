import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  globalBlocksOf, globalCodeFor, withoutGlobalBlocks, renameGlobalSurface, designMdForPrompt, designMdSchema,
  buildPrelude, buildDraftDocument, tokensFromSeed, screenSystemPrompt, componentSystemPrompt, MAX_DESIGN_MD_CHARS, MAX_GLOBAL_CODE_CHARS,
} from '@quilt/core';

// 全局块（ADR-005 v1.57、v1.62）：TC-EDIT-045 第 1 步
const MD = [
  '# 设计',
  '```css global',
  '.ofc{--viz-1:#4A7DFF}',
  '```',
  '```css',
  '.not-global{}',
  '```',
  '```css global surface=web',
  '.admin-nav{color:red}',
  '```',
  '```js global surface="商户 后台"',
  'function openMenu(){}',
  '```',
  '```javascript global',
  'document.addEventListener("click",()=>{});',
  '```',
  '```css global',
  '.b{content:"</style>"}',
  '```',
  '',
].join('\n');

test('globalBlocksOf：认 css / js / javascript global，surface 可裸写或加引号，普通代码块不算', () => {
  assert.deepEqual(globalBlocksOf(MD).map((b) => [b.lang, b.surface]), [['css', null], ['css', 'web'], ['js', '商户 后台'], ['js', null], ['css', null]]);
  assert.deepEqual(globalBlocksOf('# 没有块'), []);
});

test('globalCodeFor：不分端的在前，端名不分大小写，没有端只取不分端的，改写 </style 与 </script', () => {
  const web = globalCodeFor(MD, 'Web');
  assert.equal(web.css, '.ofc{--viz-1:#4A7DFF}\n.b{content:"<\\/style>"}\n.admin-nav{color:red}');
  assert.equal(web.js, 'document.addEventListener("click",()=>{});');
  assert.equal(globalCodeFor(MD, '商户 后台').js, 'document.addEventListener("click",()=>{});\nfunction openMenu(){}');
  assert.ok(!globalCodeFor(MD, 'App').css.includes('admin-nav'), '别的端的块不带');
  assert.ok(!globalCodeFor(MD, null).css.includes('admin-nav'), '没有端只带不分端的');
  assert.equal(globalCodeFor('```js global\nx("</script>")\n```', null).js, 'x("<\\/script>")');
});

test('上限：全局块不算进 DESIGN.md 的 20000 字，全局块的代码另算 200000 字', () => {
  const prose = 'a'.repeat(MAX_DESIGN_MD_CHARS - 10);
  const big = `${prose}\n\`\`\`css global\n${'.x{}'.repeat(10000)}\n\`\`\`\n`;
  assert.equal(withoutGlobalBlocks(big).trim(), prose);
  assert.ok(designMdSchema.safeParse(big).success, '正文 19990 字加 4 万字全局样式能存');
  const r1 = designMdSchema.safeParse(`${'a'.repeat(MAX_DESIGN_MD_CHARS + 1)}`);
  assert.ok(!r1.success && /20000/.test(r1.error.issues[0].message), '正文超 20000 字 400');
  const r2 = designMdSchema.safeParse(`\`\`\`js global\n${'x'.repeat(MAX_GLOBAL_CODE_CHARS + 1)}\n\`\`\``);
  assert.ok(!r2.success && /200000/.test(r2.error.issues[0].message), '全局块超 200000 字 400');
});

test('prelude 与导出件：样式在 token 变量之后、Tailwind 之前，脚本在运行时之后、lucide 之后', () => {
  const t = tokensFromSeed('#3B5BDB');
  const g = globalCodeFor(MD, 'web');
  const pre = buildPrelude(t, g);
  assert.ok(pre.indexOf('<style data-quilt-global>.ofc{') > pre.indexOf('<style>:root{'), '全局样式在 token 变量之后');
  assert.ok(pre.indexOf('<script data-quilt-global>') > pre.indexOf('<script data-quilt-runtime>'), '全局脚本在运行时之后');
  assert.ok(!buildPrelude(t).includes('data-quilt-global'), '没有全局块就不出这两个标签');
  const doc = buildDraftDocument({ title: 't', tokens: t, globals: g, body: '<div></div>', tailwindCss: '.tw{}', lucideJs: '/*lucide*/', component: false });
  assert.ok(doc.indexOf('<style data-quilt-global>') < doc.indexOf('<style data-quilt="tailwind">'), '导出件里全局样式在 Tailwind 之前');
  assert.ok(doc.indexOf('<script data-quilt-global>') > doc.indexOf('/*lucide*/'), '导出件里全局脚本在 lucide 之后');
});

test('designMdForPrompt：全局块只留摘要，列类名、属性选择器、变量与脚本里的名字，不把域名当成类', () => {
  const md = [
    '正文留着',
    '```css global surface=Web',
    '@import url("https://fonts.googleapis.com/css2?family=Manrope");',
    '/* .comment-class 不算 */',
    'body{--clay:#E6590B;--ofc-bar:rgb(255 255 255/.8)}',
    '[data-ofc] .ofc-glass,.ofc-panel:hover{background:var(--ofc-bar)}',
    '@media (min-width:600px){.ofc-wide{--gap:12px}}',
    '```',
    '```js global',
    'function openMenu(el){}',
    'window.ofcToast = function(){};',
    'customElements.define("ofc-chip", class extends HTMLElement {});',
    'document.querySelectorAll("[data-menu]");',
    '```',
  ].join('\n');
  const out = designMdForPrompt(md);
  assert.ok(out.startsWith('正文留着\n```css global surface=Web\n/* Quilt injects this stylesheet'), out);
  for (const name of ['.ofc-glass', '.ofc-panel', '.ofc-wide', '[data-ofc]', '--clay', '--ofc-bar', '--gap', 'openMenu()', 'window.ofcToast', '<ofc-chip>', '[data-menu]']) assert.ok(out.includes(name), `摘要应有 ${name}`);
  for (const name of ['.googleapis', '.comment-class', 'E6590B', '{']) assert.ok(!out.includes(name), `摘要不应有 ${name}`);
  assert.equal(globalBlocksOf(out).length, 2, '语言标原样，块还是两个');
});

test('生成提示词里的 DESIGN.md 只带全局块的摘要，块外的正文原样', () => {
  const md = '正文一句\n```css global\n.qg-only{color:#ABCDEF}\n```\n';
  const t = tokensFromSeed('#3B5BDB');
  const screen = screenSystemPrompt({ name: 'A', description: 'd' }, 'mobile', t, md, [], [], []);
  const comp = componentSystemPrompt({ app: { name: 'A', description: 'd' }, device: 'mobile', tokens: t, designMd: md, registry: [] });
  for (const p of [screen, comp]) assert.ok(p.includes('正文一句') && p.includes('.qg-only') && !p.includes('#ABCDEF'), '提示词里应有类名、没有样式的值');
});

test('renameGlobalSurface：只改写着旧名的块，新名带空格加引号，没有要改的返回 null', () => {
  const next = renameGlobalSurface(MD, 'WEB', 'Merchant Web');
  assert.ok(next?.includes('```css global surface="Merchant Web"\n.admin-nav'));
  assert.equal(globalBlocksOf(next!).filter((b) => b.surface).map((b) => b.surface).join('|'), 'Merchant Web|商户 后台');
  assert.equal(renameGlobalSurface(MD, 'App', 'Mobile'), null);
});
