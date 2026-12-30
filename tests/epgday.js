'use strict';
/* 临时验证：EPG 全天节目表 API + 弹窗 */
const fs = require('fs'), os = require('os'), path = require('path');
const { spawn } = require('child_process');
const { launchChrome, connectWs } = require('./cdp');
const ROOT = path.resolve(__dirname, '..');
const PORT = 8796, CDP = 9355, BASE = 'http://127.0.0.1:' + PORT;
const DB = path.join(ROOT, 'data', '_epgday.db');
const EPG_URL = 'http://epg.51zmt.top:8000/e.xml.gz';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let pass = 0, fail = 0;
function ok(c, n, x) { if (c) { pass++; console.log('  OK ' + n); } else { fail++; console.log('  FAIL ' + n + (x ? ' -> ' + x : '')); } }

(async () => {
  [ '', '-wal', '-shm' ].forEach((s) => { try { fs.unlinkSync(DB + s); } catch (e) {} });
  [ '_epgday.settings.json', '_epgday.sessions.json' ].forEach((f) => { try { fs.unlinkSync(path.join(ROOT, 'data', f)); } catch (e) {} });
  const child = spawn(process.execPath, ['--experimental-sqlite', path.join(ROOT, 'server', 'index.js')], {
    cwd: ROOT, env: { ...process.env, PORT: String(PORT), HOST: '127.0.0.1', AUTO_FETCH: 'false', FETCH_ON_START: 'false', DB_PATH: DB }, stdio: 'ignore'
  });
  let chrome = null, page = null;
  try {
    let up = false;
    for (let i = 0; i < 40; i++) { await sleep(200); try { if ((await fetch(BASE + '/api/health')).ok) { up = true; break; } } catch (e) {} }
    if (!up) throw new Error('backend not up');
    // 设置 EPG 源并刷新
    await fetch(BASE + '/api/settings', { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ epg: { enabled: true, url: EPG_URL, intervalMin: 360 } }) });
    let refreshed = false;
    for (let i = 0; i < 3; i++) {
      const r = await fetch(BASE + '/api/epg/refresh', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
      const j = await r.json();
      if (j.ok) { console.log('EPG 刷新：' + j.data.channels + ' 频道 / ' + j.data.programmes + ' 节目'); refreshed = true; break; }
      await sleep(1000);
    }
    ok(refreshed, 'EPG refresh');
    if (!refreshed) throw new Error('EPG refresh failed');

    // 归集一次频道数据（测试库初始为空）
    await fetch(BASE + '/api/fetch', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ keys: ['iptv-cn'] }) });
    await sleep(800);
    const chans = await (await fetch(BASE + '/api/channels?pageSize=400')).json();
    console.log('归集频道数：' + chans.data.items.length);
    const st = await (await fetch(BASE + '/api/epg/status')).json();
    ok(st.data.loaded, 'EPG loaded on server');

    // 找一个名字在 EPG 里的频道：遍历频道调 /api/epg?id=
    let hitId = '', hitName = '', dayData = null;
    for (const c of chans.data.items) {
      const r = await (await fetch(BASE + '/api/epg?id=' + encodeURIComponent(c.id) + '&limit=1')).json();
      if (r.ok && r.data.matched) { hitId = c.id; hitName = c.name; break; }
    }
    ok(!!hitId, 'found EPG-matched channel', hitName);
    if (hitId) {
      const r = await (await fetch(BASE + '/api/epg/day?id=' + encodeURIComponent(hitId))).json();
      ok(r.ok && r.data.matched, 'day API matched', JSON.stringify(r).slice(0, 120));
      dayData = r.data;
      if (dayData) {
        ok(Array.isArray(dayData.programmes) && dayData.programmes.length > 0, 'day API returns programmes (' + (dayData.programmes ? dayData.programmes.length : 0) + ')');
        ok(!!dayData.date && /^\d{4}-\d{2}-\d{2}$/.test(dayData.date), 'day API returns date', dayData.date);
        const hasState = dayData.programmes && dayData.programmes.every((p) => ['past', 'now', 'future'].includes(p.state));
        ok(hasState, 'programmes have state markers');
      }
    }

    // 浏览器验证弹窗
    chrome = await launchChrome(CDP); await sleep(800);
    page = await connectWs(CDP);
    await page.send('Page.navigate', { url: BASE + '/' });
    await sleep(2600);
    // 直接调用 openEpgDay（闭包内函数，通过构造 UI 触发：展开匹配频道详情点按钮较复杂，这里注入调用）
    // 用 evalJs 触发详情里的「查看完整节目表」按钮：先搜索匹配频道
    await page.evalJs("(function(){var i=document.getElementById('q');if(i){i.value=" + JSON.stringify(hitName) + ";i.dispatchEvent(new Event('input',{bubbles:true}));}return 1})()");
    await sleep(700);
    await page.evalJs("(function(){var b=Array.from(document.querySelectorAll('#list .item .btn')).find(x=>x.textContent.trim()==='详情');if(b){b.click();return 1}return 0})()");
    await sleep(1200);
    const hasFullBtn = await page.evalJs("Array.from(document.querySelectorAll('#list .item .btn')).some(b=>b.textContent.indexOf('完整节目表')>=0)");
    ok(hasFullBtn, 'detail shows full-schedule button');
    if (hasFullBtn) {
      await page.evalJs("(function(){var b=Array.from(document.querySelectorAll('#list .item .btn')).find(x=>x.textContent.indexOf('完整节目表')>=0);b.click();return 1})()");
      await sleep(1200);
      ok(await page.evalJs("document.getElementById('dlgEpgDay').open === true"), 'schedule dialog opens');
      const rows = await page.evalJs("document.querySelectorAll('#epgDayList .epg-day-row').length");
      ok(rows > 0, 'schedule dialog renders rows (' + rows + ')');
      const title = await page.evalJs("document.getElementById('epgDayTitle').textContent");
      console.log('    标题：' + title);
      // 日期切换
      await page.evalJs("document.getElementById('epgDayNext').click();1");
      await sleep(900);
      const date2 = await page.evalJs("document.getElementById('epgDayDate').value");
      ok(!!date2 && date2 !== dayData.date, 'date navigation works', date2);
    }
    ok(page.exceptions.length === 0, 'no uncaught exceptions', page.exceptions.slice(0, 2).join(' | '));
  } catch (e) {
    fail++; console.log('ERROR ' + e.stack);
  } finally {
    try { if (page) page.close(); } catch (e) {}
    try { if (chrome) chrome.kill('SIGKILL'); } catch (e) {}
    child.kill('SIGKILL'); await sleep(200);
    [ '', '-wal', '-shm' ].forEach((s) => { try { fs.unlinkSync(DB + s); } catch (e) {} });
    [ '_epgday.settings.json', '_epgday.sessions.json' ].forEach((f) => { try { fs.unlinkSync(path.join(ROOT, 'data', f)); } catch (e) {} });
    console.log('passed ' + pass + ', failed ' + fail);
    process.exitCode = fail ? 1 : 0;
  }
})();
