import { Hono, type Context } from 'hono';
import { streamSSE } from 'hono/streaming';
import { and, eq, desc, asc, lt, inArray, isNull } from 'drizzle-orm';
import { LINK_REPAIR_PROMPT, CONVENTIONS_REGENERATE_PROMPT, ROUND_PRESET_PROMPTS, missingPagePrompt, variantPrompt, presetPrompt, presetNote, createProjectSchema, createJobRequestSchema, jobInputSchemas, createMessageSchema, retryMessageSchema, createAttachmentSchema, updateProjectSchema, cursorQuerySchema, listJobsQuerySchema, type MessageDto, type LinkDto, type CreateJobInput, type JobKind, type ProjectEventDto, type Runner, createPresetSchema, applyPresetSchema, L, presenceInputSchema, createSurfaceSchema, updateSurfaceSchema } from '@quilt/core';
import { db, schema } from '../../db/client.ts';
import { parseBody, parseQuery, requireUser, type Env } from '../app.ts';
import { createProject, deleteProject, getProjectDetail, listProjects, ownedProject, updateProject, projectDto, designSystemDto, jobDto } from '../../services/projects.ts';
import { createJob, listJobs } from '../../services/jobs.ts';
import { createUpload, dtos as attachmentDtos, resolveForMessage, type StoredAttachment } from '../../services/attachments.ts';
import { createAsset, deleteAsset, listAssets } from '../../services/assets.ts';
import { applyPreset, createPreset, deletePreset, listPresets } from '../../services/presets.ts';
import { listChannels } from '../../services/channels.ts';
import { createSurface, updateSurface, deleteSurface, surfaceDto, surfaceFor } from '../../services/surfaces.ts';
import { assertSketchbookMessage, isSketchbook } from '../../services/sketchbook.ts';
// 聊天通道（REQ-CORE-023）：Agent SDK 只认 Claude——必须是 agent-sdk 通道；缺省取第一条已验证的，一条都没有就点名去设置页加
const CHAT_CHANNEL_HINT = L('聊天需要「本机 Claude 订阅」的模型：去设置页添加并验证一个', 'Chat needs a Local Claude subscription model: add and verify one in Settings');
async function chatRunner(userId: string, runner: Runner | undefined): Promise<Runner> {
  const mine = await listChannels(userId);
  if (runner) {
    const ok = (runner.kind === 'channel' && mine.find((c) => c.id === runner.channelId)?.kind === 'agent-sdk') || (runner.kind === 'model' && runner.driver === 'agent-sdk');
    if (!ok) throw problems.validation([{ path: 'runner', message: CHAT_CHANNEL_HINT }]);
    return runner;
  }
  const ch = mine.find((c) => c.kind === 'agent-sdk' && c.status === 'verified');
  if (!ch) throw problems.validation([{ path: 'runner', message: CHAT_CHANNEL_HINT }]);
  return { kind: 'channel', channelId: ch.id };
}
import { problems } from '../../lib/errors.ts';
import { findSession } from '../../lib/claudeSessions.ts';
import { findCodexThread } from '../../lib/codexSessions.ts';
import { subscribeProject } from '../../lib/events.ts';
import { leavePresence, presenceSnapshot, subscribePresence, updatePresence } from '../../lib/presence.ts';
import { countEn, tr } from '../../lib/locale.ts';

// 本机 agent 作业的助手回执：写明投给了谁。Claude Code 会话没起过名时显示 UUID；Codex 线程没起过名时 name 就是标题，照用（v0.68）
async function deliveredText(runner?: { tool?: string; sessionId?: string }): Promise<string> {
  const id = runner?.sessionId ?? '';
  if (runner?.tool === 'codex') {
    const name = (await findCodexThread(id))?.name ?? id;
    return tr(`已投递到本机 Codex 线程「${name}」：它做完会经 MCP 收口，结果回写到画布`, `Delivered to the local Codex thread “${name}”: it reports back through MCP when done, and the results land on the canvas`);
  }
  const s = await findSession(id);
  const name = s ? (s.named ? s.name : s.sessionId) : id;
  return tr(`已投递到本机 Claude Code 会话「${name}」：它做完会经 MCP 收口，结果回写到画布`, `Delivered to the local Claude Code session “${name}”: it reports back through MCP when done, and the results land on the canvas`);
}

export const projectRoutes = new Hono<Env>();

// API-CORE-003
projectRoutes.post('/v1/projects', async (c) => {
  const user = requireUser(c);
  const input = await parseBody(c, createProjectSchema);
  const { project, designSystem, surfaces } = await createProject(user.id, input);
  return c.json({ project: projectDto(project), designSystem: designSystemDto(designSystem), surfaces: surfaces.map(surfaceDto) }, 201);
});

// API-CORE-054：端的增删改（REQ-CORE-049、REQ-CORE-051）
projectRoutes.post('/v1/projects/:projectId/surfaces', async (c) => {
  const user = requireUser(c);
  const input = await parseBody(c, createSurfaceSchema);
  return c.json({ surface: surfaceDto(await createSurface(user.id, c.req.param('projectId'), input)) }, 201);
});
projectRoutes.patch('/v1/surfaces/:surfaceId', async (c) => {
  const user = requireUser(c);
  const patch = await parseBody(c, updateSurfaceSchema);
  return c.json({ surface: surfaceDto(await updateSurface(user.id, c.req.param('surfaceId'), patch)) });
});
projectRoutes.delete('/v1/surfaces/:surfaceId', async (c) => {
  await deleteSurface(requireUser(c).id, c.req.param('surfaceId'));
  return c.body(null, 204);
});

// API-CORE-005
projectRoutes.get('/v1/projects', async (c) => {
  const user = requireUser(c);
  const q = parseQuery(c, cursorQuerySchema);
  c.header('Cache-Control', 'no-store');
  return c.json(await listProjects(user.id, q.cursor, q.limit));
});

// API-CORE-004
projectRoutes.get('/v1/projects/:projectId', async (c) => {
  const user = requireUser(c);
  c.header('Cache-Control', 'private, no-store');
  return c.json(await getProjectDetail(user.id, c.req.param('projectId')));
});

// API-CORE-027：应用简介 / 样板屏 / 改名（REQ-CORE-016）
projectRoutes.patch('/v1/projects/:projectId', async (c) => {
  const user = requireUser(c);
  const patch = await parseBody(c, updateProjectSchema);
  return c.json({ project: projectDto(await updateProject(user.id, c.req.param('projectId'), patch)) });
});

// API-CORE-006。非对话发起的作业也写进对话记录，让回刷/导出/局部重生成/懒生成在面板里有可见反馈。
// 系统拼的提示词后面接了「修改」时写的附加要求（REQ-CORE-026 v0.74），描述里一并写出
const withNote = (note: string | null, sep: string) => (note ? `${sep}${note}` : '');
function describeJob(input: CreateJobInput): string | null {
  switch (input.kind) {
    case 'generate': {
      const { variantOf, variantName, route, prompt, count, versions } = input.input;
      if (variantOf) return tr(`出「${variantName}」状态变体：${prompt}`, `Create the “${variantName}” state variant: ${prompt}`);
      if (route) {
        const note = presetNote(prompt, missingPagePrompt(route));
        return tr(`生成缺失的页面 ${route}${withNote(note, '：')}`, `Generate the missing page ${route}${withNote(note, ': ')}`);
      }
      return tr(`新建${count === 'auto' ? '一组屏' : count > 1 ? ` ${count} 屏` : '一屏'}${versions > 1 ? `（${versions} 版候选）` : ''}：${prompt}`,
        `Generate ${count === 'auto' ? 'a set of screens' : count > 1 ? `${count} screens` : 'a screen'}${versions > 1 ? ` (${versions} candidates)` : ''}: ${prompt}`);
    }
    case 'regenerate_subtree': return tr(`重生成一块：${input.input.prompt}`, `Regenerate one block: ${input.input.prompt}`);
    case 'apply_design_system': return input.input.screenIds === 'all'
      ? tr('把最新设计系统回刷到所有屏', 'Re-apply the latest design system to all screens')
      : tr(`把最新设计系统回刷到 ${input.input.screenIds.length} 屏`, `Re-apply the latest design system to ${countEn(input.input.screenIds.length, 'screen')}`);
    case 'propose_design_system': return tr(`提炼设计系统约定：${input.input.instruction}`, `Distill design system conventions: ${input.input.instruction}`);
    case 'export_prototype': return input.input.screenId ? tr('下载草稿', 'Download the draft') : tr('导出单文件原型', 'Export a single-file prototype');
    case 'propose_states': return tr('建议这一端的状态', 'Suggest states for this surface');
    case 'edit_screens': {
      const n = input.input.screenIds.length;
      const link = presetNote(input.input.prompt, LINK_REPAIR_PROMPT);
      const conv = presetNote(input.input.prompt, CONVENTIONS_REGENERATE_PROMPT);
      if (link !== null) return tr(`接上跳转：把 ${n} 屏的按钮 / 表单连上路由${withNote(link, '。附加要求：')}`, `Connect links: wire the buttons / forms on ${countEn(n, 'screen')} to routes${withNote(link, '. Extra requirements: ')}`);
      if (conv !== null) return tr(`按新约定重生成 ${n} 屏${withNote(conv, '。附加要求：')}`, `Regenerate ${countEn(n, 'screen')} with new conventions${withNote(conv, '. Extra requirements: ')}`);
      return input.input.prompt;
    }
    case 'chat': return input.input.prompt;
    case 'edit_component': return tr(`改组件：${input.input.prompt}`, `Edit component: ${input.input.prompt}`);
    default: return null;
  }
}
projectRoutes.post('/v1/projects/:projectId/jobs', async (c) => {
  const user = requireUser(c);
  const project = await ownedProject(user.id, c.req.param('projectId'));
  const { attachmentIds, ...rest } = await parseBody(c, createJobRequestSchema);
  const input = rest as CreateJobInput;
  // 参考图（API-CORE-006）：同发消息，id 解析成 input.imageKeys、也挂在这一轮的用户消息上；这种作业的输入没有 imageKeys 就不收
  if (attachmentIds?.length && !('imageKeys' in jobInputSchemas[input.kind].shape)) throw problems.validation([{ path: 'attachmentIds', message: L('这种作业不收参考图', 'This kind of job does not take reference images') }]);
  const attachments = await resolveForMessage(project.id, attachmentIds);
  if (attachments.length) (input.input as { imageKeys?: string[] }).imageKeys = attachments.map((a) => a.key);
  // 新草稿的参照项目（REQ-CORE-042）：同 API-CORE-010，得是本人的普通项目
  const ref = input.kind === 'generate' ? input.input.refProjectId : undefined;
  if (ref && (await ownedProject(user.id, ref)).kind !== 'app') throw problems.notFound();
  const content = describeJob(input);
  // 输入里带的通道决定执行者：本机 agent（如检查器里选了会话的子树重生成）投递到会话，其余入 worker 队列
  const jobRunner = (input.input as { runner?: { kind?: string; tool?: string; sessionId?: string } }).runner;
  const agent = jobRunner?.kind === 'agent';
  const { job, assistantMessage, reused } = await createJob({ user, projectId: project.id, input, idempotencyKey: c.req.header('idempotency-key') ?? null, requestId: c.get('requestId'), runner: agent ? 'agent' : 'model', withMessage: content ? { content, attachments } : undefined });
  if (agent && assistantMessage && !reused) {
    await db.update(schema.messages).set({ content: await deliveredText(jobRunner) }).where(eq(schema.messages.id, assistantMessage.id));
  }
  return c.json({ job: jobDto(job) }, reused ? 200 : 202);
});

// API-CORE-010：消息驱动作业。动词由目标决定（v0.31）：有目标屏 → edit_screens；无 → generate。
projectRoutes.post('/v1/projects/:projectId/messages', async (c) => {
  const user = requireUser(c);
  const project = await ownedProject(user.id, c.req.param('projectId'));
  const body = await parseBody(c, createMessageSchema);
  // 草稿本只受理单屏单版的造与改，画框只给草稿本（REQ-CORE-040）：在拼作业之前按请求字段点名
  assertSketchbookMessage(project, body);
  // 新草稿的参照项目（REQ-CORE-042）：规则同 API-CORE-012，得是本人的普通项目
  if (body.refProjectId && (await ownedProject(user.id, body.refProjectId)).kind !== 'app') throw problems.notFound();
  // 新屏落在哪一端（REQ-CORE-049）：这一端还没有屏时一句话出一组（count auto）
  const surfaceId = !isSketchbook(project) ? (await surfaceFor(project.id, body.surfaceId)).id : undefined;
  const screenCount = (await db.select({ id: schema.screens.id }).from(schema.screens).where(surfaceId ? eq(schema.screens.surfaceId, surfaceId) : eq(schema.screens.projectId, project.id))).length;
  const targets = body.targetScreenIds?.length ? body.targetScreenIds : null;
  // 共享组件目标（REQ-EDIT-006）：只有组件、没有屏也没有锚点 = 改这个组件（恰好 1 个）；其余情况它们的完整 HTML 进上下文
  const compTargets = body.mode !== 'chat' && body.targetComponentIds?.length ? body.targetComponentIds : null;
  if (compTargets) await assertOwnComponents(project.id, compTargets);
  // 「修改」还原的隐藏参数（REQ-CORE-026 v0.74）：出变体 / 补缺失页是钉死路由的造，补链 / 按新约定重生成是改；聊天时忽略
  const chat = body.mode === 'chat';
  const pinned = !chat && !!(body.variantOf || body.route);
  const preset = chat ? undefined : body.preset;
  if (pinned && targets) throw problems.validation([{ path: 'targetScreenIds', message: L('出变体 / 补缺失页是造屏，不能同时带目标屏', 'A state variant or a missing page generates a new screen, so it cannot also have target screens') }]);
  if (!chat && body.variantOf && body.route) throw problems.validation([{ path: 'route', message: L('出变体与补缺失页不能同时给', 'A state variant and a missing page cannot be given together') }]);
  if (preset && (!targets || pinned)) throw problems.validation([{ path: 'targetScreenIds', message: L('接上跳转 / 按新约定重生成要带目标屏', 'Connect links and Regenerate with new conventions need target screens') }]);
  const editComponent = !!compTargets && !targets && !body.anchor && !pinned;
  if (editComponent && compTargets!.length !== 1) throw problems.validation([{ path: 'targetComponentIds', message: L('一次只能改一个组件', 'You can edit only one component at a time') }]);
  // 参考图（REQ-CORE-012）：先把 id 解析成真实存在的对象，取不到就判非法——
  // 用户看得见自己贴了图，静默丢掉比报错更糟
  // 通道是否属于本人、带图时是否支持视觉由 createJob 统一查（CH-2）
  const attachments = await resolveForMessage(project.id, body.attachmentIds);
  // 聊天（REQ-CORE-023 v0.45）：不看目标——选中的屏只是上下文提示；通道必须是本机 Claude 订阅
  const runner = body.mode === 'chat' ? await chatRunner(user.id, body.runner) : body.runner;
  const imageKeys = attachments.length ? attachments.map((a) => a.key) : undefined;
  const versions = body.versions ?? 1;
  const componentIds = compTargets ?? undefined;
  const input: CreateJobInput = body.mode === 'chat'
    ? { kind: 'chat', input: { prompt: body.content, screenIds: targets ?? undefined, runner, imageKeys } }
    : editComponent
    ? { kind: 'edit_component', input: { componentId: compTargets![0], prompt: body.content, runner, imageKeys } }
    : targets
    ? { kind: 'edit_screens', input: { prompt: preset ? presetPrompt(ROUND_PRESET_PROMPTS[preset], body.content) : body.content, screenIds: targets, versions, runner, imageKeys, componentIds } }
    : body.variantOf
    ? { kind: 'generate', input: { prompt: body.content || variantPrompt(body.variantName!), count: 1, versions, variantOf: body.variantOf, variantName: body.variantName, runner, imageKeys, componentIds } }
    : body.route
    ? { kind: 'generate', input: { prompt: presetPrompt(missingPagePrompt(body.route), body.content), count: 1, versions, route: body.route, fromScreenId: body.fromScreenId, runner, imageKeys, componentIds, surfaceId: body.surfaceId } }
    : { kind: 'generate', input: { prompt: body.content, count: body.count ?? (screenCount === 0 && !isSketchbook(project) ? 'auto' : 1), versions, anchor: body.anchor, runner, imageKeys, componentIds, frame: body.frame, refProjectId: body.refProjectId, surfaceId } };
  // 带隐藏参数的轮次，消息正文按 API-CORE-006 的口径写成描述（正文是提示词还是附加要求，由作业输入反解）
  const content = pinned || preset ? describeJob(input)! : body.content;
  // 通道选「交给本机 Claude Code」（REQ-CORE-011 / ADR-015 v0.34）：同样是作业（runner=agent），由 agentDelivery 投递到选中的会话，
  // 不入 worker 队列、不记 LLM 用量；助手消息在会话收口（quilt.finish_job）时回填。
  const [res, status] = await startRound(c, user, project.id, input, runner, { content, attachments }, targets);
  return c.json(res, status);
});

// 组件目标（发消息）与原作业里的组件（重试，API-CORE-034 v0.77）同一句 400：得都还在本项目里
async function assertOwnComponents(projectId: string, ids: string[]) {
  const want = Array.from(new Set(ids));
  const mine = await db.select({ id: schema.components.id }).from(schema.components).where(and(eq(schema.components.projectId, projectId), inArray(schema.components.id, want)));
  if (mine.length !== want.length) throw problems.validation([{ path: 'targetComponentIds', message: L('有组件不属于这个项目或已被删除', 'Some components are not in this project or were deleted') }]);
}

// 建一轮（消息 + 作业）并给出响应体：发消息与重试共用。本机 agent 的轮次助手回执立刻写明投给了谁
async function startRound(c: Context<Env>, user: ReturnType<typeof requireUser>, projectId: string, input: CreateJobInput, runner: Runner | undefined, message: { content: string; attachments: StoredAttachment[] }, targets: string[] | null) {
  const agent = runner?.kind === 'agent';
  const { job, userMessage, assistantMessage, reused } = await createJob({ user, projectId, input, idempotencyKey: c.req.header('idempotency-key') ?? null, requestId: c.get('requestId'), runner: agent ? 'agent' : 'model', withMessage: message });
  if (reused) {
    const msgs = await db.select().from(schema.messages).where(eq(schema.messages.jobId, job.id));
    const u = msgs.find((m) => m.role === 'user'); const a = msgs.find((m) => m.role === 'assistant');
    return [{ userMessage: u && await messageDto(u), assistantMessage: a && await messageDto(a), job: jobDto(job) }, 200] as const;
  }
  if (agent) {
    const [assistant] = await db.update(schema.messages).set({ content: await deliveredText(runner?.kind === 'agent' ? runner : undefined), affectedScreenIds: targets ?? [] }).where(eq(schema.messages.id, assistantMessage!.id)).returning();
    return [{ userMessage: await messageDto(userMessage!), assistantMessage: await messageDto(assistant), job: jobDto(job) }, 202] as const;
  }
  return [{ userMessage: await messageDto(userMessage!), assistantMessage: await messageDto(assistantMessage!), job: jobDto(job) }, 202] as const;
}

// API-CORE-034（v0.72 REQ-CORE-026）：重试一轮。复制原作业输入、只换通道——系统代发的轮次（补链、按新约定重生成）
// 消息正文是描述而不是提示词，所以不能按消息正文重拼请求；参考图按 id 复用，正文已不在存储里时同发消息一样报 400
const RETRYABLE: JobKind[] = ['generate', 'edit_screens', 'edit_component', 'chat'];
projectRoutes.post('/v1/projects/:projectId/messages/:messageId/retry', async (c) => {
  const user = requireUser(c);
  const project = await ownedProject(user.id, c.req.param('projectId'));
  const body = await parseBody(c, retryMessageSchema);
  const [msg] = await db.select().from(schema.messages).where(and(eq(schema.messages.id, c.req.param('messageId')), eq(schema.messages.projectId, project.id), eq(schema.messages.role, 'user')));
  const [old] = msg?.jobId ? await db.select().from(schema.generationJobs).where(eq(schema.generationJobs.id, msg.jobId)) : [];
  if (!msg || !old) throw problems.notFound();
  if (!RETRYABLE.includes(old.kind as JobKind)) throw problems.validation([{ path: 'messageId', message: L('这一轮不能重试', 'This round cannot be retried') }]);
  if (old.status === 'queued' || old.status === 'running') throw problems.jobNotFinished();
  const prev = old.input as { runner?: Runner; screenIds?: string[]; componentId?: string; componentIds?: string[] };
  // 原作业的目标可能已被删：组件在这里查（与发消息同一句 400），目标屏与 variantOf 由 createJob 查（404 / 422）
  const comps = [...(prev.componentId ? [prev.componentId] : []), ...(prev.componentIds ?? [])];
  if (comps.length) await assertOwnComponents(project.id, comps);
  const requested = body.runner ?? prev.runner;
  const attachments = await resolveForMessage(project.id, (msg.attachments as StoredAttachment[]).map((a) => a.id));
  const runner = old.kind === 'chat' ? await chatRunner(user.id, requested) : requested;
  const input = { kind: old.kind, input: { ...prev, runner, imageKeys: attachments.length ? attachments.map((a) => a.key) : undefined } } as CreateJobInput;
  const [res, status] = await startRound(c, user, project.id, input, runner, { content: msg.content, attachments }, prev.screenIds ?? null);
  return c.json(res, status);
});

// API-CORE-029：作业列表（agent 面板：本机 agent 作业的状态 / 日志尾）
// API-CORE-031（v0.34）：删项目。有进行中的作业 409 /errors/project-busy
projectRoutes.delete('/v1/projects/:projectId', async (c) => {
  await deleteProject(requireUser(c).id, c.req.param('projectId'));
  return c.body(null, 204);
});

// API-CORE-030（v0.34）：项目级事件流——本机会话经 MCP 回写、别处建的作业、截图就绪都从这里通知画布。
// 不落表不续传：事件只是「有变化」的提示，画布收到就整体刷新；断线后画布重连，每次重连成功再整体重取一次补上断线期间的变化。
// 协作显示（v1.32 API-CORE-053）的 presence / presence_left 走进程内广播，开流先补上此刻在线的人；有事件就写（光标按批推会一顿一顿的）。
// 同一个标签页的 presence / presence_left 在队列里只留最新一条：连接卡在写上（对方合盖、TCP 没断）时队列不会按光标频率一直涨
projectRoutes.get('/v1/projects/:projectId/events', async (c) => {
  const user = requireUser(c);
  const project = await ownedProject(user.id, c.req.param('projectId'));
  return streamSSE(c, async (stream) => {
    let open = true;
    const queue: { type: string; data: unknown }[] = [];
    let wake: (() => void) | null = null;
    const clientOf = (e: { type: string; data: unknown }) => (e.type === 'presence' || e.type === 'presence_left' ? (e.data as { clientId: string }).clientId : null);
    const push = (e: { type: string; data: unknown }) => {
      const id = clientOf(e);
      if (id) { const i = queue.findIndex((x) => clientOf(x) === id); if (i >= 0) queue.splice(i, 1); }
      queue.push(e); wake?.();
    };
    const unsubscribe = await subscribeProject(project.id, push);
    const unsubscribePresence = subscribePresence(project.id, push);
    stream.onAbort(() => { open = false; unsubscribe(); unsubscribePresence(); wake?.(); });
    // 先写一行注释：经 Vite 代理时响应头要等第一次写才发出去，不写的话 EventSource 的 open 要等第一个 ping（15 s）
    await stream.write(': open\n\n');
    for (const e of presenceSnapshot(project.id)) push(e);
    while (open) {
      if (!queue.length) {
        // 等下一条事件或 15 s，到点还没有就写 ping
        await new Promise<void>((resolve) => {
          const timer = setTimeout(() => { wake = null; resolve(); }, 15_000);
          wake = () => { clearTimeout(timer); wake = null; resolve(); };
        });
        if (!open) break;
        if (!queue.length) { await stream.writeSSE({ event: 'ping', data: '' }); continue; }
      }
      for (const e of queue.splice(0)) {
        await stream.writeSSE({ event: e.type, data: JSON.stringify(e) });
        // 项目被删（v0.77）：这是最后一条，写完就结束；EventSource 重连拿到 404 后不再重连
        if ((e.data as { reason?: string } | null)?.reason === 'project_deleted') open = false;
      }
    }
    unsubscribe(); unsubscribePresence();
  });
});

// API-CORE-053（v1.32）：协作者的在线状态。只进内存、推给同一项目的其他连接；状态每秒至多 15 次，项目归属查一次缓存 60 s
const presenceProjects = new Map<string, number>();
projectRoutes.post('/v1/projects/:projectId/presence', async (c) => {
  const user = requireUser(c);
  const projectId = c.req.param('projectId');
  if ((presenceProjects.get(projectId) ?? 0) < Date.now()) {
    await ownedProject(user.id, projectId);
    presenceProjects.set(projectId, Date.now() + 60_000);
  }
  const body = await parseBody(c, presenceInputSchema);
  if ('left' in body) leavePresence(projectId, body.clientId);
  else updatePresence(projectId, body.clientId, body.person, body.state);
  return c.body(null, 204);
});

projectRoutes.get('/v1/projects/:projectId/jobs', async (c) => {
  const user = requireUser(c);
  const project = await ownedProject(user.id, c.req.param('projectId'));
  const q = parseQuery(c, listJobsQuerySchema);
  c.header('Cache-Control', 'no-store');
  return c.json({ items: (await listJobs(project.id, q)).map(jobDto) });
});

// API-CORE-019：参考图直传（REQ-CORE-012）。签发签名 PUT，正文直接进对象存储，不过 API 的 JSON 体。
// API-CORE-033 设计预设（REQ-CORE-021）：账号级，跨项目复用一套视觉
projectRoutes.post('/v1/design-presets', async (c) => {
  const user = requireUser(c);
  const input = await parseBody(c, createPresetSchema);
  return c.json({ preset: await createPreset(user.id, input) }, 201);
});

projectRoutes.get('/v1/design-presets', async (c) => {
  const user = requireUser(c);
  c.header('Cache-Control', 'no-store');
  return c.json({ items: await listPresets(user.id) });
});

projectRoutes.delete('/v1/design-presets/:presetId', async (c) => {
  const user = requireUser(c);
  await deletePreset(user.id, c.req.param('presetId'));
  return c.body(null, 204);
});

projectRoutes.post('/v1/projects/:projectId/design-preset', async (c) => {
  const user = requireUser(c);
  const input = await parseBody(c, applyPresetSchema);
  const { assetsCopied, skipped } = await applyPreset(user.id, c.req.param('projectId'), input);
  const [ds] = await db.select().from(schema.designSystems).where(eq(schema.designSystems.projectId, c.req.param('projectId')));
  return c.json({ designSystem: designSystemDto(ds), assetsCopied, skipped });
});

// API-CORE-032 项目素材（REQ-CORE-019）：multipart 直传，正文进对象存储
projectRoutes.post('/v1/projects/:projectId/assets', async (c) => {
  const user = requireUser(c);
  const form = await c.req.parseBody();
  const file = form['file'];
  if (!(file instanceof File)) throw problems.unprocessable([{ path: 'file', message: L('缺少 file 字段', 'The file field is missing') }]);
  const nameField = typeof form['name'] === 'string' ? form['name'].trim() : '';
  const asset = await createAsset(user.id, c.req.param('projectId'), {
    name: nameField || file.name || tr('素材', 'Asset'),
    body: Buffer.from(await file.arrayBuffer()),
  });
  return c.json({ asset }, 201);
});

projectRoutes.get('/v1/projects/:projectId/assets', async (c) => {
  const user = requireUser(c);
  c.header('Cache-Control', 'no-store');
  return c.json({ items: await listAssets(user.id, c.req.param('projectId')) });
});

projectRoutes.delete('/v1/assets/:assetId', async (c) => {
  const user = requireUser(c);
  await deleteAsset(user.id, c.req.param('assetId'));
  return c.body(null, 204);
});

projectRoutes.post('/v1/projects/:projectId/attachments', async (c) => {
  const user = requireUser(c);
  const project = await ownedProject(user.id, c.req.param('projectId'));
  // 请求体只有类型与大小两个字段，不合 schema 就是内容不合规：与直传复核同一个 422（API-CORE-019）
  const body = await parseBody(c, createAttachmentSchema, problems.unprocessable);
  return c.json(await createUpload(project.id, body), 201);
});

// API-CORE-011
projectRoutes.get('/v1/projects/:projectId/messages', async (c) => {
  const user = requireUser(c);
  const project = await ownedProject(user.id, c.req.param('projectId'));
  const q = parseQuery(c, cursorQuerySchema);
  const where = q.cursor ? and(eq(schema.messages.projectId, project.id), lt(schema.messages.createdAt, new Date(q.cursor))) : eq(schema.messages.projectId, project.id);
  // 同一时间戳时 assistant 排在 user 之前（倒序取、再 reverse 后 user 在前）
  const rows = await db.select().from(schema.messages).where(where).orderBy(desc(schema.messages.createdAt), asc(schema.messages.role)).limit(q.limit + 1);
  const page = rows.slice(0, q.limit).reverse();
  const jobIds = Array.from(new Set(page.map((m) => m.jobId).filter((x): x is string => !!x)));
  const kinds = new Map((jobIds.length ? await db.select({ id: schema.generationJobs.id, kind: schema.generationJobs.kind }).from(schema.generationJobs).where(inArray(schema.generationJobs.id, jobIds)) : []).map((j) => [j.id, j.kind as JobKind]));
  const items = await Promise.all(page.map((m) => messageDto(m, kinds)));
  c.header('Cache-Control', 'no-store');
  return c.json({ items, nextCursor: rows.length > q.limit ? rows[q.limit - 1].createdAt.toISOString() : null });
});

// API-PROTO-001（派生视图，M1 即可用于断链标红）
projectRoutes.get('/v1/projects/:projectId/app-map', async (c) => {
  const user = requireUser(c);
  const project = await ownedProject(user.id, c.req.param('projectId'));
  // 地图节点只有默认屏（v0.62）：变体与默认屏同路由，边的目标也只解析到默认屏。
  // 端（REQ-CORE-049）：链接只在同一端里解析，边天然不跨端；带 ?surfaceId= 只取这一端
  const surfaceId = c.req.query('surfaceId');
  if (surfaceId) await surfaceFor(project.id, surfaceId);
  const screens = await db.select({ id: schema.screens.id, route: schema.screens.route, surfaceId: schema.screens.surfaceId }).from(schema.screens)
    .where(and(eq(schema.screens.projectId, project.id), isNull(schema.screens.variantOf), surfaceId ? eq(schema.screens.surfaceId, surfaceId) : undefined));
  const ids = new Set(screens.map((s) => s.id));
  const links = await db.select().from(schema.links).where(eq(schema.links.projectId, project.id));
  const edges: LinkDto[] = links.filter((l) => !surfaceId || ids.has(l.fromScreenId)).map((l) => ({ fromScreenId: l.fromScreenId, qid: l.elementQid, href: l.href, toScreenId: l.toScreenId }));
  c.header('Cache-Control', 'no-store');
  return c.json({ nodes: screens.map((s) => ({ screenId: s.id, route: s.route, surfaceId: s.surfaceId })), edges });
});

// 附件 URL 是签名的、会过期，所以每次出 DTO 现签——与 screenDtos 同一惯例，因此是 async。
// jobKind 让对话面板知道哪条回执能「记为约定」（edit_screens）；列表路由批量查好传进来，单条时现查
export async function messageDto(m: typeof schema.messages.$inferSelect, kinds?: Map<string, JobKind>): Promise<MessageDto> {
  let jobKind: JobKind | null = null;
  if (m.jobId) {
    if (kinds) jobKind = kinds.get(m.jobId) ?? null;
    else { const [j] = await db.select({ kind: schema.generationJobs.kind }).from(schema.generationJobs).where(eq(schema.generationJobs.id, m.jobId)); jobKind = (j?.kind as JobKind | undefined) ?? null; }
  }
  return {
    id: m.id, projectId: m.projectId, role: m.role as 'user' | 'assistant', content: m.content,
    attachments: await attachmentDtos((m.attachments as StoredAttachment[]) ?? []),
    jobId: m.jobId, jobKind, affectedScreenIds: (m.affectedScreenIds as string[]) ?? [], createdAt: m.createdAt.toISOString(),
  };
}
