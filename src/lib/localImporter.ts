import { BlobReader, BlobWriter, TextWriter, Uint8ArrayReader, ZipReader, ZipWriter } from '@zip.js/zip.js';
import Papa from 'papaparse';
import {
  SOURCE_PRIORITY,
  type DailySleepRecord,
  type DailyVitalsRecord,
  type ImportSummary,
  type WorkoutRecord,
} from '../../shared/contracts.js';
import {
  aggregateSleepSegments,
  classifySportCategory,
  type RawSleepSegment,
} from '../../server/domain/metrics.js';
import type { LocalHealthStore } from './localDb.js';

const MAX_IMPORT_BYTES = 200 * 1024 * 1024;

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
    const cn = new Date(dt.getTime() + 8 * 3600 * 1000);
    return cn.toISOString().slice(0, 19);
  }
  const s = String(val).trim();
  if (/^\d{10,13}$/.test(s)) return toIsoDateTime(Number(s));
  if (/^\d{4}-\d{2}-\d{2}[T\s]\d{2}:\d{2}/.test(s)) return s.replace(' ', 'T').slice(0, 19);
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return `${s}T00:00:00`;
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
  return raw > 1000 ? raw / 60 : raw;
}

function ingestRow(row: Record<string, unknown>, batch: ParsedBatch): void {
  const key = String(row.Key ?? row.key ?? row.type ?? '').toLowerCase();
  const valueObj = parseMaybeJson(row.Value ?? row.value);
  const src = valueObj ? { ...row, ...valueObj } : row;

  const hasSleep =
    key.includes('sleep') ||
    src.total_duration !== undefined ||
    src.sleep_deep_duration !== undefined ||
    src.total_min !== undefined ||
    src.totalMin !== undefined ||
    src.deep_min !== undefined ||
    src.deepMin !== undefined ||
    src.bedtime !== undefined ||
    src.bed_time !== undefined;

  if (hasSleep) {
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
        batch.rawSleepSegments.push({ startIso, endIso, totalMin, deepMin, lightMin, remMin, awakeMin });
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

  const hasWorkout =
    key.includes('sport') ||
    key.includes('workout') ||
    src.sport_type !== undefined ||
    src.sportType !== undefined ||
    src.category !== undefined ||
    (src.duration_min !== undefined && (src.avg_hr !== undefined || src.calories !== undefined));

  if (hasWorkout) {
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
        src.category === 'strength' || src.category === 'aerobic' ? src.category : classifySportCategory(sportRaw);
      const rpe = toNum(src.rpe_score ?? src.rpeScore);
      batch.workouts.push({
        id: globalThis.crypto.randomUUID(),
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

  const date = toDateOnly(src.date ?? src.Time ?? src.time ?? src.timestamp);
  const rhr = toNum(
    key.includes('resting')
      ? (src.bpm ?? src.avg_rhr ?? src.rhr ?? src.rhr_bpm)
      : (src.rhr_bpm ?? src.rhrBpm ?? src.resting_heart_rate ?? src.avg_rhr),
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

function parseJson(text: string, batch: ParsedBatch): void {
  const parsed = JSON.parse(text) as unknown;
  if (Array.isArray(parsed)) {
    for (const item of parsed) {
      if (item && typeof item === 'object') ingestRow(item as Record<string, unknown>, batch);
    }
    return;
  }
  if (parsed && typeof parsed === 'object') {
    const obj = parsed as Record<string, unknown>;
    let hitNested = false;
    for (const k of ['sleeps', 'sleep', 'vitals', 'heart_rate', 'rhr', 'workouts', 'sports', 'records', 'data']) {
      const arr = obj[k];
      if (Array.isArray(arr)) {
        hitNested = true;
        for (const item of arr) {
          if (item && typeof item === 'object') ingestRow(item as Record<string, unknown>, batch);
        }
      }
    }
    if (!hitNested) ingestRow(obj, batch);
  }
}

function parseCsv(text: string, batch: ParsedBatch): void {
  const parsed = Papa.parse<Record<string, unknown>>(text, {
    header: true,
    skipEmptyLines: true,
    dynamicTyping: true,
  });
  for (const row of parsed.data) {
    if (row && typeof row === 'object') ingestRow(row, batch);
  }
}

export async function importXiaomiFileLocal(params: {
  store: LocalHealthStore;
  file: File;
  password?: string;
  onProgress?: (pct: number) => void;
}): Promise<ImportSummary> {
  const { store, file, password, onProgress } = params;
  if (file.size > MAX_IMPORT_BYTES) {
    throw new Error('文件大小超过 200MB 上限，请分批上传解压后的 CSV/JSON 文件');
  }
  const lower = file.name.toLowerCase();
  if (!lower.endsWith('.zip') && !lower.endsWith('.json') && !lower.endsWith('.csv')) {
    throw new Error('不支持的文件格式，请上传小米官网导出的 .zip、.json 或 .csv 文件');
  }

  const bytes = new Uint8Array(await file.arrayBuffer());
  const batch: ParsedBatch = { sleeps: [], rawSleepSegments: [], vitals: [], workouts: [] };
  onProgress?.(20);

  if (lower.endsWith('.zip')) {
    let reader: ZipReader<Uint8ArrayReader> | null = null;
    try {
      reader = new ZipReader(new Uint8ArrayReader(bytes));
      const entries = await reader.getEntries();
      const dataEntries = entries.filter(
        (e) => !e.directory && (e.filename.toLowerCase().endsWith('.csv') || e.filename.toLowerCase().endsWith('.json')),
      );
      if (dataEntries.length === 0) {
        throw new Error('压缩包中未找到 .csv 或 .json 数据文件，请确认上传的是小米运动健康导出包');
      }
      let idx = 0;
      for (const entry of dataEntries) {
        if (entry.directory || !('getData' in entry) || typeof entry.getData !== 'function') continue;
        try {
          const text = await entry.getData(new TextWriter(), password ? { password } : undefined);
          if (entry.filename.toLowerCase().endsWith('.json')) parseJson(text, batch);
          else parseCsv(text, batch);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (msg.toLowerCase().includes('password') || msg.toLowerCase().includes('invalid') || msg.toLowerCase().includes('encrypt')) {
            throw new Error('解压密码不正确或压缩包已加密，请核对小米邮件中的解压密码后重试');
          }
          throw new Error(`压缩包文件 ${entry.filename} 解析失败：${msg}`);
        }
        idx++;
        onProgress?.(20 + Math.round((idx / dataEntries.length) * 55));
      }
    } catch (err) {
      if (err instanceof Error && (err.message.includes('解压密码') || err.message.includes('压缩包'))) throw err;
      throw new Error('ZIP 文件损坏或无法读取，请重新下载小米导出包或改用截图补录');
    } finally {
      if (reader) await reader.close().catch(() => undefined);
    }
  } else {
    const text = new TextDecoder('utf-8').decode(bytes);
    try {
      if (lower.endsWith('.json')) parseJson(text, batch);
      else parseCsv(text, batch);
    } catch {
      throw new Error('文件内容损坏，无法解析为有效 JSON/CSV');
    }
    onProgress?.(70);
  }

  if (batch.rawSleepSegments.length > 0) {
    batch.sleeps.push(...aggregateSleepSegments(batch.rawSleepSegments, SOURCE_PRIORITY.xiaomi_export));
  }

  if (batch.sleeps.length === 0 && batch.workouts.length === 0 && batch.vitals.length === 0) {
    throw new Error('未识别到有效的睡眠、心率或运动字段，未写入本地数据；您可改用截图或一句话补录');
  }

  const age = Number((await store.getSetting('age')) ?? 34);
  const touchedDates = new Set<string>();
  const addedDates = new Set<string>();
  let mergedDuplicates = 0;

  for (const s of batch.sleeps) {
    touchedDates.add(s.date);
    const r = await store.upsertSleep(s);
    if (r.inserted) addedDates.add(s.date);
    if (r.merged) mergedDuplicates++;
  }
  for (const v of batch.vitals) {
    touchedDates.add(v.date);
    const r = await store.upsertVitals(v);
    if (r.inserted) addedDates.add(v.date);
    if (r.merged) mergedDuplicates++;
  }
  for (const w of batch.workouts) {
    touchedDates.add(w.date);
    const r = await store.upsertWorkout(w, age);
    if (r.inserted) addedDates.add(w.date);
    if (r.merged) mergedDuplicates++;
  }
  await store.touchDataVersion();
  onProgress?.(100);

  const sleepDays = new Set(batch.sleeps.map((s) => s.date));
  const rhrDays = new Set(batch.vitals.filter((v) => v.rhrBpm !== null).map((v) => v.date));
  const hasDeepAny = batch.sleeps.some((s) => s.deepMin !== null);
  const withHr = batch.workouts.filter((w) => w.avgHr !== null).length;
  const strengthCount = batch.workouts.filter((w) => w.category === 'strength').length;

  const missingFieldWarnings: string[] = [];
  if (sleepDays.size === 0) missingFieldWarnings.push('本次导入未含睡眠数据');
  if (!hasDeepAny && sleepDays.size > 0) missingFieldWarnings.push('未含深睡分期字段，将按精简模式评估');
  if (rhrDays.size === 0) missingFieldWarnings.push('未含静息心率（RHR）字段，将按精简模式评估');

  return {
    addedDays: addedDates.size,
    mergedDuplicates,
    totalDaysCovered: touchedDates.size,
    validSleepDays: sleepDays.size,
    validRhrDays: rhrDays.size,
    workoutsTotal: batch.workouts.length,
    workoutsWithHrRatio: batch.workouts.length > 0 ? Math.round((withHr / batch.workouts.length) * 100) / 100 : 0,
    strengthWorkoutsCount: strengthCount,
    missingFieldWarnings,
  };
}

export async function exportLocalZipBlob(store: LocalHealthStore): Promise<Blob> {
  const [sleeps, vitals, workouts, tags, reviews, rulebook, chatMessages] = await Promise.all([
    store.db.daily_sleep.orderBy('date').toArray(),
    store.db.daily_vitals.orderBy('date').toArray(),
    store.db.workouts.orderBy('date').toArray(),
    store.db.daily_tags.orderBy('date').toArray(),
    store.db.weekly_reviews.orderBy('weekStart').toArray(),
    store.db.rulebook_items.toArray(),
    store.db.chat_messages.orderBy('createdAt').toArray(),
  ]);

  const bundle = {
    exportedAt: new Date().toISOString(),
    profile: {
      age: Number((await store.getSetting('age')) ?? 34),
      sleepGoalHours: Number((await store.getSetting('sleep_goal_hours')) ?? 7.5),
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
  await addText(
    'daily_tags.csv',
    Papa.unparse(tags.map((t) => ({ date: t.date, tags: t.tags.join('|'), note: t.note ?? '' }))),
  );

  return zipWriter.close();
}
