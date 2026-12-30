'use strict';
/* 针对性验证：真实湖南卫视经同源代理播放，观察 playerMsg 不再卡在“加载：” */
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const ROOT = path.resolve(__dirname, '..');
const PORT = 8808, CDP = 9351, BASE = `http://127.0.0.1:${PORT}`;
const CHROME = [
  process.env.CHROME_PATH,
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  '/usr/bin/google-chrome'
].filter(Boolean).find((p) => fs.existsSync(p));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  const server = spawn(process.execPath, ['--experimental-sqlite', path.join(ROOT, 'server', 'index.js')], {
    cwd: ROOT, stdio: 'ignore',
    env: { ...process.env, PORT: String(PORT), HOST: '127.0.0.1', AUTO_FETCH: 'false', FETCH_ON_START: 'false' }
  });
  let up = false;
  for (let i = 0; i < 40 && !up; i++) { await sleep(200); try { up = (await fetch(BASE + '/api/health')).ok; } catch (e) {} }
  if (!up) { console.log('后端未启动'); server.kill('SIGKILL'); return; }

  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'livesrc-playcheck-'));
  const chrome = spawn(CHROME, ['--headless=new', '--remote-debugging-port=' + CDP, '--user-data-dir=' + profile,
    '--no-first-run', '--no-default-browser-check', '--disable-gpu', '--autoplay-policy=no-user-gesture-required', 'about:blank'], { stdio: 'ignore' });
  let target = null;
  for (let i = 0; i < 60 && !target; i++) {
    await sleep(250);
    try { const l = await (await fetch(`http://127.0.0.1:${CDP}/json/list`)).json(); target = l.find((t) => t.type === 'page'); } catch (e) {}
  }
  if (!target) { console.log('Chrome 未就绪'); chrome.kill('SIGKILL'); server.kill('SIGKILL'); return; }

  let seq = 0; const pending = new Map(); const errors = [];
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
  ws.onmessage = (ev) => {
    const m = JSON.parse(ev.data);
    if (m.id && pending.has(m.id)) { const p = pending.get(m.id); pending.delete(m.id); m.error ? p.reject(new Error(m.error.message)) : p.resolve(m.result); }
    if (m.method === 'Runtime.exceptionThrown') errors.push((m.params.exceptionDetails.exception || {}).description || m.params.exceptionDetails.text);
  };
  const send = (method, params) => new Promise((resolve, reject) => { const id = ++seq; pending.set(id, { resolve, reject }); ws.send(JSON.stringify({ id, method, params })); });
  const evalJs = async (expr) => { const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true }); return r.result && r.result.value; };
  await send('Runtime.enable');
  await send('Page.enable');
  await send('Page.navigate', { url: BASE });
  await sleep(2500);

  // 用搜索框定位湖南卫视，然后点该行的播放按钮
  await evalJs("document.getElementById('q').value='湖南卫视';document.getElementById('q').dispatchEvent(new Event('input',{bubbles:true}));1");
  await sleep(800);
  const found = await evalJs("Array.from(document.querySelectorAll('.item')).filter(e=>e.textContent.includes('湖南卫视')).length");
  console.log('搜索命中条目:', found);
  await evalJs("(()=>{const it=Array.from(document.querySelectorAll('.item')).find(e=>e.textContent.includes('HNWSZGST')||e.textContent.includes('湖南卫视'));if(!it)return 0;const b=Array.from(it.querySelectorAll('button')).find(x=>x.textContent==='播放');if(b){b.click();return 1}return 2})()");
  await sleep(4000);
  const msg = await evalJs("document.getElementById('playerMsg').textContent");
  const hint = await evalJs("document.getElementById('playerHint').textContent");
  const videoState = await evalJs("(()=>{const v=document.getElementById('player');return JSON.stringify({src:!!v.currentSrc,time:v.currentTime,ready:v.readyState,paused:v.paused})})()");
  console.log('playerMsg:', msg);
  console.log('playerHint:', (hint || '').slice(0, 90));
  console.log('video:', videoState);
  const stuck = /^加载：/.test(msg || '');
  console.log(stuck ? '✗ 仍卡在“加载：xxx”' : '✓ 文案已离开“加载：xxx”（' + (msg || '').slice(0, 50) + '）');
  const hevcPrompt = /H\.265/.test(msg || '');
  console.log(hevcPrompt ? '✓ H.265 源给出明确提示（不再静默只出声）' : '— 本机可转码或无 H.265 源，跳过该断言');
  console.log('未捕获异常:', errors.length);

  ws.close(); chrome.kill('SIGKILL'); server.kill('SIGKILL');
})().catch((e) => {
  if (!CHROME && /spawn|ENOENT/i.test(e.message)) { console.log('未找到 Chrome/Edge，跳过浏览器验证'); return; }
  console.error('测试失败', e); process.exit(1);
});
