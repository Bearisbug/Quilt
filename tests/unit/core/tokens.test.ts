import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tokensFromSeed, TOKEN_COLOR_KEYS, fontFace, buildPrelude, globalCssOf, buildDraftDocument, withCurrentRuntime, withOverlayStyle, withPaletteDarkMode, isDarkPalette, rgbTriplet, colorVarsCss, RUNTIME_JS } from '@quilt/core';

test('tokensFromSeed：26 个色键齐全、品牌色板逐键覆盖、暗色底座、圆角档位、字体来源', () => {
  const t = tokensFromSeed('#3B5BDB');
  assert.deepEqual(Object.keys(t.colors), [...TOKEN_COLOR_KEYS]);
  for (const v of Object.values(t.colors)) assert.match(v, /^#[0-9a-f]{6}$/i);
  assert.deepEqual([t.radius.md, t.typography.fontFamily, t.typography.fontSource, t.typography.fontUrl], ['12px', 'Inter', 'google', null]);
  const p = tokensFromSeed('#3B5BDB', { palette: { primary: '#123456' }, radiusScale: 'round', fontFamily: 'Manrope', fontSource: 'url', fontUrl: 'https://x/f.css' });
  assert.equal(p.colors.primary, '#123456');
  assert.equal(p.colors.secondary, t.colors.secondary, '没覆盖的键仍走派生');
  assert.deepEqual([p.radius.md, p.typography.fontUrl], ['18px', 'https://x/f.css']);
  assert.notEqual(tokensFromSeed('#3B5BDB', { colorMode: 'dark' }).colors.background, t.colors.background);
  assert.equal(tokensFromSeed('#3B5BDB', { fontSource: 'google', fontUrl: 'https://x' }).typography.fontUrl, null, '非 url 来源不带链接');
});

test('fontFace：google 发 fonts.googleapis；system 不发外链带本机栈；url 发用户样式表并转义；关键字不加引号', () => {
  const g = fontFace({ fontFamily: 'DM Sans', scale: [] });
  assert.ok(g.link.includes('fonts.googleapis.com/css2?family=DM%20Sans'));
  assert.equal(g.families[0], '"DM Sans"');
  const s = fontFace({ fontFamily: 'PingFang SC', fontSource: 'system', scale: [] });
  assert.equal(s.link, '');
  assert.ok(s.stack.startsWith('"PingFang SC",-apple-system'), s.stack);
  assert.ok(!s.families.slice(1).includes('"PingFang SC"'), '栈里不重复');
  assert.equal(fontFace({ fontFamily: 'X', fontSource: 'url', fontUrl: 'https://a/b.css?x=1&y="2"', scale: [] }).link, '<link href="https://a/b.css?x=1&amp;y=&quot;2&quot;" rel="stylesheet">');
  assert.equal(fontFace({ fontFamily: 'system-ui', fontSource: 'system', scale: [] }).families[0], 'system-ui');
});

test('fontFace.lazyLink（导出件）：同一张样式表先按 print 加载、到了切成 all，另附 noscript 版；不发外链时为空', () => {
  const g = fontFace({ fontFamily: 'DM Sans', scale: [] });
  const href = g.link.match(/<link href="([^"]+)" rel="stylesheet">/)![1];
  assert.equal(g.lazyLink, `<link rel="preconnect" href="https://fonts.googleapis.com">\n<link href="${href}" rel="stylesheet" media="print" onload="this.media='all'">\n<noscript><link href="${href}" rel="stylesheet"></noscript>`);
  assert.equal(fontFace({ fontFamily: 'PingFang SC', fontSource: 'system', scale: [] }).lazyLink, '');
});

test('buildPrelude 带 token 变量、Tailwind 映射与运行时；withCurrentRuntime 只换运行时块', () => {
  const pre = buildPrelude(tokensFromSeed('#3B5BDB'));
  assert.ok(pre.includes('--color-on-primary:') && pre.includes("'on-primary':'rgb(var(--color-on-primary-rgb) / <alpha-value>)'") && pre.includes('<script data-quilt-runtime>'));
  const old = '<html><head><script data-quilt-runtime>OLD</script></head><body></body></html>';
  const fresh = withCurrentRuntime(old);
  assert.ok(fresh.includes(RUNTIME_JS) && !fresh.includes('>OLD<'));
  assert.equal(withCurrentRuntime('<p>no runtime</p>'), '<p>no runtime</p>');
});

test('withOverlayStyle：只在第一个 </head> 前注入透明背景，没有 head 就放最前', () => {
  const out = withOverlayStyle('<html><head><title>t</title></head><body></body></html>');
  assert.ok(out.includes('<style data-quilt-overlay>html,body{background:transparent}</style>\n</head>'));
  assert.equal((out.match(/data-quilt-overlay/g) ?? []).length, 1);
  assert.ok(withOverlayStyle('<p>x</p>').startsWith('<style data-quilt-overlay>'));
});

test('token 色带 RGB 三元组，Tailwind 颜色走 <alpha-value>，透明度修饰符（bg-primary/40）才生效（v0.65）', () => {
  assert.equal(rgbTriplet('#3052D2'), '48 82 210');
  assert.equal(colorVarsCss({ primary: '#000000', onPrimary: '#ffffff' }), '--color-primary:#000000;--color-primary-rgb:0 0 0;--color-on-primary:#ffffff;--color-on-primary-rgb:255 255 255');
  const pre = buildPrelude(tokensFromSeed('#3B5BDB'));
  assert.ok(pre.includes("'primary':'rgb(var(--color-primary-rgb) / <alpha-value>)'") && pre.includes('--color-primary-rgb:'), pre.slice(0, 300));
});

test('dark: 变体按配色判（v0.89）：Tailwind 用 class 策略，暗色配色给 <html> 加 dark；存量修订补同样两处', () => {
  const light = tokensFromSeed('#3B5BDB');
  const dark = tokensFromSeed('#3B5BDB', { colorMode: 'dark' });
  assert.equal(isDarkPalette(light.colors), false);
  assert.equal(isDarkPalette(dark.colors), true);
  const pl = buildPrelude(light); const pd = buildPrelude(dark);
  assert.ok(pl.includes("tailwind.config={darkMode:'class',theme:") && pd.includes("tailwind.config={darkMode:'class',theme:"));
  assert.ok(!pl.includes('data-quilt-dark'), '亮色配色不该挂 dark 类');
  assert.ok(pd.includes('data-quilt-dark') && pd.indexOf('data-quilt-dark') < pd.indexOf('<style>:root'), '暗色配色要在 head 里尽早挂 dark 类');
  // 存量修订：v0.89 之前的 prelude 没有 darkMode
  const legacy = (p: string) => `<!doctype html><html lang="en"><head>${p.replace("darkMode:'class',", '').replace(/<script data-quilt-dark>[^<]*<\/script>/, '')}</head><body><div class="dark:hidden"></div></body></html>`;
  const oldLight = legacy(pl); const oldDark = legacy(pd);
  assert.ok(!oldLight.includes('darkMode') && !oldDark.includes('data-quilt-dark'));
  const fixedLight = withPaletteDarkMode(oldLight); const fixedDark = withPaletteDarkMode(oldDark);
  assert.ok(fixedLight.includes("darkMode:'class'") && !fixedLight.includes('data-quilt-dark'));
  assert.ok(fixedDark.includes("darkMode:'class'") && fixedDark.includes('data-quilt-dark') && fixedDark.indexOf('data-quilt-dark') < fixedDark.indexOf('</head>'));
  const fresh = `<html><head>${pd}</head><body></body></html>`;
  assert.equal(withPaletteDarkMode(fresh), fresh, '新写法原样返回');
});

test('全局样式（v1.57）：DESIGN.md 的 css global 块进 tokens，prelude 排在 token 变量之后，导出件排在 Tailwind 之前', () => {
  const md = '# 设计\n```css global\n.ofc{--viz-1:#4A7DFF}\n```\n正文\n```css\n.not{}\n```\n```css global\n.b{content:"</style>"}\n```\n';
  const css = globalCssOf(md);
  assert.equal(css, '.ofc{--viz-1:#4A7DFF}\n.b{content:"<\\/style>"}', '只取标 global 的块、按顺序拼接、改写 </style');
  assert.equal(globalCssOf('# 没有块'), '');
  const t = tokensFromSeed('#3B5BDB', { globalCss: css });
  assert.equal(t.globalCss, css);
  assert.ok(!('globalCss' in tokensFromSeed('#3B5BDB', { globalCss: '' })), '空块不写键');
  const pre = buildPrelude(t);
  assert.ok(pre.indexOf('<style data-quilt-global>.ofc{') > pre.indexOf('<style>:root{'), '全局样式在 token 变量之后');
  assert.ok(!buildPrelude(tokensFromSeed('#3B5BDB')).includes('data-quilt-global'));
  const doc = buildDraftDocument({ title: 't', tokens: t, body: '<div></div>', tailwindCss: '.tw{}', lucideJs: '', component: false });
  assert.ok(doc.indexOf('<style data-quilt-global>') > -1 && doc.indexOf('<style data-quilt-global>') < doc.indexOf('<style data-quilt="tailwind">'), '导出件里全局样式在 Tailwind 之前');
});
