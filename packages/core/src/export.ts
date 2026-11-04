import { colorVarsCss, isDarkPalette, type Tokens } from './tokens.ts';
import { NO_GLOBALS, type GlobalCode } from './globals.ts';
import { fontFace } from './fonts.ts';
import { withSurfaceStates, type SurfaceStates } from './states.ts';
import { DEVICE_SIZE, DRAFT_PAD } from './device.ts';

// 导出单文件原型（REQ-PROTO-004 / ADR-003）：全部屏放进 <template>，hash 路由在同一文档内换 DOM，
// 与预览态同构；Tailwind 生成 CSS 与 lucide 内联，离线可开（字体/图片仍需网络，可接受）。
export type ExportScreen = { route: string; name: string; body: string; presentation?: 'push' | 'overlay' };

// 状态维度（REQ-CORE-051）：导出里一律按缺省取值显示，不带切换。端上的维度在 head 的 JSON 块里，页内的在各屏的声明块里，
// 页内与端上重名的不生效；data-when 成立的元素才显示，事件不播（原型与草稿共用）
const STATES_JS = String.raw`function readJson(el) { try { return el ? JSON.parse(el.textContent || '') : null; } catch (e) { return null; } }
function states() {
  var cur = {}; var taken = {}; var html = document.documentElement;
  var surface = readJson(document.querySelector('script[data-quilt-surface-states]'));
  ((surface && surface.dims) || []).forEach(function (d) { cur[d.key] = d.default; taken[d.key] = 1; });
  ((surface && surface.events) || []).forEach(function (e) { taken[e.key] = 1; });
  document.querySelectorAll('script[data-quilt-states]').forEach(function (s) { var p = readJson(s); ((p && p.dims) || []).forEach(function (d) { if (!taken[d.key]) cur[d.key] = d.default; }); });
  Array.prototype.slice.call(html.attributes).forEach(function (a) { if (a.name.indexOf('data-s-') === 0 && !(a.name.slice(7) in cur)) html.removeAttribute(a.name); });
  Object.keys(cur).forEach(function (k) { html.setAttribute('data-s-' + k, cur[k]); });
  document.querySelectorAll('[data-when]').forEach(function (el) {
    var on = (el.getAttribute('data-when') || '').trim().split(/\s+/).filter(Boolean).every(function (part) {
      var at = part.indexOf(':'); return part.charAt(0) !== '@' && at > 0 && part.slice(at + 1).split('|').indexOf(cur[part.slice(0, at)]) >= 0;
    });
    if (on) el.setAttribute('data-quilt-on', ''); else el.removeAttribute('data-quilt-on');
  });
}`;

const EXPORT_RUNTIME = String.raw`(function () {
  var tpls = {}; var names = {}; var pres = {};
  document.querySelectorAll('template[data-route]').forEach(function (t) { var r = t.getAttribute('data-route'); tpls[r] = t; names[r] = t.getAttribute('data-name'); pres[r] = t.getAttribute('data-presentation') || 'push'; });
  // 叠层屏（v0.63）：导出版自己记一条路由栈——前进压栈、回到栈里前一条就出栈，再按栈把画面摆出来：
  // 栈里最靠上的整屏换进 #quilt-root，它上面的叠层逐层压回去。只看 hashchange 的目标判断的话，
  // 从叠层跳到整屏再后退，叠层会压在错的那一屏上，层数也会越积越多
  var start = document.body.getAttribute('data-start');
  // 嵌在别的页面里（iframe）时不碰地址栏：iframe 与宿主页共用一条会话历史，写进去的每一屏都要读者在宿主页多按一次后退。
  // 这时跳转直接按路由换屏，点遮罩的后退走自己的路由栈。套在自己的手机外框里（?quilt-frame=1，v1.65）不算嵌入，照旧写 hash
  var embedded = window.top !== window && !/[?&]quilt-frame=1(&|$)/.test(location.search);
  function go(r) { if (embedded) render(r); else location.hash = '#' + r; }
  function back() { if (!embedded) history.back(); else if (stack.length > 1) render(stack[stack.length - 2]); }
  var state = {};
  function snapshot() { document.querySelectorAll('input[name],textarea[name],select[name]').forEach(function (el) { state[el.name] = el.type === 'checkbox' ? el.checked : el.value; }); }
  function restore() { document.querySelectorAll('input[name],textarea[name],select[name]').forEach(function (el) { if (!(el.name in state)) return; if (el.type === 'checkbox') el.checked = !!state[el.name]; else el.value = state[el.name]; }); }
  var stack = []; var layers = []; var shown = null;
  function icons() { if (window.lucide && window.lucide.createIcons) window.lucide.createIcons(); }
  // 模板克隆出来的脚本插进文档就执行，每次进这一屏都跑一遍：内联脚本包一层块作用域，第二次执行顶层 const/let 才不报「已声明」
  function screen(r) {
    var f = tpls[r].content.cloneNode(true);
    f.querySelectorAll('script:not([src])').forEach(function (s) { if (s.type !== 'module' && s.type !== 'application/json') s.textContent = '{\n' + s.textContent + '\n}'; });
    return f;
  }
  ${STATES_JS}
  function addLayer(r) {
    var layer = document.createElement('div'); layer.setAttribute('data-quilt-overlay-layer', r);
    layer.style.cssText = 'position:fixed;inset:0;z-index:2147483000;background:rgba(0,0,0,0.45);overflow:auto;';
    layer.appendChild(screen(r));
    layer.addEventListener('click', function (e) { if (e.target === layer || e.target === layer.firstElementChild) back(); });
    document.body.appendChild(layer); layers.push({ route: r, el: layer });
  }
  function show() {
    var j = stack.length - 1; while (j > 0 && pres[stack[j]] === 'overlay') j--;
    var base = stack[j]; var want = stack.slice(j + 1);
    var sync = function () {
      var k = 0; while (k < layers.length && k < want.length && layers[k].route === want[k]) k++;
      while (layers.length > k) layers.pop().el.remove();
      for (; k < want.length; k++) addLayer(want[k]);
      states(); restore(); icons(); document.title = names[stack[stack.length - 1]] || document.title;
    };
    if (base === shown) { sync(); return; }
    var apply = function () { while (layers.length) layers.pop().el.remove(); document.getElementById('quilt-root').replaceChildren(screen(base)); shown = base; window.scrollTo(0, 0); sync(); };
    // 原型不在视口里时浏览器不给它出帧，转场排着等，下一次换屏把它挤掉，ready 以 AbortError 拒绝；屏照常换，接住它不当错误报
    if (document.startViewTransition) document.startViewTransition(apply).ready.catch(function () {}); else apply();
  }
  function render(route) {
    var r = tpls[route] ? route : start; if (!tpls[r]) return;
    // 直接打开叠层的链接（分享、叠层开着时刷新）：先把起始屏垫在底下，叠层照常压在它上面；
    // 历史里也补一条起始屏，点遮罩的 history.back() 才回到它而不是离开这个文件
    if (!stack.length && pres[r] === 'overlay' && r !== start) { stack.push(start); if (!embedded) { history.replaceState(null, '', '#' + start); history.pushState(null, '', '#' + r); } }
    if (stack.length >= 2 && stack[stack.length - 2] === r) stack.pop();
    else if (stack[stack.length - 1] !== r) stack.push(r);
    show();
  }
  document.addEventListener('input', snapshot, true);
  document.addEventListener('click', function (e) {
    var a = e.target && e.target.closest && e.target.closest('a[href],[data-href]'); if (!a) return;
    var href = a.hasAttribute('href') ? (a.getAttribute('href') || '') : (a.getAttribute('data-href') || '');
    if (href.charAt(0) === '/') { e.preventDefault(); snapshot(); if (tpls[href]) go(href); }
    else if (href === '#') e.preventDefault();
  });
  document.addEventListener('submit', function (e) {
    e.preventDefault();
    var action = e.target && e.target.getAttribute ? (e.target.getAttribute('action') || '') : '';
    if (action.charAt(0) === '/') { snapshot(); if (tpls[action]) go(action); }
  }, true);
  window.addEventListener('hashchange', function () { render(location.hash.slice(1) || start); });
  render(location.hash.slice(1) || start);
})();`;

export function buildPrototypeDocument(args: { title: string; tokens: Tokens; globals?: GlobalCode; screens: ExportScreen[]; tailwindCss: string; lucideJs: string; startRoute?: string; states?: SurfaceStates | null; phone?: boolean }): string {
  const start = args.startRoute ?? (args.screens.find((s) => s.presentation !== 'overlay') ?? args.screens[0])?.route ?? '/';
  const templates = args.screens.map((s) => `<template data-route="${escapeAttr(s.route)}" data-name="${escapeAttr(s.name)}" data-presentation="${s.presentation ?? 'push'}">${s.body}</template>`).join('\n');
  return withSurfaceStates(`${documentHead(args)}
<body data-start="${escapeAttr(start)}">
<div id="quilt-root"></div>
${templates}
<script>${EXPORT_RUNTIME}</script>
</body>
</html>
`, args.states);
}

// 下载草稿（REQ-CORE-053 / API-PROTO-002 草稿）：正文原样放进 <body>，不经模板与路由——草稿常先引外部库再写用它的脚本，
// 模板克隆插入的外部脚本是异步加载，顺序保不住。站内链接（/ 开头）与表单提交点了不跳走，单个文件里没有别的页可去。
// 组件草稿包一层框居中放在页面上：先按看板的排版宽（桌面宽减两边留白）排一遍，再把框收到根的宽——
// 定宽的组件这样才居中，横跨整行的（导航条之类）照旧横跨；根取法同截图的 DRAFT_ROOT_JS
const DRAFT_RUNTIME = String.raw`(function () {
  ${STATES_JS}
  states();
  if (window.lucide && window.lucide.createIcons) window.lucide.createIcons();
  document.addEventListener('click', function (e) {
    var a = e.target && e.target.closest && e.target.closest('a[href]'); var href = a ? a.getAttribute('href') || '' : '';
    if (href.charAt(0) === '/' || href === '#') e.preventDefault();
  });
  document.addEventListener('submit', function (e) { e.preventDefault(); }, true);
  var frame = document.querySelector('[data-quilt-frame]'); if (!frame) return;
  function fit() {
    frame.style.width = '';
    var r = frame.firstElementChild; while (r && /^(SCRIPT|STYLE|LINK|META|TEMPLATE|NOSCRIPT)$/.test(r.tagName)) r = r.nextElementSibling;
    var w = r ? r.getBoundingClientRect().width : 0; if (w >= 1) frame.style.width = Math.ceil(w) + 'px';
  }
  fit(); window.addEventListener('load', fit); window.addEventListener('resize', fit);
})();`;

export function buildDraftDocument(args: { title: string; tokens: Tokens; globals?: GlobalCode; body: string; tailwindCss: string; lucideJs: string; component: boolean; phone?: boolean }): string {
  const frameCss = `body{box-sizing:border-box;min-height:100vh;padding:${DRAFT_PAD}px;display:flex;align-items:center;justify-content:center}[data-quilt-frame]{flex:none;width:min(100%,${DEVICE_SIZE.desktop.w - 2 * DRAFT_PAD}px);max-width:100%}`;
  return `${documentHead(args, args.component ? frameCss : '')}
<body>
${args.component ? `<div data-quilt-frame>${args.body}</div>` : args.body}
<script>${DRAFT_RUNTIME}</script>
</body>
</html>
`;
}

// 导出件的文件头（原型与草稿共用）：token 变量、字体、Tailwind 生成的 CSS 与 lucide 都打进文件；
// 全局块（v1.62）样式在 Tailwind 之前、脚本在 lucide 之后。原型换屏不重载文档，全局脚本只在打开时跑一次
function documentHead(args: { title: string; tokens: Tokens; globals?: GlobalCode; tailwindCss: string; lucideJs: string; phone?: boolean }, extraCss = ''): string {
  const { tokens } = args;
  const globals = args.globals ?? NO_GLOBALS;
  const colorVars = colorVarsCss(tokens.colors);
  const radiusVars = Object.entries(tokens.radius).map(([k, v]) => `--radius-${k}:${v}`).join(';');
  const font = fontFace(tokens.typography);
  const dark = isDarkPalette(tokens.colors);
  // dark: 变体按配色判（v0.89 ADR-005）：抽出来的 Tailwind CSS 是 .dark 祖先写法，暗色配色给 <html> 挂上 dark
  return `<!doctype html>
<html lang="en"${dark ? ' class="dark"' : ''}>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(args.title)}</title>
${args.phone ? `<script>${phoneShell(dark)}</script>\n` : ''}${font.lazyLink}
<style>:root{${colorVars};${radiusVars}}html,body{margin:0;min-height:100%;background:var(--color-background);color:var(--color-on-background);font-family:${font.stack};-webkit-font-smoothing:antialiased}::view-transition-old(root),::view-transition-new(root){animation-duration:220ms}[data-when]:not([data-quilt-on]){display:none!important}${extraCss}</style>
${globals.css ? `<style data-quilt-global>${globals.css}</style>\n` : ''}<style data-quilt="tailwind">${args.tailwindCss}</style>
<script>${args.lucideJs}</script>
${globals.js ? `<script data-quilt-global>${globals.js}</script>\n` : ''}</head>`;
}

// 手机尺寸（v1.65 API-PROTO-002）：手机端的导出件在电脑的宽窗口里单独打开时，把同一个文件（加 ?quilt-frame=1）放进手机大小的 iframe
// 摆在窗口正中，窗口矮了等比缩小。iframe 里是真实的手机视口，断点、100vw 与 fixed 都按手机宽算。外层往解析流里写一个隐藏的 <plaintext>，
// 后面的样式、全局脚本与正文都成了不执行的文本，解析完换成 iframe。这里不能用 window.stop()：在 <body> 之前停下的文档不再出帧，
// load 不触发，iframe 里原型换屏的视图转场一直等不到下一帧。手机上（窗口窄，或横屏矮且没有鼠标）与嵌在别的页面里时不套
function phoneShell(dark: boolean): string {
  const { w, h } = DEVICE_SIZE.mobile;
  return `(function () {
  if (window.top !== window || innerWidth < 600 || (innerHeight < 600 && !matchMedia('(pointer: fine)').matches)) return;
  document.write('<plaintext hidden>');
  document.addEventListener('DOMContentLoaded', function () {
    var css = document.createElement('style');
    css.textContent = 'html,body{margin:0;height:100%;overflow:hidden;background:${dark ? '#18181b' : '#e9e9ec'}}'
      + 'iframe{position:fixed;left:50%;top:50%;width:${w}px;height:${h}px;border:0;border-radius:24px;box-shadow:0 12px 40px rgba(0,0,0,.18);transform:translate(-50%,-50%)}';
    document.head.appendChild(css);
    var u = new URL(location.href); u.searchParams.set('quilt-frame', '1');
    var f = document.createElement('iframe'); f.src = u.href; f.title = document.title;
    document.body.replaceChildren(f);
    function fit() { var s = Math.min(1, (innerWidth - 64) / ${w}, (innerHeight - 64) / ${h}); f.style.transform = 'translate(-50%,-50%)' + (s < 1 ? ' scale(' + s + ')' : ''); }
    fit(); addEventListener('resize', fit);
  });
})();`;
}

const escapeHtml = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c] as string);
const escapeAttr = escapeHtml;
