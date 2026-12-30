'use strict';
/**
 * 登录流程真实浏览器验证（辅助模块）：
 * 提供与 e2e.js 相同的 CDP 驱动能力，供 logintest.js 复用。
 */
const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');
const os = require('os');

const CHROME_CANDIDATES = [
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe'
];

function findChrome() {
  return CHROME_CANDIDATES.find((p) => fs.existsSync(p)) || '';
}

/** 启动一个无痕浏览器上下文，返回 { targetId, browserContextId } */
async function newContext(conn, url) {
  const ctx = await conn.send('Target.createBrowserContext', {});
  const t = await conn.send('Target.createTarget', { url, browserContextId: ctx.browserContextId });
  return { targetId: t.targetId, browserContextId: ctx.browserContextId };
}

/** 通过已连接的 WS 发起 Target 域命令 */
async function cdp(conn, method, params) {
  return conn.send(method, params);
}

/** 连接到一个页面目标，返回 { ws, send, evalJs, close } */
async function connectWs(cdpPort, targetId) {
  const list = await (await fetch(`http://127.0.0.1:${cdpPort}/json/list`)).json();
  const page = list.find((t) => t.id === targetId) || list.find((t) => t.type === 'page');
  if (!page) throw new Error('找不到页面目标');
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
  let seq = 0;
  const pending = new Map();
  const exceptions = [];
  ws.onmessage = (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) reject(new Error(msg.error.message)); else resolve(msg.result);
      return;
    }
    if (msg.method === 'Runtime.exceptionThrown') {
      const d = msg.params.exceptionDetails;
      exceptions.push((d.exception && d.exception.description) || d.text);
    }
  };
  const send = (method, params) => new Promise((resolve, reject) => {
    const id = ++seq; pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params: params || {} }));
    setTimeout(() => { if (pending.has(id)) { pending.delete(id); reject(new Error(method + ' 超时')); } }, 20000);
  });
  const evalJs = async (expr) => {
    const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.text);
    return r.result.value;
  };
  await send('Page.enable');
  await send('Runtime.enable');
  return {
    ws, send, evalJs, exceptions,
    close: () => { try { ws.close(); } catch (e) {} }
  };
}

/** 启动 Chrome 并等待调试端口就绪 */
async function launchChrome(cdpPort, extraArgs) {
  const CHROME = findChrome();
  if (!CHROME) return null;
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'livesrc-login-'));
  const proc = spawn(CHROME, [
    '--headless=new', '--remote-debugging-port=' + cdpPort, '--user-data-dir=' + profile,
    '--no-first-run', '--no-default-browser-check', '--disable-gpu', '--hide-scrollbars',
    '--window-size=1280,1000', ...(extraArgs || []), 'about:blank'
  ], { stdio: 'ignore' });
  for (let i = 0; i < 60; i++) {
    await new Promise((r) => setTimeout(r, 250));
    try {
      const list = await (await fetch(`http://127.0.0.1:${cdpPort}/json/list`)).json();
      if (list.find((t) => t.type === 'page')) return proc;
    } catch (e) {}
  }
  return proc;
}

module.exports = { findChrome, connectWs, launchChrome, newContext, CHROME_CANDIDATES };
