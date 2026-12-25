# AI · 项目纪要

- 项目目标 & 约束：为个人（OPPO 手机 + 小米手环/小米运动健康）打造睡眠与运动恢复管理教练（一期聚焦快走、徒步、举铁 × 睡眠恢复，每周一次交叉复盘；二期预留饮食扩展；零手填痛点，国行环境无 Health Connect，微信运动不作为主数据源）。

## 当前状态
- ✅ 已完成：
  - 第 1 步《解题方案书》及投屏汇报材料（已完成汇报并确认）。
  - 第 2 步《PRD详细版.md》（已通过双路零记忆金鱼盲审并确认）。
  - 第 3 步《设计方案.md》、设计宪法（`output/DESIGN.md`）、单源 Token（`output/tokens.css`）及双风格抛弃式原型（已确认）。
  - 第 4 步《TDD验收契约.md》（19 条验收行与一键真跑剧本）。
  - 第 5 步**全栈成品开发 + 纯浏览器本地 PWA 升级（GitHub Pages 发布）**：`npm run typecheck` + `npm test`（4 文件 13 组用例全绿，覆盖纯浏览器 IndexedDB 闭环与服务端集成）；支持用户直接打开 `https://ygp852.github.io/health-coach/` 免服务器使用（数据全留手机本地、浏览器本地解压小米加密 ZIP 与直连国内大模型），同时完整保留 Docker 后端部署能力。
- ▶️ 进行中：已三通道正式上线——**安卓原生安装包（APK）** `http://124.220.175.49/health/downloads/LaoYangAiJianKang.apk`（`apk-v1.0.0-b1`，7.0 MB，实测 HTTP 200 + `application/vnd.android.package-archive`，GitHub Release 备用直链 `https://github.com/ygp852/health-coach/releases/tag/apk-v1.0.0-b1`）、腾讯云高速网页 **`http://124.220.175.49/health/`** 及 GitHub Pages **`https://ygp852.github.io/health-coach/`**，等待用户在 OPPO 手机安装并导入小米数据包实测。
- ⏸️ 待办：用户真实小米导出包上传实测；按需一键 `docker compose up -d` 部署至个人轻量云供 OPPO 手机外网直连。
- ❓ 待确认：无。

## 关键决策记录
- 核心目标与复盘节拍｜背景：小米运动健康各模块孤立、只给单日睡眠分｜结论：一期聚焦「科学安排运动与恢复」，默认复盘上一个完整自然周（支持切周），下周微调 1–2 件动作｜来源：用户
- 主力运动与负荷模型｜背景：快走/徒步 + 举铁，手环心率低估举铁疲劳｜结论：双轨同量纲负荷分 AU（快走/徒步心率映射 + 举铁 1 秒 4 档 RPE），28 天慢性负荷按实际有效佩戴日归一化防缺失周虚报过载｜来源：用户+AI
- 数据采集路线与部署｜背景：国行小米无官方 API/Health Connect；本机缺 Python pip 与实机小米会话｜结论：官方加密 ZIP/JSON/CSV 异步导入 + 手机截图/文字确认卡片双通道；开源云端同步按 PRD `R02-04` 先验门禁本期裁剪不留失效开关；单人口令全局 5 次防暴破锁 + Docker 轻量私有部署｜来源：用户+实测门禁
- SQLite 原生版本实测修正｜背景：`better-sqlite3@13.2.0` 在 Node 22.12 上触发 SIGSEGV｜结论：实测锁定 `better-sqlite3@11.10.0`（Node 22 零报错零警告）并同步更新《设计方案.md》｜来源：AI（实测修正）
- 腾讯云公网部署｜背景：用户要求上传至腾讯云轻量服务器 `124.220.175.49`｜结论：以 `VITE_BASE_PATH=/health/` 打包上传至 `/var/www/laoyang-health`，Caddy 新增 `/health` 永久重定向与 `/health/*` 独立静态路由并热重载（改前已备份原配置），全量实测 `/health/` 及原有 4 个站点全部 HTTP 200｜来源：用户
- 品牌与图标定型｜背景：用户确定 App 名称并上传真实照片生成 3 版卡通头像｜结论：正式更名为「老杨爱健康」，选用方案 3（活力 Q 版举铁风）生成全套 180/192/512 PNG 桌面 PWA 图标与应用内头像并同步发布上线｜来源：用户拍板
- 纯网页本地版发布｜背景：用户需像 `poker-ledger` 一样直接点开永久 HTTPS 网址免服务器使用｜结论：前端接入 Dexie IndexedDB + 浏览器本地 `@zip.js` 解压 + `OpenAI(dangerouslyAllowBrowser)` 直连，开箱免密进 30 秒基准设置（可在「我的」按需开启本地隐私锁），配置 `.github/workflows/deploy-pages.yml` 自动发布至 `https://ygp852.github.io/health-coach/`｜来源：用户拍板
- 独立代码复核根治记录｜背景：上线前零记忆只读子 Agent 复核｜结论：一次性根治 4 个 P0（切厂商 Key 防错发旧域名、RHR 不回退双算、上午运动时间不丢失、补录优先级降为 10 便于官方包纠偏）与 7 个 P1（异步导入锁防 TOCTOU 与重启死锁、logout 需鉴权、精确未舍入判定与精简模式 `||`、高负荷周 21 天过滤、`manual_confirm` 前端补全、默认上周完整复盘窗、`custom` 缺 baseUrl 降级）｜来源：AI（独立复核）
- 安卓安装包打包与腾讯云直链发布｜背景：用户要求为「老杨爱健康」提供安卓 APK 安装包｜结论：采用 Capacitor 6（`com.laoyang.healthcoach`）直连 `http://124.220.175.49/health/` 支持后续自动热更新，内嵌方案 3 举铁 Q 版桌面图标与安全区前景图；通过 `.github/workflows/build-android-apk.yml` 云端编译发布 `apk-v1.0.0-b1`（7,373,758 字节）并同步至腾讯云 `/var/www/laoyang-health/downloads/LaoYangAiJianKang.apk`；验证时顺手修补了被并行部署覆盖的 `/health/*` Caddy 路由并确认全部 6 个入口均 HTTP 200｜来源：用户拍板

## 待解决问题
- 本机无头 Chromium 缺少宿主共享库 `libasound.so.2`，`DESIGN-01/02` 在台账中如实标注 `blocked`（待用户真实浏览器打开 `http://127.0.0.1:3100` 肉眼确认）。
- 用户收到小米官网导出的真实压缩包后，可直接点击首页右上角上传图标实测真实字段解析。
