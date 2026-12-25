import type {
  CrossComparison,
  DailySleepRecord,
  DailyStatusSummary,
  DailyTagRecord,
  DailyVitalsRecord,
  LlmWeeklyReviewOutput,
  RulebookItem,
  StatusLight,
  StructuredTip,
  WeeklyMetricsSnapshot,
  WorkoutCategory,
  WorkoutRecord,
} from '../../shared/contracts.js';

// ============================================================================
// 日期与时间工具（统一按自然日 YYYY-MM-DD，避免时区漂移）
// ============================================================================

export function addDays(dateStr: string, delta: number): string {
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + delta));
  return dt.toISOString().slice(0, 10);
}

export function diffDays(startDate: string, endDate: string): number {
  const [y1, m1, d1] = startDate.split('-').map(Number);
  const [y2, m2, d2] = endDate.split('-').map(Number);
  return Math.round((Date.UTC(y2, m2 - 1, d2) - Date.UTC(y1, m1 - 1, d1)) / 86400000);
}

export function listDateRange(startDate: string, endDate: string): string[] {
  const out: string[] = [];
  const span = diffDays(startDate, endDate);
  for (let i = 0; i <= span; i++) {
    out.push(addDays(startDate, i));
  }
  return out;
}

/** 获取指定日期所在自然周（周一至周日） */
export function getIsoWeekBounds(dateStr: string): { weekStart: string; weekEnd: string } {
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  const day = dt.getUTCDay(); // 0=Sun, 1=Mon...
  const offsetToMon = day === 0 ? -6 : 1 - day;
  const weekStart = addDays(dateStr, offsetToMon);
  const weekEnd = addDays(weekStart, 6);
  return { weekStart, weekEnd };
}

/** 解析 ISO 或 HH:MM 时间为距离当日 00:00 的分钟数 */
export function parseTimeMinutes(isoOrHm: string | null): number | null {
  if (!isoOrHm) return null;
  const hmMatch = /^(\d{1,2}):(\d{2})/.exec(isoOrHm.trim());
  if (hmMatch) {
    return Number(hmMatch[1]) * 60 + Number(hmMatch[2]);
  }
  const tMatch = /T(\d{2}):(\d{2})/.exec(isoOrHm);
  if (tMatch) {
    return Number(tMatch[1]) * 60 + Number(tMatch[2]);
  }
  const spaceMatch = /\s(\d{2}):(\d{2})/.exec(isoOrHm);
  if (spaceMatch) {
    return Number(spaceMatch[1]) * 60 + Number(spaceMatch[2]);
  }
  return null;
}

/** 把入睡时间映射到相对中午 12:00 的连续分钟数，解决跨零点中位数问题 (e.g. 23:30->690, 00:30->750) */
export function bedTimeToMinutesFromNoon(isoOrHm: string | null): number | null {
  const mins = parseTimeMinutes(isoOrHm);
  if (mins === null) return null;
  return mins >= 720 ? mins - 720 : mins + 720;
}

export function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

export function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

export function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[mid];
  return (sorted[mid - 1] + sorted[mid]) / 2;
}

export function iqr(values: number[]): number | null {
  if (values.length < 4) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const q = (p: number) => {
    const idx = (sorted.length - 1) * p;
    const lo = Math.floor(idx);
    const hi = Math.ceil(idx);
    if (lo === hi) return sorted[lo];
    return sorted[lo] + (sorted[hi] - sorted[lo]) * (idx - lo);
  };
  return round1(q(0.75) - q(0.25));
}

// ============================================================================
// RULE-04 睡眠日归属闭合（18:00 至次日 18:00 窗；中断 <90min 合并；午睡独立）
// ============================================================================

export interface RawSleepSegment {
  startIso: string; // YYYY-MM-DDTHH:MM:SS
  endIso: string;
  totalMin: number;
  deepMin: number | null;
  lightMin: number | null;
  remMin: number | null;
  awakeMin: number | null;
}

export function assignSleepWindowDate(startIso: string): { sleepDate: string; isDaytimeNapCandidate: boolean } {
  const datePart = startIso.slice(0, 10);
  const mins = parseTimeMinutes(startIso) ?? 0;
  // 18:00..23:59 -> 当日 Day T 的睡眠窗
  if (mins >= 18 * 60) {
    return { sleepDate: datePart, isDaytimeNapCandidate: false };
  }
  // 00:00..17:59 -> 归属前一日 Day T 的睡眠窗（18:00 至次日 18:00）
  const prevDay = addDays(datePart, -1);
  // 白天 09:00..18:00 属于午睡候选窗
  const isDaytimeNapCandidate = mins >= 9 * 60 && mins < 18 * 60;
  return { sleepDate: prevDay, isDaytimeNapCandidate };
}

export function aggregateSleepSegments(
  segments: RawSleepSegment[],
  sourcePriority: number,
): DailySleepRecord[] {
  const byWindow = new Map<string, RawSleepSegment[]>();

  for (const seg of segments) {
    if (!seg.startIso || seg.totalMin <= 0) continue;
    const { sleepDate } = assignSleepWindowDate(seg.startIso);
    const list = byWindow.get(sleepDate) ?? [];
    list.push(seg);
    byWindow.set(sleepDate, list);
  }

  const results: DailySleepRecord[] = [];
  for (const [date, segs] of byWindow.entries()) {
    segs.sort((a, b) => a.startIso.localeCompare(b.startIso));

    const naps: RawSleepSegment[] = [];
    const mainCandidates: RawSleepSegment[] = [];

    for (const s of segs) {
      const mins = parseTimeMinutes(s.startIso) ?? 0;
      const isSameCalDayAfternoon = s.startIso.slice(0, 10) !== date && mins >= 9 * 60 && mins < 18 * 60;
      if (isSameCalDayAfternoon && s.totalMin < 180) {
        naps.push(s);
      } else {
        mainCandidates.push(s);
      }
    }

    // 合并间隔 < 90 分钟的夜间中断睡眠段
    const mergedClusters: Array<{
      startIso: string;
      endIso: string;
      totalMin: number;
      deepMin: number | null;
      lightMin: number | null;
      remMin: number | null;
      awakeMin: number | null;
    }> = [];

    for (const s of mainCandidates) {
      const prev = mergedClusters[mergedClusters.length - 1];
      if (prev) {
        const gapMin = (Date.parse(s.startIso) - Date.parse(prev.endIso)) / 60000;
        if (!Number.isNaN(gapMin) && gapMin >= 0 && gapMin < 90) {
          prev.endIso = s.endIso > prev.endIso ? s.endIso : prev.endIso;
          prev.totalMin += s.totalMin;
          prev.deepMin = prev.deepMin !== null || s.deepMin !== null ? (prev.deepMin ?? 0) + (s.deepMin ?? 0) : null;
          prev.lightMin = prev.lightMin !== null || s.lightMin !== null ? (prev.lightMin ?? 0) + (s.lightMin ?? 0) : null;
          prev.remMin = prev.remMin !== null || s.remMin !== null ? (prev.remMin ?? 0) + (s.remMin ?? 0) : null;
          prev.awakeMin = (prev.awakeMin ?? 0) + (s.awakeMin ?? 0) + Math.round(gapMin);
          continue;
        }
      }
      mergedClusters.push({ ...s });
    }

    // 取持续时间最长且 >= 180 分钟的一段作为主睡眠
    const qualified = mergedClusters.filter((c) => c.totalMin >= 180);
    qualified.sort((a, b) => b.totalMin - a.totalMin);
    const main = qualified[0];

    const napMin = naps.reduce((acc, n) => acc + n.totalMin, 0);
    if (main) {
      results.push({
        date,
        bedTime: main.startIso,
        wakeTime: main.endIso,
        totalMin: Math.round(main.totalMin),
        deepMin: main.deepMin !== null ? Math.round(main.deepMin) : null,
        lightMin: main.lightMin !== null ? Math.round(main.lightMin) : null,
        remMin: main.remMin !== null ? Math.round(main.remMin) : null,
        awakeMin: main.awakeMin !== null ? Math.round(main.awakeMin) : null,
        napMin: Math.round(napMin),
        sourcePriority,
      });
    }
  }

  return results.sort((a, b) => a.date.localeCompare(b.date));
}

// ============================================================================
// 双轨同量纲运动负荷 AU 计算 (F03 / R03-03)
// ============================================================================

export function classifySportCategory(sportType: string): WorkoutCategory {
  const s = sportType.toLowerCase();
  if (
    s.includes('力量') ||
    s.includes('举铁') ||
    s.includes('自由训练') ||
    s.includes('器械') ||
    s.includes('strength') ||
    s.includes('weight') ||
    s.includes('gym') ||
    s.includes('resistance') ||
    s.includes('练腿') ||
    s.includes('练背') ||
    s.includes('练胸')
  ) {
    return 'strength';
  }
  return 'aerobic';
}

export function computeWorkoutLoadAu(params: {
  category: WorkoutCategory;
  sportType: string;
  durationMin: number;
  avgHr: number | null;
  rpeScore: number | null;
  age: number;
}): { loadAu: number; effectiveIntensity: number; rpeIsEstimated: boolean } {
  const duration = Math.max(0, params.durationMin);
  if (params.category === 'strength') {
    if (params.rpeScore !== null && params.rpeScore >= 1 && params.rpeScore <= 10) {
      return {
        loadAu: round1(duration * params.rpeScore),
        effectiveIntensity: params.rpeScore,
        rpeIsEstimated: false,
      };
    }
    // 未填/跳过默认 6 分估算并标注
    return {
      loadAu: round1(duration * 6),
      effectiveIntensity: 6,
      rpeIsEstimated: true,
    };
  }

  // 有氧运动（快走 / 徒步 / 其他有氧）
  if (params.avgHr !== null && params.avgHr > 30) {
    const maxHr = Math.max(120, 220 - params.age);
    const ratio = params.avgHr / maxHr;
    let intensity = 3;
    if (ratio >= 0.9) intensity = 9;
    else if (ratio >= 0.8) intensity = 7.5;
    else if (ratio >= 0.7) intensity = 6;
    else if (ratio >= 0.6) intensity = 4.5;
    else intensity = 3;
    return {
      loadAu: round1(duration * intensity),
      effectiveIntensity: intensity,
      rpeIsEstimated: false,
    };
  }

  // 无心率估算：快走=4，徒步=5，其他有氧=5
  const s = params.sportType.toLowerCase();
  const fallback = s.includes('快走') || s.includes('健走') || s.includes('步行') || s.includes('walk') ? 4 : 5;
  return {
    loadAu: round1(duration * fallback),
    effectiveIntensity: fallback,
    rpeIsEstimated: true,
  };
}

// ============================================================================
// 核心周度与日度科学引擎 (F03 / RULE-04, RULE-05, RULE-06)
// ============================================================================

export interface EngineInput {
  sleeps: DailySleepRecord[];
  vitals: DailyVitalsRecord[];
  workouts: WorkoutRecord[];
  tags: DailyTagRecord[];
  age: number;
  sleepGoalHours: number;
  weekStart: string;
  weekEnd: string;
  isPartialWeek?: boolean;
}

export function computeWeeklySnapshot(input: EngineInput): WeeklyMetricsSnapshot {
  const sleepMap = new Map<string, DailySleepRecord>();
  for (const s of input.sleeps) sleepMap.set(s.date, s);

  const vitalMap = new Map<string, DailyVitalsRecord>();
  for (const v of input.vitals) vitalMap.set(v.date, v);

  const tagMap = new Map<string, DailyTagRecord>();
  for (const t of input.tags) tagMap.set(t.date, t);

  const workoutsByDate = new Map<string, WorkoutRecord[]>();
  for (const w of input.workouts) {
    const list = workoutsByDate.get(w.date) ?? [];
    list.push(w);
    workoutsByDate.set(w.date, list);
  }

  const isValidWear = (d: string): boolean => {
    const s = sleepMap.get(d);
    const v = vitalMap.get(d);
    if (s && s.totalMin > 0) return true;
    if (v && (v.isValidWearDay || v.rhrBpm !== null || (v.steps !== null && v.steps >= 100))) return true;
    return false;
  };

  /** 计算指定日期 T 之前 30 天 [T-30, T-1] 的个人滚动基线（严格排除当日 T） */
  const computeBaselineBefore = (refDate: string) => {
    const windowDates = listDateRange(addDays(refDate, -30), addDays(refDate, -1));
    const sleepTotals: number[] = [];
    const deepMins: number[] = [];
    const rhrs: number[] = [];
    const bedMins: number[] = [];
    let validWearDays = 0;

    for (const d of windowDates) {
      if (isValidWear(d)) validWearDays++;
      const s = sleepMap.get(d);
      if (s && s.totalMin > 0) {
        sleepTotals.push(s.totalMin);
        if (s.deepMin !== null) deepMins.push(s.deepMin);
        const bm = bedTimeToMinutesFromNoon(s.bedTime);
        if (bm !== null) bedMins.push(bm);
      }
      // Day T 夜间睡眠配对 Day T+1 晨间 RHR
      const nextV = vitalMap.get(addDays(d, 1));
      if (nextV && nextV.rhrBpm !== null) {
        rhrs.push(nextV.rhrBpm);
      }
    }

    return {
      validWearDays,
      totalSleepMedianMin: median(sleepTotals) !== null ? round1(median(sleepTotals)!) : null,
      totalSleepIqrMin: iqr(sleepTotals),
      deepSleepMedianMin: median(deepMins) !== null ? round1(median(deepMins)!) : null,
      deepSleepIqrMin: iqr(deepMins),
      rhrMedianBpm: median(rhrs) !== null ? round1(median(rhrs)!) : null,
      rhrIqrBpm: iqr(rhrs),
      bedTimeMedianMinFromNoon: median(bedMins) !== null ? round1(median(bedMins)!) : null,
    };
  };

  // 以复盘周结束日作为 30 天基线参考锚点（[weekEnd-30, weekEnd-1]）
  const weekBaseline = computeBaselineBefore(input.weekEnd);
  const hasAnyRhr = Array.from(vitalMap.values()).some((v) => v.rhrBpm !== null);
  const hasAnyDeep = Array.from(sleepMap.values()).some((s) => s.deepMin !== null);
  // RULE-05: 缺少 RHR 或深睡分期任一字段，切入精简恢复模式
  const simplifiedMode = !hasAnyRhr || !hasAnyDeep;

  let mode: 'full' | 'baseline_building' | 'simplified' = 'full';
  if (simplifiedMode) mode = 'simplified';
  else if (weekBaseline.validWearDays < 14) mode = 'baseline_building';

  const weekDates = listDateRange(input.weekStart, input.weekEnd);
  const days: DailyStatusSummary[] = [];
  const abnormalDays: string[] = [];

  let weeklyAerobicAu = 0;
  let weeklyStrengthAu = 0;
  let hasEstimatedStrengthRpe = false;
  let validSleepNights7 = 0;
  let sleepDebtMinSum = 0;
  const rhrDriftsWeek: number[] = [];
  const deepDiffsWeek: number[] = [];

  let currentHighRhrStreak = 0;
  let maxHighRhrStreak = 0;
  let anyYellowOrHighRhr = false;

  const sleepGoalMin = input.sleepGoalHours * 60;

  for (const d of weekDates) {
    const s = sleepMap.get(d);
    const vSame = vitalMap.get(d);
    // RULE-04: Day T 夜间睡眠严格只配对 Day T+1 晨间 RHR（绝不回退读 vSame 防单日 RHR 双算成连续 2 天）
    const vNext = vitalMap.get(addDays(d, 1));
    const rhrForNight = vNext?.rhrBpm ?? null;

    // 针对当日 T 的基线（严格排除当日 T）
    const dayBase = computeBaselineBefore(d);
    const baselineReady = dayBase.validWearDays >= 14;

    const rhrDrift =
      baselineReady && rhrForNight !== null && dayBase.rhrMedianBpm !== null
        ? round1(rhrForNight - dayBase.rhrMedianBpm)
        : null;

    if (rhrDrift !== null) {
      rhrDriftsWeek.push(rhrDrift);
      if (rhrDrift >= 2.5) anyYellowOrHighRhr = true;
      if (rhrDrift >= 4.0) {
        currentHighRhrStreak++;
        if (currentHighRhrStreak > maxHighRhrStreak) maxHighRhrStreak = currentHighRhrStreak;
      } else {
        currentHighRhrStreak = 0;
      }
    } else {
      currentHighRhrStreak = 0;
    }

    if (s && s.totalMin > 0) {
      validSleepNights7++;
      sleepDebtMinSum += Math.max(0, sleepGoalMin - s.totalMin);
      if (baselineReady && s.deepMin !== null && dayBase.deepSleepMedianMin !== null) {
        deepDiffsWeek.push(s.deepMin - dayBase.deepSleepMedianMin);
      }
    }

    const dayWorkouts = workoutsByDate.get(d) ?? [];
    let dayAero = 0;
    let dayStr = 0;
    for (const w of dayWorkouts) {
      const calc = computeWorkoutLoadAu({
        category: w.category,
        sportType: w.sportType,
        durationMin: w.durationMin,
        avgHr: w.avgHr,
        rpeScore: w.rpeScore,
        age: input.age,
      });
      if (w.category === 'strength') {
        dayStr += calc.loadAu;
        if (calc.rpeIsEstimated) hasEstimatedStrengthRpe = true;
      } else {
        dayAero += calc.loadAu;
      }
    }
    weeklyAerobicAu += dayAero;
    weeklyStrengthAu += dayStr;

    // RULE-05 单日恢复异常判定
    const abnormalReasons: string[] = [];
    if (s && s.totalMin > 0 && sleepGoalMin - s.totalMin >= 60) {
      abnormalReasons.push(`总睡眠较目标少 ${round1((sleepGoalMin - s.totalMin) / 60)} 小时`);
    }
    if (!simplifiedMode) {
      if (rhrDrift !== null && rhrDrift >= 2.5) {
        abnormalReasons.push(`静息心率漂移 +${rhrDrift} bpm`);
      }
      if (baselineReady && s?.deepMin !== null && s?.deepMin !== undefined && dayBase.deepSleepMedianMin !== null) {
        const deepDrop = dayBase.deepSleepMedianMin - s.deepMin;
        if (deepDrop >= 20) {
          abnormalReasons.push(`深睡较基线减少 ${Math.round(deepDrop)} 分钟`);
        }
      }
    } else if (baselineReady && s?.bedTime && dayBase.bedTimeMedianMinFromNoon !== null) {
      const bm = bedTimeToMinutesFromNoon(s.bedTime);
      if (bm !== null && bm - dayBase.bedTimeMedianMinFromNoon >= 60) {
        abnormalReasons.push(`入睡较基线推迟 ${Math.round(bm - dayBase.bedTimeMedianMinFromNoon)} 分钟`);
      }
    }

    const isAbnormal = abnormalReasons.length > 0;
    if (isAbnormal) abnormalDays.push(d);

    days.push({
      date: d,
      totalSleepMin: s?.totalMin ?? null,
      deepSleepMin: s?.deepMin ?? null,
      rhrBpm: rhrForNight,
      rhrDriftBpm: rhrDrift,
      aerobicAu: round1(dayAero),
      strengthAu: round1(dayStr),
      totalAu: round1(dayAero + dayStr),
      isAbnormal,
      abnormalReasons,
      tags: tagMap.get(d)?.tags ?? [],
      weightKg: vSame?.weightKg ?? null,
      strengthNote: vSame?.strengthNote ?? null,
      hrvMs: vSame?.hrvMs ?? null,
      isValidWearDay: isValidWear(d),
    });
  }

  // 计算 28 天窗口 [weekEnd-27, weekEnd] 与前 7 天环比
  const dates28 = listDateRange(addDays(input.weekEnd, -27), input.weekEnd);
  let acwrValidDays28 = 0;
  let totalAu28 = 0;
  for (const d of dates28) {
    if (isValidWear(d)) acwrValidDays28++;
    for (const w of workoutsByDate.get(d) ?? []) {
      const calc = computeWorkoutLoadAu({
        category: w.category,
        sportType: w.sportType,
        durationMin: w.durationMin,
        avgHr: w.avgHr,
        rpeScore: w.rpeScore,
        age: input.age,
      });
      totalAu28 += calc.loadAu;
    }
  }

  const prevWeekDates = listDateRange(addDays(input.weekStart, -7), addDays(input.weekStart, -1));
  let prevWeekTotalAu = 0;
  for (const d of prevWeekDates) {
    for (const w of workoutsByDate.get(d) ?? []) {
      const calc = computeWorkoutLoadAu({
        category: w.category,
        sportType: w.sportType,
        durationMin: w.durationMin,
        avgHr: w.avgHr,
        rpeScore: w.rpeScore,
        age: input.age,
      });
      prevWeekTotalAu += calc.loadAu;
    }
  }

  const weeklyTotalAu = round1(weeklyAerobicAu + weeklyStrengthAu);
  prevWeekTotalAu = round1(prevWeekTotalAu);
  const weeklyAuChangePct =
    prevWeekTotalAu > 0 ? round1(((weeklyTotalAu - prevWeekTotalAu) / prevWeekTotalAu) * 100) : null;

  let acwr: number | null = null;
  let acwrRaw: number | null = null;
  let acwrStatus: 'normal' | 'insufficient_days' | 'zero_chronic_load' = 'normal';
  if (acwrValidDays28 < 21) {
    acwrStatus = 'insufficient_days';
  } else if (totalAu28 <= 0) {
    acwrStatus = 'zero_chronic_load';
  } else {
    // 按 28 天窗口内实际有效佩戴日归一化周均负荷（满 28 天完全等价于 totalAu28 / 4，21-27 天避免缺失日拉低分母误报过载）
    acwrRaw = weeklyTotalAu / ((totalAu28 / acwrValidDays28) * 7);
    acwr = round2(acwrRaw);
  }

  // 7 天睡眠债（有效夜 < 4 则标数据不足；判定用未舍入精确值防止 3.95 舍入误判红灯）
  const sleepDebtHoursRaw = validSleepNights7 >= 4 ? sleepDebtMinSum / 60 : null;
  const sleepDebtHours = sleepDebtHoursRaw !== null ? round1(sleepDebtHoursRaw) : null;
  const avgRhrDriftBpm =
    rhrDriftsWeek.length > 0
      ? round1(rhrDriftsWeek.reduce((a, b) => a + b, 0) / rhrDriftsWeek.length)
      : null;
  const maxRhrDriftBpm = rhrDriftsWeek.length > 0 ? Math.max(...rhrDriftsWeek) : null;
  const avgDeepSleepDiffMin =
    deepDiffsWeek.length > 0
      ? round1(deepDiffsWeek.reduce((a, b) => a + b, 0) / deepDiffsWeek.length)
      : null;

  // RULE-05 周度红/黄/绿恢复灯无缝隙半开区间最差项一票预警（使用未舍入精确值判定）
  let statusLight: StatusLight = 'green';
  const statusReasons: string[] = [];

  const isRedAcwr = acwrRaw !== null && acwrRaw > 1.5;
  const isRedRhr = maxHighRhrStreak >= 2;
  const isRedSleep = sleepDebtHoursRaw !== null && sleepDebtHoursRaw >= 4.0;

  const isYellowAcwr =
    acwrStatus === 'zero_chronic_load' ||
    (acwrRaw !== null && ((acwrRaw > 1.3 && acwrRaw <= 1.5) || acwrRaw < 0.8));
  const isYellowRhr = !isRedRhr && anyYellowOrHighRhr;
  const isYellowSleep = sleepDebtHoursRaw !== null && sleepDebtHoursRaw >= 2.0 && sleepDebtHoursRaw < 4.0;

  if (isRedAcwr || isRedRhr || isRedSleep) {
    statusLight = 'red';
    if (isRedAcwr) statusReasons.push(`周负荷比 ACWR=${acwr} 超过 1.5 过载红线`);
    if (isRedRhr) statusReasons.push(`静息心率连续 ${maxHighRhrStreak} 天漂移 ≥ +4.0 bpm`);
    if (isRedSleep) statusReasons.push(`7 天睡眠债累积 ${sleepDebtHours} 小时（≥ 4.0h 红线）`);
  } else if (isYellowAcwr || isYellowRhr || isYellowSleep) {
    statusLight = 'yellow';
    if (acwrStatus === 'zero_chronic_load') statusReasons.push('近 28 天无有效运动负荷（训练停滞）');
    else if (acwr !== null && acwr > 1.3) statusReasons.push(`周负荷比 ACWR=${acwr} 处于 (1.3, 1.5] 警戒区`);
    else if (acwr !== null && acwr < 0.8) statusReasons.push(`周负荷比 ACWR=${acwr} 低于 0.8（训练偏少）`);
    if (isYellowRhr) statusReasons.push(`本周出现静息心率漂移峰值 +${maxRhrDriftBpm} bpm`);
    if (isYellowSleep) statusReasons.push(`7 天睡眠债 ${sleepDebtHours} 小时处于 [2.0, 4.0) 警戒区`);
  } else {
    statusLight = 'green';
    if (mode === 'baseline_building') {
      statusReasons.push(`部分指标基线建立中（已积累 ${weekBaseline.validWearDays}/14 天）`);
    } else if (mode === 'simplified') {
      statusReasons.push('精简恢复模式：当前可用指标处于安全区');
    } else {
      statusReasons.push('运动负荷与睡眠恢复均处于黄金平衡区');
    }
  }

  // 三组交叉滞后对比（取截至 weekEnd 的全量历史，强制执行 RULE-06 样本门禁）
  const comparisons = computeCrossComparisons({
    sleeps: input.sleeps,
    vitals: input.vitals,
    workouts: input.workouts,
    age: input.age,
    upToDate: input.weekEnd,
    baseRhr: weekBaseline.rhrMedianBpm,
  });

  return {
    weekStart: input.weekStart,
    weekEnd: input.weekEnd,
    isPartialWeek: Boolean(input.isPartialWeek),
    statusLight,
    statusReasons,
    mode,
    baselineValidDays: weekBaseline.validWearDays,
    acwrValidDays28,
    validSleepNights7,
    baseline: {
      totalSleepMedianMin: weekBaseline.totalSleepMedianMin,
      totalSleepIqrMin: weekBaseline.totalSleepIqrMin,
      deepSleepMedianMin: weekBaseline.deepSleepMedianMin,
      deepSleepIqrMin: weekBaseline.deepSleepIqrMin,
      rhrMedianBpm: weekBaseline.rhrMedianBpm,
      rhrIqrBpm: weekBaseline.rhrIqrBpm,
      bedTimeMedianMinFromNoon: weekBaseline.bedTimeMedianMinFromNoon,
    },
    weeklyAerobicAu: round1(weeklyAerobicAu),
    weeklyStrengthAu: round1(weeklyStrengthAu),
    weeklyTotalAu,
    prevWeekTotalAu,
    weeklyAuChangePct,
    acwr,
    acwrStatus,
    sleepDebtHours,
    avgRhrDriftBpm,
    maxRhrDriftBpm,
    consecutiveHighRhrDays: maxHighRhrStreak,
    abnormalDays,
    abnormalDaysCount: abnormalDays.length,
    hasEstimatedStrengthRpe,
    avgDeepSleepDiffMin,
    comparisons,
    days,
  };
}

function meanOrNull(arr: number[]): number | null {
  if (arr.length === 0) return null;
  return arr.reduce((a, b) => a + b, 0) / arr.length;
}

function diffMean(a: number[], b: number[]): number | null {
  const ma = meanOrNull(a);
  const mb = meanOrNull(b);
  if (ma === null || mb === null) return null;
  return round1(ma - mb);
}

function computeCrossComparisons(params: {
  sleeps: DailySleepRecord[];
  vitals: DailyVitalsRecord[];
  workouts: WorkoutRecord[];
  age: number;
  upToDate: string;
  baseRhr: number | null;
}): CrossComparison[] {
  const sleepMap = new Map(params.sleeps.filter((s) => s.date <= params.upToDate).map((s) => [s.date, s]));
  const vitalMap = new Map(params.vitals.filter((v) => v.date <= addDays(params.upToDate, 1)).map((v) => [v.date, v]));
  const workoutsByDate = new Map<string, WorkoutRecord[]>();
  for (const w of params.workouts) {
    if (w.date > params.upToDate) continue;
    const list = workoutsByDate.get(w.date) ?? [];
    list.push(w);
    workoutsByDate.set(w.date, list);
  }

  const allDates = Array.from(sleepMap.keys()).sort();

  // 1) 晚间运动日 (<3h 距入睡) vs 白天运动日 (>=3h 距入睡，排除无运动休息日)
  const lateTotal: number[] = [];
  const lateDeep: number[] = [];
  const lateRhr: number[] = [];
  const dayTotal: number[] = [];
  const dayDeep: number[] = [];
  const dayRhr: number[] = [];
  let lateCount = 0;
  let dayCount = 0;

  // 2) 举铁/混合日 vs 纯有氧日
  const strTotal: number[] = [];
  const strDeep: number[] = [];
  const strRhr: number[] = [];
  const aeroTotal: number[] = [];
  const aeroDeep: number[] = [];
  const aeroRhr: number[] = [];
  let strCount = 0;
  let aeroCount = 0;

  for (const d of allDates) {
    const s = sleepMap.get(d);
    if (!s || s.totalMin <= 0) continue;
    const ws = workoutsByDate.get(d) ?? [];
    const nextRhr = vitalMap.get(addDays(d, 1))?.rhrBpm ?? null;
    const rhrDrift = nextRhr !== null && params.baseRhr !== null ? nextRhr - params.baseRhr : null;

    if (ws.length > 0) {
      // 晚间 vs 白天：运动结束用当日 00:00 起的绝对分钟（0..1439），入睡凌晨 00:00..11:59 视为次日 (+1440)
      const rawBedMin = parseTimeMinutes(s.bedTime);
      const bedFromMidnight = rawBedMin === null ? null : rawBedMin < 12 * 60 ? rawBedMin + 1440 : rawBedMin;
      let latestEndFromMidnight: number | null = null;
      for (const w of ws) {
        const em = parseTimeMinutes(w.endTime);
        if (em !== null && (latestEndFromMidnight === null || em > latestEndFromMidnight)) {
          latestEndFromMidnight = em;
        }
      }
      if (bedFromMidnight !== null && latestEndFromMidnight !== null) {
        const gapMin = bedFromMidnight - latestEndFromMidnight;
        if (gapMin >= 0 && gapMin < 180) {
          lateCount++;
          lateTotal.push(s.totalMin);
          if (s.deepMin !== null) lateDeep.push(s.deepMin);
          if (rhrDrift !== null) lateRhr.push(rhrDrift);
        } else if (gapMin >= 180) {
          dayCount++;
          dayTotal.push(s.totalMin);
          if (s.deepMin !== null) dayDeep.push(s.deepMin);
          if (rhrDrift !== null) dayRhr.push(rhrDrift);
        }
      }

      // 举铁/混合日 vs 纯有氧日
      const hasStrength = ws.some((w) => w.category === 'strength');
      if (hasStrength) {
        strCount++;
        strTotal.push(s.totalMin);
        if (s.deepMin !== null) strDeep.push(s.deepMin);
        if (rhrDrift !== null) strRhr.push(rhrDrift);
      } else {
        aeroCount++;
        aeroTotal.push(s.totalMin);
        if (s.deepMin !== null) aeroDeep.push(s.deepMin);
        if (rhrDrift !== null) aeroRhr.push(rhrDrift);
      }
    }
  }

  // 3) 高负荷周 (ACWR > 1.3) vs 常规周 (0.8..1.3)
  const weekStarts = Array.from(new Set(allDates.map((d) => getIsoWeekBounds(d).weekStart))).sort();
  const hiWTotal: number[] = [];
  const hiWDeep: number[] = [];
  const hiWRhr: number[] = [];
  const normWTotal: number[] = [];
  const normWDeep: number[] = [];
  const normWRhr: number[] = [];
  let hiWeeks = 0;
  let normWeeks = 0;

  for (const wsStart of weekStarts) {
    const wsEnd = addDays(wsStart, 6);
    if (wsEnd > params.upToDate) continue;
    const d28 = listDateRange(addDays(wsEnd, -27), wsEnd);
    let valid28 = 0;
    let au28 = 0;
    let au7 = 0;
    for (const d of d28) {
      const ds = sleepMap.get(d);
      const dv = vitalMap.get(d);
      if ((ds && ds.totalMin > 0) || (dv && (dv.isValidWearDay || dv.rhrBpm !== null || (dv.steps !== null && dv.steps >= 100)))) {
        valid28++;
      }
      for (const w of workoutsByDate.get(d) ?? []) {
        const load = computeWorkoutLoadAu({
          category: w.category,
          sportType: w.sportType,
          durationMin: w.durationMin,
          avgHr: w.avgHr,
          rpeScore: w.rpeScore,
          age: params.age,
        }).loadAu;
        au28 += load;
        if (d >= wsStart) au7 += load;
      }
    }
    // RULE-04: 必须满足 28 天 >= 21 个有效佩戴日，并按有效佩戴日归一化周均负荷防止缺失周虚报过载
    if (valid28 < 21 || au28 <= 0) continue;
    const wAcwr = au7 / ((au28 / valid28) * 7);
    const wDates = listDateRange(wsStart, wsEnd);
    const tList: number[] = [];
    const dpList: number[] = [];
    const rList: number[] = [];
    for (const d of wDates) {
      const s = sleepMap.get(d);
      if (s && s.totalMin > 0) {
        tList.push(s.totalMin);
        if (s.deepMin !== null) dpList.push(s.deepMin);
      }
      const nextRhr = vitalMap.get(addDays(d, 1))?.rhrBpm ?? null;
      if (nextRhr !== null && params.baseRhr !== null) rList.push(nextRhr - params.baseRhr);
    }
    if (wAcwr > 1.3) {
      hiWeeks++;
      const mt = meanOrNull(tList);
      const md = meanOrNull(dpList);
      const mr = meanOrNull(rList);
      if (mt !== null) hiWTotal.push(mt);
      if (md !== null) hiWDeep.push(md);
      if (mr !== null) hiWRhr.push(mr);
    } else if (wAcwr >= 0.8 && wAcwr <= 1.3) {
      normWeeks++;
      const mt = meanOrNull(tList);
      const md = meanOrNull(dpList);
      const mr = meanOrNull(rList);
      if (mt !== null) normWTotal.push(mt);
      if (md !== null) normWDeep.push(md);
      if (mr !== null) normWRhr.push(mr);
    }
  }

  const lateConf: 'high' | 'low_sample_clue' = lateCount >= 5 && dayCount >= 5 ? 'high' : 'low_sample_clue';
  const strConf: 'high' | 'low_sample_clue' = strCount >= 5 && aeroCount >= 5 ? 'high' : 'low_sample_clue';
  const weekConf: 'high' | 'low_sample_clue' = hiWeeks >= 3 && normWeeks >= 3 ? 'high' : 'low_sample_clue';

  const lateDeepDiff = diffMean(lateDeep, dayDeep);
  const strDeepDiff = diffMean(strDeep, aeroDeep);
  const weekDeepDiff = diffMean(hiWDeep, normWDeep);

  return [
    {
      id: 'late_vs_day_workout',
      title: '晚间运动 vs 白天运动',
      unit: 'days',
      sampleA: lateCount,
      sampleB: dayCount,
      labelA: '睡前3小时内运动',
      labelB: '白天运动',
      confidence: lateConf,
      totalSleepDiffMin: diffMean(lateTotal, dayTotal),
      deepSleepDiffMin: lateDeepDiff,
      rhrDriftDiffBpm: diffMean(lateRhr, dayRhr),
      summary:
        lateCount > 0 && dayCount > 0
          ? `晚间运动(${lateCount}天)对比白天运动(${dayCount}天)：深睡差 ${lateDeepDiff ?? 0} 分钟${lateConf === 'low_sample_clue' ? '（初步线索，样本不足5天）' : ''}`
          : '暂无足够带精确起止时间的晚间/白天运动对照样本',
    },
    {
      id: 'strength_vs_aerobic_vs_rest',
      title: '举铁/混合日 vs 纯有氧日',
      unit: 'days',
      sampleA: strCount,
      sampleB: aeroCount,
      labelA: '举铁/混合日',
      labelB: '纯快走/徒步日',
      confidence: strConf,
      totalSleepDiffMin: diffMean(strTotal, aeroTotal),
      deepSleepDiffMin: strDeepDiff,
      rhrDriftDiffBpm: diffMean(strRhr, aeroRhr),
      summary:
        strCount > 0 && aeroCount > 0
          ? `举铁/混合日(${strCount}天)对比纯有氧日(${aeroCount}天)：深睡差 ${strDeepDiff ?? 0} 分钟${strConf === 'low_sample_clue' ? '（初步线索，样本不足5天）' : ''}`
          : '暂无足够的举铁与纯有氧对照样本',
    },
    {
      id: 'high_vs_normal_week',
      title: '高负荷周 vs 常规周',
      unit: 'weeks',
      sampleA: hiWeeks,
      sampleB: normWeeks,
      labelA: '高负荷周(ACWR>1.3)',
      labelB: '常规周(0.8-1.3)',
      confidence: weekConf,
      totalSleepDiffMin: diffMean(hiWTotal, normWTotal),
      deepSleepDiffMin: weekDeepDiff,
      rhrDriftDiffBpm: diffMean(hiWRhr, normWRhr),
      summary:
        hiWeeks > 0 && normWeeks > 0
          ? `高负荷周(${hiWeeks}周)对比常规周(${normWeeks}周)：深睡差 ${weekDeepDiff ?? 0} 分钟${weekConf === 'low_sample_clue' ? '（初步线索，样本不足3周）' : ''}`
          : '尚需积累更多高负荷周与常规周数据后再对比',
    },
  ];
}

// ============================================================================
// RULE-07 个人规律本状态机与执行事实自动核验
// ============================================================================

export interface RulebookEvalInput {
  item: RulebookItem;
  currentWeek: WeeklyMetricsSnapshot;
  prevWeekAbnormalDaysCount: number | null;
  prevWeekAvgRhrDriftBpm: number | null;
  weekWorkouts: WorkoutRecord[];
  weekSleeps: DailySleepRecord[];
  manualExecuted?: boolean | null;
}

export function evaluateRulebookItem(input: RulebookEvalInput): RulebookItem {
  const { item, currentWeek } = input;
  if (item.status === 'verified' || item.status === 'failed' || item.status === 'expired') {
    return item;
  }
  if (item.lastCheckedWeek === currentWeek.weekStart) {
    return item;
  }

  // 1. 核验本周是否真实执行
  let executed: boolean | null = null;
  let execReason = '';

  if (item.verifyType === 'workout_end_before') {
    const beforeTime = String(item.verifyParams.beforeTime ?? '19:30');
    const limitMin = parseTimeMinutes(beforeTime) ?? 19 * 60 + 30;
    const withEnd = input.weekWorkouts.filter((w) => parseTimeMinutes(w.endTime) !== null);
    if (withEnd.length === 0) {
      executed = false;
      execReason = '本周无带精确结束时间的运动记录，记为未执行';
    } else {
      const okCount = withEnd.filter((w) => (parseTimeMinutes(w.endTime) ?? 9999) <= limitMin).length;
      const ratio = okCount / withEnd.length;
      executed = ratio >= 0.8;
      execReason = executed
        ? `本周 ${okCount}/${withEnd.length} 次运动在 ${beforeTime} 前结束（≥80%）`
        : `仅 ${okCount}/${withEnd.length} 次运动早于 ${beforeTime}，未达到执行标准`;
    }
  } else if (item.verifyType === 'weekly_au_range') {
    const minAu = Number(item.verifyParams.minAu ?? 0);
    const maxAu = Number(item.verifyParams.maxAu ?? 99999);
    executed = currentWeek.weeklyTotalAu >= minAu && currentWeek.weeklyTotalAu <= maxAu;
    execReason = executed
      ? `本周总负荷 ${currentWeek.weeklyTotalAu} AU 落入目标区间 [${minAu}, ${maxAu}]`
      : `本周总负荷 ${currentWeek.weeklyTotalAu} AU 未落入 [${minAu}, ${maxAu}]`;
  } else if (item.verifyType === 'sleep_start_before') {
    const beforeTime = String(item.verifyParams.beforeTime ?? '23:30');
    const limitFromNoon = bedTimeToMinutesFromNoon(beforeTime) ?? 690;
    const okNights = input.weekSleeps.filter((s) => {
      const bm = bedTimeToMinutesFromNoon(s.bedTime);
      return bm !== null && bm <= limitFromNoon;
    }).length;
    executed = okNights >= 5;
    execReason = executed
      ? `本周 ${okNights}/7 晚早于 ${beforeTime} 入睡`
      : `本周仅 ${okNights}/7 晚早于 ${beforeTime} 入睡（需 ≥5 晚）`;
  } else {
    // manual_confirm
    if (input.manualExecuted === undefined || input.manualExecuted === null) {
      return {
        ...item,
        lastCheckNote: '等待手动确认上周是否做到',
      };
    }
    executed = input.manualExecuted;
    execReason = executed ? '用户确认上周已执行' : '用户确认上周未执行';
  }

  // 未执行：保持 passStreak / failStreak 不变，满 4 周自动归档 expired
  if (!executed) {
    const idleWeeks = item.idleWeeks + 1;
    return {
      ...item,
      idleWeeks,
      status: idleWeeks >= 4 ? 'expired' : item.status,
      lastCheckedWeek: currentWeek.weekStart,
      lastCheckNote: idleWeeks >= 4 ? `${execReason}；已连续 4 周未执行，自动归档` : `未执行（${execReason}），计数保留`,
    };
  }

  // 2. 已执行：核验绑定的目标改善指标（杜绝无关指标假阳性）
  let improved = false;
  let metricReason = '';

  if (item.targetMetric === 'load_recover') {
    improved =
      currentWeek.acwr !== null &&
      currentWeek.acwr >= 0.8 &&
      currentWeek.acwr <= 1.3 &&
      currentWeek.statusLight !== 'red';
    metricReason = improved
      ? `本周 ACWR=${currentWeek.acwr} 回到 [0.8, 1.3] 黄金区且无红灯`
      : `本周 ACWR=${currentWeek.acwr ?? '不足'} 或触发红灯，未达加练目标`;
  } else {
    // recovery_improve: 深睡较基线提升 >= 10min OR 异常天数减少 >= 1 天 OR 周均 RHR 漂移回落 >= 1.0 且 < +2.5
    const deepImproved = currentWeek.avgDeepSleepDiffMin !== null && currentWeek.avgDeepSleepDiffMin >= 10;
    const abnormalImproved =
      input.prevWeekAbnormalDaysCount !== null &&
      input.prevWeekAbnormalDaysCount - currentWeek.abnormalDaysCount >= 1;
    const rhrImproved =
      input.prevWeekAvgRhrDriftBpm !== null &&
      currentWeek.avgRhrDriftBpm !== null &&
      input.prevWeekAvgRhrDriftBpm - currentWeek.avgRhrDriftBpm >= 1.0 &&
      currentWeek.avgRhrDriftBpm < 2.5;

    improved = deepImproved || abnormalImproved || rhrImproved;
    const hits: string[] = [];
    if (deepImproved) hits.push(`深睡较基线 +${currentWeek.avgDeepSleepDiffMin}min`);
    if (abnormalImproved) hits.push(`异常天数由 ${input.prevWeekAbnormalDaysCount} 降至 ${currentWeek.abnormalDaysCount} 天`);
    if (rhrImproved) hits.push(`周均 RHR 漂移回落至 ${currentWeek.avgRhrDriftBpm} bpm`);
    metricReason = improved ? `指标改善：${hits.join('；')}` : '已执行但绑定恢复指标本周未达改善门槛';
  }

  if (improved) {
    const passStreak = item.passStreak + 1;
    const nextStatus = passStreak >= 2 ? 'verified' : 'verifying_1';
    return {
      ...item,
      passStreak,
      failStreak: 0,
      idleWeeks: 0,
      status: nextStatus,
      lastCheckedWeek: currentWeek.weekStart,
      lastCheckNote: `${execReason}；${metricReason}`,
    };
  }

  const failStreak = item.failStreak + 1;
  const nextStatus = failStreak >= 2 ? 'failed' : 'pending';
  return {
    ...item,
    passStreak: 0,
    failStreak,
    idleWeeks: 0,
    status: nextStatus,
    lastCheckedWeek: currentWeek.weekStart,
    lastCheckNote: `${execReason}；${metricReason}`,
  };
}

// ============================================================================
// 确定性规则周报兜底生成器（RULE-08：未配 Key / 超时 / 报错自动降级）
// ============================================================================

export function buildRuleFallbackReview(snapshot: WeeklyMetricsSnapshot): LlmWeeklyReviewOutput {
  const lightLabel =
    snapshot.statusLight === 'red' ? '红灯过载' : snapshot.statusLight === 'yellow' ? '黄灯警戒' : '绿灯良好';
  const acwrText =
    snapshot.acwr !== null
      ? `本周急慢性负荷比 ACWR 为 ${snapshot.acwr}`
      : snapshot.acwrStatus === 'zero_chronic_load'
        ? '近 28 天无有效运动负荷'
        : `本周总负荷 ${snapshot.weeklyTotalAu} AU（28 天基线仍在积累中）`;

  const summarySentences: string[] = [
    `本周（${snapshot.weekStart} 至 ${snapshot.weekEnd}）恢复状态为「${lightLabel}」：${snapshot.statusReasons.join('；')}。`,
    `${acwrText}，其中有氧负荷 ${snapshot.weeklyAerobicAu} AU、举铁负荷 ${snapshot.weeklyStrengthAu} AU${snapshot.hasEstimatedStrengthRpe ? '（含未补体感估算）' : ''}。`,
    `本周共出现 ${snapshot.abnormalDaysCount} 个恢复异常日${snapshot.sleepDebtHours !== null ? `，7 天睡眠债 ${snapshot.sleepDebtHours} 小时` : ''}。`,
  ];

  const suspects: LlmWeeklyReviewOutput['suspects'] = [];
  for (const c of snapshot.comparisons) {
    if (c.sampleA > 0 && c.sampleB > 0) {
      suspects.push({
        title: c.title,
        detail: c.summary,
        confidence: c.confidence,
      });
    }
  }
  if (suspects.length === 0) {
    suspects.push({
      title: '持续积累个人对照样本',
      detail: `当前已积累 ${snapshot.baselineValidDays} 天基线数据，继续保持手环佩戴与举铁 1 秒体感补录即可解锁更精准的交叉归因。`,
      confidence: 'low_sample_clue',
    });
  }

  const tips: StructuredTip[] = [];
  if (snapshot.acwr !== null && snapshot.acwr > 1.3) {
    const targetMax = Math.max(200, Math.round(snapshot.weeklyTotalAu * 0.85));
    const targetMin = Math.round(targetMax * 0.7);
    tips.push({
      title: '下周总负荷回调至安全区',
      triggerCondition: `本周 ACWR 达到 ${snapshot.acwr}（高于 1.3 黄金区上限）`,
      nextWeekAction: `把周中一次高强度徒步或长距离快走降为 40 分钟轻松走，将下周总负荷控制在 ${targetMin}–${targetMax} AU 之间。`,
      expectedIndicator: '下周异常天数减少且 ACWR 回到 0.8–1.3 区间',
      sampleNote: `本周负荷 ${snapshot.weeklyTotalAu} AU`,
      verifyType: 'weekly_au_range',
      verifyParams: { minAu: targetMin, maxAu: targetMax },
      targetMetric: 'recovery_improve',
    });
  } else if ((snapshot.acwr !== null && snapshot.acwr < 0.8) || snapshot.acwrStatus === 'zero_chronic_load') {
    const targetMin = Math.max(400, Math.round(snapshot.weeklyTotalAu * 1.25));
    const targetMax = Math.round(targetMin * 1.45);
    tips.push({
      title: '下周温和加量回到黄金进度',
      triggerCondition: snapshot.acwr !== null ? `本周 ACWR=${snapshot.acwr} 低于 0.8` : '近期运动量偏低',
      nextWeekAction: `安排 2 次 45 分钟户外快走 + 2 次中等强度举铁，把下周负荷稳步拉升到 ${targetMin}–${targetMax} AU。`,
      expectedIndicator: '下周 ACWR 回到 0.8–1.3 且不触发红灯',
      sampleNote: `当前负荷 ${snapshot.weeklyTotalAu} AU`,
      verifyType: 'weekly_au_range',
      verifyParams: { minAu: targetMin, maxAu: targetMax },
      targetMetric: 'load_recover',
    });
  }

  if (snapshot.sleepDebtHours !== null && snapshot.sleepDebtHours >= 2.0) {
    tips.push({
      title: '把入睡时间提前到 23:30 前',
      triggerCondition: `近 7 天累积睡眠债 ${snapshot.sleepDebtHours} 小时`,
      nextWeekAction: '下周至少 5 晚在 23:30 前躺下关灯，优先清偿睡眠债再考虑加举铁重量。',
      expectedIndicator: '下周深睡回升或恢复异常天数减少',
      sampleNote: `有效睡眠 ${snapshot.validSleepNights7}/7 夜`,
      verifyType: 'sleep_start_before',
      verifyParams: { beforeTime: '23:30' },
      targetMetric: 'recovery_improve',
    });
  }

  if (tips.length === 0) {
    tips.push({
      title: '保持晚间运动在 19:30 前结束',
      triggerCondition: '当前负荷与恢复整体处于平衡状态',
      nextWeekAction: '继续维持当前快走、徒步与举铁节奏，尽量让 80% 以上训练在 19:30 前结束以保护深睡。',
      expectedIndicator: '深睡时长稳定在个人基线以上、RHR 保持稳定',
      sampleNote: `基线有效 ${snapshot.baselineValidDays} 天`,
      verifyType: 'workout_end_before',
      verifyParams: { beforeTime: '19:30' },
      targetMetric: 'recovery_improve',
    });
  }

  return {
    summarySentences,
    suspects: suspects.slice(0, 2),
    tips: tips.slice(0, 2),
  };
}
