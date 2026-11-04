-- 全局块不再存进 tokens（ADR-005 v1.62）：prelude 每次拼时从 DESIGN.md 现取，v1.57 写进 tokens 的 globalCss 删掉
UPDATE "design_systems" SET "tokens" = "tokens" - 'globalCss' WHERE "tokens" ? 'globalCss';
