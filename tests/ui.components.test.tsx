// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PublicSettings } from '../shared/contracts.js';
import { CoachChat } from '../src/components/CoachChat.js';
import { SettingsView } from '../src/components/SettingsAndImport.js';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const baseSettings: PublicSettings = {
  onboardingCompleted: true,
  age: 34,
  sleepGoalHours: 7.5,
  themeMode: 'paper',
  llmPrimary: {
    configured: true,
    provider: 'deepseek',
    baseUrl: 'https://api.deepseek.com/v1',
    model: 'deepseek-chat',
    maskedKey: 'sk-****9876',
    lastTestOk: true,
  },
  llmVision: {
    configured: true,
    usePrimary: true,
    provider: 'qwen',
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    model: 'qwen-vl-plus',
    maskedKey: 'sk-****9876',
    lastTestOk: true,
  },
};

describe('商业 UI 工艺与渐进披露组件检查 (DESIGN-01, DESIGN-02)', () => {
  it('DESIGN-02: 设置页默认折叠 Base URL 与模型 ID，不向普通用户裸露开发者表单', () => {
    render(
      <SettingsView
        settings={baseSettings}
        onSettingsUpdated={() => undefined}
        onDataChanged={async () => undefined}
        onOpenImport={() => undefined}
        onLoggedOut={() => undefined}
        onToast={() => undefined}
      />,
    );

    fireEvent.click(screen.getByText('大模型 API 配置'));
    expect(screen.getAllByText(/sk-\*\*\*\*9876/).length).toBeGreaterThanOrEqual(1);
    // 默认收起高级选项，不裸露接口地址与模型名输入框
    expect(screen.queryByLabelText('主模型接口地址')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('主模型名称')).not.toBeInTheDocument();

    // 点击高级选项后才展开
    fireEvent.click(screen.getByText(/高级选项/));
    expect(screen.getByLabelText('主模型接口地址')).toBeInTheDocument();
  });

  it('DESIGN-01: 教练对话页展示流内确认卡片时，底部悬浮输入栏保持常驻可见', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({
          messages: [
            {
              id: 'm1',
              role: 'assistant',
              content: '已为你提取 1 条记录，请核对后确认入库。',
              draftCard: {
                drafts: [
                  {
                    kind: 'workout',
                    date: '2026-12-24',
                    title: '练背 50 分钟',
                    hasExactTime: false,
                    note: null,
                    workout: { category: 'strength', sportType: '练背', durationMin: 50, rpeScore: 7 },
                  },
                ],
              },
              createdAt: '2026-12-24T12:00:00Z',
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );

    render(
      <CoachChat
        settings={baseSettings}
        snapshot={null}
        onDataChanged={async () => undefined}
        onGoSettings={() => undefined}
        onToast={() => undefined}
      />,
    );

    expect(await screen.findByText('核对并确认入库')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '确认入库' })).toBeInTheDocument();
    // 底部悬浮输入栏依然常驻可见
    expect(screen.getByPlaceholderText(/问恢复建议/)).toBeInTheDocument();
  });
});
