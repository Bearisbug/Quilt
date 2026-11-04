import { useEffect, useRef, useState } from 'react';
import { X } from 'lucide-react';
import type { ScreenDto, ComponentDto, RunnerOptionDto, AgentTool, Runner, Tokens, ElementPathItem } from '@quilt/core/browser';
import type { SessionList } from '@/composer/useRunnerPrefs';
import { api, ApiError } from '@/lib/api';
import { useToast } from '@/lib/toast';
import { Button, EmptyState, IconButton, Input, Panel, Textarea } from '@/ui/ui';
import { ConfirmDialog } from '@/ui/modal';
import { Select } from '@/ui/Select';
import { RunnerSelect, SessionSelect } from '@/composer/Composer';
import { ClassList } from './ClassList';
import { sameClasses, splitClasses } from '@/lib/twClass';
import { Trans } from 'react-i18next';
import { useT } from '@/i18n';
import inspectMessages from '@/i18n/locales/panels-inspect';
import commonMessages from '@/i18n/locales/common';

// Radix Select 不接受空字符串作为选项值（空串是「未选中」的内部语义），空态用哨兵值代替
const NO_LINK = '__none__';
// 按钮提示里的修饰键写法，与画布工具栏一致
const MOD = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.userAgent) ? '⌘' : 'Ctrl+';

// 元素检查器（REQ-EDIT-001 / REQ-EDIT-002）：本地直改零 token；AI 只重生成选中子树。
// component（REQ-EDIT-006）：元素所在的共享组件名——在组件里的元素不直改，给「改组件 / 脱离共享」两个出口
export type ElementSel = { qid: string; tag: string; text: string; classes: string; href: string | null; component: string | null; path?: ElementPathItem[] };
// classes 按行存（v0.96 一行一个）：打到一半的空行、带空格的行要能留着，保存时才规范化
type ElementDraft = { base: string; text?: string; classes?: string[]; link?: string; prompt?: string };
// 直改落库后报给画布的撤销栈（v0.95）：屏的直改记下改前改后两版，⌘Z 回溯到改前那一版；组件的直改撤不了，只报一声占住这一步
// op：直改的种类（删除元素 / 脱离共享 / 修改元素），撤销时的提示按它写、按撤销那一刻的界面语言取文案
export type DirectEdit = { screenId: string; before: string; after: string; op: 'remove' | 'detach' | 'edit' } | { componentName: string };
// 检查器的键盘等价物（v0.95）：⌘S、Delete / Backspace 由画布的键位表调这两个；没有可直改的选中元素时为 null
export type InspectorKeys = { save: () => void; remove: () => void };
const SUBTREE_RUNNER_KEY = 'quilt:runner:subtree';
// 子树重生成的投递会话按工具分开记（v0.68）：Claude Code 会话 id 与 Codex 线程 id 互不相干
const SUBTREE_SESSION_KEY: Record<AgentTool, string> = { 'claude-code': 'quilt:agent-session:subtree', codex: 'quilt:agent-session:subtree:codex' };
const readKey = (k: string) => { try { return localStorage.getItem(k) ?? ''; } catch { return ''; } };
// 「记为共享组件」的默认名：按元素标签给个常见叫法，用户可改
const COMPONENT_NAME_BY_TAG: Record<string, string> = { nav: 'TabBar', header: 'AppBar', aside: 'Sidebar', footer: 'Footer' };
// 多选列表里每块的文字摘要：按码点截，不把 emoji 截成半个
const SUMMARY_MAX = 40;
const summary = (s: string) => { const cs = Array.from(s.trim()); return cs.length > SUMMARY_MAX ? `${cs.slice(0, SUMMARY_MAX).join('')}…` : cs.join(''); };
// 逐级选（v1.00 REQ-EDIT-001）：从屏根到锚点（最近一次点中的最里层元素）的祖先路径。当前层加粗、带 aria-current；
// 当前层以下（回锚点的那几级）淡色仍可点。点一级选中它，悬停一级在屏上画悬停框。
// 按钮不进 Tab 序：键盘走层级用 Shift+↑ / Shift+↓，Tab 要从检查器直接进文案框
function ElementPath({ sel, onPick, onPeek }: { sel: ElementSel; onPick?: (qid: string) => void; onPeek?: (qid: string | null) => void }) {
  const t = useT(inspectMessages);
  const path = sel.path?.length ? sel.path : [{ qid: sel.qid, tag: sel.tag }];
  const at = path.findIndex((p) => p.qid === sel.qid);
  return (
    <div className="space-y-1">
      <nav aria-label={t('inspector.pathLabel')} data-testid="el-path">
        <ol className="flex flex-wrap items-center gap-y-0.5 type-label">
          {path.map((p, i) => (
            <li key={p.qid} className="flex items-center">
              {i > 0 && <span aria-hidden className="px-0.5 text-text-secondary">›</span>}
              <button type="button" tabIndex={-1} data-qid={p.qid} aria-current={i === at ? 'location' : undefined} title={`${p.tag} · ${p.qid}`}
                className={`inline-flex h-6 items-center rounded-md px-1.5 font-mono ${i === at ? 'font-semibold text-text-primary' : i > at ? 'text-text-secondary opacity-60' : 'text-text-secondary'} state-layer`}
                onClick={() => onPick?.(p.qid)} onMouseEnter={() => onPeek?.(p.qid)} onMouseLeave={() => onPeek?.(null)}>
                {p.tag}
              </button>
            </li>
          ))}
        </ol>
      </nav>
      <p className="type-label text-text-secondary">{t('inspector.pathHint')}</p>
    </div>
  );
}

// 目标是一张屏，或一个共享组件（v0.57 `REQ-EDIT-006`）——组件也能选元素直改，op 与屏同一套，
// 只是落在组件自己的 HTML 上、乐观并发用版本号，改完由服务端回刷所有用它的屏。
// 组件没有 AI 子树重生成（整块重写走输入框的「改组件」），也不能再「记为共享组件」。
// 多选（v1.26 REQ-EDIT-002）：sels 是选中的几块，sel 是其中最后点中的那一块（路径行作用于它）。选中 2 块以上时只列出这几块、
// 给「用 AI 重生成这几块」；直改、删除元素、记为共享组件、到草稿本里改只在单选时有
export function InspectorPanel({ screen, component, sel, sels = [], onRemoveSel, routes, busy, runners = [], composerRunnerId = '', sessionLists, onSessionsOpen, workingQids = [], onClose, onEdited, onRegenerate, onEditComponent, onForkToSketch, forking = false, keysRef, onDirectEdit, onUndo, tokens, onPathPick, onPathPeek }: { screen?: ScreenDto; component?: ComponentDto; sel: ElementSel | null; sels?: ElementSel[]; onRemoveSel?: (qid: string) => void; routes: string[]; busy: boolean; runners?: RunnerOptionDto[]; composerRunnerId?: string; sessionLists?: Record<AgentTool, SessionList>; onSessionsOpen?: (tool: AgentTool) => void; workingQids?: string[]; onClose: () => void; onEdited: (qid: string) => void; onRegenerate?: (qids: string[], prompt: string, runner: Runner | undefined) => Promise<boolean>; onEditComponent?: (name: string) => void; onForkToSketch?: (qid: string) => void; forking?: boolean; keysRef?: { current: InspectorKeys | null }; onDirectEdit?: (e: DirectEdit) => void; onUndo?: () => void; tokens?: Tokens; onPathPick?: (qid: string) => void; onPathPeek?: (qid: string | null) => void }) {
  const toast = useToast();
  const t = useT(inspectMessages);
  const tc = useT(commonMessages);
  // 改了没存的文案 / 类名 / 跳转与重生成说明按元素暂存（v0.78）：点别的元素再点回来还在。
  // 直改三格记着起草时元素的原值：元素本身变了（保存后热更新重选、别处改了它）就作废、回到新值；说明不随元素内容作废
  const [drafts, setDrafts] = useState<Record<string, ElementDraft>>({});
  const multi = sels.length > 1;
  // 这一次重生成要改的几块：多选时是全部，单选时是这一块
  const blocks = multi ? sels : sel ? [sel] : [];
  const draftKey = blocks.length ? `${component?.id ?? screen?.id}:${blocks.map((b) => b.qid).join('+')}` : '';
  const base = sel ? JSON.stringify([sel.text, sel.classes, sel.href ?? '']) : '';
  const draft = drafts[draftKey];
  const fresh = draft?.base === base ? draft : undefined;
  const text = fresh?.text ?? sel?.text ?? '';
  const classRows = fresh?.classes ?? splitClasses(sel?.classes ?? '');
  const link = fresh?.link ?? sel?.href ?? '';
  const prompt = draft?.prompt ?? '';
  const edit = (patch: Omit<ElementDraft, 'base'>) => setDrafts((m) => ({ ...m, [draftKey]: { ...(m[draftKey]?.base === base ? m[draftKey] : { prompt: m[draftKey]?.prompt }), ...patch, base } }));
  const [saving, setSaving] = useState(false);
  // 记为共享组件（REQ-EDIT-006）：内联表单，名字 + 要不要同步替换其他屏里对应的元素
  const [making, setMaking] = useState(false);
  const [compName, setCompName] = useState('');
  const [compApply, setCompApply] = useState(true);
  const [compError, setCompError] = useState<string | null>(null);
  const [compBusy, setCompBusy] = useState(false);
  // 子树重生成的通道（REQ-EDIT-002）：与输入框同一套选择器，但记忆独立——局部改动常只要更快的模型；第一次沿用输入框当前通道（INT-007 / INT-021）
  const [runnerPick, setRunnerPick] = useState(() => readKey(SUBTREE_RUNNER_KEY));
  const [sessionIds, setSessionIds] = useState<Record<AgentTool, string>>(() => ({ 'claude-code': readKey(SUBTREE_SESSION_KEY['claude-code']), codex: readKey(SUBTREE_SESSION_KEY.codex) }));
  const runnerId = runners.some((r) => r.id === runnerPick && r.available) ? runnerPick : composerRunnerId;
  const runnerOpt = runners.find((r) => r.id === runnerId);
  const tool: AgentTool | null = runnerOpt?.runner.kind === 'agent' ? runnerOpt.runner.tool : null;
  const agent = !!tool;
  const list = tool ? sessionLists?.[tool] : undefined;
  const sessions = list?.items ?? null;
  const sessionId = tool ? sessionIds[tool] : '';
  const sessionOk = !agent || !!sessions?.some((s) => s.sessionId === sessionId);
  const openRef = useRef(onSessionsOpen);
  openRef.current = onSessionsOpen;
  useEffect(() => { if (tool) openRef.current?.(tool); }, [tool]);
  const pickRunner = (id: string) => { setRunnerPick(id); try { localStorage.setItem(SUBTREE_RUNNER_KEY, id); } catch { /* 无痕模式写不了 */ } };
  const pickSession = (id: string) => {
    if (!tool || !id) return; // 空串来自 Radix 隐藏原生 <select> 的回报，不是用户的选择（见 useRunnerPrefs）
    setSessionIds((m) => ({ ...m, [tool]: id }));
    try { localStorage.setItem(SUBTREE_SESSION_KEY[tool], id); } catch { /* 无痕模式写不了 */ }
  };
  const runner: Runner | undefined = runnerOpt?.runner.kind === 'agent' ? { ...runnerOpt.runner, sessionId } : runnerOpt?.runner;
  // 重生成：按钮或文本框里 Shift+Enter（这里是多行说明，Enter 留给换行，与输入框的 Enter 发送不同）。
  // 发出成功只清说明框，选中不动——面板留在这个元素上；建作业被拒（屏忙等）时说明保留
  // 这块已有作业在改（本机会话投递的作业不占 busy，靠这个挡重复发起；屏锁在服务端还有一道 409）
  const working = blocks.some((b) => workingQids.includes(b.qid));
  // 多选里有共享组件实例里的元素：单选时它不给重生成（只给改组件 / 脱离共享），多选同样挡住，点名是哪一块
  const locked = multi && !component ? sels.find((s) => s.component) : undefined;
  const canRegenerate = blocks.length > 0 && !!onRegenerate && !!prompt.trim() && !busy && sessionOk && !working && !locked;
  // 转圈只给这一下自己发出的请求；屏被别的作业占着时靠面板里那行原因说明
  const [regenerating, setRegenerating] = useState(false);
  const regenerate = async () => {
    if (!sel || !canRegenerate || !onRegenerate || regenerating) return;
    setRegenerating(true);
    try { if (await onRegenerate(blocks.map((b) => b.qid), prompt.trim(), runner)) edit({ prompt: '' }); } finally { setRegenerating(false); }
  };
  useEffect(() => { setMaking(false); setCompError(null); }, [sel?.qid, sel?.text, sel?.classes, sel?.href]);
  // 当前指向的路由若不在项目里（断链）也要能显示出来
  const linkOptions = link && !routes.includes(link) ? [link, ...routes] : routes;

  const apply = async (ops: Parameters<typeof api.screens.editElement>[2], okText = t('inspector.toast.updated')) => {
    if (!sel) return;
    if (component) {
      setSaving(true);
      try {
        const r = await api.components.editElement(component.id, sel.qid, ops, component.version);
        const n = r.applied.length;
        const name = component.name;
        toast(ops.some((o) => o.type === 'remove')
          ? (n ? t('inspector.toast.componentRemovedSynced', { name, count: n }) : t('inspector.toast.componentRemoved', { name }))
          : (n ? t('inspector.toast.componentUpdatedSynced', { name, count: n }) : t('inspector.toast.componentUpdated', { name })));
        onDirectEdit?.({ componentName: component.name }); onEdited(sel.qid);
      }
      catch (e) {
        if (e instanceof ApiError && e.type === '/errors/component-busy') toast(t('inspector.toast.componentBusy', { name: component.name }), 'error');
        else if (e instanceof ApiError && e.type === '/errors/version-conflict') toast(t('inspector.toast.componentConflict'), 'error');
        else if (e instanceof ApiError && e.type === '/errors/element-not-found') toast(t('inspector.toast.elementGone'), 'error');
        else toast(t('inspector.toast.saveFailed'), 'error');
      } finally { setSaving(false); }
      return;
    }
    if (!screen?.currentRevisionId) return;
    setSaving(true);
    try {
      const { revision } = await api.screens.editElement(screen.id, sel.qid, ops, screen.currentRevisionId);
      // 屏上的直改进了画布撤销栈：提示条带「撤销」，点了等于按 ⌘Z（PAGE-CANVAS「提示条」）
      toast(okText, 'info', onUndo && { action: { label: t('inspector.toast.undo'), run: onUndo } });
      onDirectEdit?.({ screenId: screen.id, before: screen.currentRevisionId, after: revision.id, op: ops.some((o) => o.type === 'remove') ? 'remove' : ops.some((o) => o.type === 'detach') ? 'detach' : 'edit' });
      onEdited(sel.qid);
    }
    catch (e) {
      if (e instanceof ApiError && e.type === '/errors/lint-failed') toast(t('inspector.toast.lintFailed'), 'error');
      else if (e instanceof ApiError && e.type === '/errors/revision-conflict') toast(t('inspector.toast.revisionConflict'), 'error');
      else if (e instanceof ApiError && e.type === '/errors/screen-busy') toast(t('inspector.toast.screenBusy'), 'error');
      // 选中时还不在组件里、保存时已经在了（别处刚把它记成了组件）：服务端兜底 409
      else if (e instanceof ApiError && e.type === '/errors/component-locked') toast(t('inspector.toast.componentLocked'), 'error');
      else toast(t('inspector.toast.saveFailed'), 'error');
    } finally { setSaving(false); }
  };
  const save = () => {
    if (!sel) return;
    const ops: Parameters<typeof apply>[0] = [];
    if (text !== sel.text) ops.push({ type: 'text', value: text });
    if (!sameClasses(classRows.join(' '), sel.classes)) ops.push({ type: 'classes', value: splitClasses(classRows.join(' ')).join(' ') });
    if (link !== (sel.href ?? '')) ops.push({ type: 'link', value: link || null });
    if (ops.length) void apply(ops); else toast(t('inspector.toast.noChanges'));
  };
  // 组件里的元素删了会同步到所有用它的屏、撤销不了（v1.03）：先确认；屏上的元素照旧直接删、可 ⌘Z
  const [confirmRemove, setConfirmRemove] = useState(false);
  const remove = () => { if (component) setConfirmRemove(true); else void apply([{ type: 'remove' }], t('inspector.toast.removed')); };
  // 点屏里的元素之后焦点停在 iframe 里（v0.95）：父页收不到 ⌘S / Delete，Tab 也进不了检查器，得先点一下面板。挪到检查器的内容区——
  // 只在焦点确实在画布的 iframe 上（刚点过元素）时挪；保存后的重选、别处回写这类被动更新发生时焦点在别处，不抢（INT-008）。
  // 不直接落进「文案」框：那样 Delete 就成了删字
  const bodyRef = useRef<HTMLDivElement>(null);
  useEffect(() => { if (sel && document.activeElement instanceof HTMLIFrameElement) bodyRef.current?.focus({ preventScroll: true }); }, [sel]);
  // 键盘等价物（v0.95）：与按钮同样的可用条件——共享组件实例里的元素没有这两个操作，保存中不响应；屏忙时提示原因（v1.04）
  const keyable = !!sel && !multi && !(sel.component && !component);
  const busyText = component ? t('inspector.busyComponent') : t('inspector.busyScreen');
  useEffect(() => {
    if (!keysRef) return;
    const guard = (run: () => void) => () => { if (busy) toast(busyText); else if (!saving) run(); };
    keysRef.current = keyable ? { save: guard(save), remove: guard(remove) } : null;
    return () => { keysRef.current = null; };
  });
  // 「用 AI 重生成这块 / 这几块」（REQ-EDIT-002）：单选与多选同一节，只是文案按块数换。组件没有子树重生成：整块重写是「改组件」那条路
  //（输入框里以这个组件为目标发一句话），它会重写整个组件并回刷所有用它的屏，这里只给指路，不另起一个入口
  const regenSection = component ? (
    <p className="border-t border-border-subtle pt-3 type-label leading-(--semantic-typography-body-line-height) text-text-secondary" data-testid="el-component-hint">
      {t('inspector.componentHint')}
    </p>
  ) : (
    <div className="space-y-1.5 border-t border-border-subtle pt-3">
      <label htmlFor="el-prompt" className="block type-label font-semibold text-text-secondary">{multi ? t('inspector.multi.regenTitle') : t('inspector.regen.title')}</label>
      <Textarea id="el-prompt" value={prompt} onChange={(e) => edit({ prompt: e.target.value })} rows={3} placeholder={multi ? t('inspector.multi.regenPlaceholder') : t('inspector.regen.placeholder')} disabled={busy}
        onKeyDown={(e) => { if (e.key === 'Enter' && e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); void regenerate(); } }} />
      {/* 通道单独选：与输入框同一套控件；本机 agent 时还要选投给哪个会话。面板 20rem 宽，两个下拉放不下时折行 */}
      <div className="flex flex-wrap items-center gap-1.5" data-testid="el-runner">
        {runners.length > 0 && <RunnerSelect runners={runners} value={runnerId} onChange={pickRunner} disabled={busy} testId="el-runner-select" />}
        {tool && <SessionSelect tool={tool} sessions={sessions} reason={list?.reason} value={sessionId} onChange={pickSession} onOpen={() => onSessionsOpen?.(tool)} disabled={busy} testId="el-session-select" />}
      </div>
      <div className="flex items-center gap-2">
        <Button size="sm" variant="primary" disabled={!canRegenerate} pending={regenerating} onClick={() => void regenerate()}>{multi ? t('inspector.multi.regenSubmit') : t('inspector.regen.submit')}</Button>
        <kbd className="kbd px-1 type-caption">Shift+Enter</kbd>
      </div>
      {working && <p className="type-caption text-primary" data-testid="el-working">{multi ? t('inspector.multi.regenWorking') : t('inspector.regen.working')}</p>}
      {locked?.component && <p className="type-caption text-warning" data-testid="el-multi-locked">{t('inspector.multi.locked', { tag: locked.tag, qid: locked.qid, name: locked.component })}</p>}
      {agent && !sessionOk && !working && <p className="type-caption text-warning">{t('inspector.regen.pickSession')}</p>}
    </div>
  );
  // 多选列表里 × 掉一块：按钮随之卸掉，焦点交给检查器的内容区，接着按 Shift+↑ / Shift+↓ 照样换层（A11Y-013）
  const removeSel = (qid: string) => {
    onRemoveSel?.(qid);
    requestAnimationFrame(() => { if (!document.activeElement || document.activeElement === document.body) bodyRef.current?.focus({ preventScroll: true }); });
  };

  const makeComponent = async () => {
    if (!sel) return;
    const name = compName.trim();
    if (!name) { setCompError(t('inspector.make.nameRequired')); return; }
    setCompBusy(true); setCompError(null);
    try {
      const r = await api.components.create(screen!.projectId, { name, fromScreenId: screen!.id, qid: sel.qid, applyToScreens: compApply });
      toast(r.skipped.length ? t('inspector.toast.madeSkipped', { name, count: r.applied.length, skipped: r.skipped.length }) : t('inspector.toast.made', { name, count: r.applied.length }));
      setMaking(false);
      onEdited(sel.qid);
    } catch (e) {
      if (e instanceof ApiError && e.type === '/errors/component-name-taken') setCompError(t('inspector.make.nameTaken'));
      else if (e instanceof ApiError && e.type === '/errors/screen-busy') setCompError(t('inspector.make.screenBusy'));
      else if (e instanceof ApiError && e.status === 400) setCompError((e.problem.errors as { message?: string }[] | undefined)?.[0]?.message ?? e.problem.title);
      else setCompError(e instanceof ApiError ? e.problem.title : t('inspector.make.failed'));
    } finally { setCompBusy(false); }
  };

  return (
    <Panel title={t('inspector.title', { name: component ? component.name : screen?.name ?? '' })} className="h-full" actions={<Button size="sm" onClick={onClose}>{tc('close')}</Button>}>
      {!sel ? <EmptyState title={component ? t('inspector.emptyComponent') : t('inspector.emptyScreen')} hint={t('inspector.emptyHint')} /> : multi ? (
        // 选中 2 块以上（v1.26）：逐行列出，悬停一行在屏上框出那一块、× 去掉它；最后点中的那一块（路径行作用于它）加粗
        <div ref={bodyRef} tabIndex={-1} className="scroll flex-1 space-y-4 p-3 focus:outline-none" data-testid="inspector-body">
          <ElementPath sel={sel} onPick={onPathPick} onPeek={onPathPeek} />
          <div className="space-y-1.5" data-testid="el-multi">
            <div className="type-label font-semibold text-text-primary" data-testid="el-multi-title">{t('inspector.multi.title', { n: sels.length })}</div>
            <ul aria-label={t('inspector.multi.listLabel')} className="space-y-0.5">
              {sels.map((s) => (
                <li key={s.qid} data-qid={s.qid} data-testid="el-multi-row" aria-current={s === sel ? 'true' : undefined} className="flex min-w-0 items-center gap-2 py-1"
                  onMouseEnter={() => onPathPeek?.(s.qid)} onMouseLeave={() => onPathPeek?.(null)}>
                  <div className="min-w-0 flex-1 type-label">
                    <div className={`font-mono ${s === sel ? 'font-semibold text-text-primary' : 'text-text-secondary'}`}>{s.tag} · {s.qid}</div>
                    <div className={`[overflow-wrap:anywhere] ${s.text.trim() ? 'text-text-primary' : 'text-text-secondary'}`}>{summary(s.text) || t('inspector.textPlaceholder')}</div>
                  </div>
                  <IconButton size="2xs" tip="none" label={t('inspector.multi.remove', { tag: s.tag, qid: s.qid })} onClick={() => removeSel(s.qid)} data-testid="el-multi-remove"><X size={14} aria-hidden="true" /></IconButton>
                </li>
              ))}
            </ul>
          </div>
          {busy && <p className="type-caption text-warning" data-testid="el-busy">{busyText}</p>}
          {regenSection}
        </div>
      ) : sel.component && !component ? (
        // 共享组件实例里的元素（REQ-EDIT-006）：直改会在下一次写入时被组件展开顶掉，所以不给字段，只给两个出口
        <div ref={bodyRef} tabIndex={-1} className="scroll flex-1 space-y-4 p-3 focus:outline-none">
          <ElementPath sel={sel} onPick={onPathPick} onPeek={onPathPeek} />
          <div className="type-label text-text-secondary">&lt;{sel.tag}&gt; · {sel.qid}</div>
          {busy && <p className="type-caption text-warning" data-testid="el-busy">{busyText}</p>}
          <div className="fill space-y-2 rounded-md p-3 type-label" data-testid="el-component-lock" data-component={sel.component}>
            <p className="leading-(--semantic-typography-body-line-height)"><Trans ns={inspectMessages.ns} i18nKey="inspector.lock.body" components={{ b: <b className="text-text-primary">{sel.component}</b> }} /></p>
            <div className="flex flex-wrap gap-2">
              <Button size="sm" variant="primary" data-testid="el-edit-component" onClick={() => onEditComponent?.(sel.component!)}>{t('inspector.lock.editComponent')}</Button>
              <Button size="sm" data-testid="el-detach" pending={saving} disabled={busy} onClick={() => apply([{ type: 'detach' }], t('inspector.toast.detached'))}>{t('inspector.lock.detach')}</Button>
            </div>
            <p className="text-text-secondary">{t('inspector.lock.detachHint')}</p>
          </div>
        </div>
      ) : (
        <div ref={bodyRef} tabIndex={-1} className="scroll flex-1 space-y-4 p-3 focus:outline-none" data-testid="inspector-body">
          <ElementPath sel={sel} onPick={onPathPick} onPeek={onPathPeek} />
          <div className="type-label text-text-secondary">&lt;{sel.tag}&gt; · {sel.qid}</div>
          {busy && <p className="type-caption text-warning" data-testid="el-busy">{busyText}</p>}
          <div className="space-y-1.5">
            <label htmlFor="el-text" className="block type-label font-semibold text-text-secondary">{t('inspector.text')}</label>
            <Input id="el-text" value={text} onChange={(e) => edit({ text: e.target.value })} placeholder={t('inspector.textPlaceholder')} />
          </div>
          <div className="space-y-1.5">
            <div id="el-classes-label" className="type-label font-semibold text-text-secondary">{t('inspector.classes')}</div>
            <ClassList rows={classRows} onChange={(rows) => edit({ classes: rows })} tokens={tokens} labelledBy="el-classes-label" />
          </div>
          <div className="space-y-1.5">
            <label htmlFor="el-link" className="block type-label font-semibold text-text-secondary">{t('inspector.link', { attr: sel.tag === 'a' ? 'href' : sel.tag === 'form' ? t('inspector.linkSubmitAction') : 'data-href' })}</label>
            <Select id="el-link" data-testid="el-link" value={link || NO_LINK} onChange={(v) => edit({ link: v === NO_LINK ? '' : v })} aria-label={t('inspector.linkTarget')}
              options={[{ value: NO_LINK, label: t('inspector.noLink') }, ...linkOptions.map((r) => ({ value: r, label: r, hint: routes.includes(r) ? undefined : t('inspector.brokenLink') }))]} />
          </div>
          <div className="flex flex-wrap gap-2">
            <Button size="sm" variant="primary" pending={saving} disabled={busy} onClick={save} title={t('inspector.saveTitle', { mod: MOD })} aria-keyshortcuts="Meta+S Control+S">{t('inspector.save')}</Button>
            <Button size="sm" variant="danger-ghost" pending={saving} disabled={busy} onClick={remove} title={t('inspector.deleteTitle')} aria-keyshortcuts="Delete Backspace">{t('inspector.deleteElement')}</Button>
          </div>
          {/* 记为共享组件（REQ-EDIT-006）：把这个元素存成这一端的组件（ADR-043），这一端其他屏里对应的元素（同标签、同层级）可一并换成它。
              目标本身就是组件时不显示——组件里不能再套组件（validateComponentHtml 也会拒） */}
          <div className={`space-y-1.5 border-t border-border-subtle pt-3${component ? ' hidden' : ''}`}>
            <div className="type-label font-semibold text-text-secondary">{t('inspector.make.title')}</div>
            {!making ? (
              <>
                <p className="type-caption text-text-secondary">{t('inspector.make.hint')}</p>
                <Button size="sm" data-testid="el-make-component" disabled={busy} onClick={() => { setMaking(true); setCompName(COMPONENT_NAME_BY_TAG[sel.tag] ?? 'Component'); setCompError(null); }}>{t('inspector.make.open')}</Button>
              </>
            ) : (
              <form className="space-y-2" onSubmit={(e) => { e.preventDefault(); void makeComponent(); }}>
                <label htmlFor="comp-name" className="block type-label text-text-secondary">{t('inspector.make.name')}</label>
                <Input id="comp-name" data-testid="comp-name" value={compName} onChange={(e) => { setCompName(e.target.value); setCompError(null); }} placeholder={t('inspector.make.namePlaceholder')} autoFocus autoComplete="off" spellCheck={false} maxLength={40}
                  aria-invalid={!!compError} aria-describedby={compError ? 'comp-name-error' : undefined} />
                <label className="flex items-start gap-2 type-label">
                  <input type="checkbox" data-testid="comp-apply" checked={compApply} onChange={(e) => setCompApply(e.target.checked)} className="mt-0.5 size-3.5 accent-(--semantic-color-action-link)" />
                  <span className="leading-(--semantic-typography-body-line-height)">{t('inspector.make.apply')}</span>
                </label>
                {compError && <p id="comp-name-error" role="alert" className="type-label text-error">{compError}</p>}
                <div className="flex gap-2">
                  <Button size="sm" variant="primary" type="submit" data-testid="comp-create" pending={compBusy} disabled={!compName.trim() || busy}>{t('inspector.make.submit')}</Button>
                  <Button size="sm" onClick={() => setMaking(false)}>{tc('cancel')}</Button>
                </div>
              </form>
            )}
          </div>
          {regenSection}
          {/* 到草稿本里改（REQ-CORE-043）：只有屏的检查器给这一项（组件不是屏，建不了草稿）。
              共享组件实例里的元素不给：草稿写回原处会被 component-locked 挡掉，是一条走不通的路 */}
          {onForkToSketch && (
            <div className="space-y-1.5 border-t border-border-subtle pt-3">
              <div className="type-label font-semibold text-text-secondary">{t('inspector.fork.title')}</div>
              <p className="type-caption text-text-secondary">{t('inspector.fork.hint')}</p>
              <Button size="sm" data-testid="el-fork-to-sketch" pending={forking} onClick={() => onForkToSketch(sel.qid)}>{t('inspector.fork.title')}</Button>
            </div>
          )}
        </div>
      )}
      {confirmRemove && component && (
        <ConfirmDialog title={t('inspector.confirmRemove.title', { name: component.name })}
          body={component.usedBy.length ? t('inspector.confirmRemove.synced', { count: component.usedBy.length }) : t('inspector.confirmRemove.unsynced')}
          confirmLabel={tc('delete')} onCancel={() => setConfirmRemove(false)}
          onConfirm={async () => { setConfirmRemove(false); await apply([{ type: 'remove' }]); }} />
      )}
    </Panel>
  );
}
