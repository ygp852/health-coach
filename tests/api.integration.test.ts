import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ZipReader, Uint8ArrayReader, TextWriter } from '@zip.js/zip.js';
import type { LlmWeeklyReviewOutput } from '../shared/contracts.js';
import { createApp } from '../server/app.js';
import { HealthDatabase } from '../server/db.js';
import { addDays, buildRuleFallbackReview } from '../server/domain/metrics.js';
import { createZipBuffer } from '../server/importer.js';
import { sanitizeForLlm, type LlmGateway } from '../server/llm.js';

const tempDirs: string[] = [];

function makeTempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hc-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

async function loginAndGetCookie(app: ReturnType<typeof createApp>, passcode = 'health2026'): Promise<string> {
  const res = await app.request('/api/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ passcode }),
  });
  expect(res.status).toBe(200);
  const setCookie = res.headers.get('set-cookie') ?? '';
  const match = /hc_session=([^;]+)/.exec(setCookie);
  expect(match).not.toBeNull();
  return `hc_session=${match![1]}`;
}

function buildXiaomiDataset(days: number, endDate = '2026-12-20') {
  const start = addDays(endDate, -(days - 1));
  const sleeps = [];
  const vitals = [];
  const workouts = [];
  for (let i = 0; i < days; i++) {
    const d = addDays(start, i);
    const isStr = i % 3 === 0;
    sleeps.push({
      date: d,
      bed_time: `${d}T23:15:00`,
      wake_time: `${addDays(d, 1)}T06:45:00`,
      total_duration: isStr ? 390 : 455,
      sleep_deep_duration: isStr ? 75 : 102,
      sleep_light_duration: 210,
      sleep_rem_duration: 85,
      sleep_awake_duration: 15,
    });
    vitals.push({
      date: d,
      rhr_bpm: isStr ? 59.5 : 56.0,
      steps: isStr ? 7200 : 10500,
    });
    if (isStr) {
      workouts.push({
        date: d,
        sport_type: '力量训练',
        start_time: `${d}T19:10:00`,
        end_time: `${d}T20:05:00`,
        duration_min: 55,
        avg_hr: 112,
        calories: 320,
      });
    } else if (i % 2 === 0) {
      workouts.push({
        date: d,
        sport_type: '户外徒步',
        start_time: `${d}T09:00:00`,
        end_time: `${d}T10:20:00`,
        duration_min: 80,
        avg_hr: 132,
        distance_m: 6800,
        calories: 480,
      });
    }
  }
  return { sleeps, vitals, workouts };
}

describe('端到端 HTTP 集成与安全防错验收 (SMOKE-02, FLOW-01~07, RISK-01/02/05/06/07)', () => {
  it('SMOKE-02 + FLOW-01 + RISK-01: 鉴权全接口 401、引导落库、全局 5 次错锁 15 分钟与重置逃生口', async () => {
    const dir = makeTempDir();
    const db = new HealthDatabase({ dataDir: dir, initPasscode: 'pass1234' });
    const app = createApp({ db });

    // 探活 200
    const health = await app.request('/api/health');
    expect(health.status).toBe(200);
    expect(await health.json()).toEqual({ status: 'ok', db: 'ready' });

    // 主密钥 0600 落盘
    const masterStat = fs.statSync(path.join(dir, '.master.key'));
    expect(masterStat.mode & 0o777).toBe(0o600);

    // 未登录直闯受保护端点全部 401
    for (const [method, url] of [
      ['GET', '/api/dashboard'],
      ['GET', '/api/trends?days=30'],
      ['GET', '/api/settings'],
      ['GET', '/api/chat/messages'],
      ['GET', '/api/data/export'],
      ['POST', '/api/reviews/generate'],
      ['POST', '/api/data/clear'],
    ] as const) {
      const r = await app.request(url, { method });
      expect(r.status).toBe(401);
    }

    // 全局连错 5 次锁定 15 分钟，即使伪造 X-Forwarded-For 依然 429 锁定
    for (let i = 1; i <= 4; i++) {
      const bad = await app.request('/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': `10.0.0.${i}` },
        body: JSON.stringify({ passcode: 'wrong' }),
      });
      expect(bad.status).toBe(401);
    }
    const fifth = await app.request('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '10.0.0.99' },
      body: JSON.stringify({ passcode: 'wrong' }),
    });
    expect(fifth.status).toBe(429);

    const sixthCorrect = await app.request('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '10.0.0.100' },
      body: JSON.stringify({ passcode: 'pass1234' }),
    });
    expect(sixthCorrect.status).toBe(429);

    // 服务端重置逃生口解锁并吊销旧会话
    db.resetPasscode('newpass888');
    const cookie = await loginAndGetCookie(app, 'newpass888');

    // 首次引导落库
    const onboard = await app.request('/api/settings/profile', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ age: 35, sleepGoalHours: 7.5, onboardingCompleted: true }),
    });
    expect(onboard.status).toBe(200);

    // 未登录访客调 /api/auth/logout 绝不能吊销已登录主人的会话 (P1 #6 回归)
    const unauthLogout = await app.request('/api/auth/logout', { method: 'POST' });
    expect(unauthLogout.status).toBe(401);
    const stillValid = await app.request('/api/settings', { headers: { Cookie: cookie } });
    expect(stillValid.status).toBe(200);

    // 主人本人登出后旧 Cookie 立即失效
    const ownerLogout = await app.request('/api/auth/logout', { method: 'POST', headers: { Cookie: cookie } });
    expect(ownerLogout.status).toBe(200);
    const afterLogout = await app.request('/api/dashboard', { headers: { Cookie: cookie } });
    expect(afterLogout.status).toBe(401);
    db.close();
  });

  it('FLOW-02 + RISK-02: 小米加密 ZIP 异步导入、跨源去重保留用户 RPE、错密码/脏文件回滚', async () => {
    const dir = makeTempDir();
    const db = new HealthDatabase({ dataDir: dir, initPasscode: 'health2026' });
    const app = createApp({ db, now: () => new Date('2026-12-21T02:00:00Z') });
    const cookie = await loginAndGetCookie(app);

    // 1. 先通过一句话补录无时间戳举铁（2026-12-19 力量训练 50 分钟 RPE=7；导出包同日 i=33 为 19:10-20:05 力量训练 55 分钟）
    const extConfirm = await app.request('/api/extract/confirm', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({
        drafts: [
          {
            kind: 'workout',
            date: '2026-12-19',
            title: '力量训练 50 分钟',
            hasExactTime: false,
            note: '深蹲很累',
            workout: { category: 'strength', sportType: '力量训练', durationMin: 50, rpeScore: 7 },
          },
        ],
      }),
    });
    expect(extConfirm.status).toBe(200);

    // 2. 构造加密小米 ZIP（含 35 天数据，且 2026-12-20 有 19:10-20:05 力量训练 55 分钟）
    const dataset = buildXiaomiDataset(35, '2026-12-20');
    const zipBytes = await createZipBuffer(
      [{ name: 'mi_fitness_export.json', content: JSON.stringify(dataset) }],
      'xiaomi999',
    );
    const b64 = Buffer.from(zipBytes).toString('base64');

    // 先测错密码回滚
    const badRes = await app.request('/api/imports/xiaomi', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ filename: 'export.zip', contentBase64: b64, password: 'wrong-password' }),
    });
    expect(badRes.status).toBe(202);
    const { jobId: badJobId } = (await badRes.json()) as { jobId: string };
    let badJob: { status: string; errorMsg: string | null } = { status: 'running', errorMsg: null };
    for (let i = 0; i < 30; i++) {
      await new Promise((r) => setTimeout(r, 30));
      const jr = await app.request(`/api/imports/${badJobId}`, { headers: { Cookie: cookie } });
      badJob = (await jr.json()) as typeof badJob;
      if (badJob.status !== 'running') break;
    }
    expect(badJob.status).toBe('failed');
    expect(badJob.errorMsg).toContain('密码');

    // 3. 用正确密码导入
    const okRes = await app.request('/api/imports/xiaomi', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ filename: 'export.zip', contentBase64: b64, password: 'xiaomi999' }),
    });
    expect(okRes.status).toBe(202);
    const { jobId } = (await okRes.json()) as { jobId: string };
    let job: { status: string; summary: Record<string, unknown> | null } = { status: 'running', summary: null };
    for (let i = 0; i < 40; i++) {
      await new Promise((r) => setTimeout(r, 30));
      const jr = await app.request(`/api/imports/${jobId}`, { headers: { Cookie: cookie } });
      job = (await jr.json()) as typeof job;
      if (job.status !== 'running') break;
    }
    expect(job.status).toBe('done');
    expect(job.summary?.validSleepDays).toBe(35);
    expect(job.summary?.validRhrDays).toBe(35);

    // 验证 2026-12-19 跨源合并为单条会话：时长被官方 55 分钟纠偏，且完整保留用户 RPE=7（385 AU，不双倍计负荷）
    const dec19Workouts = db.getAllWorkouts().filter((w) => w.date === '2026-12-19');
    expect(dec19Workouts).toHaveLength(1);
    expect(dec19Workouts[0].durationMin).toBe(55);
    expect(dec19Workouts[0].rpeScore).toBe(7);
    expect(dec19Workouts[0].rpeIsEstimated).toBe(false);
    expect(dec19Workouts[0].loadAu).toBe(385);
    expect(dec19Workouts[0].startTime).toContain('19:10');

    // 4. 并发提交 2 个导入请求：第 2 个触发 409 互斥拦截 (RISK-02)
    const countBefore = db.getAllWorkouts().length;
    const [dupRes, concurrentRes] = await Promise.all([
      app.request('/api/imports/xiaomi', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({ filename: 'export.zip', contentBase64: b64, password: 'xiaomi999' }),
      }),
      app.request('/api/imports/xiaomi', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({ filename: 'export.zip', contentBase64: b64, password: 'xiaomi999' }),
      }),
    ]);
    const statuses = [dupRes.status, concurrentRes.status].sort();
    expect(statuses).toEqual([202, 409]);
    const acceptedRes = dupRes.status === 202 ? dupRes : concurrentRes;
    const { jobId: dupJobId } = (await acceptedRes.json()) as { jobId: string };
    for (let i = 0; i < 40; i++) {
      await new Promise((r) => setTimeout(r, 30));
      const jr = await app.request(`/api/imports/${dupJobId}`, { headers: { Cookie: cookie } });
      const dj = (await jr.json()) as { status: string };
      if (dj.status !== 'running') break;
    }
    expect(db.getAllWorkouts().length).toBe(countBefore);

    // 5. 上传空字段脏 JSON：拒绝入库且既有数据零损坏
    const dirtyB64 = Buffer.from(JSON.stringify([{ foo: 'bar' }])).toString('base64');
    const dirtyRes = await app.request('/api/imports/xiaomi', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ filename: 'dirty.json', contentBase64: dirtyB64 }),
    });
    const { jobId: dirtyJobId } = (await dirtyRes.json()) as { jobId: string };
    let dirtyJob: { status: string; errorMsg: string | null } = { status: 'running', errorMsg: null };
    for (let i = 0; i < 30; i++) {
      await new Promise((r) => setTimeout(r, 30));
      const jr = await app.request(`/api/imports/${dirtyJobId}`, { headers: { Cookie: cookie } });
      dirtyJob = (await jr.json()) as typeof dirtyJob;
      if (dirtyJob.status !== 'running') break;
    }
    expect(dirtyJob.status).toBe('failed');
    expect(db.getAllWorkouts().length).toBe(countBefore);
    db.close();
  });

  it('FLOW-04 + FLOW-05 + FLOW-06 + FLOW-07 + RISK-05 + RISK-06: 周复盘、规律本、脱敏加密、导出与清库隔离', async () => {
    const dir = makeTempDir();
    const db = new HealthDatabase({ dataDir: dir, initPasscode: 'health2026' });
    db.seedChineseDemoData('2026-12-20');

    const capturedPayloads: string[] = [];
    const testedConfigs: Array<{ provider: string; baseUrl: string; model: string }> = [];
    const mockLlm: LlmGateway = {
      async testConnection(cfg) {
        testedConfigs.push({ provider: cfg.provider, baseUrl: cfg.baseUrl, model: cfg.model });
        if (cfg.apiKey === 'sk-bad-key-0000') {
          return { ok: false, message: '鉴权失败' };
        }
        return { ok: Boolean(cfg.apiKey), message: `Mock 连接成功(${cfg.model})` };
      },
      async generateWeeklyReview(params) {
        const sanitized = sanitizeForLlm({ ...params.snapshot, passcode: 'health2026', gpsLat: 39.9, xiaomiAccount: 'u1' });
        capturedPayloads.push(JSON.stringify(sanitized));
        if (params.config.apiKey === 'sk-trigger-fail-123456') {
          return { report: buildRuleFallbackReview(params.snapshot), isRuleFallback: true, fallbackReason: '模拟 401 降级' };
        }
        const report: LlmWeeklyReviewOutput = {
          summarySentences: ['本周黄灯警戒，建议调整举铁时间。'],
          suspects: [{ title: '晚间举铁影响深睡', detail: '样本充足，晚练深睡偏低。', confidence: 'high' }],
          tips: [
            {
              title: '举铁提前至 19:30 前',
              triggerCondition: '本周晚练深睡偏低',
              nextWeekAction: '下周 80% 运动在 19:30 前结束',
              expectedIndicator: '深睡回升 ≥ 10 分钟',
              sampleNote: '已观察 5 次',
              verifyType: 'workout_end_before',
              verifyParams: { beforeTime: '19:30' },
              targetMetric: 'recovery_improve',
            },
          ],
        };
        return { report, isRuleFallback: false };
      },
      async extractFromInput({ text, todayDate }) {
        return {
          drafts: [
            {
              kind: 'workout',
              date: todayDate,
              title: text ?? '练背 50 分钟',
              hasExactTime: false,
              note: null,
              workout: { category: 'strength', sportType: '练背', durationMin: 50, rpeScore: 7 },
            },
          ],
        };
      },
      async chatWithCoach({ message }) {
        return { reply: `基于你近 7 天数据，针对「${message}」建议明天改为轻松快走。` };
      },
    };

    const app = createApp({ db, llm: mockLlm, now: () => new Date('2026-12-21T02:00:00Z') });
    const cookie = await loginAndGetCookie(app);

    // 切换 DeepSeek 预设并测通：必须使用 api.deepseek.com + deepseek-chat，绝不发往旧默认 dashscope (P0 #1 回归)
    const testRes = await app.request('/api/settings/llm/test', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ slot: 'primary', provider: 'deepseek', apiKey: 'sk-secret-primary-9876' }),
    });
    expect(testRes.status).toBe(200);
    expect(testedConfigs[0]).toEqual({
      provider: 'deepseek',
      baseUrl: 'https://api.deepseek.com/v1',
      model: 'deepseek-chat',
    });
    const testJson = (await testRes.json()) as { ok: boolean; settings: { llmPrimary: { maskedKey: string } } };
    expect(testJson.ok).toBe(true);
    expect(testJson.settings.llmPrimary.maskedKey).toBe('sk-****9876');

    // 测试失败时绝不覆盖原有可用凭据
    const failTest = await app.request('/api/settings/llm/test', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ slot: 'primary', provider: 'qwen', apiKey: 'sk-bad-key-0000' }),
    });
    expect(failTest.status).toBe(200);
    expect(db.getPublicSettings().llmPrimary.maskedKey).toBe('sk-****9876');
    expect(db.getPublicSettings().llmPrimary.provider).toBe('deepseek');

    const rawEnc = db.getSetting('llm_primary_api_key_enc') ?? '';
    expect(rawEnc.startsWith('enc:v1:')).toBe(true);
    expect(rawEnc).not.toContain('sk-secret-primary-9876');

    // 生成周复盘并采纳锦囊 (FLOW-04)
    const revRes = await app.request('/api/reviews/generate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({
        weekStart: '2026-12-14',
        energyScore: 3,
        weightKg: 72.1,
        strengthNote: '深蹲 80kg×5',
        abnormalTags: { '2026-12-16': ['下午喝咖啡'] },
      }),
    });
    expect(revRes.status).toBe(200);
    const revJson = (await revRes.json()) as { review: { llmReport: LlmWeeklyReviewOutput } };
    expect(capturedPayloads[0]).not.toContain('health2026');
    expect(capturedPayloads[0]).not.toContain('gpsLat');
    expect(capturedPayloads[0]).not.toContain('xiaomiAccount');

    const adoptRes = await app.request('/api/rulebook/adopt', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ weekStart: '2026-12-14', tip: revJson.review.llmReport.tips[0] }),
    });
    expect(adoptRes.status).toBe(200);
    expect(db.listRulebookItems()).toHaveLength(1);

    // 对话补录 + 自由问答持久化 (FLOW-05)
    const chatDraft = await app.request('/api/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ message: '今天练背 50 分钟很吃力' }),
    });
    expect(chatDraft.status).toBe(200);
    const chatDraftJson = (await chatDraft.json()) as { drafts: unknown[] };
    expect(chatDraftJson.drafts).toHaveLength(1);

    const chatAsk = await app.request('/api/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ message: '明天徒步要不要减量？' }),
    });
    expect(chatAsk.status).toBe(200);
    expect(db.listChatMessages().length).toBeGreaterThanOrEqual(4);

    // 模拟大模型失败自动降级规则周报 (RISK-05)
    await app.request('/api/settings/llm', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ slot: 'primary', apiKey: 'sk-trigger-fail-123456' }),
    });
    const fbRes = await app.request('/api/reviews/generate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ weekStart: '2026-12-07', energyScore: 4 }),
    });
    expect(fbRes.status).toBe(200);
    const fbJson = (await fbRes.json()) as { review: { isRuleFallback: boolean; llmReport: LlmWeeklyReviewOutput } };
    expect(fbJson.review.isRuleFallback).toBe(true);
    expect(fbJson.review.llmReport.tips.length).toBeGreaterThanOrEqual(1);
    // 恢复原 Key 验证后续导出与清库
    await app.request('/api/settings/llm', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ slot: 'primary', apiKey: 'sk-secret-primary-9876' }),
    });

    // 导出全部 ZIP 不含明文 Key (FLOW-06)
    const expRes = await app.request('/api/data/export', { headers: { Cookie: cookie } });
    expect(expRes.status).toBe(200);
    const zipArr = new Uint8Array(await expRes.arrayBuffer());
    const reader = new ZipReader(new Uint8ArrayReader(zipArr));
    const entries = await reader.getEntries();
    const names = entries.map((e) => e.filename);
    expect(names).toContain('health-coach-export.json');
    expect(names).toContain('daily_sleep.csv');
    const jsonEntry = entries.find((e) => e.filename === 'health-coach-export.json')!;
    const jsonText = !jsonEntry.directory && 'getData' in jsonEntry ? await jsonEntry.getData!(new TextWriter()) : '';
    expect(jsonText).not.toContain('sk-secret-primary-9876');
    await reader.close();

    // 修改锚点不篡改历史归档周报原文 + 修改口令吊销旧会话 (FLOW-07)
    await app.request('/api/settings/profile', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ age: 36, sleepGoalHours: 8.0 }),
    });
    expect(db.getWeeklyReview('2026-12-14')?.llmReport.summarySentences[0]).toBe('本周黄灯警戒，建议调整举铁时间。');

    // 清空数据：错短语拒绝、错口令拒绝、正确确认清空 7 张业务表但保留口令与 API Key (RISK-06)
    const badClear1 = await app.request('/api/data/clear', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ confirmText: '随便填', passcode: 'health2026' }),
    });
    expect(badClear1.status).toBe(400);

    const badClear2 = await app.request('/api/data/clear', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ confirmText: '确认清空', passcode: 'wrong' }),
    });
    expect(badClear2.status).toBe(403);

    const okClear = await app.request('/api/data/clear', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ confirmText: '确认清空', passcode: 'health2026' }),
    });
    expect(okClear.status).toBe(200);
    expect(db.getAllSleeps()).toHaveLength(0);
    expect(db.getAllWorkouts()).toHaveLength(0);
    expect(db.listRulebookItems()).toHaveLength(0);
    expect(db.listChatMessages()).toHaveLength(0);
    // 口令与 API Key 完好保留
    expect(db.getPublicSettings().llmPrimary.maskedKey).toBe('sk-****9876');
    expect(db.getPublicSettings().age).toBe(36);

    // 改口令吊销旧会话
    const chPass = await app.request('/api/settings/passcode', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ currentPasscode: 'health2026', newPasscode: 'brandnew99' }),
    });
    expect(chPass.status).toBe(200);
    const oldSessionCheck = await app.request('/api/settings', { headers: { Cookie: cookie } });
    expect(oldSessionCheck.status).toBe(401);
    db.close();
  });

  it('RISK-07: 180 天真实规模冷启首击响应 < 1.5s', async () => {
    const dir = makeTempDir();
    const db = new HealthDatabase({ dataDir: dir, initPasscode: 'health2026' });
    const dataset = buildXiaomiDataset(180, '2026-12-20');
    const age = 34;
    const tx = db.db.transaction(() => {
      for (const s of dataset.sleeps) {
        db.upsertSleep({
          date: s.date,
          bedTime: s.bed_time,
          wakeTime: s.wake_time,
          totalMin: s.total_duration,
          deepMin: s.sleep_deep_duration,
          lightMin: s.sleep_light_duration,
          remMin: s.sleep_rem_duration,
          awakeMin: s.sleep_awake_duration,
          napMin: 0,
          sourcePriority: 30,
        });
      }
      for (const v of dataset.vitals) {
        db.upsertVitals({
          date: v.date,
          rhrBpm: v.rhr_bpm,
          hrvMs: null,
          steps: v.steps,
          weightKg: null,
          strengthNote: null,
          isValidWearDay: true,
          sourcePriority: 30,
        });
      }
      for (const w of dataset.workouts) {
        db.upsertWorkout(
          {
            id: `perf-${w.date}-${w.sport_type}`,
            date: w.date,
            category: w.sport_type.includes('力量') ? 'strength' : 'aerobic',
            sportType: w.sport_type,
            startTime: w.start_time,
            endTime: w.end_time,
            durationMin: w.duration_min,
            avgHr: w.avg_hr,
            distanceM: w.distance_m ?? null,
            calories: w.calories,
            rpeScore: w.sport_type.includes('力量') ? 7 : null,
            rpeIsEstimated: false,
            rpeSkipped: false,
            loadAu: 0,
            note: null,
            sourcePriority: 30,
          },
          age,
        );
      }
    });
    tx();
    db.close();

    // 重新冷启打开 SQLite 与应用
    const coldStart = performance.now();
    const dbCold = new HealthDatabase({ dataDir: dir, initPasscode: 'health2026' });
    const appCold = createApp({ db: dbCold });
    const cookie = await loginAndGetCookie(appCold);
    const dash = await appCold.request('/api/dashboard', { headers: { Cookie: cookie } });
    const trends = await appCold.request('/api/trends?days=30', { headers: { Cookie: cookie } });
    const elapsedMs = performance.now() - coldStart;

    expect(dash.status).toBe(200);
    expect(trends.status).toBe(200);
    expect(elapsedMs).toBeLessThan(1500);
    dbCold.close();
  });
});
