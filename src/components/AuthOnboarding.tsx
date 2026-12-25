import React, { useState } from 'react';
import { Lock, ArrowRight, CheckCircle2 } from 'lucide-react';
import type { LlmProviderPreset, PublicSettings } from '../../shared/contracts.js';
import { api, ApiError } from '../lib/api.js';

interface Props {
  mode: 'login' | 'onboarding';
  lockedSec: number;
  initialSettings?: PublicSettings;
  onUnlocked: (settings: PublicSettings) => void;
  onOnboardingDone: (settings: PublicSettings) => void;
  onToast: (msg: string) => void;
}

const PROVIDERS: Array<{ id: LlmProviderPreset; name: string; hint: string }> = [
  { id: 'qwen', name: '通义千问', hint: '支持文本+识图' },
  { id: 'deepseek', name: 'DeepSeek', hint: '高性价比文本' },
  { id: 'doubao', name: '豆包方舟', hint: '火山引擎模型' },
  { id: 'custom', name: '其他兼容', hint: 'OpenAI 兼容接口' },
];

export const AuthOnboarding: React.FC<Props> = ({
  mode,
  lockedSec,
  initialSettings,
  onUnlocked,
  onOnboardingDone,
  onToast,
}) => {
  const [passcode, setPasscode] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  // Onboarding fields
  const [age, setAge] = useState(String(initialSettings?.age ?? 34));
  const [sleepGoal, setSleepGoal] = useState(String(initialSettings?.sleepGoalHours ?? 7.5));
  const [provider, setProvider] = useState<LlmProviderPreset>(initialSettings?.llmPrimary.provider ?? 'qwen');
  const [apiKey, setApiKey] = useState('');
  const [testMsg, setTestMsg] = useState<string | null>(null);

  const handleLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!passcode.trim()) return;
    setBusy(true);
    setError(null);
    try {
      const res = await api.login(passcode);
      onUnlocked(res.settings);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : '口令验证失败');
    } finally {
      setBusy(false);
    }
  };

  const handleCompleteOnboarding = async (skipLlm: boolean) => {
    const ageNum = Number(age);
    const sleepNum = Number(sleepGoal);
    if (!Number.isInteger(ageNum) || ageNum < 12 || ageNum > 100) {
      setError('请填写 12–100 之间的整数年龄');
      return;
    }
    if (Number.isNaN(sleepNum) || sleepNum < 6 || sleepNum > 10) {
      setError('健康睡眠目标请在 6.0–10.0 小时之间');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      if (!skipLlm && apiKey.trim()) {
        const tested = await api.testLlm({ slot: 'primary', provider, apiKey: apiKey.trim() });
        setTestMsg(tested.message);
        if (!tested.ok) {
          setError(tested.message);
          setBusy(false);
          return;
        }
      }
      const res = await api.updateProfile({
        age: ageNum,
        sleepGoalHours: sleepNum,
        onboardingCompleted: true,
      });
      onToast('基础锚点已保存');
      onOnboardingDone(res.settings);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : '保存失败');
    } finally {
      setBusy(false);
    }
  };

  if (mode === 'login') {
    return (
      <div className="app-shell" style={{ display: 'flex', alignItems: 'center', padding: '24px 16px' }}>
        <form className="card" style={{ width: '100%', display: 'flex', flexDirection: 'column', gap: 16 }} onSubmit={handleLogin}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
            <img
              src="./avatar.png"
              alt="老杨爱健康头像"
              style={{
                width: 48,
                height: 48,
                borderRadius: '50%',
                objectFit: 'cover',
                border: '1px solid var(--media-inset-border)',
                flexShrink: 0,
              }}
            />
            <div>
              <h1 style={{ fontSize: 20, fontWeight: 700, letterSpacing: '-0.02em', display: 'flex', alignItems: 'center', gap: 6 }}>
                老杨爱健康 <Lock size={15} strokeWidth={1.8} color="var(--accent)" />
              </h1>
              <p className="muted-text">私有健康数据受本地口令保护</p>
            </div>
          </div>

          <div className="field">
            <label htmlFor="passcode-input">访问口令</label>
            <input
              id="passcode-input"
              type="password"
              className="input"
              placeholder="请输入个人访问口令"
              value={passcode}
              onChange={(e) => setPasscode(e.target.value)}
              autoFocus
            />
          </div>

          {(error || lockedSec > 0) && (
            <p style={{ fontSize: 13, color: 'var(--status-red)', fontWeight: 500 }}>
              {error ?? `已触发安全锁定，请等待 ${lockedSec} 秒后再试`}
            </p>
          )}

          <button className="btn-primary pressable" type="submit" disabled={busy || !passcode.trim()}>
            {busy ? '验证中...' : '解锁进入'}
            <ArrowRight size={16} strokeWidth={2} />
          </button>
        </form>
      </div>
    );
  }

  return (
    <div className="app-shell" style={{ padding: '24px 16px 40px' }}>
      <div className="card" style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
          <img
            src="./avatar.png"
            alt="老杨爱健康头像"
            style={{
              width: 52,
              height: 52,
              borderRadius: '50%',
              objectFit: 'cover',
              border: '1px solid var(--media-inset-border)',
              flexShrink: 0,
            }}
          />
          <div>
            <h1 style={{ fontSize: 21, fontWeight: 700, letterSpacing: '-0.02em' }}>老杨爱健康 · 30 秒建基准</h1>
            <p className="muted-text" style={{ marginTop: 3 }}>
              用于估算你的有氧心率区间与 7 天睡眠债基准，之后随时可改。
            </p>
          </div>
        </div>

        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
          <div className="field">
            <label htmlFor="age-input">年龄（岁）</label>
            <input
              id="age-input"
              type="number"
              min={12}
              max={100}
              className="input tabular"
              value={age}
              onChange={(e) => setAge(e.target.value)}
            />
          </div>
          <div className="field">
            <label htmlFor="sleep-goal-input">健康睡眠目标（小时）</label>
            <input
              id="sleep-goal-input"
              type="number"
              step={0.5}
              min={6}
              max={10}
              className="input tabular"
              value={sleepGoal}
              onChange={(e) => setSleepGoal(e.target.value)}
            />
          </div>
        </div>

        {!initialSettings?.llmPrimary.configured && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 10, paddingTop: 12, borderTop: '1px solid var(--border-subtle)' }}>
            <span style={{ fontSize: 14, fontWeight: 700 }}>大模型 API Key（可选，先跳过也能用规则引擎）</span>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(2, 1fr)', gap: 8 }}>
              {PROVIDERS.map((p) => (
                <button
                  key={p.id}
                  type="button"
                  className={`opt-card pressable ${provider === p.id ? 'selected' : ''}`}
                  onClick={() => setProvider(p.id)}
                >
                  <strong>{p.name}</strong>
                  <span>{p.hint}</span>
                </button>
              ))}
            </div>
            <div className="field">
              <label htmlFor="onboard-key">API Key</label>
              <input
                id="onboard-key"
                type="password"
                className="input"
                placeholder="选填：粘贴对应厂商的 API Key"
                value={apiKey}
                onChange={(e) => setApiKey(e.target.value)}
              />
            </div>
            {testMsg && (
              <p style={{ fontSize: 12, color: 'var(--status-green)', display: 'flex', alignItems: 'center', gap: 4 }}>
                <CheckCircle2 size={14} /> {testMsg}
              </p>
            )}
          </div>
        )}

        {error && <p style={{ fontSize: 13, color: 'var(--status-red)' }}>{error}</p>}

        <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          <button
            className="btn-primary pressable"
            type="button"
            disabled={busy}
            onClick={() => handleCompleteOnboarding(false)}
          >
            {busy ? '保存中...' : apiKey.trim() ? '测试连接并进入首页' : '保存基准并进入'}
          </button>
          {!initialSettings?.llmPrimary.configured && (
            <button
              className="ghost-link pressable"
              type="button"
              disabled={busy}
              onClick={() => handleCompleteOnboarding(true)}
            >
              先用规则引擎体验，稍后再填 Key
            </button>
          )}
        </div>
      </div>
    </div>
  );
};
