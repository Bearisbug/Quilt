import { sql } from 'drizzle-orm';
import { pgTable, uuid, text, integer, bigserial, boolean, jsonb, timestamp, uniqueIndex, index, type AnyPgColumn } from 'drizzle-orm/pg-core';

// 数据模型（设计文档 §7/§9），并发约束（§16）。字段口径以 §9 数据字典为准。
const ts = (name: string) => timestamp(name, { withTimezone: true, mode: 'date' });
const now = () => sql`now()`;

// 本地单用户壳（ADR-016）：只有一行 local@quilt.local；表与外键保留，SaaS 阶段加回登录即多账号
export const users = pgTable('users', {
  id: uuid('id').primaryKey().defaultRandom(),
  email: text('email').notNull().unique(),
  // 本机使用记录（REQ-CORE-047 / ADR-035）：开关缺省关；since 是最近一次从关到开的时间
  recordUsage: boolean('record_usage').notNull().default(false),
  recordSince: ts('record_since'),
  createdAt: ts('created_at').notNull().default(now()),
});

export const projects = pgTable('projects', {
  id: uuid('id').primaryKey().defaultRandom(),
  ownerId: uuid('owner_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  name: text('name').notNull(),
  deviceType: text('device_type').notNull(),
  status: text('status').notNull().default('active'),
  // 持久记忆（REQ-CORE-016）：应用简介（首轮规划器扩写、面板可改）与样板屏（不建外键，屏删除时由服务层清空）
  brief: text('brief').notNull().default(''),
  exemplarScreenId: uuid('exemplar_screen_id'),
  // 聊天会话（REQ-CORE-023 v0.45）：Agent SDK 的会话 id，一个项目一条，每轮 resume；空 = 还没聊过
  chatSessionId: text('chat_session_id'),
  // 项目类型（REQ-CORE-040 / ADR-030）：app = 普通项目；sketchbook = 草稿本，每个用户至多一个、不进项目列表
  kind: text('kind').notNull().default('app'),
  createdAt: ts('created_at').notNull().default(now()),
  updatedAt: ts('updated_at').notNull().default(now()),
}, (t) => [
  index('projects_owner_idx').on(t.ownerId, t.updatedAt),
  uniqueIndex('projects_sketchbook_uq').on(t.ownerId).where(sql`kind = 'sketchbook'`),
]);

// 端（REQ-CORE-049 / ADR-040）：项目下的一端，有自己的名字、设备与一组屏；设计系统、素材、共享组件整个项目共用。
// states 是端上的状态维度与事件（REQ-CORE-051 / ADR-041），形状见 core 的 surfaceStatesSchema；草稿本没有端
export const surfaces = pgTable('surfaces', {
  id: uuid('id').primaryKey().defaultRandom(),
  projectId: uuid('project_id').notNull().references(() => projects.id, { onDelete: 'cascade' }),
  name: text('name').notNull(),
  deviceType: text('device_type').notNull(),
  position: integer('position').notNull().default(0),
  states: jsonb('states').notNull().default(sql`'{"dims":[],"events":[]}'::jsonb`),
  version: integer('version').notNull().default(1),
  createdAt: ts('created_at').notNull().default(now()),
  updatedAt: ts('updated_at').notNull().default(now()),
}, (t) => [
  index('surfaces_project_idx').on(t.projectId, t.position),
  uniqueIndex('surfaces_project_name_uq').on(t.projectId, sql`lower(${t.name})`),
]);

export const designSystems = pgTable('design_systems', {
  id: uuid('id').primaryKey().defaultRandom(),
  projectId: uuid('project_id').notNull().unique().references(() => projects.id, { onDelete: 'cascade' }),
  seedColor: text('seed_color').notNull(),
  tokens: jsonb('tokens').notNull(),
  // 品牌色板（v0.35 REQ-EDIT-005）：逐键覆盖种子派生值；空 = 纯派生。tokens 是两者合并后的成品，读的人不必知道来源
  palette: jsonb('palette'),
  colorMode: text('color_mode').notNull().default('light'),
  designMd: text('design_md').notNull(),
  components: jsonb('components').notNull(),
  version: integer('version').notNull().default(1),
  updatedAt: ts('updated_at').notNull().default(now()),
});

export const screens = pgTable('screens', {
  id: uuid('id').primaryKey().defaultRandom(),
  projectId: uuid('project_id').notNull().references(() => projects.id, { onDelete: 'cascade' }),
  name: text('name').notNull(),
  route: text('route').notNull(),
  // 屏用途（ADR-012 屏注册表）：规划器落库，进每次调用的稳定前缀
  purpose: text('purpose').notNull().default(''),
  x: integer('x').notNull().default(0),
  y: integer('y').notNull().default(0),
  // 指向 screen_revisions.id；不建外键以避免循环依赖，由服务层保证
  currentRevisionId: uuid('current_revision_id'),
  // 状态变体（v0.62 REQ-CORE-025）：同路由下的具名兄弟屏——variant_of 指向默认屏（级联删除），variant_name 是状态名；只有一层
  variantOf: uuid('variant_of').references((): AnyPgColumn => screens.id, { onDelete: 'cascade' }),
  variantName: text('variant_name'),
  // 呈现方式（v0.63 REQ-PROTO-005）：push 整屏换 / overlay 压在当前屏上；元数据，不进修订
  presentation: text('presentation').notNull().default('push'),
  // 画框（REQ-CORE-040）：只在草稿本的屏上有值——component / mobile / desktop；null = 新草稿第一版落库前还没定
  frame: text('frame'),
  // 参照项目（REQ-CORE-042 / ADR-033）：只在草稿上有值；项目删了置空，草稿退回自由风格
  refProjectId: uuid('ref_project_id').references(() => projects.id, { onDelete: 'set null' }),
  // 写回目标（REQ-CORE-044）：只在草稿上有值；不建外键——那一屏删了就当没有目标。target_qid 空 = 整屏
  targetScreenId: uuid('target_screen_id'),
  targetQid: text('target_qid'),
  // 所属端（REQ-CORE-049）：普通项目的每一屏恰好属于本项目的一端，删端时级联删屏；草稿为空（INV-CORE-009）
  surfaceId: uuid('surface_id').references(() => surfaces.id, { onDelete: 'cascade' }),
  // 分组（REQ-CORE-050）：全屏视图左栏按它分组；空 = 未分组；元数据，不进修订
  groupName: text('group_name'),
  createdAt: ts('created_at').notNull().default(now()),
  updatedAt: ts('updated_at').notNull().default(now()),
}, (t) => [
  // 路由唯一只对默认屏生效（变体与默认屏共用 route）：普通屏按端（INV-CORE-010），草稿按草稿本
  uniqueIndex('screens_surface_route_uq').on(t.surfaceId, t.route).where(sql`variant_of is null and surface_id is not null`),
  uniqueIndex('screens_draft_route_uq').on(t.projectId, t.route).where(sql`variant_of is null and surface_id is null`),
  index('screens_variant_of_idx').on(t.variantOf),
  index('screens_surface_idx').on(t.surfaceId),
]);

export const screenRevisions = pgTable('screen_revisions', {
  id: uuid('id').primaryKey().defaultRandom(),
  screenId: uuid('screen_id').notNull().references(() => screens.id, { onDelete: 'cascade' }),
  seq: integer('seq').notNull(),
  // 修订树（ADR-014）：派生自哪一版；同作业同屏多版是候选（candidate_index 0..N−1），采用后同批一起结清
  parentRevisionId: uuid('parent_revision_id'),
  candidateIndex: integer('candidate_index'),
  candidateSettledAt: ts('candidate_settled_at'),
  htmlKey: text('html_key').notNull(),
  screenshotKey: text('screenshot_key'),
  // 截图缩到 1/4 的 WebP（v1.02 ADR-029）：画布全景下卡片用它；与截图同一次写回、同时作废
  thumbKey: text('thumb_key'),
  sourceKind: text('source_kind').notNull(),
  jobId: uuid('job_id'),
  lintReport: jsonb('lint_report').notNull(),
  // 页内状态（ADR-041）：落修订时解析的声明块与这一版写到的维度取值 { dims, events, uses }；旧修订为空
  states: jsonb('states'),
  createdAt: ts('created_at').notNull().default(now()),
}, (t) => [uniqueIndex('screen_revisions_screen_seq_uq').on(t.screenId, t.seq), index('screen_revisions_job_idx').on(t.jobId)]);

export const messages = pgTable('messages', {
  id: uuid('id').primaryKey().defaultRandom(),
  projectId: uuid('project_id').notNull().references(() => projects.id, { onDelete: 'cascade' }),
  role: text('role').notNull(),
  content: text('content').notNull(),
  // REQ-CORE-012 参考图：[{ id, key, mediaType, bytes }]；正文在对象存储，这里只存 key
  attachments: jsonb('attachments').notNull().default(sql`'[]'::jsonb`),
  jobId: uuid('job_id'),
  affectedScreenIds: jsonb('affected_screen_ids').notNull().default(sql`'[]'::jsonb`),
  createdAt: ts('created_at').notNull().default(now()),
}, (t) => [index('messages_project_created_idx').on(t.projectId, t.createdAt)]);

// 账号自建的生成通道（REQ-CORE-013 / ENT-Channel）。密钥按 ADR-013 加密，接口永不回显。
export const channels = pgTable('channels', {
  id: uuid('id').primaryKey().defaultRandom(),
  userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  kind: text('kind').notNull(),
  vendor: text('vendor').notNull(),
  label: text('label').notNull(),
  endpoint: text('endpoint'),
  model: text('model').notNull(),
  apiKeyEnc: text('api_key_enc'),
  apiKeyHint: text('api_key_hint'),
  status: text('status').notNull().default('unverified'),
  lastProbeAt: ts('last_probe_at'),
  lastError: text('last_error'),
  createdAt: ts('created_at').notNull().default(now()),
  updatedAt: ts('updated_at').notNull().default(now()),
}, (t) => [index('channels_user_idx').on(t.userId)]);

export const generationJobs = pgTable('generation_jobs', {
  id: uuid('id').primaryKey().defaultRandom(),
  projectId: uuid('project_id').notNull().references(() => projects.id, { onDelete: 'cascade' }),
  createdBy: uuid('created_by').notNull().references(() => users.id, { onDelete: 'cascade' }),
  kind: text('kind').notNull(),
  status: text('status').notNull().default('queued'),
  // 执行者（ADR-015 v0.32）：model = worker 队列；agent = 投递到本机 Claude Code 会话（agentDelivery）
  runner: text('runner').notNull().default('model'),
  input: jsonb('input').notNull(),
  output: jsonb('output'),
  idempotencyKey: text('idempotency_key'),
  // 目标屏（edit/subtree/restore 等）；generate 以项目为目标（target_screen_id 为空）
  targetScreenId: uuid('target_screen_id'),
  requestId: text('request_id'),
  startedAt: ts('started_at'),
  finishedAt: ts('finished_at'),
  createdAt: ts('created_at').notNull().default(now()),
}, (t) => [
  uniqueIndex('generation_jobs_idempotency_uq').on(t.projectId, t.idempotencyKey),
  // §16：目标屏无进行中作业
  uniqueIndex('generation_jobs_active_screen_uq').on(t.projectId, t.targetScreenId).where(sql`status in ('queued','running') and target_screen_id is not null`),
  // §16：项目级 generate 同时只有一个
  uniqueIndex('generation_jobs_active_project_uq').on(t.projectId).where(sql`status in ('queued','running') and kind = 'generate'`),
  // §16：一个项目一条聊天会话，回合逐个串行（REQ-CORE-023）
  uniqueIndex('generation_jobs_active_chat_uq').on(t.projectId).where(sql`status in ('queued','running') and kind = 'chat'`),
  index('generation_jobs_project_status_idx').on(t.projectId, t.status),
]);

export const jobEvents = pgTable('job_events', {
  id: bigserial('id', { mode: 'number' }).primaryKey(),
  jobId: uuid('job_id').notNull().references(() => generationJobs.id, { onDelete: 'cascade' }),
  seq: integer('seq').notNull(),
  type: text('type').notNull(),
  data: jsonb('data').notNull().default(sql`'{}'::jsonb`),
  createdAt: ts('created_at').notNull().default(now()),
}, (t) => [uniqueIndex('job_events_job_seq_uq').on(t.jobId, t.seq)]);

// 共享组件（v0.46 REQ-EDIT-006 / ENT-Component）：一端里的一段 HTML，这一端的屏里放占位根元素、每次写入时展开。
// active_class / inactive_class：提取时分出的激活 / 未激活两套类（导航型），展开时按屏路由标激活项；都空 = 非导航型。
export const components = pgTable('components', {
  id: uuid('id').primaryKey().defaultRandom(),
  projectId: uuid('project_id').notNull().references(() => projects.id, { onDelete: 'cascade' }),
  // 组件只属于一端（ADR-043）：只有这一端的屏展开它，名字在这一端里唯一，删端时一起删
  surfaceId: uuid('surface_id').notNull().references(() => surfaces.id, { onDelete: 'cascade' }),
  name: text('name').notNull(),
  html: text('html').notNull(),
  summary: text('summary').notNull().default(''),
  activeClass: text('active_class'),
  inactiveClass: text('inactive_class'),
  x: integer('x').notNull().default(0),
  y: integer('y').notNull().default(0),
  version: integer('version').notNull().default(1),
  createdAt: ts('created_at').notNull().default(now()),
  updatedAt: ts('updated_at').notNull().default(now()),
}, (t) => [uniqueIndex('components_surface_name_uq').on(t.surfaceId, t.name)]);

// 哪些屏的当前修订放着哪个组件（按名字）：与 links 一起在 deriveLinks 时重算，详情里的 usedBy 从这里来
export const componentUses = pgTable('component_uses', {
  id: uuid('id').primaryKey().defaultRandom(),
  projectId: uuid('project_id').notNull().references(() => projects.id, { onDelete: 'cascade' }),
  screenId: uuid('screen_id').notNull().references(() => screens.id, { onDelete: 'cascade' }),
  name: text('name').notNull(),
}, (t) => [index('component_uses_project_idx').on(t.projectId, t.name)]);

export const links = pgTable('links', {
  id: uuid('id').primaryKey().defaultRandom(),
  projectId: uuid('project_id').notNull().references(() => projects.id, { onDelete: 'cascade' }),
  fromScreenId: uuid('from_screen_id').notNull().references(() => screens.id, { onDelete: 'cascade' }),
  elementQid: text('element_qid').notNull(),
  href: text('href').notNull(),
  toScreenId: uuid('to_screen_id'),
}, (t) => [index('links_project_idx').on(t.projectId)]);

// 设计预设（v0.40 REQ-CORE-021）：账号级，存设计系统的输入；套用是按值复制，与项目解耦
export const designPresets = pgTable('design_presets', {
  id: uuid('id').primaryKey().defaultRandom(),
  ownerId: uuid('owner_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  name: text('name').notNull(),
  seedColor: text('seed_color').notNull(),
  fontFamily: text('font_family').notNull(),
  // 字体来源（v0.44）：google / system / url；url 来源才有 font_url
  fontSource: text('font_source').notNull().default('google'),
  fontUrl: text('font_url'),
  radiusScale: text('radius_scale').notNull(),
  palette: jsonb('palette'),
  colorMode: text('color_mode').notNull().default('light'),
  designMd: text('design_md').notNull(),
  components: jsonb('components').notNull(),
  createdAt: ts('created_at').notNull().default(now()),
}, (t) => [index('design_presets_owner_idx').on(t.ownerId, t.createdAt)]);

export const presetAssets = pgTable('preset_assets', {
  id: uuid('id').primaryKey().defaultRandom(),
  presetId: uuid('preset_id').notNull().references(() => designPresets.id, { onDelete: 'cascade' }),
  name: text('name').notNull(),
  mediaType: text('media_type').notNull(),
  bytes: integer('bytes').notNull(),
  width: integer('width').notNull().default(0),
  height: integer('height').notNull().default(0),
  createdAt: ts('created_at').notNull().default(now()),
}, (t) => [index('preset_assets_preset_idx').on(t.presetId, t.createdAt)]);

// 项目素材（v0.35 REQ-CORE-019）：正文在对象存储，行里只记元数据；URL 由预览域按 id 现拼，不入库
export const assets = pgTable('assets', {
  id: uuid('id').primaryKey().defaultRandom(),
  projectId: uuid('project_id').notNull().references(() => projects.id, { onDelete: 'cascade' }),
  name: text('name').notNull(),
  mediaType: text('media_type').notNull(),
  bytes: integer('bytes').notNull(),
  width: integer('width').notNull().default(0),
  height: integer('height').notNull().default(0),
  createdAt: ts('created_at').notNull().default(now()),
}, (t) => [index('assets_project_idx').on(t.projectId, t.createdAt)]);

export const usageEntries = pgTable('usage_entries', {
  id: uuid('id').primaryKey().defaultRandom(),
  userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  jobId: uuid('job_id').unique(),
  tokensIn: integer('tokens_in').notNull().default(0),
  tokensOut: integer('tokens_out').notNull().default(0),
  // 读缓存、写缓存的输入 token（v1.05 ADR-012），已含在 tokensIn 里；只有 Anthropic 与订阅驱动报得出，其余记 0
  cacheReadTokens: integer('cache_read_tokens').notNull().default(0),
  cacheWriteTokens: integer('cache_write_tokens').notNull().default(0),
  screens: integer('screens').notNull().default(0),
  // 这笔用量出自哪个驱动 / 模型（REQ-CORE-011 通道可选后，同一账号会混用多个）
  driver: text('driver'),
  model: text('model'),
  // 记账时的快照（v1.24 ADR-036）：项目、任务类型与通道，不建外键——项目、作业、通道删了，看板照样能按它们归类
  projectId: uuid('project_id'),
  projectName: text('project_name'),
  kind: text('kind'),
  channelId: uuid('channel_id'),
  channelLabel: text('channel_label'),
  createdAt: ts('created_at').notNull().default(now()),
}, (t) => [index('usage_entries_user_created_idx').on(t.userId, t.createdAt)]);

// 本机使用记录（REQ-CORE-047 / ADR-035）：一行一条事件——浏览器里的操作与输入（source=web）或一次 MCP 工具调用（source=mcp）。
// 项目、屏不建外键：删了项目，记录还在；(session_id, seq) 唯一，浏览器重发的批次靠它去重
export const recordEvents = pgTable('record_events', {
  id: bigserial('id', { mode: 'number' }).primaryKey(),
  userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  source: text('source').notNull(),
  sessionId: text('session_id').notNull(),
  seq: integer('seq').notNull(),
  at: ts('at').notNull(),
  page: text('page'),
  type: text('type').notNull(),
  target: text('target'),
  projectId: uuid('project_id'),
  screenId: uuid('screen_id'),
  data: jsonb('data'),
}, (t) => [uniqueIndex('record_events_session_seq_uq').on(t.sessionId, t.seq), index('record_events_user_at_idx').on(t.userId, t.at)]);

// 作业里的一次模型调用（ENT-ModelCall）：完整提示词与原始回复在对象存储 records/model-calls/<日期>/<id>.json，行里只存键；作业、项目不建外键
export const modelCalls = pgTable('model_calls', {
  id: uuid('id').primaryKey().defaultRandom(),
  jobId: uuid('job_id'),
  projectId: uuid('project_id'),
  seq: integer('seq').notNull(),
  purpose: text('purpose').notNull(),
  runner: text('runner'),
  driver: text('driver'),
  model: text('model'),
  ok: boolean('ok').notNull(),
  error: text('error'),
  attempts: integer('attempts').notNull().default(1),
  tokensIn: integer('tokens_in').notNull().default(0),
  tokensOut: integer('tokens_out').notNull().default(0),
  imageKeys: jsonb('image_keys'),
  bodyKey: text('body_key').notNull(),
  startedAt: ts('started_at').notNull(),
  finishedAt: ts('finished_at').notNull(),
}, (t) => [index('model_calls_job_seq_idx').on(t.jobId, t.seq)]);
