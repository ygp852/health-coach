import type {
  ExtractDraftItem,
  LlmProviderPreset,
  LlmWeeklyReviewOutput,
  PublicSettings,
  RulebookItem,
  StructuredTip,
  WeeklyMetricsSnapshot,
  WorkoutRecord,
} from '../../shared/contracts.js';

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

async function request<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    credentials: 'same-origin',
    ...init,
    headers: {
      ...(init?.body instanceof FormData ? {} : { 'Content-Type': 'application/json' }),
      ...(init?.headers ?? {}),
    },
  });
  const data = (await res.json().catch(() => ({}))) as { error?: string } & T;
  if (!res.ok) {
    throw new ApiError(res.status, data.error ?? `请求失败 (${res.status})`);
  }
  return data;
}

export const api = {
  authStatus: () => request<{ authenticated: boolean; locked: boolean; lockRemainingSec: number }>('/api/auth/status'),
  login: (passcode: string) =>
    request<{ ok: boolean; settings: PublicSettings }>('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ passcode }),
    }),
  logout: () => request<{ ok: boolean }>('/api/auth/logout', { method: 'POST' }),

  getSettings: () => request<PublicSettings>('/api/settings'),
  updateProfile: (payload: {
    age?: number;
    sleepGoalHours?: number;
    onboardingCompleted?: boolean;
    themeMode?: 'paper' | 'watch';
  }) =>
    request<{ ok: boolean; settings: PublicSettings }>('/api/settings/profile', {
      method: 'PUT',
      body: JSON.stringify(payload),
    }),
  updateLlm: (payload: {
    slot: 'primary' | 'vision';
    usePrimary?: boolean;
    provider?: LlmProviderPreset;
    baseUrl?: string;
    model?: string;
    apiKey?: string;
    clearKey?: boolean;
  }) =>
    request<{ ok: boolean; settings: PublicSettings }>('/api/settings/llm', {
      method: 'PUT',
      body: JSON.stringify(payload),
    }),
  testLlm: (payload: {
    slot: 'primary' | 'vision';
    provider?: LlmProviderPreset;
    baseUrl?: string;
    model?: string;
    apiKey?: string;
  }) =>
    request<{ ok: boolean; message: string; settings: PublicSettings }>('/api/settings/llm/test', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  updatePasscode: (currentPasscode: string, newPasscode: string) =>
    request<{ ok: boolean; message: string }>('/api/settings/passcode', {
      method: 'PUT',
      body: JSON.stringify({ currentPasscode, newPasscode }),
    }),
  clearData: (confirmText: string, passcode: string) =>
    request<{ ok: boolean; message: string }>('/api/data/clear', {
      method: 'POST',
      body: JSON.stringify({ confirmText, passcode }),
    }),
  seedDemo: () => request<{ ok: boolean; daysLoaded: number; workoutsLoaded: number }>('/api/data/demo', { method: 'POST' }),

  getDashboard: (weekStart?: string) =>
    request<DashboardResponse>(weekStart ? `/api/dashboard?weekStart=${encodeURIComponent(weekStart)}` : '/api/dashboard'),
  getTrends: (days: 7 | 30) => request<TrendsResponse>(`/api/trends?days=${days}`),

  submitRpe: (workoutId: string, rpeScore: number | null, skipped = false) =>
    request<{ ok: boolean; workout: WorkoutRecord; snapshot: WeeklyMetricsSnapshot }>(`/api/workouts/${workoutId}/rpe`, {
      method: 'POST',
      body: JSON.stringify({ rpeScore, skipped }),
    }),
  saveTags: (date: string, tags: string[], note?: string) =>
    request<{ ok: boolean }>('/api/tags', {
      method: 'POST',
      body: JSON.stringify({ date, tags, note: note ?? null }),
    }),

  generateReview: (payload: {
    weekStart?: string;
    energyScore: number;
    weightKg?: number | null;
    strengthNote?: string | null;
    abnormalTags?: Record<string, string[]>;
    manualRuleChecks?: Record<string, boolean>;
  }) =>
    request<{ ok: boolean; review: StoredReviewDto; fallbackReason: string | null; rulebook: RulebookItem[] }>(
      '/api/reviews/generate',
      { method: 'POST', body: JSON.stringify(payload) },
    ),

  adoptTip: (weekStart: string, tip: StructuredTip) =>
    request<{ ok: boolean; item: RulebookItem; rulebook: RulebookItem[] }>('/api/rulebook/adopt', {
      method: 'POST',
      body: JSON.stringify({ weekStart, tip }),
    }),

  uploadXiaomiFile: (file: File, password?: string) => {
    const form = new FormData();
    form.append('file', file);
    if (password?.trim()) form.append('password', password.trim());
    return request<{ jobId: string; status: string }>('/api/imports/xiaomi', {
      method: 'POST',
      body: form,
    });
  },
  getImportJob: (jobId: string) => request<ImportJobDto>(`/api/imports/${jobId}`),

  extractInput: (payload: { text?: string; imagesBase64?: string[] }) =>
    request<{ drafts: ExtractDraftItem[]; warning?: string }>('/api/extract', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  confirmDrafts: (drafts: ExtractDraftItem[]) =>
    request<{ ok: boolean; savedCount: number; snapshot: WeeklyMetricsSnapshot }>('/api/extract/confirm', {
      method: 'POST',
      body: JSON.stringify({ drafts }),
    }),

  getChatMessages: () => request<{ messages: ChatMessageDto[] }>('/api/chat/messages'),
  sendChat: (payload: { message?: string; imagesBase64?: string[] }) =>
    request<{
      userMessage: ChatMessageDto;
      assistantMessage: ChatMessageDto;
      drafts?: ExtractDraftItem[];
      degraded?: boolean;
    }>('/api/chat', { method: 'POST', body: JSON.stringify(payload) }),
};
