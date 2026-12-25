import {
  SOURCE_PRIORITY,
  type ExtractDraftItem,
  type LlmProviderPreset,
  type LlmWeeklyReviewOutput,
  type PublicSettings,
  type RulebookItem,
  type StructuredTip,
  type WeeklyMetricsSnapshot,
  type WorkoutRecord,
} from '../../shared/contracts.js';
import {
  addDays,
  classifySportCategory,
  computeWeeklySnapshot,
  evaluateRulebookItem,
  getIsoWeekBounds,
} from '../../server/domain/metrics.js';
import {
  LOCAL_PROVIDER_DEFAULTS,
  LocalHealthStore,
  sha256Hex,
  type LocalLlmConfig,
} from './localDb.js';
import { exportLocalZipBlob, importXiaomiFileLocal } from './localImporter.js';
import {
  chatLocalCoach,
  extractLocalInput,
  generateLocalWeeklyReview,
  parseLocalQuickDrafts,
  testLocalLlmConnection,
} from './localLlm.js';

export interface StoredReviewDto {
  weekStart: string;
  weekEnd: string;
  energyScore: number;
  statusLight: 'green' | 'yellow' | 'red';
  acwr: number | null;
  sleepDebtH: number | null;
  rhrDriftBpm: number | null;
  abnormalDaysCount: number;
  metricsSnapshot: WeeklyMetricsSnapshot;
  llmReport: LlmWeeklyReviewOutput;
  isRuleFallback: boolean;
  updatedAt: string;
}

export interface DashboardResponse {
  hasData: boolean;
  settings: PublicSettings;
  snapshot: WeeklyMetricsSnapshot | null;
  review: StoredReviewDto | null;
  reviewStale?: boolean;
  pendingRpe: WorkoutRecord[];
  rulebook: RulebookItem[];
  availableWeeks?: Array<{ weekStart: string; weekEnd: string; isPartial: boolean }>;
}

export interface TrendPoint {
  date: string;
  label: string;
  totalSleepHours: number | null;
  deepSleepMin: number | null;
  rhrBpm: number | null;
  aerobicAu: number;
  strengthAu: number;
  weightKg: number | null;
  strengthNote: string | null;
  hrvMs: number | null;
}

export interface TrendsResponse {
  hasData: boolean;
  rangeDays: number;
  points: TrendPoint[];
  baseline: WeeklyMetricsSnapshot['baseline'] | null;
  acwr?: number | null;
  statusLight?: 'green' | 'yellow' | 'red';
  rulebook: RulebookItem[];
  weeklyReviews?: Array<{
    weekStart: string;
    weekEnd: string;
    abnormalDaysCount: number;
    energyScore: number;
    statusLight: 'green' | 'yellow' | 'red';
  }>;
}

export interface ChatMessageDto {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  draftCard: { drafts?: ExtractDraftItem[] } | null;
  createdAt: string;
}

export interface ImportJobDto {
  id: string;
  filename: string;
  status: 'running' | 'done' | 'failed';
  progressPct: number;
  summary: {
    addedDays: number;
    mergedDuplicates: number;
    totalDaysCovered: number;
    validSleepDays: number;
    validRhrDays: number;
    workoutsTotal: number;
    workoutsWithHrRatio: number;
    strengthWorkoutsCount: number;
    missingFieldWarnings: string[];
  } | null;
  errorMsg: string | null;
  createdAt: string;
}

export class ApiError extends Error {
  constructor(public readonly status: number, message: string) {
    super(message);
  }
}

const LOCK_MAX_ATTEMPTS = 5;
const LOCK_DURATION_MS = 15 * 60 * 1000;
const SESSION_KEY = 'hc_local_unlocked_v1';

export const localStore = new LocalHealthStore();
const importJobs = new Map<string, ImportJobDto>();
let importBusy = false;

function getTodayStr(): string {
  const cn = new Date(Date.now() + 8 * 3600 * 1000);
  return cn.toISOString().slice(0, 10);
}

async function getDefaultReviewWindow(): Promise<{ weekStart: string; weekEnd: string; isPartialWeek: boolean }> {
  const today = getTodayStr();
  const latest = (await localStore.getLatestDataDate()) ?? today;
  const latestBounds = getIsoWeekBounds(latest);
  if (latestBounds.weekEnd >= today) {
    const prevStart = addDays(latestBounds.weekStart, -7);
    const prevEnd = addDays(latestBounds.weekStart, -1);
    const [sleeps, workouts] = await Promise.all([
      localStore.db.daily_sleep.where('date').between(prevStart, prevEnd, true, true).count(),
      localStore.db.workouts.where('date').between(prevStart, prevEnd, true, true).count(),
    ]);
    if (sleeps > 0 || workouts > 0) {
      return { weekStart: prevStart, weekEnd: prevEnd, isPartialWeek: false };
    }
    return { weekStart: latestBounds.weekStart, weekEnd: latestBounds.weekEnd, isPartialWeek: true };
  }
  return { weekStart: latestBounds.weekStart, weekEnd: latestBounds.weekEnd, isPartialWeek: false };
}

async function computeLocalSnapshot(weekStart?: string): Promise<WeeklyMetricsSnapshot> {
  const def = await getDefaultReviewWindow();
  const ws = weekStart ?? def.weekStart;
  const we = addDays(ws, 6);
  const partial = we >= getTodayStr();
  const age = Number((await localStore.getSetting('age')) ?? 34);
  const sleepGoalHours = Number((await localStore.getSetting('sleep_goal_hours')) ?? 7.5);

  const [sleeps, vitals, workouts, tags] = await Promise.all([
    localStore.db.daily_sleep.orderBy('date').toArray(),
    localStore.db.daily_vitals.orderBy('date').toArray(),
    localStore.db.workouts.orderBy('date').toArray(),
    localStore.db.daily_tags.orderBy('date').toArray(),
  ]);

  return computeWeeklySnapshot({
    sleeps,
    vitals,
    workouts,
    tags,
    age,
    sleepGoalHours,
    weekStart: ws,
    weekEnd: we,
    isPartialWeek: partial,
  });
}

function readUnlockedFlag(): boolean {
  try {
    return globalThis.sessionStorage?.getItem(SESSION_KEY) === '1';
  } catch {
    return true;
  }
}

function writeUnlockedFlag(v: boolean): void {
  try {
    if (v) globalThis.sessionStorage?.setItem(SESSION_KEY, '1');
    else globalThis.sessionStorage?.removeItem(SESSION_KEY);
  } catch {
    // ignore in non-browser tests
  }
}

export const api = {
  async authStatus(): Promise<{ authenticated: boolean; locked: boolean; lockRemainingSec: number; lockEnabled: boolean }> {
    await localStore.ensureInit();
    const lockEnabled = (await localStore.getSetting('lock_enabled')) === 'true';
    const lockedUntil = Number((await localStore.getSetting('auth_locked_until')) ?? '0');
    const remainSec = lockedUntil > Date.now() ? Math.ceil((lockedUntil - Date.now()) / 1000) : 0;
    // 纯本地版默认未开启隐私锁，开箱即用；开启隐私锁后需口令解锁
    const authenticated = !lockEnabled || readUnlockedFlag();
    return { authenticated, locked: remainSec > 0, lockRemainingSec: remainSec, lockEnabled };
  },

  async login(passcode: string): Promise<{ ok: boolean; settings: PublicSettings }> {
    const lockedUntil = Number((await localStore.getSetting('auth_locked_until')) ?? '0');
    if (lockedUntil > Date.now()) {
      const remainSec = Math.ceil((lockedUntil - Date.now()) / 1000);
      throw new ApiError(429, `口令连续输错次数过多，已锁定，请 ${Math.ceil(remainSec / 60)} 分钟后再试`);
    }
    const storedHash = (await localStore.getSetting('passcode_hash')) ?? '';
    const inputHash = await sha256Hex(passcode);
    if (!storedHash || inputHash !== storedHash) {
      const fails = Number((await localStore.getSetting('auth_fail_count')) ?? '0') + 1;
      await localStore.setSetting('auth_fail_count', String(fails));
      if (fails >= LOCK_MAX_ATTEMPTS) {
        await localStore.setSetting('auth_locked_until', String(Date.now() + LOCK_DURATION_MS));
        throw new ApiError(429, '口令连续输错 5 次，已锁定 15 分钟');
      }
      throw new ApiError(401, `访问口令错误（剩余 ${LOCK_MAX_ATTEMPTS - fails} 次机会）`);
    }
    await localStore.setSetting('auth_fail_count', '0');
    await localStore.setSetting('auth_locked_until', '0');
    writeUnlockedFlag(true);
    return { ok: true, settings: await localStore.getPublicSettings() };
  },

  async logout(): Promise<{ ok: boolean }> {
    writeUnlockedFlag(false);
    return { ok: true };
  },

  async getSettings(): Promise<PublicSettings> {
    return localStore.getPublicSettings();
  },

  async updateProfile(payload: {
    age?: number;
    sleepGoalHours?: number;
    onboardingCompleted?: boolean;
    themeMode?: 'paper' | 'watch';
  }): Promise<{ ok: boolean; settings: PublicSettings }> {
    const oldAge = Number((await localStore.getSetting('age')) ?? 34);
    if (payload.age !== undefined) {
      if (payload.age < 12 || payload.age > 100) throw new ApiError(400, '年龄需在 12–100 岁之间');
      await localStore.setSetting('age', String(payload.age));
      if (payload.age !== oldAge) {
        const latest = (await localStore.getLatestDataDate()) ?? getTodayStr();
        await localStore.recomputeRecentAerobicLoads(payload.age, addDays(latest, -30));
      }
    }
    if (payload.sleepGoalHours !== undefined) {
      if (payload.sleepGoalHours < 6 || payload.sleepGoalHours > 10) throw new ApiError(400, '睡眠目标需在 6–10 小时之间');
      await localStore.setSetting('sleep_goal_hours', String(payload.sleepGoalHours));
      await localStore.touchDataVersion();
    }
    if (payload.onboardingCompleted !== undefined) {
      await localStore.setSetting('onboarding_completed', payload.onboardingCompleted ? 'true' : 'false');
    }
    if (payload.themeMode !== undefined) {
      await localStore.setSetting('theme_mode', payload.themeMode);
    }
    return { ok: true, settings: await localStore.getPublicSettings() };
  },

  async updateLlm(payload: {
    slot: 'primary' | 'vision';
    usePrimary?: boolean;
    provider?: LlmProviderPreset;
    baseUrl?: string;
    model?: string;
    apiKey?: string;
    clearKey?: boolean;
  }): Promise<{ ok: boolean; settings: PublicSettings }> {
    const prefix = payload.slot === 'primary' ? 'llm_primary' : 'llm_vision';
    if (payload.slot === 'vision' && payload.usePrimary !== undefined) {
      await localStore.setSetting('llm_vision_use_primary', payload.usePrimary ? 'true' : 'false');
    }
    if (payload.provider !== undefined) {
      await localStore.setSetting(`${prefix}_provider`, payload.provider);
      if (!payload.baseUrl && LOCAL_PROVIDER_DEFAULTS[payload.provider].baseUrl) {
        await localStore.setSetting(`${prefix}_base_url`, LOCAL_PROVIDER_DEFAULTS[payload.provider].baseUrl);
      }
      if (!payload.model) {
        const dm =
          payload.slot === 'vision'
            ? LOCAL_PROVIDER_DEFAULTS[payload.provider].visionModel
            : LOCAL_PROVIDER_DEFAULTS[payload.provider].textModel;
        if (dm) await localStore.setSetting(`${prefix}_model`, dm);
      }
    }
    if (payload.baseUrl?.trim()) await localStore.setSetting(`${prefix}_base_url`, payload.baseUrl.trim());
    if (payload.model?.trim()) await localStore.setSetting(`${prefix}_model`, payload.model.trim());
    if (payload.clearKey) {
      await localStore.deleteSetting(`${prefix}_api_key`);
      await localStore.deleteSetting(`${prefix}_last_test_ok`);
    } else if (payload.apiKey?.trim()) {
      await localStore.setSetting(`${prefix}_api_key`, payload.apiKey.trim());
    }
    return { ok: true, settings: await localStore.getPublicSettings() };
  },

  async testLlm(payload: {
    slot: 'primary' | 'vision';
    provider?: LlmProviderPreset;
    baseUrl?: string;
    model?: string;
    apiKey?: string;
  }): Promise<{ ok: boolean; message: string; settings: PublicSettings }> {
    const existing = await localStore.getLlmConfig(payload.slot);
    const wasUsingPrimary =
      payload.slot === 'vision' && (await localStore.getSetting('llm_vision_use_primary')) !== 'false';
    const provider = payload.provider ?? existing.provider;
    const providerChanged = provider !== existing.provider || wasUsingPrimary;

    const defUrl = LOCAL_PROVIDER_DEFAULTS[provider].baseUrl;
    const defModel =
      payload.slot === 'vision' ? LOCAL_PROVIDER_DEFAULTS[provider].visionModel : LOCAL_PROVIDER_DEFAULTS[provider].textModel;

    const runtime: LocalLlmConfig = {
      provider,
      baseUrl: payload.baseUrl?.trim() || (providerChanged ? defUrl : existing.baseUrl || defUrl),
      model: payload.model?.trim() || (providerChanged ? defModel : existing.model || defModel),
      apiKey: payload.apiKey?.trim() || existing.apiKey,
      lastTestOk: null,
    };

    const res = await testLocalLlmConnection(runtime, payload.slot === 'vision');
    const prefix = payload.slot === 'primary' ? 'llm_primary' : 'llm_vision';
    if (res.ok) {
      if (payload.slot === 'vision') await localStore.setSetting('llm_vision_use_primary', 'false');
      await localStore.setSetting(`${prefix}_provider`, runtime.provider);
      await localStore.setSetting(`${prefix}_base_url`, runtime.baseUrl);
      await localStore.setSetting(`${prefix}_model`, runtime.model);
      if (payload.apiKey?.trim()) {
        await localStore.setSetting(`${prefix}_api_key`, payload.apiKey.trim());
      }
      await localStore.setSetting(`${prefix}_last_test_ok`, 'true');
    } else {
      await localStore.setSetting(`${prefix}_last_test_ok`, 'false');
    }

    return { ...res, settings: await localStore.getPublicSettings() };
  },

  async updatePasscode(currentPasscode: string, newPasscode: string): Promise<{ ok: boolean; message: string }> {
    const lockEnabled = (await localStore.getSetting('lock_enabled')) === 'true';
    if (lockEnabled) {
      const stored = (await localStore.getSetting('passcode_hash')) ?? '';
      if ((await sha256Hex(currentPasscode)) !== stored) {
        throw new ApiError(403, '当前口令不正确');
      }
    }
    if (!newPasscode.trim()) {
      await localStore.setSetting('lock_enabled', 'false');
      await localStore.deleteSetting('passcode_hash');
      return { ok: true, message: '已关闭本地隐私锁' };
    }
    if (newPasscode.trim().length < 4) throw new ApiError(400, '口令至少 4 位');
    await localStore.setSetting('passcode_hash', await sha256Hex(newPasscode.trim()));
    await localStore.setSetting('lock_enabled', 'true');
    await localStore.setSetting('auth_fail_count', '0');
    await localStore.setSetting('auth_locked_until', '0');
    writeUnlockedFlag(false);
    return { ok: true, message: '本地隐私口令已生效，请用新口令解锁' };
  },

  async clearData(confirmText: string, passcode: string): Promise<{ ok: boolean; message: string }> {
    if (confirmText !== '确认清空') throw new ApiError(400, '请准确输入「确认清空」');
    const lockEnabled = (await localStore.getSetting('lock_enabled')) === 'true';
    if (lockEnabled) {
      const stored = (await localStore.getSetting('passcode_hash')) ?? '';
      if ((await sha256Hex(passcode)) !== stored) throw new ApiError(403, '访问口令验证失败');
    }
    await localStore.clearBusinessData();
    return { ok: true, message: '全部健康业务数据已清空，个人基准与大模型配置已保留' };
  },

  async exportZipBlob(): Promise<{ blob: Blob; filename: string }> {
    const blob = await exportLocalZipBlob(localStore);
    return { blob, filename: `health-coach-export-${getTodayStr()}.zip` };
  },

  async seedDemo(): Promise<{ ok: boolean; daysLoaded: number; workoutsLoaded: number }> {
    const res = await localStore.seedChineseDemoData(getTodayStr());
    return { ok: true, ...res };
  },

  async getDashboard(weekStart?: string): Promise<DashboardResponse> {
    const settings = await localStore.getPublicSettings();
    const latestDate = await localStore.getLatestDataDate();
    const rulebook = await localStore.db.rulebook_items.toArray();
    if (!latestDate) {
      return { hasData: false, settings, snapshot: null, review: null, pendingRpe: [], rulebook };
    }

    const snapshot = await computeLocalSnapshot(weekStart);
    const review = (await localStore.db.weekly_reviews.get(snapshot.weekStart)) ?? null;
    const sinceDate = addDays(latestDate, -3);
    const recentWorkouts = await localStore.db.workouts.where('date').aboveOrEqual(sinceDate).toArray();
    const pendingRpe = recentWorkouts
      .filter((w) => w.category === 'strength' && w.rpeIsEstimated && !w.rpeSkipped)
      .sort((a, b) => b.date.localeCompare(a.date));

    const dataVersion = Number((await localStore.getSetting('data_version')) ?? '0');
    const reviewStale = review ? Date.parse(review.updatedAt) < dataVersion : false;

    const latestWeekStart = getIsoWeekBounds(latestDate).weekStart;
    const today = getTodayStr();
    const availableWeeks = Array.from({ length: 6 }, (_, i) => {
      const ws = addDays(latestWeekStart, -i * 7);
      const we = addDays(ws, 6);
      return { weekStart: ws, weekEnd: we, isPartial: we >= today };
    });

    return {
      hasData: true,
      settings,
      snapshot,
      review,
      reviewStale,
      pendingRpe,
      rulebook,
      availableWeeks,
    };
  },

  async getTrends(days: 7 | 30): Promise<TrendsResponse> {
    const latestDate = await localStore.getLatestDataDate();
    const rulebook = await localStore.db.rulebook_items.toArray();
    if (!latestDate) {
      return { hasData: false, rangeDays: days, points: [], baseline: null, rulebook };
    }

    const startDate = addDays(latestDate, -(days - 1));
    const snapLatest = await computeLocalSnapshot(getIsoWeekBounds(latestDate).weekStart);
    const [allSleeps, allVitals, allWorkouts, allReviews] = await Promise.all([
      localStore.db.daily_sleep.toArray(),
      localStore.db.daily_vitals.toArray(),
      localStore.db.workouts.toArray(),
      localStore.db.weekly_reviews.orderBy('weekStart').reverse().limit(8).toArray(),
    ]);

    const sleepMap = new Map(allSleeps.map((s) => [s.date, s]));
    const vitalMap = new Map(allVitals.map((v) => [v.date, v]));
    const aeroMap = new Map<string, number>();
    const strMap = new Map<string, number>();
    for (const w of allWorkouts) {
      if (w.category === 'strength') strMap.set(w.date, (strMap.get(w.date) ?? 0) + w.loadAu);
      else aeroMap.set(w.date, (aeroMap.get(w.date) ?? 0) + w.loadAu);
    }

    const points: TrendPoint[] = [];
    for (let i = 0; i < days; i++) {
      const d = addDays(startDate, i);
      const s = sleepMap.get(d);
      const v = vitalMap.get(d);
      const vNext = vitalMap.get(addDays(d, 1));
      points.push({
        date: d,
        label: d.slice(5),
        totalSleepHours: s ? Math.round((s.totalMin / 60) * 10) / 10 : null,
        deepSleepMin: s?.deepMin ?? null,
        rhrBpm: vNext?.rhrBpm ?? null,
        aerobicAu: Math.round(aeroMap.get(d) ?? 0),
        strengthAu: Math.round(strMap.get(d) ?? 0),
        weightKg: v?.weightKg ?? null,
        strengthNote: v?.strengthNote ?? null,
        hrvMs: v?.hrvMs ?? null,
      });
    }

    return {
      hasData: true,
      rangeDays: days,
      points,
      baseline: snapLatest.baseline,
      acwr: snapLatest.acwr,
      statusLight: snapLatest.statusLight,
      rulebook,
      weeklyReviews: allReviews.map((r) => ({
        weekStart: r.weekStart,
        weekEnd: r.weekEnd,
        abnormalDaysCount: r.abnormalDaysCount,
        energyScore: r.energyScore,
        statusLight: r.statusLight,
      })),
    };
  },

  async submitRpe(workoutId: string, rpeScore: number | null, skipped = false): Promise<{ ok: boolean; workout: WorkoutRecord; snapshot: WeeklyMetricsSnapshot }> {
    const age = Number((await localStore.getSetting('age')) ?? 34);
    const updated = await localStore.updateWorkoutRpe(workoutId, rpeScore, skipped, age);
    if (!updated) throw new ApiError(404, '运动记录不存在');
    return { ok: true, workout: updated, snapshot: await computeLocalSnapshot() };
  },

  async saveTags(date: string, tags: string[], note?: string): Promise<{ ok: boolean }> {
    await localStore.upsertDailyTags(date, tags, note ?? null);
    return { ok: true };
  },

  async generateReview(payload: {
    weekStart?: string;
    energyScore: number;
    weightKg?: number | null;
    strengthNote?: string | null;
    abnormalTags?: Record<string, string[]>;
    manualRuleChecks?: Record<string, boolean>;
  }): Promise<{ ok: boolean; review: StoredReviewDto; fallbackReason: string | null; rulebook: RulebookItem[] }> {
    const snap = await computeLocalSnapshot(payload.weekStart);

    if (payload.weightKg !== undefined || payload.strengthNote !== undefined) {
      await localStore.upsertVitals({
        date: snap.weekEnd,
        rhrBpm: null,
        hrvMs: null,
        steps: null,
        weightKg: payload.weightKg ?? null,
        strengthNote: payload.strengthNote?.trim() || null,
        isValidWearDay: false,
        sourcePriority: SOURCE_PRIORITY.user_manual,
      });
    }
    if (payload.abnormalTags) {
      for (const [d, tags] of Object.entries(payload.abnormalTags)) {
        if (/^\d{4}-\d{2}-\d{2}$/.test(d)) await localStore.upsertDailyTags(d, tags, null);
      }
    }

    const fresh = await computeLocalSnapshot(snap.weekStart);
    const prevReview = await localStore.db.weekly_reviews.get(addDays(fresh.weekStart, -7));
    const [weekWorkouts, weekSleeps, allRules] = await Promise.all([
      localStore.db.workouts.where('date').between(fresh.weekStart, fresh.weekEnd, true, true).toArray(),
      localStore.db.daily_sleep.where('date').between(fresh.weekStart, fresh.weekEnd, true, true).toArray(),
      localStore.db.rulebook_items.toArray(),
    ]);

    for (const item of allRules) {
      if (item.createdWeek < fresh.weekStart) {
        const evaluated = evaluateRulebookItem({
          item,
          currentWeek: fresh,
          prevWeekAbnormalDaysCount: prevReview?.abnormalDaysCount ?? null,
          prevWeekAvgRhrDriftBpm: prevReview?.rhrDriftBpm ?? null,
          weekWorkouts,
          weekSleeps,
          manualExecuted: payload.manualRuleChecks?.[item.id] ?? null,
        });
        await localStore.db.rulebook_items.put(evaluated);
      }
    }

    const updatedRulebook = await localStore.db.rulebook_items.toArray();
    const llmConfig = await localStore.getLlmConfig('primary');
    const { report, isRuleFallback, fallbackReason } = await generateLocalWeeklyReview({
      config: llmConfig,
      snapshot: fresh,
      rulebook: updatedRulebook,
      energyScore: payload.energyScore,
      weightKg: payload.weightKg,
      strengthNote: payload.strengthNote,
    });

    const saved: StoredReviewDto = {
      weekStart: fresh.weekStart,
      weekEnd: fresh.weekEnd,
      energyScore: payload.energyScore,
      statusLight: fresh.statusLight,
      acwr: fresh.acwr,
      sleepDebtH: fresh.sleepDebtHours,
      rhrDriftBpm: fresh.avgRhrDriftBpm,
      abnormalDaysCount: fresh.abnormalDaysCount,
      metricsSnapshot: fresh,
      llmReport: report,
      isRuleFallback,
      updatedAt: new Date().toISOString(),
    };
    await localStore.db.weekly_reviews.put(saved);

    return { ok: true, review: saved, fallbackReason: fallbackReason ?? null, rulebook: updatedRulebook };
  },

  async adoptTip(weekStart: string, tip: StructuredTip): Promise<{ ok: boolean; item: RulebookItem; rulebook: RulebookItem[] }> {
    const existing = (await localStore.db.rulebook_items.toArray()).find(
      (r) => r.createdWeek === weekStart && r.title === tip.title,
    );
    if (existing) {
      return { ok: true, item: existing, rulebook: await localStore.db.rulebook_items.toArray() };
    }
    const item: RulebookItem = {
      id: globalThis.crypto.randomUUID(),
      createdWeek: weekStart,
      title: tip.title,
      actionText: tip.nextWeekAction,
      verifyType: tip.verifyType,
      verifyParams: tip.verifyParams,
      targetMetric: tip.targetMetric,
      status: 'pending',
      passStreak: 0,
      failStreak: 0,
      idleWeeks: 0,
      lastCheckedWeek: null,
      lastCheckNote: '已采纳，下周复盘自动核验',
    };
    await localStore.db.rulebook_items.put(item);
    return { ok: true, item, rulebook: await localStore.db.rulebook_items.toArray() };
  },

  async uploadXiaomiFile(file: File, password?: string): Promise<{ jobId: string; status: string }> {
    if (importBusy) throw new ApiError(409, '当前已有正在解析的导入任务，请稍候');
    importBusy = true;
    const jobId = globalThis.crypto.randomUUID();
    const job: ImportJobDto = {
      id: jobId,
      filename: file.name,
      status: 'running',
      progressPct: 10,
      summary: null,
      errorMsg: null,
      createdAt: new Date().toISOString(),
    };
    importJobs.set(jobId, job);

    void (async () => {
      try {
        const summary = await importXiaomiFileLocal({
          store: localStore,
          file,
          password,
          onProgress: (pct) => {
            const cur = importJobs.get(jobId);
            if (cur) cur.progressPct = pct;
          },
        });
        importJobs.set(jobId, { ...job, status: 'done', progressPct: 100, summary });
      } catch (err) {
        importJobs.set(jobId, {
          ...job,
          status: 'failed',
          errorMsg: err instanceof Error ? err.message : String(err),
        });
      } finally {
        importBusy = false;
      }
    })();

    return { jobId, status: 'running' };
  },

  async getImportJob(jobId: string): Promise<ImportJobDto> {
    const job = importJobs.get(jobId);
    if (!job) throw new ApiError(404, '导入任务不存在');
    return job;
  },

  async confirmDrafts(drafts: ExtractDraftItem[]): Promise<{ ok: boolean; savedCount: number; snapshot: WeeklyMetricsSnapshot }> {
    const age = Number((await localStore.getSetting('age')) ?? 34);
    let savedCount = 0;
    for (const item of drafts) {
      if (item.kind === 'workout' && item.workout) {
        const w = item.workout;
        await localStore.upsertWorkout(
          {
            id: globalThis.crypto.randomUUID(),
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
            sourcePriority: SOURCE_PRIORITY.screenshot_text,
          },
          age,
        );
        savedCount++;
      } else if (item.kind === 'sleep' && item.sleep) {
        await localStore.upsertSleep({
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
        await localStore.upsertDailyTags(item.date, item.tag.tags, item.tag.note ?? item.note);
        savedCount++;
      } else if (item.kind === 'vitals' && item.vitals) {
        await localStore.upsertVitals({
          date: item.date,
          rhrBpm: item.vitals.rhrBpm ?? null,
          hrvMs: null,
          steps: null,
          weightKg: item.vitals.weightKg ?? null,
          strengthNote: item.vitals.strengthNote ?? null,
          isValidWearDay: item.vitals.rhrBpm !== null,
          sourcePriority: SOURCE_PRIORITY.screenshot_text,
        });
        savedCount++;
      }
    }
    await localStore.touchDataVersion();
    return { ok: true, savedCount, snapshot: await computeLocalSnapshot() };
  },

  async getChatMessages(): Promise<{ messages: ChatMessageDto[] }> {
    const rows = await localStore.db.chat_messages.orderBy('createdAt').toArray();
    return {
      messages: rows.slice(-100).map((r) => ({
        ...r,
        draftCard: (r.draftCard as { drafts?: ExtractDraftItem[] } | null) ?? null,
      })),
    };
  },

  async sendChat(payload: { message?: string; imagesBase64?: string[] }): Promise<{
    userMessage: ChatMessageDto;
    assistantMessage: ChatMessageDto;
    drafts?: ExtractDraftItem[];
    degraded?: boolean;
  }> {
    const userText = payload.message?.trim() || `上传了 ${payload.imagesBase64?.length ?? 1} 张小米运动健康截图`;
    const userMessage: ChatMessageDto = {
      id: globalThis.crypto.randomUUID(),
      role: 'user',
      content: userText,
      draftCard: null,
      createdAt: new Date().toISOString(),
    };
    await localStore.db.chat_messages.put(userMessage);

    const hasImages = Boolean(payload.imagesBase64 && payload.imagesBase64.length > 0);
    const quickDrafts = payload.message ? parseLocalQuickDrafts(payload.message, getTodayStr()) : [];

    if (hasImages || quickDrafts.length > 0) {
      const extracted = await extractLocalInput({
        textConfig: await localStore.getLlmConfig('primary'),
        visionConfig: await localStore.getLlmConfig('vision'),
        text: payload.message,
        imagesBase64: payload.imagesBase64,
        todayDate: getTodayStr(),
      });

      if (extracted.drafts.length > 0) {
        const assistantMessage: ChatMessageDto = {
          id: globalThis.crypto.randomUUID(),
          role: 'assistant',
          content: extracted.warning
            ? `已识别出 ${extracted.drafts.length} 条记录，请在下方卡片核对后确认入库（${extracted.warning}）。`
            : `已为你提取 ${extracted.drafts.length} 条健康记录，核对无误后点击「确认入库」即可更新本周负荷与趋势。`,
          draftCard: { drafts: extracted.drafts },
          createdAt: new Date(Date.now() + 1).toISOString(),
        };
        await localStore.db.chat_messages.put(assistantMessage);
        return { userMessage, assistantMessage, drafts: extracted.drafts };
      }

      if (hasImages) {
        const assistantMessage: ChatMessageDto = {
          id: globalThis.crypto.randomUUID(),
          role: 'assistant',
          content: extracted.warning ?? '未能从截图中识别出明确数据，请上传清晰汇总页或改用一句话文字补录。',
          draftCard: null,
          createdAt: new Date(Date.now() + 1).toISOString(),
        };
        await localStore.db.chat_messages.put(assistantMessage);
        return { userMessage, assistantMessage, drafts: [] };
      }
    }

    const latest = await localStore.getLatestDataDate();
    const snapshot = latest ? await computeLocalSnapshot() : null;
    const historyRows = await localStore.db.chat_messages.orderBy('createdAt').toArray();
    const history = historyRows
      .filter((m) => m.id !== userMessage.id)
      .slice(-10)
      .map((m) => ({ role: m.role, content: m.content }));

    const coachRes = await chatLocalCoach({
      config: await localStore.getLlmConfig('primary'),
      message: userText,
      history,
      contextSnapshot: snapshot,
      rulebook: await localStore.db.rulebook_items.toArray(),
    });

    const assistantMessage: ChatMessageDto = {
      id: globalThis.crypto.randomUUID(),
      role: 'assistant',
      content: coachRes.reply,
      draftCard: null,
      createdAt: new Date(Date.now() + 1).toISOString(),
    };
    await localStore.db.chat_messages.put(assistantMessage);
    return { userMessage, assistantMessage, degraded: coachRes.degraded };
  },
};
