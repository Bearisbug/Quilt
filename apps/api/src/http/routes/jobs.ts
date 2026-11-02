import { Hono } from 'hono';
import { streamSSE } from 'hono/streaming';
import { eq } from 'drizzle-orm';
import { adoptGroupSchema, L } from '@quilt/core';
import { db, schema } from '../../db/client.ts';
import { parseBody, requireUser, type Env } from '../app.ts';
import { ownedJob, cancelJob } from '../../services/jobs.ts';
import { jobDto, ownedProject } from '../../services/projects.ts';
import { listCandidates, adoptCandidate, deriveLinks } from '../../services/screens.ts';
import { listJobEvents, subscribeJob, notifyCanvas } from '../../lib/events.ts';
import { problems, Problem } from '../../lib/errors.ts';
import { storage } from '../../lib/storage.ts';
import { surfacesOf } from '../../services/surfaces.ts';

export const jobRoutes = new Hono<Env>();

// API-CORE-026：候选覆盖层的数据（REQ-CORE-015）
jobRoutes.get('/v1/jobs/:jobId/candidates', async (c) => {
  const user = requireUser(c);
  const job = await ownedJob(user.id, c.req.param('jobId'));
  const project = await ownedProject(user.id, job.projectId);
  c.header('Cache-Control', 'no-store');
  return c.json(await listCandidates(project, job.id));
});

// API-CORE-025（整组）：把该作业产出候选的每一屏 current 都指向同 index 的修订；某屏没有该 index 或已不属同批则跳过
jobRoutes.post('/v1/jobs/:jobId/candidates/adopt', async (c) => {
  const user = requireUser(c);
  const job = await ownedJob(user.id, c.req.param('jobId'));
  const project = await ownedProject(user.id, job.projectId);
  const { index } = await parseBody(c, adoptGroupSchema);
  const cands = await listCandidates(project, job.id);
  const adopted: string[] = []; const skipped: string[] = [];
  for (const s of cands.screens) {
    const rev = s.revisions.find((r) => r.index === index);
    const [screen] = await db.select().from(schema.screens).where(eq(schema.screens.id, s.screenId));
    if (!rev || !screen) { skipped.push(s.screenId); continue; }
    try { await db.transaction((tx) => adoptCandidate(tx, screen, rev.id)); adopted.push(s.screenId); }
    catch (e) { if (e instanceof Problem) skipped.push(s.screenId); else throw e; }
  }
  if (adopted.length) {
    await db.transaction((tx) => deriveLinks(tx, project.id));
    await notifyCanvas(project.id, { reason: 'revision' });
  }
  return c.json({ adopted, skipped });
});

// 「<项目名> - Prototype.html」或「<草稿名>.html」：文件系统不收的字符换成 _；中文名靠 filename*（RFC 6266），filename 是 ASCII 兜底
function exportDisposition(fileName: string) {
  const name = fileName.replace(/[\\/:*?"<>|\u0000-\u001f\u007f]/g, '_');
  const encoded = encodeURIComponent(name).replace(/['()]/g, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`);
  return `attachment; filename="${name.replace(/[^\x20-\x7e]/g, '_')}"; filename*=UTF-8''${encoded}`;
}

// API-PROTO-002：导出作业完成后下载单文件原型
jobRoutes.get('/v1/jobs/:jobId/export', async (c) => {
  const user = requireUser(c);
  const job = await ownedJob(user.id, c.req.param('jobId'));
  const key = (job.output as { exportKey?: string } | null)?.exportKey;
  if (job.kind !== 'export_prototype' || job.status !== 'succeeded' || !key) throw problems.jobNotFinished();
  if (c.req.query('inline') === '1') return c.redirect(await storage.signedUrl(key), 302);
  const project = await ownedProject(user.id, job.projectId);
  // 项目有两端以上时文件名带端名（REQ-CORE-049）：取下载那一刻的名字，端已被删就只用项目名
  const { surfaceId, screenId } = job.input as { surfaceId?: string; screenId?: string };
  const surfaces = project.kind === 'app' ? await surfacesOf(project.id) : [];
  const surface = surfaces.length > 1 ? surfaces.find((s) => s.id === surfaceId) : undefined;
  // 草稿（REQ-CORE-053）同样取下载那一刻的草稿名，草稿已被删就用草稿本的名字
  const [draft] = screenId ? await db.select({ name: schema.screens.name }).from(schema.screens).where(eq(schema.screens.id, screenId)) : [];
  // 导出产物超过 24 小时由 storage.gc 清掉（§17 v1.03）
  const body = await storage.get(key).catch(() => { throw new Problem(404, '/errors/not-found', L('资源不存在', 'Not found'), { detail: L('导出文件已清理（超过 24 小时），重新导出一次', 'The export file was cleaned up (older than 24 hours); export again') }); });
  c.header('Content-Type', 'text/html; charset=utf-8');
  c.header('Content-Disposition', exportDisposition(screenId ? `${draft?.name ?? project.name}.html` : `${surface ? `${project.name} · ${surface.name}` : project.name} - Prototype.html`));
  c.header('Cache-Control', 'private, no-store');
  return c.body(new Uint8Array(body));
});

// API-CORE-007
jobRoutes.get('/v1/jobs/:jobId', async (c) => {
  const user = requireUser(c);
  c.header('Cache-Control', 'no-store');
  return c.json({ job: jobDto(await ownedJob(user.id, c.req.param('jobId'))) });
});

// API-CORE-009
jobRoutes.post('/v1/jobs/:jobId/cancel', async (c) => {
  const user = requireUser(c);
  const job = await ownedJob(user.id, c.req.param('jobId'));
  return c.json({ job: jobDto(await cancelJob(job)) });
});

// API-CORE-008：SSE，事件带 seq，支持 Last-Event-ID 续传；终态事件后关闭。
const TERMINAL = new Set(['succeeded', 'failed', 'cancelled']);
jobRoutes.get('/v1/jobs/:jobId/events', async (c) => {
  const user = requireUser(c);
  const job = await ownedJob(user.id, c.req.param('jobId'));
  let last = Number(c.req.header('last-event-id') ?? c.req.query('after') ?? 0) || 0;
  return streamSSE(c, async (stream) => {
    let open = true;
    let unsubscribe = () => {};
    stream.onAbort(() => { open = false; unsubscribe(); });
    const flush = async () => {
      const rows = await listJobEvents(job.id, last);
      for (const e of rows) {
        last = e.seq;
        await stream.writeSSE({ id: String(e.seq), event: e.type, data: JSON.stringify({ seq: e.seq, type: e.type, data: e.data, at: e.createdAt.toISOString() }) });
        if (TERMINAL.has(e.type)) { open = false; }
      }
    };
    let pending = false;
    unsubscribe = await subscribeJob(job.id, () => { pending = true; });
    await flush();
    let idle = 0;
    while (open) {
      await stream.sleep(250);
      if (pending) { pending = false; idle = 0; await flush(); continue; }
      idle += 250;
      if (idle >= 15_000) { idle = 0; await stream.writeSSE({ event: 'ping', data: '' }); await flush(); }
    }
    unsubscribe();
  });
});
