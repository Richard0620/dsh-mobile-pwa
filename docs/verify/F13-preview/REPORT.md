# F13「端口预览」前端实现 · 独立验证报告（终版 · 5d3861b）

- 验证对象：`https://dsh.easymana.online:8443/preview/f13/`
- 分支 / commit：`feature/f13-port-preview` / **`5d3861b`**（上一轮 `47e4936`）
- 部署戳：`app=v261` · `sw=dsh-preview-f13-v261` · `deployed_at=2026-12-01T05:37:25-08:00`
- 设计基准：`D:\Vibe\PWA\pwa-m2\docs\design\F13-port-preview\flow-final.html`（v3，8 帧 + ② 四态 + 按压态 + 碳黑自查）及同目录 `menu-cleanup.html`
- 质量约束：`PWA\pwa\AGENT-RULES.md`「视觉与交互质感对齐」（pwa-l 的 AGENT-RULES.md 未含该节，规则相同）
- 验证时间：2026-12-01 05:45–06:05 (America/Los_Angeles)
- 验证方：独立验证子代理（**不写业务代码、未使用用户手机设备凭据、未 push/部署**）
- 浏览器：Chrome for Testing 158.0.8127.36（headless，私有桌面 / CDP），Node 24.10

> 截图目录：`D:\Vibe\PWA\pwa-l\docs\verify\F13-preview\`（`docs/**/*.png` 被 `.gitignore:28` 挡住，截图不入库；仅 `REPORT.md` 入库）
> 证据 JSON（菜单/列表/打开/失败/iframe/质感/真实 origin 的原始取值）在本次验证临时目录 `%TEMP%\f13verify\*.json`，报告正文已抄录关键值。

---

## 0. 结论摘要

| 结论 | 数量 |
|---|---|
| **PASS** | **16 / 16** |
| **FAIL** | **0** |
| 必须修的项 | **无** |

- 上一轮（`47e4936`）发现的 2 个真问题已由实现方修复并在**线上新产物**复验通过：
  1. **P0 `startPrepare` 未定义 → 预览完全打不开**（C8 起 6 项被阻断）——已修：线上产物 `startPrepare` 出现次数 **0**、`prepare(` 5 处；点行/手动「打开」直接进准备闸→发券→iframe。
  2. **P1 圆钮命中区 42×42 < 44** ——已修：`.knob::after{inset:-5px}`；视觉仍 36×36，`elementFromPoint` 实测命中区 **44×44**（x 338–381 / y 53–96，±21 命中、±23 落空）。
- 上一轮报告的 P3「真实 origin `/api/mobile/v1/preview/*` 404」经实现方澄清 + 复测，**是设计行为，不是缺陷**：中转 `dsh-relay` 按 `x-dsh-instance` 头路由，不带该头一律 404；本机 sidecar（18787）是插件守卫直接 401；手机端由 `sw.js` 补头。本轮记为 **PASS（行为符合设计）/ 真链路 UNVERIFIED（无凭据）**，不再计 FAIL。
- 非阻塞观察（见 §8）：`.pvmore .mr` 过渡用默认 `ease` 而非 `--ease-press`；设计稿菜单 8 项 vs 本次需求 7 项（实现按需求，设计稿待回填）；预览 SW 缓存名沿用 `dsh-preview-f13-v261`（同一 slug 复部署，见 §4.3 说明）。
- 真机才能验的项（§6）不变，属正常保留项，不是 FAIL。

### 轮次记录

| 轮次 | 产物 | 结果 | 说明 |
|---|---|---|---|
| R1 | `47e4936` | PASS 7 / FAIL 9 | 发现 P0（`startPrepare`）与 P1（命中区 42×42）；C8–E15 因 P0 不可达，用打补丁版确认下游逻辑本身能跑通 |
| **R2（本报告）** | **`5d3861b`** | **PASS 16 / FAIL 0** | P0/P1 已修，**全部在真实产物上重跑**（不再需要打补丁）；A/B 项回归不变 |

---

## 1. 总表（逐条 PASS + 证据）

| # | 检查项 | 结论 | 证据（5d3861b 实测） |
|---|---|---|---|
| A1 | ☰ 菜单正好 7 项、顺序正确、无被删项 | **PASS** | DOM 实测 7 项，顺序=刷新/新建工作区…/统计/端口预览/多模型 Token/重新加载/恢复链接；`forbiddenFound=[]`（无 关于/文件/连接信息/终端/通知提醒/推送诊断/退出登录）· `A-menu-390x844.png` |
| A2 | 「多模型 Token」线性钥匙 svg，非 emoji | **PASS** | 7 个 `.sic` 全部 `<svg>`；该行 `sicText=""`、`isEmoji=false`、`<path d="M13.1 10.9L5.5 18.5V20h2v-2h2v-2h2l1.9-1.9">`（`src/components/sheet.js:12,68` 的 `'🔑':'key'` 映射）· `A-menu-390x844.png` |
| A3 | 菜单一屏内、「取消」完整可见、不滚动 | **PASS** | 390×844：sheet 高 534、`scrollHeight=clientHeight=533`、`scrollable=false`、取消底 796≤844；430×932：不滚动、取消底 884≤932 · `A-menu-430x932.png` |
| B4 | 骨架 3 行 + 正在查找…（≤1s）→ 7 行 | **PASS** | 点击后 1ms 捕捉 `.pvsk .r=3` + 「正在查找电脑上的服务…」；随后 `.pvsrow=7`（桩给 8 个，按 MAX_ROWS=7 截断）；行标题 `8000 · python`（mono）、副标=页面标题、右 chevron svg；表头「检测到的服务 / 7 个 · 刚刚扫到」· `B-ports-skeleton.png`、`B-ports-rows-7.png` |
| B5 | 行结构数值（computed） | **PASS** | padding `12.5/12.5/14/14px`；标题 `14.5px/580`、`color:rgb(22,22,19)=--fg`；副标 `12px`、`color:rgb(131,129,118)=--dim`、`margin-top:2px`；chevron svg `15×15; stroke-width:1.9px`；行高 69.06≥44；无横向溢出 |
| B6 | enumError ≠ 空态 | **PASS** | enumError：`.pvenum`「读取端口列表失败。手动输入仍然可用…」+「重试」，**没有** `.pvzero`/「电脑上还没有服务在跑」/python 示例；`ports:[]` 无 enumError：`.pvzero`「电脑上还没有服务在跑」+ `python -m http.server 8000` +「手动输入端口」· `B6-enum-error.png`、`B6-empty-state.png` |
| B7 | 手动兜底（数字键盘/灰前缀/chips/最近用过） | **PASS** | `inputmode=numeric`、`maxlength=5`、placeholder `8000`；灰前缀 `127.0.0.1`；chips `[8000,5173,3000,8080]`；预置最近 2 条显示「最近用过 2/5」且各有删除钮；点 8000→输入值 8000、按钮「打开 8000」、chip 高亮；删一条 2→1、localStorage 同步；卡片圆角 22 · `B7-manual-card.png`、`B7-manual-after-interactions.png` |
| **C8** | 点行 → 准备闸 → 发券 → iframe / src 前缀 / 占满安全区 | **PASS** | 真实产物直接点行（无补丁）：`controller=true`、**0 次 reload**、ticket POST 1 次；视图序列 1/3「检查 Service Worker」→2/3「给预览补齐凭据」→「正在打开 127.0.0.1:8000」→iframe；`src=/api/mobile/v1/preview/t-clean/`；iframe rect `0,0,390,844`（stage 同尺寸，包含 47/34 安全区）；`--safe-t=47px/--safe-b=34px`；0 console error · `C8-preview-iframe.png` |
| **C9** | 成功态仅两颗 36×36/r11 圆钮；✕ 销毁回列表；popstate 回列表 | **PASS** | `.pvctl .knob` 恰好 2 颗（刷新预览/关闭预览），36×36、`border-radius:11px`、svg 图标；无「在浏览器打开」；点 ✕ → iframe/stage 销毁、回列表 `h1=会话`、`?preview` 清空；`history.back()`（popstate）同样回列表 · `C9-two-knobs.png`、`C9-after-close.png`、`C9-after-system-back.png` |
| **C10** | 无 controller：reload 一次 → 8s 独立兜底页 | **PASS** | 独立 origin（sw.js 503）：`controller=false`、`getRegistration()=none`；「正在准备预览…」可见并截图；主 frame 只导航 **1 次**（`loads 2`）、`sessionStorage['dsh.preview.autoReloaded']='1'`、再等 2.5s 无第二次 reload；reload 后 **8.0s** 出「这个浏览器开不了预览」+ SW 解释 +「重试」（唯一按钮）；**不含**「读取端口列表失败」「入场券过期」「这个端口没有服务」；0 console error · `C10-prep-no-controller.png`、`C10-browser-cannot-preview.png` |
| **D11** | 四态文案区分 + 被拒重试置灰 + 票过期/网络错误 | **PASS** | 逐态实测标题：没监听「这个端口没有服务」、被拒「这个端口不能预览」、超时「首帧超时」、上游 5xx「目标页报错了」，why/foot 各自独立；被拒「重试」`disabled=true`、「换个端口」primary；其余「重试」可用；票过期：首帧 401 静默重发（ticket POST ×2）后落「入场券过期了」；网络错误（fetch TypeError）→「连不上电脑 / Failed to fetch」· `D11-*.png`（6 张） |
| **D12** | iframe 内三种拦截（同源桩页） | **PASS** | 根绝对 `/pricing` → toast「预览只支持相对路径」、iframe 不动、**无 /pricing 网络请求**；POST 表单 → toast「预览只支持只读浏览」、iframe 不动；外域 → 底部 sheet「要离开预览去 example.com 吗？」+「留在这里」「在 Safari 打开」，iframe 不动，「留在这里」可关闭；相对链接 → 实际导航到 `/api/mobile/v1/preview/t-ok/page2`、标题变 `Page2` · `D12-*.png`（4 张） |
| **D13** | 资源 404 → 顶部黄条 + 最多 3 条清单 | **PASS** | 桩页含 `@vite/client`、1 个 404 js、1 个 404 css、4 张 404 图（共 7 个失败）：黄条 `.pvwarn.on`「这个页面可能有绝对路径或热更新，预览只支持静态页面」；诊断卡恰好 **3 条**：`/@vite/client 404`、`/nope1.png 失败`、`/nope2.png 失败`（第 4 条起按 MAX_DIAG=3 丢弃）· `D13-404-warning.png` |
| **E14** | 按压态实测（computed） | **PASS** | `.srow:active` 背景 `rgb(236,234,226)`=`--bubble #ECEAE2`；`.sheet .item:active` 同样变 `--bubble`；`.knob:active` → `transform:matrix(0.9,0,0,0.9,0,0)` + 背景 `--bubble`，transition `transform .12s cubic-bezier(.2,.8,.2,1), background-color .14s`；`.pvmore .mr` 背景 140ms · `E14-*.png` |
| **E15** | 碳黑整条流程 + 无写死颜色 | **PASS** | 碳黑 `--card:#131518`、`--fg:#F2F0E8`、`--bubble:#1B1E23`、`--bg:#0A0B0D`；端口页底色 `rgb(10,11,13)`、卡片 `rgb(19,21,24)`、标题 `rgb(242,240,232)`、副标 `rgb(118,121,114)`；菜单 sheet `rgb(19,21,24)`、图标底 `rgb(27,30,35)`；预览黄条=`color-mix(--warn 11%,--card)`（深色）、圆钮底 `--card`、边框 `rgba(255,255,255,.075)`；`07-preview.css` 全文无 `#hex`/`rgb()` 字面量；`prefers-reduced-motion: reduce` 下 animation-duration=1e-05s · `E15-carbon-*.png` |
| **E16** | 触控目标 ≥44 / 圆钮命中区 | **PASS** | 行高 69.06≥44；`.pvmore .mr` min-height 44；`.sheet .item` 行高 57；圆钮视觉 36×36、`::after{inset:-5px}`，`elementFromPoint` 实测命中区 **44×44**（x 338–381 / y 53–96；中心 ±21 命中、±23 落空） |

---

## 2. 本轮复验范围与方法

### 2.1 复验范围（上一轮 9 个 FAIL 全覆盖）

C8 / C9 / C10 / D11 / D12 / D13 / E14 / E15 / E16；同时回归 A1–A3、B4–B7 与真实 origin 首开。**全部在 `5d3861b` 真实产物上跑，不再需要任何源码补丁。**

### 2.2 真实 origin

- CDP `Emulation`：390×844 与 430×932、DPR 3、mobile/touch；UA=iPhone iOS 17.5 Safari；`--safe-t:47px/--safe-b:34px`（真实 iPhone 由 `env(safe-area-inset-*)` 给同值）。
- **未使用任何用户手机设备凭据**：恢复链接形式 `#token=<假>&inst=<假>`，宿主 API（`/preview/ports`、`/preview-ticket`、`/sessions`、`/workspaces`、`/health`、`/connection-info`、SSE）在预加载脚本里打桩。
- 真实 origin 做：部署产物、首开（0 console error / 0 404 / SW 缓存名）、菜单/列表、**确认线上返回的是修复后的 HTML**（见 §4.2）。

### 2.3 同源本地 harness（iframe 桩页只能这样验）

真实 origin 无法向同源 iframe 注入桩页（会被真实 SW 转发到真实宿主），所以 C/D/E 的交互在同源本地环境复现，**被测 index.html 与 sw.js 都是真实部署产物逐字节副本**：

- `http://127.0.0.1:8791/`、`:8793/`：真实 `index.html`（597,537B，= `5d3861b` 构建，`build --check` PASSED）+ **真实部署 sw.js**（12,601B，与线上逐字节相等，`CACHE=dsh-preview-f13-v261`）；宿主 API JSON 打桩；iframe 桩页请求真的走**真实 sw.js 的 preview 分支**（补 `x-dsh-instance`/`Authorization` 后转发，与线上同一条代码路径）。
- `http://127.0.0.1:8792/`：同上但 `sw.js` 返回 503，用于复现「无 controller」C10。
- 依赖 `navigator.serviceWorker.ready/controller/register`、真实 sw.js 的 `preview-credentials` 消息与 IndexedDB、真实 SW fetch 拦截、真实 token/组件——全部是真实实现。

### 2.4 按压态模拟限制（如实声明）

- CDP 原始触摸注入（`Input.dispatchTouchEvent`、`synthesizeTapGesture`）在 headless Chrome 里**不置 `:active`**：`data:` 页面已对照验证——`touchstart` 到达但 `matches(':active')` 恒 false（rAF/150ms/400ms 均 false）；CDP `mousePressed` 按住时 `matches(':active')=true`。
- 因此 E14 用 **CDP 受信任鼠标按下 + 实时读 computed style**（不是看截图），读的 `:active` 规则与触摸共用同一 CSS 选择器；真机触摸下的按压态仍列入 §6。

---

## 3. 上一轮 P0 / P1 修复的复验证据

### 3.1 P0 `startPrepare is not defined`（已修）

| 检查 | 结果 |
|---|---|
| 线上产物 `startPrepare` 出现次数 | **0**（`deployed-index.html` 全文检索） |
| 线上产物 `prepare(` 出现次数 | **5**（与实现方自报一致；调用点仍为两处端口入口） |
| 线上实际返回的页面 | `document.documentElement.outerHTML` 无 `startPrepare`、有 `onclick: () => prepare(Number(...)`；`fetch('./index.html')` 同样无 |
| 交互复验 | 点端口行 / 手动「打开」**直接进准备闸**→发券（POST 1 次）→iframe；0 console error；`tickets` 从 0 变为 1 |

源码现状：`src/features/preview.js:437`、`:571` 均调 `prepare(...)`；定义 `:601`；本地 `startPrepare` 计数 0、`node scripts/build.mjs --check` PASSED。

### 3.2 P1 圆钮命中区（已修）

- `07-preview.css:168`：`.knob::after{inset:-5px}`（视觉 36×36 不变）。
- computed：`::after inset = -5px`。
- `elementFromPoint` 扫描：命中区 **x 338–381（宽 44）、y 53–96（高 44）**；中心 ±21 命中、±23 落空 → **44×44 ≥ 44**，达标。
- 对照：`.pv .hero .ico`（无边框、`-4px`）±21 仍命中（≈44），未受影响。

---

## 4. 真实部署产物校验（本轮 `5d3861b`）

### 4.1 剥 preview 标记后与本地 `index.html` 比对

线上 `GET /preview/f13/`：**200**，**610,871 字节**（`VERSION`/`preview.json` 已更新为 commit `5d3861b`、deployed_at `2026-12-01T05:37:25-08:00`）。

| 步骤 | 字节 | SHA-256 |
|---|---|---|
| 线上 `index.html`（原始） | 610,871 | `bc737b15431a0bcbf0b11d60fbbf7f4b27682f8d531b5acac9b09da4dbce7a98` |
| 剥 4 处标记（title / apple-title / `__DSH_PREVIEW__` / 「← 测试环境」） | 610,470 | `0062770db4898ecc9b94df81ca153dc5cd52ab57d2c165fc75a5cea8c480058c` |
| **再按 `git archive` 的 CRLF 归一** | **597,537** | **`c38fb23b170dda386a1bd987792870eae995bf470b7101e9a5814006f95dc996`** |
| 本地 `pwa-l/index.html`（`5d3861b` 构建，`build --check` PASSED） | **597,537** | **`c38fb23b…c996`（逐字节相同 ✓）** |

- 610,871 = 597,537 + 13,334：13,332B 来自 `core.autocrlf=true` 把 LF 转 CRLF（线上 12,933 个 CRLF / 本地 0），2B 为标记插入的裸 LF；与上一轮同一规律，**非篡改**。
- 与上一轮 `47e4936` 的差值也吻合：`startPrepare`→`prepare` 两处每处 -5B = -10B，`inset:-4px`→`-5px` 长度不变 → 610,881−10 = **610,871** ✓。
- `startPrepare` 计数 0、`prepare(` 5 处（§3.1）。

### 4.2 sw.js / manifest / 线上实际返回

- `sw.js`：12,601B，与本地 sw.js 套用部署脚本 3 处 preview 变换后**逐字节相等**；`CACHE='dsh-preview-f13-v261'`；activate 只清 `dsh-preview-*`，不动主站缓存 ✓。
- `manifest.webmanifest`：`name=DSH · feature/f13-port-preview · v261`、`short_name=DSH f13-port`、`start_url/scope/id=./`、description 含 `5d3861b` ✓。
- 线上实际返回给浏览器的 HTML 已是修复版（§3.1）；SW 导航请求是 network-first，所以重新部署后首页会拿到新 index.html（旧缓存只作离线兜底）。
  - 备注：本次沿用同一 slug、`APP_VERSION` 仍为 v261，`sw.js` 内容未变 → 预览 SW 缓存名仍是 `dsh-preview-f13-v261`，不会新建缓存。在线导航不受影响；若要在离线兜底里也保证新版本，按 AGENT-RULES 的土办法换 slug 或取新版本号。

### 4.3 真实 origin 首开（390×844 / DPR3 / iPhone UA，宿主 API 打桩）

| 检查 | 结果 |
|---|---|
| console error / 未捕获异常 | **0**（`window.__f13.errors=[]`；CDP `Runtime.exceptionThrown` 0） |
| 404 / 失败资源 | **0**（`performance.resource` 全 200；`Network.responseReceived` 无 ≥400；`loadingFailed` 0） |
| SW 接管 | `controller=true`；registration scope=`/preview/f13/`、active；`caches.keys()` 含 **`dsh-preview-f13-v261`** |
| 部署标记 | `window.__DSH_PREVIEW__={branch:'feature/f13-port-preview',slug:'f13'}` 存在 |
| 菜单 7 项 / 钥匙图标 | 真实产物上 7 项、全部 svg、钥匙行 `sicText=""` · `REAL-origin-first-open-390x844.png` |
| 线上 HTML 是否修复版 | 是（无 `startPrepare`） |

---

## 5. 真实 vs 模拟对照

| 项 | 本轮做法 | 真实性 |
|---|---|---|
| 部署产物 | 线上真实 HTTP 拉取 + 剥标记 + CRLF 归一后逐字节比对 | **真实** |
| 真实 origin 首开 / 菜单 / 列表 | 真实 origin，iPhone 视口/DPR/UA/touch 模拟，API 打桩 | 页面/JS/SW **真实**；网络数据**模拟** |
| C9–E15 交互 | 本地同源 127.0.0.1 + 真实 index.html + 真实 sw.js，iframe 桩页 | 代码/SW/组件/CSS **真实**；宿主 API 与目标页**模拟** |
| 发券/反代/失败状态 | 桩 ticket + 桩状态码/头，走真实 SW preview 分支 | 前端状态机**真实**；宿主反代**模拟** |
| 触摸按压态 | CDP 鼠标按住读 computed（raw touch 不置 `:active`，见 §2.4） | CSS **真实**；触摸输入**未真实注入** |
| 安全区 | 强制 `--safe-t:47px / --safe-b:34px` | 数值**真实**（iPhone 刘海/Home 条）；`env()` 注入机制**模拟** |
| 真实宿主链路（手机→中转→宿主→端口列表/iframe） | **未做**：无设备凭据；`dsh-relay` 无 `x-dsh-instance` 头回 404 属设计（§7） | **UNVERIFIED** |
| 用户手机本身 | 未使用 | — |

---

## 6. 真机才能验的（本轮不覆盖）

1. **iOS 左缘右滑关闭**：`pvedge` 24px 触摸条 + `.pvgest` 提示的真机手势（iframe 会吞手势，需真 Safari 验证边缘起手）。
2. **iframe 嵌套滚动**：外层 `overflow:hidden` + iframe 内页面自身滚动/回弹、双指缩放、`visualViewport` 高度变化（键盘弹起）在真 Safari 上的行为。
3. **真实 SW 接管时序**：真机首次安装（`clients.claim` 时机）、SW 更新后旧 SW 仍控制时的行为、低版本 Safari 的 SW 限制。
4. **Safari `window.open`**：外链 sheet「在 Safari 打开」在 iOS 独立 PWA 下的真实跳转（本轮只验证按钮/文案与 iframe 不动）。
5. **横屏 / 分屏 / 动态岛**：横屏下 iframe 与两颗圆钮位置、375×667 老机型。
6. **真触摸 `:active`**：CDP 触摸注入无法置 `:active`（§2.4），真机触摸按压态需目测/录屏确认。
7. **真机端到端**：真实凭据 + 真实宿主端口 + 真实反代（本轮受凭据限制，见 §5、§7）。
8. **iOS 键盘弹起**（手动输入端口页）：`--vvh` / `html.kb-open` 的实际表现。

---

## 7. 关于「真实 origin preview API 404」（实现方澄清，非缺陷）

- 实测：`:8443` 上 `/api/mobile/v1/preview/{health,ports,preview-ticket}` 无 `x-dsh-instance` 头时返回 **404**；本机 `127.0.0.1:18787` 同路径返回 **401**。
- 实现方说明 + 代码旁证：中转 `dsh-relay` **只按 `x-dsh-instance` 头路由，不带该头一律 404**；本机 sidecar 由移动插件守卫直接 401；手机端 `sw.js` 会给预览前缀补 `x-dsh-instance` + `Authorization`，所以真机不会看到 404。
- 结论：**PASS（行为符合设计）**；真链路（手机→中转→宿主→端口列表/iframe）因无设备凭据 → **UNVERIFIED**，留给真机点验。

---

## 8. 非阻塞观察（不影响本轮结论）

- `.pvmore .mr`：`background-color 140ms`（默认 `ease`），不是 `--ease-press`；`.srow/.pvchip/.pvstop/.knob` 均已是 120–150ms + `--ease-press`。
- 设计稿 `menu-cleanup.html` ② 是 8 项（含退出登录、且「多模型 Token」画的是 🔑 emoji），本次需求清单是 7 项且要求线性钥匙；实现按需求清单做（正确），设计稿未同步，建议回填。
- 真实 origin 运行时 `document.title` = `DSH`（App 既有逻辑覆盖），部署标记里的预览标题只存在于源码。
- 同 slug 复部署 + `APP_VERSION` 未变 → 预览 SW 缓存名沿用 `dsh-preview-f13-v261`（见 §4.2 备注）。

---

## 9. 截图清单（`D:\Vibe\PWA\pwa-l\docs\verify\F13-preview\`，不入库）

| 文件 | 内容 |
|---|---|
| `A-menu-390x844.png` / `A-menu-430x932.png` | 菜单 7 项 + 钥匙 svg + 取消完整可见（两档机型） |
| `B-ports-skeleton.png` | 骨架 3 行 + 正在查找… |
| `B-ports-rows-7.png` | 7 行 `.srow`（端口·进程 / 页面标题 / chevron） |
| `B6-enum-error.png` / `B6-empty-state.png` | 枚举失败 vs 空态 |
| `B7-manual-card.png` / `B7-manual-after-interactions.png` | 手动输入（数字键盘/灰前缀/chips/最近用过、删除后） |
| `C8-preview-iframe.png` | 修复后点行直接进 iframe 成功态 |
| `C9-two-knobs.png` / `C9-after-close.png` / `C9-after-system-back.png` | 两颗圆钮、✕ 后、系统返回后 |
| `C10-prep-no-controller.png` / `C10-browser-cannot-preview.png` | 无 SW：准备页、独立兜底页 |
| `D11-*.png`（6 张） | 失败六态（含被拒重试置灰） |
| `D12-*.png`（4 张） | iframe 内三种拦截 + 相对链接放行 |
| `D13-404-warning.png` | 顶部黄条 + 3 条失败清单 |
| `E14-srow-pressed.png` / `E14-sheet-item-pressed.png` / `E14-knob-pressed.png` | 按压态（按住时截图 + 同帧 computed 值） |
| `E15-carbon-ports.png` / `E15-carbon-menu.png` / `E15-carbon-preview-warn.png` | 碳黑皮肤整条流程 |
| `REAL-origin-first-open-390x844.png` | 真实 origin 首开（0 error / 0 404 / SW 缓存名） |

> `C8-prep-gate.png` 未生成：真实 SW 场景准备页只存在 ~35ms（controller 已就绪直接发券），截不到帧；准备页有 DOM 视图序列证据（§C8 证据列），无 controller 场景的截图在 `C10-prep-no-controller.png`。共 32 张，`git check-ignore` 确认被 `.gitignore:28 docs/**/*.png` 挡住。

---

## 10. 复验结论

- **16/16 PASS，0 FAIL，无必修项**；上一轮 P0/P1 已在 `5d3861b` 线上产物上修复并复验通过（`startPrepare` 0 次、命中区 44×44）。
- 剩余仅：设计稿同步、`.pvmore` 过渡细节（非阻塞）、以及 §6 的真机项与 §7 的真链路（UNVERIFIED，需真机+真实凭据）。可交给用户真机点验。
