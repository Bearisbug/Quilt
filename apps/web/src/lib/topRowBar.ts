import { useLayoutEffect, type RefObject } from 'react';

// 顶部那一行里工具条与两头（切换器 chip、右上角的按钮）的间距，也是工具条底边到看板上沿的间隙
const TOP_GAP = 12;

/**
 * 顶部那一行里的工具条（草稿本的草稿工具条 PAGE-SKETCH、全屏视图的工具条 PAGE-FULLVIEW v1.60）：夹在左上的项目切换器与右上角之间，
 * 对着看板居中（侧边的栏浮在看板上、开合不挪它），放不下就贴向一头、再放不下才折行（与输入框横向落点同一个 clamp）；
 * 实际底边 + 12 px 报给页面当看板的上沿。看板、工具条、切换器（断线提示出现时变宽）任一变了尺寸都重摆。
 * 直接写工具条的 top / left / max-width：它们只由这里定，不进 React 的 style。right 是右上角那枚按钮的选择器，没有就到外壳右边
 */
export function useTopRowBar(barRef: RefObject<HTMLElement | null>, stageRef: RefObject<HTMLElement | null>, onTopRow: (bottom: number | null) => void, right: string | null, key: unknown) {
  useLayoutEffect(() => {
    const bar = barRef.current; const stage = stageRef.current;
    if (!bar || !stage) { onTopRow(null); return; }
    const head = document.querySelector('[data-testid="project-switcher"]')?.closest('header') ?? null;
    const place = () => {
      const shell = stage.offsetParent?.getBoundingClientRect();
      if (!shell) return;
      // 窄屏：切换器与右上角之间只剩两百来像素，折行会折成好几行把看板压没——单独占顶部那一行下面一整行，不折行（放不下的各页自己处理）
      if (matchMedia('(max-width: 48rem)').matches) {
        bar.style.top = `${(head ? head.getBoundingClientRect().bottom - shell.top : 0) + TOP_GAP}px`;
        bar.style.left = `${TOP_GAP}px`;
        bar.style.maxWidth = `${Math.max(0, shell.width - 2 * TOP_GAP)}px`;
        onTopRow(bar.offsetTop + bar.offsetHeight + TOP_GAP);
        return;
      }
      bar.style.top = '';
      const edge = right ? document.querySelector(right)?.getBoundingClientRect() : undefined;
      const lo = (head ? head.getBoundingClientRect().right - shell.left : 0) + TOP_GAP;
      const hi = (edge ? edge.left - shell.left : shell.width) - TOP_GAP;
      bar.style.maxWidth = `${Math.max(0, hi - lo)}px`;
      const w = bar.offsetWidth;
      const center = stage.offsetLeft + stage.offsetWidth / 2;
      bar.style.left = `${Math.max(lo, Math.min(center - w / 2, hi - w))}px`;
      onTopRow(bar.offsetTop + bar.offsetHeight + TOP_GAP);
    };
    place();
    const ro = new ResizeObserver(place);
    for (const el of [bar, stage, head]) if (el) ro.observe(el);
    return () => ro.disconnect();
  }, [key, onTopRow]); // eslint-disable-line react-hooks/exhaustive-deps
}
