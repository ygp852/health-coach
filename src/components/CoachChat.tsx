import React, { useEffect, useRef, useState } from 'react';
import { ArrowUp, Plus, Settings } from 'lucide-react';
import type { ExtractDraftItem, PublicSettings, WeeklyMetricsSnapshot } from '../../shared/contracts.js';
import { api, ApiError, type ChatMessageDto } from '../lib/api.js';

interface Props {
  settings: PublicSettings;
  snapshot: WeeklyMetricsSnapshot | null;
  onDataChanged: () => Promise<void>;
  onGoSettings: () => void;
  onToast: (msg: string) => void;
}

export const CoachChat: React.FC<Props> = ({ settings, snapshot, onDataChanged, onGoSettings, onToast }) => {
  const [messages, setMessages] = useState<ChatMessageDto[]>([]);
  const [input, setInput] = useState('');
  const [sending, setSending] = useState(false);
  const [confirmedIds, setConfirmedIds] = useState<Record<string, boolean>>({});
  const [dismissedIds, setDismissedIds] = useState<Record<string, boolean>>({});
  const fileRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    void api.getChatMessages().then((res) => setMessages(res.messages));
  }, []);

  const handleSend = async (imagesBase64?: string[]) => {
    const text = input.trim();
    if (!text && (!imagesBase64 || imagesBase64.length === 0)) return;
    setSending(true);
    try {
      const res = await api.sendChat({ message: text || undefined, imagesBase64 });
      setMessages((prev) => [...prev, res.userMessage, res.assistantMessage]);
      setInput('');
    } catch (err) {
      onToast(err instanceof ApiError ? err.message : '发送失败');
    } finally {
      setSending(false);
    }
  };

  const handlePickImages = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files ?? []).slice(0, 5);
    if (files.length === 0) return;
    const base64List: string[] = [];
    for (const f of files) {
      const dataUrl = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result));
        reader.onerror = () => reject(new Error('图片读取失败'));
        reader.readAsDataURL(f);
      });
      base64List.push(dataUrl);
    }
    e.target.value = '';
    await handleSend(base64List);
  };

  const handleConfirmDrafts = async (msgId: string, drafts: ExtractDraftItem[]) => {
    try {
      const res = await api.confirmDrafts(drafts);
      setConfirmedIds((prev) => ({ ...prev, [msgId]: true }));
      onToast(`已确认入库 ${res.savedCount} 条记录并重算本周负荷`);
      await onDataChanged();
    } catch (err) {
      onToast(err instanceof ApiError ? err.message : '确认入库失败');
    }
  };

  return (
    <div className="chat-page">
      <header className="top-bar">
        <div className="top-title">
          <h1>健康教练</h1>
        </div>
        {snapshot && (
          <span
            className="tabular"
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: 6,
              fontSize: 12,
              fontWeight: 600,
              color: 'var(--accent)',
            }}
          >
            <span
              className="dot"
              style={{
                background:
                  snapshot.statusLight === 'red'
                    ? 'var(--status-red)'
                    : snapshot.statusLight === 'yellow'
                      ? 'var(--status-yellow)'
                      : 'var(--status-green)',
              }}
            />
            {snapshot.acwr !== null ? `负荷比 ${snapshot.acwr}` : `负荷 ${snapshot.weeklyTotalAu} AU`}
          </span>
        )}
      </header>

      <main className="chat-stream">
        {!settings.llmPrimary.configured && (
          <section className="card" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            <strong style={{ fontSize: 15 }}>配置大模型 API Key 后启用自由问答</strong>
            <p className="muted-text">
              未配置 Key 时仍可发一句话快速补录（如“今天练背 50 分钟很吃力”“体重 71.5kg”），系统会自动弹出确认卡片。
            </p>
            <button className="btn-subtle pressable" style={{ alignSelf: 'flex-start' }} onClick={onGoSettings}>
              <Settings size={15} /> 去配置大模型 Key
            </button>
          </section>
        )}

        {messages.length === 0 && (
          <div className="msg assistant">
            你可以直接问我恢复和训练安排（例如“昨天练腿很酸，明天徒步要不要减量？”），也可以直接发一句话或上传小米运动健康截图快速补录。
          </div>
        )}

        {messages.map((m) => {
          const drafts = m.draftCard?.drafts ?? [];
          const isConfirmed = Boolean(confirmedIds[m.id]);
          const isDismissed = Boolean(dismissedIds[m.id]);
          return (
            <React.Fragment key={m.id}>
              <div className={`msg ${m.role}`}>{m.content}</div>
              {drafts.length > 0 && !isDismissed && (
                <section className="confirm-card" aria-label="补录确认卡片">
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                    <strong style={{ fontSize: 15 }}>核对并确认入库</strong>
                    <span className="muted-text" style={{ fontSize: 12 }}>{drafts.length} 条草稿</span>
                  </div>
                  {drafts.map((d, idx) => (
                    <div
                      key={idx}
                      className="tabular"
                      style={{
                        background: 'var(--bg-canvas)',
                        borderRadius: 'var(--radius-inner)',
                        padding: '10px 12px',
                        fontSize: 13,
                        display: 'flex',
                        flexDirection: 'column',
                        gap: 4,
                      }}
                    >
                      <strong>{d.title}</strong>
                      <span className="muted-text">
                        日期：{d.date}
                        {d.workout?.rpeScore ? ` · 主观强度 ${d.workout.rpeScore} 分` : ''}
                        {!d.hasExactTime && d.kind === 'workout' ? ' · 无分钟级起止时间，后续导包自动合并去重' : ''}
                      </span>
                    </div>
                  ))}
                  <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                    <button
                      className={`btn-primary pressable ${isConfirmed ? 'adopted' : ''}`}
                      style={{ flex: 1 }}
                      disabled={isConfirmed}
                      onClick={() => handleConfirmDrafts(m.id, drafts)}
                    >
                      {isConfirmed ? '已入库并重算周负荷' : '确认入库'}
                    </button>
                    {!isConfirmed && (
                      <button
                        className="ghost-link pressable"
                        onClick={() => setDismissedIds((prev) => ({ ...prev, [m.id]: true }))}
                      >
                        取消
                      </button>
                    )}
                  </div>
                </section>
              )}
            </React.Fragment>
          );
        })}
      </main>

      {/* 悬浮大圆角主输入栏（不被流内确认卡片顶替隐藏） */}
      <div className="composer-wrap">
        <div className="composer">
          <input
            ref={fileRef}
            type="file"
            accept="image/*"
            multiple
            style={{ display: 'none' }}
            onChange={handlePickImages}
          />
          <button
            type="button"
            className="composer-btn attach pressable"
            aria-label="上传小米截图"
            disabled={sending}
            onClick={() => fileRef.current?.click()}
          >
            <Plus size={20} strokeWidth={1.8} />
          </button>
          <input
            type="text"
            placeholder="问恢复建议，或说一句补记运动/体重..."
            value={input}
            disabled={sending}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') void handleSend();
            }}
          />
          <button
            type="button"
            className="composer-btn send pressable"
            aria-label="发送消息"
            disabled={sending || !input.trim()}
            onClick={() => void handleSend()}
          >
            <ArrowUp size={18} strokeWidth={2} />
          </button>
        </div>
      </div>
    </div>
  );
};
