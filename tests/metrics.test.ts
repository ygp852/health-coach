import { describe, expect, it } from 'vitest';
import {
  SOURCE_PRIORITY,
  type DailySleepRecord,
  type DailyVitalsRecord,
  type RulebookItem,
  type WorkoutRecord,
} from '../shared/contracts.js';
import {
  addDays,
  aggregateSleepSegments,
  computeWeeklySnapshot,
  computeWorkoutLoadAu,
  evaluateRulebookItem,
} from '../server/domain/metrics.js';

function buildSteadyHistory(endDate: string, days: number, overrides?: {
  rhr?: (date: string, idx: number) => number | null;
  sleepMin?: (date: string, idx: number) => number;
  deepMin?: (date: string, idx: number) => number | null;
  workoutAuPerDay?: (date: string, idx: number) => number;
}) {
  const sleeps: DailySleepRecord[] = [];
  const vitals: DailyVitalsRecord[] = [];
  const workouts: WorkoutRecord[] = [];
  const start = addDays(endDate, -(days - 1));

  for (let i = 0; i < days; i++) {
    const d = addDays(start, i);
    const totalMin = overrides?.sleepMin ? overrides.sleepMin(d, i) : 450; // 7.5h
    const deepMin = overrides?.deepMin ? overrides.deepMin(d, i) : 95;
    if (totalMin > 0) {
      sleeps.push({
        date: d,
        bedTime: `${d}T23:00:00`,
        wakeTime: `${addDays(d, 1)}T06:30:00`,
        totalMin,
        deepMin,
        lightMin: deepMin !== null ? totalMin - deepMin - 80 : null,
        remMin: deepMin !== null ? 80 : null,
        awakeMin: 10,
        napMin: 0,
        sourcePriority: SOURCE_PRIORITY.xiaomi_export,
      });
    }
    const rhrBpm = overrides?.rhr ? overrides.rhr(d, i) : 56;
    vitals.push({
      date: d,
      rhrBpm,
      hrvMs: null,
      steps: 8000,
      weightKg: null,
      strengthNote: null,
      isValidWearDay: true,
      sourcePriority: SOURCE_PRIORITY.xiaomi_export,
    });
    const au = overrides?.workoutAuPerDay ? overrides.workoutAuPerDay(d, i) : 150;
    if (au > 0) {
      // rpe 5 -> duration = au / 5
      workouts.push({
        id: `w-${d}`,
        date: d,
        category: 'strength',
        sportType: '力量训练',
        startTime: `${d}T18:00:00`,
        endTime: `${d}T18:45:00`,
        durationMin: au / 5,
        avgHr: 112,
        distanceM: null,
        calories: 260,
        rpeScore: 5,
        rpeIsEstimated: false,
        rpeSkipped: false,
        loadAu: au,
        note: null,
        sourcePriority: SOURCE_PRIORITY.xiaomi_export,
      });
    }
  }
  return { sleeps, vitals, workouts };
}

describe('科学计算引擎与 RULE-04/05/06/07 边界穷举 (FLOW-03, RISK-03, RISK-04)', () => {
  it('RULE-04: 跨零点 00:30 入睡归前一日、中断 <90 分钟合并、午睡独立不混主睡眠', () => {
    const res = aggregateSleepSegments(
      [
        // Day 2026-12-10 夜晚：凌晨 00:30 入睡，03:00 醒来 30 分钟后 03:30 续睡至 07:00
        {
          startIso: '2026-12-11T00:30:00',
          endIso: '2026-12-11T03:00:00',
          totalMin: 150,
          deepMin: 50,
          lightMin: 80,
          remMin: 20,
          awakeMin: 5,
        },
        {
          startIso: '2026-12-11T03:30:00',
          endIso: '2026-12-11T07:00:00',
          totalMin: 210,
          deepMin: 40,
          lightMin: 120,
          remMin: 50,
          awakeMin: 5,
        },
        // 次日午睡 60 分钟，不应混入夜间主睡眠
        {
          startIso: '2026-12-11T13:10:00',
          endIso: '2026-12-11T14:10:00',
          totalMin: 60,
          deepMin: 15,
          lightMin: 45,
          remMin: 0,
          awakeMin: 0,
        },
      ],
      SOURCE_PRIORITY.xiaomi_export,
    );

    expect(res).toHaveLength(1);
    expect(res[0].date).toBe('2026-12-10');
    expect(res[0].totalMin).toBe(360);
    expect(res[0].deepMin).toBe(90);
    expect(res[0].awakeMin).toBe(40); // 5 + 5 + 30min 中断
    expect(res[0].napMin).toBe(60);
  });

  it('F03 / R03-03: 双轨同量纲负荷分 AU（举铁 RPE 与有氧心率映射/默认估算）', () => {
    const strManual = computeWorkoutLoadAu({
      category: 'strength',
      sportType: '力量训练',
      durationMin: 55,
      avgHr: 110,
      rpeScore: 7,
      age: 34,
    });
    expect(strManual.loadAu).toBe(385);
    expect(strManual.rpeIsEstimated).toBe(false);

    const strEst = computeWorkoutLoadAu({
      category: 'strength',
      sportType: '自由训练',
      durationMin: 50,
      avgHr: 105,
      rpeScore: null,
      age: 34,
    });
    expect(strEst.loadAu).toBe(300); // 50 * 6
    expect(strEst.rpeIsEstimated).toBe(true);

    // age=34 -> maxHr=186; avgHr=140 -> 75.3% -> 6
    const hikeHr = computeWorkoutLoadAu({
      category: 'aerobic',
      sportType: '户外徒步',
      durationMin: 60,
      avgHr: 140,
      rpeScore: null,
      age: 34,
    });
    expect(hikeHr.loadAu).toBe(360);
    expect(hikeHr.rpeIsEstimated).toBe(false);

    const walkNoHr = computeWorkoutLoadAu({
      category: 'aerobic',
      sportType: '户外快走',
      durationMin: 45,
      avgHr: null,
      rpeScore: null,
      age: 34,
    });
    expect(walkNoHr.loadAu).toBe(180); // 45 * 4
    expect(walkNoHr.rpeIsEstimated).toBe(true);
  });

  it('RISK-03: 睡眠债 3.95h vs 4.0h、单日 +4.2 bpm 黄灯 vs 连续 2 日 +4.0 红灯无缝隙判定', () => {
    const weekStart = '2026-12-14';
    const weekEnd = '2026-12-20';

    // 场景 A: 睡眠债 3.95h (237 min) -> 严格按未舍入精确值判定为黄灯，绝不因舍入为 4.0 误判红灯
    const histYellowSleep = buildSteadyHistory(weekEnd, 35, {
      sleepMin: (d) => (d === '2026-12-15' ? 450 - 120 : d === '2026-12-16' ? 450 - 117 : 450),
    });
    const snapYS = computeWeeklySnapshot({
      ...histYellowSleep,
      tags: [],
      age: 34,
      sleepGoalHours: 7.5,
      weekStart,
      weekEnd,
    });
    expect(snapYS.statusLight).toBe('yellow');

    // 场景 B: 周末最新日 weekEnd 的单日 RHR +4.2 bpm (D-1 夜配对 D 晨)，D 晚因 D+1 未回流不回退双算 -> 仅 1 天黄灯绝非红灯
    const histWeekEndRhr = buildSteadyHistory(weekEnd, 36, {
      rhr: (d) => (d === '2026-12-20' ? 60.2 : 56),
    });
    const snapWeekEndRhr = computeWeeklySnapshot({
      ...histWeekEndRhr,
      tags: [],
      age: 34,
      sleepGoalHours: 7.5,
      weekStart,
      weekEnd,
    });
    expect(snapWeekEndRhr.maxRhrDriftBpm).toBe(4.2);
    expect(snapWeekEndRhr.consecutiveHighRhrDays).toBe(1);
    expect(snapWeekEndRhr.statusLight).toBe('yellow');

    // 场景 C: 连续 2 日 RHR +4.0 bpm -> 红灯
    const histConsecHighRhr = buildSteadyHistory(weekEnd, 36, {
      rhr: (d) => (d === '2026-12-17' || d === '2026-12-18' ? 60.0 : 56),
    });
    const snapConsecRhr = computeWeeklySnapshot({
      ...histConsecHighRhr,
      tags: [],
      age: 34,
      sleepGoalHours: 7.5,
      weekStart,
      weekEnd,
    });
    expect(snapConsecRhr.consecutiveHighRhrDays).toBe(2);
    expect(snapConsecRhr.statusLight).toBe('red');
  });

  it('RISK-03: ACWR 边界与 28 天总负荷为 0 除零防护 + 缺 RHR/深睡切精简模式', () => {
    const weekStart = '2026-12-14';
    const weekEnd = '2026-12-20';

    // 28 天 AU = 0 -> 不除零崩溃，标 zero_chronic_load + 黄灯
    const histZero = buildSteadyHistory(weekEnd, 35, { workoutAuPerDay: () => 0 });
    const snapZero = computeWeeklySnapshot({
      ...histZero,
      tags: [],
      age: 34,
      sleepGoalHours: 7.5,
      weekStart,
      weekEnd,
    });
    expect(snapZero.acwr).toBeNull();
    expect(snapZero.acwrStatus).toBe('zero_chronic_load');
    expect(snapZero.statusLight).toBe('yellow');

    // 10 天历史 (<14 / <21) -> 基线建立中 + 隐藏 ACWR
    const histShort = buildSteadyHistory(weekEnd, 10);
    const snapShort = computeWeeklySnapshot({
      ...histShort,
      tags: [],
      age: 34,
      sleepGoalHours: 7.5,
      weekStart,
      weekEnd,
    });
    expect(snapShort.mode).toBe('baseline_building');
    expect(snapShort.acwr).toBeNull();
    expect(snapShort.acwrStatus).toBe('insufficient_days');

    // 仅缺 RHR（仍有深睡）即切精简恢复模式，与 RULE-05 一致
    const histNoRhr = buildSteadyHistory(weekEnd, 35, { rhr: () => null });
    const snapNoRhr = computeWeeklySnapshot({
      ...histNoRhr,
      tags: [],
      age: 34,
      sleepGoalHours: 7.5,
      weekStart,
      weekEnd,
    });
    expect(snapNoRhr.mode).toBe('simplified');
    expect(snapNoRhr.statusLight).toBe('green');

    // 上午 09:10-10:50 徒步准确计入白天运动日，且冷启动前 3 周不污染高负荷周样本
    const histMorning = buildSteadyHistory(weekEnd, 35);
    histMorning.workouts = histMorning.workouts.map((w, idx) =>
      idx % 2 === 0 ? { ...w, startTime: `${w.date}T09:10:00`, endTime: `${w.date}T10:50:00` } : w,
    );
    const snapMorning = computeWeeklySnapshot({
      ...histMorning,
      tags: [],
      age: 34,
      sleepGoalHours: 7.5,
      weekStart,
      weekEnd,
    });
    const lateCmp = snapMorning.comparisons.find((c) => c.id === 'late_vs_day_workout');
    expect(lateCmp?.sampleB).toBeGreaterThanOrEqual(15);
    const weekCmp = snapMorning.comparisons.find((c) => c.id === 'high_vs_normal_week');
    expect(weekCmp?.sampleA).toBe(0); // 稳定训练不应因冷启动前 3 周被误算成高负荷周
  });

  it('RISK-04: 小样本 n<5 硬标 low_sample_clue + 个人规律本全路径状态机验证', () => {
    const weekStart = '2026-12-14';
    const weekEnd = '2026-12-20';
    const hist = buildSteadyHistory(weekEnd, 35);
    const snap = computeWeeklySnapshot({
      ...hist,
      tags: [],
      age: 34,
      sleepGoalHours: 7.5,
      weekStart,
      weekEnd,
    });
    // 所有运动在 18:45 结束，晚间运动样本为 0 (<5) -> low_sample_clue
    const lateCmp = snap.comparisons.find((c) => c.id === 'late_vs_day_workout');
    expect(lateCmp?.confidence).toBe('low_sample_clue');

    // 状态机路径 1: 未执行保持计数，连续 4 周自动 expired
    let rule: RulebookItem = {
      id: 'r1',
      createdWeek: '2026-11-09',
      title: '19:30前结束运动',
      actionText: '运动在 19:30 前结束',
      verifyType: 'workout_end_before',
      verifyParams: { beforeTime: '19:30' },
      targetMetric: 'recovery_improve',
      status: 'pending',
      passStreak: 1,
      failStreak: 0,
      idleWeeks: 0,
      lastCheckedWeek: null,
      lastCheckNote: null,
    };

    const lateWorkout: WorkoutRecord = {
      id: 'late-1',
      date: '2026-12-15',
      category: 'strength',
      sportType: '举铁',
      startTime: '2026-12-15T19:30:00',
      endTime: '2026-12-15T20:30:00',
      durationMin: 60,
      avgHr: 112,
      distanceM: null,
      calories: 300,
      rpeScore: 7,
      rpeIsEstimated: false,
      rpeSkipped: false,
      loadAu: 420,
      note: null,
      sourcePriority: SOURCE_PRIORITY.xiaomi_export,
    };

    for (let w = 0; w < 4; w++) {
      rule = evaluateRulebookItem({
        item: rule,
        currentWeek: { ...snap, weekStart: addDays('2026-11-16', w * 7) },
        prevWeekAbnormalDaysCount: 2,
        prevWeekAvgRhrDriftBpm: 2.0,
        weekWorkouts: [lateWorkout],
        weekSleeps: [],
      });
      expect(rule.passStreak).toBe(1); // 未执行不清零 passStreak
    }
    expect(rule.status).toBe('expired');

    // 状态机路径 2: 第 1 周达标 verifying_1 -> 第 2 周未达标重置 -> 连续 2 周达标 verified
    let r2: RulebookItem = {
      id: 'r2',
      createdWeek: '2026-11-01',
      title: '负荷控制在安全区',
      actionText: '周负荷 800-1200 AU',
      verifyType: 'weekly_au_range',
      verifyParams: { minAu: 800, maxAu: 1200 },
      targetMetric: 'recovery_improve',
      status: 'pending',
      passStreak: 0,
      failStreak: 0,
      idleWeeks: 0,
      lastCheckedWeek: null,
      lastCheckNote: null,
    };

    // 第 1 周执行且深睡改善 +12min -> verifying_1
    r2 = evaluateRulebookItem({
      item: r2,
      currentWeek: { ...snap, weekStart: '2026-11-09', weeklyTotalAu: 1050, avgDeepSleepDiffMin: 12 },
      prevWeekAbnormalDaysCount: 2,
      prevWeekAvgRhrDriftBpm: 2.0,
      weekWorkouts: [],
      weekSleeps: [],
    });
    expect(r2.status).toBe('verifying_1');
    expect(r2.passStreak).toBe(1);

    // 第 2 周执行但零改善 -> 重置 passStreak=0, failStreak=1
    r2 = evaluateRulebookItem({
      item: r2,
      currentWeek: { ...snap, weekStart: '2026-11-16', weeklyTotalAu: 1050, avgDeepSleepDiffMin: 0, abnormalDaysCount: 2, avgRhrDriftBpm: 1.0 },
      prevWeekAbnormalDaysCount: 2,
      prevWeekAvgRhrDriftBpm: 1.0,
      weekWorkouts: [],
      weekSleeps: [],
    });
    expect(r2.passStreak).toBe(0);
    expect(r2.failStreak).toBe(1);
    expect(r2.status).toBe('pending');

    // 再连续 2 周改善 -> verified
    r2 = evaluateRulebookItem({
      item: r2,
      currentWeek: { ...snap, weekStart: '2026-11-23', weeklyTotalAu: 1050, avgDeepSleepDiffMin: 15 },
      prevWeekAbnormalDaysCount: 2,
      prevWeekAvgRhrDriftBpm: 1.0,
      weekWorkouts: [],
      weekSleeps: [],
    });
    r2 = evaluateRulebookItem({
      item: r2,
      currentWeek: { ...snap, weekStart: '2026-11-30', weeklyTotalAu: 1050, avgDeepSleepDiffMin: 14 },
      prevWeekAbnormalDaysCount: 1,
      prevWeekAvgRhrDriftBpm: 0.5,
      weekWorkouts: [],
      weekSleeps: [],
    });
    expect(r2.status).toBe('verified');

    // 状态机路径 3: 加练锦囊绑定 load_recover，若 ACWR 仍 <0.8 即使睡眠极佳也不误判达标（连续 2 周迁 failed）
    let rLoad: RulebookItem = {
      id: 'r3',
      createdWeek: '2026-11-01',
      title: '温和加练回到黄金区',
      actionText: '周负荷 600-1100 AU',
      verifyType: 'weekly_au_range',
      verifyParams: { minAu: 600, maxAu: 1100 },
      targetMetric: 'load_recover',
      status: 'pending',
      passStreak: 0,
      failStreak: 0,
      idleWeeks: 0,
      lastCheckedWeek: null,
      lastCheckNote: null,
    };
    rLoad = evaluateRulebookItem({
      item: rLoad,
      currentWeek: { ...snap, weekStart: '2026-11-09', weeklyTotalAu: 700, acwr: 0.72, avgDeepSleepDiffMin: 25 },
      prevWeekAbnormalDaysCount: 0,
      prevWeekAvgRhrDriftBpm: 0,
      weekWorkouts: [],
      weekSleeps: [],
    });
    rLoad = evaluateRulebookItem({
      item: rLoad,
      currentWeek: { ...snap, weekStart: '2026-11-16', weeklyTotalAu: 700, acwr: 0.75, avgDeepSleepDiffMin: 25 },
      prevWeekAbnormalDaysCount: 0,
      prevWeekAvgRhrDriftBpm: 0,
      weekWorkouts: [],
      weekSleeps: [],
    });
    expect(rLoad.status).toBe('failed');
  });
});
