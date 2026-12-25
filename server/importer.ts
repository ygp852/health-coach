import crypto from 'node:crypto';
import { BlobReader, BlobWriter, TextWriter, Uint8ArrayReader, Uint8ArrayWriter, ZipReader, ZipWriter } from '@zip.js/zip.js';
import Papa from 'papaparse';
import {
  SOURCE_PRIORITY,
  type DailySleepRecord,
  type DailyVitalsRecord,
  type ImportSummary,
  type WorkoutRecord,
} from '../shared/contracts.js';
import type { HealthDatabase } from './db.js';
import {
  aggregateSleepSegments,
  classifySportCategory,
  type RawSleepSegment,
} from './domain/metrics.js';

export const MAX_IMPORT_BYTES = 200 * 1024 * 1024; // RULE-03: 200MB

interface ParsedBatch {
  sleeps: DailySleepRecord[];
  rawSleepSegments: RawSleepSegment[];
  vitals: DailyVitalsRecord[];
  workouts: WorkoutRecord[];
}

function toIsoDateTime(val: unknown): string | null {
  if (val === null || val === undefined || val === '') return null;
  if (typeof val === 'number' && Number.isFinite(val)) {
    const ms = val > 1e12 ? val : val * 1000;
    const dt = new Date(ms);
    if (Number.isNaN(dt.getTime())) return null;
    // 转成北京时间本地 ISO（无 Z 偏移，直接取 YYYY-MM-DDTHH:MM:SS）
    const cn = new Date(dt.getTime() + 8 * 3600 * 1000);
    return cn.toISOString().slice(0, 19);
  }
  const s = String(val).trim();
  if (/^\d{10,13}$/.test(s)) {
    return toIsoDateTime(Number(s));
  }
  if (/^\d{4}-\d{2}-\d{2}[T\s]\d{2}:\d{2}/.test(s)) {
    return s.replace(' ', 'T').slice(0, 19);
  }
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) {
    return `${s}T00:00:00`;
  }
  return null;
}

function toDateOnly(val: unknown): string | null {
  const iso = toIsoDateTime(val);
  return iso ? iso.slice(0, 10) : null;
}

function toNum(val: unknown): number | null {
  if (val === null || val === undefined || val === '') return null;
  const n = Number(val);
  return Number.isFinite(n) ? n : null;
}

function parseMaybeJson(val: unknown): Record<string, unknown> | null {
  if (!val) return null;
  if (typeof val === 'object' && !Array.isArray(val)) return val as Record<string, unknown>;
  if (typeof val === 'string') {
    const t = val.trim();
    if (t.startsWith('{') && t.endsWith('}')) {
      try {
        return JSON.parse(t) as Record<string, unknown>;
      } catch {
        return null;
      }
    }
  }
  return null;
}

function normalizeDurationMin(raw: number | null): number | null {
  if (raw === null || raw <= 0) return null;
  // 小米部分表存秒，部分表存分钟：> 1000 视为秒
  return raw > 1000 ? raw / 60 : raw;
}

function ingestRecordRow(row: Record<string, unknown>, batch: ParsedBatch): void {
  const key = String(row.Key ?? row.key ?? row.type ?? '').toLowerCase();
  const valueObj = parseMaybeJson(row.Value ?? row.value);
  const src = valueObj ? { ...row, ...valueObj } : row;

  // 1) 睡眠记录识别（支持小米 Mi Fitness 导出与通用睡眠字段）
  const hasSleepFields =
    key.includes('sleep') ||
    src.total_duration !== undefined ||
    src.sleep_deep_duration !== undefined ||
    src.total_min !== undefined ||
    src.totalMin !== undefined ||
    src.deep_min !== undefined ||
    src.deepMin !== undefined ||
    src.bedtime !== undefined ||
    src.bed_time !== undefined;

  if (hasSleepFields) {
    const startIso = toIsoDateTime(src.bedtime ?? src.bed_time ?? src.bedTime ?? src.start_time ?? src.startTime);
    const endIso = toIsoDateTime(src.wake_up_time ?? src.wake_time ?? src.wakeTime ?? src.end_time ?? src.endTime);
    let totalMin = normalizeDurationMin(
      toNum(src.total_duration ?? src.duration ?? src.total_min ?? src.totalMin ?? src.sleep_duration),
    );
    if (totalMin === null && startIso && endIso) {
      const diff = (Date.parse(endIso) - Date.parse(startIso)) / 60000;
      if (diff > 0 && diff < 1200) totalMin = diff;
    }

    const deepMin = normalizeDurationMin(toNum(src.sleep_deep_duration ?? src.deep_min ?? src.deepMin ?? src.deep_sleep));
    const lightMin = normalizeDurationMin(toNum(src.sleep_light_duration ?? src.light_min ?? src.lightMin ?? src.light_sleep));
    const remMin = normalizeDurationMin(toNum(src.sleep_rem_duration ?? src.rem_min ?? src.remMin ?? src.rem_sleep));
    const awakeMin = normalizeDurationMin(toNum(src.sleep_awake_duration ?? src.awake_min ?? src.awakeMin ?? src.awake));

    if (totalMin !== null && totalMin > 0) {
      if (startIso && endIso) {
        batch.rawSleepSegments.push({
          startIso,
          endIso,
          totalMin,
          deepMin,
          lightMin,
          remMin,
          awakeMin,
        });
      } else {
        const date = toDateOnly(src.date ?? src.Time ?? src.time ?? startIso ?? endIso);
        if (date) {
          batch.sleeps.push({
            date,
            bedTime: startIso,
            wakeTime: endIso,
            totalMin: Math.round(totalMin),
            deepMin: deepMin !== null ? Math.round(deepMin) : null,
            lightMin: lightMin !== null ? Math.round(lightMin) : null,
            remMin: remMin !== null ? Math.round(remMin) : null,
            awakeMin: awakeMin !== null ? Math.round(awakeMin) : null,
            napMin: 0,
            sourcePriority: SOURCE_PRIORITY.xiaomi_export,
          });
        }
      }
    }
    return;
  }

  // 2) 运动记录识别
  const hasWorkoutFields =
    key.includes('sport') ||
    key.includes('workout') ||
    src.sport_type !== undefined ||
    src.sportType !== undefined ||
    src.category !== undefined ||
    (src.duration_min !== undefined && (src.avg_hr !== undefined || src.calories !== undefined));

  if (hasWorkoutFields) {
    const sportRaw = String(src.sport_type ?? src.sportType ?? src.name ?? '运动');
    const startIso = toIsoDateTime(src.start_time ?? src.startTime ?? src.Time ?? src.time);
    const endIso = toIsoDateTime(src.end_time ?? src.endTime);
    const date = toDateOnly(src.date ?? startIso ?? src.Time ?? src.time);
    let durationMin = normalizeDurationMin(toNum(src.duration_min ?? src.durationMin ?? src.duration));
    if (durationMin === null && startIso && endIso) {
      const diff = (Date.parse(endIso) - Date.parse(startIso)) / 60000;
      if (diff > 0 && diff < 1440) durationMin = diff;
    }
    if (date && durationMin !== null && durationMin > 0) {
      const category =
        src.category === 'strength' || src.category === 'aerobic'
          ? src.category
          : classifySportCategory(sportRaw);
      const rpe = toNum(src.rpe_score ?? src.rpeScore);
      batch.workouts.push({
        id: crypto.randomUUID(),
        date,
        category,
        sportType: sportRaw,
        startTime: startIso,
        endTime: endIso,
        durationMin: Math.round(durationMin * 10) / 10,
        avgHr: toNum(src.avg_hr ?? src.avgHr ?? src.avg_heart_rate),
        distanceM: toNum(src.distance_m ?? src.distanceM ?? src.distance),
        calories: toNum(src.calories),
        rpeScore: rpe,
        rpeIsEstimated: rpe === null,
        rpeSkipped: false,
        loadAu: 0,
        note: src.note ? String(src.note) : null,
        sourcePriority: SOURCE_PRIORITY.xiaomi_export,
      });
    }
    return;
  }

  // 3) 静息心率 / 步数 / HRV / 体重等每日体征
  const date = toDateOnly(src.date ?? src.Time ?? src.time ?? src.timestamp);
  const rhr = toNum(
    key.includes('resting') ? (src.bpm ?? src.avg_rhr ?? src.rhr ?? src.rhr_bpm) : (src.rhr_bpm ?? src.rhrBpm ?? src.resting_heart_rate ?? src.avg_rhr),
  );
  const hrv = toNum(src.hrv_ms ?? src.hrvMs ?? src.hrv);
  const steps = toNum(key.includes('step') ? (src.steps ?? src.step ?? src.value) : (src.steps ?? src.step));
  const weightKg = toNum(src.weight_kg ?? src.weightKg ?? src.weight);

  if (date && (rhr !== null || hrv !== null || steps !== null || weightKg !== null)) {
    batch.vitals.push({
      date,
      rhrBpm: rhr,
      hrvMs: hrv,
      steps: steps !== null ? Math.round(steps) : null,
      weightKg,
      strengthNote: src.strength_note ? String(src.strength_note) : null,
      isValidWearDay: rhr !== null || (steps !== null && steps >= 100),
      sourcePriority: SOURCE_PRIORITY.xiaomi_export,
    });
  }
}

function parseJsonContent(text: string, batch: ParsedBatch): void {
  const parsed = JSON.parse(text) as unknown;
  if (Array.isArray(parsed)) {
    for (const item of parsed) {
      if (item && typeof item === 'object') {
        ingestRecordRow(item as Record<string, unknown>, batch);
      }
    }
    return;
  }
  if (parsed && typeof parsed === 'object') {
    const obj = parsed as Record<string, unknown>;
    const listKeys = ['sleeps', 'sleep', 'vitals', 'heart_rate', 'rhr', 'workouts', 'sports', 'records', 'data'];
    let hitNested = false;
    for (const lk of listKeys) {
      const arr = obj[lk];
      if (Array.isArray(arr)) {
        hitNested = true;
        for (const item of arr) {
          if (item && typeof item === 'object') {
            ingestRecordRow(item as Record<string, unknown>, batch);
          }
        }
      }
    }
    if (!hitNested) {
      ingestRecordRow(obj, batch);
    }
  }
}

function parseCsvContent(text: string, batch: ParsedBatch): void {
  const parsed = Papa.parse<Record<string, unknown>>(text, {
    header: true,
    skipEmptyLines: true,
    dynamicTyping: true,
  });
  for (const row of parsed.data) {
    if (row && typeof row === 'object') {
      ingestRecordRow(row, batch);
    }
  }
}

export async function parseAndImportXiaomiFile(params: {
  db: HealthDatabase;
  filename: string;
  bytes: Uint8Array;
  password?: string;
  onProgress?: (pct: number) => void;
}): Promise<ImportSummary> {
  const { db, filename, bytes, password, onProgress } = params;

  if (bytes.byteLength > MAX_IMPORT_BYTES) {
    throw new Error('文件大小超过 200MB 上限，请分批导出或上传解压后的睡眠/运动 CSV/JSON 文件');
  }

  const lower = filename.toLowerCase();
  if (!lower.endsWith('.zip') && !lower.endsWith('.json') && !lower.endsWith('.csv')) {
    throw new Error('不支持的文件格式，请上传小米官网导出的 .zip、.json 或 .csv 文件');
  }

  const batch: ParsedBatch = {
    sleeps: [],
    rawSleepSegments: [],
    vitals: [],
    workouts: [],
  };

  onProgress?.(15);

  if (lower.endsWith('.zip')) {
    let reader: ZipReader<Uint8ArrayReader> | null = null;
    try {
      reader = new ZipReader(new Uint8ArrayReader(bytes));
      const entries = await reader.getEntries();
      const dataEntries = entries.filter(
        (e) => !e.directory && (e.filename.toLowerCase().endsWith('.csv') || e.filename.toLowerCase().endsWith('.json')),
      );
      if (dataEntries.length === 0) {
        throw new Error('压缩包中未找到任何 .csv 或 .json 数据文件，请确认上传的是小米运动健康导出包');
      }
      let idx = 0;
      for (const entry of dataEntries) {
        if (entry.directory || !('getData' in entry) || typeof entry.getData !== 'function') continue;
        try {
          const text = await entry.getData(new TextWriter(), password ? { password } : undefined);
          if (entry.filename.toLowerCase().endsWith('.json')) {
            parseJsonContent(text, batch);
          } else {
            parseCsvContent(text, batch);
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (msg.toLowerCase().includes('password') || msg.toLowerCase().includes('invalid') || msg.toLowerCase().includes('encrypt')) {
            throw new Error('解压密码不正确或压缩包已加密，请核对小米邮件中的解压密码提示后重试');
          }
          throw new Error(`压缩包文件 ${entry.filename} 解析失败：${msg}`);
        }
        idx++;
        onProgress?.(15 + Math.round((idx / dataEntries.length) * 55));
      }
    } catch (err) {
      if (err instanceof Error && (err.message.includes('解压密码') || err.message.includes('压缩包'))) {
        throw err;
      }
      throw new Error('ZIP 文件损坏或无法读取，请重新下载小米导出包或改用截图补录');
    } finally {
      if (reader) await reader.close().catch(() => undefined);
    }
  } else {
    const text = new TextDecoder('utf-8').decode(bytes);
    try {
      if (lower.endsWith('.json')) parseJsonContent(text, batch);
      else parseCsvContent(text, batch);
    } catch {
      throw new Error('文件内容格式损坏，无法解析为有效的 JSON/CSV 数据');
    }
    onProgress?.(65);
  }

  // 汇总跨零点与分段睡眠 (RULE-04)
  if (batch.rawSleepSegments.length > 0) {
    const aggregated = aggregateSleepSegments(batch.rawSleepSegments, SOURCE_PRIORITY.xiaomi_export);
    batch.sleeps.push(...aggregated);
  }

  if (batch.sleeps.length === 0 && batch.workouts.length === 0 && batch.vitals.length === 0) {
    throw new Error('未识别到有效的睡眠、心率或运动核心字段，未写入数据库；您可先改用手机截图或一句话补录');
  }

  onProgress?.(75);

  const age = Number(db.getSetting('age') ?? 34);
  const touchedDates = new Set<string>();
  const addedDates = new Set<string>();
  let mergedDuplicates = 0;

  // 单事务原子落库，中途异常整体回滚 (RULE-03)
  const tx = db.db.transaction(() => {
    for (const s of batch.sleeps) {
      touchedDates.add(s.date);
      const res = db.upsertSleep(s);
      if (res.inserted) addedDates.add(s.date);
      if (res.merged) mergedDuplicates++;
    }
    for (const v of batch.vitals) {
      touchedDates.add(v.date);
      const res = db.upsertVitals(v);
      if (res.inserted) addedDates.add(v.date);
      if (res.merged) mergedDuplicates++;
    }
    for (const w of batch.workouts) {
      touchedDates.add(w.date);
      const res = db.upsertWorkout(w, age);
      if (res.inserted) addedDates.add(w.date);
      if (res.merged) mergedDuplicates++;
    }
  });
  tx();
  db.touchDataVersion();

  onProgress?.(100);

  const coveredDates = Array.from(touchedDates);
  const sleepDaysSet = new Set(batch.sleeps.map((s) => s.date));
  const rhrDaysSet = new Set(batch.vitals.filter((v) => v.rhrBpm !== null).map((v) => v.date));
  const hasDeepAny = batch.sleeps.some((s) => s.deepMin !== null);
  const workoutsWithHr = batch.workouts.filter((w) => w.avgHr !== null).length;
  const strengthCount = batch.workouts.filter((w) => w.category === 'strength').length;

  const missingFieldWarnings: string[] = [];
  if (sleepDaysSet.size === 0) missingFieldWarnings.push('本次导入未含睡眠数据');
  if (!hasDeepAny && sleepDaysSet.size > 0) missingFieldWarnings.push('未含深睡分期字段，将按精简模式评估');
  if (rhrDaysSet.size === 0) missingFieldWarnings.push('未含静息心率（RHR）字段，将按精简模式评估');

  return {
    addedDays: addedDates.size,
    mergedDuplicates,
    totalDaysCovered: coveredDates.length,
    validSleepDays: sleepDaysSet.size,
    validRhrDays: rhrDaysSet.size,
    workoutsTotal: batch.workouts.length,
    workoutsWithHrRatio: batch.workouts.length > 0 ? Math.round((workoutsWithHr / batch.workouts.length) * 100) / 100 : 0,
    strengthWorkoutsCount: strengthCount,
    missingFieldWarnings,
  };
}

/** R06-03 一键导出全部本地数据为标准 ZIP（含 CSV + JSON，零原图与明文 Key） */
export async function buildFullExportZip(db: HealthDatabase): Promise<Uint8Array> {
  const sleeps = db.getAllSleeps();
  const vitals = db.getAllVitals();
  const workouts = db.getAllWorkouts();
  const tags = db.getAllTags();
  const reviews = db.listWeeklyReviews(200);
  const rulebook = db.listRulebookItems();
  const chatMessages = db.listChatMessages(200);

  const bundle = {
    exportedAt: new Date().toISOString(),
    profile: {
      age: Number(db.getSetting('age') ?? 34),
      sleepGoalHours: Number(db.getSetting('sleep_goal_hours') ?? 7.5),
    },
    sleeps,
    vitals,
    workouts,
    tags,
    reviews,
    rulebook,
    chatMessages,
  };

  const blobWriter = new BlobWriter('application/zip');
  const zipWriter = new ZipWriter(blobWriter);

  const addText = async (name: string, content: string) => {
    await zipWriter.add(name, new BlobReader(new Blob([content], { type: 'text/plain;charset=utf-8' })));
  };

  await addText('health-coach-export.json', JSON.stringify(bundle, null, 2));
  await addText('daily_sleep.csv', Papa.unparse(sleeps));
  await addText('daily_vitals.csv', Papa.unparse(vitals));
  await addText('workouts.csv', Papa.unparse(workouts));
  await addText('daily_tags.csv', Papa.unparse(tags.map((t) => ({ date: t.date, tags: t.tags.join('|'), note: t.note ?? '' }))));

  const zipBlob = await zipWriter.close();
  return new Uint8Array(await zipBlob.arrayBuffer());
}

/** 构造加密/非加密 ZIP 工具函数（供测试与导包验证使用） */
export async function createZipBuffer(
  files: Array<{ name: string; content: string }>,
  password?: string,
): Promise<Uint8Array> {
  const writer = new Uint8ArrayWriter();
  const zipWriter = new ZipWriter(writer, password ? { password } : undefined);
  for (const f of files) {
    await zipWriter.add(f.name, new Uint8ArrayReader(new TextEncoder().encode(f.content)));
  }
  return zipWriter.close();
}
