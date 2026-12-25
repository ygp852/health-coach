import React, { useEffect, useState } from 'react';
import {
  Bar,
  BarChart,
  CartesianGrid,
  ComposedChart,
  Line,
  ReferenceLine,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import { api, type TrendsResponse } from '../lib/api.js';
import type { RulebookStatus } from '../../shared/contracts.js';

interface Props {
  onOpenImport: () => void;
}

const RULE_STATUS_TEXT: Record<RulebookStatus, { label: string; color: string }> = {
  verified: { label: '个人已验证规律', color: 'var(--status-green)' },
  verifying_1: { label: '验证中（1/2周）', color: 'var(--accent)' },
  pending: { label: '待验证', color: 'var(--text-muted)' },
  failed: { label: '未生效', color: 'var(--status-yellow)' },
  expired: { label: '已过期', color: 'var(--text-muted)' },
};

export const TrendsRulebook: React.FC<Props> = ({ onOpenImport }) => {
  const [days, setDays] = useState<7 | 30>(30);
  const [data, setData] = useState<TrendsResponse | null>(null);
  const [showOptionalTrack, setShowOptionalTrack] = useState(false);

  useEffect(() => {
    let active = true;
    void api.getTrends(days).then((res) => {
      if (active) setData(res);
    });
    return () => {
      active = false;
    };
  }, [days]);

  if (!data) {
    return (
      <div className="page-content" style={{ paddingTop: 24 }}>
        <div className="card">
          <p className="muted-text">加载趋势与个人规律本...</p>
        </div>
      </div>
    );
  }

  if (!data.hasData) {
    return (
      <div>
        <header className="top-bar">
          <div className="top-title">
            <h1>趋势与规律</h1>
            <span className="top-date">暂无历史趋势数据</span>
          </div>
        </header>
        <main className="page-content">
          <div className="card" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            <p className="secondary-text">导入小米运动健康历史包后，这里会自动绘制你的 30 天个人基线、静息心率漂移与双轨训练负荷。</p>
            <button className="btn-primary pressable" onClick={onOpenImport}>
              去导入数据
            </button>
          </div>
        </main>
      </div>
    );
  }

  const optionalRecords = data.points.filter((p) => p.weightKg !== null || p.strengthNote !== null || p.hrvMs !== null);

  return (
    <div>
      <header className="top-bar">
        <div className="top-title">
          <h1>趋势与规律</h1>
          <span className="top-date tabular">近 {days} 天个人恢复轨迹</span>
        </div>
        <div
          style={{
            display: 'flex',
            background: 'var(--bg-surface)',
            border: '1px solid var(--border-subtle)',
            borderRadius: 'var(--radius-inner)',
            padding: 3,
            gap: 4,
          }}
        >
          {([7, 30] as const).map((d) => (
            <button
              key={d}
              type="button"
              className="pressable"
              onClick={() => setDays(d)}
              style={{
                border: 'none',
                borderRadius: 7,
                padding: '6px 12px',
                minHeight: 36,
                fontSize: 13,
                fontWeight: 600,
                cursor: 'pointer',
                background: days === d ? 'var(--accent-solid)' : 'transparent',
                color: days === d ? 'var(--accent-on)' : 'var(--text-secondary)',
              }}
            >
              {d}天
            </button>
          ))}
        </div>
      </header>

      <main className="page-content">
        {/* 1. 睡眠总时长与深睡趋势 */}
        <section className="card">
          <div className="section-head">
            <h2>睡眠总时长（小时）与深睡（分）</h2>
            {data.baseline?.totalSleepMedianMin && (
              <span className="muted-text tabular">
                基线 {(data.baseline.totalSleepMedianMin / 60).toFixed(1)}h
              </span>
            )}
          </div>
          <div style={{ width: '100%', height: 210 }}>
            <ResponsiveContainer>
              <ComposedChart data={data.points} margin={{ top: 8, right: 8, left: -18, bottom: 0 }}>
                <CartesianGrid strokeDasharray="3 3" stroke="rgba(20,34,30,0.07)" />
                <XAxis dataKey="label" tick={{ fontSize: 11, fill: '#6c7d77' }} />
                <YAxis yAxisId="h" tick={{ fontSize: 11, fill: '#6c7d77' }} domain={[0, 10]} />
                <YAxis yAxisId="m" orientation="right" tick={{ fontSize: 11, fill: '#6c7d77' }} hide />
                <Tooltip />
                <Bar yAxisId="h" dataKey="totalSleepHours" name="总睡眠(h)" fill="#145a4f" fillOpacity={0.75} radius={[4, 4, 0, 0]} />
                <Line yAxisId="m" type="monotone" dataKey="deepSleepMin" name="深睡(分)" stroke="#9a540d" strokeWidth={2} dot={false} />
              </ComposedChart>
            </ResponsiveContainer>
          </div>
        </section>

        {/* 2. 静息心率 RHR 与 30 天个人基线 */}
        <section className="card">
          <div className="section-head">
            <h2>静息心率（bpm）与 30 天中位数基线</h2>
            {data.baseline?.rhrMedianBpm && (
              <span className="muted-text tabular">
                基线 {data.baseline.rhrMedianBpm} bpm
                {data.baseline.rhrIqrBpm !== null ? ` · IQR ${data.baseline.rhrIqrBpm}` : ''}
              </span>
            )}
          </div>
          <div style={{ width: '100%', height: 190 }}>
            <ResponsiveContainer>
              <ComposedChart data={data.points} margin={{ top: 8, right: 8, left: -18, bottom: 0 }}>
                <CartesianGrid strokeDasharray="3 3" stroke="rgba(20,34,30,0.07)" />
                <XAxis dataKey="label" tick={{ fontSize: 11, fill: '#6c7d77' }} />
                <YAxis tick={{ fontSize: 11, fill: '#6c7d77' }} domain={['dataMin - 4', 'dataMax + 4']} />
                <Tooltip />
                {data.baseline?.rhrMedianBpm && (
                  <ReferenceLine y={data.baseline.rhrMedianBpm} stroke="#145a4f" strokeDasharray="4 4" />
                )}
                <Line type="monotone" dataKey="rhrBpm" name="静息心率(bpm)" stroke="#a6322b" strokeWidth={2} dot={{ r: 2 }} connectNulls />
              </ComposedChart>
            </ResponsiveContainer>
          </div>
        </section>

        {/* 3. 有氧 vs 举铁双轨负荷 */}
        <section className="card">
          <div className="section-head">
            <h2>双轨训练负荷（AU）</h2>
            <span className="muted-text">松石=有氧 · 琥珀=举铁</span>
          </div>
          <div style={{ width: '100%', height: 190 }}>
            <ResponsiveContainer>
              <BarChart data={data.points} margin={{ top: 8, right: 8, left: -14, bottom: 0 }}>
                <CartesianGrid strokeDasharray="3 3" stroke="rgba(20,34,30,0.07)" />
                <XAxis dataKey="label" tick={{ fontSize: 11, fill: '#6c7d77' }} />
                <YAxis tick={{ fontSize: 11, fill: '#6c7d77' }} />
                <Tooltip />
                <Bar dataKey="aerobicAu" stackId="au" name="有氧负荷(AU)" fill="#145a4f" radius={[0, 0, 0, 0]} />
                <Bar dataKey="strengthAu" stackId="au" name="举铁负荷(AU)" fill="#c96a2b" radius={[4, 4, 0, 0]} />
              </BarChart>
            </ResponsiveContainer>
          </div>
        </section>

        {/* 4. 可选体重 / 核心举铁重量 / HRV 折叠轨 */}
        {optionalRecords.length > 0 && (
          <section className="card">
            <div className="section-head" style={{ marginBottom: showOptionalTrack ? 10 : 0 }}>
              <h2>进阶记录（体重 / 举铁重量 / HRV）</h2>
              <button className="ghost-link pressable" onClick={() => setShowOptionalTrack((v) => !v)}>
                {showOptionalTrack ? '收起' : `查看 ${optionalRecords.length} 条`}
              </button>
            </div>
            {showOptionalTrack && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                {optionalRecords.slice(-8).reverse().map((r) => (
                  <div
                    key={r.date}
                    className="tabular"
                    style={{
                      display: 'flex',
                      justifyContent: 'space-between',
                      gap: 10,
                      fontSize: 13,
                      paddingTop: 8,
                      borderTop: '1px solid var(--border-subtle)',
                    }}
                  >
                    <span className="muted-text">{r.date}</span>
                    <span>
                      {r.weightKg !== null ? `体重 ${r.weightKg}kg ` : ''}
                      {r.hrvMs !== null ? `HRV ${r.hrvMs}ms ` : ''}
                      {r.strengthNote ?? ''}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </section>
        )}

        {/* 5. 个人规律本 */}
        <section className="card">
          <div className="section-head">
            <h2>个人规律本</h2>
            <span className="muted-text tabular">共 {data.rulebook.length} 条</span>
          </div>
          {data.rulebook.length === 0 ? (
            <p className="muted-text">在周复盘中点击「下周采纳」某条微调锦囊后，这里会自动追踪执行事实与连续 2 周改善情况。</p>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
              {data.rulebook.map((item) => {
                const st = RULE_STATUS_TEXT[item.status];
                return (
                  <div key={item.id} style={{ paddingTop: 10, borderTop: '1px solid var(--border-subtle)' }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8, alignItems: 'center' }}>
                      <strong style={{ fontSize: 14 }}>{item.title}</strong>
                      <span style={{ fontSize: 12, fontWeight: 700, color: st.color, whiteSpace: 'nowrap' }}>
                        {st.label}
                      </span>
                    </div>
                    <p className="secondary-text" style={{ fontSize: 13, marginTop: 4 }}>{item.actionText}</p>
                    {item.lastCheckNote && (
                      <p className="muted-text" style={{ fontSize: 12, marginTop: 4 }}>{item.lastCheckNote}</p>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </section>
      </main>
    </div>
  );
};
