# TDD 验收结果 · 个人健康恢复教练（health-coach）

> 对应契约：`output/tests/TDD验收契约.md`
> 实测日期：2026-12-25
> 上线前独立复核：**零记忆只读子 Agent 独立代码复核已完成**——检出 4 个 P0 + 7 个 P1 实锤真 Bug（切厂商 Key 错发旧域名、单日 RHR 回退双算、上午运动时间被跨零点函数丢弃、补录优先级倒挂、导入 TOCTOU/重启 409、未登录 logout 吊销会话、未舍入判定与精简模式 `||`、高负荷周冷启动过滤、`manual_confirm` 前端补全、默认完整上周切周入口、`custom` 缺 baseUrl 降级），**全部 11 项均已在 commit `91a2e98` 根治并补齐回归用例全绿**。

| 验收 ID | 分级 | 状态 | 对应 Commit | 实际验证动作与真实证据 |
|---|---|---|---|---|
| `SMOKE-01` | L1 | `pass` | `91a2e98` | `npm run build`（`tsc --noEmit` 前后端 0 错 + `vite build` 380ms + `tsc server`）& `npm test`（3 文件 11 组全绿）；`3100` 真实服务 `GET /api/health` 返回 `200 {"status":"ok","db":"ready"}`，`GET /` 返回 `200`。证据：`output/tests/visual/vitest.log`、`output/tests/visual/e2e-http.log` |
| `SMOKE-02` | L1 | `pass` | `91a2e98` | 干净空 `DATA_DIR` 启动自动初始化 SQLite WAL 9 张表与 `0600` 权限 `.master.key`，支持一键载入 42 天中文示例数据体验。证据：`tests/api.integration.test.ts` + `e2e-http.log` |
| `FLOW-01` | L1 | `pass` | `91a2e98` | 登录签发 `HttpOnly` JWT 会话、30 秒引导锚点持久化、未登录 logout 返回 401 不吊销主人会话、本人登出后旧会话立即返回 `401`。证据：`tests/api.integration.test.ts` |
| `FLOW-02` | L1 | `pass` | `91a2e98` | 加密密码小米 ZIP（35 天睡眠/RHR/快走/徒步/举铁）异步解析完成，返回新增天数、去重数与 4 项覆盖率回执并持久落盘。证据：`tests/api.integration.test.ts` |
| `FLOW-03` | L1 | `pass` | `91a2e98` | 举铁 1 秒 RPE 写入 `load_au=385, rpe_is_estimated=false`，独立基准验算 30 天 `[T-30,T-1]` 基线、IQR、睡眠债、RHR 漂移、双轨 ACWR 与三组滞后对比（含上午运动归类）。证据：`tests/metrics.test.ts` |
| `FLOW-04` | L1 | `pass` | `91a2e98` | 默认选中上一个完整自然周（`2026-12-14`–`2026-12-20`），支持周切换、1 秒精力+选填体重/举铁重量、异常日反问、手动规律确认与采纳进 `rulebook_items`。证据：`tests/api.integration.test.ts`、`e2e-http.log` |
| `FLOW-05` | L1 | `pass` | `91a2e98` | 对话发一句话/传图出流内确认卡片（底栏常驻不顶替），确认前不写库、确认后落库重算；多轮教练问答持久化至 `chat_messages`。证据：`tests/api.integration.test.ts`、`tests/ui.components.test.tsx` |
| `FLOW-06` | L1 | `pass` | `91a2e98` | 趋势 7/30 天接口返回完整序列与规律本；切厂商测试连接使用对应厂商域名、脱敏展示 `sk-****9876`；导出 ZIP（7222B）含 JSON/CSV 且零明文 Key。证据：`tests/api.integration.test.ts`、`e2e-http.log` |
| `FLOW-07` | L2 | `pass` | `91a2e98` | 修改年龄/睡眠目标重算近 30 天窗口但不篡改历史归档周复盘原文；修改口令后旧会话立即返回 `401`。证据：`tests/api.integration.test.ts` |
| `FLOW-08` | L2 | `pass` | `91a2e98` | 按 PRD `R02-04` 先验门禁评估：本机缺 Python `pip3/uv` 且当前无实机小米账号扫码会话，故按门禁本期彻底裁剪不稳定云端同步开关（设置页零失效开关），由官方加密导包 + 截图/文字补录稳定承接。 |
| `RISK-01` | L2 | `pass` | `91a2e98` | 未登录直闯全部受保护 `/api/*` 均 `401`；全局连错 5 次锁 15 分钟（伪造 `X-Forwarded-For` 仍 429）；服务端重置命令解锁并吊销旧会话。证据：`tests/api.integration.test.ts` |
| `RISK-02` | L2 | `pass` | `91a2e98` | 重复导包幂等去重；无时间戳 50 分钟举铁补录后导入同日 55 分钟官方包合并为单条（时长纠偏为 55 分钟、保留用户 RPE=7 计 385 AU）；并发导入返回 `409`；错密码/脏文件事务回滚且重启自清残留 `running` 锁。证据：`tests/api.integration.test.ts` |
| `RISK-03` | L2 | `pass` | `91a2e98` | 睡眠债 `3.95h` 按精确未舍入值判黄灯；周末单日 RHR `+4.2` 不双算判黄灯、连续 2 日 `+4.0` 判红灯；`28天AU=0` 不除零；`00:30` 跨零点归前一日、中断 `<90min` 合并、午睡分离；缺 RHR 或深睡切精简模式。证据：`tests/metrics.test.ts` |
| `RISK-04` | L2 | `pass` | `91a2e98` | 小样本 `n<5` 天 / `n_weeks<3` 周硬标 `low_sample_clue`；冷启动前 3 周不污染高负荷周；规律本未执行保计数/4 周 `expired`/交替重置/2 周 `verified`/2 周无效 `failed`/加练 `load_recover` 杜绝假阳性。证据：`tests/metrics.test.ts` |
| `RISK-05` | L2 | `pass` | `91a2e98` | 脱敏过滤器剥离口令/小米账号/GPS；SQLite 中 Key 为 `enc:v1:...` `AES-256-GCM` 密文；切厂商不跨发旧域名、测试失败不覆盖原配置；LLM 报错/缺 `baseUrl` 优雅降级确定性规则周报。证据：`tests/api.integration.test.ts` |
| `RISK-06` | L2 | `pass` | `91a2e98` | 错确认短语（400）与错口令（403）拒绝清空；正确二次确认清空全部 7 张业务/对话/规律表，同时完整保留 `app_settings` 访问口令、大模型 API Key 与个人锚点。证据：`tests/api.integration.test.ts` |
| `RISK-07` | L2 | `pass` | `91a2e98` | 导入 180 天真实规模数据后冷启 SQLite + 应用并请求 `/api/dashboard` 与 `/api/trends?days=30`，端到端总耗时 `138ms`（远低于 `< 1.5s` 阈值）。证据：`tests/api.integration.test.ts` |
| `DESIGN-01` | L1 | `blocked` | `91a2e98` | 组件测试（`tests/ui.components.test.tsx`）已验核心结构与底栏常驻，且 `output/tokens.css` 单源引用已核验；但本机无头 Chromium 缺宿主系统库 `libasound.so.2` 无法自动截屏，**需用户在真实浏览器打开 `http://127.0.0.1:3100`（桌面与 412px 手机视图）肉眼确认最终视觉**。 |
| `DESIGN-02` | L2 | `blocked` | `91a2e98` | 组件测试已验设置页默认折叠 `Base URL`/模型 ID 且脱敏展示掩码；同上受本机缺 `libasound.so.2` 限制无法自动截屏，需用户在真实浏览器核验次要页面视觉。 |
