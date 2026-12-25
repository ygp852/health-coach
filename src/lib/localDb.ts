import Dexie, { type Table } from 'dexie';
import {
  SOURCE_PRIORITY,
  type DailySleepRecord,
  type DailyTagRecord,
  type DailyVitalsRecord,
  type LlmProviderPreset,
  type LlmWeeklyReviewOutput,
  type PublicSettings,
  type RulebookItem,
  type WeeklyMetricsSnapshot,
  type WorkoutRecord,
} from '../../shared/contracts.js';
import { addDays, computeWorkoutLoadAu, parseTimeMinutes } from '../../server/domain/metrics.js';

export interface SettingRow {
  key: string;
  value: string;
  updatedAt: string;
}

export interface StoredReviewLocal {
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

export interface ChatMessageLocal {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  draftCard: Record<string, unknown> | null;
  createdAt: string;
}

export interface LocalLlmConfig {
  provider: LlmProviderPreset;
  baseUrl: string;
  model: string;
  apiKey: string | null;
  lastTestOk: boolean | null;
}

export const LOCAL_PROVIDER_DEFAULTS: Record<
  LlmProviderPreset,
  { baseUrl: string; textModel: string; visionModel: string }
> = {
  deepseek: {
    baseUrl: 'https://api.deepseek.com/v1',
    textModel: 'deepseek-chat',
    visionModel: '',
  },
  qwen: {
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    textModel: 'qwen-plus',
    visionModel: 'qwen-vl-plus',
  },
  doubao: {
    baseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
    textModel: 'doubao-1-5-pro-32k-250115',
    visionModel: 'doubao-1-5-vision-pro-32k-250115',
  },
  custom: {
    baseUrl: '',
    textModel: '',
    visionModel: '',
  },
};

export function maskLocalKey(raw: string | null | undefined): string | null {
  if (!raw || raw.trim().length === 0) return null;
  const s = raw.trim();
  if (s.length <= 7) return '***';
  return `${s.slice(0, 3)}****${s.slice(-4)}`;
}

export async function sha256Hex(text: string): Promise<string> {
  const bytes = new TextEncoder().encode(text);
  const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

export class LocalHealthDexie extends Dexie {
  daily_sleep!: Table<DailySleepRecord, string>;
  daily_vitals!: Table<DailyVitalsRecord, string>;
  workouts!: Table<WorkoutRecord, string>;
  daily_tags!: Table<DailyTagRecord, string>;
  weekly_reviews!: Table<StoredReviewLocal, string>;
  rulebook_items!: Table<RulebookItem, string>;
  chat_messages!: Table<ChatMessageLocal, string>;
  app_settings!: Table<SettingRow, string>;

  constructor(name = 'health-coach-local-v1') {
    super(name);
    this.version(1).stores({
      daily_sleep: 'date',
      daily_vitals: 'date',
      workouts: 'id, date, category',
      daily_tags: 'date',
      weekly_reviews: 'weekStart',
      rulebook_items: 'id, createdWeek, status',
      chat_messages: 'id, createdAt',
      app_settings: 'key',
    });
  }
}

export class LocalHealthStore {
  public readonly db: LocalHealthDexie;
  private initialized = false;

  constructor(dbName = 'health-coach-local-v1') {
    this.db = new LocalHealthDexie(dbName);
  }

  async ensureInit(): Promise<void> {
    if (this.initialized) return;
    const defaults: Array<[string, string]> = [
      ['lock_enabled', 'false'],
      ['auth_fail_count', '0'],
      ['auth_locked_until', '0'],
      ['onboarding_completed', 'false'],
      ['age', '34'],
      ['sleep_goal_hours', '7.5'],
      ['theme_mode', 'paper'],
      ['data_version', String(Date.now())],
      ['llm_primary_provider', 'qwen'],
      ['llm_primary_base_url', LOCAL_PROVIDER_DEFAULTS.qwen.baseUrl],
      ['llm_primary_model', LOCAL_PROVIDER_DEFAULTS.qwen.textModel],
      ['llm_vision_use_primary', 'true'],
      ['llm_vision_provider', 'qwen'],
      ['llm_vision_base_url', LOCAL_PROVIDER_DEFAULTS.qwen.baseUrl],
      ['llm_vision_model', LOCAL_PROVIDER_DEFAULTS.qwen.visionModel],
    ];
    const now = new Date().toISOString();
    for (const [key, value] of defaults) {
      const existing = await this.db.app_settings.get(key);
      if (!existing) {
        await this.db.app_settings.put({ key, value, updatedAt: now });
      }
    }
    this.initialized = true;
  }

  async getSetting(key: string): Promise<string | null> {
    await this.ensureInit();
    const row = await this.db.app_settings.get(key);
    return row ? row.value : null;
  }

  async setSetting(key: string, value: string): Promise<void> {
    await this.ensureInit();
    await this.db.app_settings.put({ key, value, updatedAt: new Date().toISOString() });
  }

  async deleteSetting(key: string): Promise<void> {
    await this.ensureInit();
    await this.db.app_settings.delete(key);
  }

  async touchDataVersion(): Promise<void> {
    await this.setSetting('data_version', String(Date.now()));
  }

  async getLlmConfig(slot: 'primary' | 'vision'): Promise<LocalLlmConfig> {
    await this.ensureInit();
    if (slot === 'vision' && (await this.getSetting('llm_vision_use_primary')) !== 'false') {
      return this.getLlmConfig('primary');
    }
    const prefix = slot === 'primary' ? 'llm_primary' : 'llm_vision';
    const provider = ((await this.getSetting(`${prefix}_provider`)) as LlmProviderPreset | null) ?? 'qwen';
    const baseUrl = (await this.getSetting(`${prefix}_base_url`)) ?? LOCAL_PROVIDER_DEFAULTS[provider].baseUrl;
    const model =
      (await this.getSetting(`${prefix}_model`)) ??
      (slot === 'vision' ? LOCAL_PROVIDER_DEFAULTS[provider].visionModel : LOCAL_PROVIDER_DEFAULTS[provider].textModel);
    const apiKey = await this.getSetting(`${prefix}_api_key`);
    const lastTestRaw = await this.getSetting(`${prefix}_last_test_ok`);
    const lastTestOk = lastTestRaw === 'true' ? true : lastTestRaw === 'false' ? false : null;
    return { provider, baseUrl, model, apiKey, lastTestOk };
  }

  async getPublicSettings(): Promise<PublicSettings> {
    const primary = await this.getLlmConfig('primary');
    const usePrimary = (await this.getSetting('llm_vision_use_primary')) !== 'false';
    const visionSelfKey = await this.getSetting('llm_vision_api_key');
    const visionCfg = await this.getLlmConfig('vision');
    const visionProvider = ((await this.getSetting('llm_vision_provider')) as LlmProviderPreset | null) ?? 'qwen';

    return {
      onboardingCompleted: (await this.getSetting('onboarding_completed')) === 'true',
      age: Number((await this.getSetting('age')) ?? 34),
      sleepGoalHours: Number((await this.getSetting('sleep_goal_hours')) ?? 7.5),
      themeMode: (await this.getSetting('theme_mode')) === 'watch' ? 'watch' : 'paper',
      llmPrimary: {
        configured: Boolean(primary.apiKey),
        provider: primary.provider,
        baseUrl: primary.baseUrl,
        model: primary.model,
        maskedKey: maskLocalKey(primary.apiKey),
        lastTestOk: primary.lastTestOk,
      },
      llmVision: {
        configured: usePrimary ? Boolean(primary.apiKey) : Boolean(visionSelfKey),
        usePrimary,
        provider: visionProvider,
        baseUrl: (await this.getSetting('llm_vision_base_url')) ?? visionCfg.baseUrl,
        model: (await this.getSetting('llm_vision_model')) ?? visionCfg.model,
        maskedKey: usePrimary ? maskLocalKey(primary.apiKey) : maskLocalKey(visionSelfKey),
        lastTestOk: usePrimary ? primary.lastTestOk : visionCfg.lastTestOk,
      },
    };
  }

  // ---- RULE-02 幂等去重合并写入 ----

  async upsertSleep(rec: DailySleepRecord): Promise<{ inserted: boolean; merged: boolean }> {
    const existing = await this.db.daily_sleep.get(rec.date);
    if (!existing) {
      await this.db.daily_sleep.put({
        ...rec,
        totalMin: Math.round(rec.totalMin),
        deepMin: rec.deepMin !== null ? Math.round(rec.deepMin) : null,
        lightMin: rec.lightMin !== null ? Math.round(rec.lightMin) : null,
        remMin: rec.remMin !== null ? Math.round(rec.remMin) : null,
        awakeMin: rec.awakeMin !== null ? Math.round(rec.awakeMin) : null,
        napMin: Math.round(rec.napMin ?? 0),
      });
      return { inserted: true, merged: false };
    }
    if (rec.sourcePriority >= existing.sourcePriority) {
      await this.db.daily_sleep.put({
        date: rec.date,
        bedTime: rec.bedTime ?? existing.bedTime,
        wakeTime: rec.wakeTime ?? existing.wakeTime,
        totalMin: Math.round(rec.totalMin),
        deepMin: rec.deepMin !== null ? Math.round(rec.deepMin) : existing.deepMin,
        lightMin: rec.lightMin !== null ? Math.round(rec.lightMin) : existing.lightMin,
        remMin: rec.remMin !== null ? Math.round(rec.remMin) : existing.remMin,
        awakeMin: rec.awakeMin !== null ? Math.round(rec.awakeMin) : existing.awakeMin,
        napMin: Math.max(existing.napMin ?? 0, Math.round(rec.napMin ?? 0)),
        sourcePriority: rec.sourcePriority,
      });
    }
    return { inserted: false, merged: true };
  }

  async upsertVitals(rec: DailyVitalsRecord): Promise<{ inserted: boolean; merged: boolean }> {
    const existing = await this.db.daily_vitals.get(rec.date);
    if (!existing) {
      await this.db.daily_vitals.put(rec);
      return { inserted: true, merged: false };
    }
    const incomingHigher = rec.sourcePriority >= existing.sourcePriority;
    await this.db.daily_vitals.put({
      date: rec.date,
      rhrBpm: incomingHigher ? (rec.rhrBpm ?? existing.rhrBpm) : (existing.rhrBpm ?? rec.rhrBpm),
      hrvMs: incomingHigher ? (rec.hrvMs ?? existing.hrvMs) : (existing.hrvMs ?? rec.hrvMs),
      steps: incomingHigher ? (rec.steps ?? existing.steps) : (existing.steps ?? rec.steps),
      weightKg: rec.weightKg !== null ? rec.weightKg : existing.weightKg,
      strengthNote: rec.strengthNote !== null ? rec.strengthNote : existing.strengthNote,
      isValidWearDay: existing.isValidWearDay || rec.isValidWearDay,
      sourcePriority: Math.max(existing.sourcePriority, rec.sourcePriority),
    });
    return { inserted: false, merged: true };
  }

  async upsertWorkout(rec: WorkoutRecord, age: number): Promise<{ inserted: boolean; merged: boolean; id: string }> {
    const sameDay = await this.db.workouts.where('date').equals(rec.date).toArray();
    const recStartMin = parseTimeMinutes(rec.startTime);
    const recEndMin = parseTimeMinutes(rec.endTime);

    let matched: WorkoutRecord | null = null;
    for (const ex of sameDay) {
      const exStartMin = parseTimeMinutes(ex.startTime);
      const exEndMin = parseTimeMinutes(ex.endTime);
      if (recStartMin !== null && recEndMin !== null && exStartMin !== null && exEndMin !== null) {
        if (Math.abs(recStartMin - exStartMin) <= 2 && Math.abs(recEndMin - exEndMin) <= 2) {
          matched = ex;
          break;
        }
      } else if (ex.category === rec.category && Math.abs(ex.durationMin - rec.durationMin) <= 10) {
        matched = ex;
        break;
      }
    }

    if (!matched) {
      const calc = computeWorkoutLoadAu({
        category: rec.category,
        sportType: rec.sportType,
        durationMin: rec.durationMin,
        avgHr: rec.avgHr,
        rpeScore: rec.rpeScore,
        age,
      });
      await this.db.workouts.put({
        ...rec,
        rpeIsEstimated: calc.rpeIsEstimated,
        loadAu: calc.loadAu,
      });
      return { inserted: true, merged: false, id: rec.id };
    }

    const incomingHigher = rec.sourcePriority >= matched.sourcePriority;
    const exHasManualRpe = !matched.rpeIsEstimated && matched.rpeScore !== null;
    const recHasManualRpe = !rec.rpeIsEstimated && rec.rpeScore !== null;

    let finalRpe = matched.rpeScore ?? rec.rpeScore;
    if (recHasManualRpe && (!exHasManualRpe || rec.sourcePriority === SOURCE_PRIORITY.user_manual)) {
      finalRpe = rec.rpeScore;
    } else if (exHasManualRpe) {
      finalRpe = matched.rpeScore;
    }

    const finalSport = incomingHigher ? rec.sportType : matched.sportType;
    const finalDur = incomingHigher ? rec.durationMin : matched.durationMin;
    const finalHr = incomingHigher ? (rec.avgHr ?? matched.avgHr) : (matched.avgHr ?? rec.avgHr);
    const calc = computeWorkoutLoadAu({
      category: rec.category,
      sportType: finalSport,
      durationMin: finalDur,
      avgHr: finalHr,
      rpeScore: finalRpe,
      age,
    });

    await this.db.workouts.put({
      ...matched,
      sportType: finalSport,
      startTime: incomingHigher ? (rec.startTime ?? matched.startTime) : (matched.startTime ?? rec.startTime),
      endTime: incomingHigher ? (rec.endTime ?? matched.endTime) : (matched.endTime ?? rec.endTime),
      durationMin: finalDur,
      avgHr: finalHr,
      distanceM: incomingHigher ? (rec.distanceM ?? matched.distanceM) : (matched.distanceM ?? rec.distanceM),
      calories: incomingHigher ? (rec.calories ?? matched.calories) : (matched.calories ?? rec.calories),
      rpeScore: finalRpe,
      rpeIsEstimated: calc.rpeIsEstimated,
      loadAu: calc.loadAu,
      note: matched.note ?? rec.note,
      sourcePriority: Math.max(matched.sourcePriority, rec.sourcePriority),
    });

    return { inserted: false, merged: true, id: matched.id };
  }

  async updateWorkoutRpe(id: string, rpeScore: number | null, skipped: boolean, age: number): Promise<WorkoutRecord | null> {
    const existing = await this.db.workouts.get(id);
    if (!existing) return null;
    const calc = computeWorkoutLoadAu({
      category: existing.category,
      sportType: existing.sportType,
      durationMin: existing.durationMin,
      avgHr: existing.avgHr,
      rpeScore: skipped ? null : rpeScore,
      age,
    });
    const updated: WorkoutRecord = {
      ...existing,
      rpeScore: skipped ? null : rpeScore,
      rpeIsEstimated: calc.rpeIsEstimated,
      rpeSkipped: skipped,
      loadAu: calc.loadAu,
    };
    await this.db.workouts.put(updated);
    await this.touchDataVersion();
    return updated;
  }

  async recomputeRecentAerobicLoads(age: number, fromDate: string): Promise<void> {
    const rows = await this.db.workouts.where('date').aboveOrEqual(fromDate).toArray();
    for (const w of rows) {
      if (w.category !== 'aerobic') continue;
      const calc = computeWorkoutLoadAu({
        category: 'aerobic',
        sportType: w.sportType,
        durationMin: w.durationMin,
        avgHr: w.avgHr,
        rpeScore: null,
        age,
      });
      await this.db.workouts.put({ ...w, loadAu: calc.loadAu });
    }
    await this.touchDataVersion();
  }

  async upsertDailyTags(date: string, tags: string[], note: string | null = null): Promise<void> {
    const existing = await this.db.daily_tags.get(date);
    const clean = Array.from(new Set(tags.filter((t) => t.trim().length > 0)));
    await this.db.daily_tags.put({
      date,
      tags: clean,
      note: note ?? existing?.note ?? null,
    });
    await this.touchDataVersion();
  }

  async getLatestDataDate(): Promise<string | null> {
    const [s, v, w] = await Promise.all([
      this.db.daily_sleep.orderBy('date').last(),
      this.db.daily_vitals.orderBy('date').last(),
      this.db.workouts.orderBy('date').last(),
    ]);
    const dates = [s?.date, v?.date, w?.date].filter((x): x is string => Boolean(x));
    if (dates.length === 0) return null;
    return dates.sort().pop()!;
  }

  async clearBusinessData(): Promise<void> {
    await Promise.all([
      this.db.daily_sleep.clear(),
      this.db.daily_vitals.clear(),
      this.db.workouts.clear(),
      this.db.daily_tags.clear(),
      this.db.weekly_reviews.clear(),
      this.db.rulebook_items.clear(),
      this.db.chat_messages.clear(),
    ]);
    await this.touchDataVersion();
  }

  async seedChineseDemoData(endDate: string): Promise<{ daysLoaded: number; workoutsLoaded: number }> {
    const age = Number((await this.getSetting('age')) ?? 34);
    const startDate = addDays(endDate, -41);
    let workoutsLoaded = 0;

    for (let i = 0; i < 42; i++) {
      const d = addDays(startDate, i);
      const dayOfWeek = new Date(`${d}T00:00:00Z`).getUTCDay();
      const isLastWeek = i >= 35;
      const isLateStrengthDay = dayOfWeek === 3 || dayOfWeek === 5;
      const isHikeDay = dayOfWeek === 6;
      const isWalkDay = dayOfWeek === 1 || dayOfWeek === 4;

      const baseSleep = isLateStrengthDay ? 395 : isHikeDay ? 465 : 445;
      const jitter = ((i * 17) % 21) - 10;
      const totalMin = baseSleep + jitter - (isLastWeek && isLateStrengthDay ? 25 : 0);
      const deepMin = isLateStrengthDay ? 72 + (i % 8) : 102 + (i % 10);
      const remMin = 88 + (i % 12);
      const awakeMin = isLateStrengthDay ? 24 : 12;
      const lightMin = Math.max(60, totalMin - deepMin - remMin - awakeMin);

      await this.upsertSleep({
        date: d,
        bedTime: isLateStrengthDay ? `${addDays(d, 1)}T00:15:00` : `${d}T23:10:00`,
        wakeTime: `${addDays(d, 1)}T07:05:00`,
        totalMin,
        deepMin,
        lightMin,
        remMin,
        awakeMin,
        napMin: 0,
        sourcePriority: SOURCE_PRIORITY.xiaomi_export,
      });

      const baseRhr = 56;
      const prevIsLateStrength = dayOfWeek === 4 || dayOfWeek === 6;
      const rhrBpm = baseRhr + (prevIsLateStrength ? (isLastWeek ? 3.5 : 2.2) : (i % 3) * 0.5);
      const weightKg = dayOfWeek === 0 ? Number((73.2 - i * 0.025).toFixed(1)) : null;

      await this.upsertVitals({
        date: d,
        rhrBpm: Number(rhrBpm.toFixed(1)),
        hrvMs: prevIsLateStrength ? 46 : 58,
        steps: isHikeDay ? 14800 : isWalkDay ? 9600 : 6800,
        weightKg,
        strengthNote: isLastWeek && dayOfWeek === 5 ? '深蹲 80kg×5、卧推 65kg×5' : null,
        isValidWearDay: true,
        sourcePriority: SOURCE_PRIORITY.xiaomi_export,
      });

      if (isLateStrengthDay) {
        const isMostRecentStrength = i === 40 || (isLastWeek && dayOfWeek === 5);
        await this.upsertWorkout(
          {
            id: `demo-str-${d}`,
            date: d,
            category: 'strength',
            sportType: dayOfWeek === 3 ? '力量训练·练腿' : '力量训练·上肢推拉',
            startTime: `${d}T19:40:00`,
            endTime: `${d}T20:35:00`,
            durationMin: 55,
            avgHr: 112,
            distanceM: null,
            calories: 320,
            rpeScore: isMostRecentStrength ? null : 7,
            rpeIsEstimated: isMostRecentStrength,
            rpeSkipped: false,
            loadAu: isMostRecentStrength ? 330 : 385,
            note: dayOfWeek === 3 ? '深蹲与硬拉复合动作' : '卧推与引体向上',
            sourcePriority: SOURCE_PRIORITY.xiaomi_export,
          },
          age,
        );
        workoutsLoaded++;
      } else if (isHikeDay) {
        await this.upsertWorkout(
          {
            id: `demo-hike-${d}`,
            date: d,
            category: 'aerobic',
            sportType: '户外徒步',
            startTime: `${d}T09:10:00`,
            endTime: `${d}T10:50:00`,
            durationMin: isLastWeek ? 115 : 90,
            avgHr: 132,
            distanceM: isLastWeek ? 9400 : 7600,
            calories: 560,
            rpeScore: null,
            rpeIsEstimated: false,
            rpeSkipped: false,
            loadAu: 0,
            note: '周末山地徒步',
            sourcePriority: SOURCE_PRIORITY.xiaomi_export,
          },
          age,
        );
        workoutsLoaded++;
      } else if (isWalkDay) {
        await this.upsertWorkout(
          {
            id: `demo-walk-${d}`,
            date: d,
            category: 'aerobic',
            sportType: '户外快走',
            startTime: `${d}T17:45:00`,
            endTime: `${d}T18:30:00`,
            durationMin: 45,
            avgHr: 118,
            distanceM: 4200,
            calories: 240,
            rpeScore: null,
            rpeIsEstimated: false,
            rpeSkipped: false,
            loadAu: 0,
            note: null,
            sourcePriority: SOURCE_PRIORITY.xiaomi_export,
          },
          age,
        );
        workoutsLoaded++;
      }
    }
    await this.touchDataVersion();
    return { daysLoaded: 42, workoutsLoaded };
  }
}
