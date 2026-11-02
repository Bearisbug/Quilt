import { and, eq, ne, desc, inArray, lt, sql, isNull, isNotNull } from 'drizzle-orm';
import { db, schema } from '../db/client.ts';
import { config } from '../config.ts';
import { problems } from '../lib/errors.ts';
import { storage } from '../lib/storage.ts';
import { archiveProject, saveArchive } from './record.ts';
import { notifyCanvas } from '../lib/events.ts';
import { signPreview, stableExpiry } from '../lib/signing.ts';
import { requestLocale, sketchbookName } from '../lib/locale.ts';
import { tokensFromSeed, globalCssOf, newProjectDesign, shotSpecFor, L, type DeviceType, type ProjectDto, type ProjectDetailDto, type DesignSystemDto, type ScreenDto, type LinkDto, type JobDto, type JobRunner, RADIUS_SCALES, type Palette, type ColorMode, type FontSource, type Presentation, type ProjectKind, type DraftFrame, type RevisionStates } from '@quilt/core';
import { insertFirstSurface, surfacesOf, surfaceDto, type SurfaceRow } from './surfaces.ts';

export type ProjectRow = typeof schema.projects.$inferSelect;
export type ScreenRow = typeof schema.screens.$inferSelect;
export type RevisionRow = typeof schema.screenRevisions.$inferSelect;
export type JobRow = typeof schema.generationJobs.$inferSelect;

const DEFAULT_SEED = '#3B5BDB';

// REQ-CORE-002：建项目并由种子色算出设计系统（ADR-005）。
// kind 只由服务端定：API-CORE-003 / MCP 只建 app，草稿本由 ensureSketchbook 建（ADR-030）
export async function createProject(ownerId: string, input: { name: string; deviceType: DeviceType; seedColor?: string; presetId?: string }, kind: ProjectKind = 'app') {
  // 按设计预设开局（v0.40 REQ-CORE-021）：预设存的是输入，tokens 这里现算；素材在事务外复制（要读写对象存储）
  const { copyPresetAssets, presetSeed } = await import('./presets.ts');
  const preset = input.presetId ? await presetSeed(ownerId, input.presetId) : null;
  const seedColor = preset?.seedColor ?? input.seedColor ?? DEFAULT_SEED;
  const created = await db.transaction(async (tx) => {
    const [project] = await tx.insert(schema.projects).values({ ownerId, name: input.name, deviceType: input.deviceType, kind }).returning();
    // 没选预设时用新建项目的设计系统（ADR-028 v0.92）：中性色板、sharp 圆角档、按设备的配方与 DESIGN.md
    const fresh = preset ? null : newProjectDesign(input.name, input.deviceType, seedColor);
    const palette = (preset?.palette as Palette | null) ?? fresh?.palette ?? null;
    const colorMode = (preset?.colorMode as ColorMode) ?? 'light';
    const tokens = preset
      ? tokensFromSeed(seedColor, { fontFamily: preset.fontFamily, fontSource: preset.fontSource as FontSource, fontUrl: preset.fontUrl, radiusScale: preset.radiusScale as keyof typeof RADIUS_SCALES, palette: palette?.[colorMode], colorMode, globalCss: globalCssOf(preset.designMd) })
      : fresh!.tokens;
    const [ds] = await tx.insert(schema.designSystems).values({
      projectId: project.id, seedColor, tokens, palette, colorMode,
      designMd: preset?.designMd ?? fresh!.designMd,
      components: preset?.components ?? fresh!.components,
    }).returning();
    // 第一端（REQ-CORE-049 / API-CORE-003）：同一事务里建出来，草稿本没有端（INV-CORE-008）
    const surfaces: SurfaceRow[] = kind === 'app' ? [await insertFirstSurface(tx, project.id, input.deviceType)] : [];
    return { project, designSystem: ds, surfaces };
  });
  if (preset) await copyPresetAssets(preset.id, created.project.id).catch(() => {});
  return created;
}

export async function ownedProject(ownerId: string, projectId: string): Promise<ProjectRow> {
  const [p] = await db.select().from(schema.projects).where(and(eq(schema.projects.id, projectId), eq(schema.projects.ownerId, ownerId)));
  if (!p) throw problems.notFound();
  return p;
}

// API-CORE-027：应用简介 / 样板屏 / 改名（REQ-CORE-016）
export async function updateProject(ownerId: string, projectId: string, patch: { name?: string; brief?: string; exemplarScreenId?: string | null }): Promise<ProjectRow> {
  const project = await ownedProject(ownerId, projectId);
  if (patch.exemplarScreenId) {
    const [s] = await db.select({ id: schema.screens.id }).from(schema.screens).where(and(eq(schema.screens.id, patch.exemplarScreenId), eq(schema.screens.projectId, project.id)));
    if (!s) throw problems.validation([{ path: 'exemplarScreenId', message: L('样板屏必须是本项目的屏', 'The exemplar screen must be a screen in this project') }]);
  }
  const [updated] = await db.update(schema.projects).set({ ...patch, updatedAt: new Date() }).where(eq(schema.projects.id, project.id)).returning();
  await notifyCanvas(project.id, { reason: 'project' });
  return updated;
}

// API-CORE-031：删项目——行级联（屏 / 修订 / 作业 / 消息 / 连线 / 设计系统都挂在 projects 上），对象文件按前缀清；
// 有进行中的作业先拒（worker 还在往里写，删了它会撞外键）。使用记录开着时（ADR-035）删之前取下各表的行，删掉之后、清对象之前写进归档
export async function deleteProject(ownerId: string, projectId: string): Promise<void> {
  const project = await ownedProject(ownerId, projectId);
  const [active] = await db.select({ id: schema.generationJobs.id }).from(schema.generationJobs)
    .where(and(eq(schema.generationJobs.projectId, project.id), inArray(schema.generationJobs.status, ['queued', 'running']))).limit(1);
  if (active) throw problems.projectBusy();
  const archive = await archiveProject(project.id);
  // 台账快照名刷成删除前的名字（ADR-036）：改过名再删，用量看板也按最后的名字显示
  await db.transaction(async (tx) => {
    await tx.update(schema.usageEntries).set({ projectName: project.name }).where(eq(schema.usageEntries.projectId, project.id));
    await tx.delete(schema.projects).where(eq(schema.projects.id, project.id));
  });
  await saveArchive(archive);
  await storage.deletePrefix(`projects/${project.id}/`).catch((e) => console.warn(`[project ${project.id}] 对象文件清理失败：${(e as Error).message}`));
  // 还开着这个项目的画布：事件流发完这一条就关，画布重取得 404（API-CORE-030 v0.77）
  await notifyCanvas(project.id, { reason: 'project_deleted' });
}

// 草稿本不进列表（INV-CORE-002）：项目切换器、入口 / 的落点与 quilt.list_projects 都经这里，漏一处它就以一个叫「草稿本」的项目露出来
export async function listProjects(ownerId: string, cursor?: string, limit = 50): Promise<{ items: ProjectDto[]; nextCursor: string | null }> {
  const mine = and(eq(schema.projects.ownerId, ownerId), ne(schema.projects.kind, 'sketchbook'));
  const where = cursor ? and(mine, lt(schema.projects.updatedAt, new Date(cursor))) : mine;
  const rows = await db.select().from(schema.projects).where(where).orderBy(desc(schema.projects.updatedAt)).limit(limit + 1);
  const items = rows.slice(0, limit).map(projectDto);
  return { items, nextCursor: rows.length > limit ? rows[limit - 1].updatedAt.toISOString() : null };
}

export const projectDto = (p: ProjectRow): ProjectDto => ({ id: p.id, name: p.kind === 'sketchbook' ? sketchbookName() : p.name, deviceType: p.deviceType as DeviceType, status: p.status as 'active' | 'archived', brief: p.brief, exemplarScreenId: p.exemplarScreenId, kind: p.kind as ProjectKind, createdAt: p.createdAt.toISOString(), updatedAt: p.updatedAt.toISOString() });
export const designSystemDto = (d: typeof schema.designSystems.$inferSelect): DesignSystemDto => ({ id: d.id, projectId: d.projectId, seedColor: d.seedColor, tokens: d.tokens, palette: (d.palette as DesignSystemDto['palette']) ?? null, colorMode: d.colorMode as DesignSystemDto['colorMode'], designMd: d.designMd, components: d.components, version: d.version });
export const jobDto = (j: JobRow): JobDto => ({ id: j.id, projectId: j.projectId, kind: j.kind as JobDto['kind'], status: j.status as JobDto['status'], runner: j.runner as JobRunner, input: j.input, output: j.output, createdAt: j.createdAt.toISOString(), startedAt: j.startedAt?.toISOString() ?? null, finishedAt: j.finishedAt?.toISOString() ?? null });

export async function screenDtos(project: ProjectRow, rows: ScreenRow[], surfaces?: SurfaceRow[]): Promise<ScreenDto[]> {
  const revIds = rows.map((s) => s.currentRevisionId).filter((x): x is string => !!x);
  const revs = revIds.length ? await db.select().from(schema.screenRevisions).where(inArray(schema.screenRevisions.id, revIds)) : [];
  const byId = new Map(revs.map((r) => [r.id, r]));
  // 待采用的候选批（REQ-CORE-015）：current 是未结清的候选 → 数同批有几版
  const pending = revs.filter((r) => r.candidateIndex !== null && !r.candidateSettledAt && r.jobId);
  const counts = new Map<string, number>();
  if (pending.length) {
    const rowsC = await db.select({ screenId: schema.screenRevisions.screenId, jobId: schema.screenRevisions.jobId, n: sql<number>`count(*)::int` }).from(schema.screenRevisions)
      .where(and(inArray(schema.screenRevisions.jobId, pending.map((r) => r.jobId!)), isNotNull(schema.screenRevisions.candidateIndex), isNull(schema.screenRevisions.candidateSettledAt)))
      .groupBy(schema.screenRevisions.screenId, schema.screenRevisions.jobId);
    for (const c of rowsC) counts.set(`${c.screenId}|${c.jobId}`, c.n);
  }
  const previewToken = signPreview(project.id, stableExpiry(config.previewTokenMinutes));
  // 草稿的写回目标（REQ-CORE-044）：那一屏在哪个项目、叫什么，草稿本页的「来自」与写回弹层的缺省值要用；那一屏已被删时取不到，target 为 null
  const targetIds = rows.map((s) => s.targetScreenId).filter((x): x is string => !!x);
  const targetRows = targetIds.length ? await db.select({ id: schema.screens.id, screenName: schema.screens.name, projectId: schema.projects.id, projectName: schema.projects.name })
    .from(schema.screens).innerJoin(schema.projects, eq(schema.projects.id, schema.screens.projectId)).where(inArray(schema.screens.id, targetIds)) : [];
  const targets = new Map(targetRows.map(({ id, ...t }) => [id, t]));
  // 视口按屏所在端的设备（REQ-CORE-049）；草稿按画框
  const deviceOf = new Map((surfaces ?? (rows.some((s) => s.surfaceId) ? await surfacesOf(project.id) : [])).map((f) => [f.id, f.deviceType]));
  return Promise.all(rows.map(async (s) => {
    const rev = s.currentRevisionId ? byId.get(s.currentRevisionId) : undefined;
    // 草稿按画框给尺寸（REQ-CORE-040），与截图同一出处；普通屏仍是项目的设备形态
    const { size } = shotSpecFor({ kind: project.kind, deviceType: (s.surfaceId && deviceOf.get(s.surfaceId)) || project.deviceType }, s);
    const n = rev?.jobId && rev.candidateIndex !== null && !rev.candidateSettledAt ? counts.get(`${s.id}|${rev.jobId}`) ?? 0 : 0;
    return {
      id: s.id, projectId: s.projectId, name: s.name, route: s.route, purpose: s.purpose, x: s.x, y: s.y, width: size.w, height: size.h,
      currentRevisionId: rev?.id ?? null, currentRevisionSeq: rev?.seq ?? null,
      screenshotUrl: rev?.screenshotKey ? await storage.signedUrl(rev.screenshotKey) : null,
      thumbUrl: rev?.thumbKey ? await storage.signedUrl(rev.thumbKey) : null,
      // 草稿本的草稿带上界面语言：预览服务按它给文档标题里的草稿本名（API-CORE-046）
      previewUrl: rev ? `${config.previewOrigin}/p/${project.id}/${s.id}?rev=${rev.id}&t=${previewToken}${project.kind === 'sketchbook' ? `&lang=${requestLocale()}` : ''}` : null,
      lintPassed: rev ? (rev.lintReport as { passed?: boolean }).passed ?? null : null,
      // 偏离条数（v0.43）：契约是透镜不是闸门，画布只报「偏离了几处」，取舍由设计师做
      deviations: rev ? ((rev.lintReport as { violations?: unknown[] }).violations ?? []).length : 0,
      pendingCandidates: n >= 2 && rev?.jobId ? { jobId: rev.jobId, count: n } : null,
      variantOf: s.variantOf ?? null, variantName: s.variantName ?? null, presentation: s.presentation as Presentation, frame: (s.frame as DraftFrame | null) ?? null,
      refProjectId: s.refProjectId ?? null, targetScreenId: s.targetScreenId ?? null, targetQid: s.targetQid ?? null,
      target: s.targetScreenId ? targets.get(s.targetScreenId) ?? null : null,
      surfaceId: s.surfaceId ?? null, group: s.groupName ?? null, states: (rev?.states as RevisionStates | null) ?? null,
      updatedAt: s.updatedAt.toISOString(),
    };
  }));
}

export async function getProjectDetail(ownerId: string, projectId: string): Promise<ProjectDetailDto> {
  const project = await ownedProject(ownerId, projectId);
  const [ds] = await db.select().from(schema.designSystems).where(eq(schema.designSystems.projectId, projectId));
  const rows = await db.select().from(schema.screens).where(eq(schema.screens.projectId, projectId)).orderBy(schema.screens.createdAt);
  const surfaces = await surfacesOf(projectId);
  const linkRows = await db.select().from(schema.links).where(eq(schema.links.projectId, projectId));
  const activeJobs = await db.select().from(schema.generationJobs).where(and(eq(schema.generationJobs.projectId, projectId), inArray(schema.generationJobs.status, ['queued', 'running'])));
  const links: LinkDto[] = linkRows.map((l) => ({ fromScreenId: l.fromScreenId, qid: l.elementQid, href: l.href, toScreenId: l.toScreenId }));
  const { componentRows, componentDtos } = await import('./components.ts');
  const { assetsOf } = await import('./assets.ts');
  // 素材随详情一起给（v0.35 REQ-CORE-019）：风格指南卡片与设计系统面板用的是同一份，分两次取会各刷各的
  // 共享组件也随详情走（v0.46 REQ-EDIT-006）：画布上的组件卡与输入框的目标标签都从这一份读
  return { project: projectDto(project), designSystem: designSystemDto(ds), surfaces: surfaces.map(surfaceDto), screens: await screenDtos(project, rows, surfaces), links, activeJobs: activeJobs.map(jobDto), assets: await assetsOf(project.id), components: await componentDtos(project, await componentRows(project.id)) };
}
