import React, { useState } from 'react';
import { ChevronLeft, ChevronRight, MessageSquare, RefreshCw, Sparkles, Upload } from 'lucide-react';
import { EXTERNAL_TAGS, RPE_OPTIONS, type StructuredTip } from '../../shared/contracts.js';
import { api, ApiError, type DashboardResponse } from '../lib/api.js';

interface Props {
  data: DashboardResponse;
  onReload: () => Promise<void>;
  onSelectWeek: (weekStart: string) => void;
  onOpenImport: () => void;
  onGoCoach: () => void;
  onToast: (msg: string) => void;
}

function acwrToPercent(acwr: number | null): number {
  if (acwr === null) return 50;
  // 0.0 -> 0%, 0.8 -> 35%, 1.3 -> 75%, 1.8 -> 100%
  if (acwr <= 0.8) return Math.max(4, Math.min(35, (acwr / 0.8) * 35));
  if (acwr <= 1.3) return 35 + ((acwr - 0.8) / 0.5) * 40;
  return Math.min(96, 75 + ((acwr - 1.3) / 0.5) * 25);
}

const LIGHT_LABELS: Record<'green' | 'yellow' | 'red', string> = {
  green: '绿灯良好 · 处于黄金平衡区',
  yellow: '黄灯警戒 · 建议微调节奏',
  red: '红灯过载 · 优先安排恢复',
};

export const ReviewHome: React.FC<Props> = ({ data, onReload, onSelectWeek, onOpenImport, onGoCoach, onToast }) => {
  const [energyScore, setEnergyScore] = useState<number>(data.review?.energyScore ?? 4);
  const [showOptionalBody, setShowOptionalBody] = useState(false);
  const [weightKg, setWeightKg] = useState('');
  const [strengthNote, setStrengthNote] = useState('');
  const [tagDrafts, setTagDrafts] = useState<Record<string, string[]>>({});
  const [manualChecks, setManualChecks] = useState<Record<string, boolean>>({});
  const [generating, setGenerating] = useState(false);
  const [seeding, setSeeding] = useState(false);

  const handleSeedDemo = async () => {
    setSeeding(true);
    try {
      const res = await api.seedDemo();
      onToast(`已载入 ${res.daysLoaded} 天中文演示数据，可随时在「我的」清空`);
      await onReload();
    } catch (err) {
      onToast(err instanceof ApiError ? err.message : '载入示例数据失败');
    } finally {
      setSeeding(false);
    }
  };

  if (!data.hasData || !data.snapshot) {
    return (
      <div>
        <header className="top-bar">
          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <img
              src="./avatar.png"
              alt="老杨爱健康"
              style={{
                width: 38,
                height: 38,
                borderRadius: '50%',
                objectFit: 'cover',
                border: '1px solid var(--media-inset-border)',
                flexShrink: 0,
              }}
            />
            <div className="top-title">
              <h1>老杨爱健康</h1>
              <span className="top-date">等待导入小米手环数据</span>
            </div>
          </div>
          <button className="icon-btn pressable" aria-label="导入小米数据" onClick={onOpenImport}>
            <Upload size={20} strokeWidth={1.8} />
          </button>
        </header>
        <main className="page-content">
          <section className="card" style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
            <h2 style={{ fontSize: 18, fontWeight: 700 }}>先灌入你的历史数据，建立个人基线</h2>
            <p className="secondary-text">
              上传小米账号隐私中心导出的压缩包（.zip/.csv/.json），或先载入 42 天中文演示数据体验周复盘与负荷标尺。
            </p>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              <button className="btn-primary pressable" onClick={onOpenImport}>
                <Upload size={16} strokeWidth={2} /> 上传小米历史导出包 / 截图
              </button>
              <button className="btn-subtle pressable" disabled={seeding} onClick={handleSeedDemo}>
                {seeding ? '载入中...' : '一键载入 42 天真实中文示例体验'}
              </button>
            </div>
          </section>
        </main>
      </div>
    );
  }

  const snap = data.snapshot;
  const adoptedTitles = new Set(
    data.rulebook.filter((r) => r.createdWeek === snap.weekStart).map((r) => r.title),
  );

  // 未打标签的本周单日恢复异常
  const untaggedAbnormalDays = snap.days.filter((d) => d.isAbnormal && d.tags.length === 0);

  // 需要手动确认执行情况的规律本条目 (RULE-07 manual_confirm)
  const pendingManualRules = data.rulebook.filter(
    (r) =>
      r.verifyType === 'manual_confirm' &&
      (r.status === 'pending' || r.status === 'verifying_1') &&
      r.createdWeek < snap.weekStart &&
      r.lastCheckedWeek !== snap.weekStart,
  );

  const weeks = data.availableWeeks ?? [];
  const curWeekIdx = weeks.findIndex((w) => w.weekStart === snap.weekStart);
  const olderWeek = curWeekIdx >= 0 && curWeekIdx + 1 < weeks.length ? weeks[curWeekIdx + 1] : null;
  const newerWeek = curWeekIdx > 0 ? weeks[curWeekIdx - 1] : null;

  const handlePickRpe = async (workoutId: string, score: number | null, skipped: boolean, label: string) => {
    try {
      await api.submitRpe(workoutId, score, skipped);
      onToast(skipped ? '已跳过本次体感，按默认估算计入' : `已记为「${label}」，本周负荷已实时重算`);
      await onReload();
    } catch (err) {
      onToast(err instanceof ApiError ? err.message : '保存体感失败');
    }
  };

  const toggleAbnormalTag = (date: string, tag: string) => {
    setTagDrafts((prev) => {
      const cur = prev[date] ?? [];
      if (tag === '都没有') {
        return { ...prev, [date]: cur.includes('都没有') ? [] : ['都没有'] };
      }
      const cleaned = cur.filter((x) => x !== '都没有');
      const next = cleaned.includes(tag) ? cleaned.filter((x) => x !== tag) : [...cleaned, tag];
      return { ...prev, [date]: next };
    });
  };

  const handleGenerateReview = async () => {
    setGenerating(true);
    try {
      const wNum = weightKg.trim() ? Number(weightKg.trim()) : undefined;
      const res = await api.generateReview({
        weekStart: snap.weekStart,
        energyScore,
        weightKg: wNum && !Number.isNaN(wNum) ? wNum : undefined,
        strengthNote: strengthNote.trim() || undefined,
        abnormalTags: Object.keys(tagDrafts).length > 0 ? tagDrafts : undefined,
        manualRuleChecks: Object.keys(manualChecks).length > 0 ? manualChecks : undefined,
      });
      onToast(res.fallbackReason ? res.fallbackReason : '本周交叉复盘已生成');
      await onReload();
    } catch (err) {
      onToast(err instanceof ApiError ? err.message : '生成周复盘失败');
    } finally {
      setGenerating(false);
    }
  };

  const handleAdoptTip = async (tip: StructuredTip) => {
    try {
      await api.adoptTip(snap.weekStart, tip);
      onToast('已加入个人规律本，下周复盘自动核验执行');
      await onReload();
    } catch (err) {
      onToast(err instanceof ApiError ? err.message : '采纳失败');
    }
  };

  return (
    <div>
      <header className="top-bar">
        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          <img
            src="./avatar.png"
            alt="老杨爱健康"
            style={{
              width: 38,
              height: 38,
              borderRadius: '50%',
              objectFit: 'cover',
              border: '1px solid var(--media-inset-border)',
              flexShrink: 0,
            }}
          />
          <div className="top-title">
            <h1>老杨爱健康</h1>
            <span className="top-date tabular" style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
              {olderWeek && (
                <button
                  type="button"
                  className="ghost-link pressable"
                  aria-label="查看上一周"
                  style={{ padding: 2, display: 'inline-flex' }}
                  onClick={() => onSelectWeek(olderWeek.weekStart)}
                >
                  <ChevronLeft size={16} />
                </button>
              )}
              <span>
                {snap.weekStart} – {snap.weekEnd}
                {snap.isPartialWeek ? ' · 本周进行中' : ''}
              </span>
              {newerWeek && (
                <button
                  type="button"
                  className="ghost-link pressable"
                  aria-label="查看下一周"
                  style={{ padding: 2, display: 'inline-flex' }}
                  onClick={() => onSelectWeek(newerWeek.weekStart)}
                >
                  <ChevronRight size={16} />
                </button>
              )}
            </span>
          </div>
        </div>
        <button className="icon-btn pressable" aria-label="上传小米数据或截图" onClick={onOpenImport}>
          <Upload size={20} strokeWidth={1.8} />
        </button>
      </header>

      <main className="page-content">
        {/* 首屏设计签名卡：负荷-恢复平衡标尺卡 */}
        <section className="card" aria-label="本周恢复状态">
          <div className="hero-head">
            <div>
              <div className={`status-dot-row ${snap.statusLight}`}>
                <span className="dot" />
                <span>{LIGHT_LABELS[snap.statusLight]}</span>
              </div>
              <div className="hero-metric">
                <span className="hero-num tabular">
                  {snap.acwr !== null ? snap.acwr.toFixed(2) : snap.weeklyTotalAu}
                </span>
                <span className="hero-unit">
                  {snap.acwr !== null
                    ? '周负荷比 ACWR'
                    : snap.acwrStatus === 'zero_chronic_load'
                      ? 'AU（近期无负荷）'
                      : 'AU（28天基线积累中）'}
                </span>
              </div>
            </div>
            {data.review && (
              <div
                className="tabular"
                style={{
                  background: 'var(--bg-canvas)',
                  border: '1px solid var(--border-subtle)',
                  borderRadius: 'var(--radius-inner)',
                  padding: '6px 10px',
                  textAlign: 'right',
                }}
              >
                <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>本周精力</div>
                <div style={{ fontSize: 14, fontWeight: 700 }}>{data.review.energyScore} / 5 分</div>
              </div>
            )}
          </div>

          <div className="gauge-wrap">
            <div className="gauge-track">
              <div className="gauge-seg low" />
              <div className="gauge-seg sweet" />
              <div className="gauge-seg high" />
              {snap.acwr !== null && (
                <div className="gauge-pin" style={{ left: `${acwrToPercent(snap.acwr)}%` }} />
              )}
            </div>
            <div className="gauge-labels tabular">
              <span>欠练 &lt;0.8</span>
              <span>黄金区 0.8–1.3</span>
              <span>过载 &gt;1.5</span>
            </div>
          </div>

          <div className="kpi-grid">
            <div className="kpi-item">
              <span className="kpi-k">7 天睡眠债</span>
              <div className="kpi-v tabular">
                {snap.sleepDebtHours !== null ? `${snap.sleepDebtHours}h` : '数据不足'}
                <span className={`kpi-sub ${snap.sleepDebtHours !== null && snap.sleepDebtHours >= 2 ? 'warn' : ''}`}>
                  有效 {snap.validSleepNights7}/7 夜
                </span>
              </div>
            </div>
            <div className="kpi-item">
              <span className="kpi-k">静息心率漂移</span>
              <div className="kpi-v tabular">
                {snap.avgRhrDriftBpm !== null
                  ? `${snap.avgRhrDriftBpm >= 0 ? '+' : ''}${snap.avgRhrDriftBpm}`
                  : snap.mode === 'simplified'
                    ? '精简模式'
                    : '建立中'}
                <span className={`kpi-sub ${snap.maxRhrDriftBpm !== null && snap.maxRhrDriftBpm >= 2.5 ? 'warn' : ''}`}>
                  {snap.baselineValidDays >= 14 ? '较30天基线' : `${snap.baselineValidDays}/14天`}
                </span>
              </div>
            </div>
            <div className="kpi-item">
              <span className="kpi-k">恢复异常天数</span>
              <div className="kpi-v tabular">
                {snap.abnormalDaysCount} 天
                <span className="kpi-sub">
                  {snap.abnormalDays.length > 0 ? snap.abnormalDays.map((d) => d.slice(5)).join(' / ') : '全周稳定'}
                </span>
              </div>
            </div>
            <div className="kpi-item">
              <span className="kpi-k">有氧 / 举铁负荷</span>
              <div className="kpi-v tabular">
                {Math.round(snap.weeklyAerobicAu)} / {Math.round(snap.weeklyStrengthAu)}
                {snap.hasEstimatedStrengthRpe && <span className="kpi-sub warn">含估算</span>}
              </div>
            </div>
          </div>
        </section>

        {/* 待补 1 秒举铁 RPE 卡 */}
        {data.pendingRpe.length > 0 && (
          <section className="card" aria-label="补录举铁体感">
            <div className="section-head">
              <h2>补录举铁体感（{data.pendingRpe.length} 条待选）</h2>
              <button
                className="ghost-link pressable"
                onClick={() => handlePickRpe(data.pendingRpe[0].id, null, true, '跳过')}
              >
                跳过
              </button>
            </div>
            <p className="secondary-text tabular" style={{ marginBottom: 12 }}>
              {data.pendingRpe[0].date} {data.pendingRpe[0].sportType} · {data.pendingRpe[0].durationMin} 分钟
            </p>
            <div className="rpe-grid">
              {RPE_OPTIONS.map((opt) => (
                <button
                  key={opt.score}
                  className="opt-card pressable"
                  onClick={() => handlePickRpe(data.pendingRpe[0].id, opt.score, false, opt.label)}
                >
                  <strong>{opt.label}</strong>
                  <span className="tabular">{opt.score} 分</span>
                </button>
              ))}
            </div>
          </section>
        )}

        {/* 异常日 1 秒反问卡 */}
        {untaggedAbnormalDays.length > 0 && (
          <section className="card" aria-label="异常日外部干扰确认">
            <div className="section-head">
              <h2>
                {untaggedAbnormalDays.map((d) => d.date.slice(5)).join('、')} 恢复偏低，有外部干扰吗？
              </h2>
            </div>
            {untaggedAbnormalDays.map((day) => (
              <div key={day.date} style={{ marginTop: 8 }}>
                <p className="muted-text tabular" style={{ marginBottom: 8 }}>
                  {day.date}：{day.abnormalReasons.join('；')}
                </p>
                <div className="tag-row">
                  {EXTERNAL_TAGS.map((tag) => {
                    const selected = (tagDrafts[day.date] ?? []).includes(tag);
                    return (
                      <button
                        key={tag}
                        type="button"
                        className={`tag-opt pressable ${selected ? 'selected' : ''}`}
                        onClick={() => toggleAbnormalTag(day.date, tag)}
                      >
                        {tag}
                      </button>
                    );
                  })}
                </div>
              </div>
            ))}
          </section>
        )}

        {/* 手动核验规律本确认卡 (RULE-07 manual_confirm) */}
        {pendingManualRules.length > 0 && (
          <section className="card" aria-label="上周建议执行确认">
            <div className="section-head">
              <h2>上周采纳的习惯做到了吗？</h2>
            </div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              {pendingManualRules.map((item) => (
                <div key={item.id} style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                  <span className="secondary-text" style={{ fontWeight: 600 }}>{item.title}</span>
                  <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>
                    <button
                      type="button"
                      className={`opt-card pressable ${manualChecks[item.id] === true ? 'selected' : ''}`}
                      onClick={() => setManualChecks((p) => ({ ...p, [item.id]: true }))}
                    >
                      <strong>做到了</strong>
                    </button>
                    <button
                      type="button"
                      className={`opt-card pressable ${manualChecks[item.id] === false ? 'selected' : ''}`}
                      onClick={() => setManualChecks((p) => ({ ...p, [item.id]: false }))}
                    >
                      <strong>没做到</strong>
                    </button>
                  </div>
                </div>
              ))}
            </div>
          </section>
        )}

        {/* 复盘生成 / 刷新触发卡（含 1 秒精力必选 + 可选体重/举铁重量） */}
        {(!data.review || data.reviewStale) && (
          <section className="card" aria-label="生成本周复盘">
            <div className="section-head">
              <h2>{data.review ? '数据有更新，可重算本周复盘' : '点选本周精力，解锁交叉复盘'}</h2>
            </div>
            <div className="energy-grid" style={{ marginBottom: 12 }}>
              {[1, 2, 3, 4, 5].map((n) => (
                <button
                  key={n}
                  type="button"
                  className={`opt-card pressable ${energyScore === n ? 'selected' : ''}`}
                  onClick={() => setEnergyScore(n)}
                >
                  <strong className="tabular">{n} 分</strong>
                  <span>{n === 1 ? '疲惫' : n === 3 ? '一般' : n === 5 ? '饱满' : ''}</span>
                </button>
              ))}
            </div>

            <button
              type="button"
              className="ghost-link pressable"
              style={{ marginBottom: showOptionalBody ? 8 : 10 }}
              onClick={() => setShowOptionalBody((v) => !v)}
            >
              {showOptionalBody ? '收起可选体重与举铁记录' : '+ 顺手记本周体重或举铁重量（选填）'}
            </button>

            {showOptionalBody && (
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1.5fr', gap: 10, marginBottom: 12 }}>
                <div className="field">
                  <label htmlFor="weekly-weight">体重 (kg)</label>
                  <input
                    id="weekly-weight"
                    type="number"
                    step={0.1}
                    className="input tabular"
                    placeholder="如 72.4"
                    value={weightKg}
                    onChange={(e) => setWeightKg(e.target.value)}
                  />
                </div>
                <div className="field">
                  <label htmlFor="weekly-strength-note">核心举铁重量</label>
                  <input
                    id="weekly-strength-note"
                    type="text"
                    className="input"
                    placeholder="如 深蹲 80kg×5"
                    value={strengthNote}
                    onChange={(e) => setStrengthNote(e.target.value)}
                  />
                </div>
              </div>
            )}

            <button className="btn-primary pressable" style={{ width: '100%' }} disabled={generating} onClick={handleGenerateReview}>
              {data.review ? <RefreshCw size={16} /> : <Sparkles size={16} />}
              {generating ? '生成复盘中...' : data.review ? '按最新数据重算周复盘' : '生成本周交叉复盘'}
            </button>
          </section>
        )}

        {/* 已生成的周度交叉复盘报告与下周 1–2 条微调锦囊 */}
        {data.review && (
          <>
            <section className="card" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              <div className="section-head" style={{ marginBottom: 0 }}>
                <h2>本周归因总结</h2>
                <span className="muted-text">{data.review.isRuleFallback ? '规则引擎周报' : 'AI 交叉归因'}</span>
              </div>
              {data.review.llmReport.summarySentences.map((s, idx) => (
                <p key={idx} className="secondary-text">
                  {s}
                </p>
              ))}
              {data.review.llmReport.suspects.length > 0 && (
                <div style={{ borderTop: '1px solid var(--border-subtle)', paddingTop: 10, display: 'flex', flexDirection: 'column', gap: 8 }}>
                  {data.review.llmReport.suspects.map((sus, i) => (
                    <div key={i}>
                      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                        <strong style={{ fontSize: 14 }}>{sus.title}</strong>
                        <span className="muted-text" style={{ fontSize: 12 }}>
                          {sus.confidence === 'low_sample_clue' ? '初步线索' : '高可信对比'}
                        </span>
                      </div>
                      <p className="muted-text" style={{ marginTop: 2 }}>{sus.detail}</p>
                    </div>
                  ))}
                </div>
              )}
            </section>

            {data.review.llmReport.tips.map((tip, i) => {
              const adopted = adoptedTitles.has(tip.title);
              return (
                <article key={i} className="card" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                    <h3 style={{ fontSize: 16, fontWeight: 700 }}>{tip.title}</h3>
                    <span className="tabular" style={{ fontSize: 12, fontWeight: 600, color: 'var(--accent)', whiteSpace: 'nowrap' }}>
                      {tip.sampleNote}
                    </span>
                  </div>
                  <p className="secondary-text">{tip.nextWeekAction}</p>
                  <p className="muted-text" style={{ fontSize: 12 }}>验证目标：{tip.expectedIndicator}</p>
                  <div style={{ display: 'flex', gap: 10, paddingTop: 4 }}>
                    <button
                      className={`${i === 0 ? 'btn-primary' : 'btn-subtle'} pressable ${adopted ? 'adopted' : ''}`}
                      style={{ flex: 1 }}
                      disabled={adopted}
                      onClick={() => handleAdoptTip(tip)}
                    >
                      {adopted ? '已采纳 · 下周自动核验' : '下周采纳'}
                    </button>
                    {i === 0 && (
                      <button className="btn-subtle pressable" onClick={onGoCoach}>
                        <MessageSquare size={15} /> 追问教练
                      </button>
                    )}
                  </div>
                </article>
              );
            })}
          </>
        )}
      </main>
    </div>
  );
};
