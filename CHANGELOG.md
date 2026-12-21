# 更新日志

> **维护规则（硬性）**
> 1. 每次部署后**必须**在这里追加一行，不能事后补写没发生过的版本。
> 2. 版本号单双号：**master = 奇数**（v105/v107…），**并行会话 = 偶数**（v106/v108…）。
> 3. 归属不确定的条目，会话列写「未知」，不要瞎猜。
> 4. 摘要一句话说清"能感知到什么变化"，不要写实现细节；实现细节放提交信息里。

## 从 v105 起

| 版本 | 日期 | 会话 | 改动摘要 | 影响面 | 验证方式 |
|---|---|---|---|---|---|
| v289 | 2026-12-20 | 未知 | 终端 DSH 完成推送与点击回到原 pane，新增复制、清屏、字号和主题切换，合并轮询并缓存历史解析结果 | 第三波 · 终端与通知（sw v290，本地未部署） | preflight、全量单测与 preview-bundle 宿主和 SW 测试通过 |
| v287 | 2026-12-20 | 未知 | 发送失败可保留附件重试，断线自动重连且不重复显示回复，重新打开回到上次会话 | 会话、终端与启动 | 第二波冒烟、全量单测、preflight 与 preview-bundle 测试 |
| v285 | 2026-12-20 | 未知 | 快速切换会话和终端时隔离消息与草稿，换网后恢复实时进度，弱网断连时显示真实状态 | 会话、终端、网络与预览 | preflight、全量单测与 preview-bundle 宿主和 SW 测试 |
| v283 | 2026-12-20 | 未知 | 端口预览可发现只支持 GET、仅监听 IPv6 或启动较慢的本地服务，插件未生效时会提示重启桌面端 | 端口预览 | preflight、全量单测与 preview-bundle 宿主和 SW 测试 |
| v281 | 2026-12-17 | main | 补充 Codex 额度识别与展示（5h/周限额）；修复 preview-bundle 在 DSH 0.3.x 宿主下缺 auth:anonymous 导致端口预览 401 的问题 | 全员 | preflight 通过；全量单测与 preview-bundle 单测全绿 |
| v279 | 2026-12-17 | main | 修复 terminal.js 漏导出 openTerminal；配对页支持 dsh-mobile-plugin 0.5.194+ 协议 v2 加密二维码/票据配对；适配 0.5.194 补丁检查 | 全员 | preflight 通过；全量单测全绿 |
| v277 | 2026-12-16 | main | 会话列表与未读区与 DSH 桌面端工作区对齐：自动隐藏子代理与未登记的 Agent/CLI 会话；lan-server 剥离 Sec-Fetch-* 头修复 iOS Safari 直连 403 | 全员 | node scripts/preflight.mjs 通过；单测通过 |
| v275 | 2026-12-16 | main | 修复保留终端 Token 时无法进入 DSH 配对页的死锁：顶部未配对胶囊与设置页新增配对入口，配对后立即探测局域网直连，lan-server 反代剥离外部 Origin 防 403 | 全员 | node scripts/preflight.mjs 通过；单测通过 |
| v273 | 2026-12-16 | main | 兼容新版 DSH 桌面端：局域网探活在 /api/mobile/v1/health 返回 401 时自动回退 /healthz，修复局域网直连无法切入的问题 | 全员 | node scripts/preflight.mjs 通过；net-ensure.test.mjs 7/7 通过 |
| v271 | 2026-12-15 | main | 打开 PWA 或回到前台时若局域网直连不可达，自动经由本机 bridge 拉起局域网服务并重签证书后复探切入直连 | 全员（已配 bridge_token 时生效，其余无感知） | node scripts/preflight.mjs 通过；net-ensure.test.mjs 5/5 通过 |
| v261 | 2026-11-29 | main | 统一 ACP 多模型接入（Antigravity / DSH ACP）、新会话厂商→模型→强度三步选择、DeepSeek 余额与 Gemini/Claude 5h/周限额进度条卡片 | 全员（原 DSH 会话不受影响） | 预览 /preview/acp/ 真机验收通过；26 项单测通过 |
| v195 | 2026-11-23 | lead | 修复点通知进入会话后输入框停在屏幕中间、下方留白（从后台/通知回来时重新校正可视高度） | 全员 | 模拟旧 --vvh 后触发 pageshow，高度恢复到 932；真机点推送进入验证 |
| v172 | 2026-11-22 | lead | 界面收口：设置改二级页（连接方式三档回归/通知开关/统计），会话列表搜索常驻并按 tab 过滤，抽屉与文件面板去 emoji，会话页左上角返回列表 | 全员 | 预览 ui-drawer-panel 真机尺寸逐屏验收；node --check 通过 |
| v164 | 2026-11-22 | lead | 界面重做：底部 Tab（会话/文件/设置）、大标题会话列表（未读区+分组徽标）、文件页（盘符/多选引用/全屏预览）、composer 三 chip + 权限、sheet 统一外观、纸面/碳黑双皮肤（支持跟随系统） | 全员 | 预览 ui-paper-carbon 真机尺寸逐屏验收；node --check 通过 |
| v117 | 2026-11-21 | master | 推送三类打通（审批/完成/失败）；设置里可切换「完成时总是推送」；推送服务补请求日志与门控 | 手机通知 | 杀 App 后触发审批应收到；切走超过 60 秒后本轮结束应收到完成推送 |
| v105 | 2026-11-21 | master | 版本号改为单双号约定并纠正到奇数段；打开会话一律落到最新一条 | 全员 | 杀进程重开 → 点任意会话 → 应看到最新消息 |
| v105 | 2026-11-21 | master | 通知点击深链修复（收尾）：SW 用 Cache Storage 存待打开会话，页面启动/回前台时消费 | 手机通知 | 杀掉 App 点通知 → 应进入对应会话；不杀时同样 |
| v105 | 2026-11-21 | master | 新增「推送诊断」入口（☰ 菜单），显示 SW 状态、权限、便条内容 | 排障用 | 点开后应看到四行以上状态 |
| v109 | 2026-11-21 | master | 终端会话支持关闭：列表里点 × 确认后关闭该 tab | PWA 左栏「终端」分组 + /agents 桥接 | 本地 curl 建/关 tab 通过；线上 v109 / sw v110 校验 |
| v115 | 2026-11-21 | feature/lan | ☰ 新增「连接方式」：自动 / 仅中转 / 仅局域网；自动档探测到局域网就把 API 基址切到内网，断了自动回中转。同时补 http 局域网下 `crypto.randomUUID` 缺失的兜底 | 手机端菜单；所有 API 与 SSE 的请求前缀 | 本地 v115 渲染通过；线上 `VERSION` app=v115 / sw=dsh-mobile-v116 / commit=0de3981，服务器与公网均校验到 v115。**实切需先装自签证书**（`pwa-c\lan-cert.ps1`），未装时自动档只会停在"中转" |

## v105 之前

历史提交见 `git log`。**注意**：v105 之前两端共用同一号段（都从 v1 往上加），
线上版本号无法可靠区分是谁发的，所以这里不回溯补写，避免记录出错。

---

## 已知未闭环（截至 v105）

| 项 | 状态 | 备注 |
|---|---|---|
| 插件把审批/完成事件推给手机 | ⏳ 代码已就位、已用 Node harness 验证 | 需要 DSH 重启才加载（当前进程从早 08:30 未重启） |
| 完成类推送与角标数字一致 | 🟡 另一会话已实现宿主算 badge | 需重启后观察是否还会跳变 |
| 长会话虚拟列表 | ❌ 未做 | 目前分窗 120 条 |
| Web Push 订阅接口鉴权 | ❌ 未做 | 当前任何人可订阅（拿到会话标题/审批内容），应校验设备凭据 |

| v119 | 2026-11-21 | master | 推送门控改为「在场即静默」：前台每 20 秒续心跳，所有类型推送都受门控；设置里的完成类开关作为例外 | 手机通知 | 在 App 内触发审批应静默（日志 skipped:in-app）；切走 90 秒后本轮结束应收到推送 |
| v121 | 2026-11-21 | master | 推送门控最终形态：审批与完成永远响；其他类型在 App 内静默 | 手机通知 | App 内触发审批仍收到；提问类在 App 内静默 |
| v123 | 2026-11-21 | master | 提问类也永远推送（门控默认关闭，可配 GATED_KINDS）；/push/subscribe 与 /push/unsubscribe 要求设备凭据 | 手机通知 + 安全 | 订阅时不带凭据应 401；带凭据 200 |
| v125 | 2026-11-21 | master | agents 终端 P0：流式输出、停止、复制、busy 状态；token 改 postMessage 握手（不进 URL/日志），响应加 no-referrer/nosniff | 手机 PWA 终端 + /agents 桥接 | 线上 VERSION app=v125 / sw=dsh-mobile-v126；smoke OK；iframe src 已无 token；停止/复制实测 |
| v127 | 2026-11-22 | master | 会话内权限切换：composer 权限 chip，支持工作区写入 / 完全访问（走宿主 /permission 命令） | 手机 PWA 会话 | chip 显示当前档位；切 full 后 chip 变红且命令生效，切回 workspace-write 恢复；preflight + GitHub Actions 通过 |
| v129 | 2026-11-22 | master | 终端体验重做：聊天视图按 Instrument Paper 设计、iOS 键盘输入移到 PWA 外层（无 ^∨✓ 辅助栏、输入框贴键盘）、新会话回到启动页、终端 DSH 会话独立 home 不再污染工作区 | 手机 PWA 终端 + /agents 页 | preview v131 真机验收通过；WebKit 440×956 全流程（启动/流式/停止/复制/终端）；smoke OK；主 DSH sessions 数量不变 |
| v165 | 2026-11-22 | master | 会话阅读体验：消息内多图左右滑、md 文件预览、移除键盘诊断、会话菜单减负、未读 tag 后置 | 手机 PWA 会话/文件查看器 | 用户验收通过；截图见 verify-v165；preflight + PR #19 通过 |
| v167 | 2026-11-22 | master | 终端键盘修复：浮层全屏不透明、composer 钉到 visualViewport、iframe 高度随 composer、聊天自动贴底 | 手机 PWA 终端 + /agents | preview v137 用户验收；主屏 PWA 键盘弹起无透出、最后一条消息不被遮挡 |
| v173 | 2026-11-22 | master | 会话菜单图标补全（未登记图标兜底）；取消置顶改为本地即时更新，失败回滚 | 手机 PWA 会话列表 | 本地右键菜单四个图标齐全；取消置顶置顶数 8→7 立即生效，重新置顶恢复 |
| v175 | 2026-11-22 | master | 二级页返回箭头移到标题左侧；文件多选未选项显示空框；抽屉设置按钮改为滑杆图标并直接进设置页 | 手机 PWA 设置/文件/抽屉 | 推送诊断返回在左；文件选择所有行有空框；设置入口不再打开关于菜单 |
| v177 | 2026-11-22 | master | composer 底部 plus/chips/发送键垂直对齐：清掉 `.chips` 不对称 padding | 手机 PWA 输入框 | getBoundingClientRect 实测 plus/sendgroup top 791.953、chips top 793.953，中心一致 |

| v179 | 2026-11-22 | master | 通知点击跳转加固：冷启动时多次重试读「待打开便条」；推送服务日志补 sessionId | 手机通知 | 杀 App 点通知应稳定进入对应会话 |
| v179 | 2026-11-22 | master | /push/healthz 不再公开订阅数；部署脚本清理死代码 | 安全 | 无密钥请求 healthz 应看不到 subs |
| v181 | 2026-11-22 | master | 前台点通知也会跳会话：页面可见时每 2 秒轮询便条 + focus 立即读；SW 给所有窗口发消息 | 手机通知 | App 内点通知应进入对应会话 |
| v197 | 2026-11-23 | master | 终端建会话兜底：herdr 重启后没有 workspace 时自动创建并重试，修复 502/工作区丢失后建终端失败 | 手机 PWA 终端 | 公网 /agents/tab/create 返回 200；VPS 隧道健康 |
| v199 | 2026-11-24 | master | 发送中切换会话串台：send() 捕获 sid，消息/草稿/loadMessages 绑定原会话 | 手机 PWA 会话发送 | 代码走查不再用全局 sessionId 发送；切走后只 toast 原会话 |
| v221 | 2026-11-24 | master | 配对页粘贴按钮：配对码/恢复链接都支持从剪贴板一键粘贴 | 配对登录 | 无头浏览器可见粘贴按钮；布局不溢出 |
| v223 | 2026-11-24 | master | 配对页可滚动：`.pair` 使用 --vvh + overflow-y:auto + 安全区 padding，键盘不再遮挡 | 配对登录 | clientHeight=564 scrollHeight=622 overflow=auto |
| v259 | 2026-11-28 | main | 终端新建对话与 Gemini (agy) 支持：终端 Tab 常驻显示与未配/401 引导卡、新建终端 4 选 1 启动方式、启动页三卡片、顶栏 ＋ 全模式新建对话、agy transcript 直读 Markdown 气泡 + 思考态 + 终端折行 | 手机 PWA 终端 Tab + /agents 页 + agents/bridge.mjs | 独立子代理全 PASS（REPORT.md）；公网 /agents 真跑 herdr --kind agy + live transcript 直读通过；用户真机确认可合并 |
