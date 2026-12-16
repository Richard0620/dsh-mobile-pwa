# DSH Mobile PWA 排障手册（含 2026-12-16 完整复盘）

本文记录日常使用与版本升级中踩过的典型故障、根因、诊断命令与永久修复，便于后续快速定位。

---

## 快速自检（5 条命令 30 秒定位）

```powershell
# 1. 本机三个关键端口（8443=lan-server, 18787=dsh-mobile-plugin, 18888=agents-bridge）
Get-NetTCPConnection -LocalPort 8443,18787,18888 -State Listen -ErrorAction SilentlyContinue | Format-Table LocalAddress,LocalPort,OwningProcess -AutoSize

# 2. 公网中转 & 终端唤醒桥接健康检查
curl.exe -sk https://dsh.easymana.online:8443/api/mobile/v1/health
curl.exe -sk https://dsh.easymana.online:8443/agents/health

# 3. 模拟 iOS Safari 完整跨源头测局域网直连（必须返回 200 JSON，不能是 401/403）
curl.exe -sk -i -H "Origin: https://dsh.easymana.online:8443" -H "Sec-Fetch-Site: cross-site" -H "Sec-Fetch-Mode: cors" -H "Sec-Fetch-Dest: empty" https://<本机IP>:8443/api/mobile/v1/health

# 4. 核对证书 SAN 与当前内网 IP 是否一致
Get-NetIPAddress -AddressFamily IPv4 | Where-Object { $_.IPAddress -notmatch '^(127\.|169\.254\.|198\.1[89]\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)' } | Select-Object InterfaceAlias,IPAddress
(New-Object System.Security.Cryptography.X509Certificates.X509Certificate2('D:\Vibe\PWA\pwa\certs\lan-cert.cer')).Extensions | Where-Object { $_.Oid.Value -eq '2.5.29.17' } | ForEach-Object { $_.Format($false) }

# 5. 检查 DSH 桌面端进程启动时间与窗口可见性（排查后台托盘未真正重启）
Get-Process 'DeepSeek Harness' -ErrorAction SilentlyContinue | Select-Object Id,MainWindowTitle,Responding,StartTime
```

---

## 故障录（2026-12-16 实测复盘）

### 1. 局域网直连经常断、换 Wi-Fi 证书失效、重启后不自启

- **现象**：电脑重启或换 Wi-Fi 后 `8443` 端口无监听，手机一直走中转，每次都要手动拉起。
- **根因**：
  1. `lan-watch.ps1` 从未注册到 Windows 开机启动目录（`Startup`），进程退出后无人拉起；
  2. IP 变更后证书 SAN 仍停在旧 IP，未重签。
- **解法**：
  - 将 `lan-watch.ps1` 检查周期缩至 `15s`，并注册 `Startup\lan-watch.lnk` 指向 `lan-watch-autostart.vbs` 实现开机常驻自愈；
  - 新增按需唤醒链路（PR #74, `v271`）：`agents/bridge.mjs` 新增幂等 `POST /lan/ensure`（带并发锁与 15s 防抖），`src/core/net.js` 的 `ensureHostLan()` 在直连不可达时自动唤醒本机刷新证书并复探（60s 冷却 + 外网短路）。

---

### 2. DSH 桌面端打不开 / 点图标无响应 / 5 分钟后 `HeadersTimeoutError`

- **现象**：双击 DeepSeek Harness 无窗口弹出；日志 `%APPDATA%\@deepseek-ai\dsh-desktop\logs\crash-*-main.log` 报 `dsh-desktop:boot` `TypeError: fetch failed`（`UND_ERR_HEADERS_TIMEOUT` 或 `UND_ERR_SOCKET`）。
- **根因**：
  1. `C:\Users\richard\.dsh\profiles\desktop\cordis.patch.yml` 新增的 `gemini-mcp`（以及 `package.json` 中报错 `operation-error` 的 `dsh-better-sidebar`）在启动期无限阻塞 `dsh-desktop-host`，导致 Electron 窗口永远卡在 `boot` 且 `dsh-mobile-plugin`（`18787`）无法初始化；
  2. 后台残留的无窗口僵尸进程占住单实例 `lockfile`，再次双击图标会被吞掉；
  3. 正常运行时关闭窗口只是最小化到系统托盘（`visible=False`），**并未真正退出进程**。
- **解法**：
  - 排查卡死：`Get-CimInstance Win32_Process | Where-Object { $_.ParentProcessId -eq <hostPid> }` 查看 `dsh-desktop-host` 卡在哪个子进程；
  - 修改 `desktop/package.json` 或 `cordis.patch.yml` 必须用**无 BOM UTF-8** 写入（PowerShell 5.1 的 `Set-Content -Encoding UTF8` 会带 BOM 导致 `JSON.parse` 失败）；
  - 需要真正重启 DSH（如让插件补丁生效）时，先确认 `Stop-Process -Name 'DeepSeek Harness' -Force` 清零后再启动，不要只点窗口 `×`。

---

### 3. 误关 `dsh-mobile-plugin` 以为 `dsh-mobile-port-preview` 可替代

- **现象**：桌面端开了 `Mobile port preview` 后关闭了 `DSH Mobile`，结果 `18787` 停止监听、PWA 彻底断连。
- **根因**：两者是互补关系，不是替代关系：
  - `dsh-mobile-plugin`：核心主插件，提供 `/api/mobile/v1/*` 全部业务 API、中转隧道与 `18787` 局域网代理；
  - `dsh-mobile-port-preview`（`preview-bundle/`）：仅负责本机开发端口预览。
- **解法**：两者同时启用，在 `desktop/package.json` 的 `bundles` 中将 `dsh-mobile-port-preview` 排在 `dsh-mobile-plugin` 之后。

---

### 4. DSH 桌面端升级后，中转和局域网全返回纯文本 `401 unauthorized`

- **现象**：PWA 刷不出消息、一直「实时连接断开，重连中…」；`curl` 测中转 `/api/mobile/v1/sessions` 和局域网 `/api/mobile/v1/health` 均返回纯文本 `HTTP 401 unauthorized`（而非插件的 JSON 错误）。
- **根因**：DSH 桌面端升至 `0.3.0-rc.2` 后对内部 `webServer` 端口实施全路径鉴权，老版 `dsh-mobile-plugin`（`0.5.93`）未适配新版内部令牌机制。
- **解法**：
  - 将 `dsh-mobile-plugin` 升级至与桌面端匹配的版本（实测 `0.5.194` 恢复正常）；
  - 前端 `src/core/net.js` 的 `probeHealth()` 补充 `401 → /healthz` 兜底（PR #75, `v273`）。

---

### 5. `dsh-mobile-plugin 0.5.194` 强制 E2EE 信封导致 PWA 报 `400 e2ee-required` 及 6 位码停用

- **现象**：
  - 6 位配对码返回 `400 pairing-code-retired`（六位配对码已停用）；
  - 即使通过加密票据签发了新设备凭据，PWA 请求 `/sessions` / `/connection-info` 仍全部返回 `400 {"ok":false,"error":{"code":"e2ee-required","message":"这条会话是加密的，请用信封重发"}}`。
- **根因**：`dsh-mobile-plugin 0.5.194` 面向原生 App 强制要求 `X-Dsh-Proto: 2` E2EE 加密信封，拦截了所有明文 HTTP/SSE 客户端（即浏览器 PWA）。
- **解法（每次升级 `dsh-mobile-plugin` 后需核对/重打）**：
  - **本地补丁**：在 `C:\Users\richard\.dsh\profiles\desktop\node_modules\dsh-mobile-plugin\lib\mobile\guarded.js`（第 78 行附近）仅对 `platform === 'web'`（自有 HTTPS + Bearer Token 的 PWA）放行，原生 iOS/Android App 仍强制 E2EE：
    ```js
    const authRecord = req.__dshRecord
    const isWebPwa = Boolean(authRecord && authRecord.platform === 'web')
    if (envelope && authRecord && !isWebPwa && !authRecord.deviceKey) {
      return sendJson(res, 401, { ok: false, error: { code: 'credential-unknown', message: '这台设备的凭据是旧版本留下的，请重新扫码配对' } })
    }
    if (envelope && authRecord && !isWebPwa && !isProto2(req)) {
      return sendJson(res, 400, { ok: false, error: { code: 'e2ee-required', message: '这条会话是加密的，请用信封重发' } })
    }
    ```
  - 打完补丁后必须**彻底结束并重启** `DeepSeek Harness` 进程使其生效。
  - **配对方式**：6 位码停用后，可在本机用 `relay.json` 的 `pairingTicket` + `dsh-mobile-plugin/lib/shared/e2ee` 走 `POST http://127.0.0.1:18787/__lan_pair`（`proto: 2`）签发新凭据，拼出恢复链接 `https://dsh.easymana.online:8443/#token=<token>&inst=<instanceId>` 在 PWA「粘贴恢复链接」登录。

---

### 6. 浏览器带 `Origin` 或 iOS Safari `Sec-Fetch-Site: cross-site` 触发 `HTTP 403 forbidden`

- **现象**：本机 `curl` 测 `200 OK`，但手机浏览器/PWA 实际请求中转 `POST /api/mobile/v1/pair` 或局域网直连探活报 `HTTP 403 forbidden`（高级设置显示 `不可用：HTTP 403`）。
- **根因**：新版 `dsh-desktop 0.3.0-rc.2` 的 CSRF 校验不仅检查 `Origin` / `Referer`，还检查浏览器自动发送的 `Sec-Fetch-Site: cross-site` 等 `Sec-Fetch-*` 头。
- **解法**：
  - **局域网反代**（`lan-server.mjs`，PR #76/#77）：在 `applyCors()` 完成白名单校验与 CORS 头写入后，`proxy()` 转发给上游前剥离 `origin`、`referer`、`sec-fetch-site`、`sec-fetch-mode`、`sec-fetch-dest`、`sec-fetch-user`；
  - **公网中转**（VPS `us-la` `/etc/caddy/Caddyfile`）：在 `handle /api/*` 的 `reverse_proxy 127.0.0.1:18788` 中添加 `header_up -Origin` 与 `header_up -Referer` 并 `systemctl reload caddy`。

---

### 7. 保留终端 `bridge_token` 时 DSH 凭据失效无法进入配对页

- **现象**：DSH 凭据被 401 清空后，顶部胶囊一直停在「连接中」，设置页点「退出登录」也进不去配对页。
- **根因**：`src/main.js` 的 `hasAnyAuth()` 包含 `termToken()` / `acpToken()`，只要终端 Token 存在就永远不进入 `renderPair()`。
- **解法**（PR #76, `v275`）：
  - `src/main.js` 支持 `state.view === 'pair'` 显式进入配对页；
  - `src/components/chrome.js` 在 `!state.token` 时胶囊显示 `未配对`（点击直达配对页）；
  - `src/views/settings.js` 新增「配对 DSH 桌面端 / 重新配对 DSH」入口；
  - `src/views/pair.js` 配对/恢复成功后立即调用 `applyNetMode({ silent: true })` 触发直连探测。

---

### 8. Agent（`dsh-subagent`）对话污染 PWA 列表 & 未读区冒出大量子代理/野文件夹

- **现象**：PWA 对话列表和「未读」区充斥 `dsh --profile headless` 的派活对话、子代理会话（`origin: "subagent"`）及临时 worktree 文件夹，找不到自己发起的会话。
- **根因**：
  1. `C:\Users\richard\.dsh\profiles\headless\cordis.patch.yml` 原为空，导致 headless 与桌面端共用 `~/.dsh/sessions/`；
  2. `/api/mobile/v1/sessions` 返回全量会话（含子代理与未登记目录），PWA 此前未按桌面端工作区过滤。
- **解法**：
  - **源头隔离**：在 `C:\Users\richard\.dsh\profiles\headless\cordis.patch.yml` 中配置 `session-persistence-jsonl.config.root: !!js dshHomePath('sessions-headless')`（保留 `--session-id` 多轮续聊，永不污染主列表）；
  - **列表与桌面端对齐**（PR #77, `v277`）：`src/features/sync.js` 新增 `filterDesktopSessions(sessions, workspaces)`，过滤所有 `origin === 'subagent'` / `parentSessionId`，并按 `/api/mobile/v1/workspaces` 的 `sessionIds` 精确过滤（无 `sessionIds` 的老宿主自动降级为仅滤子代理）。

---

## 网络通道边界速查（PWA vs 原生 App）

| 通道 | PWA（浏览器）可用？ | 说明 |
|---|---|---|
| 局域网 HTTPS 直连（`lan-server` `8443 → 18787`） | ✅ 可用（~5ms） | 需同 Wi-Fi + 手机安装并完全信任 `certs/lan-ca.cer` |
| 自建 VPS 中转（`dsh.easymana.online:8443`） | ✅ 可用 | 外网兜底，需 Caddy 剥离上游 `Origin`/`Referer` |
| Cloudflare 兜底隧道 | ✅ 可用（纯 HTTPS） | 备用 HTTPS 入口 |
| Tailcat 隧道 / P2P 隧道 | ❌ 不可用 | 依赖原生 UDP / 虚拟网卡打洞，浏览器沙箱不支持 |
