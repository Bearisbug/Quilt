import { eq } from 'drizzle-orm';
import { buildPrelude, globalCodeFor, type GlobalCode, type Tokens } from '@quilt/core';
import { db, schema } from '../db/client.ts';

type DesignRow = { tokens: unknown; designMd: string };

// 一端适用的全局块（ADR-005 v1.62）：端按 id 查名字；没有端（草稿、没带端的组件卡）只带不分端的块
export async function globalsFor(ds: DesignRow, surfaceId: string | null | undefined): Promise<GlobalCode> {
  const [s] = surfaceId ? await db.select({ name: schema.surfaces.name }).from(schema.surfaces).where(eq(schema.surfaces.id, surfaceId)) : [];
  return globalCodeFor(ds.designMd, s?.name ?? null);
}

/** 屏的 prelude：token 加这一屏所在端适用的全局块 */
export async function preludeFor(ds: DesignRow, surfaceId: string | null | undefined): Promise<string> {
  return buildPrelude(ds.tokens as Tokens, await globalsFor(ds, surfaceId));
}

/** 逐屏落库时（回刷、组件回刷、一个作业里的几屏）同一端只拼一次 */
export function preludeCache(ds: DesignRow): (surfaceId: string | null) => Promise<string> {
  const memo = new Map<string | null, Promise<string>>();
  return (surfaceId) => { if (!memo.has(surfaceId)) memo.set(surfaceId, preludeFor(ds, surfaceId)); return memo.get(surfaceId)!; };
}
