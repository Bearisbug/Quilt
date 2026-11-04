// 全局块（ADR-005 v1.57、v1.62）：DESIGN.md 里语言标 `css global` / `js global` 的代码块，注入每张屏与组件卡的 <head>。
// 语言标后写 `surface=<端名>`（带空格加双引号）只给这一端，端名不分大小写比；不写的给所有端。
// 不存进 tokens：prelude 每次拼时从 DESIGN.md 现取

export type GlobalBlock = { lang: 'css' | 'js'; surface: string | null; code: string };
export type GlobalCode = { css: string; js: string };
export const NO_GLOBALS: GlobalCode = { css: '', js: '' };

// DESIGN.md 除全局块外的字数上限（它原样进生成提示词）；全局块的代码另算一份上限
export const MAX_DESIGN_MD_CHARS = 20000;
export const MAX_GLOBAL_CODE_CHARS = 200000;

const BLOCK_RE = /^```(css|js|javascript) global(?:[ \t]+surface=(?:"([^"\n]+)"|([^\s"]+)))?[ \t]*\n([\s\S]*?)^```[^\n]*/gm;

export function globalBlocksOf(designMd: string): GlobalBlock[] {
  return [...designMd.matchAll(BLOCK_RE)].map((m) => ({ lang: m[1] === 'css' ? 'css' : 'js', surface: (m[2] ?? m[3])?.trim() || null, code: m[4].trim() }));
}

/** 去掉全局块之后的 DESIGN.md：20000 字的上限按它算 */
export const withoutGlobalBlocks = (designMd: string): string => designMd.replace(BLOCK_RE, '');

/** 一端适用的全局块：不分端的在前、各按出现顺序；surface 为 null（草稿、没带端的组件卡、种子）只取不分端的。
 * `</style`、`</script` 改写，免得在标签里提前闭合 */
export function globalCodeFor(designMd: string, surface: string | null): GlobalCode {
  const blocks = globalBlocksOf(designMd).filter((b) => b.code && (!b.surface || (surface !== null && b.surface.toLowerCase() === surface.trim().toLowerCase())));
  const pick = (lang: GlobalBlock['lang']) => [...blocks.filter((b) => b.lang === lang && !b.surface), ...blocks.filter((b) => b.lang === lang && b.surface)].map((b) => b.code).join('\n');
  return { css: pick('css').replace(/<\/style/gi, '<\\/style'), js: pick('js').replace(/<\/script/gi, '<\\/script') };
}

/** 改端名时（API-CORE-054）把只给旧名那一端的块改成新名；没有要改的返回 null */
export function renameGlobalSurface(designMd: string, from: string, to: string): string | null {
  let changed = false;
  const next = designMd.replace(BLOCK_RE, (block, lang: string, quoted: string | undefined, bare: string | undefined) => {
    const name = (quoted ?? bare)?.trim();
    if (!name || name.toLowerCase() !== from.trim().toLowerCase()) return block;
    changed = true;
    const target = /[\s"]/.test(to) ? `"${to.replace(/"/g, '')}"` : to;
    return block.replace(/^```[^\n]*/, `\`\`\`${lang} global surface=${target}`);
  });
  return changed ? next : null;
}

const uniq = (xs: Iterable<string>) => [...new Set(xs)];

// 样式块的名字：选择器里的类与属性选择器、声明里定义的自定义变量。先去掉注释、字符串与 url()，免得把域名当成类
function cssNames(code: string): string[] {
  const css = code.replace(/\/\*[\s\S]*?\*\//g, '').replace(/url\([^)]*\)/gi, 'url()').replace(/"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'/g, '""');
  const classes: string[] = []; const attrs: string[] = []; const vars: string[] = [];
  for (const m of css.matchAll(/([^{};]*)([{};])/g)) {
    const text = m[1].trim();
    if (!text) continue;
    if (m[2] === '{') {
      if (text.startsWith('@')) continue;
      for (const c of text.matchAll(/\.(-?[_a-zA-Z][\w-]*)/g)) classes.push(`.${c[1]}`);
      for (const a of text.matchAll(/\[([^\]]+)\]/g)) attrs.push(`[${a[1].replace(/\s+/g, '')}]`);
    } else {
      const d = /^(--[\w-]+)\s*:/.exec(text);
      if (d) vars.push(d[1]);
    }
  }
  return [...uniq(classes), ...uniq(attrs), ...uniq(vars)];
}

// 脚本块的名字：顶层函数、window.x 赋值、自定义元素名、它查的属性选择器
function jsNames(code: string): string[] {
  const fns = [...code.matchAll(/^(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)/gm)].map((m) => `${m[1]}()`);
  const globals = [...code.matchAll(/\bwindow\.([A-Za-z_$][\w$]*)\s*=(?!=)/g)].map((m) => `window.${m[1]}`);
  const elements = [...code.matchAll(/customElements\.define\(\s*['"`]([\w-]+)/g)].map((m) => `<${m[1]}>`);
  const attrs = [...code.matchAll(/\[(data-[\w-]+(?:[~|^$*]?=[^\]]*)?)\]/g)].map((m) => `[${m[1]}]`);
  return uniq([...fns, ...globals, ...elements, ...attrs]);
}

/** 进生成提示词的 DESIGN.md（v1.62）：全局块只留摘要——语言标原样，代码换成一行注释，写原长与名字清单 */
export function designMdForPrompt(designMd: string): string {
  return designMd.replace(BLOCK_RE, (block, lang: string, _quoted, _bare, body: string) => {
    const head = block.slice(0, block.indexOf('\n'));
    const code = body.trim();
    const css = lang === 'css';
    const names = css ? cssNames(code) : jsNames(code);
    const note = `Quilt injects this ${css ? 'stylesheet' : 'script'} (${code.length} chars) into <head>; names only — use them, do not redefine them: ${names.join(' ') || '(none)'}`;
    return `${head}\n${css ? `/* ${note.replace(/\*\//g, '* /')} */` : `// ${note}`}\n\`\`\``;
  });
}
