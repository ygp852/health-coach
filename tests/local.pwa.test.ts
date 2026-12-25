import 'fake-indexeddb/auto';
import { afterEach, describe, expect, it } from 'vitest';
import { api, localStore } from '../src/lib/api.js';
import { createZipBuffer } from '../server/importer.js';

afterEach(async () => {
  await localStore.clearBusinessData();
  await localStore.db.app_settings.clear();
});

describe('纯浏览器本地版 (GitHub Pages PWA / IndexedDB) 完整闭环测试', () => {
  it('开箱免密进入 -> 载入42天示例 -> 生成完整上周复盘 -> 采纳规律 -> 对话补录 -> 导出ZIP -> 清空保留配置', async () => {
    const st = await api.authStatus();
    expect(st.authenticated).toBe(true);
    expect(st.lockEnabled).toBe(false);

    const demo = await api.seedDemo();
    expect(demo.daysLoaded).toBe(42);

    const dash = await api.getDashboard();
    expect(dash.hasData).toBe(true);
    expect(dash.snapshot).not.toBeNull();
    expect(dash.snapshot?.isPartialWeek).toBe(false);

    // 生成规则周复盘并采纳锦囊
    const rev = await api.generateReview({ energyScore: 4, weightKg: 72.0 });
    expect(rev.review.isRuleFallback).toBe(true);
    expect(rev.review.llmReport.tips.length).toBeGreaterThanOrEqual(1);

    const adopted = await api.adoptTip(rev.review.weekStart, rev.review.llmReport.tips[0]);
    expect(adopted.rulebook.length).toBe(1);

    // 对话一句话快捷补录出确认卡并入库
    const chatRes = await api.sendChat({ message: '今天练背 50 分钟很吃力' });
    expect(chatRes.drafts?.length).toBe(1);
    const saved = await api.confirmDrafts(chatRes.drafts!);
    expect(saved.savedCount).toBe(1);

    // 浏览器本地 ZIP 导出
    const exp = await api.exportZipBlob();
    expect(exp.blob.size).toBeGreaterThan(1000);

    // 保存 Key 并清空业务数据：确认 Key 保留、业务数据清零
    await api.updateLlm({ slot: 'primary', provider: 'deepseek', apiKey: 'sk-local-demo-8899' });
    await api.clearData('确认清空', '');
    const afterClear = await api.getDashboard();
    expect(afterClear.hasData).toBe(false);
    expect(afterClear.settings.llmPrimary.maskedKey).toBe('sk-****8899');
  });

  it('浏览器本地加密 ZIP 导入与跨源去重合并保留用户 RPE', async () => {
    await api.authStatus();
    // 先补录无时间戳 50 分钟举铁 RPE=7
    await api.confirmDrafts([
      {
        kind: 'workout',
        date: '2026-12-19',
        title: '力量训练 50 分钟',
        hasExactTime: false,
        note: '深蹲',
        workout: { category: 'strength', sportType: '力量训练', durationMin: 50, rpeScore: 7 },
      },
    ]);

    const zipBytes = await createZipBuffer(
      [
        {
          name: 'export.json',
          content: JSON.stringify({
            sleeps: [{ date: '2026-12-19', total_duration: 430, sleep_deep_duration: 95 }],
            vitals: [{ date: '2026-12-19', rhr_bpm: 57, steps: 9200 }],
            workouts: [
              {
                date: '2026-12-19',
                sport_type: '力量训练',
                start_time: '2026-12-19T19:10:00',
                end_time: '2026-12-19T20:05:00',
                duration_min: 55,
                avg_hr: 112,
              },
            ],
          }),
        },
      ],
      'mi1234',
    );
    const file = new File([Buffer.from(zipBytes)], 'mi_export.zip', { type: 'application/zip' });
    const { jobId } = await api.uploadXiaomiFile(file, 'mi1234');

    let job = await api.getImportJob(jobId);
    for (let i = 0; i < 30 && job.status === 'running'; i++) {
      await new Promise((r) => setTimeout(r, 30));
      job = await api.getImportJob(jobId);
    }
    expect(job.status).toBe('done');
    const ws = await localStore.db.workouts.where('date').equals('2026-12-19').toArray();
    expect(ws).toHaveLength(1);
    expect(ws[0].durationMin).toBe(55);
    expect(ws[0].rpeScore).toBe(7);
    expect(ws[0].loadAu).toBe(385);
  });
});
