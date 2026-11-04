import { kebab, colorVarsCss, isDarkPalette, type Tokens } from './tokens.ts';
import { NO_GLOBALS, type GlobalCode } from './globals.ts';
import { fontFace } from './fonts.ts';
import { RUNTIME_JS } from './runtime.ts';
import { DRAFT_PAD } from './device.ts';

// 屏只有一套配色，Tailwind 的 dark: 变体按这套配色判、不按看的人的系统偏好（v0.89 ADR-005）：配置写 darkMode:'class'，
// 暗色配色在 <head> 里给 <html> 加 dark 类。Play CDN 默认按系统偏好，亮色项目在暗色系统里开交互态会命中 dark:，截图浏览器却命中不到
const DARK_CLASS_SCRIPT = '<script data-quilt-dark>document.documentElement.classList.add("dark")</script>';

// 屏文档引用的两个外网脚本钉死版本（§17 v1.06）：仓库里存同版本的副本（packages/core/vendor），预览域与截图用副本、不走外网；
// 修订 HTML 里仍写外网地址，导出件与屏单独打开时照样能用。match 也认存量修订里没钉版本的写法（cdn.tailwindcss.com、lucide@latest）
export const VENDOR = [
  { url: 'https://cdn.tailwindcss.com/3.4.17', file: 'tailwind-play-3.4.17.js', match: /^https:\/\/cdn\.tailwindcss\.com(?:\/[\w.-]*)?\/?$/ },
  { url: 'https://unpkg.com/lucide@1.55.0/dist/umd/lucide.min.js', file: 'lucide-1.55.0.min.js', match: /^https:\/\/unpkg\.com\/lucide@[\w.-]+\/dist\/umd\/lucide\.min\.js$/ },
] as const;
export const vendorFileFor = (url: string): string | null => VENDOR.find((v) => v.match.test(url))?.file ?? null;
// 预览域下发：修订里这两个 <script src> 换成预览域自己的 /vendor/<file>；屏自己引的别的库不动
export function withLocalVendor(html: string): string {
  return html.replace(/<script src="(https:\/\/[^"]+)"><\/script>/g, (tag, url: string) => { const file = vendorFileFor(url); return file ? `<script src="/vendor/${file}"></script>` : tag; });
}

// 每版 HTML 的 <head> 由服务端拼装（ADR-005）：token CSS 变量 + Tailwind 映射 + 内联运行时。模型不生成这部分。
// globals 是这一屏所在端适用的全局块（v1.62，见 globals.ts），没有端的文档只带不分端的
export function buildPrelude(tokens: Tokens, globals: GlobalCode = NO_GLOBALS): string {
  const colorVars = colorVarsCss(tokens.colors);
  const radiusVars = Object.entries(tokens.radius).map(([k, v]) => `--radius-${k}:${v}`).join(';');
  const twColors = Object.keys(tokens.colors).map((k) => `'${kebab(k)}':'rgb(var(--color-${kebab(k)}-rgb) / <alpha-value>)'`).join(',');
  const twRadius = Object.keys(tokens.radius).map((k) => `'${k}':'var(--radius-${k})'`).join(',');
  const font = fontFace(tokens.typography);
  return [
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    ...(font.link ? [font.link] : []),
    `<script src="${VENDOR[0].url}"></script>`,
    `<script>tailwind.config={darkMode:'class',theme:{extend:{colors:{${twColors}},borderRadius:{${twRadius}},fontFamily:{sans:${JSON.stringify(font.families)}}}}}</script>`,
    ...(isDarkPalette(tokens.colors) ? [DARK_CLASS_SCRIPT] : []),
    `<style>:root{${colorVars};${radiusVars}}html,body{margin:0;min-height:100%;background:var(--color-background);color:var(--color-on-background);font-family:${font.stack};-webkit-font-smoothing:antialiased}::view-transition-old(root),::view-transition-new(root){animation-duration:220ms}</style>`,
    // 全局样式排在 token 变量之后；Tailwind Play 的样式在运行时追加到 <head> 末尾，同权重时工具类盖过它
    ...(globals.css ? [`<style data-quilt-global>${globals.css}</style>`] : []),
    `<script src="${VENDOR[1].url}"></script>`,
    `<script data-quilt-runtime>${RUNTIME_JS}</script>`,
    // 全局脚本在运行时之后、<body> 解析之前执行：碰元素要等 DOMContentLoaded 或用事件委托
    ...(globals.js ? [`<script data-quilt-global>${globals.js}</script>`] : []),
  ].join('\n');
}

// 屏文档的 CSP（§15 / ADR-004）：预览域下发（响应头，另加 frame-ancestors）与截图渲染（<meta>，见 withScreenCsp）共用这一份。
// https: 放行 prelude 的 Tailwind / lucide CDN 与屏自带的开源库（REQ-CORE-022），'self' 放行预览域自己下发的 /vendor 副本（v1.06）。form-action 不继承 default-src，不写就等于放行——
// 屏里的脚本 form.submit() 一个 text/plain 表单就能往本机 API 发写请求（submit() 不触发 submit 事件，运行时拦不到）
export const SCREEN_CSP = "default-src 'none'; style-src 'unsafe-inline' https:; script-src 'self' 'unsafe-inline' 'unsafe-eval' https:; img-src * data: blob:; font-src https: data:; connect-src https:; form-action 'none'; base-uri 'none'";

// 截图浏览器用 page.setContent 渲染，没有响应头可带：CSP 以 <meta> 插在 doctype 之后、一切内容之前，屏的脚本全在它之后解析
export function withScreenCsp(html: string): string {
  return html.replace(/^\s*(<!doctype[^>]*>)?/i, (m) => `${m}<meta http-equiv="Content-Security-Policy" content="${SCREEN_CSP}">`);
}

// 叠层屏（v0.63 REQ-PROTO-005）：呈现方式是元数据，不重烤修订——预览域下发与截图时临时注入透明背景，
// 压在别的屏上时露出底下那一屏（截图 omitBackground 拍成带 alpha 的 PNG，卡片再铺暗底）。只认第一个 </head>
export function withOverlayStyle(html: string): string {
  const tag = '<style data-quilt-overlay>html,body{background:transparent}</style>';
  return html.includes('</head>') ? html.replace('</head>', `${tag}\n</head>`) : `${tag}\n${html}`;
}

// 组件画框的草稿（REQ-CORE-040，API-CORE-016 草稿）：透明底，四周再留一圈 DRAFT_PAD 的透明边——根的阴影、外发光画在它的框外，
// 视口刚好等于根的框时会被裁成一道硬边。看板与截图都按「根的框 + 四周各 DRAFT_PAD」给视口、裁图（DRAFT_PAD 在 device.ts，前端也要用）
export function withDraftComponentStyle(html: string): string {
  const tag = `<style data-quilt-draft>html,body{background:transparent}body{margin:0;padding:${DRAFT_PAD}px}</style>`;
  return html.includes('</head>') ? html.replace('</head>', `${tag}\n</head>`) : `${tag}\n${html}`;
}

// 预览下发时把修订里存的运行时换成当前版本（v0.34）：运行时是 Quilt 的代码，不是设计稿的一部分，修一处快捷键转发
// 不该等每张屏再出一版修订才生效。带 data-quilt-runtime 标记的是 v0.34 起的写法；更早的修订只能靠开头那句代码认。
// 导出产物不走这里（它有自己的 EXPORT_RUNTIME）。
const RUNTIME_BLOCK = /<script data-quilt-runtime>[\s\S]*?<\/script>|<script>\(function \(\) \{\s*var state = \(window\.__quiltState[\s\S]*?<\/script>/;
export function withCurrentRuntime(html: string): string {
  return html.replace(RUNTIME_BLOCK, () => `<script data-quilt-runtime>${RUNTIME_JS}</script>`);
}

// v0.89 之前写入的修订：<head> 里是 Play CDN 默认的按系统偏好判 dark:。预览下发与截图时补成按配色判——配置加 darkMode:'class'，
// 修订自己 :root 里的底色比正文暗就补上 dark 类。不重写修订；新写法（已带 darkMode）原样返回
export function withPaletteDarkMode(html: string): string {
  if (!html.includes('tailwind.config={theme:')) return html;
  const out = html.replace('tailwind.config={theme:', "tailwind.config={darkMode:'class',theme:");
  const bg = /--color-background:(#[0-9a-fA-F]{6})/.exec(html)?.[1];
  const fg = /--color-on-background:(#[0-9a-fA-F]{6})/.exec(html)?.[1];
  return bg && fg && isDarkPalette({ background: bg, onBackground: fg }) ? out.replace('</head>', `${DARK_CLASS_SCRIPT}\n</head>`) : out;
}
