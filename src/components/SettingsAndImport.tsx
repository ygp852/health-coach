import React, { useState } from 'react';
import { ChevronRight, Download, KeyRound, Lock, Palette, Trash2, Upload, User, X } from 'lucide-react';
import type { LlmProviderPreset, PublicSettings } from '../../shared/contracts.js';
import { api, ApiError, type ImportJobDto } from '../lib/api.js';

interface SettingsProps {
  settings: PublicSettings;
  onSettingsUpdated: (s: PublicSettings) => void;
  onDataChanged: () => Promise<void>;
  onOpenImport: () => void;
  onLoggedOut: () => void;
  onToast: (msg: string) => void;
}

const PRESETS: Array<{ id: LlmProviderPreset; name: string; baseUrl: string; textModel: string; visionModel: string }> = [
  { id: 'qwen', name: '通义千问', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1', textModel: 'qwen-plus', visionModel: 'qwen-vl-plus' },
  { id: 'deepseek', name: 'DeepSeek', baseUrl: 'https://api.deepseek.com/v1', textModel: 'deepseek-chat', visionModel: '' },
  { id: 'doubao', name: '豆包方舟', baseUrl: 'https://ark.cn-beijing.volces.com/api/v3', textModel: 'doubao-1-5-pro-32k-250115', visionModel: 'doubao-1-5-vision-pro-32k-250115' },
  { id: 'custom', name: '自定义兼容', baseUrl: '', textModel: '', visionModel: '' },
];

export const SettingsView: React.FC<SettingsProps> = ({
  settings,
  onSettingsUpdated,
  onDataChanged,
  onOpenImport,
  onLoggedOut,
  onToast,
}) => {
  const [panel, setPanel] = useState<'none' | 'llm' | 'profile' | 'passcode' | 'clear'>('none');

  // LLM state
  const [provider, setProvider] = useState<LlmProviderPreset>(settings.llmPrimary.provider);
  const [primaryKey, setPrimaryKey] = useState('');
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [primaryBaseUrl, setPrimaryBaseUrl] = useState(settings.llmPrimary.baseUrl);
  const [primaryModel, setPrimaryModel] = useState(settings.llmPrimary.model);
  const [separateVision, setSeparateVision] = useState(!settings.llmVision.usePrimary);
  const [visionProvider, setVisionProvider] = useState<LlmProviderPreset>(settings.llmVision.provider);
  const [visionKey, setVisionKey] = useState('');
  const [visionBaseUrl, setVisionBaseUrl] = useState(settings.llmVision.baseUrl);
  const [visionModel, setVisionModel] = useState(settings.llmVision.model);
  const [llmStatus, setLlmStatus] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  // Profile state
  const [age, setAge] = useState(String(settings.age));
  const [sleepGoal, setSleepGoal] = useState(String(settings.sleepGoalHours));

  // Passcode state
  const [curPass, setCurPass] = useState('');
  const [newPass, setNewPass] = useState('');

  // Clear state
  const [clearPhrase, setClearPhrase] = useState('');
  const [clearPass, setClearPass] = useState('');

  const handleTestPrimary = async () => {
    setBusy(true);
    setLlmStatus(null);
    try {
      const res = await api.testLlm({
        slot: 'primary',
        provider,
        apiKey: primaryKey.trim() || undefined,
        baseUrl: showAdvanced ? primaryBaseUrl.trim() : undefined,
        model: showAdvanced ? primaryModel.trim() : undefined,
      });
      setLlmStatus(res.message);
      onSettingsUpdated(res.settings);
      if (res.ok) setPrimaryKey('');
    } catch (err) {
      setLlmStatus(err instanceof ApiError ? err.message : '连接测试失败');
    } finally {
      setBusy(false);
    }
  };

  const handleSaveVision = async () => {
    setBusy(true);
    try {
      if (!separateVision) {
        const res = await api.updateLlm({ slot: 'vision', usePrimary: true });
        onSettingsUpdated(res.settings);
        onToast('识图已设为复用主模型');
      } else {
        const res = await api.testLlm({
          slot: 'vision',
          provider: visionProvider,
          apiKey: visionKey.trim() || undefined,
          baseUrl: showAdvanced ? visionBaseUrl.trim() : undefined,
          model: showAdvanced ? visionModel.trim() : undefined,
        });
        setLlmStatus(res.message);
        onSettingsUpdated(res.settings);
        if (res.ok) setVisionKey('');
      }
    } catch (err) {
      onToast(err instanceof ApiError ? err.message : '保存识图配置失败');
    } finally {
      setBusy(false);
    }
  };

  const handleSaveProfile = async () => {
    setBusy(true);
    try {
      const res = await api.updateProfile({ age: Number(age), sleepGoalHours: Number(sleepGoal) });
      onSettingsUpdated(res.settings);
      await onDataChanged();
      onToast('个人锚点已更新并重算近 30 天窗口');
      setPanel('none');
    } catch (err) {
      onToast(err instanceof ApiError ? err.message : '更新失败');
    } finally {
      setBusy(false);
    }
  };

  const handleToggleTheme = async () => {
    const next = settings.themeMode === 'paper' ? 'watch' : 'paper';
    try {
      const res = await api.updateProfile({ themeMode: next });
      onSettingsUpdated(res.settings);
      onToast(next === 'watch' ? '已切换至冷灰精密腕表风' : '已切换至温润浅纸运动志');
    } catch {
      onToast('切换风格失败');
    }
  };

  const handleUpdatePasscode = async () => {
    setBusy(true);
    try {
      const res = await api.updatePasscode(curPass, newPass);
      onToast(res.message);
      onLoggedOut();
    } catch (err) {
      onToast(err instanceof ApiError ? err.message : '修改口令失败');
    } finally {
      setBusy(false);
    }
  };

  const handleClearData = async () => {
    setBusy(true);
    try {
      const res = await api.clearData(clearPhrase, clearPass);
      onToast(res.message);
      setClearPhrase('');
      setClearPass('');
      setPanel('none');
      await onDataChanged();
    } catch (err) {
      onToast(err instanceof ApiError ? err.message : '清空失败');
    } finally {
      setBusy(false);
    }
  };

  const handleExportZip = async () => {
    try {
      const { blob, filename } = await api.exportZipBlob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
      onToast('已导出全部本地健康数据（ZIP）');
    } catch {
      onToast('导出失败，请重试');
    }
  };

  const handleLogout = async () => {
    await api.logout();
    onLoggedOut();
  };

  return (
    <div>
      <header className="top-bar">
        <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
          <img
            src="./avatar.png"
            alt="老杨爱健康头像"
            style={{
              width: 44,
              height: 44,
              borderRadius: '50%',
              objectFit: 'cover',
              border: '1px solid var(--media-inset-border)',
              flexShrink: 0,
            }}
          />
          <div className="top-title">
            <h1>老杨爱健康</h1>
            <span className="top-date">数据主权、模型凭据与个人基准</span>
          </div>
        </div>
      </header>

      <main className="page-content">
        <section className="card menu-list">
          <button className="menu-row pressable" onClick={onOpenImport}>
            <span style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
              <Upload size={18} strokeWidth={1.7} /> 导入小米数据 / 截图补录
            </span>
            <ChevronRight size={18} color="var(--text-muted)" />
          </button>

          <button className="menu-row pressable" onClick={() => setPanel('llm')}>
            <span style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
              <KeyRound size={18} strokeWidth={1.7} /> 大模型 API 配置
            </span>
            <span className="muted-text" style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
              {settings.llmPrimary.maskedKey ?? '未配置'}
              <ChevronRight size={18} />
            </span>
          </button>

          <button className="menu-row pressable" onClick={() => setPanel('profile')}>
            <span style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
              <User size={18} strokeWidth={1.7} /> 个人基准（{settings.age}岁 · {settings.sleepGoalHours}h）
            </span>
            <ChevronRight size={18} color="var(--text-muted)" />
          </button>

          <button className="menu-row pressable" onClick={handleToggleTheme}>
            <span style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
              <Palette size={18} strokeWidth={1.7} /> 界面风格
            </span>
            <span className="muted-text">
              {settings.themeMode === 'watch' ? 'B · 精密腕表风' : 'A · 温润运动志'}
            </span>
          </button>

          <button className="menu-row pressable" onClick={() => setPanel('passcode')}>
            <span style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
              <Lock size={18} strokeWidth={1.7} /> 修改个人访问口令
            </span>
            <ChevronRight size={18} color="var(--text-muted)" />
          </button>
        </section>

        <section className="card menu-list">
          <button className="menu-row pressable" onClick={handleExportZip}>
            <span style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
              <Download size={18} strokeWidth={1.7} /> 一键导出全部本地数据（ZIP）
            </span>
            <ChevronRight size={18} color="var(--text-muted)" />
          </button>

          <button className="menu-row pressable" style={{ color: 'var(--status-red)' }} onClick={() => setPanel('clear')}>
            <span style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
              <Trash2 size={18} strokeWidth={1.7} /> 清空健康业务数据
            </span>
            <ChevronRight size={18} />
          </button>
        </section>

        <button className="btn-subtle pressable" style={{ width: '100%' }} onClick={handleLogout}>
          安全退出登录
        </button>
      </main>

      {/* 二级弹窗：大模型配置（渐进披露，默认不裸露 Base URL 与模型 ID） */}
      {panel === 'llm' && (
        <div className="modal-backdrop" onClick={() => setPanel('none')}>
          <div className="modal-card" onClick={(e) => e.stopPropagation()}>
            <div className="section-head" style={{ marginBottom: 0 }}>
              <h2>大模型 API 配置</h2>
              <button className="icon-btn pressable" aria-label="关闭" onClick={() => setPanel('none')}>
                <X size={18} />
              </button>
            </div>

            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(2, 1fr)', gap: 8 }}>
              {PRESETS.map((p) => (
                <button
                  key={p.id}
                  type="button"
                  className={`opt-card pressable ${provider === p.id ? 'selected' : ''}`}
                  onClick={() => {
                    setProvider(p.id);
                    setPrimaryBaseUrl(p.baseUrl);
                    setPrimaryModel(p.textModel);
                  }}
                >
                  <strong>{p.name}</strong>
                </button>
              ))}
            </div>

            <div className="field">
              <label htmlFor="primary-key">主对话模型 API Key（当前：{settings.llmPrimary.maskedKey ?? '未配置'}）</label>
              <input
                id="primary-key"
                type="password"
                className="input"
                placeholder="输入新 Key（仅加密保存于服务端）"
                value={primaryKey}
                onChange={(e) => setPrimaryKey(e.target.value)}
              />
            </div>

            <button className="btn-primary pressable" disabled={busy} onClick={handleTestPrimary}>
              {busy ? '测试连接中...' : '保存并测试主模型连接'}
            </button>

            <div style={{ borderTop: '1px solid var(--border-subtle)', paddingTop: 12, display: 'flex', flexDirection: 'column', gap: 10 }}>
              <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13, fontWeight: 600 }}>
                <input
                  type="checkbox"
                  checked={separateVision}
                  onChange={(e) => setSeparateVision(e.target.checked)}
                />
                单独配置识图模型（主用 DeepSeek 文本模型时勾选）
              </label>

              {separateVision && (
                <>
                  <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: 6 }}>
                    {PRESETS.filter((p) => p.id !== 'deepseek').map((p) => (
                      <button
                        key={p.id}
                        type="button"
                        className={`opt-card pressable ${visionProvider === p.id ? 'selected' : ''}`}
                        onClick={() => {
                          setVisionProvider(p.id);
                          setVisionBaseUrl(p.baseUrl);
                          setVisionModel(p.visionModel);
                        }}
                      >
                        <strong>{p.name}</strong>
                      </button>
                    ))}
                  </div>
                  <div className="field">
                    <label htmlFor="vision-key">视觉识图模型 API Key</label>
                    <input
                      id="vision-key"
                      type="password"
                      className="input"
                      placeholder={settings.llmVision.maskedKey ?? '输入视觉模型 Key'}
                      value={visionKey}
                      onChange={(e) => setVisionKey(e.target.value)}
                    />
                  </div>
                </>
              )}

              <button className="btn-subtle pressable" disabled={busy} onClick={handleSaveVision}>
                {separateVision ? '测试并保存识图模型' : '保存识图复用设置'}
              </button>
            </div>

            <button className="ghost-link pressable" style={{ alignSelf: 'flex-start' }} onClick={() => setShowAdvanced((v) => !v)}>
              {showAdvanced ? '收起高级选项' : '高级选项（自定义模型名与接口地址）'}
            </button>

            {showAdvanced && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                <div className="field">
                  <label htmlFor="adv-url">主模型接口地址</label>
                  <input id="adv-url" className="input" value={primaryBaseUrl} onChange={(e) => setPrimaryBaseUrl(e.target.value)} />
                </div>
                <div className="field">
                  <label htmlFor="adv-model">主模型名称</label>
                  <input id="adv-model" className="input" value={primaryModel} onChange={(e) => setPrimaryModel(e.target.value)} />
                </div>
                {separateVision && (
                  <>
                    <div className="field">
                      <label htmlFor="adv-vurl">识图模型接口地址</label>
                      <input id="adv-vurl" className="input" value={visionBaseUrl} onChange={(e) => setVisionBaseUrl(e.target.value)} />
                    </div>
                    <div className="field">
                      <label htmlFor="adv-vmodel">识图模型名称</label>
                      <input id="adv-vmodel" className="input" value={visionModel} onChange={(e) => setVisionModel(e.target.value)} />
                    </div>
                  </>
                )}
              </div>
            )}

            {llmStatus && <p className="secondary-text" style={{ fontSize: 13 }}>{llmStatus}</p>}
          </div>
        </div>
      )}

      {/* 二级弹窗：修改个人基准 */}
      {panel === 'profile' && (
        <div className="modal-backdrop" onClick={() => setPanel('none')}>
          <div className="modal-card" onClick={(e) => e.stopPropagation()}>
            <div className="section-head" style={{ marginBottom: 0 }}>
              <h2>修改个人基准</h2>
              <button className="icon-btn pressable" aria-label="关闭" onClick={() => setPanel('none')}>
                <X size={18} />
              </button>
            </div>
            <div className="field">
              <label htmlFor="edit-age">年龄（岁）</label>
              <input id="edit-age" type="number" className="input tabular" value={age} onChange={(e) => setAge(e.target.value)} />
            </div>
            <div className="field">
              <label htmlFor="edit-sleep">健康睡眠目标（小时）</label>
              <input id="edit-sleep" type="number" step={0.5} className="input tabular" value={sleepGoal} onChange={(e) => setSleepGoal(e.target.value)} />
            </div>
            <button className="btn-primary pressable" disabled={busy} onClick={handleSaveProfile}>
              保存并重算近 30 天趋势
            </button>
          </div>
        </div>
      )}

      {/* 二级弹窗：修改访问口令 */}
      {panel === 'passcode' && (
        <div className="modal-backdrop" onClick={() => setPanel('none')}>
          <div className="modal-card" onClick={(e) => e.stopPropagation()}>
            <div className="section-head" style={{ marginBottom: 0 }}>
              <h2>修改个人访问口令</h2>
              <button className="icon-btn pressable" aria-label="关闭" onClick={() => setPanel('none')}>
                <X size={18} />
              </button>
            </div>
            <div className="field">
              <label htmlFor="cur-pass">当前口令（首次开启隐私锁可留空）</label>
              <input id="cur-pass" type="password" className="input" placeholder="未设口令可留空" value={curPass} onChange={(e) => setCurPass(e.target.value)} />
            </div>
            <div className="field">
              <label htmlFor="new-pass">新口令（至少 4 位；留空则关闭隐私锁）</label>
              <input id="new-pass" type="password" className="input" placeholder="输入 4 位以上口令" value={newPass} onChange={(e) => setNewPass(e.target.value)} />
            </div>
            <button className="btn-primary pressable" disabled={busy || (newPass.length > 0 && newPass.length < 4)} onClick={handleUpdatePasscode}>
              保存隐私口令设置
            </button>
          </div>
        </div>
      )}

      {/* 二级弹窗：清空健康业务数据二次确认 (RULE-10) */}
      {panel === 'clear' && (
        <div className="modal-backdrop" onClick={() => setPanel('none')}>
          <div className="modal-card" onClick={(e) => e.stopPropagation()}>
            <div className="section-head" style={{ marginBottom: 0 }}>
              <h2 style={{ color: 'var(--status-red)' }}>清空全部健康业务数据</h2>
              <button className="icon-btn pressable" aria-label="关闭" onClick={() => setPanel('none')}>
                <X size={18} />
              </button>
            </div>
            <p className="secondary-text">
              将不可逆删除全部睡眠、心率、运动、周复盘、规律本与对话记录；你的个人口令、大模型 API Key 与个人基准会完好保留。
            </p>
            <div className="field">
              <label htmlFor="clear-phrase">请输入「确认清空」</label>
              <input id="clear-phrase" className="input" placeholder="确认清空" value={clearPhrase} onChange={(e) => setClearPhrase(e.target.value)} />
            </div>
            <div className="field">
              <label htmlFor="clear-pass">个人访问口令（未开隐私锁可留空）</label>
              <input id="clear-pass" type="password" className="input" placeholder="如已设口令请填写" value={clearPass} onChange={(e) => setClearPass(e.target.value)} />
            </div>
            <button
              className="btn-danger pressable"
              disabled={busy || clearPhrase !== '确认清空'}
              onClick={handleClearData}
            >
              确认永久清空业务数据
            </button>
          </div>
        </div>
      )}
    </div>
  );
};

// ============================================================================
// P05 · 数据导入抽屉（小米加密 ZIP/JSON/CSV 异步解析 + 4 项覆盖率回执）
// ============================================================================

interface ImportModalProps {
  onClose: () => void;
  onImported: () => Promise<void>;
  onToast: (msg: string) => void;
}

export const ImportModal: React.FC<ImportModalProps> = ({ onClose, onImported, onToast }) => {
  const [file, setFile] = useState<File | null>(null);
  const [password, setPassword] = useState('');
  const [job, setJob] = useState<ImportJobDto | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [uploading, setUploading] = useState(false);

  const handleUpload = async () => {
    if (!file) return;
    setUploading(true);
    setError(null);
    setJob(null);
    try {
      const { jobId } = await api.uploadXiaomiFile(file, password);
      for (let i = 0; i < 120; i++) {
        await new Promise((r) => setTimeout(r, 400));
        const st = await api.getImportJob(jobId);
        setJob(st);
        if (st.status === 'done') {
          onToast('小米历史数据已导入并更新基线');
          await onImported();
          break;
        }
        if (st.status === 'failed') {
          setError(st.errorMsg ?? '解析失败');
          break;
        }
      }
    } catch (err) {
      setError(err instanceof ApiError ? err.message : '上传失败');
    } finally {
      setUploading(false);
    }
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal-card" onClick={(e) => e.stopPropagation()}>
        <div className="section-head" style={{ marginBottom: 0 }}>
          <h2>导入小米运动健康数据</h2>
          <button className="icon-btn pressable" aria-label="关闭" onClick={onClose}>
            <X size={18} />
          </button>
        </div>

        <p className="muted-text">
          支持 account.xiaomi.com 隐私中心导出的 .zip 压缩包（可填解压密码）或 .json / .csv 文件，最大 200MB。
        </p>

        <div className="field">
          <label htmlFor="xiaomi-file">选择导出文件</label>
          <input
            id="xiaomi-file"
            type="file"
            accept=".zip,.json,.csv"
            className="input"
            onChange={(e) => setFile(e.target.files?.[0] ?? null)}
          />
        </div>

        <div className="field">
          <label htmlFor="zip-pwd">解压密码（小米加密包选填）</label>
          <input
            id="zip-pwd"
            type="password"
            className="input"
            placeholder="未加密可留空"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
          />
        </div>

        <button className="btn-primary pressable" disabled={uploading || !file} onClick={handleUpload}>
          {uploading ? `解析中 ${job?.progressPct ?? 10}%...` : '开始导入并重算个人基线'}
        </button>

        {error && <p style={{ fontSize: 13, color: 'var(--status-red)' }}>{error}</p>}

        {job?.status === 'done' && job.summary && (
          <div
            className="tabular"
            style={{
              background: 'var(--accent-soft)',
              borderRadius: 'var(--radius-inner)',
              padding: 12,
              fontSize: 13,
              display: 'flex',
              flexDirection: 'column',
              gap: 4,
            }}
          >
            <strong>导入完成回执</strong>
            <span>新增天数：{job.summary.addedDays} 天 · 合并去重：{job.summary.mergedDuplicates} 条</span>
            <span>有效睡眠：{job.summary.validSleepDays} / {job.summary.totalDaysCovered} 天</span>
            <span>有效静息心率：{job.summary.validRhrDays} / {job.summary.totalDaysCovered} 天</span>
            <span>
              运动记录：{job.summary.workoutsTotal} 条（含心率 {Math.round(job.summary.workoutsWithHrRatio * 100)}%，举铁 {job.summary.strengthWorkoutsCount} 条）
            </span>
            {job.summary.missingFieldWarnings.length > 0 && (
              <span style={{ color: 'var(--status-yellow)' }}>
                提示：{job.summary.missingFieldWarnings.join('；')}
              </span>
            )}
          </div>
        )}
      </div>
    </div>
  );
};
