import { and, eq, inArray } from 'drizzle-orm';
import { db, schema } from '../db/client.ts';
import { config } from '../config.ts';
import { emitJobEvent } from '../lib/events.ts';
import { countEn, listJoin, tr } from '../lib/locale.ts';
import { findSession, injectMessage } from '../lib/claudeSessions.ts';
import { findCodexThread, openCodexThread, queueCodexMessage } from '../lib/codexSessions.ts';
import { registerAgentHooks } from '../services/jobs.ts';
import { deriveLinks, priorInstructions } from '../services/screens.ts';
import { componentInstructions, componentUsers } from '../services/components.ts';
import { recordModelCall } from '../services/record.ts';
import type { JobRow } from '../services/projects.ts';
import { priorInstructionsBlock, sketchRules, sketchFrameRule, withUiLanguage, jobLocale, failureText, type AgentTool, type JobKind, type DraftFrame, type DraftFrameChoice } from '@quilt/core';

// 本机 agent 投递（REQ-AGENT-003 / ADR-015 v0.34）：runner=agent 的作业由这里投递到用户选定的本机 Claude Code 会话——
// 往它的 inbox socket 写一行用户消息；会话在自己的窗口里做、经 MCP 回写，最后调 quilt.finish_job 收口。
// Codex 线程（v0.68 ADR-020）：执行 codex queue 排进线程的队列，线程开在哪个 Codex 窗口就由哪个取走；没打开就让桌面版打开它。
// 这里只管三件事：组提示词并投递、计时（30 分钟没收口算失败）、收口时把作业收成终态。
// 回写守卫（带 jobId 的 update_screen 必须传 expectedRevisionId）在 ingestScreen 里，这里只负责把 id 写进提示词。
const timers = new Map<string, NodeJS.Timeout>();
const CJK = /[\u3400-\u9fff]/;
const mcpUrl = () => `http://127.0.0.1:${config.apiPort}/mcp`;

// 没接 quilt MCP 时怎么接：Claude Code 接上后 /mcp 重连即可；Codex 线程在打开时加载 MCP 配置，接入后得新开或重开线程
const MCP_SETUP: Record<AgentTool, (url: string) => string> = {
  'claude-code': (url) => `If this session has no MCP server named "quilt", run \`claude mcp add --transport http quilt ${url}\` and reconnect it (/mcp) before continuing.`,
  codex: (url) => `If this thread has no MCP tools from a server named "quilt", do not attempt the job: tell the user to run \`codex mcp add quilt --url ${url}\` and then start a new Codex thread or reopen this one (MCP servers are loaded when a thread is opened), then send the job again from the Quilt canvas.`,
};

// 子树重生成（REQ-EDIT-002）只动那一块：屏与草稿（REQ-CORE-045）同一句。按住 Shift 选的几块（v1.26 qids）全部列出，
// 一次 patch_screen 每块一条 edit，这一屏只多一版。只改这几块里面（v1.50，同 contract.ts 的 INSIDE_ONE）：非动外面不可时不写，
// 以 finish_job 的 summary「needs outer element」收口，chip 上提示选到外层
const insideOnly = (target: 'screen' | 'draft') => `Change only what is inside the selected element(s): do not change their parents, siblings or anything else on the ${target}, and do not add a <script> that moves elements, reparents them or edits anything outside them. If the instruction can only be done by changing something outside them (moving one to another place in the page, changing the layout of a parent or sibling), do not write anything: call quilt.finish_job with status "failed" and summary "needs outer element".`;
const subtreeScope = (qids: string[], target: 'screen' | 'draft') => `${qids.length > 1
  ? `Scope: rewrite ONLY these ${qids.length} elements (each with its subtree) on the target ${target}, applying the one instruction to each of them: ${qids.map((q) => `data-qid="${q}"`).join(', ')}. Keep every other element identical: change them in ONE quilt.patch_screen call with one edit per element (find = that element's current HTML from quilt.get_screen, replace = its new HTML), so the ${target} gets a single new version, instead of resending the whole ${target}.`
  : `Scope: rewrite ONLY the element with data-qid="${qids[0]}" (and its subtree) on the target ${target}. Keep every other element identical: change it with quilt.patch_screen (find = that element's current HTML from quilt.get_screen, replace = the new HTML) instead of resending the whole ${target}.`} ${insideOnly(target)}`;

async function buildPrompt(job: JobRow): Promise<string> {
  const [project] = await db.select().from(schema.projects).where(eq(schema.projects.id, job.projectId));
  if (job.kind === 'edit_component') return componentPrompt(job, project);
  if (project.kind === 'sketchbook') return sketchPrompt(job, project);
  // generate / edit_screens 带 screenIds；regenerate_subtree 带单个 screenId + qid（只重写该子树），一次改几块时另有 qids
  const input = job.input as { prompt: string; screenIds?: string[]; screenId?: string; qid?: string; qids?: string[]; surfaceId?: string; group?: string };
  const ids = input.screenIds?.length ? input.screenIds : input.screenId ? [input.screenId] : [];
  const screens = ids.length ? await db.select().from(schema.screens).where(inArray(schema.screens.id, ids)) : [];
  // 这一轮落在哪一端（REQ-CORE-049）：造屏取输入里的端（建作业时已定），改屏取目标屏所在的端；会话建新屏要带上它，否则落进第一端
  const surfaceId = input.surfaceId ?? screens[0]?.surfaceId ?? null;
  const [surface] = surfaceId ? await db.select().from(schema.surfaces).where(eq(schema.surfaces.id, surfaceId)) : [];
  const targets = screens.length
    ? screens.map((s) => `- ${s.name} (${s.route}) screenId=${s.id} expectedRevisionId=${s.currentRevisionId ?? 'none'}${s.presentation === 'overlay' ? ' — an OVERLAY screen: keep its root transparent (bg-transparent) and its close action linking back' : ''}`).join('\n')
    : `- none: create new screen(s) with quilt.create_screen (pick routes that do not collide with this surface's app map${surface ? `; pass surfaceId="${surface.id}"${input.group ? ` and group="${input.group}"` : ''}` : ''})`;
  const scope = job.kind === 'regenerate_subtree' && input.qid ? subtreeScope(input.qids ?? [input.qid], 'screen') : '';
  // 每个目标屏此前已生效的用户指令（ADR-012 v0.87）：别的通道、MCP 改过的轮次不在这个会话的记忆里
  const history = job.kind === 'edit_screens' || job.kind === 'regenerate_subtree'
    ? (await Promise.all(screens.map(async (s) => priorInstructionsBlock(`SCREEN "${s.name}" (${s.route})`, await priorInstructions(s.id, s.currentRevisionId)).trim()))).filter(Boolean).join('\n\n')
    : '';
  return [
    `[Quilt] The Quilt canvas delivered a job to this session (job ${job.id}).`,
    `You are working on the Quilt project "${project.name}" (projectId ${project.id}, ${surface?.deviceType ?? project.deviceType}) through the Quilt MCP server "quilt" at ${mcpUrl()}. ${MCP_SETUP[toolOf(job)](mcpUrl())}`,
    surface ? `Surface: "${surface.name}" (surfaceId ${surface.id}, ${surface.deviceType}) — read the contract with quilt.get_design_contract { projectId, surfaceId: "${surface.id}" }: its routes, viewport and app-wide states are this surface's.` : '',
    project.brief ? `App brief: ${project.brief}` : '',
    `Instruction from the user:\n${input.prompt}`,
    history,
    scope,
    `Target screens:\n${targets}`,
    `Rules: pass jobId="${job.id}" on EVERY quilt.update_screen / quilt.create_screen call; for update_screen pass the expectedRevisionId listed above. If you get 409 revision-conflict, call quilt.get_screen and redo the change on the current version.`,
    'Steps: quilt.get_design_contract → read each target screen with quilt.get_screen (the body with data-qid) → make the change → write it back: quilt.patch_screen for a partial change (find/replace, only the changed text), quilt.update_screen for a rewrite, quilt.create_screen for a new screen. The contract\'s tokens and recipes are the shared vocabulary, not a gate: quilt.validate_screen reports deviations as advice — fix dangling routes and anything you did not intend, keep deliberate choices such as a chart library or a colour the tokens cannot express. Keep each call\'s HTML under ~8 KB: a larger screen goes through quilt.create_upload_url + quilt.append_upload chunks and uploadId. Do not modify any files on disk; all output goes through the MCP tools.',
    `When you are done, call quilt.finish_job with jobId="${job.id}" and a one-line summary (status "failed" with the reason if you could not do it). Quilt keeps the job open until this call.`,
  ].filter(Boolean).join('\n\n');
}

// 改组件（v0.99 REQ-EDIT-006）：目标是一个共享组件，不是屏。会话读契约里的组件、改完用带 jobId 的 update_component 写回，
// Quilt 照模型通道那条路确定性回刷所有放着它的屏；组件写法与 componentSystemPrompt 的要求一致（单根、保留 data-slot、导航恰好一条 aria-current）
async function componentPrompt(job: JobRow, project: typeof schema.projects.$inferSelect): Promise<string> {
  const input = job.input as { prompt: string; componentId: string };
  const [comp] = await db.select().from(schema.components).where(and(eq(schema.components.id, input.componentId), eq(schema.components.projectId, project.id)));
  if (!comp) throw new Error('组件已被删除');
  // 组件只属于一端（ADR-043）：契约要按这一端读，sharedComponents 里才有它
  const [surface] = await db.select().from(schema.surfaces).where(eq(schema.surfaces.id, comp.surfaceId));
  const uses = await componentUsers(comp, comp.name);
  const placed = uses.length ? `placed on ${uses.length} screen${uses.length > 1 ? 's' : ''}: ${uses.map((u) => `${u.name} (${u.route})`).join(', ')}` : 'not placed on any screen yet';
  return [
    `[Quilt] The Quilt canvas delivered a job to this session (job ${job.id}).`,
    `You are working on the Quilt project "${project.name}" (projectId ${project.id}, ${surface.deviceType}) through the Quilt MCP server "quilt" at ${mcpUrl()}. ${MCP_SETUP[toolOf(job)](mcpUrl())}`,
    `Surface: "${surface.name}" (surfaceId ${surface.id}, ${surface.deviceType}) — this component belongs to it; only this surface's screens place it.`,
    project.brief ? `App brief: ${project.brief}` : '',
    `Instruction from the user:\n${input.prompt}`,
    priorInstructionsBlock(`COMPONENT "${comp.name}"`, await componentInstructions(project.id, comp.id)).trim(),
    `Target shared component: "${comp.name}" componentId=${comp.id} expectedVersion=${comp.version}, ${placed}.`,
    `Rules: this job changes ONE shared component, not screens. Write it back with quilt.update_component { componentId, html, expectedVersion, jobId="${job.id}" }: Quilt re-bakes every screen that places it, so do not edit those screens' copies with quilt.update_screen / quilt.patch_screen (an edited copy is replaced by the component on the next write). On 409 version-conflict read it again and redo the change on the current version.`,
    'Component HTML: exactly ONE root element (keep its tag unless the instruction requires otherwise); keep every data-slot="…" element; no <script>, no <style>, no data-component element inside. Links to other screens are <a href="/route"> with routes from the app map, and exactly one carries aria-current="page" with the active styling (Quilt decides per screen which one is active); switches within a screen (tabs, segmented controls) work CSS-only.',
    `Steps: quilt.get_design_contract { projectId, surfaceId: "${surface.id}" } → take this component's current html and version from sharedComponents[] (tokens and recipes are the shared vocabulary) → make the change → quilt.update_component. Do not modify any files on disk; all output goes through the MCP tools.`,
    `When you are done, call quilt.finish_job with jobId="${job.id}" and a one-line summary (status "failed" with the reason if you could not do it). Quilt keeps the job open until this call.`,
  ].filter(Boolean).join('\n\n');
}

// 草稿本（REQ-CORE-040 / ADR-030）：会话写的是草稿，不是某个应用的屏。规则与模型通道的草稿提示词同一份（sketchRules / sketchFrameRule）；
// 不调 validate_screen——草稿没有契约可偏离。新草稿恰好一张（INV-CORE-003），route 可省（服务端取 /draft-<n>），画框按根元素的 data-frame 定；
// 改草稿与只改一块（REQ-CORE-045）带 expectedRevisionId，与改屏同一道回写守卫。草稿有参照项目时（REQ-CORE-042 / ADR-033）让会话读那个项目的
// 设计契约照着写，写回仍进草稿本（按参照项目的 prelude 拼装由 ingestScreen 做）
async function sketchPrompt(job: JobRow, project: typeof schema.projects.$inferSelect): Promise<string> {
  const input = job.input as { prompt: string; screenIds?: string[]; screenId?: string; qid?: string; qids?: string[]; frame?: DraftFrameChoice };
  const draftId = job.kind === 'edit_screens' ? input.screenIds?.[0] : job.kind === 'regenerate_subtree' ? input.screenId : undefined;
  const [draft] = draftId ? await db.select().from(schema.screens).where(eq(schema.screens.id, draftId)) : [];
  if (draftId && !draft) throw new Error('草稿已被删除');
  const [ref] = draft?.refProjectId ? await db.select({ id: schema.projects.id, name: schema.projects.name }).from(schema.projects).where(eq(schema.projects.id, draft.refProjectId)) : [];
  const frame: DraftFrameChoice = draft ? ((draft.frame as DraftFrame | null) ?? 'auto') : (input.frame ?? 'auto');
  const task = draft
    ? [
      priorInstructionsBlock(`DRAFT "${draft.name}"`, await priorInstructions(draft.id, draft.currentRevisionId)).trim(),
      job.kind === 'regenerate_subtree' && input.qid ? subtreeScope(input.qids ?? [input.qid], 'draft') : '',
      `Target draft: "${draft.name}" screenId=${draft.id} expectedRevisionId=${draft.currentRevisionId ?? 'none'}`,
      `Steps: read the draft with quilt.get_screen (the body with data-qid) → change what the instruction asks and keep everything else identical, including the root's data-frame → write it back with quilt.patch_screen { screenId, expectedRevisionId, edits:[{ find, replace }], jobId: "${job.id}" } for a partial change (only the changed text) or quilt.update_screen { projectId: "${project.id}", screenId, html, expectedRevisionId, jobId: "${job.id}" } for a rewrite. On 409 revision-conflict call quilt.get_screen and redo the change on the current version.`,
    ]
    : [`Steps: write exactly ONE new draft with quilt.create_screen { projectId: "${project.id}", name, html, jobId: "${job.id}" } — name is a short title for the request, in its language; route may be omitted (Quilt assigns one). Do not create a second draft and do not touch the other drafts.`];
  const style = ref
    ? `This draft is made for the Quilt project "${ref.name}" (its REFERENCE PROJECT): read that project's design system with quilt.get_design_contract { projectId: "${ref.id}" } (designMd, colorClasses, components, routes) and follow it as the rules below say. Only read that project — the draft is written back into the sketchbook, never into "${ref.name}". Do not call quilt.validate_screen.`
    : 'The sketchbook is a free-form scratch pad, not an app: each draft is ONE standalone component or page whose style follows only the user\'s request. It has no design system — do not call quilt.get_design_contract or quilt.validate_screen.';
  return [
    `[Quilt] The Quilt canvas delivered a job to this session (job ${job.id}).`,
    `You are working in the user's Quilt sketchbook (projectId ${project.id}) through the Quilt MCP server "quilt" at ${mcpUrl()}. ${MCP_SETUP[toolOf(job)](mcpUrl())}`,
    style,
    `Instruction from the user:\n${input.prompt}`,
    ...task,
    sketchRules(!!ref),
    sketchFrameRule(frame),
    'Keep each call\'s HTML under ~8 KB: a larger draft goes through quilt.create_upload_url + quilt.append_upload chunks and uploadId. Do not modify any files on disk; all output goes through the MCP tools.',
    `When you are done, call quilt.finish_job with jobId="${job.id}" and a one-line summary (status "failed" with the reason if you could not do it). Quilt keeps the job open until this call.`,
  ].filter(Boolean).join('\n\n');
}

const toolOf = (job: JobRow): AgentTool => ((job.input as { runner?: { tool?: AgentTool } }).runner?.tool === 'codex' ? 'codex' : 'claude-code');

function disarm(jobId: string) { const t = timers.get(jobId); if (t) { clearTimeout(t); timers.delete(jobId); } }
function arm(job: JobRow) {
  disarm(job.id);
  const elapsed = job.startedAt ? Date.now() - new Date(job.startedAt).getTime() : 0;
  const remaining = Math.max(1000, config.agentJobTimeoutMs - elapsed);
  const t = setTimeout(() => { void finishAgentJob(job, 'failed', { errorClass: 'timeout', message: `投递后 ${config.agentJobTimeoutMs / 60000} 分钟没有收口（quilt.finish_job），视为未完成` }).catch((e) => console.error(`[agent ${job.id}]`, e)); }, remaining);
  t.unref();
  timers.set(job.id, t);
}

/** 收口：running → succeeded / failed。screenIds = 本作业名下修订所在屏；已被取消（不再 running）时返回 false 不动 */
export async function finishAgentJob(job: JobRow, status: 'succeeded' | 'failed', extra: Record<string, unknown>): Promise<boolean> {
  disarm(job.id);
  const revs = await db.select({ screenId: schema.screenRevisions.screenId }).from(schema.screenRevisions).where(eq(schema.screenRevisions.jobId, job.id));
  const screenIds = Array.from(new Set(revs.map((r) => r.screenId)));
  const done = await db.transaction(async (tx) => {
    const [cur] = await tx.select({ output: schema.generationJobs.output }).from(schema.generationJobs).where(eq(schema.generationJobs.id, job.id));
    const output = { ...((cur?.output as Record<string, unknown> | null) ?? {}), screenIds, ...extra };
    const [updated] = await tx.update(schema.generationJobs).set({ status, finishedAt: new Date(), output })
      .where(and(eq(schema.generationJobs.id, job.id), eq(schema.generationJobs.status, 'running'))).returning();
    if (!updated) return false;
    // 回执按作业的语言（REQ-CORE-046）：收口可能来自会话的 MCP 调用（那个请求的语言不算数）或超时计时器
    const locale = jobLocale(job) ?? 'zh';
    const names = screenIds.length ? listJoin((await tx.select({ name: schema.screens.name }).from(schema.screens).where(inArray(schema.screens.id, screenIds))).map((s) => s.name), locale) : '';
    const summary = typeof extra.summary === 'string' && extra.summary ? tr(`：${extra.summary}`, `: ${extra.summary}`, locale) : '';
    // 改组件（v0.99）：组件名由带 jobId 的 update_component 记进 output；没记上就是会话没写组件
    const component = job.kind === 'edit_component' ? (output as { component?: string }).component : undefined;
    const reason = String(extra.message ?? extra.errorClass ?? '');
    // 失败原因是原始原因，Quilt 自己写的一律中文：英文回执里的中文原因交给 failureText 译，不夹进英文句子；会话自己写的原因照登
    const failed = locale === 'en' && CJK.test(reason)
      ? failureText(job.kind as JobKind, String(extra.errorClass ?? 'agent'), reason, 0, 'en')
      : tr(`本机 agent 未完成（${reason}）`, `The local agent did not finish (${reason})`, locale);
    const n = screenIds.length;
    const content = status !== 'succeeded' ? failed
      : job.kind === 'edit_component' ? (component
        ? tr(`本机 agent 已更新组件「${component}」，同步 ${n} 屏${names ? `（${names}）` : ''}${summary}`, `The local agent updated component “${component}” and synced ${countEn(n, 'screen')}${names ? ` (${names})` : ''}${summary}`, locale)
        : tr(`本机 agent 已完成（没有改组件）${summary}`, `The local agent finished without changing the component${summary}`, locale))
      : n ? tr(`本机 agent 已完成：更新了 ${n} 屏（${names}）${summary}`, `The local agent finished: updated ${countEn(n, 'screen')} (${names})${summary}`, locale)
      : tr(`本机 agent 已完成（没有回写屏幕）${summary}`, `The local agent finished without writing back any screens${summary}`, locale);
    await tx.update(schema.messages).set({ content, affectedScreenIds: screenIds }).where(and(eq(schema.messages.jobId, job.id), eq(schema.messages.role, 'assistant')));
    if (screenIds.length) { await deriveLinks(tx, job.projectId); await tx.update(schema.projects).set({ updatedAt: new Date() }).where(eq(schema.projects.id, job.projectId)); }
    return true;
  });
  if (done) await emitJobEvent(job.id, status, { ...(status === 'failed' ? { errorClass: extra.errorClass, message: extra.message } : {}), screenIds });
  return done;
}

export async function deliverAgentJob(jobId: string): Promise<void> {
  const [job] = await db.select().from(schema.generationJobs).where(eq(schema.generationJobs.id, jobId));
  if (!job || job.status !== 'queued' || job.runner !== 'agent') return;
  const [claimed] = await db.update(schema.generationJobs).set({ status: 'running', startedAt: new Date() })
    .where(and(eq(schema.generationJobs.id, jobId), eq(schema.generationJobs.status, 'queued'))).returning();
  if (!claimed) return;
  // 领取即开始计时（§16 v1.03）：投递途中写库或发事件出错时也有人收口，不停在 running
  arm(claimed);
  const sessionId = (claimed.input as { runner?: { sessionId?: string } }).runner?.sessionId ?? '';
  const tool = toolOf(claimed);
  const claude = tool === 'claude-code' ? await findSession(sessionId) : null;
  const codex = tool === 'codex' ? await findCodexThread(sessionId) : null;
  const session = claude ?? codex;
  if (!session) { await finishAgentJob(claimed, 'failed', { errorClass: 'agent', message: '会话已关闭或不存在，没有投递出去' }); return; }
  let prompt: string | null = null;
  const startedAt = new Date();
  try {
    // 网页端建的作业带界面语言（REQ-CORE-046）：指令末尾补同一句语言要求
    prompt = withUiLanguage(await buildPrompt(claimed), claimed);
    if (claude) await injectMessage(claude.socketPath, prompt);
    else if (codex) await queueCodexMessage(codex.sessionId, prompt);
  } catch (e) {
    if (prompt) await recordDelivery(claimed, tool, prompt, startedAt, (e as Error).message);
    await finishAgentJob(claimed, 'failed', { errorClass: 'agent', message: `投递失败：${(e as Error).message}` }); return;
  }
  await recordDelivery(claimed, tool, prompt, startedAt, null);
  // 线程没在任何 Codex 窗口里打开：消息只会躺在队列里，让桌面版打开它（会切到前台）才会被取走。
  // 打不开（只装了 CLI / VS Code 插件）不算投递失败：消息已经在队列里，之后在哪个窗口打开这个线程就由哪个窗口执行，
  // 作业照常等它收口——标成失败的话，那一轮的回写与收口全被 409 job-finished 挡掉
  let opened = false; let openError: string | null = null;
  if (codex && !codex.open) {
    try { await openCodexThread(codex.sessionId); opened = true; }
    catch (e) { openError = (e as Error).message; }
  }
  // Codex 线程没起过名时 name 是标题（首条消息），比 UUID 好认，照用
  const delivery = { tool, sessionId: session.sessionId, name: session.named || tool === 'codex' ? session.name : session.sessionId, deliveredAt: new Date().toISOString(), ...(tool === 'codex' ? { opened, ...(openError ? { openError } : {}) } : {}) };
  await db.update(schema.generationJobs).set({ output: { delivery } }).where(eq(schema.generationJobs.id, jobId));
  if (openError) {
    await db.update(schema.messages).set({ content: tr(`已排进本机 Codex 线程「${delivery.name}」的队列，但没能让 Codex 桌面版打开它：在 Codex 里打开这个线程后它就会执行，做完经 MCP 收口（原因：${openError}）`, `Queued in the local Codex thread “${delivery.name}”, but Quilt could not get the Codex desktop app to open it: open this thread in Codex and it will run, then report back through MCP (reason: ${openError})`, jobLocale(claimed) ?? 'zh') })
      .where(and(eq(schema.messages.jobId, jobId), eq(schema.messages.role, 'assistant')));
  }
  await emitJobEvent(jobId, 'progress', { stage: 'delivered', session: delivery.name });
  arm({ ...claimed, output: { delivery } });
}

// 使用记录（REQ-CORE-047）：交给本机会话的作业不经 llmCall，投递出去的那段指令记一条 purpose=agent 的模型调用
function recordDelivery(job: JobRow, tool: AgentTool, prompt: string, startedAt: Date, error: string | null): Promise<void> {
  const imageKeys = (job.input as { imageKeys?: string[] }).imageKeys ?? [];
  return recordModelCall({
    userId: job.createdBy, jobId: job.id, projectId: job.projectId, seq: 1, purpose: 'agent', runner: job.runner, driver: tool, model: null,
    ok: !error, error, attempts: [{ attempt: 1, ok: !error, ...(error ? { error } : {}), at: new Date().toISOString() }], tokensIn: 0, tokensOut: 0, imageKeys,
    system: null, prompt, response: null, startedAt, finishedAt: new Date(),
  });
}

export function cancelAgentJob(jobId: string) { disarm(jobId); }

// 启动：注册挂钩；上次进程没跑完的 running agent 作业按 startedAt 重新计时（会话还在外面干活，不标失败）
export async function startAgentDelivery() {
  registerAgentHooks({ run: (id) => { void deliverAgentJob(id).catch((e) => console.error(`[agent ${id}]`, e)); }, cancel: cancelAgentJob });
  const running = await db.select().from(schema.generationJobs).where(and(eq(schema.generationJobs.status, 'running'), eq(schema.generationJobs.runner, 'agent')));
  for (const j of running) arm(j);
  if (running.length) console.log(`[agent] re-armed ${running.length} delivered job(s)`);
}
