'use strict';
/* 登录流程真实浏览器验证 */
const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');
const { connectWs, launchChrome, newContext } = require('./cdp');

const ROOT = path.resolve(__dirname, '..');
const PORT = 8797;
const CDP_PORT = 9351;
const BASE = 'http://127.0.0.1:' + PORT;
const DB = path.join(ROOT, 'data', 'logintest.db');
const PW = 'browser-test-123';

let pass = 0, fail = 0;
function ok(cond, name, extra) {
  if (cond) { pass++; console.log('  OK ' + name); }
  else { fail++; console.log('  FAIL ' + name + (extra ? ' -> ' + extra : '')); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  ['', '-wal', '-shm'].forEach((s) => { try { fs.unlinkSync(DB + s); } catch (e) {} });
  ['logintest.settings.json', 'logintest.sessions.json'].forEach((f) => {
    try { fs.unlinkSync(path.join(ROOT, 'data', f)); } catch (e) {}
  });

  const child = spawn(process.execPath, ['--experimental-sqlite', path.join(ROOT, 'server', 'index.js')], {
    cwd: ROOT,
    env: { ...process.env, PORT, HOST: '127.0.0.1', AUTO_FETCH: 'false', FETCH_ON_START: 'false', DB_PATH: DB },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  child.stdout.on('data', () => {});
  child.stderr.on('data', () => {});

  let chrome = null, page = null;
  try {
    let up = false;
    for (let i = 0; i < 40; i++) {
      await sleep(200);
      try { const r = await fetch(BASE + '/api/health'); if (r.ok) { up = true; break; } } catch (e) {}
    }
    if (!up) throw new Error('backend not up');
    console.log('backend ready');

    chrome = await launchChrome(CDP_PORT);
    if (!chrome) { console.log('no chrome, skip'); process.exit(0); }
    await sleep(800);

    const setRes = await fetch(BASE + '/api/auth/password', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: PW })
    });
    ok(setRes.status === 200, 'enable auth on server');

    page = await connectWs(CDP_PORT);
    await page.send('Page.navigate', { url: BASE + '/' });
    await sleep(2600);
    // 未登录 = 默认只读浏览：不弹登录框，可看频道，管理按钮隐藏
    ok(await page.evalJs("document.getElementById('dlgLogin').open === false"), 'no forced login dialog when logged out');
    const offBadge = await page.evalJs("document.getElementById('authBadge').textContent");
    ok(String(offBadge).indexOf('只读') >= 0, 'badge shows read-only when logged out', String(offBadge));
    ok(await page.evalJs("document.getElementById('authBadge').className.includes('is-read')"), 'badge styled as read-only');
    ok(await page.evalJs("document.body.classList.contains('readonly-mode') && document.getElementById('btnSources').hidden"), 'guest RO hides admin buttons + banner');
    // 只读态能浏览频道（后端放行 /api/channels）
    const guestRead = await page.evalJs("fetch('/api/channels?pageSize=1').then(function(r){return r.status})");
    ok(guestRead === 200, 'guest can read channels', String(guestRead));
    // 只读态写操作被前端 api() 拦截
    await page.evalJs("document.getElementById('btnFetch').click();1");
    await sleep(400);
    const roToast = await page.evalJs("document.getElementById('toast').textContent");
    ok(String(roToast).indexOf('只读') >= 0, 'guest RO blocks admin action at api layer', String(roToast));

    // 状态胶囊菜单：只读态显示「登录管理」
    await page.evalJs("document.getElementById('authBadge').click();1");
    await sleep(250);
    ok(await page.evalJs("document.getElementById('dlgAuthMenu').open === true"), 'status pill opens menu');
    ok(await page.evalJs("document.getElementById('authMenuLogin').hidden === false"), 'menu shows login when logged out');
    await page.evalJs("document.getElementById('authMenuLogin').click();1");
    await sleep(250);
    ok(await page.evalJs("document.getElementById('dlgLogin').open === true"), 'login menu opens login dialog');

    await page.evalJs("document.getElementById('loginPwd').value='nope';document.getElementById('btnLogin').click();1");
    await sleep(900);
    const errText = await page.evalJs("document.getElementById('loginMsg').textContent");
    ok(String(errText).indexOf('口令错误') >= 0, 'wrong secret rejected', String(errText));
    ok(await page.evalJs("document.getElementById('dlgLogin').open === true"), 'stays on login after error');

    await page.evalJs("document.getElementById('loginPwd').value='" + PW + "';document.getElementById('btnLogin').click();1");
    await sleep(1600);
    ok(await page.evalJs("document.getElementById('dlgLogin').open === false"), 'login dialog closes');
    const badge = await page.evalJs("document.getElementById('authBadge').textContent");
    ok(String(badge).indexOf('已登录') >= 0, 'badge shows logged in', String(badge));
    ok(await page.evalJs("document.getElementById('authBadge').className.includes('is-on')"), 'badge styled as logged-in');
    ok(await page.evalJs("document.getElementById('btnSources').hidden === false"), 'admin buttons shown after login');

    await page.send('Page.navigate', { url: BASE + '/' });
    await sleep(2200);
    ok(await page.evalJs("document.getElementById('dlgLogin').open === false"), 'session persists after reload');

    // 退出登录需确认；退出后回到只读态（不弹登录框）
    await page.evalJs("document.getElementById('authBadge').click();1");
    await sleep(250);
    ok(await page.evalJs("document.getElementById('authMenuLogout').hidden === false"), 'menu shows logout when logged in');
    await page.evalJs("document.getElementById('authMenuLogout').click();1");
    await sleep(250);
    ok(await page.evalJs("document.getElementById('dlgAsk').open === true"), 'logout asks confirmation');
    await page.evalJs("document.getElementById('askCancel').click();1");
    await sleep(250);
    ok(await page.evalJs("document.getElementById('authBadge').textContent.includes('已登录')"), 'cancel keeps session');
    await page.evalJs("document.getElementById('authBadge').click();1");
    await sleep(200);
    await page.evalJs("document.getElementById('authMenuLogout').click();1");
    await sleep(250);
    await page.evalJs("document.getElementById('askOk').click();1");
    await sleep(900);
    ok(await page.evalJs("document.getElementById('authBadge').textContent.includes('只读')"), 'logout returns to read-only');
    ok(await page.evalJs("document.getElementById('dlgLogin').open === false"), 'logout does not force login dialog');
    ok(await page.evalJs("document.getElementById('btnSources').hidden === true"), 'admin buttons hidden after logout');

    // 令牌管理需登录：先登录拿 Cookie，再创建只读令牌
    const loginRes = await fetch(BASE + '/api/auth/login', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: PW })
    });
    const cookie = loginRes.headers.get('set-cookie').split(';')[0];
    ok(loginRes.status === 200, 'login for token mgmt');
    const tokRes = await fetch(BASE + '/api/auth/tokens', {
      method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ name: 'ro' })
    });
    const readTok = (await tokRes.json()).data.token;
    ok(!!readTok, 'read token created');
    const noAuthTok = await fetch(BASE + '/api/auth/tokens');
    ok(noAuthTok.status === 401, 'token list requires login');

    // 用独立的无痕实例测试只读模式（登录 Cookie 是 HttpOnly，JS 无法清除，故换浏览器实例）
    const chrome2 = await launchChrome(CDP_PORT + 1, ['--incognito']);
    await sleep(1200);
    const roPage = await connectWs(CDP_PORT + 1);
    await roPage.send('Page.navigate', { url: BASE + '/#key=' + readTok });
    await sleep(2800);
    const roBadge = await roPage.evalJs("document.getElementById('authBadge').textContent");
    ok(String(roBadge).indexOf('只读') >= 0, 'read-only badge shown', String(roBadge));
    ok(await roPage.evalJs("document.getElementById('btnSources').hidden === true"), 'sources button hidden in RO');
    ok(await roPage.evalJs("document.getElementById('btnFetch').hidden === true"), 'fetch button hidden in RO');
    ok(await roPage.evalJs("document.getElementById('dlgLogin').open === false"), 'no login prompt in RO mode');
    const writeStatus = await roPage.evalJs("fetch('/api/groups',{method:'POST',headers:{'Content-Type':'application/json','X-Read-Token':'" + readTok + "'},body:JSON.stringify({name:'x'})}).then(function(r){return r.status})");
    ok(writeStatus === 403, 'RO write blocked', String(writeStatus));
    roPage.close();
    try { chrome2.kill('SIGKILL'); } catch (e) {}

    console.log('exceptions: ' + page.exceptions.length);
    ok(page.exceptions.length === 0, 'no uncaught exceptions', page.exceptions.slice(0, 2).join(' | '));
  } catch (e) {
    fail++;
    console.log('ERROR ' + e.stack);
  } finally {
    try { if (page) page.close(); } catch (e) {}
    try { if (chrome) chrome.kill('SIGKILL'); } catch (e) {}
    child.kill('SIGKILL');
    await sleep(300);
    ['', '-wal', '-shm'].forEach((s) => { try { fs.unlinkSync(DB + s); } catch (e) {} });
    ['logintest.settings.json', 'logintest.sessions.json'].forEach((f) => {
      try { fs.unlinkSync(path.join(ROOT, 'data', f)); } catch (e) {}
    });
    console.log('passed ' + pass + ', failed ' + fail);
    process.exitCode = fail ? 1 : 0;
  }
})();
