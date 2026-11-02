import { argbFromHex, hexFromArgb, themeFromSourceColor, TonalPalette } from '@material/material-color-utilities';
import type { ColorMode, FontSource } from './schemas.ts';

// 设计系统 token（§9 `tokens`）：调色板由种子色按 Material HCT 算出，不由模型生成（ADR-005）。
export const TOKEN_COLOR_KEYS = [
  'primary', 'onPrimary', 'primaryContainer', 'onPrimaryContainer',
  'secondary', 'onSecondary', 'secondaryContainer', 'onSecondaryContainer',
  'tertiary', 'onTertiary', 'tertiaryContainer', 'onTertiaryContainer',
  'error', 'onError', 'success', 'onSuccess', 'warning', 'onWarning',
  'background', 'onBackground',
  'surface', 'onSurface', 'surfaceVariant', 'onSurfaceVariant',
  'outline', 'outlineVariant',
] as const;
export type TokenColorKey = (typeof TOKEN_COLOR_KEYS)[number];

export type Tokens = {
  colors: Record<TokenColorKey, string>;
  radius: { sm: string; md: string; lg: string; full: string };
  spacing: { base: number };
  // fontSource / fontUrl 是 v0.44 加的，更早的行没有：读时缺省按 google（见 fonts.ts）
  typography: { fontFamily: string; fontSource?: FontSource; fontUrl?: string | null; scale: string[] };
  // 全局样式（v1.57 ADR-005）：DESIGN.md 里 ```css global 代码块的内容，写设计系统时抽出来，prelude 与导出件原样输出
  globalCss?: string;
};

/** DESIGN.md 里语言标 `css global` 的代码块按出现顺序拼接；`</style` 改写成 `<\/style`，免得在 <style> 里提前闭合 */
export function globalCssOf(designMd: string): string {
  return [...designMd.matchAll(/^```css global[ \t]*\n([\s\S]*?)^```/gm)].map((m) => m[1].trim()).filter(Boolean).join('\n').replace(/<\/style/gi, '<\\/style');
}

// token 色的 RGB 三元组（v0.65）：Tailwind 的透明度修饰符（bg-primary/40）要靠 rgb(var(--x-rgb) / <alpha-value>) 才生效，
// 只给 var(--color-x) 时它会静默丢掉整个类
export const rgbTriplet = (hex: string): string => { const n = parseInt(hex.replace('#', '').slice(0, 6), 16); return `${(n >> 16) & 255} ${(n >> 8) & 255} ${n & 255}`; };
/** :root 里的颜色变量：--color-x（原值）与 --color-x-rgb（三元组），prelude 与导出共用 */
export const colorVarsCss = (colors: Record<string, string>): string => Object.entries(colors).map(([k, v]) => `--color-${kebab(k)}:${v};--color-${kebab(k)}-rgb:${rgbTriplet(v)}`).join(';');

// 配色是不是暗色（v0.89 ADR-005）：底色比正文暗。屏只有一套配色，Tailwind 的 dark: 变体按它判（见 prelude.ts）
export function isDarkPalette(colors: { background: string; onBackground: string }): boolean {
  const lum = (hex: string) => { const [r, g, b] = rgbTriplet(hex).split(" ").map(Number); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
  return lum(colors.background) < lum(colors.onBackground);
}

export const kebab = (s: string): string => s.replace(/[A-Z]/g, (c) => '-' + c.toLowerCase());
export const COLOR_CLASS_NAMES: string[] = TOKEN_COLOR_KEYS.map(kebab);

// 新建项目的中性色板（ADR-028 v0.92）：以「品牌色板」的逐键覆盖写进新项目，种子色只管强调色。
// 中性色不带种子色相（M3 派生的中性色带一层紫调）；发丝线 outlineVariant 对表面约 1.25:1（M3 派生约 1.66:1，1px 也显得粗）；
// 输入框边框 outline ≥ 3:1、次要文字 ≥ 4.5:1；页面 background 比卡片 surface 暗一档，分区先靠底色、不靠线。
// 警告色换成琥珀（派生的 #795900 偏橄榄）。存量项目不受影响；在设计系统面板清空色板即回到纯派生
export const NEUTRAL_PALETTE: { light: Partial<Record<TokenColorKey, string>>; dark: Partial<Record<TokenColorKey, string>> } = {
  light: {
    background: '#fafafa', onBackground: '#18181b', surface: '#ffffff', onSurface: '#18181b',
    surfaceVariant: '#f4f4f5', onSurfaceVariant: '#6b6b74', outline: '#8a8a93', outlineVariant: '#e4e4e7',
    secondaryContainer: '#ededef', onSecondaryContainer: '#18181b', warning: '#b45309', onWarning: '#ffffff',
  },
  dark: {
    background: '#0c0c0e', onBackground: '#f4f4f5', surface: '#151518', onSurface: '#f4f4f5',
    surfaceVariant: '#212125', onSurfaceVariant: '#a1a1aa', outline: '#71717a', outlineVariant: '#2a2a2f',
    secondaryContainer: '#2a2a2f', onSecondaryContainer: '#f4f4f5', warning: '#fbbf24', onWarning: '#1c1917',
  },
};

export const RADIUS_SCALES = {
  sharp: { sm: '2px', md: '4px', lg: '8px', full: '9999px' },
  default: { sm: '6px', md: '12px', lg: '20px', full: '9999px' },
  round: { sm: '10px', md: '18px', lg: '28px', full: '9999px' },
} as const;

// 语义色（v0.35 `REQ-EDIT-005`）：M3 方案只给 error，success / warning 在同一套 HCT 里按固定色相补齐。
// 色相固定，是为了「绿 = 成功、琥珀 = 警告」跨项目稳定；明度与 error/onError 同档（亮 40 / 100、暗 80 / 20）。
const SEMANTIC_HUES: Record<'success' | 'warning', number> = { success: 145, warning: 85 };
const SEMANTIC_TONES: Record<ColorMode, { color: number; on: number }> = { light: { color: 40, on: 100 }, dark: { color: 80, on: 20 } };
const semanticPair = (hue: number, mode: ColorMode) => {
  const p = TonalPalette.fromHueAndChroma(hue, 48);
  const t = SEMANTIC_TONES[mode];
  return { color: p.tone(t.color), on: p.tone(t.on) };
};

export function tokensFromSeed(
  seedColor: string,
  opts: { fontFamily?: string; fontSource?: FontSource; fontUrl?: string | null; radiusScale?: keyof typeof RADIUS_SCALES; palette?: Partial<Record<TokenColorKey, string>>; colorMode?: ColorMode; globalCss?: string } = {},
): Tokens {
  // 派生底座按模式取方案（`REQ-EDIT-005`「亮 / 暗各一套」）：色板只覆盖一部分键，底座固定用 light 时暗色模式下
  // 没覆盖的键就是亮色值——深底上冒出近白的 surface-variant，撞上浅色的 on-* 文字就读不出来
  const colorMode = opts.colorMode ?? 'light';
  const s = themeFromSourceColor(argbFromHex(seedColor)).schemes[colorMode];
  const success = semanticPair(SEMANTIC_HUES.success, colorMode);
  const warning = semanticPair(SEMANTIC_HUES.warning, colorMode);
  const colors = {
    primary: s.primary, onPrimary: s.onPrimary, primaryContainer: s.primaryContainer, onPrimaryContainer: s.onPrimaryContainer,
    secondary: s.secondary, onSecondary: s.onSecondary, secondaryContainer: s.secondaryContainer, onSecondaryContainer: s.onSecondaryContainer,
    tertiary: s.tertiary, onTertiary: s.onTertiary, tertiaryContainer: s.tertiaryContainer, onTertiaryContainer: s.onTertiaryContainer,
    error: s.error, onError: s.onError, success: success.color, onSuccess: success.on, warning: warning.color, onWarning: warning.on,
    background: s.background, onBackground: s.onBackground,
    surface: s.surface, onSurface: s.onSurface, surfaceVariant: s.surfaceVariant, onSurfaceVariant: s.onSurfaceVariant,
    outline: s.outline, outlineVariant: s.outlineVariant,
  } satisfies Record<TokenColorKey, number>;
  // 品牌色板逐键覆盖派生值（`REQ-EDIT-005`）：没给的键仍走种子派生，所以一份只写了 5 个键的品牌色板也是完整可用的 token
  const derived = Object.fromEntries(Object.entries(colors).map(([k, v]) => [k, hexFromArgb(v)])) as Record<TokenColorKey, string>;
  return {
    colors: Object.fromEntries(TOKEN_COLOR_KEYS.map((k) => [k, opts.palette?.[k] ?? derived[k]])) as Record<TokenColorKey, string>,
    radius: { ...RADIUS_SCALES[opts.radiusScale ?? 'default'] },
    spacing: { base: 4 },
    typography: {
      fontFamily: opts.fontFamily ?? 'Inter', fontSource: opts.fontSource ?? 'google', fontUrl: opts.fontSource === 'url' ? (opts.fontUrl ?? null) : null,
      scale: ['text-xs', 'text-sm', 'text-base', 'text-lg', 'text-xl', 'text-2xl', 'text-3xl'],
    },
    ...(opts.globalCss ? { globalCss: opts.globalCss } : {}),
  };
}
