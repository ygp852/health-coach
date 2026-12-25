import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Hono } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import { z } from 'zod';
import {
  ExtractDraftItemSchema,
  LlmProviderPresetSchema,
  SOURCE_PRIORITY,
  StructuredTipSchema,
  type WeeklyMetricsSnapshot,
} from '../shared/contracts.js';
import { HealthDatabase, PROVIDER_DEFAULTS, type LlmRuntimeConfig } from './db.js';
import {
  addDays,
  classifySportCategory,
  computeWeeklySnapshot,
  evaluateRulebookItem,
  getIsoWeekBounds,
} from './domain/metrics.js';
import { buildFullExportZip, MAX_IMPORT_BYTES, parseAndImportXiaomiFile } from './importer.js';
import { OpenAiCompatibleGateway, parseQuickTextDrafts, type LlmGateway } from './llm.js';

const SESSION_COOKIE = 'hc_session';
const LOCK_MAX_ATTEMPTS = 5;
const LOCK_DURATION_MS = 15 * 60 * 1000;

export interface CreateAppOptions {
  db: HealthDatabase;
  llm?: LlmGateway;
  staticDir?: string;
  now?: () => Date;
}

export function createApp(options: CreateAppOptions) {
  const { db } = options;
  const llm: LlmGateway = options.llm ?? new OpenAiCompatibleGateway();
  const nowFn = options.now ?? (() => new Date());
  const app = new Hono();

  let importMutexLocked = false;
  let activeImportJobId: string | null = null;

  const getTodayStr = () => {
    const dt = new Date(nowFn().getTime() + 8 * 3600 * 1000);
    return dt.toISOString().slice(0, 10);
  };

  /** PRD F04: 默认复盘上一个完整自然周（周一至周日）；若仅有当周数据则返回当周 */
  const getDefaultReviewWindow = () => {
    const today = getTodayStr();
    const latest = db.getLatestDataDate() ?? today;
    const latestBounds = getIsoWeekBounds(latest);
    if (latestBounds.weekEnd >= today) {
      const prevStart = addDays(latestBounds.weekStart, -7);
      const prevEnd = addDays(latestBounds.weekStart, -1);
      const hasPrevData =
        db.getAllSleeps().some((s) => s.date >= prevStart && s.date <= prevEnd) ||
        db.getAllWorkouts().some((w) => w.date >= prevStart && w.date <= prevEnd);
      if (hasPrevData) {
        return { weekStart: prevStart, weekEnd: prevEnd, isPartialWeek: false };
      }
      return { weekStart: latestBounds.weekStart, weekEnd: latestBounds.weekEnd, isPartialWeek: true };
    }
    return { weekStart: latestBounds.weekStart, weekEnd: latestBounds.weekEnd, isPartialWeek: false };
  };

  const computeSnapshotForWeek = (weekStart?: string, weekEnd?: string, isPartialWeek?: boolean): WeeklyMetricsSnapshot => {
    const def = getDefaultReviewWindow();
    const ws = weekStart ?? def.weekStart;
    const we = weekEnd ?? addDays(ws, 6);
    const partial = isPartialWeek ?? (we >= getTodayStr());
    const age = Number(db.getSetting('age') ?? 34);
    const sleepGoalHours = Number(db.getSetting('sleep_goal_hours') ?? 7.5);

    return computeWeeklySnapshot({
      sleeps: db.getAllSleeps(),
      vitals: db.getAllVitals(),
      workouts: db.getAllWorkouts(),
      tags: db.getAllTags(),
      age,
      sleepGoalHours,
      weekStart: ws,
      weekEnd: we,
      isPartialWeek: partial,
    });
  };

  // ============================================================================
  // 公开探活与鉴权接口 (RULE-01)
  // ============================================================================

  app.get('/api/health', (c) => {
    try {
      db.db.prepare('SELECT 1').get();
      return c.json({ status: 'ok', db: 'ready' });
    } catch {
      return c.json({ status: 'error', db: 'unavailable' }, 500);
    }
  });

  app.get('/api/auth/status', async (c) => {
    const token = getCookie(c, SESSION_COOKIE);
    const epoch = db.getSetting('session_epoch') ?? 'init';
    const authenticated = token ? await db.crypto.verifySessionToken(token, epoch) : false;
    const lockedUntil = Number(db.getSetting('auth_locked_until') ?? '0');
    const remainSec = lockedUntil > nowFn().getTime() ? Math.ceil((lockedUntil - nowFn().getTime()) / 1000) : 0;
    return c.json({
      authenticated,
      locked: remainSec > 0,
      lockRemainingSec: remainSec,
    });
  });

  app.post('/api/auth/login', async (c) => {
    const nowMs = nowFn().getTime();
    const lockedUntil = Number(db.getSetting('auth_locked_until') ?? '0');
    if (lockedUntil > nowMs) {
      const remainSec = Math.ceil((lockedUntil - nowMs) / 1000);
      return c.json(
        { error: `口令连续输错次数过多，已锁定，请 ${Math.ceil(remainSec / 60)} 分钟（${remainSec} 秒）后再试`, lockRemainingSec: remainSec },
        429,
      );
    }

    const body = await c.req.json().catch(() => null);
    const parsed = z.object({ passcode: z.string().min(1) }).safeParse(body);
    if (!parsed.success) {
      return c.json({ error: '请输入访问口令' }, 400);
    }

    const hash = db.getSetting('passcode_hash') ?? '';
    const ok = db.crypto.verifyPasscode(parsed.data.passcode, hash);
    if (!ok) {
      const fails = Number(db.getSetting('auth_fail_count') ?? '0') + 1;
      if (fails >= LOCK_MAX_ATTEMPTS) {
        const until = nowMs + LOCK_DURATION_MS;
        db.setSetting('auth_fail_count', String(fails));
        db.setSetting('auth_locked_until', String(until));
        return c.json(
          { error: '口令连续输错 5 次，已锁定 15 分钟', lockRemainingSec: Math.ceil(LOCK_DURATION_MS / 1000) },
          429,
        );
      }
      db.setSetting('auth_fail_count', String(fails));
      return c.json(
        { error: `访问口令错误（剩余 ${LOCK_MAX_ATTEMPTS - fails} 次机会）`, remainingAttempts: LOCK_MAX_ATTEMPTS - fails },
        401,
      );
    }

    db.setSetting('auth_fail_count', '0');
    db.setSetting('auth_locked_until', '0');
    const epoch = db.getSetting('session_epoch') ?? 'init';
    const token = await db.crypto.signSessionToken(epoch);

    const isHttps = c.req.header('x-forwarded-proto') === 'https' || c.req.url.startsWith('https://');
    setCookie(c, SESSION_COOKIE, token, {
      httpOnly: true,
      sameSite: 'Lax',
      secure: isHttps,
      path: '/',
      maxAge: 30 * 24 * 3600,
    });

    return c.json({ ok: true, settings: db.getPublicSettings() });
  });

  app.post('/api/auth/logout', async (c) => {
    // 仅已鉴权请求允许轮换 session_epoch，防止未登录访客恶意吊销主人会话
    const token = getCookie(c, SESSION_COOKIE);
    const epoch = db.getSetting('session_epoch') ?? 'init';
    const valid = token ? await db.crypto.verifySessionToken(token, epoch) : false;
    deleteCookie(c, SESSION_COOKIE, { path: '/' });
    if (!valid) {
      return c.json({ error: '未登录，无需退出' }, 401);
    }
    db.rotateSessionEpoch();
    return c.json({ ok: true });
  });

  // ============================================================================
  // 全站 API 鉴权保护中间件 (RULE-01 Fail-Closed)
  // ============================================================================

  app.use('/api/*', async (c, next) => {
    const p = c.req.path;
    if (p === '/api/health' || p === '/api/auth/status' || p === '/api/auth/login' || p === '/api/auth/logout') {
      return next();
    }
    const token = getCookie(c, SESSION_COOKIE);
    const epoch = db.getSetting('session_epoch') ?? 'init';
    const valid = token ? await db.crypto.verifySessionToken(token, epoch) : false;
    if (!valid) {
      return c.json({ error: '未登录或会话已失效，请重新输入访问口令' }, 401);
    }
    return next();
  });

  // ============================================================================
  // F01 & F06 个人设置、首次引导、大模型 Key 测通、口令与数据主权
  // ============================================================================

  app.get('/api/settings', (c) => {
    return c.json(db.getPublicSettings());
  });

  app.put('/api/settings/profile', async (c) => {
    const body = await c.req.json().catch(() => null);
    const parsed = z
      .object({
        age: z.number().int().min(12).max(100).optional(),
        sleepGoalHours: z.number().min(6).max(10).optional(),
        onboardingCompleted: z.boolean().optional(),
        themeMode: z.enum(['paper', 'watch']).optional(),
      })
      .safeParse(body);

    if (!parsed.success) {
      return c.json({ error: '个人锚点参数不合法（年龄 12–100，睡眠目标 6–10 小时）' }, 400);
    }

    const oldAge = Number(db.getSetting('age') ?? 34);
    if (parsed.data.age !== undefined) {
      db.setSetting('age', String(parsed.data.age));
      if (parsed.data.age !== oldAge) {
        const latest = db.getLatestDataDate() ?? getTodayStr();
        db.recomputeRecentAerobicLoads(parsed.data.age, addDays(latest, -30));
      }
    }
    if (parsed.data.sleepGoalHours !== undefined) {
      db.setSetting('sleep_goal_hours', String(parsed.data.sleepGoalHours));
      db.touchDataVersion();
    }
    if (parsed.data.onboardingCompleted !== undefined) {
      db.setSetting('onboarding_completed', parsed.data.onboardingCompleted ? 'true' : 'false');
    }
    if (parsed.data.themeMode !== undefined) {
      db.setSetting('theme_mode', parsed.data.themeMode);
    }

    return c.json({ ok: true, settings: db.getPublicSettings() });
  });

  app.put('/api/settings/llm', async (c) => {
    const body = await c.req.json().catch(() => null);
    const parsed = z
      .object({
        slot: z.enum(['primary', 'vision']),
        usePrimary: z.boolean().optional(),
        provider: LlmProviderPresetSchema.optional(),
        baseUrl: z.string().optional(),
        model: z.string().optional(),
        apiKey: z.string().optional(),
        clearKey: z.boolean().optional(),
      })
      .safeParse(body);

    if (!parsed.success) {
      return c.json({ error: '大模型配置参数错误' }, 400);
    }

    const { slot, usePrimary, provider, baseUrl, model, apiKey, clearKey } = parsed.data;
    const prefix = slot === 'primary' ? 'llm_primary' : 'llm_vision';

    if (slot === 'vision' && usePrimary !== undefined) {
      db.setSetting('llm_vision_use_primary', usePrimary ? 'true' : 'false');
    }
    if (provider !== undefined) {
      db.setSetting(`${prefix}_provider`, provider);
      if (!baseUrl && PROVIDER_DEFAULTS[provider].baseUrl) {
        db.setSetting(`${prefix}_base_url`, PROVIDER_DEFAULTS[provider].baseUrl);
      }
      if (!model) {
        const defModel = slot === 'vision' ? PROVIDER_DEFAULTS[provider].visionModel : PROVIDER_DEFAULTS[provider].textModel;
        if (defModel) db.setSetting(`${prefix}_model`, defModel);
      }
    }
    if (baseUrl !== undefined && baseUrl.trim().length > 0) {
      db.setSetting(`${prefix}_base_url`, baseUrl.trim());
    }
    if (model !== undefined && model.trim().length > 0) {
      db.setSetting(`${prefix}_model`, model.trim());
    }
    if (clearKey) {
      db.deleteSetting(`${prefix}_api_key_enc`);
      db.deleteSetting(`${prefix}_last_test_ok`);
    } else if (apiKey !== undefined && apiKey.trim().length > 0) {
      db.setSetting(`${prefix}_api_key_enc`, db.crypto.encryptSecret(apiKey.trim()));
    }

    return c.json({ ok: true, settings: db.getPublicSettings() });
  });

  app.post('/api/settings/llm/test', async (c) => {
    const body = await c.req.json().catch(() => null);
    const parsed = z
      .object({
        slot: z.enum(['primary', 'vision']),
        provider: LlmProviderPresetSchema.optional(),
        baseUrl: z.string().optional(),
        model: z.string().optional(),
        apiKey: z.string().optional(),
      })
      .safeParse(body);

    if (!parsed.success) {
      return c.json({ error: '测试连接参数错误' }, 400);
    }

    const { slot } = parsed.data;
    const existing = db.getLlmConfig(slot);
    const wasUsingPrimary = slot === 'vision' && db.getSetting('llm_vision_use_primary') !== 'false';
    const provider = parsed.data.provider ?? existing.provider;
    const providerChanged = provider !== existing.provider || wasUsingPrimary;

    // 切厂商或启用独立识图时强制优先用新厂商默认 URL/Model，严禁把新厂商 Key 发往旧厂商域名
    const defaultBaseUrl = PROVIDER_DEFAULTS[provider].baseUrl;
    const defaultModel = slot === 'vision' ? PROVIDER_DEFAULTS[provider].visionModel : PROVIDER_DEFAULTS[provider].textModel;
    const resolvedBaseUrl =
      parsed.data.baseUrl?.trim() || (providerChanged ? defaultBaseUrl : existing.baseUrl || defaultBaseUrl);
    const resolvedModel =
      parsed.data.model?.trim() || (providerChanged ? defaultModel : existing.model || defaultModel);

    const runtime: LlmRuntimeConfig = {
      provider,
      baseUrl: resolvedBaseUrl,
      model: resolvedModel,
      apiKey: parsed.data.apiKey?.trim() || existing.apiKey,
      lastTestOk: null,
    };

    const result = await llm.testConnection(runtime, slot === 'vision');

    // 仅当测试连接通过时才原子落库新草稿，防止错误配置覆盖原有可用凭据
    const prefix = slot === 'primary' ? 'llm_primary' : 'llm_vision';
    if (result.ok) {
      if (slot === 'vision') db.setSetting('llm_vision_use_primary', 'false');
      db.setSetting(`${prefix}_provider`, runtime.provider);
      db.setSetting(`${prefix}_base_url`, runtime.baseUrl);
      db.setSetting(`${prefix}_model`, runtime.model);
      if (parsed.data.apiKey?.trim()) {
        db.setSetting(`${prefix}_api_key_enc`, db.crypto.encryptSecret(parsed.data.apiKey.trim()));
      }
      db.setSetting(`${prefix}_last_test_ok`, 'true');
    } else {
      db.setSetting(`${prefix}_last_test_ok`, 'false');
    }

    return c.json({ ...result, settings: db.getPublicSettings() });
  });

  app.put('/api/settings/passcode', async (c) => {
    const body = await c.req.json().catch(() => null);
    const parsed = z
      .object({
        currentPasscode: z.string().min(1),
        newPasscode: z.string().min(4, '新口令至少 4 位'),
      })
      .safeParse(body);

    if (!parsed.success) {
      return c.json({ error: '请输入当前口令与至少 4 位的新口令' }, 400);
    }

    const hash = db.getSetting('passcode_hash') ?? '';
    if (!db.crypto.verifyPasscode(parsed.data.currentPasscode, hash)) {
      return c.json({ error: '当前口令不正确' }, 403);
    }

    // 修改口令立即失效全部旧会话
    db.resetPasscode(parsed.data.newPasscode);
    deleteCookie(c, SESSION_COOKIE, { path: '/' });
    return c.json({ ok: true, message: '口令已更新，旧会话已失效，请用新口令重新登录' });
  });

  app.get('/api/data/export', async () => {
    const zipBytes = await buildFullExportZip(db);
    return new Response(Buffer.from(zipBytes), {
      status: 200,
      headers: {
        'Content-Type': 'application/zip',
        'Content-Disposition': `attachment; filename="health-coach-export-${getTodayStr()}.zip"`,
      },
    });
  });

  app.post('/api/data/clear', async (c) => {
    const body = await c.req.json().catch(() => null);
    const parsed = z
      .object({
        confirmText: z.string(),
        passcode: z.string().min(1),
      })
      .safeParse(body);

    if (!parsed.success || parsed.data.confirmText !== '确认清空') {
      return c.json({ error: '请在确认框中准确输入「确认清空」' }, 400);
    }

    const hash = db.getSetting('passcode_hash') ?? '';
    if (!db.crypto.verifyPasscode(parsed.data.passcode, hash)) {
      return c.json({ error: '个人访问口令验证失败，已取消清空' }, 403);
    }

    // RULE-10: 只清业务数据，保留访问口令、大模型 Key 与个人锚点
    db.clearBusinessData();
    return c.json({ ok: true, message: '全部健康业务数据已清空，个人口令与大模型配置已保留' });
  });

  app.post('/api/data/demo', (c) => {
    const res = db.seedChineseDemoData(getTodayStr());
    return c.json({ ok: true, ...res });
  });

  // ============================================================================
  // F02 小米历史包异步导入、并发互斥、举铁 1 秒 RPE 与多模态确认卡片
  // ============================================================================

  app.post('/api/imports/xiaomi', async (c) => {
    // 在任何 await 之前同步抢占互斥锁，根治异步 TOCTOU 竞态
    if (importMutexLocked || db.hasRunningImportJob()) {
      return c.json({ error: '当前已有正在解析的导入任务，请等待完成后再提交' }, 409);
    }
    importMutexLocked = true;

    let filename = '';
    let bytes: Uint8Array | null = null;
    let password: string | undefined;

    try {
      const contentType = c.req.header('content-type') ?? '';
      if (contentType.includes('multipart/form-data')) {
        const form = await c.req.formData().catch(() => null);
        if (!form) {
          importMutexLocked = false;
          return c.json({ error: '表单上传解析失败' }, 400);
        }
        const file = form.get('file');
        const pwd = form.get('password');
        if (typeof pwd === 'string' && pwd.trim()) password = pwd.trim();
        if (!(file instanceof File)) {
          importMutexLocked = false;
          return c.json({ error: '请选择要上传的小米导出文件（.zip / .json / .csv）' }, 400);
        }
        filename = file.name;
        if (file.size > MAX_IMPORT_BYTES) {
          importMutexLocked = false;
          return c.json({ error: '文件大小超过 200MB 上限，请拆分后上传' }, 413);
        }
        bytes = new Uint8Array(await file.arrayBuffer());
      } else {
        const body = await c.req.json().catch(() => null);
        const parsed = z
          .object({
            filename: z.string().min(1),
            contentBase64: z.string().min(1),
            password: z.string().optional(),
          })
          .safeParse(body);
        if (!parsed.success) {
          importMutexLocked = false;
          return c.json({ error: '请提供有效的文件名与文件内容' }, 400);
        }
        filename = parsed.data.filename;
        password = parsed.data.password?.trim() || undefined;
        bytes = new Uint8Array(Buffer.from(parsed.data.contentBase64, 'base64'));
        if (bytes.byteLength > MAX_IMPORT_BYTES) {
          importMutexLocked = false;
          return c.json({ error: '文件大小超过 200MB 上限，请拆分后上传' }, 413);
        }
      }

      const lower = filename.toLowerCase();
      if (!lower.endsWith('.zip') && !lower.endsWith('.json') && !lower.endsWith('.csv')) {
        importMutexLocked = false;
        return c.json({ error: '不支持的文件格式，仅支持 .zip / .json / .csv' }, 400);
      }
    } catch {
      importMutexLocked = false;
      return c.json({ error: '上传文件读取失败' }, 400);
    }

    const job = db.createImportJob(filename);
    activeImportJobId = job.id;
    const fileBytes = bytes;

    // 异步解析并支持前端轮询进度（超时上限 120s，使用 activeImportJobId 防超时后误覆盖与误解锁）
    void (async () => {
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        if (activeImportJobId === job.id) {
          db.updateImportJob(job.id, { status: 'failed', errorMsg: '导入解析超时（超过 120 秒），请精简压缩包后重试' });
          activeImportJobId = null;
          importMutexLocked = false;
        }
      }, 120_000);
      try {
        const summary = await parseAndImportXiaomiFile({
          db,
          filename,
          bytes: fileBytes,
          password,
          onProgress: (pct) => {
            if (!timedOut) db.updateImportJob(job.id, { progressPct: pct });
          },
        });
        clearTimeout(timer);
        if (!timedOut && activeImportJobId === job.id) {
          db.updateImportJob(job.id, {
            status: 'done',
            progressPct: 100,
            summary: summary as unknown as Record<string, unknown>,
          });
        }
      } catch (err) {
        clearTimeout(timer);
        if (!timedOut && activeImportJobId === job.id) {
          const msg = err instanceof Error ? err.message : String(err);
          db.updateImportJob(job.id, { status: 'failed', errorMsg: msg });
        }
      } finally {
        if (activeImportJobId === job.id) {
          activeImportJobId = null;
          importMutexLocked = false;
        }
      }
    })();

    return c.json({ jobId: job.id, status: job.status }, 202);
  });

  app.get('/api/imports/:jobId', (c) => {
    const job = db.getImportJob(c.req.param('jobId'));
    if (!job) return c.json({ error: '导入任务不存在' }, 404);
    return c.json(job);
  });

  app.post('/api/extract', async (c) => {
    const body = await c.req.json().catch(() => null);
    const parsed = z
      .object({
        text: z.string().optional(),
        imagesBase64: z.array(z.string()).max(5).optional(),
      })
      .safeParse(body);

    if (!parsed.success || (!parsed.data.text?.trim() && (!parsed.data.imagesBase64 || parsed.data.imagesBase64.length === 0))) {
      return c.json({ error: '请提供一段文字或最多 5 张小米截图' }, 400);
    }

    const res = await llm.extractFromInput({
      textConfig: db.getLlmConfig('primary'),
      visionConfig: db.getLlmConfig('vision'),
      text: parsed.data.text,
      imagesBase64: parsed.data.imagesBase64,
      todayDate: getTodayStr(),
    });
    return c.json(res);
  });

  app.post('/api/extract/confirm', async (c) => {
    const body = await c.req.json().catch(() => null);
    const parsed = z.object({ drafts: z.array(ExtractDraftItemSchema).min(1) }).safeParse(body);
    if (!parsed.success) {
      return c.json({ error: '确认卡片数据格式无效' }, 400);
    }

    const age = Number(db.getSetting('age') ?? 34);
    let savedCount = 0;

    const tx = db.db.transaction(() => {
      for (const item of parsed.data.drafts) {
        if (item.kind === 'workout' && item.workout) {
          const w = item.workout;
          db.upsertWorkout(
            {
              id: crypto.randomUUID(),
              date: item.date,
              category: w.category ?? classifySportCategory(w.sportType),
              sportType: w.sportType,
              startTime: w.startTime ?? null,
              endTime: w.endTime ?? null,
              durationMin: w.durationMin,
              avgHr: w.avgHr ?? null,
              distanceM: w.distanceM ?? null,
              calories: w.calories ?? null,
              rpeScore: w.rpeScore,
              rpeIsEstimated: w.rpeScore === null,
              rpeSkipped: false,
              loadAu: 0,
              note: item.note,
              // RULE-02: 补录运动标为 screenshot_text (10)，便于官方导出包 (30) 覆盖修正时长/心率并保留用户 RPE
              sourcePriority: SOURCE_PRIORITY.screenshot_text,
            },
            age,
          );
          savedCount++;
        } else if (item.kind === 'sleep' && item.sleep) {
          db.upsertSleep({
            date: item.date,
            bedTime: item.sleep.bedTime ?? null,
            wakeTime: item.sleep.wakeTime ?? null,
            totalMin: Math.round(item.sleep.totalMin),
            deepMin: item.sleep.deepMin ?? null,
            lightMin: null,
            remMin: null,
            awakeMin: null,
            napMin: 0,
            sourcePriority: SOURCE_PRIORITY.screenshot_text,
          });
          savedCount++;
        } else if (item.kind === 'tag' && item.tag) {
          db.upsertDailyTags(item.date, item.tag.tags, item.tag.note ?? item.note);
          savedCount++;
        } else if (item.kind === 'vitals' && item.vitals) {
          db.upsertVitals({
            date: item.date,
            rhrBpm: item.vitals.rhrBpm ?? null,
            hrvMs: null,
            steps: null,
            weightKg: item.vitals.weightKg ?? null,
            strengthNote: item.vitals.strengthNote ?? null,
            isValidWearDay: item.vitals.rhrBpm !== null,
            // RULE-02: 截图/文字体征标为 screenshot_text (10)，官方包可纠偏 RHR，体重/举铁备忘由 upsertVitals 单独保留
            sourcePriority: SOURCE_PRIORITY.screenshot_text,
          });
          savedCount++;
        }
      }
    });
    tx();
    db.touchDataVersion();

    return c.json({ ok: true, savedCount, snapshot: computeSnapshotForWeek() });
  });

  app.get('/api/workouts/pending-rpe', (c) => {
    const latest = db.getLatestDataDate() ?? getTodayStr();
    const since = addDays(latest, -3);
    return c.json({ workouts: db.getPendingStrengthRpeWorkouts(since) });
  });

  app.post('/api/workouts/:id/rpe', async (c) => {
    const body = await c.req.json().catch(() => null);
    const parsed = z
      .object({
        rpeScore: z.number().min(1).max(10).nullable().optional(),
        skipped: z.boolean().optional(),
      })
      .safeParse(body);

    if (!parsed.success) {
      return c.json({ error: 'RPE 参数不合法' }, 400);
    }

    const age = Number(db.getSetting('age') ?? 34);
    const updated = db.updateWorkoutRpe(
      c.req.param('id'),
      parsed.data.rpeScore ?? null,
      Boolean(parsed.data.skipped),
      age,
    );
    if (!updated) return c.json({ error: '运动记录不存在' }, 404);
    return c.json({ ok: true, workout: updated, snapshot: computeSnapshotForWeek() });
  });

  app.post('/api/tags', async (c) => {
    const body = await c.req.json().catch(() => null);
    const parsed = z
      .object({
        date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
        tags: z.array(z.string()),
        note: z.string().nullable().optional(),
      })
      .safeParse(body);

    if (!parsed.success) return c.json({ error: '标签格式错误' }, 400);
    db.upsertDailyTags(parsed.data.date, parsed.data.tags, parsed.data.note ?? null);
    return c.json({ ok: true });
  });

  // ============================================================================
  // F03 首页看板与趋势总览
  // ============================================================================

  app.get('/api/dashboard', (c) => {
    const weekStart = c.req.query('weekStart') || undefined;
    const latestDate = db.getLatestDataDate();
    if (!latestDate) {
      return c.json({
        hasData: false,
        settings: db.getPublicSettings(),
        snapshot: null,
        review: null,
        pendingRpe: [],
        rulebook: db.listRulebookItems(),
      });
    }

    const snapshot = computeSnapshotForWeek(weekStart);
    const storedReview = db.getWeeklyReview(snapshot.weekStart);
    const pendingRpe = db.getPendingStrengthRpeWorkouts(addDays(latestDate, -3));
    const dataVersion = Number(db.getSetting('data_version') ?? '0');
    const reviewStale = storedReview ? Date.parse(storedReview.updatedAt) < dataVersion : false;

    const latestWeekStart = getIsoWeekBounds(latestDate).weekStart;
    const availableWeeks: Array<{ weekStart: string; weekEnd: string; isPartial: boolean }> = [];
    const today = getTodayStr();
    for (let i = 0; i < 6; i++) {
      const ws = addDays(latestWeekStart, -i * 7);
      const we = addDays(ws, 6);
      availableWeeks.push({ weekStart: ws, weekEnd: we, isPartial: we >= today });
    }

    return c.json({
      hasData: true,
      settings: db.getPublicSettings(),
      snapshot,
      review: storedReview,
      reviewStale,
      pendingRpe,
      rulebook: db.listRulebookItems(),
      availableWeeks,
    });
  });

  app.get('/api/trends', (c) => {
    const rangeDays = c.req.query('days') === '7' ? 7 : 30;
    const latestDate = db.getLatestDataDate();
    if (!latestDate) {
      return c.json({ hasData: false, rangeDays, points: [], baseline: null, rulebook: db.listRulebookItems() });
    }

    const startDate = addDays(latestDate, -(rangeDays - 1));
    const snapshotLatest = computeSnapshotForWeek(getIsoWeekBounds(latestDate).weekStart);
    const sleeps = new Map(db.getAllSleeps().map((s) => [s.date, s]));
    const vitals = new Map(db.getAllVitals().map((v) => [v.date, v]));
    const workoutsByDate = new Map<string, number>();
    const strengthByDate = new Map<string, number>();
    for (const w of db.getAllWorkouts()) {
      if (w.category === 'strength') {
        strengthByDate.set(w.date, (strengthByDate.get(w.date) ?? 0) + w.loadAu);
      } else {
        workoutsByDate.set(w.date, (workoutsByDate.get(w.date) ?? 0) + w.loadAu);
      }
    }

    const points = [];
    for (let i = 0; i < rangeDays; i++) {
      const d = addDays(startDate, i);
      const s = sleeps.get(d);
      const v = vitals.get(d);
      const vNext = vitals.get(addDays(d, 1));
      const rhr = vNext?.rhrBpm ?? v?.rhrBpm ?? null;
      points.push({
        date: d,
        label: d.slice(5),
        totalSleepHours: s ? Math.round((s.totalMin / 60) * 10) / 10 : null,
        deepSleepMin: s?.deepMin ?? null,
        rhrBpm: rhr,
        aerobicAu: Math.round(workoutsByDate.get(d) ?? 0),
        strengthAu: Math.round(strengthByDate.get(d) ?? 0),
        weightKg: v?.weightKg ?? null,
        strengthNote: v?.strengthNote ?? null,
        hrvMs: v?.hrvMs ?? null,
      });
    }

    return c.json({
      hasData: true,
      rangeDays,
      points,
      baseline: snapshotLatest.baseline,
      acwr: snapshotLatest.acwr,
      statusLight: snapshotLatest.statusLight,
      rulebook: db.listRulebookItems(),
      weeklyReviews: db.listWeeklyReviews(8).map((r) => ({
        weekStart: r.weekStart,
        weekEnd: r.weekEnd,
        abnormalDaysCount: r.abnormalDaysCount,
        energyScore: r.energyScore,
        statusLight: r.statusLight,
      })),
    });
  });

  // ============================================================================
  // F04 周复盘生成、规律本采纳与自动核验
  // ============================================================================

  app.post('/api/reviews/generate', async (c) => {
    const body = await c.req.json().catch(() => null);
    const parsed = z
      .object({
        weekStart: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
        energyScore: z.number().int().min(1).max(5),
        weightKg: z.number().positive().nullable().optional(),
        strengthNote: z.string().max(120).nullable().optional(),
        abnormalTags: z.record(z.string(), z.array(z.string())).optional(),
        manualRuleChecks: z.record(z.string(), z.boolean()).optional(),
      })
      .safeParse(body);

    if (!parsed.success) {
      return c.json({ error: '请先点选本周精力评分（1–5 分）' }, 400);
    }

    const snapshot = computeSnapshotForWeek(parsed.data.weekStart);

    // 写入选填体重 / 举铁备忘 & 异常日干扰标签
    if (parsed.data.weightKg !== undefined || parsed.data.strengthNote !== undefined) {
      db.upsertVitals({
        date: snapshot.weekEnd,
        rhrBpm: null,
        hrvMs: null,
        steps: null,
        weightKg: parsed.data.weightKg ?? null,
        strengthNote: parsed.data.strengthNote?.trim() || null,
        isValidWearDay: false,
        sourcePriority: SOURCE_PRIORITY.user_manual,
      });
    }
    if (parsed.data.abnormalTags) {
      for (const [date, tags] of Object.entries(parsed.data.abnormalTags)) {
        if (/^\d{4}-\d{2}-\d{2}$/.test(date)) {
          db.upsertDailyTags(date, tags, null);
        }
      }
    }

    // 写入标签后重算一次最新快照
    const freshSnapshot = computeSnapshotForWeek(snapshot.weekStart);

    // RULE-07 自动核验上周已采纳的个人规律本条目
    const prevWeekStart = addDays(freshSnapshot.weekStart, -7);
    const prevReview = db.getWeeklyReview(prevWeekStart);
    const weekWorkouts = db.getAllWorkouts().filter((w) => w.date >= freshSnapshot.weekStart && w.date <= freshSnapshot.weekEnd);
    const weekSleeps = db.getAllSleeps().filter((s) => s.date >= freshSnapshot.weekStart && s.date <= freshSnapshot.weekEnd);

    const rulebook = db.listRulebookItems();
    for (const item of rulebook) {
      if (item.createdWeek < freshSnapshot.weekStart) {
        const evaluated = evaluateRulebookItem({
          item,
          currentWeek: freshSnapshot,
          prevWeekAbnormalDaysCount: prevReview?.abnormalDaysCount ?? null,
          prevWeekAvgRhrDriftBpm: prevReview?.rhrDriftBpm ?? null,
          weekWorkouts,
          weekSleeps,
          manualExecuted: parsed.data.manualRuleChecks?.[item.id] ?? null,
        });
        db.updateRulebookItem(evaluated);
      }
    }

    const updatedRulebook = db.listRulebookItems();
    const { report, isRuleFallback, fallbackReason } = await llm.generateWeeklyReview({
      config: db.getLlmConfig('primary'),
      snapshot: freshSnapshot,
      rulebook: updatedRulebook,
      energyScore: parsed.data.energyScore,
      weightKg: parsed.data.weightKg,
      strengthNote: parsed.data.strengthNote,
    });

    const saved = db.saveWeeklyReview({
      weekStart: freshSnapshot.weekStart,
      weekEnd: freshSnapshot.weekEnd,
      energyScore: parsed.data.energyScore,
      statusLight: freshSnapshot.statusLight,
      acwr: freshSnapshot.acwr,
      sleepDebtH: freshSnapshot.sleepDebtHours,
      rhrDriftBpm: freshSnapshot.avgRhrDriftBpm,
      abnormalDaysCount: freshSnapshot.abnormalDaysCount,
      metricsSnapshot: freshSnapshot,
      llmReport: report,
      isRuleFallback,
    });

    return c.json({
      ok: true,
      review: saved,
      fallbackReason: fallbackReason ?? null,
      rulebook: updatedRulebook,
    });
  });

  app.post('/api/rulebook/adopt', async (c) => {
    const body = await c.req.json().catch(() => null);
    const parsed = z
      .object({
        weekStart: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
        tip: StructuredTipSchema,
      })
      .safeParse(body);

    if (!parsed.success) {
      return c.json({ error: '锦囊格式不完整，无法加入规律本' }, 400);
    }

    const existing = db.listRulebookItems().find(
      (r) => r.createdWeek === parsed.data.weekStart && r.title === parsed.data.tip.title,
    );
    if (existing) {
      return c.json({ ok: true, item: existing, rulebook: db.listRulebookItems() });
    }

    const item = db.addRulebookItem({
      id: crypto.randomUUID(),
      createdWeek: parsed.data.weekStart,
      title: parsed.data.tip.title,
      actionText: parsed.data.tip.nextWeekAction,
      verifyType: parsed.data.tip.verifyType,
      verifyParams: parsed.data.tip.verifyParams,
      targetMetric: parsed.data.tip.targetMetric,
      status: 'pending',
      passStreak: 0,
      failStreak: 0,
      idleWeeks: 0,
      lastCheckedWeek: null,
      lastCheckNote: '已采纳，下周复盘自动核验',
    });

    return c.json({ ok: true, item, rulebook: db.listRulebookItems() });
  });

  // ============================================================================
  // F05 私人健康教练多轮对话（复用 R02-02 抽取确认卡片）
  // ============================================================================

  app.get('/api/chat/messages', (c) => {
    return c.json({ messages: db.listChatMessages(100) });
  });

  app.post('/api/chat', async (c) => {
    const body = await c.req.json().catch(() => null);
    const parsed = z
      .object({
        message: z.string().optional(),
        imagesBase64: z.array(z.string()).max(5).optional(),
      })
      .safeParse(body);

    if (!parsed.success || (!parsed.data.message?.trim() && (!parsed.data.imagesBase64 || parsed.data.imagesBase64.length === 0))) {
      return c.json({ error: '请输入内容或上传截图' }, 400);
    }

    const userText = parsed.data.message?.trim() || `上传了 ${parsed.data.imagesBase64?.length ?? 1} 张小米运动健康截图`;
    const userMsg = db.addChatMessage('user', userText, null);

    // 若带图片或命中一句话补录意图，走统一抽取确认卡片管道 (R02-02 & R05-02)
    const hasImages = Boolean(parsed.data.imagesBase64 && parsed.data.imagesBase64.length > 0);
    const quickDrafts = parsed.data.message ? parseQuickTextDrafts(parsed.data.message, getTodayStr()) : [];

    if (hasImages || quickDrafts.length > 0) {
      const extracted = await llm.extractFromInput({
        textConfig: db.getLlmConfig('primary'),
        visionConfig: db.getLlmConfig('vision'),
        text: parsed.data.message,
        imagesBase64: parsed.data.imagesBase64,
        todayDate: getTodayStr(),
      });

      if (extracted.drafts.length > 0) {
        const replyText = extracted.warning
          ? `已识别出 ${extracted.drafts.length} 条记录，请在下方卡片核对后确认入库（${extracted.warning}）。`
          : `已为你提取 ${extracted.drafts.length} 条健康记录，核对无误后点击「确认入库」即可更新本周负荷与趋势。`;
        const assistantMsg = db.addChatMessage('assistant', replyText, { drafts: extracted.drafts });
        return c.json({ userMessage: userMsg, assistantMessage: assistantMsg, drafts: extracted.drafts });
      }
      if (hasImages) {
        const assistantMsg = db.addChatMessage(
          'assistant',
          extracted.warning ?? '未能从截图中识别出明确记录，请尝试上传清晰的数据页截图或直接输入一句话补录。',
          null,
        );
        return c.json({ userMessage: userMsg, assistantMessage: assistantMsg, drafts: [] });
      }
    }

    // 自由教练问答
    const latestDate = db.getLatestDataDate();
    const snapshot = latestDate ? computeSnapshotForWeek() : null;
    const history = db
      .listChatMessages(20)
      .filter((m) => m.id !== userMsg.id)
      .map((m) => ({ role: m.role, content: m.content }));

    const coachRes = await llm.chatWithCoach({
      config: db.getLlmConfig('primary'),
      message: userText,
      history,
      contextSnapshot: snapshot,
      rulebook: db.listRulebookItems(),
    });

    const assistantMsg = db.addChatMessage('assistant', coachRes.reply, null);
    return c.json({ userMessage: userMsg, assistantMessage: assistantMsg, degraded: Boolean(coachRes.degraded) });
  });

  // ============================================================================
  // 生产静态资源托管（SPA fallback）
  // ============================================================================

  const staticDir = options.staticDir;
  if (staticDir && fs.existsSync(staticDir)) {
    app.get('*', (c) => {
      const reqPath = c.req.path === '/' ? '/index.html' : c.req.path;
      const safePath = path.normalize(reqPath).replace(/^(\.\.[/\\])+/, '');
      const full = path.join(staticDir, safePath);
      const target = fs.existsSync(full) && fs.statSync(full).isFile() ? full : path.join(staticDir, 'index.html');
      if (!fs.existsSync(target)) return c.text('Not Found', 404);

      const ext = path.extname(target).toLowerCase();
      const mimeMap: Record<string, string> = {
        '.html': 'text/html; charset=utf-8',
        '.js': 'application/javascript; charset=utf-8',
        '.css': 'text/css; charset=utf-8',
        '.json': 'application/json; charset=utf-8',
        '.webmanifest': 'application/manifest+json; charset=utf-8',
        '.svg': 'image/svg+xml',
        '.png': 'image/png',
        '.ico': 'image/x-icon',
      };
      return new Response(fs.readFileSync(target), {
        status: 200,
        headers: { 'Content-Type': mimeMap[ext] ?? 'application/octet-stream' },
      });
    });
  }

  return app;
}
