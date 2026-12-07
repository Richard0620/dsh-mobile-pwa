import { onFrame } from './bus.js';
import { state } from './state.js';
import { apiUrl } from './api.js';

// F7 断线静默重连：
// - 曾经连上过（hadOpen）的流断开后先不报 closed，给 5 秒宽限；宽限内重连成功，UI 完全不动。
// - 超过 5 秒还没连上，才回调 onState('closed')，让界面显示「重连中…」。
// - 一旦断线态已经露出去（reportedClosed），重连成功后压 800ms 再报 open，避免边缘抖动。
const SILENT_GRACE_MS = 5000;
const REOPEN_FADE_MS = 800;

function openStream(path, { onFrame, onState }) {
  const ac = new AbortController();
  let stopped = false, retry = 3000;
  let hadOpen = false;          // 是否曾经连上过
  let uiOpen = false;           // UI 当前看到的是否是 open
  let reportedClosed = false;   // UI 当前是否已经展示断线态
  let graceTimer = null;        // 5 秒静默宽限
  let openTimer = null;         // 断线态淡出前的 800ms
  let retryTimer = null;
  let retryResolve = null;
  let lastError = null;

  const clearGrace = () => { if (graceTimer) { clearTimeout(graceTimer); graceTimer = null; } };
  const clearOpen = () => { if (openTimer) { clearTimeout(openTimer); openTimer = null; } };
  const cancelSleep = () => {
    if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
    if (retryResolve) { const r = retryResolve; retryResolve = null; r(); }
  };
  const sleep = (ms) => new Promise(resolve => {
    retryResolve = resolve;
    retryTimer = setTimeout(() => { retryTimer = null; retryResolve = null; resolve(); }, ms);
  });

  const reportClosed = (e) => {
    if (stopped || reportedClosed) return;
    reportedClosed = true;
    uiOpen = false;
    onState?.('closed', e);
  };

  // 断线后先静默：5 秒内重连成功就取消计时器；只有超时才把断线态报给 UI。
  const armGrace = (e) => {
    lastError = e;
    if (reportedClosed) return;   // 断线态已经在展示，不必重复上报
    if (graceTimer) return;
    graceTimer = setTimeout(() => {
      graceTimer = null;
      if (stopped) return;
      reportClosed(lastError);
    }, SILENT_GRACE_MS);
  };

  const markOpen = () => {
    clearOpen();
    hadOpen = true;
    if (reportedClosed) {
      // 断线态已露出：等 800ms 再淡出到 open，避免刚好卡在边缘来回闪
      openTimer = setTimeout(() => {
        openTimer = null;
        if (stopped) return;
        reportedClosed = false;
        uiOpen = true;
        onState?.('open');
      }, REOPEN_FADE_MS);
      return;
    }
    // 5 秒内静默重连成功：UI 本来就是 open，不再重复回调，避免闪烁
    if (!uiOpen) {
      uiOpen = true;
      onState?.('open');
    }
  };

  (async () => {
    while (!stopped) {
      try {
        const res = await fetch(apiUrl(path), {
          headers: {
            authorization: `Bearer ${state.token}`,
            accept: 'text/event-stream',
            ...(state.instanceId ? { 'x-dsh-instance': state.instanceId } : {}),
          },
          signal: ac.signal,
        });
        if (!res.ok || !res.body) throw new Error(`stream ${res.status}`);
        clearGrace();
        markOpen();
        const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
        let buf = '';
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          buf += value;
          let idx;
          while ((idx = buf.indexOf('\n\n')) >= 0) {
            const raw = buf.slice(0, idx); buf = buf.slice(idx + 2);
            let data = '';
            for (const line of raw.split('\n')) {
              if (line.startsWith('data:')) data += line.slice(5).trim();
              else if (line.startsWith('retry:')) { const n = +line.slice(6).trim(); if (n > 0) retry = n; }
            }
            if (!data) continue;
            try { onFrame(JSON.parse(data)); } catch {}
          }
        }
        throw new Error('closed');
      } catch (e) {
        if (stopped) break;
        console.warn('[stream]', path, '→', e && (e.message || e.name || e));
        clearOpen();   // 重连又断了：取消还没执行的 open 淡出
        if (!hadOpen) {
          // 首次连接就失败：保持快速上报，让人知道连不上，而不是空等
          reportClosed(e);
        } else {
          armGrace(e);
        }
        await sleep(retry);
      }
    }
  })();
  return { close(){
    if (stopped) return;
    stopped = true;
    clearGrace();
    clearOpen();
    cancelSleep();
    ac.abort();
    onState?.('closed');
  } };
}

// ---------------------------------------------------------------- 渲染入口

// 渲染崩溃兜底：至少让用户看到原因 + 一个能点的地方，而不是白屏

export { openStream };
