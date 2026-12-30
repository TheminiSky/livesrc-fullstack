'use strict';
/* 浏览器端到端测试：启动后端 + Chrome 调试协议，验证真实渲染与交互。零 npm 依赖。 */
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const PORT = 8795;
const CDP_PORT = 9347;
const BASE = `http://127.0.0.1:${PORT}`;
const CANDIDATES = [
  process.env.CHROME_PATH,
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  '/usr/bin/google-chrome'
].filter(Boolean);
const CHROME = CANDIDATES.find((p) => fs.existsSync(p));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let pass = 0, fail = 0;
function ok(cond, name, extra) {
  if (cond) { pass++; console.log('  ✓ ' + name); }
  else { fail++; console.log('  ✗ ' + name + (extra ? ' → ' + extra : '')); }
}

async function main() {
  if (!CHROME) { console.error('未找到 Chrome/Edge，请用 CHROME_PATH 指定'); process.exit(2); }

  // 1. 启动后端（关闭自动抓取，用 API 手动归集一次）
  const e2eDb = path.join(ROOT, 'data', 'e2e.db');
  ['', '-wal', '-shm'].forEach((suf) => { try { fs.unlinkSync(e2eDb + suf); } catch (e) {} });
  const server = spawn(process.execPath, ['--experimental-sqlite', path.join(ROOT, 'server', 'index.js')], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(PORT), HOST: '127.0.0.1', AUTO_FETCH: 'false', FETCH_ON_START: 'false', DB_PATH: path.join(ROOT, 'data', 'e2e.db') },
    stdio: 'ignore'
  });
  let up = false;
  for (let i = 0; i < 40; i++) {
    await sleep(200);
    try { const r = await fetch(BASE + '/api/health'); if (r.ok) { up = true; break; } } catch (e) {}
  }
  if (!up) throw new Error('后端未启动');
  console.log('后端就绪：' + BASE);

  // 2. 创建测试来源并归集一次真实数据，让页面有内容（不写入生产镜像）
  for (const s of [
    { key: 'iptv-cn', name: '测试中国大陆频道', type: 'm3u', url: 'https://iptv-org.github.io/iptv/countries/cn.m3u', enabled: true },
    { key: 'iptv-mo', name: '测试中国澳门频道', type: 'm3u', url: 'https://iptv-org.github.io/iptv/countries/mo.m3u', enabled: false }
  ]) {
    await fetch(BASE + '/api/sources', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(s)
    });
  }
  const fr = await (await fetch(BASE + '/api/fetch', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ keys: ['iptv-cn'] })
  })).json();
  console.log('预置数据：' + (fr.data.results[0].added || 0) + ' 条');

  // 3. 启动 Chrome
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'livesrc-full-e2e-'));
  const chrome = spawn(CHROME, [
    '--headless=new', '--remote-debugging-port=' + CDP_PORT, '--user-data-dir=' + profile,
    '--no-first-run', '--no-default-browser-check', '--disable-gpu', '--hide-scrollbars',
    '--window-size=1280,1000', 'about:blank'
  ], { stdio: 'ignore' });

  let target = null;
  for (let i = 0; i < 60 && !target; i++) {
    await sleep(250);
    try {
      const list = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`)).json();
      target = list.find((t) => t.type === 'page');
    } catch (e) {}
  }
  if (!target) throw new Error('Chrome 调试端口未就绪');

  let seq = 0;
  const pending = new Map();
  const exceptions = [];
  const consoleErrors = [];
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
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
    if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') {
      consoleErrors.push(msg.params.args.map((a) => a.value || a.description || '').join(' '));
    }
  };
  const send = (method, params) => new Promise((resolve, reject) => {
    const id = ++seq; pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params: params || {} }));
  });
  const evalJs = async (expression) => {
    const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error('页面脚本异常: ' + (r.exceptionDetails.exception && r.exceptionDetails.exception.description || r.exceptionDetails.text));
    return r.result.value;
  };
  const waitFor = async (expr, ms, label) => {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) {
      let v = false; try { v = await evalJs(expr); } catch (e) {}
      if (v) return true;
      await sleep(250);
    }
    console.log('    （等待超时：' + (label || expr) + '）'); return false;
  };
  await send('Runtime.enable'); await send('Page.enable'); await send('Log.enable');

  try {
    /* ---------- 1. 加载与渲染 ---------- */
    console.log('\n── 加载与渲染 ──');
    await send('Page.navigate', { url: BASE + '/' });
    const loaded = await waitFor("document.readyState==='complete' && /共 \\d+ 条/.test(document.getElementById('subStatus').textContent)", 20000, '页面加载');
    ok(loaded, '页面加载并显示总数');
    const sub = await evalJs("document.getElementById('subStatus').textContent");
    console.log('    状态栏：' + sub);
    const items = await evalJs("document.querySelectorAll('.item').length");
    ok(items > 0, '列表渲染出条目（' + items + ' 条）');
    const hasNames = await evalJs("document.querySelectorAll('#list .item .name').length");
    ok(hasNames >= 20, '首页条目渲染出频道名（' + hasNames + ' 个），CCTV 由搜索段覆盖');
    const pagerTop = await evalJs("document.querySelectorAll('#pager .btn').length");
    const pagerBottom = await evalJs("document.querySelectorAll('#pagerBottom .btn').length");
    ok(pagerTop === 2 && pagerBottom === 2, '顶部与底部各有上一页/下一页控件（无需滚到底翻页）');
    // 状态说明 / 检测按钮 / 成人开关 / 进度条
    const statusHelp = await evalJs("!!document.querySelector('.status-help') && document.querySelector('.status-help').textContent.includes('无法验证')");
    ok(statusHelp, '检测状态说明块存在且解释「无法验证」');
    const helpDot = await evalJs("!!document.querySelector('.help-dot') && document.querySelector('.help-dot').title.includes('CORS')");
    ok(helpDot, '检测状态筛选旁有悬浮说明');
    const noAdult = await evalJs("!document.getElementById('tProbe') && !document.body.textContent.includes('显示成人内容')");
    ok(noAdult, '「显示成人内容」开关已移除');
    const probeBtns = await evalJs("!!document.getElementById('btnProbeGroup') && !!document.getElementById('btnProbeSource') && !document.getElementById('btnProbePage')");
    ok(probeBtns, '检测按钮为「检测本分组 / 检测本来源」');
    const fpExists = await evalJs("!!document.getElementById('fetchProgress') && !!document.getElementById('fpFill')");
    ok(fpExists, '归集进度条元素存在');

    /* ---------- 2. 搜索 ---------- */
    console.log('\n── 搜索与筛选 ──');
    await evalJs("(()=>{const q=document.getElementById('q');q.value='CCTV';q.dispatchEvent(new Event('input',{bubbles:true}));return 1})()");
    await sleep(800);
    const searched = await evalJs("document.getElementById('subStatus').textContent");
    ok(/共 \d+ 条/.test(searched) && parseInt(searched.match(/共 (\d+) 条/)[1]) < 200, '搜索 CCTV 缩小结果：' + searched);
    const marked = await evalJs("document.querySelectorAll('.item mark').length");
    ok(marked > 0, '命中词高亮（' + marked + ' 处）');
    await evalJs("(()=>{const q=document.getElementById('q');q.value='';q.dispatchEvent(new Event('input',{bubbles:true}));return 1})()");
    await sleep(600);

    /* ---------- 3. 国内分组筛选 ---------- */
    await evalJs("(()=>{const s=document.getElementById('fGroup');s.value='央视';s.dispatchEvent(new Event('change',{bubbles:true}));return 1})()");
    await sleep(700);
    const groupOk = await evalJs("Array.from(document.querySelectorAll('.item')).every(e=>e.textContent.includes('央视'))");
    ok(groupOk, '国内分组筛选（央视）结果正确');
    await evalJs("(()=>{const s=document.getElementById('fGroup');s.value='';s.dispatchEvent(new Event('change',{bubbles:true}));return 1})()");
    await sleep(600);

    /* ---------- 4. 收藏持久化 ---------- */
    console.log('\n── 收藏 ──');
    await evalJs("document.querySelector('.item .actions .btn').click()");
    await sleep(700);
    const favOn = await evalJs("document.querySelector('.item .actions .btn').textContent.includes('已收藏')");
    ok(favOn, '点击收藏后按钮状态更新');
    await evalJs("(()=>{document.getElementById('tFav').checked=true;document.getElementById('tFav').dispatchEvent(new Event('change',{bubbles:true}));return 1})()");
    await sleep(700);
    const favCount = await evalJs("document.querySelectorAll('.item').length");
    ok(favCount === 1, '仅看收藏筛出 1 条（' + favCount + '）');
    await evalJs("(()=>{document.getElementById('tFav').checked=false;document.getElementById('tFav').dispatchEvent(new Event('change',{bubbles:true}));return 1})()");
    await sleep(600);

    /* ---------- 5. 播放弹窗 ---------- */
    console.log('\n── 在线播放 ──');
    const hlsOk = await evalJs("typeof window.Hls === 'function'");
    ok(hlsOk, '本地 hls.js 加载成功');
    await evalJs("(()=>{const bs=Array.from(document.querySelectorAll('.item .actions .btn'));bs.find(b=>b.textContent==='播放').click();return 1})()");
    await sleep(800);
    const playerOpen = await evalJs("document.getElementById('dlgPlayer').open");
    ok(playerOpen, '播放弹窗打开');
    const playerMsg = await evalJs("document.getElementById('playerMsg').textContent");
    ok(playerMsg.length > 0, '播放状态提示存在：' + playerMsg.slice(0, 40));
    const potBtns = await evalJs("!!document.getElementById('btnPlayerPot') && !!document.getElementById('btnPlayerCopy') && document.getElementById('btnPlayerPot').textContent.includes('PotPlayer')");
    ok(potBtns, '播放弹窗含「用 PotPlayer 打开」与「复制地址」按钮');
    await evalJs("document.getElementById('dlgPlayer').close()");
    await sleep(300);

    /* ---------- 6. 手动导入 ---------- */
    console.log('\n── 手动导入 ──');
    await evalJs("document.getElementById('btnImport').click()");
    await sleep(300);
    await evalJs("(()=>{document.getElementById('importText').value='测试：https://e2e.example.com/a.m3u8';return 1})()");
    await evalJs("document.getElementById('btnImportRun').click()");
    await waitFor("/导入成功/.test(document.getElementById('importMsg').textContent)", 10000, '导入完成');
    const impMsg = await evalJs("document.getElementById('importMsg').textContent");
    ok(/导入成功/.test(impMsg), '混杂文本导入成功：' + impMsg.slice(0, 50));
    await evalJs("document.getElementById('dlgImport').close()");
    await sleep(400);

    /* ---------- 6b. 裸流（组播/TS）播放提示 ---------- */
    console.log('\n── 裸流播放提示 ──');
    await evalJs("document.getElementById('btnImport').click()");
    await sleep(300);
    await evalJs("(()=>{document.getElementById('importText').value='组播测试：http://vpn.jk960.cn:8686/rtp/239.77.1.130:5146';return 1})()");
    await evalJs("document.getElementById('btnImportRun').click()");
    await waitFor("/导入成功/.test(document.getElementById('importMsg').textContent)", 10000, '裸流导入完成');
    await evalJs("document.getElementById('dlgImport').close()");
    await sleep(400);
    // 搜索定位到刚导入的组播频道
    await evalJs("(()=>{const q=document.getElementById('q');q.value='组播测试';q.dispatchEvent(new Event('input',{bubbles:true}));return 1})()");
    await sleep(700);
    const rawFound = await evalJs("document.querySelectorAll('.item').length > 0");
    ok(rawFound, '搜索定位到导入的组播频道');
    await evalJs("(()=>{const bs=Array.from(document.querySelectorAll('.item .actions .btn'));bs.find(b=>b.textContent==='播放').click();return 1})()");
    await sleep(600);
    const rawMsg = await evalJs("document.getElementById('playerMsg').textContent");
    const rawHint = await evalJs("document.getElementById('playerHint').textContent");
    ok(/组播|裸 TS/.test(rawMsg), '裸流给出准确提示：' + rawMsg.slice(0, 40));
    ok(rawHint.includes('PotPlayer'), '提示引导用 PotPlayer 打开');
    await evalJs("document.getElementById('dlgPlayer').close()");
    await sleep(300);
    // 复位搜索，避免影响后续段
    await evalJs("(()=>{const q=document.getElementById('q');q.value='';q.dispatchEvent(new Event('input',{bubbles:true}));return 1})()");
    await sleep(500);

    /* ---------- 7. 来源与概览 ---------- */
    console.log('\n── 来源与概览 ──');
    await evalJs("document.getElementById('btnSources').click()");
    await sleep(400);
    const srcCount = await evalJs("document.querySelectorAll('#sourceList .source').length");
    ok(srcCount >= 8, '来源列表显示 ' + srcCount + ' 个');
    const editBtns = await evalJs("document.querySelectorAll('#sourceList .source .btn').length");
    ok(editBtns === srcCount * 6, '每条来源都有启用停用/更新/重新分组/编辑/清空/删除六个按钮');
    const hasShortUpdate = await evalJs("Array.from(document.querySelectorAll('#sourceList .source .btn')).some(b=>b.textContent==='更新')");
    ok(hasShortUpdate, '每条来源提供“更新”单源更新按钮');
    const hasToggle = await evalJs("Array.from(document.querySelectorAll('#sourceList .source .btn')).some(b=>b.textContent==='停用'||b.textContent==='启用')");
    ok(hasToggle, '每条来源提供启用/停用按钮');
    const hasClear = await evalJs("Array.from(document.querySelectorAll('#sourceList .source .btn')).some(b=>b.textContent==='清空')");
    ok(hasClear, '每条来源提供“清空”按钮');
    // 停用来源其“更新”按钮被禁用
    const disabledUpdate = await evalJs("(()=>{const rows=Array.from(document.querySelectorAll('#sourceList .source'));const off=rows.find(r=>r.classList.contains('source-off'));if(!off)return 0;const u=Array.from(off.querySelectorAll('.btn')).find(b=>b.textContent==='更新');return u&&u.disabled?1:0})()");
    ok(disabledUpdate === 1, '停用来源的“更新”按钮被禁用');
    const noEnabledCheck = await evalJs("!document.getElementById('dlgSourceEdit').querySelector('#asEnabled')");
    ok(noEnabledCheck, '来源编辑表单已移除“启用”勾选项');
    const typeOpts = await evalJs("Array.from(document.getElementById('asType').options).map(o=>o.value).join(',')");
    ok(typeOpts.includes('txt') && !typeOpts.includes('iptv-api'), '类型下拉含 txt 且不含 iptv-org API');
    const noLicense = await evalJs("!document.getElementById('dlgSources').textContent.includes('我确认该来源已获授权') && !document.getElementById('dlgSourceEdit').textContent.includes('我确认该来源已获授权')");
    ok(noLicense, '界面无授权确认话术');
    // 打开编辑表单验证来源可编辑（按文案定位，避免受新增按钮影响）
    await evalJs("(()=>{const b=Array.from(document.querySelectorAll('#sourceList .source .btn')).find(x=>x.textContent==='编辑');b.click();return 1})()");
    await sleep(400);
    const editOpen = await evalJs("document.getElementById('dlgSourceEdit').open && !document.getElementById('asKey') && !document.getElementById('sourceList').textContent.includes('key=')");
    ok(editOpen, '来源编辑表单打开，界面不再出现内部标识 key');
    await evalJs("document.getElementById('dlgSourceEdit').close()");
    await sleep(200);
    await evalJs("document.getElementById('dlgSources').close()");
    await evalJs("document.getElementById('btnStats').click()");
    await sleep(500);
    const statsCards = await evalJs("document.querySelectorAll('#statsBody .stat-card').length");
    ok(statsCards >= 3, '概览显示 ' + statsCards + ' 个统计卡片');
    await evalJs("document.getElementById('dlgStats').close()");

    /* ---------- 分组订阅 ---------- */
    console.log('\n── 自定义分组与订阅 ──');
    await evalJs("document.getElementById('btnGroups').click()");
    await sleep(300);
    ok(await evalJs("document.getElementById('dlgGroups').open"), '分组订阅弹窗可打开');
    // 空名称提示必须显示在弹窗内（top layer），而非被遮住的页面底部
    await evalJs("document.getElementById('newGroupName').value='';document.getElementById('btnGroupAdd').click()");
    await sleep(150);
    const toastInDlg = await evalJs("(()=>{const t=document.getElementById('toast');return t.textContent.includes('请输入分组名称') && t.parentElement && t.parentElement.id==='dlgGroups' && t.classList.contains('toast-in-dialog')})()");
    ok(toastInDlg, '空名称提示显示在分组弹窗内部（当前层级）');
    // 建组
    await evalJs("document.getElementById('newGroupName').value='E2E测试组';document.getElementById('btnGroupAdd').click()");
    await sleep(500);
    const grpOk = await evalJs("Array.from(document.querySelectorAll('#groupList .group-item')).some(e=>e.textContent.includes('E2E测试组'))");
    ok(grpOk, '可新建分组并出现在列表');
    // 订阅地址含 /sub/ 与 format 参数
    const subOk = await evalJs("Array.from(document.querySelectorAll('#groupDetail .sub-line input')).some(i=>i.value.includes('/sub/')&&i.value.includes('format='))");
    ok(subOk, '分组详情显示 m3u/txt 订阅地址');
    // 加入一个频道（用本页列表）
    const added = await evalJs("(()=>{const b=Array.from(document.querySelectorAll('#groupDetail .group-pick-results .btn')).find(x=>x.textContent==='加入');if(b){b.click();return 1}return 0})()");
    await sleep(400);
    ok(added === 1, '可把频道加入分组');
    await evalJs("document.getElementById('dlgGroups').close()");

    /* ---------- 弹框交互：无关闭按钮 / 点击遮罩关闭 / 端口设置 ---------- */
    console.log('\n── 弹框交互与端口设置 ──');
    const closeBtns = await evalJs("Array.from(document.querySelectorAll('dialog:not(#dlgAsk):not(#dlgDedup) .btn')).filter(b=>/^(关闭|取消)$/.test(b.textContent)).length");
    ok(closeBtns === 0, '普通弹框内已无“关闭/取消”按钮（确认/去重弹窗的“取消”是操作按钮）');
    // 点击遮罩关闭：派发一个 target=dialog 且坐标在内容框外的 click
    await evalJs("document.getElementById('btnStats').click()");
    await sleep(300);
    ok(await evalJs("document.getElementById('dlgStats').open"), '概览弹窗可打开');
    await evalJs("(()=>{const d=document.getElementById('dlgStats');d.dispatchEvent(new MouseEvent('click',{bubbles:true,clientX:1,clientY:1}));return 1})()");
    await sleep(200);
    ok(!(await evalJs("document.getElementById('dlgStats').open")), '点击弹框外空白处可关闭');
    // 设置弹窗
    await evalJs("document.getElementById('btnSettings').click()");
    await sleep(300);
    ok(await evalJs("document.getElementById('dlgSettings').open && !!document.getElementById('setPort').value"), '设置弹窗显示当前端口');
    ok(await evalJs("!!document.getElementById('btnShutdown') && document.getElementById('btnShutdown').textContent==='关闭服务'"), '设置弹窗提供“关闭服务”按钮');
    ok(await evalJs("!!document.getElementById('btnSaveSettings') && !!document.getElementById('autoProbeEnabled') && !!document.getElementById('epgUrl')"), '设置弹窗包含定时检测与 EPG 配置项');
    ok(await evalJs("!!document.getElementById('proxyEnabled') && !!document.getElementById('proxyUrl') && !!document.getElementById('proxyNoProxy') && !!document.getElementById('btnProxySave') && !!document.getElementById('btnProxyTest')"), '设置弹窗提供网络代理配置与连通性测试入口');
    ok(await evalJs("!!document.getElementById('playUa') && !!document.getElementById('btnPlayUaSave') && !!document.getElementById('btnPlayerUa')"), '提供全局默认 UA、播放弹窗单频道 UA 入口');
    ok(await evalJs("!!document.getElementById('btnBackup') && !!document.getElementById('restoreFile')"), '设置弹窗包含备份与恢复入口');
    await evalJs("document.getElementById('dlgSettings').close()");

    /* ---------- 批量操作 ---------- */
    console.log('\n── 批量操作 ──');
    ok(await evalJs("document.querySelectorAll('.item .item-pick').length > 0"), '频道行有批量选择复选框');
    ok(await evalJs("document.getElementById('batchBar') && document.getElementById('batchBar').hidden === true"), '未选择时批量工具条隐藏');
    // 勾选第一个频道
    await evalJs("(()=>{const cb=document.querySelector('.item-pick');if(cb){cb.checked=true;cb.dispatchEvent(new Event('change',{bubbles:true}));return 1}return 0})()");
    await sleep(200);
    ok(await evalJs("document.getElementById('batchBar').hidden === false && /已选 [1-9]/.test(document.getElementById('batchCount').textContent)"), '勾选后显示批量工具条与计数');
    ok(await evalJs("!!document.getElementById('batchFav') && !!document.getElementById('batchGroup') && !!document.getElementById('batchDelete') && !!document.getElementById('batchProbe')"), '批量工具条含收藏/分组/删除/检测按钮');
    await evalJs("document.getElementById('batchClear').click()");
    await sleep(300);
    ok(await evalJs("document.getElementById('batchBar').hidden === true"), '清空选择后批量工具条隐藏');

    // 多地址频道批量加入分组：可只选其中一条地址
    const multiTag = String(Date.now());
    const multiName = 'E2E多地址频道' + multiTag;
    const multiText = '#EXTM3U\n#EXTINF:-1,' + multiName + '\nhttps://e2e.example.com/a-' + multiTag + '.m3u8\n#EXTINF:-1,' + multiName + '\nhttps://e2e.example.com/b-' + multiTag + '.m3u8';
    await evalJs("fetch('/api/import',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({text:" + JSON.stringify(multiText) + "})})");
    await sleep(400);
    await evalJs("location.reload()");
    await sleep(1800);
    await evalJs("(()=>{const i=document.getElementById('q');i.value=" + JSON.stringify(multiName) + ";i.dispatchEvent(new Event('input',{bubbles:true}));return 1})()");
    await sleep(600);
    ok(await evalJs("document.querySelectorAll('.item').length === 1 && !!document.querySelector('.item .item-pick')"), '同名多地址频道聚合成一行');
    await evalJs("(()=>{const cb=document.querySelector('.item-pick');cb.checked=true;cb.dispatchEvent(new Event('change',{bubbles:true}));document.getElementById('batchGroup').click();return 1})()");
    await sleep(500);
    const addrRows = await evalJs("document.querySelectorAll('#atgChannel .atg-batch-row input[data-channel-id]').length");
    ok(addrRows === 2, '批量加入分组弹窗列出该频道的 2 条地址（' + addrRows + '）');
    await evalJs("(()=>{const b=Array.from(document.querySelectorAll('#atgChannel .btn')).find(x=>x.textContent==='每个频道仅取第 1 条地址');if(b)b.click();return 1})()");
    ok(await evalJs("document.querySelectorAll('#atgChannel .atg-batch-row input[data-channel-id]:checked').length === 1"), '可一键仅保留每个频道第 1 条地址');
    await evalJs("document.getElementById('atgNewName').value='E2E单地址组';document.getElementById('atgNewBtn').click();1");
    await sleep(500);
    await evalJs("(()=>{document.querySelectorAll('#atgList input[type=checkbox]').forEach(c=>c.checked=false);const g=Array.from(document.querySelectorAll('#atgList .atg-row')).find(r=>r.textContent.includes('E2E单地址组'));const cb=g&&g.querySelector('input');if(cb)cb.checked=true;document.getElementById('atgApply').click();return 1})()");
    await sleep(700);
    const memberCount = await evalJs("fetch('/api/groups').then(r=>r.json()).then(j=>{const g=j.data.find(x=>x.name==='E2E单地址组');return g?g.member_count:-1})");
    ok(memberCount === 1, '批量加入后仅加入 1 条地址而非全部地址（' + memberCount + '）');
    ok(await evalJs("document.getElementById('batchBar').hidden === true && document.querySelectorAll('.item-pick:checked').length === 0"),
      '批量加入分组后清空已选频道（不再显示勾选条）');
    // 恢复列表与搜索状态，避免影响后续用例
    await evalJs("(()=>{if(document.getElementById('dlgAddToGroup').open)document.getElementById('dlgAddToGroup').close();const i=document.getElementById('q');i.value='';i.dispatchEvent(new Event('input',{bubbles:true}));return 1})()");
    await sleep(600);

    /* ---------- 详情：EPG / 测速排序 ---------- */
    console.log('\n── 频道详情增强 ──');
    await evalJs("(()=>{const b=Array.from(document.querySelectorAll('.item .actions .btn')).find(x=>x.textContent==='详情');if(b){b.click();return 1}return 0})()");
    await sleep(300);
    ok(await evalJs("document.querySelector('.item-detail') !== null"), '点击详情展开详情区域');
    ok(await evalJs("!!document.querySelector('.detail-addrs')"), '详情区展示地址列表');
    // 关闭详情
    await evalJs("(()=>{const b=Array.from(document.querySelectorAll('.item .actions .btn')).find(x=>x.textContent==='收起');if(b){b.click();return 1}return 0})()");

    /* ---------- 订阅二维码组件 ---------- */
    ok(await evalJs("typeof window.QRCode === 'object' && typeof window.QRCode.svg === 'function'"), '二维码组件已加载');

    /* ---------- 访问控制界面 ---------- */
    console.log('\n── 访问控制 / 令牌控制 / 健康度 / 重复频道 ──');
    ok(await evalJs("!!document.getElementById('dlgLogin')"), '提供登录弹窗');
    ok(await evalJs("!!document.getElementById('authEnabled') && !!document.getElementById('authPassword')"), '设置弹窗提供管理口令开关与输入框');
    ok(await evalJs("!!document.getElementById('btnReadTokenAdd') && !!document.getElementById('readTokenList')"), '设置弹窗提供只读令牌管理');
    ok(await evalJs("!!document.getElementById('btnRefreshHealth') && !!document.getElementById('healthList')"), '设置弹窗提供来源健康度看板');
    ok(await evalJs("!!document.getElementById('btnScanDupes') && !!document.getElementById('dupeList')"), '设置弹窗提供重复频道扫描');

    // 未启用口令时，登录弹窗不应出现
    ok(await evalJs("!document.getElementById('dlgLogin').open"), '未启用口令时不弹出登录框');

    // 订阅令牌控制：分组详情里应有控制按钮
    const grpDetail = await evalJs("(()=>{const g=document.querySelector('#groupList .group');return g?1:0})()");
    ok(await evalJs("!!document.getElementById('btnGroups')"), '顶栏有分组订阅入口');
    await evalJs("document.getElementById('btnGroups').click()");
    await sleep(500);
    // 主动选中第一个分组（不依赖前面测试的残留选中态）
    await evalJs("(()=>{const b=document.querySelector('#groupList .group-item .btn');if(b){b.click();return 1}return 0})()");
    await sleep(500);
    const hasTokenCtl = await evalJs("document.getElementById('groupDetail') && document.getElementById('groupDetail').textContent.includes('订阅令牌控制')");
    ok(hasTokenCtl, '分组详情提供订阅令牌控制面板');
    const tokenCtlBtns = await evalJs("document.getElementById('groupDetail') ? document.getElementById('groupDetail').textContent : ''");
    ok(tokenCtlBtns.includes('撤销令牌') && tokenCtlBtns.includes('重新生成令牌') && tokenCtlBtns.includes('设置过期') && tokenCtlBtns.includes('设置次数上限'), '令牌控制含撤销/重新生成/过期/限次按钮');
    // 订阅模式：全代理 / 直连原生 / 混合
    const modeUi = await evalJs("(()=>{const s=document.querySelector('#groupDetail .sub-mode-sel');return s?Array.from(s.options).map(o=>o.value):[]})()");
    ok(modeUi.join(',') === 'proxy,direct,hybrid', '分组详情提供三种订阅模式（' + modeUi.join('/') + '）');
    await evalJs("(()=>{const s=document.querySelector('#groupDetail .sub-mode-sel');const b=Array.from(document.querySelectorAll('#groupDetail .btn')).find(x=>x.textContent==='保存订阅模式');if(s&&b){s.value='hybrid';b.click();return 1}return 0})()");
    await sleep(500);
    ok(await evalJs("document.querySelector('#groupDetail .sub-mode-sel') && document.querySelector('#groupDetail .sub-mode-sel').value === 'hybrid'"), '订阅模式可保存并即时生效');
    // 分组订阅内分类：按分类展示成员、可筛选、可调整分类、可一键自动分类
    const catUi = await evalJs("({secs:document.querySelectorAll('#groupDetail .member-cat').length,titles:Array.from(document.querySelectorAll('#groupDetail .member-cat-title')).map(x=>x.textContent),sels:document.querySelectorAll('#groupDetail .member-cat-sel').length,filter:!!document.querySelector('#groupDetail .group-cat-filter'),auto:document.getElementById('groupDetail').textContent.includes('按名称自动分类')})");
    ok(catUi.secs > 0 && catUi.sels > 0, '分组详情按分类展示成员且每条可调整分类');
    ok(catUi.filter && catUi.auto, '分组详情提供分类筛选与按名称自动分类按钮');
    ok(catUi.titles.some((t) => /央视频道|卫视频道|其他频道/.test(t)), '分类标题为央视/卫视/其他（' + catUi.titles.join('、') + '）');
    // 切换分类筛选，验证成员列表按分类过滤
    const filterOk = await evalJs("(()=>{const s=document.querySelector('#groupDetail .group-cat-filter');if(!s||s.options.length<2)return false;const v=s.options[1].value;s.value=v;s.dispatchEvent(new Event('change'));const rows=document.querySelectorAll('#groupDetail .group-members .member-row').length;const shown=document.querySelectorAll('#groupDetail .member-cat-title').length;return shown<=1 && v.length>0})()");
    ok(filterOk, '分类筛选只显示所选分类的成员');
    // 多选移出分组 + 「移出所有」按钮
    await evalJs("(()=>{const s=document.querySelector('#groupDetail .group-cat-filter');s.value='';s.dispatchEvent(new Event('change'));return 1})()");
    await sleep(300);
    const beforeMembers = await evalJs("document.querySelectorAll('#groupDetail .group-members .member-row').length");
    ok(await evalJs("document.querySelectorAll('#groupDetail .member-pick').length > 0 && document.getElementById('groupDetail').textContent.includes('移出所选')"),
      '分组详情成员支持多选移出');
    ok(await evalJs("Array.from(document.querySelectorAll('#groupDetail .btn')).some(b=>b.textContent==='移出所有')"),
      '「全选显示项」已调整为「移出所有」按钮');
    await evalJs("(()=>{Array.from(document.querySelectorAll('#groupDetail .member-pick')).slice(0,2).forEach(b=>{b.checked=true;b.dispatchEvent(new Event('change'))});return 1})()");
    await sleep(200);
    await evalJs("(()=>{const b=Array.from(document.querySelectorAll('#groupDetail .btn')).find(x=>x.textContent.startsWith('移出所选'));if(b)b.click();return 1})()");
    await sleep(300);
    ok(await evalJs("document.getElementById('dlgAsk').open"), '多选移出前弹确认框');
    await evalJs("document.getElementById('askOk').click();1");
    await sleep(600);
    const afterMembers = await evalJs("document.querySelectorAll('#groupDetail .group-members .member-row').length");
    ok(afterMembers < beforeMembers, '多选移出后成员减少（' + beforeMembers + ' → ' + afterMembers + '）');
    // 同名地址去重：自动扫描组内重名频道，集中人工确认每组保留哪一条
    await evalJs("(async()=>{const g=(await (await fetch('/api/groups')).json()).data.find(x=>x.name==='E2E单地址组');const extra='ZZ去重测试：https://e2e-dedup.example.com/a.m3u8\\nZZ去重测试：https://e2e-dedup.example.com/b.m3u8';await fetch('/api/import',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({text:extra})});const m1=(await (await fetch('/api/channels?q='+encodeURIComponent(" + JSON.stringify(multiName) + ")+'&pageSize=10')).json()).data.items;const m2=(await (await fetch('/api/channels?q='+encodeURIComponent('ZZ去重测试')+'&pageSize=10')).json()).data.items;await fetch('/api/groups/members',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({groupId:g.id,channelIds:m1.concat(m2).map(x=>x.id)})});return 1})()");
    await sleep(600);
    await evalJs("(()=>{const r=Array.from(document.querySelectorAll('#groupList .group-item')).find(x=>x.textContent.includes('E2E单地址组'));const b=r&&r.querySelector('.btn');if(b)b.click();return 1})()");
    await sleep(500);
    const grpBtn = await evalJs("(Array.from(document.querySelectorAll('#groupDetail .btn')).find(x=>x.textContent.startsWith('同名去重'))||{}).textContent||''");
    ok(grpBtn.includes('同名去重（2组）'), '成员列表顶部自动显示「同名去重（2组）」（' + grpBtn + '）');
    ok(await evalJs("!Array.from(document.querySelectorAll('#groupDetail .group-members .member-row .btn')).some(b=>b.textContent.includes('同名去重'))"),
      '重复频道行旁边不再显示「同名去重」按钮');
    await evalJs("(()=>{const b=Array.from(document.querySelectorAll('#groupDetail .btn')).find(x=>x.textContent.startsWith('同名去重'));if(b)b.click();return 1})()");
    await sleep(300);
    const dedupUi = await evalJs("({open:document.getElementById('dlgDedup').open,groups:document.querySelectorAll('#dedupList .dedup-group').length,radios:document.querySelectorAll('#dedupList .dedup-pick').length,ok:document.getElementById('dedupOk').textContent})");
    ok(dedupUi.open && dedupUi.groups === 2 && dedupUi.radios === 4 && dedupUi.ok.includes('2'),
      '去重弹窗自动列出全部重名组并由人工逐组选择保留（' + dedupUi.ok + '）');
    await evalJs("document.getElementById('dedupCancel').click();1");
    await sleep(300);
    ok(await evalJs("document.querySelectorAll('#groupDetail .group-members .member-row').length === 4"), '取消同名去重不会移出任何地址');
    await evalJs("(()=>{const b=Array.from(document.querySelectorAll('#groupDetail .btn')).find(x=>x.textContent.startsWith('同名去重'));if(b)b.click();return 1})()");
    await sleep(300);
    const keepIds = await evalJs("(()=>Array.from(document.querySelectorAll('#dedupList .dedup-group')).map(g=>{const r=g.querySelectorAll('input.dedup-pick');r[1].checked=true;return r[1].value}))()");
    await evalJs("document.getElementById('dedupOk').click();1");
    await sleep(600);
    const leftRows = await evalJs("Array.from(document.querySelectorAll('#groupDetail .member-pick')).map(x=>x.dataset.channelId)");
    ok(leftRows.length === 2 && keepIds.every((k) => leftRows.includes(k)), '同名去重按组仅保留人工选中的地址');
    // 移出所有：一键清空该分组
    await evalJs("(()=>{const b=Array.from(document.querySelectorAll('#groupDetail .btn')).find(x=>x.textContent==='移出所有');if(b)b.click();return 1})()");
    await sleep(300);
    ok(await evalJs("document.getElementById('dlgAsk').open"), '「移出所有」移出前弹确认框');
    await evalJs("document.getElementById('askOk').click();1");
    await sleep(600);
    ok(await evalJs("document.querySelectorAll('#groupDetail .group-members .member-row').length === 0"), '「移出所有」一次性移出该分组全部成员');
    // 分组订阅按名称自然排序（CCTV1/2/10、A/B/C）
    await evalJs("(async()=>{const ns=['CCTV10','CCTV2','CCTV1','CCC排序','AAA排序','BBB排序'];const t=ns.map((n,i)=>n+'：https://e2e-sort.example.com/'+i+'.m3u8').join('\\n');await fetch('/api/import',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({text:t})});const ids=[];for(const n of ns){const j=await (await fetch('/api/channels?q='+encodeURIComponent(n)+'&pageSize=30')).json();const it=j.data.items.find(x=>x.name===n);if(it)ids.push(it.id)}const g=await (await fetch('/api/groups',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({name:'E2E排序组'})})).json();await fetch('/api/groups/members',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({groupId:g.data.id,channelIds:ids})});return 1})()");
    await sleep(600);
    await evalJs("document.getElementById('dlgGroups').close();document.getElementById('btnGroups').click();1");
    await sleep(600);
    await evalJs("(()=>{const r=Array.from(document.querySelectorAll('#groupList .group-item')).find(x=>x.textContent.includes('E2E排序组'));const b=r&&r.querySelector('.btn');if(b)b.click();return 1})()");
    await sleep(600);
    const sortOrder = await evalJs("Array.from(document.querySelectorAll('#groupDetail .group-members .member-name')).map(x=>x.textContent)");
    ok(JSON.stringify(sortOrder) === JSON.stringify(['AAA排序', 'BBB排序', 'CCC排序', 'CCTV1', 'CCTV2', 'CCTV10']),
      '分组详情成员按名称自然排序（' + sortOrder.join(' → ') + '）');
    await evalJs("(()=>{const rows=Array.from(document.querySelectorAll('#groupList .group-item')).filter(e=>e.textContent.includes('E2E排序组'));const d=rows[0]&&Array.from(rows[0].querySelectorAll('.btn')).find(b=>b.textContent==='删除');if(d){d.click();return 1}return 0})()");
    await sleep(300);
    await evalJs("if(document.getElementById('dlgAsk').open)document.getElementById('askOk').click();1");
    await sleep(400);
    // 清理测试分组（确认弹窗需点确定）
    await evalJs("(()=>{const rows=Array.from(document.querySelectorAll('#groupList .group-item')).filter(e=>e.textContent.includes('E2E测试组'));const d=rows[0]&&Array.from(rows[0].querySelectorAll('.btn')).find(b=>b.textContent==='删除');if(d){d.click();return 1}return 0})()");
    await sleep(300);
    await evalJs("if(document.getElementById('dlgAsk').open)document.getElementById('askOk').click();1");
    await sleep(400);
    await evalJs("document.getElementById('dlgGroups').close()");
    await sleep(200);

    // 来源健康度：直接调用接口验证数据可用
    const healthOk = await evalJs("fetch('/api/source-health').then(r=>r.json()).then(j=>Array.isArray(j.data))");
    ok(healthOk, '来源健康度接口返回数组');

    // 重复频道扫描
    const dupeOk = await evalJs("fetch('/api/channels/duplicates').then(r=>r.json()).then(j=>Array.isArray(j.data))");
    ok(dupeOk, '重复频道扫描接口返回数组');

    // 频道行“加入分组”按钮
    const atgBtn = await evalJs("Array.from(document.querySelectorAll('.item .actions .btn[data-admin-only]')).some(b=>/加入分组|已加入/.test(b.textContent))");
    ok(atgBtn, '频道行有“加入分组”按钮');
    await evalJs("(()=>{const b=Array.from(document.querySelectorAll('.item .actions .btn[data-admin-only]')).find(x=>/加入分组|已加入/.test(x.textContent));if(b){b.click();return 1}return 0})()");
    await sleep(500);
    ok(await evalJs("document.getElementById('dlgAddToGroup').open"), '点击后加入分组弹窗打开');
    ok(await evalJs("document.getElementById('atgChannel').textContent.includes('仅作用于该条地址')"), '弹窗说明仅作用于该条地址');
    ok(await evalJs("!!document.getElementById('atgChannel').querySelector('.atg-addr')"), '弹窗显示具体地址');
    await evalJs("document.getElementById('dlgAddToGroup').close()");

    // 细化到某条频道地址：详情地址行有独立「加入分组」按钮，且应用后提示不随弹窗消失
    await evalJs("(()=>{const b=Array.from(document.querySelectorAll('.item .actions .btn')).find(x=>x.textContent==='详情');if(b){b.click();return 1}return 0})()");
    await sleep(600);
    const addrAtg = await evalJs("Array.from(document.querySelectorAll('.detail-addr .btn[data-admin-only]')).filter(b=>/加入分组|已加入/.test(b.textContent)).length");
    ok(addrAtg > 0, '详情地址行每条地址有独立「加入分组」按钮（' + addrAtg + ' 条）');
    await evalJs("(()=>{const b=Array.from(document.querySelectorAll('.detail-addr .btn[data-admin-only]')).find(x=>/加入分组|已加入/.test(x.textContent));if(b){b.click();return 1}return 0})()");
    await sleep(500);
    const addrShown = await evalJs("(()=>{const el=document.getElementById('atgChannel').querySelector('.atg-addr');return el && el.textContent.length>0})()");
    ok(addrShown, '单地址加入分组弹窗显示该条具体地址');
    // 先建一个分组以便勾选
    await evalJs("document.getElementById('atgNewName').value='E2E单地址组';document.getElementById('atgNewBtn').click()");
    await sleep(600);
    const hasCheck = await evalJs("document.querySelectorAll('#atgList input[type=checkbox]').length>0");
    ok(hasCheck, '加入分组弹窗有分组可勾选');
    await evalJs("(()=>{const c=Array.from(document.querySelectorAll('#atgList input[type=checkbox]')).find(x=>!x.checked);if(c)c.checked=true;document.getElementById('atgApply').click();return 1})()");
    await sleep(900);
    const toastVisible = await evalJs("(()=>{const t=document.getElementById('toast');return !document.getElementById('dlgAddToGroup').open && t.parentElement===document.body && t.style.opacity==='1' && t.textContent.includes('分组')})()");
    ok(toastVisible, '应用后弹窗关闭且成功提示仍可见（不随弹窗隐去）');
    // 加入分组后频道行按钮文案自动切换 + 已分组标签 + 详情地址行高亮
    const joinedLabel = await evalJs("(Array.from(document.querySelectorAll('.item .actions .btn[data-admin-only]')).find(b=>/已加入/.test(b.textContent))||{}).textContent||''");
    ok(/^已加入/.test(joinedLabel), '加入后按钮自动切换为「已加入…」（' + joinedLabel + '）');
    ok(await evalJs("document.querySelectorAll('.item .meta-line .tag.in-group').length>0"), '频道行显示已分组标签');
    await evalJs("(()=>{const row=Array.from(document.querySelectorAll('.item')).find(r=>Array.from(r.querySelectorAll('.actions .btn')).some(b=>/已加入/.test(b.textContent)));const b=row&&Array.from(row.querySelectorAll('.actions .btn')).find(x=>x.textContent==='详情');if(b){b.click();return 1}return 0})()");
    await sleep(1400);
    ok(await evalJs("document.querySelectorAll('.detail-addr.in-group .addr-group-tag').length>0"), '详情地址行高亮已加入分组的地址并显示分组名');
    const retryStat = await evalJs("(()=>{const rows=Array.from(document.querySelectorAll('.detail-addr'));return {total:rows.length,bad:rows.filter(r=>{const q=r.querySelector('.addr-quality'),b=r.querySelector('.retry-quality');return !q||!b||(q.classList.contains('has-quality')&&!b.hidden)}).length}})()");
    ok(retryStat.total > 0 && retryStat.bad === 0, '画质未知显示重试按钮、已获取画质不显示（' + JSON.stringify(retryStat) + '）');
    // 收起详情，恢复列表初始状态供后续用例
    await evalJs("(()=>{const b=Array.from(document.querySelectorAll('.item .actions .btn')).find(x=>x.textContent==='收起');if(b)b.click();return 1})()");
    await sleep(200);

    /* ---------- 频道详情 / 同名聚合 / 回到顶部 / 页面内确认 ---------- */
    console.log('\n── 详情 / 聚合 / 回到顶部 / 确认弹窗 ──');
    // 每个频道行有“详情”按钮，点击展开详情区
    const hasDetailBtn = await evalJs("Array.from(document.querySelectorAll('.item .actions .btn')).some(b=>b.textContent==='详情')");
    ok(hasDetailBtn, '频道行有“详情”按钮');
    await evalJs("(()=>{const b=Array.from(document.querySelectorAll('.item .actions .btn')).find(x=>x.textContent==='详情');b.click();return 1})()");
    await sleep(250);
    ok(await evalJs("!!document.querySelector('.item .item-detail')"), '点击详情后展开详情区域');
    ok(await evalJs("!!document.querySelector('.item .detail-addrs .detail-addr')"), '详情区显示地址列表');
    // 逐条地址画质/分辨率：每条地址行都有独立的画质标签，并经批量接口探测完成
    await sleep(1200);
    const qCount = await evalJs("document.querySelectorAll('.item .detail-addrs .detail-addr .addr-quality').length");
    const addrCount = await evalJs("document.querySelectorAll('.item .detail-addrs .detail-addr').length");
    ok(qCount === addrCount && qCount > 0, '每条地址行都有独立画质标签（' + qCount + '/' + addrCount + '）');
    const qTexts = await evalJs("Array.from(document.querySelectorAll('.item .detail-addrs .detail-addr .addr-quality')).map(e=>e.textContent)");
    ok(qTexts.every((t) => t && t !== '探测中…'), '画质标签已完成探测（' + qTexts.join(' / ') + '）');
    // 收起
    await evalJs("(()=>{const b=Array.from(document.querySelectorAll('.item .actions .btn')).find(x=>x.textContent==='收起');if(b)b.click();return 1})()");
    await sleep(150);
    ok(await evalJs("!document.querySelector('.item .item-detail')"), '再次点击可收起详情');
    // 回到顶部按钮存在（滚动阈值逻辑由 CSS 类控制，这里验证元素与点击）
    ok(await evalJs("!!document.getElementById('btnBackTop')"), '页面有“回到顶部”按钮');
    await evalJs("document.getElementById('btnBackTop').click()");
    // 页面内确认弹窗：清空来源按钮点击后应打开 dlgAsk 而非浏览器 confirm
    await evalJs("document.getElementById('btnSources').click()");
    await sleep(300);
    await evalJs("(()=>{const rows=Array.from(document.querySelectorAll('#sourceList .source'));const r=rows[0];const b=Array.from(r.querySelectorAll('.btn')).find(x=>x.textContent==='清空');b.click();return 1})()");
    await sleep(250);
    ok(await evalJs("document.getElementById('dlgAsk').open && document.getElementById('askTitle').textContent==='清空来源'"), '清空走页面内确认弹窗');
    // 点取消应关闭且不执行
    await evalJs("document.getElementById('askCancel').click()");
    await sleep(150);
    ok(await evalJs("!document.getElementById('dlgAsk').open"), '确认弹窗取消可关闭');
    await evalJs("document.getElementById('dlgSources').close()");

    /* ---------- 8. 来源筛选 / 来源分组联动 ---------- */
    console.log('\n── 来源筛选 / 来源分组联动 ──');
    await waitFor("document.querySelectorAll('#fSource option').length > 1", 8000, '来源下拉已加载');
    const srcOpts = await evalJs("Array.from(document.querySelectorAll('#fSource option')).map(o=>o.value)");
    ok(srcOpts.indexOf('iptv-cn') >= 0, '来源下拉含 iptv-cn');
    // 选中来源：分组下拉应解除禁用并填充分组
    await evalJs("var s=document.getElementById('fSource');s.value='iptv-cn';s.dispatchEvent(new Event('change'))");
    await waitFor("document.getElementById('fSourceGroup').disabled === false && document.querySelectorAll('#fSourceGroup option').length > 1", 10000, '分组下拉已加载');
    const grpOpts = await evalJs("Array.from(document.querySelectorAll('#fSourceGroup option')).map(o=>o.value).filter(Boolean)");
    ok(grpOpts.length > 0, '选中来源后分组下拉出现 ' + grpOpts.length + ' 个分组');
    await sleep(400);
    // 未选具体分组时，按来源分组分段呈现
    const groupHeads = await evalJs("document.querySelectorAll('#list .group-head').length");
    ok(groupHeads > 0, '选中来源后按分组分段呈现（' + groupHeads + ' 个分组标题）');
    // 选一个具体分组，结果应收敛且条目显示该分组
    const pickGroup = grpOpts[0];
    await evalJs("var g=document.getElementById('fSourceGroup');g.value=" + JSON.stringify(pickGroup) + ";g.dispatchEvent(new Event('change'))");
    await sleep(500);
    const subAfter = await evalJs("document.getElementById('subStatus').textContent");
    const totalGroup = Number((subAfter.match(/共 (\d+) 条/) || [])[1] || -1);
    ok(totalGroup > 0, '来源+分组筛选有结果：' + pickGroup + ' ' + totalGroup + ' 条');
    const metaHasGroup = await evalJs("document.getElementById('list').textContent.includes(" + JSON.stringify(pickGroup) + ")");
    ok(metaHasGroup, '列表条目展示来源自带分组名');
    // 复位筛选，避免影响后续移动端检查
    await evalJs("var s=document.getElementById('fSource');s.value='';s.dispatchEvent(new Event('change'))");
    await sleep(400);
    // 新增来源后，「数据来源」下拉应即时出现该来源（无需刷新网页）
    await evalJs("document.getElementById('btnSources').click()");
    await sleep(300);
    ok(await evalJs("!!document.getElementById('asProxy') && !!document.getElementById('asUa') && !document.getElementById('asKey')"), '来源编辑弹窗提供专用代理与 UA 输入框，无内部标识 key');
    await evalJs("document.getElementById('btnAddSourceOpen').click()");
    await sleep(300);
    await evalJs("document.getElementById('asName').value='E2E新来源';document.getElementById('asType').value='m3u';document.getElementById('asUrl').value='https://e2e.example.com/list.m3u';document.getElementById('btnAddSource').click()");
    await waitFor("Array.from(document.querySelectorAll('#fSource option')).some(o=>o.textContent==='E2E新来源')", 8000, '新增来源后下拉刷新');
    const srcOpt = await evalJs("(()=>{const o=Array.from(document.querySelectorAll('#fSource option')).find(x=>x.textContent==='E2E新来源');return o?o.value:''})()");
    ok(srcOpt.startsWith('src_'), '新增来源由服务端自动生成内部标识，下拉即时出现（' + srcOpt + '）');
    // 停用来源后，首页「数据来源」下拉不再显示该来源；重新启用后恢复（走真实 UI 按钮，触发下拉同步）
    const toggleSource = async (wantText) => evalJs("(function(){const rows=Array.from(document.querySelectorAll('#sourceList .source'));const r=rows.find(x=>x.textContent.includes('E2E新来源'));if(!r)return false;const b=Array.from(r.querySelectorAll('.btn')).find(x=>x.textContent==='" + wantText + "');if(!b)return false;b.click();return true})()");
    await toggleSource('停用');
    await sleep(500);
    const offHidden = await evalJs("!Array.from(document.querySelectorAll('#fSource option')).some(o=>o.textContent==='E2E新来源')");
    ok(offHidden, '停用来源后「数据来源」下拉不再显示该来源');
    await toggleSource('启用');
    await sleep(500);
    const onBack = await evalJs("Array.from(document.querySelectorAll('#fSource option')).some(o=>o.textContent==='E2E新来源')");
    ok(onBack, '重新启用后「数据来源」下拉恢复显示该来源');
    await evalJs("document.getElementById('dlgSources').close()");

    /* ---------- 8. 移动端 ---------- */
    console.log('\n── 移动端 ──');
    await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
    await sleep(600);
    const overflow = await evalJs("document.documentElement.scrollWidth - window.innerWidth");
    ok(overflow <= 1, '移动端无横向溢出（' + overflow + '）');
    const shot = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
    const shotPath = path.join(os.tmpdir(), 'livesrc-mobile.png');
    fs.writeFileSync(shotPath, Buffer.from(shot.data, 'base64'));

    /* ---------- 9. 运行时异常 ---------- */
    console.log('\n── 运行时异常 ──');
    ok(exceptions.length === 0, '无未捕获异常' + (exceptions.length ? '：' + exceptions.slice(0, 2).join(' | ') : ''));
    const realErrors = consoleErrors.filter((e) => !/favicon|net::ERR|Failed to load resource/i.test(e));
    ok(realErrors.length === 0, '无意外控制台错误' + (realErrors.length ? '：' + realErrors.slice(0, 2).join(' | ') : ''));
    console.log('    截图：' + shotPath);

  } finally {
    try { ws.close(); } catch (e) {}
    chrome.kill('SIGKILL');
    server.kill('SIGTERM');
    await sleep(400);
    console.log('\n══════════════════════════════════');
    console.log(`通过 ${pass} 项，失败 ${fail} 项`);
    process.exitCode = fail ? 1 : 0;
  }
}

main().catch((e) => { console.error(e.stack); process.exit(1); });
