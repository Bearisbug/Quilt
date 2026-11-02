import path from 'node:path';
import os from 'node:os';
import { existsSync } from 'node:fs';
import { config as loadDotenv } from 'dotenv';

// 配置来源（ADR-016）：打包运行时 QUILT_HOME 已由 bin 设好，密钥在 $QUILT_HOME/config.env（首次启动自动生成）；
// 仓库内开发时读仓库根的 .env（密钥纪律：只进 .env，仓内只有 .env.example）。
const home = process.env.QUILT_HOME ? path.resolve(process.env.QUILT_HOME) : null;
if (home) loadDotenv({ path: path.join(home, 'config.env'), quiet: true });
else loadDotenv({ path: path.resolve(import.meta.dirname, '../../../.env'), quiet: true });

const env = (k: string, d?: string): string => {
  const v = process.env[k];
  if (v === undefined || v === '') { if (d !== undefined) return d; throw new Error(`missing env ${k}`); }
  return v;
};

const apiPort = Number(env('API_PORT', '3100'));
const previewPort = Number(env('PREVIEW_PORT', '3101'));
const llmDriver = env('LLM_DRIVER', 'agent-sdk') as 'agent-sdk' | 'codex' | 'anthropic' | 'gemini' | 'stub';

export const config = {
  /** 本地数据目录：打包运行时 = QUILT_HOME（默认 ~/.quilt）；仓库内开发 = 仓库根 .data；隔离测试栈用 QUILT_DATA_DIR 各给一份，测试写的对象与使用记录不混进开发实例 */
  dataDir: home ?? (process.env.QUILT_DATA_DIR ? path.resolve(process.env.QUILT_DATA_DIR) : path.resolve(import.meta.dirname, '../../../.data')),
  /** 留空 = 内置 PGlite（$dataDir/db）；设了 = 外部 Postgres（开发 docker / 将来 SaaS） */
  databaseUrl: process.env.DATABASE_URL ?? '',
  migrationsDir: process.env.QUILT_MIGRATIONS_DIR ?? path.resolve(import.meta.dirname, '../drizzle'),
  // 屏文档引用的外网脚本的副本（§17 v1.06）：开发态在 packages/core/vendor，打包后复制进 dist/vendor
  vendorDir: process.env.QUILT_VENDOR_DIR ?? path.resolve(import.meta.dirname, '../../../packages/core/vendor'),
  apiPort, previewPort,
  // 本地版只绑回环地址；MCP 免鉴权另靠 Host / Origin 来源校验（lib/origin.ts，§15 安全）
  bindHost: env('BIND_HOST', '127.0.0.1'),
  // 打包运行时静态前端由 API 进程托管，画布与 API 同源；开发时 Vite 在 6688 代理 /v1
  webDist: process.env.WEB_DIST && existsSync(process.env.WEB_DIST) ? path.resolve(process.env.WEB_DIST) : '',
  webOrigin: env('WEB_ORIGIN', home ? `http://localhost:${apiPort}` : 'http://localhost:6688'),
  apiOrigin: env('API_ORIGIN', `http://localhost:${apiPort}`),
  // 预览域与主站不同 origin 即够（无 cookie）：打包时用 127.0.0.1（Safari 不解析 *.localhost），开发保留 preview.localhost
  previewOrigin: env('PREVIEW_ORIGIN', home ? `http://127.0.0.1:${previewPort}` : `http://preview.localhost:${previewPort}`),
  openBrowser: env('QUILT_OPEN_BROWSER', '0') === '1',
  version: env('QUILT_VERSION', '0.1.0'),
  previewSigningSecret: env('PREVIEW_SIGNING_SECRET', 'dev-preview-secret-change-me'),
  llmDriver,
  llmStub: env('LLM_STUB', '') as '' | '503' | 'fixture',
  // 用户自填通道密钥的加密主密钥（ADR-013）；为空则拒绝保存含密钥的通道（fail closed）。打包运行时首次启动自动生成
  secretsKey: process.env.QUILT_SECRETS_KEY ?? '',
  anthropicApiKey: process.env.ANTHROPIC_API_KEY ?? '',
  geminiApiKey: process.env.GEMINI_API_KEY ?? '',
  geminiVertex: env('GEMINI_VERTEX', '') === '1',
  gcpProject: env('GOOGLE_CLOUD_PROJECT', ''),
  gcpLocation: env('GOOGLE_CLOUD_LOCATION', 'global'),
  // 本机多个 Claude 账号轮换（§17 Claude Agent SDK，v1.56）：挑账号的程序，留空 = 用 API 进程自己的登录态
  claudeProfilePicker: process.env.QUILT_CLAUDE_PROFILE_PICKER ?? '',
  model: env('QUILT_MODEL', 'claude-sonnet-5'),
  modelInitial: env('QUILT_MODEL_INITIAL', 'claude-sonnet-5'),
  // 本机 agent（REQ-AGENT-003 v0.34）：Claude Code 会话登记处，投递按这里的记录找会话的 inbox socket。QUILT_CLAUDE_SESSIONS_DIR 只给测试桩用
  claudeSessionsDir: process.env.QUILT_CLAUDE_SESSIONS_DIR ? path.resolve(process.env.QUILT_CLAUDE_SESSIONS_DIR) : path.join(os.homedir(), '.claude', 'sessions'),
  // Codex（v0.68 ADR-020）：线程库与写锁在 CODEX_HOME（缺省 ~/.codex）下；命令缺省在 PATH 上找 codex；
  // 线程没打开时用深链接让桌面版打开它。三个 QUILT_CODEX_* 只给测试桩用（假线程库、假 codex、不真去开桌面版）
  codexHome: path.resolve(process.env.QUILT_CODEX_HOME || process.env.CODEX_HOME || path.join(os.homedir(), '.codex')),
  codexBin: process.env.QUILT_CODEX_BIN ?? '',
  codexOpener: process.env.QUILT_CODEX_OPENER ?? '',
  agentJobTimeoutMs: 30 * 60_000,
  storageDriver: env('STORAGE_DRIVER', 'fs') as 'fs' | 's3',
  s3: { bucket: process.env.S3_BUCKET ?? '', region: process.env.S3_REGION ?? '', endpoint: process.env.S3_ENDPOINT ?? '', accessKeyId: process.env.S3_ACCESS_KEY_ID ?? '', secretAccessKey: process.env.S3_SECRET_ACCESS_KEY ?? '' },
  screenshotChannel: process.env.SCREENSHOT_BROWSER_CHANNEL ?? '',
  // screenshot.prune 启动后多久先扫一轮（§17 v1.27，缺省 2 分钟）。QUILT_SCREENSHOT_PRUNE_FIRST_MS 只给测试用（TC-CORE-151），只在 LLM_DRIVER=stub 时认
  screenshotPruneFirstMs: llmDriver === 'stub' && process.env.QUILT_SCREENSHOT_PRUNE_FIRST_MS ? Number(process.env.QUILT_SCREENSHOT_PRUNE_FIRST_MS) : 2 * 60_000,
  // 截图浏览器闲置多久关掉（§17 v1.49，缺省 5 分钟）。QUILT_SCREENSHOT_IDLE_MS 只给测试用（TC-CORE-166），只在 LLM_DRIVER=stub 时认
  screenshotIdleMs: llmDriver === 'stub' && process.env.QUILT_SCREENSHOT_IDLE_MS ? Number(process.env.QUILT_SCREENSHOT_IDLE_MS) : 5 * 60_000,
  // §15 容量与限流
  workerConcurrency: Number(env('WORKER_CONCURRENCY', '20')),
  screenConcurrency: Number(env('SCREEN_CONCURRENCY', '4')),
  // 作业超时随预估调用数伸缩（REQ-CORE-008）：基数 + 每次调用 1 分钟 + 每屏确定性回刷 5 秒 + 改屏整屏重写的输出时间
  // （每 240 字符 1 秒：约 2.4 字符 / token × 100 token / s 的保守值，§11 v1.03），封顶 30 分钟。
  // QUILT_JOB_TIMEOUT_BASE_MS / QUILT_JOB_TIMEOUT_TOTAL_MS 只给测试用（超时路径的自动化用例，§11）：只在 LLM_DRIVER=stub 时认，真实安装里设了也不生效。
  // TOTAL 直接定死整个时限（例如让时限落在修订已落库、截图还没拍完的那一段）
  jobTimeoutMs: {
    base: llmDriver === 'stub' && process.env.QUILT_JOB_TIMEOUT_BASE_MS ? Number(process.env.QUILT_JOB_TIMEOUT_BASE_MS) : 3 * 60_000,
    total: llmDriver === 'stub' && process.env.QUILT_JOB_TIMEOUT_TOTAL_MS ? Number(process.env.QUILT_JOB_TIMEOUT_TOTAL_MS) : 0,
    perCall: 60_000, perScreen: 5_000, outputCharsPerSec: 240, max: 30 * 60_000,
  },
  // 测试栈可调（只在 stub 驱动下生效，TEST.md §3）：stub 作业几秒一个，e2e 一分钟内就能建满 10 个，原来只能干等窗口
  rateLimitJobsPerMinute: llmDriver === 'stub' && process.env.QUILT_RATE_LIMIT_PER_MIN ? Number(process.env.QUILT_RATE_LIMIT_PER_MIN) : 10,
  maxScreensPerProject: 200,
  previewTokenMinutes: 10,
  objectUrlMinutes: 5,
  // HTML 上传位的签名 PUT 地址有效期；上传位最后一次写入后闲置这么久即由 upload.gc 删掉（§17 v0.82）
  uploadUrlMinutes: 10,
};
export type Config = typeof config;
