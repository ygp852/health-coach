import OpenAI from 'openai';
import {
  ExtractDraftItemSchema,
  LlmWeeklyReviewOutputSchema,
  type ExtractDraftItem,
  type LlmWeeklyReviewOutput,
  type RulebookItem,
  type WeeklyMetricsSnapshot,
} from '../shared/contracts.js';
import type { LlmRuntimeConfig } from './db.js';
import { addDays, buildRuleFallbackReview, classifySportCategory } from './domain/metrics.js';

export interface LlmGateway {
  testConnection(config: LlmRuntimeConfig, checkVision: boolean): Promise<{ ok: boolean; message: string }>;
  generateWeeklyReview(params: {
    config: LlmRuntimeConfig;
    snapshot: WeeklyMetricsSnapshot;
    rulebook: RulebookItem[];
    energyScore: number;
    weightKg?: number | null;
    strengthNote?: string | null;
  }): Promise<{ report: LlmWeeklyReviewOutput; isRuleFallback: boolean; fallbackReason?: string }>;
  extractFromInput(params: {
    textConfig: LlmRuntimeConfig;
    visionConfig: LlmRuntimeConfig;
    text?: string;
    imagesBase64?: string[];
    todayDate: string;
  }): Promise<{ drafts: ExtractDraftItem[]; warning?: string }>;
  chatWithCoach(params: {
    config: LlmRuntimeConfig;
    message: string;
    history: Array<{ role: 'user' | 'assistant'; content: string }>;
    contextSnapshot: WeeklyMetricsSnapshot | null;
    rulebook: RulebookItem[];
  }): Promise<{ reply: string; degraded?: boolean }>;
}

const LLM_TIMEOUT_MS = 30_000;

/** 剥离可能夹带的隐私敏感字段（RULE-08：零口令、零账号、零 GPS 经纬度） */
export function sanitizeForLlm<T>(obj: T): T {
  const str = JSON.stringify(obj, (key, value) => {
    const k = key.toLowerCase();
    if (
      k.includes('password') ||
      k.includes('passcode') ||
      k.includes('apikey') ||
      k.includes('api_key') ||
      k.includes('token') ||
      k.includes('xiaomi') ||
      k.includes('gps') ||
      k.includes('latitude') ||
      k.includes('longitude') ||
      k === 'lat' ||
      k === 'lng'
    ) {
      return undefined;
    }
    return value;
  });
  return JSON.parse(str) as T;
}

function extractJsonBlock(raw: string): string {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(raw);
  if (fenced) return fenced[1].trim();
  const start = raw.indexOf('{');
  const end = raw.lastIndexOf('}');
  if (start !== -1 && end !== -1 && end > start) {
    return raw.slice(start, end + 1);
  }
  const arrStart = raw.indexOf('[');
  const arrEnd = raw.lastIndexOf(']');
  if (arrStart !== -1 && arrEnd !== -1 && arrEnd > arrStart) {
    return raw.slice(arrStart, arrEnd + 1);
  }
  return raw.trim();
}

/** 轻量本地中文规则解析：无大模型 Key 或文字快捷补录时可直接出高准度确认卡 */
export function parseQuickTextDrafts(text: string, todayDate: string): ExtractDraftItem[] {
  const drafts: ExtractDraftItem[] = [];
  const t = text.trim();
  if (!t) return drafts;

  let date = todayDate;
  if (t.includes('昨天') || t.includes('昨晚')) date = addDays(todayDate, -1);
  else if (t.includes('前天')) date = addDays(todayDate, -2);
  const explicitDate = /(\d{4}-\d{2}-\d{2})/.exec(t);
  if (explicitDate) date = explicitDate[1];

  // 1. 体重识别
  const weightMatch = /体重\s*[:：]?\s*(\d{2,3}(?:\.\d{1,2})?)\s*(?:kg|公斤|千克)?/i.exec(t);
  if (weightMatch) {
    const w = Number(weightMatch[1]);
    if (w >= 30 && w <= 200) {
      drafts.push({
        kind: 'vitals',
        date,
        title: `体重 ${w} kg`,
        hasExactTime: false,
        note: null,
        vitals: { weightKg: w },
      });
    }
  }

  // 2. 外部标签识别
  const hitTags: string[] = [];
  if (t.includes('加班') || t.includes('熬夜')) hitTags.push('加班熬夜');
  if (t.includes('咖啡')) hitTags.push('下午喝咖啡');
  if (t.includes('喝酒') || t.includes('饮酒') || t.includes('啤酒') || t.includes('红酒')) hitTags.push('晚间饮酒');
  if (t.includes('压力') || t.includes('焦虑')) hitTags.push('情绪压力');
  if (t.includes('酸痛') || t.includes('腿酸')) hitTags.push('肌肉极度酸痛');
  if (hitTags.length > 0 && !/要不要|该不该|能不能|\?|？/.test(t)) {
    drafts.push({
      kind: 'tag',
      date,
      title: `干扰标签：${hitTags.join('、')}`,
      hasExactTime: false,
      note: t.slice(0, 80),
      tag: { tags: hitTags, note: t.slice(0, 80) },
    });
  }

  // 3. 运动识别（举铁 / 练背 / 练腿 / 力量 / 快走 / 徒步 / 跑步）
  const sportRegex = /(练背|练腿|练胸|练肩|举铁|力量训练|自由训练|徒步|快走|健走|跑步|骑行|游泳)/;
  const sportHit = sportRegex.exec(t);
  const minMatch = /(\d{1,3})\s*(?:分钟|min)/i.exec(t);
  const hourMatch = /(\d(?:\.\d)?)\s*(?:小时|h)/i.exec(t);

  if (sportHit && (minMatch || hourMatch) && !/要不要|该不该|\?|？/.test(t)) {
    const durationMin = minMatch ? Number(minMatch[1]) : Math.round(Number(hourMatch![1]) * 60);
    if (durationMin > 0 && durationMin <= 480) {
      const sportType = sportHit[1];
      const category = classifySportCategory(sportType);
      let rpeScore: number | null = null;
      if (t.includes('力竭') || t.includes('练废') || t.includes('极限')) rpeScore = 9;
      else if (t.includes('很吃力') || t.includes('很累') || t.includes('挺累') || t.includes('吃力')) rpeScore = 7;
      else if (t.includes('适中') || t.includes('还行') || t.includes('中等')) rpeScore = 5;
      else if (t.includes('轻松') || t.includes('恢复走')) rpeScore = 3;

      drafts.push({
        kind: 'workout',
        date,
        title: `${sportType} ${durationMin} 分钟`,
        hasExactTime: false,
        note: t.slice(0, 80),
        workout: {
          category,
          sportType,
          durationMin,
          rpeScore,
        },
      });
    }
  }

  return drafts;
}

export class OpenAiCompatibleGateway implements LlmGateway {
  private createClient(config: LlmRuntimeConfig): OpenAI {
    if (!config.apiKey || !config.baseUrl) {
      throw new Error('尚未配置大模型 API Key 或服务地址');
    }
    return new OpenAI({
      apiKey: config.apiKey,
      baseURL: config.baseUrl,
      timeout: LLM_TIMEOUT_MS,
      maxRetries: 0,
    });
  }

  async testConnection(config: LlmRuntimeConfig, checkVision: boolean): Promise<{ ok: boolean; message: string }> {
    if (!config.apiKey) {
      return { ok: false, message: '请先填写 API Key' };
    }
    if (!config.baseUrl || !config.model) {
      return { ok: false, message: '请填写完整的模型名称与接口地址' };
    }
    try {
      const client = this.createClient(config);
      const res = await client.chat.completions.create({
        model: config.model,
        max_tokens: 16,
        messages: [{ role: 'user', content: '回复 OK 两个字母即可' }],
      });
      const content = res.choices[0]?.message?.content ?? '';
      if (!content) {
        return { ok: false, message: '模型返回空内容，请检查模型名称是否正确' };
      }
      if (checkVision && config.provider === 'deepseek' && !config.model.toLowerCase().includes('vl')) {
        return {
          ok: false,
          message: '当前所选 DeepSeek 文本模型不支持图片视觉识别，请单独配置通义千问 VL / 豆包视觉模型或改用文字补录',
        };
      }
      return { ok: true, message: `连接成功（${config.model}）` };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes('401') || msg.includes('403') || msg.toLowerCase().includes('auth')) {
        return { ok: false, message: '鉴权失败（401/403），请检查 API Key 是否有效或余额是否充足' };
      }
      return { ok: false, message: `连接失败：${msg.slice(0, 120)}` };
    }
  }

  async generateWeeklyReview(params: {
    config: LlmRuntimeConfig;
    snapshot: WeeklyMetricsSnapshot;
    rulebook: RulebookItem[];
    energyScore: number;
    weightKg?: number | null;
    strengthNote?: string | null;
  }): Promise<{ report: LlmWeeklyReviewOutput; isRuleFallback: boolean; fallbackReason?: string }> {
    if (!params.config.apiKey || !params.config.model || !params.config.baseUrl) {
      return {
        report: buildRuleFallbackReview(params.snapshot),
        isRuleFallback: true,
        fallbackReason: '大模型 API Key、模型名或接口地址未完整配置，已自动呈现确定性规则周报',
      };
    }

    const sanitizedPayload = sanitizeForLlm({
      week: { start: params.snapshot.weekStart, end: params.snapshot.weekEnd, isPartialWeek: params.snapshot.isPartialWeek },
      energyScore: params.energyScore,
      optionalBody: { weightKg: params.weightKg ?? null, strengthNote: params.strengthNote ?? null },
      metrics: params.snapshot,
      verifiedRulebook: params.rulebook.filter((r) => r.status === 'verified' || r.status === 'verifying_1'),
    });

    const systemPrompt = [
      '你是一名严谨的个人运动与睡眠恢复教练。',
      '铁律 1：禁止自行重新计算 ACWR、睡眠债、静息心率漂移或更改 statusLight 红黄绿灯，所有数值严格引用输入 JSON。',
      '铁律 2：任何 confidence 为 low_sample_clue 的对比，只能措辞为“初步线索（样本不足，待下周继续观察）”，禁止写为确定元凶。',
      '铁律 3：必须只输出合法 JSON，严格匹配如下字段：',
      '{"summarySentences":["..."],"suspects":[{"title":"...","detail":"...","confidence":"high|low_sample_clue"}],"tips":[{"title":"...","triggerCondition":"...","nextWeekAction":"...","expectedIndicator":"...","sampleNote":"...","verifyType":"workout_end_before|weekly_au_range|sleep_start_before|manual_confirm","verifyParams":{"beforeTime":"19:30","minAu":600,"maxAu":900},"targetMetric":"recovery_improve|load_recover"}]}',
      '只给 1–2 条最核心的下周微调锦囊，大白话、不写鸡汤。',
    ].join('\n');

    let lastError = '';

    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const client = this.createClient(params.config);
        const res = await client.chat.completions.create({
          model: params.config.model,
          temperature: 0.3,
          messages: [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: JSON.stringify(sanitizedPayload) },
          ],
        });
        const raw = res.choices[0]?.message?.content ?? '';
        const parsedJson = JSON.parse(extractJsonBlock(raw)) as unknown;
        const validated = LlmWeeklyReviewOutputSchema.parse(parsedJson);
        return { report: validated, isRuleFallback: false };
      } catch (err) {
        lastError = err instanceof Error ? err.message : String(err);
      }
    }

    return {
      report: buildRuleFallbackReview(params.snapshot),
      isRuleFallback: true,
      fallbackReason: `大模型调用失败或格式异常，已自动降级规则周报（${lastError.slice(0, 80)}）`,
    };
  }

  async extractFromInput(params: {
    textConfig: LlmRuntimeConfig;
    visionConfig: LlmRuntimeConfig;
    text?: string;
    imagesBase64?: string[];
    todayDate: string;
  }): Promise<{ drafts: ExtractDraftItem[]; warning?: string }> {
    const hasImages = Boolean(params.imagesBase64 && params.imagesBase64.length > 0);
    const localDrafts = params.text ? parseQuickTextDrafts(params.text, params.todayDate) : [];

    // 纯文字且本地规则已命中，零延迟直接出确认卡
    if (!hasImages && localDrafts.length > 0 && !params.textConfig.apiKey) {
      return { drafts: localDrafts };
    }

    const activeConfig = hasImages ? params.visionConfig : params.textConfig;
    if (!activeConfig.apiKey || !activeConfig.model) {
      if (hasImages) {
        return {
          drafts: [],
          warning: '尚未配置支持识图的大模型 API Key，请先去设置页配置视觉模型或直接输入一句话文字补录',
        };
      }
      return {
        drafts: localDrafts,
        warning: localDrafts.length === 0 ? '未识别到明确的运动/体重/标签数值，可写明如“今天练背 50 分钟很吃力”或配置大模型 Key' : undefined,
      };
    }

    if (hasImages && activeConfig.provider === 'deepseek' && !activeConfig.model.toLowerCase().includes('vl')) {
      return {
        drafts: [],
        warning: '当前主模型为纯文本模型，暂不支持图片识图；请在设置页单独配置视觉识图模型（如通义千问 VL），或改用一句话文字补录',
      };
    }

    try {
      const client = this.createClient(activeConfig);
      const userParts: OpenAI.Chat.Completions.ChatCompletionContentPart[] = [
        {
          type: 'text',
          text: `今天日期是 ${params.todayDate}。请从以下用户输入/小米运动健康截图中抽取运动、睡眠、静息心率/体重或干扰标签，仅输出 JSON 数组（每项满足 ExtractDraftItem: kind[workout|sleep|tag|vitals], date YYYY-MM-DD, title, hasExactTime, workout/sleep/tag/vitals）。如果没有可记录的数据返回 []。\n用户文字：${params.text ?? '（无）'}`,
        },
      ];
      if (params.imagesBase64) {
        for (const img of params.imagesBase64.slice(0, 5)) {
          const url = img.startsWith('data:') ? img : `data:image/jpeg;base64,${img}`;
          userParts.push({ type: 'image_url', image_url: { url } });
        }
      }

      const res = await client.chat.completions.create({
        model: activeConfig.model,
        temperature: 0.1,
        messages: [{ role: 'user', content: userParts }],
      });
      const raw = res.choices[0]?.message?.content ?? '[]';
      const parsed = JSON.parse(extractJsonBlock(raw)) as unknown;
      const arr = Array.isArray(parsed) ? parsed : [parsed];
      const valid: ExtractDraftItem[] = [];
      for (const item of arr) {
        const chk = ExtractDraftItemSchema.safeParse(item);
        if (chk.success) valid.push(chk.data);
      }
      return {
        drafts: valid.length > 0 ? valid : localDrafts,
        warning: valid.length === 0 && hasImages ? '未能从截图中识别到明确数据，请换一张清晰的小米睡眠/运动汇总页或改用文字补录' : undefined,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        drafts: localDrafts,
        warning: hasImages
          ? `视觉识图调用失败（${msg.slice(0, 60)}），请检查视觉模型 Key 或改用一句话文字补录`
          : localDrafts.length > 0
            ? undefined
            : `大模型抽取失败（${msg.slice(0, 60)}）`,
      };
    }
  }

  async chatWithCoach(params: {
    config: LlmRuntimeConfig;
    message: string;
    history: Array<{ role: 'user' | 'assistant'; content: string }>;
    contextSnapshot: WeeklyMetricsSnapshot | null;
    rulebook: RulebookItem[];
  }): Promise<{ reply: string; degraded?: boolean }> {
    // 医疗红线优先检测
    if (/胸痛|心悸|昏厥|呼吸困难|急性撕裂|剧烈疼痛/.test(params.message)) {
      return {
        reply:
          '你提到的症状（胸痛/持续心悸/急性损伤）超出运动恢复参考范围，请立即停止运动并尽快前往医院就诊排查，切勿硬扛训练。',
      };
    }

    if (!params.config.apiKey || !params.config.model) {
      return {
        reply: '当前尚未配置大模型 API Key，请前往「我的 → 大模型配置」填写国内模型 Key 并测试连通后，即可启用自由对话教练。',
        degraded: true,
      };
    }

    const sanitizedContext = sanitizeForLlm({
      recentWeek: params.contextSnapshot,
      verifiedRulebook: params.rulebook.filter((r) => r.status === 'verified'),
    });

    try {
      const client = this.createClient(params.config);
      const res = await client.chat.completions.create({
        model: params.config.model,
        temperature: 0.4,
        messages: [
          {
            role: 'system',
            content:
              '你是用户的私人运动与睡眠恢复教练。回答简洁务实，必须明确区分【基于你近期数据的发现】与【通用运动建议】，严格引用上下文中代码算好的真实数字，不编造数字，不做医疗诊断。\n上下文数据：' +
              JSON.stringify(sanitizedContext),
          },
          ...params.history.slice(-10),
          { role: 'user', content: params.message },
        ],
      });
      const reply = res.choices[0]?.message?.content?.trim();
      if (!reply) throw new Error('模型返回空回复');
      return { reply };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        reply: `大模型暂时无法响应（${msg.slice(0, 80)}）。你可以前往「我的 → 大模型配置」点击一键测通检查 Key 或余额。`,
        degraded: true,
      };
    }
  }
}
