# dsh-mobile-plugin 本地补丁

我们在这个第三方插件上加了一个**额外出口**：把自己的提醒同时镜像到自建的 Web Push 服务，
好让 PWA 也能收到系统通知（原来的 APNs 通路只服务原生 App）。

## 改了哪里

`lib/mobile/push-notify.js`，三处：

1. 在 `function sendFrame(` 之前插入 `webPushTarget()` / `mirrorToWebPush(payload)` 两个函数
2. `sendFrame` 开头镜像审批 / 提问帧（完成 / 失败帧由 `notifyTurnEnded` 单独镜像，避免一帧发两次）
3. 镜像帧带 `badge`：`badgeNumber()` 按与 App 相同的公式算
   「未读会话数 + 待处理会话数」——
   未读取自 `~/.dsh/read-receipts.json` 的 `lastTurn` / `readAt`（与 `/sessions` 同一份事实），
   待处理取 `approvals.js` / `questions.js` 的挂起表；已归档会话（`~/.dsh/storages/workspace.json`
   的 `global.archivedSessionIds`）不计入。读不到就**不带** `badge`，让 SW 保留旧数字，
   绝不发一个 App 打开后会被覆盖掉的假数字。

三类提醒都会镜像：审批 / 提问走 `sendFrame`，完成 / 失败在 `notifyTurnEnded` 里发，两处都带 `badge`。

## 生效条件

补丁装进 `$DSH_PROFILE_DIR/node_modules/dsh-mobile-plugin/lib/mobile/` 后**必须重启 DSH**，
插件模块才会重新加载。改完在 `journalctl -u dsh-push -f` 里看到 `[notify]` 行才算通。

## 配置

读 `~/.dsh/webpush.json`：

```json
{ "url": "https://dsh.easymana.online:8443/push/notify", "secret": "<PUSH_SECRET>" }
```

没有这个文件就完全不生效（保持上游行为）。

## 插件升级后

1. 把本目录的 `push-notify.js` 与新版对比，重新插入上面几处
2. 或者直接 `cp patches/push-notify.js "$DSH_PROFILE_DIR/node_modules/dsh-mobile-plugin/lib/mobile/"`
3. 重启 DSH 生效

## 状态：自动更新已关闭（2026-11-21，用户操作）

用户在 DSH UI 里关闭了 `dsh-mobile-plugin` 的自动更新。此前它一天内升了三次
（0.5.88 → 0.5.91 → 0.5.93），每次都把本目录的补丁冲掉，导致"改了却看不到效果"。

**若补丁再次消失**（`mirrorToWebPush` 数量为 0），按以下顺序查：

1. 插件版本是否变了 → `(Get-Content "$env:DSH_PROFILE_DIR\node_modules\dsh-mobile-plugin\package.json" -Raw | ConvertFrom-Json).version`
2. 变了解释：有人重新开了自动更新，或手动升级了插件 → 按本目录 README 重新贴补丁
3. 没变还消失 → 检查是不是别的会话覆盖过这个文件（`git log` 里搜 push-notify）

重贴后**必须重启 DSH** 才生效（Node 模块加载后不热更新）。
## 第三个补丁：`lib/mobile/guarded.js` 的 Web PWA 放行（适配 `dsh-mobile-plugin 0.5.194+`）

`dsh-mobile-plugin 0.5.194+` 对原生 App 强制要求 `X-Dsh-Proto: 2` E2EE 信封，
会把使用自有 HTTPS + Bearer Token 的浏览器 PWA 拦成 `400 e2ee-required`。
本地补丁在 `guarded.js` 的 `const authRecord = req.__dshRecord` 之后注入：

```js
const isWebPwa = Boolean(authRecord && authRecord.platform === 'web')
if (envelope && authRecord && !isWebPwa && !authRecord.deviceKey) { /* ... */ }
if (envelope && authRecord && !isWebPwa && !isProto2(req)) { /* ... */ }
```

只放行 `platform === 'web'` 的 PWA；原生 iOS/Android 仍强制 E2EE。

### 重贴与校验

`patches/reapply-push-patch.ps1` 同时负责两份宿主补丁，路径与 `patches/check.mjs` 一致：
`DSH_HOME` 默认 `%USERPROFILE%\.dsh`，`DSH_PROFILE` 默认 `desktop`。

在 `dsh-mobile-plugin 0.5.194+` 中，旧的 `lib/mobile/push-notify.js`（以及 `notification-prefs.js`）
已被宿主重构移除，此时两份脚本都会自动识别：

- `patches/check.mjs` 会提示 `· 插件已重构不含旧 lib/mobile/push-notify.js（跳过旧版推送补丁检查）`，
  不再把旧文件的缺失计为失败，只严格校验 `guarded.js` 是否含 `isWebPwa` 且语法通过；
- `patches/reapply-push-patch.ps1` 在旧 `push-notify.js` 不存在时静默跳过该补丁，
  继续执行 `guarded.js` 的锚点注入补丁，不会提前退出或报错。

老版插件（如 `0.5.93`）仍保留 `push-notify.js` 时，`check.mjs` 照常执行旧版依赖、hash 与标记检查。

```powershell
# 重新贴上/自愈 push-notify.js 与 guarded.js（guarded.js 幂等，仅在缺少 isWebPwa 时注入）
powershell -NoProfile -ExecutionPolicy Bypass -File patches\reapply-push-patch.ps1

# 校验 5 项：仓库补丁语法、依赖模块、已安装 push-notify hash/关键函数、guarded.js isWebPwa + 语法
node patches\check.mjs
```

`guarded.js` 补丁流程：已含 `isWebPwa` 直接跳过；只有找到
`const authRecord = req.__dshRecord` 及其后的两处 E2EE 拦截条件才动手，先备份
`guarded.js.bak-<timestamp>`，候选文件以**无 BOM UTF-8** 写入并通过 `node --check`
后才替换；锚点对不上（上游改版）只记日志告警并跳过，不会强行改坏上游文件。
`check.mjs` 第 5 项会检查已安装的 `guarded.js` 是否包含 `isWebPwa` 且语法通过；
缺失时提示运行 `patches/reapply-push-patch.ps1` 并**彻底重启 DSH 桌面端**。

> 补丁生效必须**彻底退出并重启 DSH 桌面端**（不是只重启 PWA 或刷新页面）。
> `reapply-push-patch.ps1` 必须保持 UTF-8 with BOM，否则 Windows PowerShell 5.1 会按 ANSI 解析导致 `scripts/preflight.mjs` 报错。

### `push-notify.js` 自身加固

- 完成/失败通知先查 `recentlySent` 去重再镜像到 Web Push，避免同一轮收尾重复推送；
- Web Push `tag` 改为稳定指纹（如 `dsh-done-${sessionId}-${turn}`），同类通知可折叠；
- `fetch` 带 `AbortSignal.timeout(8000)` 超时保护，失败只记一行简洁日志。

## 第二个补丁：`mirror/pusher.cjs` 的完成推送兜底（2026-11-22）

**症状**：审批推送一直正常，「已完成」推送一条都不发。

**根因**：完成推送唯一的触发点是宿主事件流 `ctx.apiProxy.events.mux()` 里的 `turn/end` 帧。
实测该接口在本机 DSH 版本里一帧都不产出（埋点只有 init，没有任何 frame/event 行），
所以 `notifyTurnEnded` 永远不被调用。

**修法**：不依赖事件流，在 `processBgQueue`（每 500ms 后台 tick）里扫会话清单，
发现某会话 `lastTurn.status` 是 completed/failed 且这一轮没补推过，就调一次 `notifyTurnEnded`。

- 首次扫描只登记不推送（避免重启后把历史会话全推一遍）
- 用 `sessionId:turn:status` 去重，最多保留 800 条
- 代码位置：`sweepTurnEnds()` 定义 + `processBgQueue` 内调用

**升级风险**：同样会被插件升级覆盖。重贴步骤：覆盖 `mirror/pusher.cjs` → `node --check` → 重启 DSH。

**验证**：任意会话跑完一轮后，`journalctl -u dsh-push -n 5` 应出现
`[notify] completed "DSH · 已完成 · <会话名>"`。