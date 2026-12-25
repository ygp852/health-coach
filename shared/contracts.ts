import { z } from 'zod';

// ============================================================================
// 基础枚举与数据来源优先级 (RULE-02)
// ============================================================================

export const SOURCE_PRIORITY = {
  screenshot_text: 10,
  xiaomi_cloud: 20,
  xiaomi_export: 30,
  user_manual: 40,
} as const;

export type SourceType = keyof typeof SOURCE_PRIORITY;

export const WorkoutCategorySchema = z.enum(['strength', 'aerobic']);
export type WorkoutCategory = z.infer<typeof WorkoutCategorySchema>;

export const StatusLightSchema = z.enum(['green', 'yellow', 'red']);
export type StatusLight = z.infer<typeof StatusLightSchema>;

export const VerifyTypeSchema = z.enum([
  'workout_end_before',
  'weekly_au_range',
  'sleep_start_before',
  'manual_confirm',
]);
export type VerifyType = z.infer<typeof VerifyTypeSchema>;

export const TargetMetricSchema = z.enum(['recovery_improve', 'load_recover']);
export type TargetMetric = z.infer<typeof TargetMetricSchema>;

export const RulebookStatusSchema = z.enum([
  'pending',
  'verifying_1',
  'verified',
  'failed',
  'expired',
]);
export type RulebookStatus = z.infer<typeof RulebookStatusSchema>;

export const EXTERNAL_TAGS = [
  '加班熬夜',
  '下午喝咖啡',
  '晚间饮酒',
  '情绪压力',
  '肌肉极度酸痛',
  '都没有',
] as const;

export const RPE_OPTIONS = [
  { score: 3, label: '轻松' },
  { score: 5, label: '适中' },
  { score: 7, label: '很吃力' },
  { score: 9, label: '力竭' },
] as const;

// ============================================================================
// 日常健康实体
// ============================================================================

export const DailySleepRecordSchema = z.object({
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  bedTime: z.string().nullable(),
  wakeTime: z.string().nullable(),
  totalMin: z.number().nonnegative(),
  deepMin: z.number().nonnegative().nullable(),
  lightMin: z.number().nonnegative().nullable(),
  remMin: z.number().nonnegative().nullable(),
  awakeMin: z.number().nonnegative().nullable(),
  napMin: z.number().nonnegative().default(0),
  sourcePriority: z.number().int().default(SOURCE_PRIORITY.xiaomi_export),
});
export type DailySleepRecord = z.infer<typeof DailySleepRecordSchema>;

export const DailyVitalsRecordSchema = z.object({
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  rhrBpm: z.number().positive().nullable(),
  hrvMs: z.number().positive().nullable(),
  steps: z.number().nonnegative().nullable(),
  weightKg: z.number().positive().nullable(),
  strengthNote: z.string().nullable(),
  isValidWearDay: z.boolean(),
  sourcePriority: z.number().int().default(SOURCE_PRIORITY.xiaomi_export),
});
export type DailyVitalsRecord = z.infer<typeof DailyVitalsRecordSchema>;

export const WorkoutRecordSchema = z.object({
  id: z.string(),
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  category: WorkoutCategorySchema,
  sportType: z.string(),
  startTime: z.string().nullable(),
  endTime: z.string().nullable(),
  durationMin: z.number().positive(),
  avgHr: z.number().positive().nullable(),
  distanceM: z.number().nonnegative().nullable(),
  calories: z.number().nonnegative().nullable(),
  rpeScore: z.number().min(1).max(10).nullable(),
  rpeIsEstimated: z.boolean(),
  rpeSkipped: z.boolean().default(false),
  loadAu: z.number().nonnegative(),
  note: z.string().nullable().default(null),
  sourcePriority: z.number().int().default(SOURCE_PRIORITY.xiaomi_export),
});
export type WorkoutRecord = z.infer<typeof WorkoutRecordSchema>;

export const DailyTagRecordSchema = z.object({
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  tags: z.array(z.string()),
  note: z.string().nullable(),
});
export type DailyTagRecord = z.infer<typeof DailyTagRecordSchema>;

// ============================================================================
// 科学引擎输出快照 (F03 · 零幻觉脱敏输入给 LLM)
// ============================================================================

export const CrossComparisonSchema = z.object({
  id: z.enum(['late_vs_day_workout', 'strength_vs_aerobic_vs_rest', 'high_vs_normal_week']),
  title: z.string(),
  unit: z.enum(['days', 'weeks']),
  sampleA: z.number().int().nonnegative(),
  sampleB: z.number().int().nonnegative(),
  labelA: z.string(),
  labelB: z.string(),
  confidence: z.enum(['high', 'low_sample_clue']),
  totalSleepDiffMin: z.number().nullable(),
  deepSleepDiffMin: z.number().nullable(),
  rhrDriftDiffBpm: z.number().nullable(),
  summary: z.string(),
});
export type CrossComparison = z.infer<typeof CrossComparisonSchema>;

export const DailyStatusSummarySchema = z.object({
  date: z.string(),
  totalSleepMin: z.number().nullable(),
  deepSleepMin: z.number().nullable(),
  rhrBpm: z.number().nullable(),
  rhrDriftBpm: z.number().nullable(),
  aerobicAu: z.number(),
  strengthAu: z.number(),
  totalAu: z.number(),
  isAbnormal: z.boolean(),
  abnormalReasons: z.array(z.string()),
  tags: z.array(z.string()),
  weightKg: z.number().nullable(),
  strengthNote: z.string().nullable(),
  hrvMs: z.number().nullable(),
  isValidWearDay: z.boolean(),
});
export type DailyStatusSummary = z.infer<typeof DailyStatusSummarySchema>;

export const WeeklyMetricsSnapshotSchema = z.object({
  weekStart: z.string(),
  weekEnd: z.string(),
  isPartialWeek: z.boolean(),
  statusLight: StatusLightSchema,
  statusReasons: z.array(z.string()),
  mode: z.enum(['full', 'baseline_building', 'simplified']),
  baselineValidDays: z.number().int(),
  acwrValidDays28: z.number().int(),
  validSleepNights7: z.number().int(),
  baseline: z.object({
    totalSleepMedianMin: z.number().nullable(),
    totalSleepIqrMin: z.number().nullable(),
    deepSleepMedianMin: z.number().nullable(),
    deepSleepIqrMin: z.number().nullable(),
    rhrMedianBpm: z.number().nullable(),
    rhrIqrBpm: z.number().nullable(),
    bedTimeMedianMinFromNoon: z.number().nullable(),
  }),
  weeklyAerobicAu: z.number(),
  weeklyStrengthAu: z.number(),
  weeklyTotalAu: z.number(),
  prevWeekTotalAu: z.number(),
  weeklyAuChangePct: z.number().nullable(),
  acwr: z.number().nullable(),
  acwrStatus: z.enum(['normal', 'insufficient_days', 'zero_chronic_load']),
  sleepDebtHours: z.number().nullable(),
  avgRhrDriftBpm: z.number().nullable(),
  maxRhrDriftBpm: z.number().nullable(),
  consecutiveHighRhrDays: z.number().int(),
  abnormalDays: z.array(z.string()),
  abnormalDaysCount: z.number().int(),
  hasEstimatedStrengthRpe: z.boolean(),
  avgDeepSleepDiffMin: z.number().nullable(),
  comparisons: z.array(CrossComparisonSchema),
  days: z.array(DailyStatusSummarySchema),
});
export type WeeklyMetricsSnapshot = z.infer<typeof WeeklyMetricsSnapshotSchema>;

// ============================================================================
// 大模型周复盘结构化契约与个人规律本 (F04 / RULE-07)
// ============================================================================

export const StructuredTipSchema = z.object({
  title: z.string().min(2).max(60),
  triggerCondition: z.string().min(2).max(200),
  nextWeekAction: z.string().min(2).max(240),
  expectedIndicator: z.string().min(2).max(160),
  sampleNote: z.string().min(2).max(80),
  verifyType: VerifyTypeSchema,
  verifyParams: z.object({
    beforeTime: z.string().regex(/^\d{2}:\d{2}$/).optional(),
    minAu: z.number().nonnegative().optional(),
    maxAu: z.number().nonnegative().optional(),
    prompt: z.string().optional(),
  }),
  targetMetric: TargetMetricSchema,
});
export type StructuredTip = z.infer<typeof StructuredTipSchema>;

export const LlmWeeklyReviewOutputSchema = z.object({
  summarySentences: z.array(z.string().min(4)).min(1).max(4),
  suspects: z.array(
    z.object({
      title: z.string().min(2),
      detail: z.string().min(4),
      confidence: z.enum(['high', 'low_sample_clue']),
    }),
  ).max(3),
  tips: z.array(StructuredTipSchema).min(1).max(2),
});
export type LlmWeeklyReviewOutput = z.infer<typeof LlmWeeklyReviewOutputSchema>;

export const RulebookItemSchema = z.object({
  id: z.string(),
  createdWeek: z.string(),
  title: z.string(),
  actionText: z.string(),
  verifyType: VerifyTypeSchema,
  verifyParams: z.record(z.string(), z.unknown()),
  targetMetric: TargetMetricSchema,
  status: RulebookStatusSchema,
  passStreak: z.number().int().nonnegative(),
  failStreak: z.number().int().nonnegative(),
  idleWeeks: z.number().int().nonnegative(),
  lastCheckedWeek: z.string().nullable(),
  lastCheckNote: z.string().nullable(),
});
export type RulebookItem = z.infer<typeof RulebookItemSchema>;

// ============================================================================
// 多模态抽取确认卡片 (F02 / R02-02 & F05 / R05-02 共享管道)
// ============================================================================

export const ExtractDraftItemSchema = z.object({
  kind: z.enum(['workout', 'sleep', 'tag', 'vitals']),
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  title: z.string(),
  hasExactTime: z.boolean().default(false),
  note: z.string().nullable().default(null),
  workout: z.object({
    category: WorkoutCategorySchema,
    sportType: z.string(),
    durationMin: z.number().positive(),
    rpeScore: z.number().min(1).max(10).nullable(),
    startTime: z.string().nullable().optional(),
    endTime: z.string().nullable().optional(),
    avgHr: z.number().positive().nullable().optional(),
    distanceM: z.number().nonnegative().nullable().optional(),
    calories: z.number().nonnegative().nullable().optional(),
  }).optional(),
  sleep: z.object({
    totalMin: z.number().positive(),
    deepMin: z.number().nonnegative().nullable().optional(),
    bedTime: z.string().nullable().optional(),
    wakeTime: z.string().nullable().optional(),
  }).optional(),
  tag: z.object({
    tags: z.array(z.string()),
    note: z.string().nullable().optional(),
  }).optional(),
  vitals: z.object({
    rhrBpm: z.number().positive().nullable().optional(),
    weightKg: z.number().positive().nullable().optional(),
    strengthNote: z.string().nullable().optional(),
  }).optional(),
});
export type ExtractDraftItem = z.infer<typeof ExtractDraftItemSchema>;

// ============================================================================
// 导入回执与凭据脱敏状态
// ============================================================================

export const ImportSummarySchema = z.object({
  addedDays: z.number().int(),
  mergedDuplicates: z.number().int(),
  totalDaysCovered: z.number().int(),
  validSleepDays: z.number().int(),
  validRhrDays: z.number().int(),
  workoutsTotal: z.number().int(),
  workoutsWithHrRatio: z.number(),
  strengthWorkoutsCount: z.number().int(),
  missingFieldWarnings: z.array(z.string()),
});
export type ImportSummary = z.infer<typeof ImportSummarySchema>;

export const LlmProviderPresetSchema = z.enum([
  'deepseek',
  'qwen',
  'doubao',
  'custom',
]);
export type LlmProviderPreset = z.infer<typeof LlmProviderPresetSchema>;

export const PublicSettingsSchema = z.object({
  onboardingCompleted: z.boolean(),
  age: z.number().int().min(12).max(100),
  sleepGoalHours: z.number().min(6).max(10),
  themeMode: z.enum(['paper', 'watch']).default('paper'),
  llmPrimary: z.object({
    configured: z.boolean(),
    provider: LlmProviderPresetSchema,
    baseUrl: z.string(),
    model: z.string(),
    maskedKey: z.string().nullable(),
    lastTestOk: z.boolean().nullable(),
  }),
  llmVision: z.object({
    configured: z.boolean(),
    usePrimary: z.boolean(),
    provider: LlmProviderPresetSchema,
    baseUrl: z.string(),
    model: z.string(),
    maskedKey: z.string().nullable(),
    lastTestOk: z.boolean().nullable(),
  }),
});
export type PublicSettings = z.infer<typeof PublicSettingsSchema>;
