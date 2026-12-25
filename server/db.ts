import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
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
} from '../shared/contracts.js';
import { CryptoService, maskApiKey } from './crypto.js';
import { addDays, computeWorkoutLoadAu, parseTimeMinutes } from './domain/metrics.js';

export interface LlmRuntimeConfig {
  provider: LlmProviderPreset;
  baseUrl: string;
  model: string;
  apiKey: string | null;
  lastTestOk: boolean | null;
}

export const PROVIDER_DEFAULTS: Record<LlmProviderPreset, { baseUrl: string; textModel: string; visionModel: string }> = {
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

export interface ImportJobRow {
  id: string;
  filename: string;
  status: 'running' | 'done' | 'failed';
  progressPct: number;
  summary: Record<string, unknown> | null;
  errorMsg: string | null;
  createdAt: string;
}

export interface ChatMessageRow {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  draftCard: Record<string, unknown> | null;
  createdAt: string;
}

export interface StoredWeeklyReview {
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

export class HealthDatabase {
  public readonly db: Database.Database;
  public readonly crypto: CryptoService;

  constructor(options: { dataDir: string; dbPath?: string; initPasscode?: string; masterKey?: string }) {
    fs.mkdirSync(options.dataDir, { recursive: true });
    const dbPath = options.dbPath ?? path.join(options.dataDir, 'health-coach.db');
    this.db = new Database(dbPath);
    this.db.pragma('journal_mode = WAL');
    this.db.pragma('foreign_keys = ON');
    this.crypto = new CryptoService(options.dataDir, options.masterKey);

    this.migrate();
    this.bootstrapDefaults(options.initPasscode ?? process.env.APP_PASSCODE ?? 'health2026');
  }

  close(): void {
    this.db.close();
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS daily_sleep (
        date TEXT PRIMARY KEY,
        bed_time TEXT,
        wake_time TEXT,
        total_min INTEGER NOT NULL,
        deep_min INTEGER,
        light_min INTEGER,
        rem_min INTEGER,
        awake_min INTEGER,
        nap_min INTEGER NOT NULL DEFAULT 0,
        source_priority INTEGER NOT NULL DEFAULT 30
      );

      CREATE TABLE IF NOT EXISTS daily_vitals (
        date TEXT PRIMARY KEY,
        rhr_bpm REAL,
        hrv_ms REAL,
        steps INTEGER,
        weight_kg REAL,
        strength_note TEXT,
        is_valid_wear_day INTEGER NOT NULL DEFAULT 1,
        source_priority INTEGER NOT NULL DEFAULT 30
      );

      CREATE TABLE IF NOT EXISTS workouts (
        id TEXT PRIMARY KEY,
        date TEXT NOT NULL,
        category TEXT NOT NULL,
        sport_type TEXT NOT NULL,
        start_time TEXT,
        end_time TEXT,
        duration_min REAL NOT NULL,
        avg_hr REAL,
        distance_m REAL,
        calories REAL,
        rpe_score REAL,
        rpe_is_estimated INTEGER NOT NULL DEFAULT 1,
        rpe_skipped INTEGER NOT NULL DEFAULT 0,
        load_au REAL NOT NULL,
        note TEXT,
        source_priority INTEGER NOT NULL DEFAULT 30
      );
      CREATE INDEX IF NOT EXISTS idx_workouts_date ON workouts(date);

      CREATE TABLE IF NOT EXISTS daily_tags (
        date TEXT PRIMARY KEY,
        tags_json TEXT NOT NULL,
        note TEXT
      );

      CREATE TABLE IF NOT EXISTS weekly_reviews (
        week_start TEXT PRIMARY KEY,
        week_end TEXT NOT NULL,
        energy_score INTEGER NOT NULL,
        status_light TEXT NOT NULL,
        acwr REAL,
        sleep_debt_h REAL,
        rhr_drift_bpm REAL,
        abnormal_days_count INTEGER NOT NULL,
        metrics_snapshot_json TEXT NOT NULL,
        llm_report_json TEXT NOT NULL,
        is_rule_fallback INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS rulebook_items (
        id TEXT PRIMARY KEY,
        created_week TEXT NOT NULL,
        title TEXT NOT NULL,
        action_text TEXT NOT NULL,
        verify_type TEXT NOT NULL,
        verify_params_json TEXT NOT NULL,
        target_metric TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        pass_streak INTEGER NOT NULL DEFAULT 0,
        fail_streak INTEGER NOT NULL DEFAULT 0,
        idle_weeks INTEGER NOT NULL DEFAULT 0,
        last_checked_week TEXT,
        last_check_note TEXT
      );

      CREATE TABLE IF NOT EXISTS chat_messages (
        id TEXT PRIMARY KEY,
        role TEXT NOT NULL,
        content TEXT NOT NULL,
        draft_card_json TEXT,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS import_jobs (
        id TEXT PRIMARY KEY,
        filename TEXT NOT NULL,
        status TEXT NOT NULL,
        progress_pct INTEGER NOT NULL DEFAULT 0,
        summary_json TEXT,
        error_msg TEXT,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS app_settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    `);
  }

  private bootstrapDefaults(initPasscode: string): void {
    const now = new Date().toISOString();
    const setIfMissing = (key: string, value: string) => {
      this.db
        .prepare('INSERT OR IGNORE INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)')
        .run(key, value, now);
    };

    const resetPasscode = process.env.APP_RESET_PASSCODE;
    if (resetPasscode && resetPasscode.trim().length >= 4) {
      this.resetPasscode(resetPasscode.trim());
    } else if (!this.getSetting('passcode_hash')) {
      setIfMissing('passcode_hash', this.crypto.hashPasscode(initPasscode));
      setIfMissing('session_epoch', crypto.randomUUID());
    }

    setIfMissing('session_epoch', crypto.randomUUID());
    setIfMissing('auth_fail_count', '0');
    setIfMissing('auth_locked_until', '0');
    setIfMissing('onboarding_completed', 'false');
    setIfMissing('age', '34');
    setIfMissing('sleep_goal_hours', '7.5');
    setIfMissing('theme_mode', 'paper');
    setIfMissing('data_version', String(Date.now()));

    setIfMissing('llm_primary_provider', 'qwen');
    setIfMissing('llm_primary_base_url', PROVIDER_DEFAULTS.qwen.baseUrl);
    setIfMissing('llm_primary_model', PROVIDER_DEFAULTS.qwen.textModel);
    setIfMissing('llm_vision_use_primary', 'true');
    setIfMissing('llm_vision_provider', 'qwen');
    setIfMissing('llm_vision_base_url', PROVIDER_DEFAULTS.qwen.baseUrl);
    setIfMissing('llm_vision_model', PROVIDER_DEFAULTS.qwen.visionModel);

    // 清理异常重启残留的 running 导入任务，避免永久 409 死锁
    this.db
      .prepare("UPDATE import_jobs SET status = 'failed', error_msg = '服务重启导致任务中断，请重新上传' WHERE status = 'running'")
      .run();

    // 支持部署环境变量预置大模型 Key（加密落库）
    if (process.env.LLM_API_KEY && !this.getSetting('llm_primary_api_key_enc')) {
      this.setSetting('llm_primary_api_key_enc', this.crypto.encryptSecret(process.env.LLM_API_KEY));
      if (process.env.LLM_BASE_URL) this.setSetting('llm_primary_base_url', process.env.LLM_BASE_URL);
      if (process.env.LLM_MODEL) this.setSetting('llm_primary_model', process.env.LLM_MODEL);
    }
  }

  // ---- 设置读写 ----

  getSetting(key: string): string | null {
    const row = this.db.prepare('SELECT value FROM app_settings WHERE key = ?').get(key) as { value: string } | undefined;
    return row ? row.value : null;
  }

  setSetting(key: string, value: string): void {
    this.db
      .prepare(
        'INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at',
      )
      .run(key, value, new Date().toISOString());
  }

  deleteSetting(key: string): void {
    this.db.prepare('DELETE FROM app_settings WHERE key = ?').run(key);
  }

  touchDataVersion(): void {
    this.setSetting('data_version', String(Date.now()));
  }

  resetPasscode(newPasscode: string): void {
    this.setSetting('passcode_hash', this.crypto.hashPasscode(newPasscode));
    this.setSetting('session_epoch', crypto.randomUUID());
    this.setSetting('auth_fail_count', '0');
    this.setSetting('auth_locked_until', '0');
  }

  rotateSessionEpoch(): void {
    this.setSetting('session_epoch', crypto.randomUUID());
  }

  getLlmConfig(slot: 'primary' | 'vision'): LlmRuntimeConfig {
    if (slot === 'vision' && this.getSetting('llm_vision_use_primary') !== 'false') {
      const primary = this.getLlmConfig('primary');
      return primary;
    }
    const prefix = slot === 'primary' ? 'llm_primary' : 'llm_vision';
    const provider = (this.getSetting(`${prefix}_provider`) as LlmProviderPreset | null) ?? 'qwen';
    const baseUrl = this.getSetting(`${prefix}_base_url`) ?? PROVIDER_DEFAULTS[provider].baseUrl;
    const model =
      this.getSetting(`${prefix}_model`) ??
      (slot === 'vision' ? PROVIDER_DEFAULTS[provider].visionModel : PROVIDER_DEFAULTS[provider].textModel);
    const enc = this.getSetting(`${prefix}_api_key_enc`);
    let apiKey: string | null = null;
    if (enc) {
      try {
        apiKey = this.crypto.decryptSecret(enc);
      } catch {
        apiKey = null;
      }
    }
    const lastTestRaw = this.getSetting(`${prefix}_last_test_ok`);
    const lastTestOk = lastTestRaw === 'true' ? true : lastTestRaw === 'false' ? false : null;
    return { provider, baseUrl, model, apiKey, lastTestOk };
  }

  getPublicSettings(): PublicSettings {
    const primary = this.getLlmConfig('primary');
    const usePrimary = this.getSetting('llm_vision_use_primary') !== 'false';
    const visionRaw = this.getLlmConfig('vision');
    const visionSelfEnc = this.getSetting('llm_vision_api_key_enc');
    let visionSelfKey: string | null = null;
    if (visionSelfEnc) {
      try {
        visionSelfKey = this.crypto.decryptSecret(visionSelfEnc);
      } catch {
        visionSelfKey = null;
      }
    }

    return {
      onboardingCompleted: this.getSetting('onboarding_completed') === 'true',
      age: Number(this.getSetting('age') ?? 34),
      sleepGoalHours: Number(this.getSetting('sleep_goal_hours') ?? 7.5),
      themeMode: this.getSetting('theme_mode') === 'watch' ? 'watch' : 'paper',
      llmPrimary: {
        configured: Boolean(primary.apiKey),
        provider: primary.provider,
        baseUrl: primary.baseUrl,
        model: primary.model,
        maskedKey: maskApiKey(primary.apiKey),
        lastTestOk: primary.lastTestOk,
      },
      llmVision: {
        configured: usePrimary ? Boolean(primary.apiKey) : Boolean(visionSelfKey),
        usePrimary,
        provider: (this.getSetting('llm_vision_provider') as LlmProviderPreset | null) ?? 'qwen',
        baseUrl: this.getSetting('llm_vision_base_url') ?? visionRaw.baseUrl,
        model: this.getSetting('llm_vision_model') ?? visionRaw.model,
        maskedKey: usePrimary ? maskApiKey(primary.apiKey) : maskApiKey(visionSelfKey),
        lastTestOk: usePrimary ? primary.lastTestOk : visionRaw.lastTestOk,
      },
    };
  }

  // ---- 健康记录幂等合并 (RULE-02) ----

  upsertSleep(rec: DailySleepRecord): { inserted: boolean; merged: boolean } {
    const existing = this.db
      .prepare('SELECT source_priority, deep_min, light_min, rem_min, awake_min, bed_time, wake_time, nap_min FROM daily_sleep WHERE date = ?')
      .get(rec.date) as
      | {
          source_priority: number;
          deep_min: number | null;
          light_min: number | null;
          rem_min: number | null;
          awake_min: number | null;
          bed_time: string | null;
          wake_time: string | null;
          nap_min: number;
        }
      | undefined;

    if (!existing) {
      this.db
        .prepare(
          `INSERT INTO daily_sleep (date, bed_time, wake_time, total_min, deep_min, light_min, rem_min, awake_min, nap_min, source_priority)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          rec.date,
          rec.bedTime,
          rec.wakeTime,
          Math.round(rec.totalMin),
          rec.deepMin !== null ? Math.round(rec.deepMin) : null,
          rec.lightMin !== null ? Math.round(rec.lightMin) : null,
          rec.remMin !== null ? Math.round(rec.remMin) : null,
          rec.awakeMin !== null ? Math.round(rec.awakeMin) : null,
          Math.round(rec.napMin ?? 0),
          rec.sourcePriority,
        );
      return { inserted: true, merged: false };
    }

    if (rec.sourcePriority >= existing.source_priority) {
      this.db
        .prepare(
          `UPDATE daily_sleep
           SET bed_time = COALESCE(?, bed_time),
               wake_time = COALESCE(?, wake_time),
               total_min = ?,
               deep_min = COALESCE(?, deep_min),
               light_min = COALESCE(?, light_min),
               rem_min = COALESCE(?, rem_min),
               awake_min = COALESCE(?, awake_min),
               nap_min = MAX(nap_min, ?),
               source_priority = ?
           WHERE date = ?`,
        )
        .run(
          rec.bedTime,
          rec.wakeTime,
          Math.round(rec.totalMin),
          rec.deepMin !== null ? Math.round(rec.deepMin) : null,
          rec.lightMin !== null ? Math.round(rec.lightMin) : null,
          rec.remMin !== null ? Math.round(rec.remMin) : null,
          rec.awakeMin !== null ? Math.round(rec.awakeMin) : null,
          Math.round(rec.napMin ?? 0),
          rec.sourcePriority,
          rec.date,
        );
    }
    return { inserted: false, merged: true };
  }

  upsertVitals(rec: DailyVitalsRecord): { inserted: boolean; merged: boolean } {
    const existing = this.db
      .prepare('SELECT rhr_bpm, hrv_ms, steps, weight_kg, strength_note, is_valid_wear_day, source_priority FROM daily_vitals WHERE date = ?')
      .get(rec.date) as
      | {
          rhr_bpm: number | null;
          hrv_ms: number | null;
          steps: number | null;
          weight_kg: number | null;
          strength_note: string | null;
          is_valid_wear_day: number;
          source_priority: number;
        }
      | undefined;

    if (!existing) {
      this.db
        .prepare(
          `INSERT INTO daily_vitals (date, rhr_bpm, hrv_ms, steps, weight_kg, strength_note, is_valid_wear_day, source_priority)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          rec.date,
          rec.rhrBpm,
          rec.hrvMs,
          rec.steps,
          rec.weightKg,
          rec.strengthNote,
          rec.isValidWearDay ? 1 : 0,
          rec.sourcePriority,
        );
      return { inserted: true, merged: false };
    }

    // 手动填的体重与举铁备忘永不被导入覆盖；只要传入新体重/备忘即更新
    const keepWeight = rec.weightKg !== null ? rec.weightKg : existing.weight_kg;
    const keepStrengthNote = rec.strengthNote !== null ? rec.strengthNote : existing.strength_note;

    const rhr = rec.sourcePriority >= existing.source_priority ? (rec.rhrBpm ?? existing.rhr_bpm) : (existing.rhr_bpm ?? rec.rhrBpm);
    const hrv = rec.sourcePriority >= existing.source_priority ? (rec.hrvMs ?? existing.hrv_ms) : (existing.hrv_ms ?? rec.hrvMs);
    const steps = rec.sourcePriority >= existing.source_priority ? (rec.steps ?? existing.steps) : (existing.steps ?? rec.steps);
    const validWear = existing.is_valid_wear_day === 1 || rec.isValidWearDay ? 1 : 0;

    this.db
      .prepare(
        `UPDATE daily_vitals
         SET rhr_bpm = ?, hrv_ms = ?, steps = ?, weight_kg = ?, strength_note = ?, is_valid_wear_day = ?, source_priority = MAX(source_priority, ?)
         WHERE date = ?`,
      )
      .run(rhr, hrv, steps, keepWeight, keepStrengthNote, validWear, rec.sourcePriority, rec.date);

    return { inserted: false, merged: true };
  }

  /** RULE-02 运动会话幂等去重与跨源合并（精确 ±2min 或无时间戳同日同类 ±10min，保留用户 RPE） */
  upsertWorkout(rec: WorkoutRecord, age: number): { inserted: boolean; merged: boolean; id: string } {
    const sameDayRows = this.db
      .prepare('SELECT * FROM workouts WHERE date = ?')
      .all(rec.date) as Array<Record<string, unknown>>;

    const recStartMin = parseTimeMinutes(rec.startTime);
    const recEndMin = parseTimeMinutes(rec.endTime);

    let matchedRow: Record<string, unknown> | null = null;
    for (const row of sameDayRows) {
      const exStartMin = parseTimeMinutes((row.start_time as string | null) ?? null);
      const exEndMin = parseTimeMinutes((row.end_time as string | null) ?? null);

      if (recStartMin !== null && recEndMin !== null && exStartMin !== null && exEndMin !== null) {
        if (Math.abs(recStartMin - exStartMin) <= 2 && Math.abs(recEndMin - exEndMin) <= 2) {
          matchedRow = row;
          break;
        }
      } else {
        // 至少一方无精确时间戳：同自然日 + 同运动大类 + 时长误差 <= 10 分钟
        const sameCat = row.category === rec.category;
        const durDiff = Math.abs(Number(row.duration_min) - rec.durationMin);
        if (sameCat && durDiff <= 10) {
          matchedRow = row;
          break;
        }
      }
    }

    if (!matchedRow) {
      const calc = computeWorkoutLoadAu({
        category: rec.category,
        sportType: rec.sportType,
        durationMin: rec.durationMin,
        avgHr: rec.avgHr,
        rpeScore: rec.rpeScore,
        age,
      });
      this.db
        .prepare(
          `INSERT INTO workouts (id, date, category, sport_type, start_time, end_time, duration_min, avg_hr, distance_m, calories, rpe_score, rpe_is_estimated, rpe_skipped, load_au, note, source_priority)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          rec.id,
          rec.date,
          rec.category,
          rec.sportType,
          rec.startTime,
          rec.endTime,
          rec.durationMin,
          rec.avgHr,
          rec.distanceM,
          rec.calories,
          rec.rpeScore,
          calc.rpeIsEstimated ? 1 : 0,
          rec.rpeSkipped ? 1 : 0,
          calc.loadAu,
          rec.note,
          rec.sourcePriority,
        );
      return { inserted: true, merged: false, id: rec.id };
    }

    // 合并：精确时间戳/心率取高优先级（如小米官方包），用户手动填的 RPE 与备注永不丢失
    const exPriority = Number(matchedRow.source_priority);
    const incomingHigher = rec.sourcePriority >= exPriority;

    const exHasManualRpe = Number(matchedRow.rpe_is_estimated) === 0 && matchedRow.rpe_score !== null;
    const recHasManualRpe = !rec.rpeIsEstimated && rec.rpeScore !== null;

    let finalRpe: number | null = (matchedRow.rpe_score as number | null) ?? rec.rpeScore;
    if (recHasManualRpe && (!exHasManualRpe || rec.sourcePriority === SOURCE_PRIORITY.user_manual)) {
      finalRpe = rec.rpeScore;
    } else if (exHasManualRpe) {
      finalRpe = Number(matchedRow.rpe_score);
    }

    const finalStart = incomingHigher
      ? (rec.startTime ?? (matchedRow.start_time as string | null))
      : ((matchedRow.start_time as string | null) ?? rec.startTime);
    const finalEnd = incomingHigher
      ? (rec.endTime ?? (matchedRow.end_time as string | null))
      : ((matchedRow.end_time as string | null) ?? rec.endTime);
    const finalDur = incomingHigher ? rec.durationMin : Number(matchedRow.duration_min);
    const finalHr = incomingHigher
      ? (rec.avgHr ?? (matchedRow.avg_hr as number | null))
      : ((matchedRow.avg_hr as number | null) ?? rec.avgHr);
    const finalDist = incomingHigher
      ? (rec.distanceM ?? (matchedRow.distance_m as number | null))
      : ((matchedRow.distance_m as number | null) ?? rec.distanceM);
    const finalCal = incomingHigher
      ? (rec.calories ?? (matchedRow.calories as number | null))
      : ((matchedRow.calories as number | null) ?? rec.calories);
    const finalNote = (matchedRow.note as string | null) ?? rec.note;
    const finalSport = incomingHigher ? rec.sportType : String(matchedRow.sport_type);

    const calc = computeWorkoutLoadAu({
      category: rec.category,
      sportType: finalSport,
      durationMin: finalDur,
      avgHr: finalHr,
      rpeScore: finalRpe,
      age,
    });

    this.db
      .prepare(
        `UPDATE workouts
         SET sport_type = ?, start_time = ?, end_time = ?, duration_min = ?, avg_hr = ?, distance_m = ?, calories = ?,
             rpe_score = ?, rpe_is_estimated = ?, load_au = ?, note = ?, source_priority = MAX(source_priority, ?)
         WHERE id = ?`,
      )
      .run(
        finalSport,
        finalStart,
        finalEnd,
        finalDur,
        finalHr,
        finalDist,
        finalCal,
        finalRpe,
        calc.rpeIsEstimated ? 1 : 0,
        calc.loadAu,
        finalNote,
        rec.sourcePriority,
        String(matchedRow.id),
      );

    return { inserted: false, merged: true, id: String(matchedRow.id) };
  }

  updateWorkoutRpe(id: string, rpeScore: number | null, skipped: boolean, age: number): WorkoutRecord | null {
    const row = this.db.prepare('SELECT * FROM workouts WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    if (!row) return null;
    const calc = computeWorkoutLoadAu({
      category: row.category as 'strength' | 'aerobic',
      sportType: String(row.sport_type),
      durationMin: Number(row.duration_min),
      avgHr: (row.avg_hr as number | null) ?? null,
      rpeScore: skipped ? null : rpeScore,
      age,
    });

    this.db
      .prepare('UPDATE workouts SET rpe_score = ?, rpe_is_estimated = ?, rpe_skipped = ?, load_au = ? WHERE id = ?')
      .run(skipped ? null : rpeScore, calc.rpeIsEstimated ? 1 : 0, skipped ? 1 : 0, calc.loadAu, id);
    this.touchDataVersion();
    return this.getWorkoutById(id);
  }

  recomputeRecentAerobicLoads(age: number, fromDate: string): void {
    const rows = this.db
      .prepare("SELECT * FROM workouts WHERE category = 'aerobic' AND date >= ?")
      .all(fromDate) as Array<Record<string, unknown>>;
    const stmt = this.db.prepare('UPDATE workouts SET load_au = ? WHERE id = ?');
    const tx = this.db.transaction(() => {
      for (const row of rows) {
        const calc = computeWorkoutLoadAu({
          category: 'aerobic',
          sportType: String(row.sport_type),
          durationMin: Number(row.duration_min),
          avgHr: (row.avg_hr as number | null) ?? null,
          rpeScore: null,
          age,
        });
        stmt.run(calc.loadAu, String(row.id));
      }
    });
    tx();
    this.touchDataVersion();
  }

  upsertDailyTags(date: string, tags: string[], note: string | null = null): void {
    const clean = Array.from(new Set(tags.filter((t) => t.trim().length > 0)));
    this.db
      .prepare(
        `INSERT INTO daily_tags (date, tags_json, note) VALUES (?, ?, ?)
         ON CONFLICT(date) DO UPDATE SET tags_json = excluded.tags_json, note = COALESCE(excluded.note, daily_tags.note)`,
      )
      .run(date, JSON.stringify(clean), note);
    this.touchDataVersion();
  }

  // ---- 查询方法 ----

  getAllSleeps(): DailySleepRecord[] {
    const rows = this.db.prepare('SELECT * FROM daily_sleep ORDER BY date ASC').all() as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      date: String(r.date),
      bedTime: (r.bed_time as string | null) ?? null,
      wakeTime: (r.wake_time as string | null) ?? null,
      totalMin: Number(r.total_min),
      deepMin: r.deep_min !== null ? Number(r.deep_min) : null,
      lightMin: r.light_min !== null ? Number(r.light_min) : null,
      remMin: r.rem_min !== null ? Number(r.rem_min) : null,
      awakeMin: r.awake_min !== null ? Number(r.awake_min) : null,
      napMin: Number(r.nap_min ?? 0),
      sourcePriority: Number(r.source_priority),
    }));
  }

  getAllVitals(): DailyVitalsRecord[] {
    const rows = this.db.prepare('SELECT * FROM daily_vitals ORDER BY date ASC').all() as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      date: String(r.date),
      rhrBpm: r.rhr_bpm !== null ? Number(r.rhr_bpm) : null,
      hrvMs: r.hrv_ms !== null ? Number(r.hrv_ms) : null,
      steps: r.steps !== null ? Number(r.steps) : null,
      weightKg: r.weight_kg !== null ? Number(r.weight_kg) : null,
      strengthNote: (r.strength_note as string | null) ?? null,
      isValidWearDay: Number(r.is_valid_wear_day) === 1,
      sourcePriority: Number(r.source_priority),
    }));
  }

  getAllWorkouts(): WorkoutRecord[] {
    const rows = this.db.prepare('SELECT * FROM workouts ORDER BY date ASC, start_time ASC').all() as Array<Record<string, unknown>>;
    return rows.map(this.mapWorkout);
  }

  getWorkoutById(id: string): WorkoutRecord | null {
    const row = this.db.prepare('SELECT * FROM workouts WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return row ? this.mapWorkout(row) : null;
  }

  getPendingStrengthRpeWorkouts(sinceDate: string): WorkoutRecord[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM workouts
         WHERE category = 'strength' AND date >= ? AND rpe_is_estimated = 1 AND rpe_skipped = 0
         ORDER BY date DESC, start_time DESC`,
      )
      .all(sinceDate) as Array<Record<string, unknown>>;
    return rows.map(this.mapWorkout);
  }

  getAllTags(): DailyTagRecord[] {
    const rows = this.db.prepare('SELECT * FROM daily_tags ORDER BY date ASC').all() as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      date: String(r.date),
      tags: JSON.parse(String(r.tags_json)) as string[],
      note: (r.note as string | null) ?? null,
    }));
  }

  getLatestDataDate(): string | null {
    const row = this.db
      .prepare(
        `SELECT MAX(d) as latest FROM (
          SELECT MAX(date) as d FROM daily_sleep
          UNION ALL SELECT MAX(date) as d FROM daily_vitals
          UNION ALL SELECT MAX(date) as d FROM workouts
        )`,
      )
      .get() as { latest: string | null } | undefined;
    return row?.latest ?? null;
  }

  private mapWorkout = (r: Record<string, unknown>): WorkoutRecord => ({
    id: String(r.id),
    date: String(r.date),
    category: r.category as 'strength' | 'aerobic',
    sportType: String(r.sport_type),
    startTime: (r.start_time as string | null) ?? null,
    endTime: (r.end_time as string | null) ?? null,
    durationMin: Number(r.duration_min),
    avgHr: r.avg_hr !== null ? Number(r.avg_hr) : null,
    distanceM: r.distance_m !== null ? Number(r.distance_m) : null,
    calories: r.calories !== null ? Number(r.calories) : null,
    rpeScore: r.rpe_score !== null ? Number(r.rpe_score) : null,
    rpeIsEstimated: Number(r.rpe_is_estimated) === 1,
    rpeSkipped: Number(r.rpe_skipped) === 1,
    loadAu: Number(r.load_au),
    note: (r.note as string | null) ?? null,
    sourcePriority: Number(r.source_priority),
  });

  // ---- 周复盘 & 个人规律本 ----

  saveWeeklyReview(review: Omit<StoredWeeklyReview, 'updatedAt'>): StoredWeeklyReview {
    const updatedAt = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO weekly_reviews (week_start, week_end, energy_score, status_light, acwr, sleep_debt_h, rhr_drift_bpm, abnormal_days_count, metrics_snapshot_json, llm_report_json, is_rule_fallback, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(week_start) DO UPDATE SET
           week_end = excluded.week_end,
           energy_score = excluded.energy_score,
           status_light = excluded.status_light,
           acwr = excluded.acwr,
           sleep_debt_h = excluded.sleep_debt_h,
           rhr_drift_bpm = excluded.rhr_drift_bpm,
           abnormal_days_count = excluded.abnormal_days_count,
           metrics_snapshot_json = excluded.metrics_snapshot_json,
           llm_report_json = excluded.llm_report_json,
           is_rule_fallback = excluded.is_rule_fallback,
           updated_at = excluded.updated_at`,
      )
      .run(
        review.weekStart,
        review.weekEnd,
        review.energyScore,
        review.statusLight,
        review.acwr,
        review.sleepDebtH,
        review.rhrDriftBpm,
        review.abnormalDaysCount,
        JSON.stringify(review.metricsSnapshot),
        JSON.stringify(review.llmReport),
        review.isRuleFallback ? 1 : 0,
        updatedAt,
      );
    return { ...review, updatedAt };
  }

  getWeeklyReview(weekStart: string): StoredWeeklyReview | null {
    const r = this.db.prepare('SELECT * FROM weekly_reviews WHERE week_start = ?').get(weekStart) as
      | Record<string, unknown>
      | undefined;
    return r ? this.mapReview(r) : null;
  }

  listWeeklyReviews(limit = 12): StoredWeeklyReview[] {
    const rows = this.db
      .prepare('SELECT * FROM weekly_reviews ORDER BY week_start DESC LIMIT ?')
      .all(limit) as Array<Record<string, unknown>>;
    return rows.map(this.mapReview);
  }

  private mapReview = (r: Record<string, unknown>): StoredWeeklyReview => ({
    weekStart: String(r.week_start),
    weekEnd: String(r.week_end),
    energyScore: Number(r.energy_score),
    statusLight: r.status_light as 'green' | 'yellow' | 'red',
    acwr: r.acwr !== null ? Number(r.acwr) : null,
    sleepDebtH: r.sleep_debt_h !== null ? Number(r.sleep_debt_h) : null,
    rhrDriftBpm: r.rhr_drift_bpm !== null ? Number(r.rhr_drift_bpm) : null,
    abnormalDaysCount: Number(r.abnormal_days_count),
    metricsSnapshot: JSON.parse(String(r.metrics_snapshot_json)) as WeeklyMetricsSnapshot,
    llmReport: JSON.parse(String(r.llm_report_json)) as LlmWeeklyReviewOutput,
    isRuleFallback: Number(r.is_rule_fallback) === 1,
    updatedAt: String(r.updated_at),
  });

  addRulebookItem(item: RulebookItem): RulebookItem {
    this.db
      .prepare(
        `INSERT INTO rulebook_items (id, created_week, title, action_text, verify_type, verify_params_json, target_metric, status, pass_streak, fail_streak, idle_weeks, last_checked_week, last_check_note)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        item.id,
        item.createdWeek,
        item.title,
        item.actionText,
        item.verifyType,
        JSON.stringify(item.verifyParams),
        item.targetMetric,
        item.status,
        item.passStreak,
        item.failStreak,
        item.idleWeeks,
        item.lastCheckedWeek,
        item.lastCheckNote,
      );
    return item;
  }

  updateRulebookItem(item: RulebookItem): void {
    this.db
      .prepare(
        `UPDATE rulebook_items
         SET status = ?, pass_streak = ?, fail_streak = ?, idle_weeks = ?, last_checked_week = ?, last_check_note = ?
         WHERE id = ?`,
      )
      .run(
        item.status,
        item.passStreak,
        item.failStreak,
        item.idleWeeks,
        item.lastCheckedWeek,
        item.lastCheckNote,
        item.id,
      );
  }

  listRulebookItems(): RulebookItem[] {
    const rows = this.db.prepare('SELECT * FROM rulebook_items ORDER BY created_week DESC, id DESC').all() as Array<
      Record<string, unknown>
    >;
    return rows.map((r) => ({
      id: String(r.id),
      createdWeek: String(r.created_week),
      title: String(r.title),
      actionText: String(r.action_text),
      verifyType: r.verify_type as RulebookItem['verifyType'],
      verifyParams: JSON.parse(String(r.verify_params_json)) as Record<string, unknown>,
      targetMetric: r.target_metric as RulebookItem['targetMetric'],
      status: r.status as RulebookItem['status'],
      passStreak: Number(r.pass_streak),
      failStreak: Number(r.fail_streak),
      idleWeeks: Number(r.idle_weeks),
      lastCheckedWeek: (r.last_checked_week as string | null) ?? null,
      lastCheckNote: (r.last_check_note as string | null) ?? null,
    }));
  }

  // ---- 对话与导入任务 ----

  addChatMessage(role: 'user' | 'assistant', content: string, draftCard: Record<string, unknown> | null = null): ChatMessageRow {
    const row: ChatMessageRow = {
      id: crypto.randomUUID(),
      role,
      content,
      draftCard,
      createdAt: new Date().toISOString(),
    };
    this.db
      .prepare('INSERT INTO chat_messages (id, role, content, draft_card_json, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(row.id, row.role, row.content, draftCard ? JSON.stringify(draftCard) : null, row.createdAt);

    // 保留最近 100 轮（200 条）
    this.db
      .prepare(
        `DELETE FROM chat_messages WHERE id NOT IN (SELECT id FROM chat_messages ORDER BY created_at DESC LIMIT 200)`,
      )
      .run();
    return row;
  }

  listChatMessages(limit = 100): ChatMessageRow[] {
    const rows = this.db
      .prepare('SELECT * FROM chat_messages ORDER BY created_at DESC LIMIT ?')
      .all(limit) as Array<Record<string, unknown>>;
    return rows
      .reverse()
      .map((r) => ({
        id: String(r.id),
        role: r.role as 'user' | 'assistant',
        content: String(r.content),
        draftCard: r.draft_card_json ? (JSON.parse(String(r.draft_card_json)) as Record<string, unknown>) : null,
        createdAt: String(r.created_at),
      }));
  }

  createImportJob(filename: string): ImportJobRow {
    const job: ImportJobRow = {
      id: crypto.randomUUID(),
      filename,
      status: 'running',
      progressPct: 5,
      summary: null,
      errorMsg: null,
      createdAt: new Date().toISOString(),
    };
    this.db
      .prepare('INSERT INTO import_jobs (id, filename, status, progress_pct, summary_json, error_msg, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(job.id, job.filename, job.status, job.progressPct, null, null, job.createdAt);
    return job;
  }

  hasRunningImportJob(): boolean {
    const row = this.db.prepare("SELECT COUNT(*) as c FROM import_jobs WHERE status = 'running'").get() as { c: number };
    return row.c > 0;
  }

  updateImportJob(id: string, patch: { status?: 'running' | 'done' | 'failed'; progressPct?: number; summary?: Record<string, unknown> | null; errorMsg?: string | null }): void {
    const existing = this.getImportJob(id);
    if (!existing) return;
    this.db
      .prepare('UPDATE import_jobs SET status = ?, progress_pct = ?, summary_json = ?, error_msg = ? WHERE id = ?')
      .run(
        patch.status ?? existing.status,
        patch.progressPct ?? existing.progressPct,
        patch.summary !== undefined ? (patch.summary ? JSON.stringify(patch.summary) : null) : existing.summary ? JSON.stringify(existing.summary) : null,
        patch.errorMsg !== undefined ? patch.errorMsg : existing.errorMsg,
        id,
      );
  }

  getImportJob(id: string): ImportJobRow | null {
    const r = this.db.prepare('SELECT * FROM import_jobs WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    if (!r) return null;
    return {
      id: String(r.id),
      filename: String(r.filename),
      status: r.status as ImportJobRow['status'],
      progressPct: Number(r.progress_pct),
      summary: r.summary_json ? (JSON.parse(String(r.summary_json)) as Record<string, unknown>) : null,
      errorMsg: (r.error_msg as string | null) ?? null,
      createdAt: String(r.created_at),
    };
  }

  // ---- 清空健康业务数据 (RULE-10：保留 app_settings 凭据与锚点) ----

  clearBusinessData(): void {
    const tx = this.db.transaction(() => {
      this.db.exec(`
        DELETE FROM daily_sleep;
        DELETE FROM daily_vitals;
        DELETE FROM workouts;
        DELETE FROM daily_tags;
        DELETE FROM weekly_reviews;
        DELETE FROM rulebook_items;
        DELETE FROM chat_messages;
        DELETE FROM import_jobs;
      `);
    });
    tx();
    this.touchDataVersion();
  }

  // ---- 载入 42 天真实中文演示数据（供首次开箱试用，随时可一键清除） ----

  seedChineseDemoData(endDate: string): { daysLoaded: number; workoutsLoaded: number } {
    const age = Number(this.getSetting('age') ?? 34);
    const startDate = addDays(endDate, -41);
    let workoutsLoaded = 0;

    const tx = this.db.transaction(() => {
      for (let i = 0; i < 42; i++) {
        const d = addDays(startDate, i);
        const dayOfWeek = new Date(`${d}T00:00:00Z`).getUTCDay(); // 0 Sun..6 Sat
        const isLastWeek = i >= 35;
        const isLateStrengthDay = dayOfWeek === 3 || dayOfWeek === 5; // 周三、周五晚间举铁
        const isHikeDay = dayOfWeek === 6; // 周六户外徒步
        const isWalkDay = dayOfWeek === 1 || dayOfWeek === 4; // 周一、周四快走

        const baseSleep = isLateStrengthDay ? 395 : isHikeDay ? 465 : 445;
        const jitter = ((i * 17) % 21) - 10;
        const totalMin = baseSleep + jitter - (isLastWeek && isLateStrengthDay ? 25 : 0);
        const deepMin = isLateStrengthDay ? 72 + (i % 8) : 102 + (i % 10);
        const remMin = 88 + (i % 12);
        const awakeMin = isLateStrengthDay ? 24 : 12;
        const lightMin = Math.max(60, totalMin - deepMin - remMin - awakeMin);

        const bedTime = isLateStrengthDay ? `${addDays(d, 1)}T00:15:00` : `${d}T23:10:00`;
        const wakeTime = `${addDays(d, 1)}T07:05:00`;

        this.upsertSleep({
          date: d,
          bedTime,
          wakeTime,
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

        this.upsertVitals({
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
          this.upsertWorkout(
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
          this.upsertWorkout(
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
          this.upsertWorkout(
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
    });
    tx();
    this.touchDataVersion();
    return { daysLoaded: 42, workoutsLoaded };
  }
}
