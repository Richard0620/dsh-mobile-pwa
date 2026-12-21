# DSH Mobile PWA —— 优化清单与进度（唯一台账）

> **所有会话、子代理都只改这一份。** 开工前先读；完成一项或发版后立刻更新状态，不要另建清单，也不要只把进度写在聊天里。
>
> 最后更新：2026-12-20 · 本地版本 **v289 / sw v290**（第三波完成，未部署）
> 本轮新增：用无头浏览器（agent-browser，不碰鼠标）在 430×932 / 320×672、明暗两套主题下走查全站，新增 1.4、2.28–2.34 与 P3 一条；截图在 `_screenshots/qa-20261122/`
> 代码主目录：`D:\Vibe\PWA\pwa`（`main`，主会话负责合并与部署）；**`index.html` 已是构建产物**，改前端要动 `src/` 再 `node scripts/build.mjs`

---

## 0. 协作约定（多会话必读）

| 事项 | 规则 |
|---|---|
| 仓库 / 工作区 | `pwa` = `main`（主会话，合并 + 部署）；并行目录见下表「并行分支分配」；旧目录 `pwa-b`/`pwa-c` 已回收，`pwa-d` = `feature/preview-env`，`pwa-f` = detached（preview 用） |
| **设计先行**（2026-11-25 新规） | **所有页面改造**（新页面/新卡片/布局/交互）必须先出 `docs/design/<编号-名称>/` 设计稿 + 截图，**用户确认 OK 后才动 `index.html`**。纯不可见改动（缓存/传输/宿主路由）免设计稿，但仍要写清验证与回滚。详见 `AGENT-RULES.md` 同名章节 |
| 待办台账 | **本文**。新优化点加进对应优先级；完成后改状态并写版本，不允许只记在聊天里。**只有主会话能改本文**，并行分支在回报里写状态 |
| 状态标记 | ✅ 已完成 / 已上线　🟡 进行中 / 待决策　⬜ 未开始　⛔ 不做 |
| 冲突面 | 单文件应用，冲突只会出现在 `index.html`；**同一文件不要并行做两个需求**，能串就串 |
| 版本号 | 单分支工作时 `APP_VERSION` 与 `sw.js` 的 `CACHE` 一起 +1；**N 条分支并行时分支里不取号**，由主会话合并到 `main` 时统一取 |
| 部署 | 只有主会话部署；`deploy.ps1` 会写 `/srv/dsh-mobile/VERSION` |
| 语法检查 | 每次改完抽取 `<script type="module">` 跑 `node --check`（见第 7 节） |
| 提交 | 一个功能一个 commit；提交信息带版本号（如 `feat: xxx（v83）`），并行分支不带号 |
| 发版验收 | **小 bug（文案/样式/图标/单点交互修复）不必等验收，改完本地验过就直接 PR→合并→部署**；**功能改造、交互重构、新页面**必须先给用户验收（截图或对比），同意后才发 |
| **preview 先过独立验证**（2026-11-25 新规） | 上 preview 后**不得直接交给用户**：先由独立子代理在**模拟 iPhone**（390×844 / 430×932、触摸、安全区、键盘态、两套皮肤）跑完验证，报告写 `docs/verify/<项>-preview/`，PASS 后（或 FAIL 修完重验后）才交给用户真机点验。详见 `AGENT-RULES.md` 同名章节 |
| **后端交叉只读二审**（2026-12-17 新规） | 凡涉及后端服务（`push/`、`lan-server.mjs`、`agents/`、`preview-bundle/`、`patches/`）的鉴权、反代、隧道、守护脚本改动，按模型盲区互补分工：**Codex (`sol`/`sol-medium`)** 负责协议边界/安全模型/并发状态机，**DSH** 负责工程落地/Windows 守护脚本/插件补丁锚点（文件互斥可并行）；写完固定加一步 1 分钟交叉只读 Review，将安全与死锁隐患拦在合并前 |

### 0.5 在办事项台账（**新会话先读这一节**）

> 格式固定四列：**事项 / 相关文件路径 / 当前状态 / 下一步 TODO**。做完或状态变了立刻改这一节，别只写在聊天里。
> 分支上的文档不合并也能读：`git show <分支>:<路径>`。

| 事项 | 相关文件路径 | 当前状态 | 下一步 TODO |
|---|---|---|---|
| 第一波 · 会话隔离与断线恢复 | src/features/、src/core/ | ✅ v285 完成，快速切换隔离消息和草稿，换网恢复进度 | 无 |
| 第二波 · 发送与会话恢复 | src/main.js、agents/bridge.mjs、tests/wave2-smoke.test.mjs | ✅ v287 完成，附件重试、发送防重、重开恢复会话 | 无 |
| 第三波 · 终端移动端闭环 | agents/、src/features/push.js、src/main.js、src/views/settings.js、sw.js、tests/wave3-terminal-loop.test.mjs | ✅ v289 / sw v290 本地完成，推送直达 pane、显示工具、轮询合并与历史缓存 | 真机验证后台通知和冷启动 |
| F1–F9、F13、F14 | §9.1、§9.2 | ✅ 已上线 | 无 |
| F10 mux、F12 工作流运行树 | §9.2 | 暂缓 | 等待后续排期 |
| **F13 端口预览 · 宿主侧** | 分支 `feature/f13-port-preview`（`5e6e943`）；`preview-bundle/`（`index.js`/`patch`/`README`/`test`）；`sw.js` | ✅ 完成并上线：发券 + 只读反代 + `GET /preview/ports` 枚举（冷启动 1.4s）+ scope 内 `__preview/` 重写；单测 48+22；**已装进 profile 并从 `pwa/preview-bundle` 重链**（`include:mobile-port-preview` active） | 无 |
| **F13 端口预览 · UI** | 设计稿在分支 `feature/f13-design`：`docs/design/F13-port-preview/{index,entry-options,entry-tab-option}.html` | **入口已定：列表页 ☰ 菜单**，并附带精简菜单（删 关于/文件/连接信息/终端/通知提醒/推送诊断 六项，保留 7 项 + 新增端口预览）；菜单整理图在做 | ✅ 已实现并上 preview `f13`（`47e4936`）：`src/features/preview.js` 1406 行 + `07-preview.css` 227 行 + 菜单 7 项 + key 图标；`build --check` 与 preflight 通过；✅ **已上线 v263 / sw v264**（合并 `4c57a88`，PR #69）：独立验证 16 PASS；真机暴露并修掉 SW scope 问题（`__preview/` 重写）；列表降噪 + 左上常驻返回钮；`build --check`/`preflight` 通过；取舍进度：入口=☰菜单 ✅、失败态=**停留可重试** ✅、浏览器打开=**删掉**（SW 作用域外必 404，复制地址同样无用）✅、SW 未接管=**自动重试**（准备中→自动 reload 一次→仍失败才给兜底按钮）✅、iframe 外链=**A 相对放行 / 外域询问 / 根路径拦下** ✅；三处决策冲突也全部按建议定：①外链文案区分「在 Safari 打开」且不进圆钮区 ②接受自动 reload（两道闸：只一次 + 仅无 controller） ③准备中超时用独立文案——**所有决策闭环**；菜单定 **7 项**（再删 退出登录），「多模型 Token」图标改用线性 key 图标（现 🔑 无映射、渲染成 emoji）|
| **F13 端口预览 · 可行性报告** | 分支 `feature/f13-preview-probe`（`a6e017b`）：`docs/design/F13-preview-probe/REPORT.md` | 已交付，结论已进本文 §9.4 | 无（分支即存档，不合并） |
| **F3/F4/F5 设计稿（留档）** | 分支 `feature/f3-f5-designs`（`113e559`） | 功能 v251 已上线，设计稿只在分支 | 需要时 `git show` 取；不合并 |
| **Antigravity Remote 菜单项** | 分支 `wip/antigravity-remote`（`b843c79`），实改 `src/views/list.js` | **不能直接合**：它还改了 `index.html`（现在是构建产物）+ 旧版本号 | 丢弃 `index.html`/版本号改动，只保留 list.js 那一行菜单；取新版本号后 `node scripts/build.mjs` |
| **F14 端口预览 · 写操作/交互** | 本文 §9.6；`preview-bundle/index.js`、`sw.js`、`src/features/preview.js` | ✅ 已实现并上线 v267 / sw v268：默认只读 + 10 分钟单端口可写确认 sheet + POST/PUT/PATCH/DELETE 请求体转发 + Set-Cookie 按 ticket 前缀隔离 + 3xx Location 重写 + 80/80 单测 PASS | 需将更新后的 `preview-bundle/index.js` 随宿主重启生效 |
| **终端会话统一 Chat 视图** | `src/features/terminal-session.js`、`src/features/terminal.js`、`src/views/session.js`、`agents/bridge.mjs` | ✅ 已上线 v265 / sw v266（PR #71）+ v267 补齐 B4/B7/B8 与 `agents/start.ps1` 隧道防撞修复 | 本机 `agents/bridge.mjs` 重启切换至 `pwa` 主目录后 `/dsh/permission` 与 `?view=term` 即刻生效 |
| **preview 工具（已入库）** | `preview/deploy-preview.ps1`、`preview/README.md` | 2026-11-29 从 `feature/preview-env` 摘进 main，该分支已删 | 以后发预览：`powershell -File preview/deploy-preview.ps1 -Branch <b> -Repo <worktree> -Slug <s>` |
| **验证截图归档** | 本地 `D:\Vibe\PWA\_screenshots\archive-20261129\`（**不入库**） | 238 张 `docs/**/*.png` 已从 git 与工作区移除（40MB），`.gitignore` 已加规则 | 以后只提交 `REPORT.md`；截图留在本地目录并在报告里写路径 |
| **局域网直连自动唤醒 + 桌面端会话对齐** | `agents/bridge.mjs`、`src/core/net.js`、`src/features/sync.js`、`src/components/chrome.js`、`src/views/{pair,settings}.js`、`lan-server.mjs` | ✅ 已上线 **v277 / sw v278**（PR #74/#75/#76/#77）：`POST /agents/lan/ensure` 自动拉起 + `401→/healthz` 兜底 + 未配对入口 + `lan-server` 剥离 `Origin`/`Sec-Fetch-*` + `filterDesktopSessions()` 与桌面端 `workspaces[].sessionIds` 对齐 + `headless` profile 隔离至 `sessions-headless` | 无（本机 `Startup\lan-watch.lnk` 与 `agents-bridge.lnk` 开机自启） |
| **后端安全与稳定性加固（Batch 1+2）** | `push/server.mjs`、`lan-server.mjs`、`agents/{bridge.mjs,start.ps1,tunnel.ps1}`、`patches/*`、`tests/backend-hardening.test.mjs`、`docs/TROUBLESHOOTING.md` | ✅ 已合入 `main`（PR #78/#79，`0d793ea`），`us-la` `dsh-push.service` 与本机 `lan-server` 已同步验证（12/12 单测 PASS）：Push/Bridge 缺密钥 fail-closed、`/push/active` 鉴权与 `null` 防崩、DSH 队列防死锁与杀进程树、`lan-server` 拒非白名单 `Origin` 与修 `upgrade` 握手、`guarded.js` Web PWA 补丁纳入 `patches/` | 本机 `agents/bridge.mjs` 下次重启自动生效；`dsh-mobile-plugin 0.5.194` 已移除旧 `lib/mobile/push-notify.js`，原生 WebPush 补丁如需恢复再单独适配 |
| **端口预览独立子域名隔离（Batch 3）** | `preview-bundle/index.js`、`src/features/preview.js`、VPS Caddy | 🟡 暂缓（2026-12-17 用户确认只预览本机可信项目，暂不折腾） | 未来若需预览第三方不可信页面时，配独立子域名（如 `preview.easymana.online`）DNS + Caddy 证书实现源隔离 |

### 0.6 当前 worktree（2026-11-29 清理后）

| 目录 | 分支 | 用途 |
|---|---|---|
| `pwa` | `main` | 主分支：合并 + 部署（只有这里能部署线上） |
| `pwa-e` | `feature/f13-preview-probe` | **agents bridge 运行实体**（开机自启指向它，不要删） |
| `pwa-l` | `feature/f13-port-preview` | F13 宿主侧 + SW |

> 其余 worktree（`pwa-d/acp/f/g/h/j/k/m/n/p`）已于 2026-11-29 回收；对应分支除 `feature/f3-f5-designs`、`feature/f13-design`、`feature/f13-preview-probe`、`feature/f13-port-preview`、`wip/antigravity-remote` 外都已合并删除。

---

## 1. 进度快照

> 完整发布历史（35 条，v81 → v251）已归档到 [`PWA-优化清单-已完成.md`](./PWA-优化清单-已完成.md)，本节只保留**未上线 / 进行中**的版本。要查某个版本的细节去归档里搜。

| 版本 | 内容 | 状态 |
|---|---|---|
| v124 / sw v125 | 2.22 界面重做第一步：纸面/碳黑双皮肤 token 层（仅换色，未动布局） | 🔄 分支 feature/ui-paper-carbon |
| v126 / sw v127 | 2.22 第二步：底部 Tab（会话/文件/设置）、大标题会话列表 + 预览行、设置页 | 🔄 分支 feature/ui-paper-carbon |
| v128 / sw v129 | 2.22 第三步：composer 三颗 chip（工作区/模型/推理）+ 圆形发送 | 🔄 分支 feature/ui-paper-carbon |

> 1.1 的**宿主补丁**已于 2026-11-22 随 DSH 重启加载并验收（见第 6 节）。

---

## 2. P0（影响日常使用）

### 1.1 推送角标与客户端角标"打架" ✅（v81；宿主补丁已随 2026-11-22 重启生效）

- **已完成**：镜像到 Web Push 的帧带 `badge`，由宿主按「未读会话数 + 待处理会话数」计算；客户端的 `unreadCount()` 改成同一口径（`pendingInteraction` + 本地卡按会话去重），App 打开时不再跳变。读不到台账就**不带 badge**，不发假数字。
- 宿主补丁在 `patches/push-notify.js`，已装到 `~/.dsh/profiles/desktop/node_modules/dsh-mobile-plugin/lib/mobile/push-notify.js`（原文件有 `.bak` 备份）。
- **2026-11-21 01:00**：插件升级到 **0.5.90** 时把补丁覆盖掉了；已重新安装（0.5.90 原文件备份 `.bak.<ts>`），`node patches/check.mjs` 通过。**仍需重启 DSH** 才加载。
- **待做**：重启 DSH 后看 `journalctl -u dsh-push -f` 是否出现带 badge 的 `[notify]` 帧。
- **验收**：杀掉 App → 触发一轮完成 / 审批 → 看主屏图标数字；打开 App 时数字不跳变（= 未读会话 + 待处理会话）。

### 1.2 未读蓝点依赖宿主 `readAt`，有延迟风险 ✅（v81）

- **已完成**：`localStorage.dsh.read` 记本地已读水位（`{sessionId: 打开时的 lastTurn.endedAt}`），未读判定取 `max(host.readAt, 本地水位)`；`openSession` / `markRead` 都写入，最多保留 60 条。用 `endedAt` 而不是 `Date.now()`，不受手机与电脑时钟偏差影响。
- **验收**：点进有蓝点的会话再返回 → 蓝点立刻消失；杀进程重开 → 仍然没有；新跑一轮 → 重新出现。

### 1.3 桌面两栏布局 ✅（v85：已删除，只保留手机单栏）

- **决定**：用户明确「我们不在桌面使用」→ 不再维护宽屏两栏，删掉。
- **已完成**：移除 `isWide()`、`renderWide()`、`.app.wide` 相关 CSS 与 `matchMedia('(min-width:900px)')` 跨断点重排监听；`refreshAll` 的宽屏左栏刷新分支一并删除。现在任何宽度都走 `max-width:560px` 的居中单栏（桌面浏览器也一样，等于手机版）。
- **验收**：桌面浏览器宽屏打开 → 列表/会话都是单栏，不再出现左侧常驻列表 + 右侧聊天；拖窗口跨 900px 不会整页重排。

---

### 1.4 底部弹层在矮屏上溢出且不可滚动 ✅（v182）

- **现象**：抽屉（☰）、新建会话选工作区、模型选择、皮肤选择都是底部 sheet，高度按内容撑开、不跟视口走。320×672（iPhone SE / 横屏 / 键盘弹起）时抽屉实测 `sheetTop = -225`、sheet 高 897，`scrollHeight == clientHeight = 896` —— 顶部「刷新 / 新建工作区 / 文件」三项被顶出屏幕，**且无法滚动找回**。
- **影响**：小屏机、横屏、浏览器地址栏展开/键盘弹起时，入口直接消失，用户会以为功能被删了。
- **修法**：sheet 容器 `max-height: calc(100dvh - 56px)`；内容区 `overflow-y:auto; -webkit-overflow-scrolling:touch`；`@media (max-height:700px)` 下压缩行高（现在每行约 75px）。
- **证据**：`_screenshots/qa-20261122/14-drawer-320.png`。
- **已完成（v182）**：`.sheet` 加 `max-height:calc(100dvh - 20px)` + `overflow-y:auto`（带 `100vh` 兜底、`overscroll-behavior:contain`），grab/shead 改 sticky；`@media (max-height:700px)` 压行高。实测同一抽屉 320×672：`top=20`、`h=652`、`scrollH=782 > clientH=651`（可滚），截图 `41-drawer-320-fixed.png`。

> **v182 一并完成（2026-11-22）**：
> - `2.28` 模型选择器：sheet item 新增副标题（`.sl2` + `.ssub`），行内显示来源（`DeepSeek` / `DeepSeek Account · high`）并对当前项打勾 —— 四个选项不再「两两同名」。
> - `2.29` 图标：`archive` 图标从「垃圾桶感」改成带向下箭头的归档箱；归档页「取消归档」换成 `back` SVG + `.act` 提高不透明度（原 `↩` 太淡）。
> - `2.30` 可访问性：`openSheet` 的行和「取消」从 `div` 改成 `<button type="button">`，sheet 加 `role="dialog" aria-modal="true"` + `aria-label`，打开时焦点进第一项，**Esc 关闭**（实测 Esc 后 `.mask` 数量 0）；`:focus-visible` 才显示焦点环，避免每开一次都出现黑框。
>   - **v183 修正**：v182 的「焦点进第一项」在 iOS 上被判定为 `:focus-visible`，弹层一打开第一行就套一圈黑框，看起来像选中项。改为焦点落在 sheet 容器（`tabindex="-1"`，`.sheet:focus{outline:none}`），按 Tab 才进第一项；实测 `activeElement=sheet`、首行 `outline-style=none`。
> - `2.31` 错误文案：`api()` 现在同时解析 `{"error":"字符串"}` 和 `{"error":{message}}`，新增 `friendlyAuthError()` 把 401/网络错误翻成「配对码不对，或这台电脑暂时不允许新设备配对」这类可照做的话；凭据失效时改写成「登录已失效（原因），请重新配对或用恢复链接登录」。
> - `2.32` 登录页：输入框占位改「粘贴恢复链接」，上方加一行说明「整条含 #token=…」。
> - `2.33` 皮肤：`跟随系统` 改名 `自动`，三个选项各带副标题（浅色纸面 / 深色碳黑），不再和「主题」里的同名项打架。
> - `2.34` 细节：全局 `.slabel` 的大写样式不再漏进 sheet（sheet 改用 `.ilabel`，工作区名不再被转成全大写）；☰ 菜单与新建会话 sheet 统一「新建工作区…」；视图器去掉重复的「复制全文」（保留工具栏那颗）；登录页副标题缩短，320 宽不再出现孤字「码」。
> - `P3` dev-proxy：`/api` 不再写死 18787；改为「第 3 个参数 > `DSH_WEB_PORT` > 自动探测本机监听端口里的 `/api/mobile/v1/health`（`service === 'dsh-mobile-plugin'`）」，重启后端口变了也能自己找到。

## 3. P1（体验打磨）

### 2.1 消息时间分隔 ✅（v81）

改为按天分隔（今天 / 昨天 / M月D日 / YYYY年），精确时间放 `title`，手机点分隔条 toast；增量渲染 key 带上日期+标签，跨午夜会重算。

### 2.2 图片查看器缩放 ✅（v81）

双指 1–5x、放大后单指拖动带边界、双击 2.5x/还原、桌面滚轮；`touch-action:none` + 非 passive `touchmove`，不被 iOS 页面手势抢走；拖动/双击的合成 click 不会误关。

### 2.3 代码块高亮 ✅（v81）

按语言白名单：js/ts/jsx/tsx、json、py、sh（及 bash/zsh 等别名）；yaml/html/diff/无标注代码块保持纯文本；文件查看器按扩展名判断。修掉 YAML/JSX 串色、json 数字被当注释、sh `#` 在字符串里误判。

### 2.4 长会话渲染 ✅（v81；v99 回退 content-visibility）

- v81 曾给 `.mholder` 加 `content-visibility:auto; contain-intrinsic-size:auto 140px`。
- **v99 回退**：该属性按 140px 估高，进入会话 / 键盘弹起时真实高度逐步替换估高，对话流高度会来回抖（用户实测「进入会话不动也抖」）。已改回普通 flex，并去掉对应的 120ms 补贴底。
- 现在靠「最近 120 条分窗 + 显示更早」控制 DOM；**真虚拟列表仍未做**，300+ 条若仍卡再单独做。
- **验收**：进入长会话后不操作，列表不抖；滚动流畅；「显示更早」正常。

### 2.5 附件：视频只能变成路径文本 ✅（v81，兜底档）

视频不建 `objectURL`（以前用 `<img>` 显示 video URL 会裂图），缩略图显示 🎬，选择时 toast 说明，发送标记 `🎬 已上传视频：路径`；用户气泡拆出文件卡（文件名/「视频文件 · App 内不能播放」/点开复制路径或打开目录）。**没有伪造播放**：内嵌播放需要宿主提供文件流接口（当前 ⛔）。

### 2.6 搜索只有本地 ✅（v81，扩展到缓存正文）

在标题 + 最近一条之外，搜 `dsh.cache.msgs`（每个会话最近 120 条、最多 10 个会话），命中显示「我/助手：…片段」+「缓存消息命中 N 条」；标题命中优先，最多 40 条。没打开过的会话仍只搜标题/预览；服务端 `session/search` 在该部署被关（`openAt "never"`）。

### 2.7 已归档视图 ✅（v81）

实测当前宿主 `archived=1` 已只返回归档子集（10 条）而默认列表 15 条、集合无重叠；现在直接使用归档结果，仅在返回里出现默认列表会话（旧宿主全量）时做「全量−默认」兜底；两边 `fresh=1`；归档页不再显示搜不到东西的搜索框。

### 2.8 置顶改成全局置顶 ✅（v83 / v87 / v89）

- **问题**：置顶只在所在工作区里排最前，换一个文件夹就看不到，等于「文件夹内排序」。
- **实现**：列表顶部新增「📌 置顶」分组，跨工作区聚合所有 `pinned` 会话（按更新时间排序、可折叠、计数）。
- **v87 跟进**：工作区先全部建组，即使会话全被置顶/归档，文件夹也不会凭空消失。
- **v89 调整（按用户要求）**：
  - 置顶会话**仍保留在所属文件夹里**，并在文件夹内置顶优先，方便按文件夹关系找会话；
  - 顶部「置顶」分组里的行**不再重复显示 📌**（分组头已说明），文件夹里的行保留 📌 表示它为什么排前面；
  - 文件夹计数 = 该文件夹全部会话（含置顶）。
- **验收**：CRM 的会话全部置顶时，顶部「置顶」和 CRM 文件夹里都能看到；PWA 里置顶的那条在文件夹内排第一；顶部置顶区行没有 📌。

### 2.9 每个工作区默认最多 5 条，其余收进「显示更多」 ✅（v83）

- **实现**：分组内按更新时间排序，默认只渲染 5 条；超出时底部显示「显示更多（还有 N 条）」，点开展开全部并变成「收起」。展开状态是本次会话内存态，刷新后回到 5 条。
- **验收**：任意工作区会话 >5 条 → 默认只看到 5 条 + 更多入口；展开能看到全部、可收起；搜索/归档视图不受影响。

### 2.10 会话列表压成单行标题 ✅（v87）

- **问题**：每条会话两行（标题 + 最近消息预览），列表太长、一屏装不下几条。
- **实现**：列表行只保留「状态点 + 标题 + 未读点 + 时间 + ⋯」，去掉预览行；行高收紧（`padding` 11→9px、垂直居中）；归档页同样去掉 cwd 预览，统一单行。搜索命中仍显示片段，不受影响。
- **验收**：列表一屏可见条数明显增加；标题过长仍省略号；长按/右键菜单、置顶标记、未读点、时间都在。

### 2.11 侧边栏里的操作立即生效 ✅（v91）

- **问题**：在会话页打开左侧抽屉后置顶/重命名/归档，抽屉里的列表要关掉重开才更新。原因是 `refreshAll(true)` 只在 `state.view === 'list'` 时调 `render()`；会话页里 `state.view === 'session'`，抽屉（挂在 body 上的独立 DOM）完全没重绘。
- **实现**：抽出 `paintOpenDrawer()`；`render()` 用它重绘抽屉，`refreshAll(force)` 在会话页里 force 刷新时也调用它。只对 force 刷新生效，后台轮询/输入搜索不会被重绘打断。
- **验收**：会话页开抽屉 → 置顶/取消置顶/重命名/归档 → 抽屉立刻变化，不关抽屉、不用重开。

### 2.12 聚焦输入框/键盘弹起时对话流保持贴底 ✅（v91）

- **问题**：点输入框弹出键盘后，可视区变矮，消息列表不再贴底；高度变化 + `content-visibility` 的估算修正会让列表跳一下，得手动点「回到底部」。
- **实现**：
  - `ui.atBottom` 记录「用户是不是在看最新消息」（滚动时按距底 <90px 更新）；
  - `visualViewport`/窗口 resize 时先按旧高度判断是否在底部，再改 `--vvh`；若在底部，rAF + 260ms + 700ms 各补一次贴底；
  - 聚焦输入框只在原本就在底部时贴底（分 0/120/320/700/1000ms 补，覆盖键盘动画），正在翻历史时不再被强行拉回；
  - 用户中途上翻会把 `atBottom` 置 false，后续补贴底全部停止。
- **验收**：停在最新消息 → 点输入框 → 键盘弹起后仍对着最新一条；往上翻历史 → 点输入框不会被拽回底部；点「回到底部」后恢复贴底。

### 2.13 会话状态灯与顶部提醒角标 ✅（v95）

- **问题**：左上角 ☰ 只有一个永久红点，看不出是「在跑」「跑完了」还是「等你审批」；会话行的状态点也不区分状态。
- **实现**：
  - 会话行状态灯：**绿=处理中、黄=待你审批/回答、红=上一轮失败未读、蓝=完成未读、灰=空闲**（`sessionState()` 统一判定，`pendingInteraction` 优先于 `running`）；
  - 顶部 ☰ 角标：颜色取最该处理的一类（黄 > 红 > 蓝 > 绿），数字是该类会话数；无任何状态时不亮；`title` 给出四类计数明细；
  - 去掉了标题旁重复的小蓝点（状态灯已经是蓝色），未读仍用标题加粗区分。
- **验收**：有待审批时 ☰ 是黄色数字、对应会话行黄点；只有任务在跑时 ☰ 是绿色数字、行绿点；有完成未读时 ☰ 蓝色、行蓝点；全部已读且空闲时 ☰ 不亮。

### 2.14 审批/提问卡提交后页面高度跳动 ✅（v98）

- **问题**：点审批卡的按钮后，卡片直接从 `cardsWrap` 移除，对话流高度瞬间少一截，页面跟着跳，得重新回到底部。
- **实现**：`dismissCard()` 先把卡片高度动画收到 0（200ms，含 margin/padding/border），期间若本来就在底部就持续贴底；动画结束再从 `state.cards` 移除并 `paint()`。如果用户正在翻历史（不在底部）则不动滚动位置，只做平滑收起。
- **验收**：点「允许一次 / 拒绝 / 提交」→ 卡片平滑收起，对话流不跳；本来在底部的话收起后仍贴着最新消息；往上翻历史时点卡不会被拉回底部。

### 2.15 单段复制与代码块复制 ✅（v103）

- **问题**：只能整条消息复制；想复制一段或某个 code block 只能手动长按选字，很麻烦。
- **实现**：
  - 每个代码块右上角加「⧉ 复制」，只复制 `code` 内容（外层包 `.codewrap`，横向滚动时按钮不跑）；
  - 消息操作行新增「¶ 分段」模式：点后每个顶层块（段落/标题/列表/引用/表格/代码）虚线高亮，点哪段复制哪段，复制后自动退出；8 秒未操作自动退出，再点一次「¶ 分段」也可取消；
  - 抽出 `copyText()` 统一处理 Clipboard API 与 `execCommand` 兜底。
- **验收**：点代码块右上角复制 → 剪贴板只有代码；点「¶ 分段」→ 点任意段落只复制该段；退出后普通点击恢复原行为。

### 2.16 左侧抽屉底部按钮挤成多行、通知入口重复 ✅（v107）

- **问题**：`openDrawer` 底部把「🔔 通知」按钮**嵌套进了**「⚙ 设置」按钮（非法 HTML，点击区域错乱），6 个文本按钮在小屏折成 3 行，占掉一大块列表高度。
- **实现**：底部改成一行 5 个图标按钮：⚙ 设置 / 📊 统计 / 📂 文件 / ⌘ 终端 / ↻ 重载，46×42 圆角方块，带 `title` / `aria-label`；通知入口收进「设置 → 通知提醒」，不再单独占位；移除嵌套按钮。
- **验收**：手机打开左侧抽屉，底部只有一行图标、不换行；点设置能进「通知提醒」；列表可视高度明显变大。

### 2.17 主题手动切换 ✅（v111）

- 设置 →「主题」：跟随系统 / 浅色 / 深色；写 `localStorage.dsh.theme`，首屏内联脚本先应用 `data-theme` 再绘制，避免闪屏。
- 手动主题通过 `:root[data-theme="dark|light"]` 覆盖变量；跟随系统时不设属性，仍走 `prefers-color-scheme`。
- **验收**：切深色立刻变暗；杀进程重开仍保持；切回「跟随系统」恢复系统配色。

### 2.18 统计按模型 / 按天明细 ✅（v111）

- `stats/overview` 已返回 `models[]`、`days[]`；统计面板在原 KPI + 柱状图下面增加「按模型」（输出 tokens / 轮次 / 请求数）和「按天（最近 7 天）」（输出 / 请求数）。
- **验收**：统计页能看到每个模型的用量和最近 7 天明细，不再只有总量。

### 2.19 版本自检 + 缓存 schema ✅（v111）

- 设置 →「版本自检」：本地 `APP_VERSION`、本地 SW 缓存名、线上 `/VERSION`（Caddy 静态目录里那份）三方对比，并给出是否一致。
- `VERSION` 读取会拒绝 dev-proxy 的 SPA 兜底 HTML，本地开发显示「读不到」而不是解析出垃圾。
- 缓存加 `CACHE_SCHEMA`，结构不兼容时只清 `dsh.cache.list` / `dsh.cache.msgs`，保留已读水位和主题偏好。
- **验收**：线上和本地版本一致时显示 ✅；改了 APP 没部署时显示 ⚠️；旧缓存结构不会把首屏带乱。

### 2.20 部署护栏 + 补丁兼容检查 ✅（v111）

- `deploy.ps1`：工作区不干净直接拒绝部署；部署前跑 `scripts/preflight.mjs`；上传后按 md5 校验线上文件。
- `scripts/preflight.mjs`：内联模块语法、APP/CACHE 相邻版本、sw/补丁语法、冲突标记、关键文件。
- `patches/check.mjs`：插件升级后检查补丁依赖模块是否还在、已安装 `push-notify.js` 是否与仓库一致、是否还有 `badgeNumber` / `mirrorToWebPush`。
- **验收**：有未提交改动时 deploy 直接失败；`node scripts/preflight.mjs` 返回 PASSED；插件升级后 `node patches/check.mjs` 能指出「补丁被覆盖」。

### 2.21 排队消息卡片默认折叠、移到输入框上方 ✅（v113）

- **问题**：排队卡默认全展开，多条时把会话页霸占；卡片还在消息流末尾，和「深度求索中」状态重复/顺序混乱。
- **实现**：
  - 排队卡默认只显示一行：`排队中` 标签 + 单行预览 + 展开箭头；点一下才展开全文和「删除 / 编辑 / 立刻发送」。
  - 排队区从消息流移到 dock（输入框上方），多卡最多 220px 高、超出内部滚动；消息流不再因排队卡增减而跳动。
  - 删掉对话流末尾重复的 `深度求索中…` 节点，只保留 dock 里这一份，顺序为「排队卡 → 运行状态 → 输入框」。
- **验收**：多条排队时默认只占几行；点卡片可展开/收起；排队期间页面不被霸占；加载状态只出现一次且在卡片下方。
- **已知缺口（待补）**：`queueEdit` 只把文本块放回输入框，随消息排队的图片/附件不会恢复，编辑会丢图；折叠预览也只显示文本。详见 4.2。

### 2.22 会话权限切换 ✅（v127，分支 feature/session-perms）

- **问题**：会话页只能看不能调权限；有时需要临时给「完全访问」。
- **实现**：
  - 读 `session/stats` 的 `projections.permissions.currentValue`，在 composer 左侧显示 🛡 chip（`写入` / `全权` / `自定义` / `自动`）。
  - 点 chip 或会话 `⋯ → 会话权限` 打开 sheet：`工作区写入`、`完全访问`；完全访问有二次确认。
  - 切换走 `/session/send` 的 `/permission <preset>` 文本命令，宿主按 `commands.execute` 执行，不发给模型；切换后重读 stats 刷新 chip。
- **验收**：chip 显示当前档位；切到 `danger-full-access` 后不再逐次审批、chip 变红/全权；切回 `workspace-write` 恢复；命令失败有 toast。
- **备注**：当前只用 DSH 默认预设名；若宿主配置了额外 preset，后续可把 catalog 透出来再做动态列表。
### 2.23 界面重做：纸面 / 碳黑双皮肤 ✅（v124 起，已合入 master ffc8d6d）

- **来源**：`PWA/design/ui-v1/`（430×932 的 12 屏交互稿，三套风格对比）。
- **已定**：底部 Tab（会话/文件/设置）替代抽屉；composer 保留「工作区/模型/推理」三颗 chip；文件页用平铺列表 + 路径，不做目录树；默认纸面皮肤，碳黑作为可选皮肤。
- **本步（v124）**：只落 token 层——
  - `:root` 改为纸面浅色；`prefers-color-scheme: dark` / `data-theme` 走纸面深色；新增 `:root[data-skin="carbon"]` 恒深色碳黑。
  - 新增 `--accent-fg`，修掉 `.send` / `.btn.primary` / 角标等「深色强调色 + 白字」的硬编码。
  - 抽屉「设置」新增「皮肤」入口（纸面 / 碳黑），`localStorage['dsh.skin']` 持久化，首屏脚本提前应用避免闪色。
- **第二步（v126）**：底部 Tab 壳（会话 / 文件 / 设置）+ 会话列表大标题头 + 行内两行预览 + 分组图标去 emoji + 新增设置页（外观/通知/连接/应用）。旧抽屉保留在 ☰ 里，功能没删。
- **第三步（v128）**：composer 四颗 chip——工作区（点开文件面板）/ 模型 / 推理等级 / 会话权限（合入 master v127 后接上）（都取自现有 modelMeta，不造数据），模型名去掉 DeepSeek- 前缀避免手机端截断；发送键沿用圆形强调色。
- **第四步（v130）**：合并 origin/main（v127 会话权限）进分支；旧 `.perm` 胶囊改成 chips 里的第四颗，危险态红色、图标换 SVG。`n- **第五步（v132）**：文件页重做——路径 chips、文件夹/文件分组、扩展名磁贴、修改时间、显示隐藏文件。
- **第六步（v134–v152）**：composer 布局加固（不收缩、换行）；文件页盘符切换、多选引用、全屏深色查看器；底部 sheet 统一外观；工具步骤卡 / 审批卡排版；进入会话与发送后都不再自动聚焦；用量行移到 composer 下方。`n- **未做（下一步）**：文件页视觉、消息卡片细节（工具调用/审批/流式状态）、把标题下的用量条移到 composer 下方。
- **验证**：`node --check` 通过；本地 `dev-proxy` 打开配对页，纸面 token 生效、版本号 v124。
- **回滚**：`git switch master` 或还原这两个文件；不涉及数据结构。

### 2.24 会话阅读体验（v165）

- **消息内多图**：同一条消息/回复里的图片作为一组，大图支持左右滑动切换（循环）+ `1 / N` 计数 + 桌面左右按钮；双指缩放/双击/拖动保持不变。
- **Markdown 文件预览**：文件查看器对 `.md/.markdown` 默认渲染 Markdown（表格/代码/标题），顶部可切「源码 / 预览」；源码模式保留折行/查找/复制全文。
- **移除键盘诊断**：删掉会话 `…` 里的「键盘诊断」、`debugText()`、`state.debug` 和几何值打印；只保留运行状态行。
- **会话 `…` 菜单减负**：不再放「会话权限」（权限入口只保留 composer chip），也不再显示版本号；版本只在「设置 → 应用 → 版本」。
- **未读行 tag 顺序**：未读/置顶行的工作区 tag 从标题前移到标题后（标题右侧、时间前面）。
- **验证**：本地 dev-proxy 打开 `.md` 文件预览/源码切换正常；多图 3/5、4/5 左右切换正常；会话 `…` 只有刷新/文件/重载/恢复/回列表；未读 tag 已在标题后；用户已验收。

### 2.25 会话菜单图标补全 / 取消置顶即时反馈 ✅（v173）

- **图标系统走查**：`openSheet` 的图标改为「SVG 映射优先，未登记字符原样兜底」，不会再出现空 icon；补了 edit/archive/trash/folderOpen/bellOff/broom/megaphone/git/swap/copy/contrast/chevron 等 SVG。
- **覆盖范围**：全部 37 个图标映射都有 SVG 路径；直接调用 `sheetIconSVG()` 的 check/eye/file/folder/upload 也都有定义。
- **取消置顶**：先在本地把 `pinned=false` 并重绘，再请求 `/workspace/unpin-session`；失败回滚并 toast。用户点完立即从「置顶」组消失，不再等刷新。
- **验证**：本地右键会话菜单，重命名/取消置顶/归档/打开四个图标都显示；取消置顶后置顶数量 8→7 立即变化，重新置顶恢复；位置：pwa-d。

### 2.26 导航与选择器细节 ✅（v175）

- **二级页返回**：设置子页和文件页统一改为「返回箭头在左、标题紧随」的 hero 头，不再把 `‹` 单独丢到右上角；返回按钮用 SVG chevron，并补 aria-label。
- **文件多选**：未选中的 `.fselbox` 改为可见描边 + 卡片底色，选中才填强调色；不再出现「只有选中项有 checkbox」。
- **左侧抽屉**：底部第一个按钮从「太阳纹齿轮 + 打开关于菜单」改为「滑杆设置图标 + 直接进入设置页」，避免误认为昼夜切换。
- **验证**：本地推送诊断页返回在标题左侧；文件页选择模式所有行都有空框，选中后变实心；抽屉设置入口直接到「设置」页。

### 2.27 composer 按钮垂直对齐 ✅（v177）

- **原因**：`.chips` 早期规则残留 `padding:2px 2px 8px`，后面的规则只改了 flex，没有清 padding；不对称 padding 把模型/推理/权限 chip 整体顶高，plus 和发送键看起来没对齐。
- **修复**：`.chips` 补 `padding:0`，行高统一由 34px 的 plus/sendgroup 决定，30px chips 居中。
- **验证**：本地用 `getBoundingClientRect` 实测 plus top=791.953 height=34、chips top=793.953 height=30、sendgroup top=791.953 height=34，三者垂直中心一致（chips 上下各留 2px）。

### 2.28 模型选择器四个选项两两同名，无法区分 ✅（v182）

- **现象**：`模型 · 当前 DeepSeek-V4.1-Flash · high` 弹层里是 4 行：`DEEPSEEK-V4.1-FLASH ×2`、`DEEPSEEK-V4-PRO ×2`；行内只有模型名，没有推理档/来源/供应商，用户分不清点哪个，也看不出哪一行是"当前"。
- **建议**：行内加副标题（`high` / 来源 或 `账户/API`），按供应商分组；当前项加「当前」字样，别只靠背景色。
- **证据**：`_screenshots/qa-20261122/37-model-sheet.png`。

### 2.29 会话菜单与归档页图标语义不清晰 ✅（v182）

- **现象**：行菜单里 重命名=铅笔、取消置顶=图钉、**归档会话=垃圾桶**、打开=chevron。垃圾桶的语义是"删除"，而归档是可恢复的。
- **建议**：换成归档箱/下箭头；将来真有"删除"再用垃圾桶。
- **证据**：`_screenshots/qa-20261122/32-rowmenu.png`。

### 2.30 弹层行与「取消」是 div，键盘和读屏都点不到 ✅（v182）

- **现象**：抽屉每一行、每个底部 sheet 的「取消」都是 `<div>`，没有 `role` / `tabindex` / 焦点环；用文本定位点击会报 "not visible"（实测）。而会话里的操作行（复制/分段/分支）是正常的 `<button>`，两套风格不统一。Esc 也关不掉 sheet（实测无反应）。
- **建议**：统一 `<button type="button">`；sheet 加 `role="dialog" aria-modal="true"`，打开时把焦点送进第一项，Esc 关闭。
- **证据**：`_screenshots/qa-20261122/13-drawer.png`、`36-perm-sheet.png`。

### 2.31 登录页把 HTTP 状态码直接上屏 ✅（v182）

- **现象**：配对失败显示 `401: Unauthorized`；恢复链接失效显示 `unauthorized: 缺少或无效的移动 token`（英文前缀 + 中文直译）。宿主明明返回了可读的原因（`{"ok":false,"error":"配对码错误"}`），前端却丢了 message。
- **建议**：优先显示 `error.message`；映射 401 →「配对码不对或这台电脑暂不允许新设备」，408/网络断 →「连不上电脑，检查同一网络/中转」。
- **证据**：`_screenshots/qa-20261122/login-320.png`、`03-bogus-token.png`。

### 2.32 「恢复链接」占位文案被截断 ✅（v182）

- **现象**：`或粘贴「恢复链接」（含 #token=…）` 在 430/390 只显示到「（含 #」，320 只剩「或粘贴「恢复链接」」。括号里正是格式提示。
- **建议**：缩短为「粘贴恢复链接」，格式说明移到下方 hint 或 `title`。
- **证据**：`_screenshots/qa-20261122/login-390.png`、`login-320.png`。

### 2.33 皮肤与主题两个「跟随系统」语义重叠 ✅（v182）

- **现象**：`皮肤` 弹层是 跟随系统 / 纸面 / 碳黑，紧接着下一行 `主题` 是 跟随系统 / 浅色 / 深色，两个"跟随系统"含义不同却同名；皮肤弹层里「跟随系统」和「纸面」的图标预览几乎一样。
- **建议**：皮肤只留 纸面 / 碳黑，把"跟随系统"交给主题；或皮肤选项名改成「自动（随系统明暗）」并给两个有区分度的预览色块。
- **证据**：`_screenshots/qa-20261122/38-skin.png`。

### 2.34 文案与细节一致性（合并小项）✅（v182，剩余见 2.35）

- 新建会话 sheet 写「新建工作区…」（带省略号），抽屉里写「新建工作区」（不带）；
- 工作区名 `VIBE / PWA / CRM` 被 CSS 转成全大写，和中文「默认工作区」并排显得突兀；
- 归档页的恢复图标 `↩` 太细太淡，几乎看不见（`23-archived.png`）；
- 搜索结果只标「标题命中 / 最近一条命中」，关键词没有高亮，也没有「清除搜索」入口（`30-search.png`、`31-search-empty.png`）；
- md 预览顶部工具栏有「复制全文」，底部条还有一颗「复制全文」，重复（`39-md-preview.png`）；
- 登录页 320 宽副标题折行后「码」孤零零一行（`login-320.png`）。

### 2.35 搜索命中没有高亮，也没有「清除搜索」✅（v184）

- **现象**：搜索只标「标题命中 / 最近一条命中」，命中的关键词在标题里没有标出来；清空要点输入框里的 `×`，没有独立入口；空态只写「没有匹配的会话」，不给下一步。
- **建议**：结果行用 `<mark>` 包命中片段（转义后再拼 HTML）；空态加「清除搜索」按钮；输入框聚焦时显示「取消」。
- **已完成（v184）**：新增 `hlText()`（用 textContent 拼节点，免疫转义），标题和摘要都标 `<mark class="hl">`；空态改成「没有匹配「<关键词>」的会话」+「清除搜索」按钮，点了同时清空输入框与结果。实测搜 `pwa` 命中 9 处高亮；搜 `zzzzzz` 出空态，点按钮后恢复 36 行、输入框清空。截图 `60-search-highlight.png`、`61-search-empty.png`。

### 2.36 发送中切换会话，内容串台（v199）

- **现象**：在 A 会话点发送后立刻切到 B，消息会发到 B。
- **根因**：`send()` 是异步的，上传附件/等待 API 期间一直读取全局 `state.sessionId`；用户切走后它已经变成 B，于是 `session/send`、`saveDraft`、`loadMessages` 全用了 B。
- **修复**：进入 `send()` 第一行捕获 `const sid = state.sessionId`；发送、草稿、附件错误恢复全部用 `sid`；只有 `sameSession()`（view/sessionId/ui.sessionId 仍是 A）时才更新消息列表和输入框。`loadMessages(force, sidOverride)` 新增会话参数，请求返回后若已切走只写缓存，不覆盖当前会话。
- **验证**：代码走查确认 `send` 内不再用 `state.sessionId` 作为发送目标；切换后成功路径只 toast「已发送到原会话」，不刷新当前 B；失败路径只恢复 A 的草稿。

### 2.37 配对页无法长按粘贴（v221）

- **现象**：iOS 配对页长按 6 位配对码输入框不弹粘贴菜单；恢复链接输入框在键盘下方也不方便操作。
- **修复**：配对码输入框右侧加「粘贴」按钮；恢复链接下加「从剪贴板粘贴链接」按钮；`pasteInto()` 用 `navigator.clipboard.readText()`，失败时提示长按粘贴。配对码输入会过滤非数字并截 6 位。
- **验证**：无头浏览器配对页可见「粘贴」「从剪贴板粘贴链接」，布局正常；真机需允许剪贴板权限。\n\n### 2.38 配对页键盘遮挡、不能滚动（v223）\n\n- **现象**：配对页内容垂直居中，键盘弹起后恢复链接/按钮被覆盖，页面无法上下滚动。\n- **修复**：`.pair` 改为 `height:var(--vvh,100dvh); overflow-y:auto; justify-content:flex-start`，上下加安全区 padding；键盘弹起时 `--vvh` 由 visualViewport 收缩，容器可滚动。\n- **验证**：无头浏览器 pair 容器 `clientHeight=564`、`scrollHeight=622`，`overflow-y:auto`，内容可滚动。

---

## 4. P2（功能补齐，AI-HUB 有我们没有）

| 功能 | 说明 | 依赖 |
|---|---|---|
| 多设备 / 多宿主切换 | 现在固定一个 `instanceId` | 需要凭据切换 UI + localStorage 多份 |
| **本地端口预览**（手机看电脑上起的页面）🟡 **P0** | 电脑上起了 dev server，想在手机 PWA 里直接打开看；Moshi 有这功能。可行性/难点见 **4.4**，落地计划见 **9.4 / F13** | 插件补丁（反向代理路由）+ PWA 入口页 + iframe；需要一次性 ticket 认证 |
| 语音输入 | AI-HUB 有麦克风 | **2026-11-25 复核：重开**。原结论（`MediaRecorder` + 宿主无 STT → ⛔）只否掉了"录完音频传给宿主转写"这一条；改成浏览器原生 `webkitSpeechRecognition`（iOS 走系统听写，**不需要宿主**）即可，已列为 **F2（P0）**。`MediaRecorder → 宿主 STT` 那条仍然 ⛔ |
| `/` 指令的真实执行 | 面板已有，选中只是插入文本 | 🟡 移动 API 没有命令执行端点；需宿主支持，暂不硬做 |
| `@` 引用的目录跳转 | ✅ 已实现：`@子目录/` 逐层往下（v109 前） | — |
| 统计：按模型 / 按天明细 | ✅ v111 | — |
| 主题手动切换 | ✅ v111：跟随系统 / 浅色 / 深色 | — |
| 国际化 | 文案中英混杂、部分中文硬编码在 JS 里 | 抽 `i18n` 表；收益低，暂缓 |

**建议顺序（2026-11-21 review；2026-11-25 更新）**：小项（`@`、统计、主题）已完成；**本地端口预览提到 P0（F13）**；其余按 多设备/多宿主（F11）→ `/` 指令宿主支持 → 国际化 评估。语音输入不再标 ⛔，改浏览器原生听写（F2，P0）。

### 4.2 用户新增需求（2026-11-21）

| 优先级 | 项 | 现状 / 说明 | 验收 |
|---|---|---|---|
| P1 | **PWA 视频上传** ✅ v186 / v187 | 已支持：选择器 `accept="image/*,video/*"`、分片上传（begin→chunk→finish）、进度、失败提示；v186 分片爬到 2MB；**v187 起非图片附件落到 `<会话工作区>/_uploads/`**（宿主 `session/file` 只允许读工作区），于是手机端能播、agent 也能直接读；消息里渲染成 🎬 文件卡，也认别的客户端的 `@"绝对路径"` 引用 | 从相册选视频 → 上传 → 卡片可播放。注意：`_uploads/` 在各项目里会落文件，建议各仓库 `.gitignore` 加一条 `_uploads/` |
| P1 | **排队消息编辑保留附件** ✅ v188 | 旧实现是「先从队列删掉 → 把原文放回输入框」：那条路由附件块一起撤出队列，编辑完只剩文字，等于丢附件 | 已改为原地编辑：点「编辑」把正文放进输入框并出现「正在编辑排队消息 · 附件会保留」提示条（保存/取消），保存走宿主 `{kind:'edit', content:[{text}]}`，附件块不动；这中间被取走发出时保存会报「已经发出去了」，不静默失败。实测该动作契约：未知 itemId 回 `session/queue-item-not-found`（说明 action 形状被接受） |
| P2 | **终端「开启会话」与 PWA 新建会话统一** | `/agents/` 里的开启会话流程与 PWA 的「新建会话」不一致（工作区选择、命名、初始上下文等） | 两边使用同一套工作区选择、命名和创建后打开逻辑 |
| P2 | **终端页主题跟随/手动** | PWA ✅ v111 已支持「跟随系统 / 浅色 / 深色」；`/agents/` 终端页还没有同一套切换 | 终端页默认跟随系统，也能手动切浅色/深色，并与 PWA 选择一致 |
| P1 | **会话页补齐「权限控制」参数** | ✅ v127：composer 权限 chip + sheet，切换 `/permission` 命令；支持 工作区写入 / 完全访问 | 会话页可直接查看并调整；变更即时生效或报错 |

> 第 3 条的主 PWA 部分已在 v111 完成；这里保留的是「终端页也要同一套主题」的缺口。

### 4.3 AI-HUB 拆解复核（2026-11-21）
对照 `AI-HUB界面拆解.md`：P0（主题、Markdown、消息样式、Composer 模型/推理、顶栏）和 P1 大部分已完成；下面只列**仍未做或只做了一半**的。

| 优先级 | 项 | 现状 / 差距 | 验收 |
|---|---|---|---|
| P1 | **连接详情页** ✅ v189 / v190 | 之前只有 `/health` + 一次延迟，出问题看不出手机走哪条路 | v189 先把信息补全；**v190 按新设计规范重做**：不再是临时 sheet，并入「设置 → 连接」子页，用 `heroBackHeader` + `slabel` 分组 + `groupcard/srow` 行（标题 + 副标题 + 右值）。分组：连接方式 / 当前线路 / 中转（地址 + 状态/延迟）/ 直连（局域网 + 公网 + IPv6）/ 实例（设备名、实例 ID、最近上报、复制诊断、重新测速）/ 其他。数据全部来自 `/api/mobile/v1/connection-info` + 现测 `/health` |
| P2 | **运行状态用时** ✅ v185 | 之前只有「深度求索中…」，没有用时 | 已加：运行中显示「深度求索中… 12s / 1:15」；只在客户端亲眼看到 `turn/start` 时计时（打开页面时已在跑的不计时，避免从 0 起算误导），`turn/end` 清空且不占布局 |
| P2 | **统计热力图 + 最近会话排行** ✅ v191 | 已有 KPI、柱状图、按模型、按天；没有热力图和最近会话 | 已加：`活跃热力（最近 30 天）`（独立取 `?range=30d`，7 列一周、按输出 tokens 分 3 档 + 少/多图例），以及 `最近活跃会话` 前 6 条（按最后活跃时间排，**不叫「排行」**，因为宿主没有按会话的 token 接口）；统计页本身也从临时 sheet 并入「设置 → 统计」子页 |
| P2 | **消息里文件卡下载/预览** ✅ v187 | 图片可全屏缩放；文件卡只有「复制路径 / 打开所在目录」 | 已加：文件卡 →「在 App 内播放」（视频用 `<video controls>`）/「保存到手机」。宿主 `session/file` 只让读**会话工作区**里的文件，且分段 ≤2MiB、非尾段 64KiB 对齐；客户端按 2MiB 分片取回拼 Blob。实测 206 + 字节数一致 |
| P1 | **文件浏览器「存到手机」+ PDF/图片预览** ✅ v198 / v199 | v198 只在「文件」页加了 `⤓`，**右侧「目录」面板没加**（用户实际用的是那个）；非文本点开仍走文本查看器，PDF 显示成一屏源码；而且 iOS Safari **不支持 `blob:` + `<a download>`**，点了什么都不发生 —— 桌面 Chrome 测不出来，所以 v198 上了手机等于没修 | v199 三处一起修：① 面板 `frow` 也加 `⤓`，行点击统一走 `openHostPath`（文本→查看器，PDF/图片→媒体预览，其它→下载）；② `fetchHostFile` 返回的 Blob 补上 MIME（`mimeOfName`），**这是 PDF 乱码的真因**；③ iOS 上改成 `navigator.share({files})` 存到「文件」，否则给「在浏览器打开」，桌面/安卓仍用 `<a download>`。实测：PDF 2.5MB 正常渲染、面板 3 个文件行都有 `⤓`、iPhone UA 下弹出「存储到「文件」/ 分享」 |
| P2 | **查看器视觉统一** ✅ v224 | 查看器恒深色（纸面皮肤下也全黑，跟系统不一致）；PDF/图片底部给「在浏览器打开」留一大条空白；动作按钮一个右上、一个底部 | 已改：① `.viewer` 不再覆盖主题 token，跟随纸面/碳黑（实测背景 `rgb(246,245,241)`）；② 媒体（PDF/图片/视频）`flex:1` 铺满剩余高度，正文 `padding:0`；③ 「存到手机 / 在浏览器打开」统一成右上角图标按钮（新增 `openExternal` 图标）；④ 顺手修 `.vhead .ico svg` 没有 `fill:none` 导致图标被填充成实心黑块 |
| P2 | **消息重试** | 有复制/分支，没有重试；需要宿主 retry 端点 | 失败或普通助手消息可重试，状态可见 |
| P2 | **新会话页：chips + 大 Composer** ✅ v193 | 以前点＋只弹「选择工作区」sheet，选完才进空会话，还得再打一次字 | 已做：独立新会话页（`heroBackHeader` + 大输入框 + chips），选 **工作区**、选 **模式（共享工作区 / 隔离工作树，对应宿主 `session/new` 的 `isolate`）**，写完直接发第一条——创建会话、打开、把内容塞进 composer 发送一气呵成。⌘/Ctrl+Enter 也能发。**没有模型 chip**：宿主 `session/new` 只收 `workspaceId/cwd/isolate/keepWorktree`，不收 preset/模型，模型仍进会话后切 |
| P2 | **设置页结构化** ✅ v192 | 分组早就有（外观/通知/连接/应用），但行里的副标题是死文案：「通知提醒」不管开没开都写「推送开关、完成提醒」，开关还藏在子页里 | 已改：`通知提醒` 与 `完成时总是推送` 直接放在首页做成开关，副标题显示**真实状态**（未开启 / 已开启，这台设备会收到推送 / 系统里被拒绝…）；`已配对设备` 显示实际台数；「推送诊断」保留为子页入口。异步状态用 `settingsFacts` 缓存 + 拿到后重绘一次 |
| 备注 | 会话列表按设备分组 | 依赖「多设备/多宿主」（已在 P2）；当前按工作区分组 | 多设备接通后再按设备分组 |
| 不做 | 会话列表两行预览 | 用户明确要一行标题，保持现状 | — |

> 结论：拆解文档里的核心视觉/交互（浅色主题、Markdown、气泡、Composer、顶栏、sheet、抽屉、代码高亮、图片放大）已经完成；剩下主要是「连接详情、统计增强、文件下载、重试、新会话首页、设置分组」这些周边功能。

### 4.4 本地端口预览（手机看电脑上起的页面）🟡 **P0**（2026-11-22 用户提出；2026-11-25 用户指定提到 P0，落地计划见 §9.4 / F13）

- **需求**：电脑上起了个 dev server（`127.0.0.1:3000`、`:5173` 之类），想在手机 PWA 里直接打开看，不用跑回电脑前。Moshi 有这个功能。
- **可行性**：**可行**，而且不用动 Caddy 和中转——现成的 `/api/*` 已经一路转到宿主插件（`/api/*` → 中转 → 宿主 web 端口），新功能挂在 `/api/mobile/v1/preview/…` 下面就能到手机。
- **四个难点（按风险排序）**
  1. **认证**：iframe 里的子请求带不了 `Authorization` 头。两条路：
     - ① PWA 先向宿主要一张**一次性 ticket**，iframe URL 带 `?t=…`，代理校验完即失效（作用域最小，推荐）；
     - ② 用 `dsh_lan` cookie（`lib/mobile/auth.js` 已经支持 cookie 认证），但要处理 SameSite/Secure，且 cookie 作用域比 ticket 大。
  2. **HTML 重写**：目标页里的绝对路径（`/assets/x.js`、`/api/foo`）会打到我们自己的 `/api` 上。要么给 HTML 注入 `<base href="/api/mobile/v1/preview/<port>/">` 并把所有子请求都挂在同一前缀下（首选，稳），要么做 URL 重写（DOM 一变就脆）。
  3. **WebSocket / HMR 不通**：Vite 热更新走 ws，而 `/api/*` 这条隧道不支持 ws 升级（只有 `/tunnel` 支持）。所以「页面能看、改完不会自动刷」，要 HMR 得另开一条 ws 通道。
  4. **安全**：只能允许 `127.0.0.1` / `localhost`，端口要白名单或至少黑名单（别把 `2375` 这种 Docker API、`6379` 之类顺手暴露到公网），并且默认只做 GET/HEAD 只读，不转发写请求。
- **建议的最小可用范围**：输入 `端口`（默认 127.0.0.1）→ 只读代理 → 全屏 iframe 打开；失败要有明确原因（端口没监听 / 被拒绝 / 超时 / 上游 4xx）。HMR、POST、cookie 先不做。
- **依赖**：① 插件补丁（新路由 + 反向代理 + ticket 签发，参照 `patches/` 现有做法，插件升级后要重新套用）；② PWA 前端（入口页：端口输入 + 最近用过、iframe 容器、返回手势）；③ 台账 §7 的安全边界要同步补一条（「本机端口预览」的暴露面说明）。
- **2026-11-25 复核（对比 fish-pocket 后）**：宿主侧已有一套 `lib/relay/preview.js` 的预览字节管道，但它是给**原生内置浏览器**用的——原生端用 WKWebView 的自定义 scheme 把 `localhost:<port>` 的请求拦下来塞进管道，网页侧没有这一层拦截，**不能复用**。所以本条仍按上面①的「前缀反代 + `<base href>`」方案走，代价就是本文已写明的"页面能看、改完不会自动刷"（HMR 不通）与不转发写请求。别指望宿主管道能省掉这段工作量。
- **2026-11-25 可行性验证结论（`pwa-e`，`REPORT.md`）**：① 走**独立 Cordis bundle**（`inject:['webServer']`，`kind:'prefix'`），**中转与 Caddy 零改动**；② 中转 `dsh-relay` 不校验凭据、只按 `x-dsh-instance` 头路由，路径不设白名单；③ 但 iframe 发不出自定义头，**必须由 `sw.js` 给 `/api/mobile/v1/preview…` 前缀补这个头**，否则一律 404 —— 这是本条新增的硬依赖，待用户确认是否接受。

---

## 4.1 P3 工程质量（2026-11-21 review）

> 这些不是功能点，是这轮 review 发现的**架构/流程风险**，按"不做会不会出事"排序。

| 优先级 | 项 | 为什么 | 建议 |
|---|---|---|---|
| P0 | 部署/工作区护栏 ✅ v111 | 最近多次出现并行会话直接改 `pwa/`（master 工作区），脏文件阻塞合并；主会话部署时还把未提交改动带上了线 | 已加：`deploy.ps1` 脏树拒绝、部署前 preflight、上传后 md5 校验；规则仍要求只有主会话碰 `pwa/`，合并/部署先征得用户同意 |
| P0 | 推送端到端验收 ✅ 已完成（2026-11-22 用户确认重启验收通过） | 宿主补丁已装但未重启，badge/通知点击链路没有一次完整闭环 | 重启 DSH 后跑一次「杀 App → 收通知 → 点通知 → 进对应会话 → 看角标」，结果记台账 |
| P1 | 自动化冒烟/回归 🟡 部分 | 目前有静态 preflight，但没有浏览器级 UI 回归 | 后续加：启动 dev-proxy + headless 打开列表/会话，断言关键节点与 no console error；再覆盖配对、发送、审批。**2026-11-22 已用 agent-browser 手动跑通一轮**（登录→列表→搜索→行菜单→会话→弹层→文件→md 预览→设置），脚本化仍待做 |
| P1 | dev-proxy 的 `/api` 指到了错的 sidecar ✅ v182 | `dev-proxy.mjs` 里 `UPSTREAM.port = 18787`，那是 LAN/中转 sidecar（`relay.json` 的 `lanPort`），对 `/api/mobile/v1/*` 强制要设备 token；宿主手机 API 实际在 **61877**。结果本地开发永远配不上对，还报 `unauthorized: 缺少或无效的移动 token` 误导排查 | 改成 61877（或从 `DSH_WEB_PORT` 读）；2026-11-22 已用同一配对码在 18787/61877 上对比复现 |
| P1 | 插件补丁兼容校验 ✅ v111 | `patches/push-notify.js` 依赖插件内部文件/模块（`read-receipts.json`、`storages/workspace.json`、`approvals.js`、`questions.js`） | `node patches/check.mjs`：检查依赖、hash、补丁关键函数；插件升级后先跑 |
| P1 | 版本/缓存健康检查 ✅ v111 | 忘 bump `sw.js` CACHE 或部署了旧文件时，手机可能长时间看旧版；现在只能人工核对 VERSION | 设置 →「版本自检」对比本地/线上；`deploy.ps1` 上传后 md5 校验 |
| P2 | 缓存 schema 版本 ✅ v111 | `dsh.cache.list` / `dsh.cache.msgs` 结构变了没有迁移机制，旧结构可能导致首屏错乱 | `CACHE_SCHEMA` 不匹配时只清列表/消息缓存 |
| P2 | E2EE 评估 ⬜ | 当前 PWA 走明文 API（TLS 到 VPS / 反代后明文到宿主），VPS 可见会话内容；插件本身支持 v2 信封 | 先明确威胁模型：如果 VPS 不可信，再接 v2 E2EE；否则记为已知边界 |

---

## 5. 明确"不要做"或"做不了"的

| 项 | 原因 |
|---|---|
| 去掉键盘上方 `^ ∨ ✓` 工具栏 | iOS 系统 UI，Web 层无 API，只有原生壳（WKWebView `inputAccessoryView=nil`）能关 |
| 锁屏推送（不装 Web Push） | PWA 被挂起/杀掉后没有进程，必须靠 Web Push |
| 服务端内容检索 | 部署侧 `session-query` 的 `openAt` 是 `never`，接口直接 400 |
| 改 `dsh-mobile-plugin` 上游 | 已有本地补丁（`patches/`），升级后要重新套用，不要 fork 整个包 |
| 视频内嵌播放 | `session/send` 只收 text/image，宿主没有文件流接口；当前只做文件卡 + 路径 |
| 复用宿主 `preview` 字节管道做端口预览 | 那是原生内置浏览器的拦截层（WKWebView 自定义 scheme），网页没有等价物；见 4.4 与 9.4 |
| 把 DSH 引擎搬进手机（fish-pocket 路线） | 需要 nodejs-mobile + 原生运行时 + 服务替换，属原生 App，不是 PWA 的延伸；见 9.4 |
| 灵动岛 / Live Activity / 小组件 / Siri / 分享扩展 / Watch | Web 无对应 API，只有原生壳能做；见 9.4 |

---

## 6. 推送系统现状（2026-11-20）

```
DSH 插件 sendFrame() ──► ~/.dsh/webpush.json ──► https://dsh.easymana.online:8443/push/notify
                                                     │
                                    38.189.61.57 上 dsh-push.service (VAPID)
                                                     ▼
                                             Apple 推送 → iPhone
```

- **已通**：VPS 服务、VAPID、订阅（`subs=1`）、SW 的 `push`/`notificationclick`、角标。
- **补丁已装、已随 2026-11-22 重启生效**：`patches/push-notify.js` 已覆盖 `~/.dsh/profiles/desktop/node_modules/dsh-mobile-plugin/lib/mobile/push-notify.js`（插件 0.5.90 原文件备份 `.bak.<ts>`），`patches/check.mjs` 通过；2026-11-22 用户确认已完成重启验收，badge / 点击通知链路已跑通。
- **2026-11-21 01:10**：`push/server.mjs` 已更新到 VPS `/opt/dsh-push/server.mjs`（原文件备份 `.bak.<ts>`），`dsh-push` 已重启并 active；「完成通知总是推送」的 per-device 偏好已生效。
- **验证**：重启后 `journalctl -u dsh-push -f` 应出现带 `badge` 的 `[notify]` 帧；没重启时推送只是不带 badge（不会发错数字），不要据此判断代码失败。
- **完成类推送**默认只在"你不在看"时发（60 秒心跳窗口）；在「设置 → 通知提醒」里开启「完成时总是推送」后跳过这个窗口（按设备偏好，服务端已支持）。

---

## 7. 安全审查（2026-11-21）

### 已处理

- **配对入口收紧**：`pairingPolicy` 已设为 `deny`（`~/.dsh/relay.json` 已确认），并已轮换配对码/票据。现有设备凭据不受影响；要配新设备时临时改回 `code`，配完立刻关。
  - 背景：公网 `POST /api/mobile/v1/pair` 实测可达，且当前 PWA 走老格式 `{code,device}`，默认策略 `code` 会接受 6 位码。限速是全局 60 → 10 → 2 次/分钟，但码不轮换；按 2 次/分钟，约 **347 天可枚举完 100 万码**，持续攻击一年内可保证命中。关闭配对是当前最有效的缓解。
- **agents bridge token 轮换**：已换成 32 位随机 token（`%LOCALAPPDATA%\agents-bridge\token.txt`），bridge 已重启；匿名 `GET /agents/panes` 现在返回 401。
  - ⚠️ 轮换时 PowerShell 5.1 不支持 `RandomNumberGenerator.GetBytes`，曾把 token 写空并重启，导致 18888 在约 **02:05–02:09（约 4 分钟）** 处于无鉴权状态；随后立即用正确方法生成新 token 并重启修复。Caddy 未开访问日志，无法完全排除这几分钟有人访问 `/agents/*`；如担心可检查 herdr/agent 历史。
  - 之前用过 `?token=` 的页面需要重新在 Agents 的 ⚙ 里粘贴新 token（PWA 终端用的也是同一个 bridge token）。

### 待处理（按优先级）

- ~~**P0** `/push/subscribe` 无鉴权…~~ ✅ **已修（2026-11-22 复核）**：VPS 上 `/opt/dsh-push/server.mjs` 的 `/push/subscribe` 与 `/push/unsubscribe` 都先过 `validDevice(req)`（拿 `Authorization: Bearer` + `x-dsh-instance` 回查宿主 `/api/mobile/v1/sessions`），实测无凭据 POST 返回 **401 device-credential-required**。`broadcast()` 只发给这些已授权设备的端点，属于同一主机的多设备分发，不是公网任意订阅。
- ~~**P1** 部署的 Caddy 缺 HSTS / Frame / Permissions~~ ✅ **已加（2026-11-22）**：站点级 `header{}` 上了 `Strict-Transport-Security max-age=31536000`、`X-Frame-Options SAMEORIGIN`（**不能 DENY**：`/agents/` 会被 PWA 用 iframe 内嵌）、`X-Content-Type-Options nosniff`、`Referrer-Policy no-referrer`、`Permissions-Policy`，并隐藏 `Server`。`caddy validate` 通过后 reload，线上实测头都在、首页 200、`/api/mobile/v1/health` 正常。**CSP 仍未加**（要逐条试 `default-src`/`script-src`，与内联单文件架构冲突）。
- **P1** 配对码 TTL / 连续失败自动轮换（插件补丁），以及新设备配对提醒；这样即使临时打开配对，也不用靠人记得关。
- **P2** E2EE 评估；设备凭据一年有效且全权限；恢复链接 `#token=` 的转发/截图风险。
- **P2** `/agents/` 接受 `?token=`，容易进浏览器历史和反代日志；建议去掉 query token 或改一次性码。

## 8. 验收方式（每次改动）

```powershell
cd D:\Vibe\PWA\pwa
# 1. 语法
$m = [regex]::Match((Get-Content index.html -Raw -Encoding UTF8), '(?s)<script type="module">(.*?)</script>')
$m.Groups[1].Value | Set-Content $env:TEMP\app.mjs -Encoding UTF8
node --check $env:TEMP\app.mjs
# 2. 版本号 +1（APP_VERSION 与 sw.js CACHE，CACHE = APP+1）
# 3. 部署（只有主会话；deploy.ps1 会写 VERSION）
./deploy.ps1
# 4. 手机上：杀进程重开 → ☰ 看版本号
```

**更新本文的时机**：开工前读最新状态；完成一项就改对应条目的状态与版本；每次发版更新第 1 节「进度快照」和第 6 节推送现状。这样任何会话接进来都能从这一页知道进度。

## 9. 可观测性与手机侧闭环（2026-11-25 · 对比 fish-pocket 后的盘点）

> **起点**：对比 `imsai-sh/fish-pocket`（iOS 原生，把 `@deepseek-ai/dsh` 引擎整个装进手机：nodejs-mobile 的 Node 24 + Python/Git/FFmpeg 原生嵌入，SwiftUI 全量重写）。
>
> **三句话结论**：
> 1. **引擎搬进手机这条路整体不可移植**——网页既没有子进程也没有原生运行时，硬做等于换产品形态。
> 2. **它的远程控制那半部分弱于我们**：只有本地通知（无远程推送）、远程会话没有终端/内置浏览器/Git 面板；这三样我们已上线。
> 3. **我们的缺口不在能力、在"没接线"**：`dsh-mobile-plugin` 的 mobile API 有 200+ 条路径，PWA 目前只用了约 45 条，其中没用的那批里有一组**专门为手机写的投影**（阶段、步骤、停止交代、子代理目录、工作流树）。
>
> 本组编号 `F*`，与 1.x / 2.x / 4.x 不冲突。完成一项改状态并写版本，同时更新第 1 节。

### 9.1 优先级总表

| 优先级 | 编号 | 优化项 | 现状 | 宿主是否已支持 | 工作量 | 状态 |
|---|---|---|---|---|---|---|
| P0 | F13 | 端口预览 | 独立 bundle + SW 补实例头 | ✅ 预览路由 | 大 | ✅ 已上线 v263 |
| P0 | F14 | 端口预览交互 | 确认后单端口限时可写 | ✅ 写请求转发 | 中 | ✅ 已上线 v267 |
| P0 | F1 | 过程进度：待办阶段 + 实时步骤清单 | 阶段与实时步骤 | ✅ `todo-phases.js`、`live-steps.js`（`session/live-steps` 帧） | 小 | ✅ 已上线 |
| P0 | F2 | 语音输入 + 回复朗读 | 听写与朗读 | 不需要（浏览器原生） | 小 | ✅ 已上线 |
| P1 | F3 | 子代理目录与面板 | 子代理面板与打断 | ✅ `/subagents`、`/subagents/interrupt` | 中 | ✅ 已上线 |
| P1 | F4 | 停止交代卡 | 停止摘要 | ✅ `/session/stop-summary` | 小 | ✅ 已上线 |
| P1 | F5 | 定时任务页 | 定时任务管理 | ✅ `/schedule/*`（9 条） | 中 | ✅ 已上线 |
| P1 | F6 | 接管/交还的只读语义 | 桌面端运行中默认只读 + 接管/交还条 | 不需要（用 `mobile:` rpcId 前缀判来源） | 中 | ✅ 已上线 v267 |
| P1 | F7 | 断线静默重连 | 5s 静默宽限 + 800ms 淡出防抖 | 不需要 | 小 | ✅ 已上线 v267 |
| P2 | F8 | 消息缓存迁 IndexedDB | IndexedDB 缓存 | 不需要 | 中 | ✅ 已上线 |
| P2 | F9 | 过程播报开关 | 设置页已接 `/narration`（默认关） | ✅ `/narration`（默认关，来源 `mobile-narration`） | 小 | ✅ 已上线 v267 |
| P2 | F10 | mux 单连接 | 每条请求 + 一条 SSE | ✅ `/mux`（兜底仍走 HTTPS+SSE） | 中 | 暂缓 |
| P2 | F11 | 多宿主会话列表 | 一次一个宿主 | ⚠️ `x-dsh-instance` 头有，中转侧待验证 | 大 | ⬜ |
| P3 | F12 | 工作流运行树 | 未接 | ✅ 随消息/流下发（`workflow-runs.js` 折 run→phase→member） | 中 | 暂缓 |

### 9.1.1 决策记录（2026-11-25 用户逐条拍板）

| 议题 | 结论 | 影响 |
|---|---|---|
| F1 跨轮 phase | **`turn/start` 清空**，新一轮显示「已跑 N 步」+ 不定长条 | 改 pwa-j，需重验 |
| F2 麦克风 | **常驻可见**（不再依赖设置开关才出现） | 改 pwa-j，需重验 |
| F2 槽位形态 | **两个按钮都常驻**：🎙 在左、↑ 在右；空输入时 ↑ 半透明不可点 | 已改（`07e0bbd`），复验通过 |
| F3 入口 | **A 派发轮末尾**一条「⤷ N 个子代理 · 1 跑中」 | 设计稿已符合，可直接开发 |
| F3 列表形态 | **A 底部 sheet**，点某行再进只读视图 | 同上 |
| F3 能否回话 | **A 只读 + 打断**，不给 `/subagents/prompt` 入口 | 同上 |
| F4 折叠态 | **A 一行摘要**「■ 这一轮被停止 · 1:42 · 做了什么 4 · 没做完 2 ›」，点开看四段 | 同上 |
| F4「照这个继续」 | **A 只预填输入框**，不自动发 | 同上 |
| F5 新建页 | **A 频率四选一 + 时间 + 目标 + 工作区 + 提示词**，cron 收进「高级」 | 同上 |
| F2 图标（2026-11-25 真机反馈） | 麦克风/朗读都改**线性 SVG 图标**，不用 emoji | `9fd848d`，preview `f1f2c` |
| F2 松手行为（2026-11-25 真机反馈） | 松手**不自动发送**，文字留在输入框待编辑；浮层文案改「松开结束 · 上滑取消」 | `9fd848d`，preview `f1f2c` |

> 六条都落在设计稿原来的 A 选项上，所以 F3/F4/F5 的图不用重画，只需把「待拍板」表标成已定。

### 9.2 条目明细
#### F1 过程进度：待办阶段 + 实时步骤清单 ✅ 已上线

- **现象**：跑长任务时手机只有一行「深度求索中… 1:15」，看不到第几步、这一步在干什么；桌面端有过程清单。
- **宿主给的数据**：`lib/mobile/todo-phases.js`（`slimTodoArguments` / `todoPhaseOf`，只下发"第几步/共几步/那步叫什么"，避免把整份中文待办搬上线路）；`lib/mobile/live-steps.js`（`drainLiveSteps` → `session/live-steps` 帧，每步一行摘要，摘要由电脑算）。直播与历史共用同一套口径。
- **做法**：`onFrame` 增处理 `session/live-steps`；会话头把运行态换成 `第 3/7 步 · 正在读取文件`，点开可看已跑步骤。
- **验收**：跑一条 ≥5 步的任务，步数从第 1 步起递增；杀 App 重进仍能看到已完成步骤。
- **已知边界（2026-11-25 合并冒烟发现）**：会话刚打开 350ms 内立刻上滚，会被 `openSession` 的贴底校正（rAF + 350ms）拉回底部；稳定阅读位置不受影响。记为后续小项，不阻塞 v251。
- **2026-11-25 决策（用户）**：`turn/start` 时**清空** `state.phase`——新一轮不等模型写待办的那几秒，用「已跑 N 步 + 不定长条」，不沿用上一轮的「第 7/7 步」。

#### F2 语音输入 + 回复朗读 ✅ 已上线

- **为什么**：手机上打字才是真成本；fish-pocket 把这做成了按住说话 + 朗读，网页侧有等价 API。
- **做法**：`webkitSpeechRecognition`（iOS Safari 14.5+，必须用户手势触发、要麦克风权限）按住说话转文字；`speechSynthesis` 读最新回复并给"停止朗读"。
- **注意**：iOS 上识别是走系统的，不是本地模型；离开前台会中断，需在 `visibilitychange` 里收尾。
- **验收**：中文一句话能出字并发送；朗读可中断、切回前台不重复朗读。
- **2026-11-25 决策（用户）**：麦克风**常驻可见**；右侧**两个按钮都常驻**（🎙 在左、↑ 在右，空输入时 ↑ 半透明不可点）。→ 当前实现是「单槽位二选一」，需改；改完重上 preview 并**重跑独立验证**。

#### F3 子代理目录与面板 ✅ 已上线

- **现象（2026-11-25 更正）**：宿主 `/sessions` **会返回子代理会话**（带 `origin:'subagent'` 与 `parentSessionId`），而 PWA 没有按这两个字段做任何处理——所以子代理会话**混在列表里当普通会话**，看不到父子关系、看不到整体进度，也没有打断入口。
  > 上一版这里写「`origin==='subagent'` 的行被侧栏跳过」，那是**原生 App 的做法**，不是 PWA 的现状；已更正。
- **宿主给的数据**：`/subagents`（从会话投影 `subagentCatalog` 重建，`0.2.0` 没有 `subagent.list` RPC）、`/subagents/prompt`、`/subagents/interrupt`。
- **做法**：派发那一轮末尾加一条「派了 N 个子代理」入口（见设计稿 ①），点开是子代理列表 sheet（②），再点进只读视图（③）；主会话删掉后要能优雅降级。
- **待定**：要不要在列表里把子代理会话折叠进父会话（设计稿里列为取舍项，等用户拍板）。
- **验收**：派 2 个子代理，从主会话进得去、看得到各自状态、能打断其中一个。

#### F4 停止交代卡 ✅ 已上线

- **宿主给的数据**：`/session/stop-summary?sessionId=…&turn=…`，把这一轮跑过的步骤折成「做了什么 / 看到了什么 / 没做完什么 / 对外发出几次」，对应桌面 `StopSummaryCard`。
- **做法**：`session/stop` 成功后拉一次，在被停的那轮末尾插卡；拉不到就不画（不要显示空卡）。
- **验收**：长任务中途停止，卡片出现且四条内容与过程一致。

#### F5 定时任务页 ✅ 已上线

- **宿主给的数据**：`/schedule/list|view|create|update|delete|pause|resume|run|history|catalog`。
- **做法**：设置里加「定时任务」子页：列表（下次触发时间 + 状态）、暂停/恢复、立刻跑、看历史；新建只做最常用的几项（时间 + 目标会话/新会话 + 提示词）。
- **验收**：建一条 5 分钟后触发的任务，到点在新会话里跑起来，完成推送能收到。

#### F6 接管/交还的只读语义 ✅ 已上线

- **来源**：fish-pocket 远程会话的「别人在电脑上开的会话默认只读，点接管才能发，用完交还」。
- **我们的判据**：`/sessions` 的 `lastTurn` 带来源，`mobile:` rpcId 前缀 = 手机发起；非手机发起且正在跑的会话，输入框降级为只读 + 一颗「接管」按钮。
- **注意**：这是交互语义不是权限，接管只是解除 UI 限制，不改宿主侧权限。
- **验收**：电脑上发一条，该会话在手机上显示只读；点接管后能发；交还后恢复只读。

#### F7 断线静默重连 ✅ 已上线

- **现状**：`openStream` 已有 3s 重试，但连接胶囊/横幅可能瞬时翻转成"断线"，闪一下比不断更难受。
- **做法**：断开 <5s 不改 UI；超过才显示「正在重新连接…」；恢复后 800ms 再淡出，避免抖动。
- **验收**：飞行模式 3 秒内开关一遍，界面无闪烁、无重复消息。

#### F8 消息缓存迁 IndexedDB ✅ 已上线

- **现状**：`saveMsgCache` 写 localStorage，单会话 300KB 上限、只留最近 10 个会话、最多 120 条，超了就截断——长会话从后台回来是空的。
- **做法**：IndexedDB 三个 store（sessions / messages / blobs），localStorage 只留指针与版本号；按会话分页写，节流到 1s。
- **验收**：打开一个 300 条消息的会话，断网重开能完整读出来；`CACHE_SCHEMA` 迁移不丢数据。

#### F9 过程播报开关 ✅ 已上线

- **宿主给的数据**：`/narration`（`lib/mobile/narration.js`，默认关）。它在一轮跑久之后经 `agent/pre-step` 递一句话，让模型说明在干什么；来源是 `mobile-narration` 而非 `user`，所以不会冒充成你发的气泡。
- **代价**：这些话是真进对话正文的，会留在历史里也花 token——设置里必须写清这一点，默认关。
- **验收**：开开关跑一条 3 分钟任务，中途有一两句播报；关掉后不再出现。

#### F10 mux 单连接 暂缓

- **宿主给的数据**：`/api/mobile/v1/mux`——一条 WS 上多路复用文本类请求（发送/事件/JSON 读），宿主逐条转成回环 HTTP，权限与 E2EE 那一层一行不动；连不上就回落原来的 HTTPS+SSE。
- **收益**：弱网、切换基站、省电；单连接比"每条请求一条 TCP + 一条 SSE 重连"稳。
- **做法**：能力探测（WS 打 handshake 成功再切），发送与事件订阅走 mux，二进制下载仍走 HTTP。
- **验收**：模拟 3G + 抖动，发送成功率与重连次数对比现状。

#### F11 多宿主会话列表 ⬜（需先验证）

- **来源**：fish-pocket 把本机 + 多台远程机器混在一个列表，按设备分组。
- **前置验证**：一台设备的凭据能否带 `x-dsh-instance` 打到不同宿主；中转是否支持按实例路由。**验证不过就不要做**，否则做成"切宿主 = 重新配对"等于没做。
- **做法（验证通过后）**：设置里维护宿主列表；会话列表按设备分组；每个会话记 `instanceId`，发送时带上。

#### F12 工作流运行树 暂缓

- **宿主给的数据**：`workflow-runs.js` 把四条 `tool-workflow/*` 事件折成 run→phase→member 三层（与桌面 `workflowRunDefinition` 同形状），历史走 `history-derive`、直播走 `stream`，不需要新路由。
- **做法**：workflow 节点画三层折叠树，成员带状态色（跑中/完成/失败/取消）。
- **验收**：跑一个 workflow，能展开看到阶段与成员；结束后状态正确落定。

#### F13 端口预览 ✅ 已上线 v263

通过独立预览 bundle 与 SW 转发本地服务，详见 §9.4。

#### F14 端口预览交互 ✅ 已上线 v267

默认只读，确认后单端口可写 10 分钟，详见 §9.6。

### 9.3 借来的交互约定（不改代码也值得知道）

| 约定 | 出处 | 我们怎么用 |
|---|---|---|
| 别人在开的会话默认只读，显式「接管」 | fish-pocket 远程控制 | F6 |
| 断线几秒内界面完全不变 | 同上 | F7 |
| 会话按时间 / 项目 / 设备分组 | 同上 | F11 |
| 重开 App 回到上次所在会话 | 同上 | 已有 `consumePendingOpen`（推送深链），缺"冷启动恢复上次" |
| 工具卡「一句话摘要 + 展开详情」 | 同上 | 已有 `renderTools`，够用 |
| 附件先存草稿、发送时才引用 | 同上 | 未做；断网发图会丢，随 F8 一起考虑 |

### 9.4 F13 / §4.4 端口预览 ✅ 已上线 v263（以下为原落地计划）

> **2026-11-25 更正**：这条需求一直都在 §4.4（⬜），不是新增。上一轮口头把它列成"不做"是误判——当时只看到"宿主已经有 preview 管道"就下了结论。读完 §4.4 自己的可行性分析后修正：**否掉的只是"复用宿主管道"这条捷径，不是这个功能**。功能按 §4.4 原方案做，本条只补落地的顺序与验证点。

**为什么宿主管道不能直接复用**：`/api/mobile/v1/preview` 不是 HTTP 路由，是 `registerUpgradeRoute` 的 **WebSocket 升级路由**（`lib/routes/mobile-api.js:917` → `lib/relay/preview.js` 的 `handleUpgrade`）。原生 App 靠 WKWebView 的自定义 scheme 把 `localhost:<port>` 的请求拦下来、按帧塞进这条 WS。网页侧两道都没有：Service Worker 里没有 `WebSocket` API，页面也拦不到 iframe 的子请求。所以只能走 HTTP 前缀反代。

**P0 验证已完成（2026-11-25，`pwa-e` / commit `a6e017b`，报告见 `docs/design/F13-preview-probe/REPORT.md`）**：

- 中转是独立 Rust 守护进程 `dsh-relay 0.1.28`（`127.0.0.1:18788`），**不校验设备凭据**，只按 **`x-dsh-instance` 头**路由；不带这个头由中转直接回 `404`。
- 中转对路径**不做白名单**，任意深路径原样转给宿主；宿主 `dsh-host-webserver` 支持 `kind:'prefix'`（精确 → 最长前缀 → fallback），所以**新前缀不需要改中转、也不需要改 Caddy**。
- 宿主 webServer 没有全局鉴权，鉴权在 handler 层 —— 独立 bundle 自己管就行。
- Caddy 返回 `X-Frame-Options: SAMEORIGIN`、**无 CSP**，同源 iframe 可用（代理时要剥掉被代理页自带的 XFO/CSP）。
- **硬前置（4.4 原来漏了）**：iframe 的文档请求与全部子资源都发不出自定义头，`x-dsh-instance` 只能由 **PWA 的 Service Worker 补**，否则预览一律 404。
- **2026-11-25 决策（用户）**：**接受**「预览依赖 SW」这条硬依赖——`sw.js` 只对 `/api/mobile/v1/preview…` 前缀补 `x-dsh-instance`（+ ticket/凭据），其余请求原样穿透；中转与 Caddy 保持零改动，不在 VPS 里写实例号。备选（实例头写进 Caddy）已否，理由是实例号换号会漂移。

| 阶段 | 做什么 | 产出 | 验证 |
|---|---|---|---|
| **P0 验证** ✅ 已完成 | 见上方结论：中转只认实例头、路径不设白名单、Caddy 不挡 iframe | 走「独立 bundle」，中转/Caddy 零改动 | 报告 `REPORT.md` |
| **P1 MVP**（1–2 天） | ① 新 bundle：exact 路由发一次性 ticket + prefix 路由反代（只 GET/HEAD、只允许 `127.0.0.1`、端口黑名单、剥 XFO/CSP、注入 `<base href>`）；② `sw.js` 只对 `/api/mobile/v1/preview…` 前缀补 `x-dsh-instance`（+ ticket/凭据），其余请求原样穿透；③ 前端入口 + iframe + 四种失败原因 | 只读预览可用 | `python -m http.server 8000`，手机能看到页面与静态资源 |
| **P2 打磨**（按需） | 最近使用列表、下拉刷新、错误页、返回手势 | — | — |

**已知不做**：HMR / WebSocket（`/api/*` 隧道不支持 ws 升级，要另开通道）、POST 等写请求、cookie 透传。

**风险**：① 插件/中转升级后路由可能消失 → 进 `patches/check.mjs` 的检查项；② 端口暴露面 → 黑名单 + 只读；③ 绝对路径与 path-based SPA 路由可能仍会坏（`<base href>` 只解决前者）→ 验收先用普通静态页，别一上来就 Vite/Next。

**排期建议**：F13 已于 2026-11-25 由用户指定提到 **P0**。它动宿主侧，和 F1/F2（纯前端）不是一类活，所以走**两条并行分支**：F13 先跑 P0 验证（0.5 天，定"挂独立 bundle 还是 patch 插件"），F1+F2 同时开工；F13 不与前端改动混在同一个 PR 里。

### 9.5 明确不做（本轮复核结论）

| 项 | 原因 |
|---|---|
| 把 DSH 引擎搬进手机（fish-pocket 路线） | 需要 nodejs-mobile + 原生运行时 + `subprocess`/`sandbox` 服务替换，属原生 App 范畴；网页没有等价能力 |
| 复用宿主 `lib/relay/preview.js` 做端口预览 | 那是给原生内置浏览器用的字节管道（WKWebView 自定义 scheme 拦截 `localhost:<port>`），网页没有这层拦截。4.4 仍按原方案（前缀反代 + `<base href>`）走，代价是没有 HMR/POST |
| 灵动岛 / Live Activity / 主屏小组件 / Siri / 分享扩展 / Watch | Web 平台无对应 API，只有原生壳能做 |
| 静音音频保活、`BGContinuedProcessingTask` | 同上；且我们的 agent 跑在宿主，手机本来就不需要保活，只需要推送 |

---


### 9.6 F14 端口预览的交互（写操作）支持 ✅ 已上线 v267（以下为设计时记录）

> **2026-12-01 用户提出**：「很多端口可能是需要支持交互的，所以纯只读也不是个事儿」。当前实现（`preview-bundle` P1 + 前端）**只放行 GET/HEAD**，POST 直接 405，页面里 toast「预览只支持只读浏览」。

| 项 | 现状 | 要支持的样子 |
|---|---|---|
| 表单提交（POST） | 405，前端 toast 拦下 | 真转发（含 body：urlencoded / multipart / json），上游 302 与 Set-Cookie 原样带回 |
| Cookie / session | 不透传（代理剥了 Cookie） | 透传 Cookie 与 Set-Cookie（Path 重写到 ticket 前缀），否则登录态表单永远失败 |
| 跳转 | 只透传不跟随 | 上游 302 的 `Location` 重写到票前缀再交给浏览器 |
| WebSocket（HMR） | 不支持 | 需另开升级通道（中转发 101），成本高，可后置 |
| 文件上传 | 不支持 | multipart 透传 + 大小上限 |
| 安全边界 | 只 loopback + 黑名单 + 只读 | **写操作有副作用**：任意已配对设备都能对本机服务发写请求；需定「默认允许写 / 每次确认 / 只对常见 dev 端口放开」 |

**待用户拍板的三个问题**：

1. 写操作**默认允许**，还是每次弹一次「这个页面要提交数据，允许吗」（每端口一次、记忆 10 分钟）？
2. 方法范围：只 `POST`，还是 `PUT/PATCH/DELETE` 也放？
3. Cookie 透传要不要**按端口隔离**（同一浏览器里两个 dev server 的 cookie 不能串）？

**落点与成本**：`preview-bundle/index.js`（方法白名单 → 请求体流式转发 + Set-Cookie 重写）、`src/features/preview.js`（去掉 405 toast、加确认 sheet）、`sw.js` 无需改。估 **200–300 行 + 测试**，且**先出设计图**（含确认弹层）再动代码。

**相关文件**：`preview-bundle/index.js`（`allowMethods` / 405 分支）、`src/features/preview.js`（提交拦截 toast）、`docs/design/F13-port-preview/flow-final.html`（需补一帧）

## 终端 / DSH 对话优化（agents 页面 · feature/agents-dsh-chat）

> 来源：2026-11-21 手机录屏（592×1280，87s）与后续讨论。
> 规则：修一项就把 `[ ]` 改成 `[x]`，并在行尾写上线/提交版本；不要另建清单。

### P0 · 可用性（先做）

> A1–A21 已全部完成，明细（含每个的验证版本/提交）已归档到 [`PWA-优化清单-已完成.md`](./PWA-优化清单-已完成.md)。


### P1 · 体验补齐

- [x] B1 完成推送：DSH 回合成功或失败时（开关默认开启），复用 PWA web-push 发通知
- [x] B2 点通知直达对应 pane / 会话
- [x] B3 推送开关：DSH「完成时通知」可单独开关
- [ ] B4 重新生成 / 清空会话（二次确认）
- [x] B5 终端视图：复制全部、清屏、字号三档
- [ ] B6 头部状态：工具名、step、token 用量（step_end usage）
- [ ] B7 错误展示：stderr 摘要 + 重试按钮，不吞错误
- [x] B8 断线重连：SSE 自动重连、401 刷新、请求超时提示
- [x] B9 会话恢复：刷新/重开页面后从 bridge 恢复历史与 sessionId
- [ ] B10 多 pane 切换条：手机端顶部下拉（mobar）样式与 PWA 统一
- [ ] B11 深色模式检查：气泡、代码块、时间、提示色
- [ ] B12 iPad/桌面宽度：聊天 `max-width: 720px` 居中
- [ ] B13 空状态与首次引导文案
- [ ] B14 token 失效引导：不弹大框，提示「重新配对」入口

### P2 · 增强

- [ ] C1 token 级逐字流式（headless 不支持，需自定义插件/ACP，暂标记不可行）
- [ ] C2 多会话管理：标题、列表、切换
- [ ] C3 附件/图片输入
- [ ] C4 语音输入
- [ ] C5 分享/导出对话
- [ ] C6 会话搜索
- [ ] C7 桌面快捷键
- [ ] C8 字号/主题设置
- [ ] C9 长会话虚拟化/折叠
- [ ] C10 离线队列与失败重发
- [ ] C11 通知分组/静音时段
- [ ] C12 **多模型额度面板**：顶部（或用量条旁）显示 `Gemini 5h / weekly` 与 `Claude+GPT 5h / weekly` 的**剩余比例 + 重置倒计时**，不用再翻 `agy` 界面/盲猜。数据源是本机 loopback JSON-RPC（`RetrieveUserQuotaSummary` / `GetUserStatus`，动态端口 + Desktop 需 CSRF），由 bridge 加 `GET /agy/quota` 归一化后透传；**本机 agy/App 不在跑时显示 `—`，禁止用估算值冒充**。调研与实现细节见 `D:\Vibe\研究\多模型额度检测-调研.md`（含 5 种开源实现原理对比）。可升 P1。

### 技术债

> 已还清的技术债（10 条）已归档到 [`PWA-优化清单-已完成.md`](./PWA-优化清单-已完成.md)，下面只留未还的。

> **技术债预算（2026-11-21 起）**：每个功能 commit 至少附带一项债；没带需在 commit message 里说明原因。未完成债项超过 10 条时，暂停新功能先清债。

- [x] D4 SSE 心跳、断线清理、超时
- [ ] D6 agents 页单文件拆分（当前 ~700 行）
- [ ] D7 录屏/截图回归：每次 P0 修完补一段手机验证
- [ ] D12 token 轮换与设备级凭据（替代共享 token，P2）

### 验收方式

- 手机：PWA → 终端 → 启动 DSH → 连续两轮自然语言；检查键盘、复制、流式、通知
- 桌面：`/agents/?embed=1&pane=<pane>` 同一入口验证
- 网络：断网重连后 SSE 恢复；token 失效时不弹框
