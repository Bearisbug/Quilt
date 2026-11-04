DROP INDEX "components_project_name_uq";--> statement-breakpoint
ALTER TABLE "components" ADD COLUMN "surface_id" uuid;--> statement-breakpoint
ALTER TABLE "components" ADD CONSTRAINT "components_surface_id_surfaces_id_fk" FOREIGN KEY ("surface_id") REFERENCES "public"."surfaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
-- 回填（ADR-043，§25 共享组件按端）：组件指向用它的屏最多的那一端，一样多取端顺序靠前的
UPDATE "components" AS c SET "surface_id" = (
  SELECT s."surface_id" FROM "component_uses" AS u
  JOIN "screens" AS s ON s."id" = u."screen_id"
  JOIN "surfaces" AS f ON f."id" = s."surface_id"
  WHERE u."project_id" = c."project_id" AND u."name" = c."name"
  GROUP BY s."surface_id", f."position", f."created_at"
  ORDER BY count(*) DESC, f."position", f."created_at"
  LIMIT 1
);--> statement-breakpoint
-- 没屏用的指向项目第一端
UPDATE "components" AS c SET "surface_id" = (
  SELECT f."id" FROM "surfaces" AS f WHERE f."project_id" = c."project_id" ORDER BY f."position", f."created_at" LIMIT 1
) WHERE c."surface_id" IS NULL;--> statement-breakpoint
-- 几端都在用的：其余每端一份副本，这几端的屏照样跟着组件变
INSERT INTO "components" ("project_id", "surface_id", "name", "html", "summary", "active_class", "inactive_class", "x", "y", "version", "created_at", "updated_at")
SELECT DISTINCT c."project_id", s."surface_id", c."name", c."html", c."summary", c."active_class", c."inactive_class", c."x", c."y", c."version", c."created_at", c."updated_at"
FROM "components" AS c
JOIN "component_uses" AS u ON u."project_id" = c."project_id" AND u."name" = c."name"
JOIN "screens" AS s ON s."id" = u."screen_id"
WHERE s."surface_id" IS NOT NULL AND s."surface_id" <> c."surface_id";--> statement-breakpoint
-- 草稿本没有端：经 MCP 建在草稿本里的组件放不进任何一端
DELETE FROM "components" WHERE "surface_id" IS NULL;--> statement-breakpoint
ALTER TABLE "components" ALTER COLUMN "surface_id" SET NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "components_surface_name_uq" ON "components" USING btree ("surface_id","name");
