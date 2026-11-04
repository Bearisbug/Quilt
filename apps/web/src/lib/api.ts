import type { Presentation, AssetDto, DesignPresetDto, Palette, ColorMode, ProblemDto, ConfigDto, ProjectDto, ProjectDetailDto, MessageDto, JobDto, RevisionDto, ScreenDto, DesignSystemDto, ElementOp, RunnerOptionDto, AgentSessionDto, AgentTool, ProjectEventDto, PresenceEventDto, Runner, ChannelDto, UsageStatsDto, UsageRange, RecordingDto, RecordEventInput, ChannelKind, ChannelVendor, ProbeResultDto, CandidatesDto, ScreenCount, JobRunner, ComponentDto, DraftFrame, DraftFrameChoice, SketchbookDto, CopyDraftInput, CreateDraftInput, CopyDraftResultDto, SurfaceDto, SurfaceStatesInput, DeviceType, MoveDraftsInput, MoveDraftsResultDto } from '@quilt/core/browser';

import { getLocale } from '@/i18n';
import { uuid } from '@/lib/uuid';

// API 客户端：同源 /v1（开发时 Vite 代理 → API；打包后 API 进程自己托管前端），错误统一为 ApiError（RFC 9457 信封）。
// v0.32 本地版没有登录：所有请求都是默认用户。每个请求带 X-Quilt-Locale（REQ-CORE-046）：服务端按它出错误文案，建的写屏作业按它定生成内容的语言
export class ApiError extends Error {
  constructor(public status: number, public problem: ProblemDto) { super(problem.title); }
  get type() { return this.problem.type; }
}

// 请求等待上限：普通 15 s。通道验证（API-CORE-022）另给 100 s——服务端按驱动最长等 90 s（本机 Codex 订阅冷启动一次 codex exec 约 20 s），
// 共用 15 s 的话服务端验证成功了、面板却报「保存失败」（v0.69）
const REQUEST_TIMEOUT_MS = 15_000;
const PROBE_TIMEOUT_MS = 100_000;

async function call<T>(path: string, { timeoutMs = REQUEST_TIMEOUT_MS, ...init }: RequestInit & { idempotencyKey?: string; timeoutMs?: number } = {}): Promise<T> {
  const headers: Record<string, string> = { Accept: 'application/json', 'X-Quilt-Locale': getLocale(), ...(init.headers as Record<string, string>) };
  // FormData 的 Content-Type 必须由浏览器带 boundary 生成，手写会让服务端解不出分段（素材直传走这条）
  if (init.body && !(init.body instanceof FormData)) headers['Content-Type'] = 'application/json';
  if (init.idempotencyKey) headers['Idempotency-Key'] = init.idempotencyKey;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(path, { ...init, headers, credentials: 'same-origin', signal: controller.signal });
    if (res.status === 204) return undefined as T;
    const text = await res.text();
    const data = text ? JSON.parse(text) : null;
    if (!res.ok) throw new ApiError(res.status, data ?? { type: '/errors/unknown', title: res.statusText, status: res.status, requestId: res.headers.get('x-request-id') ?? '' });
    return data as T;
  } finally { clearTimeout(timer); }
}

/** 组件建 / 改的返回：applied = 被同步（确定性回刷）的屏，skipped = 没找到对应元素或正忙而跳过的屏 */
type ComponentSyncResult = { component: ComponentDto; applied: string[]; skipped: { screenId: string; name: string; reason: string }[] };

// 运行时配置（API-CORE-028）：启动时取一次，预览域地址随打包 / 开发环境变。失败的那次不留着——否则画布页的「重试」拿到的永远是同一个失败
let configPromise: Promise<ConfigDto> | null = null;
export const loadConfig = () => (configPromise ??= call<ConfigDto>('/v1/config').catch((e) => { configPromise = null; throw e; }));

export const api = {
  projects: {
    list: () => call<{ items: ProjectDto[]; nextCursor: string | null }>('/v1/projects'),
    create: (input: { name: string; deviceType: 'mobile' | 'desktop'; presetId?: string }) => call<{ project: ProjectDto; designSystem: DesignSystemDto }>('/v1/projects', { method: 'POST', body: JSON.stringify(input) }),
    get: (id: string) => call<ProjectDetailDto>(`/v1/projects/${id}`),
    messages: (id: string) => call<{ items: MessageDto[]; nextCursor: string | null }>(`/v1/projects/${id}/messages?limit=100`),
    // 动词由目标决定（API-CORE-010）：有 targetScreenIds 是改，没有是造；count / versions / anchor 是造改共用的档位。
    // targetComponentIds（REQ-EDIT-006）：只有组件没有屏 = 改这个组件；与屏 / 锚点同发 = 它们的完整 HTML 进上下文
    // frame（REQ-CORE-040）、refProjectId（REQ-CORE-042）：只对草稿本的新草稿有效
    // surfaceId（REQ-CORE-049）：造屏落在哪一端，缺省第一端
    send: (id: string, body: { content: string; targetScreenIds?: string[]; targetComponentIds?: string[]; count?: ScreenCount; versions?: number; anchor?: { x: number; y: number }; runner?: Runner; attachmentIds?: string[]; frame?: DraftFrameChoice; refProjectId?: string; surfaceId?: string }) =>
      call<{ userMessage: MessageDto; assistantMessage: MessageDto; job: JobDto }>(`/v1/projects/${id}/messages`, { method: 'POST', body: JSON.stringify(body), idempotencyKey: uuid() }),
    // 重试一轮（API-CORE-034）：服务端复制原作业输入，只换通道
    retry: (id: string, messageId: string, runner?: Runner) =>
      call<{ userMessage: MessageDto; assistantMessage: MessageDto; job: JobDto }>(`/v1/projects/${id}/messages/${messageId}/retry`, { method: 'POST', body: JSON.stringify({ runner }), idempotencyKey: uuid() }),
    // 删项目（API-CORE-031）：行级联 + 对象文件清理；有进行中作业时 409 /errors/project-busy
    remove: (id: string) => call<void>(`/v1/projects/${id}`, { method: 'DELETE' }),
    // 应用简介 / 样板屏（API-CORE-027）
    patch: (id: string, patch: { name?: string; brief?: string; exemplarScreenId?: string | null }) => call<{ project: ProjectDto }>(`/v1/projects/${id}`, { method: 'PATCH', body: JSON.stringify(patch) }),
    // 参考图两步走（REQ-CORE-012）：先要一个签名 PUT，再把正文直传对象存储，不经过 API 的 JSON 体
    uploadImage: async (projectId: string, file: File): Promise<string> => {
      const { attachmentId, putUrl } = await call<{ attachmentId: string; putUrl: string }>(`/v1/projects/${projectId}/attachments`, { method: 'POST', body: JSON.stringify({ mediaType: file.type, bytes: file.size }) });
      // 直传目标是 API 自己签的绝对地址，不走同源 /v1 代理，所以这里用裸 fetch
      const r = await fetch(putUrl, { method: 'PUT', body: file, headers: { 'Content-Type': file.type }, credentials: 'omit' });
      if (!r.ok) throw new Error(`上传失败 ${r.status}`);
      return attachmentId;
    },
    createJob: (id: string, body: unknown) => call<{ job: JobDto }>(`/v1/projects/${id}/jobs`, { method: 'POST', body: JSON.stringify(body), idempotencyKey: uuid() }),
    // 作业列表（API-CORE-029）：本机 agent 面板
    jobs: (id: string, runner: JobRunner) => call<{ items: JobDto[] }>(`/v1/projects/${id}/jobs?runner=${runner}`),
  },
  jobs: {
    get: (id: string) => call<{ job: JobDto }>(`/v1/jobs/${id}`),
    cancel: (id: string) => call<{ job: JobDto }>(`/v1/jobs/${id}/cancel`, { method: 'POST' }),
    // 候选就地展开（API-CORE-026 / API-CORE-025 整组采用）
    candidates: (id: string) => call<CandidatesDto>(`/v1/jobs/${id}/candidates`),
    adoptGroup: (id: string, index: number) => call<{ adopted: string[]; skipped: string[] }>(`/v1/jobs/${id}/candidates/adopt`, { method: 'POST', body: JSON.stringify({ index }) }),
  },
  screens: {
    // name / frame（REQ-CORE-040）：草稿就地改名、换画框；frame 只对草稿有效
    // group（REQ-CORE-050）：改分组，null = 回到未分组；变体跟着默认屏走
    patch: (id: string, patch: { x?: number; y?: number; name?: string; presentation?: Presentation; frame?: DraftFrame; refProjectId?: string | null; group?: string | null }) => call<{ screen: ScreenDto }>(`/v1/screens/${id}`, { method: 'PATCH', body: JSON.stringify(patch) }),
    remove: (id: string) => call<void>(`/v1/screens/${id}`, { method: 'DELETE' }),
    revisions: (id: string) => call<{ items: RevisionDto[] }>(`/v1/screens/${id}/revisions`),
    restore: (id: string, revisionId: string, expectedRevisionId: string) => call<{ revision: RevisionDto }>(`/v1/screens/${id}/revisions/${revisionId}/restore`, { method: 'POST', body: JSON.stringify({ expectedRevisionId }) }),
    // 采用候选（API-CORE-025 单格）：只改 current 指针，不建新修订
    adopt: (id: string, revisionId: string) => call<{ screen: ScreenDto }>(`/v1/screens/${id}/revisions/${revisionId}/adopt`, { method: 'POST' }),
    editElement: (id: string, qid: string, ops: ElementOp[], expectedRevisionId: string) => call<{ revision: RevisionDto }>(`/v1/screens/${id}/elements/${qid}`, { method: 'POST', body: JSON.stringify({ ops, expectedRevisionId }) }),
  },
  // 项目素材（API-CORE-032）：multipart 直传，浏览器自己带 Content-Type
  assets: {
    upload: (projectId: string, file: File) => {
      const form = new FormData();
      form.append('file', file);
      return call<{ asset: AssetDto }>(`/v1/projects/${projectId}/assets`, { method: 'POST', body: form });
    },
    remove: (assetId: string) => call<void>(`/v1/assets/${assetId}`, { method: 'DELETE' }),
  },
  // 设计预设（API-CORE-033）：账号级，跨项目复用一套视觉
  presets: {
    list: () => call<{ items: DesignPresetDto[] }>('/v1/design-presets'),
    create: (input: { projectId: string; name: string; includeAssets?: boolean }) => call<{ preset: DesignPresetDto }>('/v1/design-presets', { method: 'POST', body: JSON.stringify(input) }),
    remove: (presetId: string) => call<void>(`/v1/design-presets/${presetId}`, { method: 'DELETE' }),
    apply: (projectId: string, input: { presetId: string; expectedVersion: number }) =>
      call<{ designSystem: DesignSystemDto; assetsCopied: number; skipped: number }>(`/v1/projects/${projectId}/design-preset`, { method: 'POST', body: JSON.stringify(input) }),
  },
  // 共享组件（API-EDIT-004 / REQ-EDIT-006）：从屏里提取或直接给 HTML；改内容 / 改名带 expectedVersion，只挪位置不带
  components: {
    create: (projectId: string, body: { name: string; html: string; surfaceId?: string } | { name: string; fromScreenId: string; qid: string; applyToScreens?: boolean }) =>
      call<ComponentSyncResult>(`/v1/projects/${projectId}/components`, { method: 'POST', body: JSON.stringify(body) }),
    patch: (id: string, body: { name?: string; html?: string; x?: number; y?: number; expectedVersion?: number }) =>
      call<ComponentSyncResult>(`/v1/components/${id}`, { method: 'PATCH', body: JSON.stringify(body) }),
    remove: (id: string) => call<void>(`/v1/components/${id}`, { method: 'DELETE' }),
    // 组件里的元素直改（API-EDIT-005）：与屏的 editElement 同一套 op，乐观并发用组件版本号
    editElement: (id: string, qid: string, ops: ElementOp[], expectedVersion: number) =>
      call<ComponentSyncResult>(`/v1/components/${id}/elements/${qid}`, { method: 'POST', body: JSON.stringify({ ops, expectedVersion }) }),
  },
  designSystem: {
    update: (projectId: string, patch: { seedColor?: string; fontFamily?: string; fontSource?: 'google' | 'system' | 'url'; fontUrl?: string | null; radiusScale?: 'sharp' | 'default' | 'round'; palette?: Palette | null; colorMode?: ColorMode; designMd?: string; conventions?: string[]; expectedVersion: number }) => call<{ designSystem: DesignSystemDto }>(`/v1/projects/${projectId}/design-system`, { method: 'PUT', body: JSON.stringify(patch) }),
  },
  // 草稿本（REQ-CORE-040 / REQ-CORE-041）：取回（没有就建）草稿本的项目 id，草稿与版本的读写都走项目与屏的接口；
  // 写回项目是一次性快照：新屏 / 组件 restyle 时服务端再建一个改写作业，覆盖整屏 / 换一块原样写成目标屏的新一版（API-CORE-047）；
  // 从项目的一屏或其中一块建草稿（API-CORE-048）
  sketchbook: {
    get: () => call<SketchbookDto>('/v1/sketchbook'),
    copyDraft: (screenId: string, body: CopyDraftInput) => call<CopyDraftResultDto>(`/v1/sketchbook/drafts/${screenId}/copy`, { method: 'POST', body: JSON.stringify(body), idempotencyKey: uuid() }),
    createDraft: (body: CreateDraftInput) => call<{ screen: ScreenDto }>('/v1/sketchbook/drafts', { method: 'POST', body: JSON.stringify(body), idempotencyKey: uuid() }),
    // 搬进项目（API-CORE-055）：几张草稿一次落成某一端的屏或共享组件，之后草稿删掉
    moveDrafts: (body: MoveDraftsInput) => call<MoveDraftsResultDto>('/v1/sketchbook/drafts/move', { method: 'POST', body: JSON.stringify(body), idempotencyKey: uuid() }),
  },
  // 端（API-CORE-054）：改名与改维度带 expectedVersion，后到的 409
  surfaces: {
    create: (projectId: string, body: { name: string; deviceType: DeviceType }) => call<{ surface: SurfaceDto }>(`/v1/projects/${projectId}/surfaces`, { method: 'POST', body: JSON.stringify(body) }),
    patch: (id: string, body: { name?: string; states?: SurfaceStatesInput; expectedVersion: number }) => call<{ surface: SurfaceDto }>(`/v1/surfaces/${id}`, { method: 'PATCH', body: JSON.stringify(body) }),
    remove: (id: string) => call<void>(`/v1/surfaces/${id}`, { method: 'DELETE' }),
  },
  runners: () => call<{ items: RunnerOptionDto[]; default: string }>('/v1/runners'),
  // 本机正在运行的 Claude Code 会话（API-AGENT-010）：会话下拉打开时取
  agentSessions: (tool: AgentTool) => call<{ items: AgentSessionDto[]; reason?: string }>(`/v1/agent/sessions?tool=${tool}`),
  // 生成通道可配置（REQ-CORE-013）
  probeRunner: (runnerId: string) => call<ProbeResultDto>(`/v1/runners/${encodeURIComponent(runnerId)}/probe`, { method: 'POST', timeoutMs: PROBE_TIMEOUT_MS }),
  channels: {
    list: () => call<{ items: ChannelDto[] }>('/v1/channels'),
    create: (body: { kind: ChannelKind; vendor?: ChannelVendor; label: string; endpoint?: string; model: string; apiKey: string }) => call<{ channel: ChannelDto }>('/v1/channels', { method: 'POST', body: JSON.stringify(body) }),
    update: (id: string, body: { label?: string; endpoint?: string; model?: string; apiKey?: string }) => call<{ channel: ChannelDto }>(`/v1/channels/${id}`, { method: 'PATCH', body: JSON.stringify(body) }),
    remove: (id: string) => call<void>(`/v1/channels/${id}`, { method: 'DELETE' }),
  },
  exportUrl: (jobId: string) => `/v1/jobs/${jobId}/export`,
  // 用量看板（API-CORE-052）：自然日按浏览器的时区切
  usageStats: (range: UsageRange) => call<UsageStatsDto>(`/v1/me/usage/stats?range=${range}&utcOffset=${-new Date().getTimezoneOffset()}`),
  // 本机使用记录（API-CORE-049～051）；事件批在页面隐藏或关闭时用 keepalive 发出
  recording: () => call<RecordingDto>('/v1/record'),
  recordingSwitch: () => call<Pick<RecordingDto, 'enabled' | 'since'>>('/v1/record?brief=1'),
  setRecording: (enabled: boolean) => call<RecordingDto>('/v1/record', { method: 'PATCH', body: JSON.stringify({ enabled }) }),
  recordEvents: (sessionId: string, events: RecordEventInput[], keepalive = false) => call<void>('/v1/record/events', { method: 'POST', body: JSON.stringify({ sessionId, events }), keepalive }),
};

// SSE：作业事件流（API-CORE-008），断线自动重连并按 Last-Event-ID 续传（EventSource 内建）。
// 项目级事件（API-CORE-030）：本机会话经 MCP 回写、别处建的作业、截图就绪——画布收到就刷新。
// 连接状态（v0.76）：网络错误时 EventSource 自己重连；非 200（代理在 API 重启期间回 502）会让它永久关闭，这里按 1 / 2 / 5 / 10 / 30 s
// 退避重建，连续 MAX_RETRIES 次失败后停下报 offline。事件不续传：调用方在断过之后重新 open 时要整体重取一次
export type LiveState = 'open' | 'reconnecting' | 'offline';
const RETRY_MS = [1000, 2000, 5000, 10000, 30000];
const MAX_RETRIES = 20;
// 假死（v0.88）：服务端每 15 s 写一个 ping。经 Vite 代理时 API 重启，代理不关浏览器这一侧，EventSource 一直停在 open、
// 什么都收不到，onerror 也不来——35 s（两个 ping 加余量）里什么都没收到就当这条流已死，关掉重建，按断线处理
const STALE_MS = 35_000;
// 协作事件（v1.32 API-CORE-053）交给 onPresence：每秒十几条，不能走 onEvent 那条「收到就整体重取」的路
export function subscribeProjectEvents(projectId: string, onEvent: (e: ProjectEventDto) => void, onState?: (s: LiveState) => void, onPresence?: (e: PresenceEventDto) => void): () => void {
  let es: EventSource | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let watchdog: ReturnType<typeof setTimeout> | undefined;
  let failures = 0;
  let stopped = false;
  const connect = () => {
    const cur = new EventSource(`/v1/projects/${projectId}/events`);
    es = cur;
    const alive = () => {
      clearTimeout(watchdog);
      watchdog = setTimeout(() => { if (stopped || es !== cur) return; cur.close(); onState?.('reconnecting'); connect(); }, STALE_MS);
    };
    const handler = (ev: MessageEvent) => { alive(); try { onEvent(JSON.parse(ev.data) as ProjectEventDto); } catch { /* ignore */ } };
    for (const t of ['screen_changed', 'job_changed']) cur.addEventListener(t, handler as EventListener);
    const presence = (ev: MessageEvent) => { alive(); try { onPresence?.(JSON.parse(ev.data) as PresenceEventDto); } catch { /* ignore */ } };
    for (const t of ['presence', 'presence_left']) cur.addEventListener(t, presence as EventListener);
    cur.addEventListener('ping', alive);
    cur.onopen = () => { failures = 0; alive(); onState?.('open'); };
    alive();
    cur.onerror = () => {
      if (stopped) return;
      if (cur.readyState !== EventSource.CLOSED) { onState?.('reconnecting'); return; }   // 浏览器自己在重连
      clearTimeout(watchdog);
      cur.close();
      if (failures >= MAX_RETRIES) { onState?.('offline'); return; }
      onState?.('reconnecting');
      timer = setTimeout(connect, RETRY_MS[Math.min(failures, RETRY_MS.length - 1)]);
      failures += 1;
    };
  };
  connect();
  return () => { stopped = true; clearTimeout(timer); clearTimeout(watchdog); es?.close(); };
}
