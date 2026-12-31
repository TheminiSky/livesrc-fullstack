'use strict';
/* 冒烟测试：启动服务 → 验证关键端点 → 关闭。零依赖。 */
const { spawn } = require('child_process');
const path = require('path');
const ROOT = path.resolve(__dirname, '..');
const PORT = process.env.SMOKE_PORT || '8793';
const BASE = `http://127.0.0.1:${PORT}`;

let pass = 0, fail = 0;
function ok(cond, name, extra) {
  if (cond) { pass++; console.log('  ✓ ' + name); }
  else { fail++; console.log('  ✗ ' + name + (extra ? ' → ' + extra : '')); }
}
async function req(p, opts) {
  const res = await fetch(BASE + p, opts);
  let body; try { body = await res.json(); } catch (e) { body = null; }
  return { status: res.status, body };
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  // 测试库每次从零开始，避免上次运行残留导致假失败
  const fs = require('fs');
  const dbFile = path.join(ROOT, 'data', 'smoke.db');
  ['', '-wal', '-shm'].forEach((suf) => { try { fs.unlinkSync(dbFile + suf); } catch (e) {} });
  // 设置与会话同样每次重置（否则上次运行设置的口令会导致后续断言全败）
  ['smoke.settings.json', 'smoke.sessions.json'].forEach((f) => {
    try { fs.unlinkSync(path.join(ROOT, 'data', f)); } catch (e) {}
  });
  const child = spawn(process.execPath, ['--experimental-sqlite', path.join(ROOT, 'server', 'index.js')], {
    cwd: ROOT,
    env: { ...process.env, PORT, HOST: '127.0.0.1', AUTO_FETCH: 'false', FETCH_ON_START: 'false', DB_PATH: path.join(ROOT, 'data', 'smoke.db') },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let serverLog = '';
  child.stdout.on('data', (d) => { serverLog += d.toString(); });
  child.stderr.on('data', (d) => { serverLog += d.toString(); });

  try {
    let up = false;
    for (let i = 0; i < 30; i++) {
      await sleep(200);
      try { const r = await req('/api/health'); if (r.status === 200) { up = true; break; } } catch (e) {}
    }
    ok(up, '服务启动并通过健康检查', up ? '' : serverLog.slice(-300));
    if (!up) throw new Error('服务未启动');

    console.log('\n── 基础端点 ──');
    let r = await req('/api/ready');
    ok(r.status === 200 && r.body.data.ready === true, '/api/ready 返回 ready');
    r = await req('/api/stats');
    ok(r.status === 200 && typeof r.body.data.total === 'number', '/api/stats 返回统计');
    r = await req('/api/sources');
    ok(r.status === 200 && r.body.data.length === 0, '默认不预置任何来源（' + (r.body.data ? r.body.data.length : 0) + ' 个）');
    // 创建测试来源供后续用例使用（不写入生产镜像）
    for (const s of [
      { key: 'iptv-cn', name: '测试中国大陆频道', type: 'm3u', url: 'https://iptv-org.github.io/iptv/countries/cn.m3u', enabled: true },
      { key: 'iptv-mo', name: '测试中国澳门频道', type: 'm3u', url: 'https://iptv-org.github.io/iptv/countries/mo.m3u', enabled: false }
    ]) {
      r = await req('/api/sources', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(s) });
      ok(r.status === 200, '添加测试来源 ' + s.key);
    }

    console.log('\n── 自动归集（真实源 cn.m3u）──');
    r = await req('/api/fetch', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ keys: ['iptv-cn'] }) });
    ok(r.status === 200 && r.body.data.results[0].ok, '归集 cn.m3u 成功');
    const added = (r.body.data.results[0] || {}).added || 0;
    ok(added > 100, '入库 ' + added + ' 条频道');
    r = await req('/api/stats');
    ok(r.body.data.total > 100, '数据库总数 > 100（' + r.body.data.total + '）');
    ok(Object.keys(r.body.data.cnGroups || {}).length >= 3, '国内分组已生成（央视/卫视/地方台）');

    console.log('\n── 查询与筛选 ──');
    r = await req('/api/channels?q=CCTV&pageSize=3');
    ok(r.status === 200 && r.body.data.total > 0, '搜索 CCTV 有结果（' + r.body.data.total + '）');
    ok(r.body.data.items.length <= 3, '分页 pageSize 生效');
    r = await req('/api/channels?' + new URLSearchParams({ country: 'CN', group: '央视', pageSize: '5' }));
    ok(r.body.data.total > 0 && r.body.data.items.every((x) => x.cnGroup === '央视'), '国内分组筛选准确');
    r = await req('/api/channels?q=不存在的频道XYZ');
    ok(r.body.data.total === 0, '无结果时返回空列表');

    console.log('\n── 按来源筛选 / 来源自带分组 ──');
    // core 层：group-title 原文按来源归属保存，中文分组不被归一改写
    const C = require('../server/lib/core.js');
    const dict = C.buildDict([], [], []);
    const itVB = C.buildItem({ name: '测试卫视', url: 'https://vb.example.com/1.m3u8', category: '卫视频道' }, { key: 'vbskycn', name: 'vbskycn' }, dict);
    ok(JSON.stringify(itVB.sourceGroups) === JSON.stringify({ vbskycn: ['卫视频道'] }), 'buildItem 保存来源分组原文（中文未被翻译）');
    const itMerged = C.mergeItem(itVB, C.buildItem({ name: '测试卫视2', url: 'https://vb.example.com/2.m3u8', category: '央视频道' }, { key: 'vbskycn', name: 'vbskycn' }, dict), dict);
    ok(itMerged.sourceGroups.vbskycn.length === 2, '同来源分组合并为 2 个', JSON.stringify(itMerged.sourceGroups));
    ok(C.haystack(itVB).indexOf('卫视频道') >= 0, '来源分组可被搜索命中');
    // API：来源分组清单
    r = await req('/api/source-groups?source=iptv-cn');
    ok(r.status === 200 && r.body.data.groups.length > 0, '来源分组接口返回 iptv-cn 的分组（' + (r.body.data.groups ? r.body.data.groups.length : 0) + ' 个）');
    const firstGroup = r.body.data.groups[0].name;
    // API：按来源筛选
    r = await req('/api/channels?' + new URLSearchParams({ source: 'iptv-cn', pageSize: '3' }));
    ok(r.status === 200 && r.body.data.total > 0 && r.body.data.items.every((x) => (x.sources || []).indexOf('iptv-cn') >= 0), '按来源筛选结果均属于 iptv-cn');
    // API：来源 + 分组组合筛选
    r = await req('/api/channels?' + new URLSearchParams({ source: 'iptv-cn', sourceGroup: firstGroup, pageSize: '3' }));
    ok(r.status === 200 && r.body.data.total > 0 && r.body.data.items.every((x) => C.groupsOfSource(x, 'iptv-cn').indexOf(firstGroup) >= 0), '来源+分组组合筛选准确（' + firstGroup + '）');
    // 未指定来源时 sourceGroup 不应报错
    r = await req('/api/channels?' + new URLSearchParams({ sourceGroup: firstGroup, pageSize: '2' }));
    ok(r.status === 200, '仅分组筛选（不限来源）返回 200');

    console.log('\n── 手动导入 ──');
    const before = (await req('/api/stats')).body.data.total;
    r = await req('/api/import', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: '测试频道：https://smoke.example.com/a.m3u8\n截图 https://smoke.example.com/x.png 忽略' })
    });
    ok(r.status === 200 && r.body.data.added === 1, '混杂文本导入 1 条（排除图片）');
    const after = (await req('/api/stats')).body.data.total;
    ok(after === before + 1, '导入后总数 +1');

    console.log('\n── 检测范围 / 进度状态 ──');
    r = await req('/api/fetch-status');
    ok(r.status === 200 && 'progress' in r.body.data, 'fetch-status 暴露 progress 字段');
    r = await req('/api/probe-status');
    ok(r.status === 200 && 'progress' in r.body.data && r.body.data.running === false, 'probe-status 可用且初始未运行');
    // scope=group：按当前筛选（q 限定到刚导入的 1 条）检测
    r = await req('/api/probe-scope?' + new URLSearchParams({ q: 'smoke.example.com' }), {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ scope: 'group' })
    });
    ok(r.status === 200 && r.body.data.total === 1 && r.body.data.checked === 1, '检测本分组按筛选命中 1 条');
    ok(typeof r.body.data.blocked === 'number' && typeof r.body.data.ok === 'number', '检测本分组返回状态统计');
    // scope=source：按来源检测
    r = await req('/api/probe-scope', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ scope: 'source', source: 'manual-import', q: 'smoke.example.com' })
    });
    // scope=source 按设计忽略其它筛选，命中该来源全部频道
    const srcTotal = (await req('/api/channels?' + new URLSearchParams({ source: 'manual-import', pageSize: '1' }))).body.data.total;
    ok(r.status === 200 && r.body.data.scope === 'source' && r.body.data.total === srcTotal && srcTotal >= 1,
      '检测本来源按来源命中全部（' + r.body.data.total + ' 条）');
    // scope=source 未给来源应报错
    r = await req('/api/probe-scope', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ scope: 'source' })
    });
    ok(r.status === 400, '检测本来源未选来源返回 400');
    // 成人内容始终隐藏（无绕过参数）
    r = await req('/api/channels?pageSize=5');
    ok(r.body.data.items.every((x) => !x.isNsfw), '默认列表不含成人内容');

    console.log('\n── 收藏与删除 ──');
    r = await req('/api/channels?q=smoke.example.com&pageSize=1');
    const id = r.body.data.items[0].id;
    ok(!!id, '定位到导入的频道 ID');
    r = await req('/api/channels/' + encodeURIComponent(id), { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ favorite: true }) });
    ok(r.body.data.favorite === true, '收藏成功');
    r = await req('/api/fetch-status');
    ok(r.status === 200 && r.body.data.autoFetch === false, 'fetch-status 反映配置');
    r = await req('/api/channels/' + encodeURIComponent(id), { method: 'DELETE' });
    ok(r.status === 200, '删除频道成功');

    console.log('\n── 来源管理（可编辑 / 可删除 / 无授权确认）──');
    // 新增来源无需 licenseConfirm
    r = await req('/api/sources', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ key: 'smoke-custom', name: '冒烟自定义', type: 'm3u', url: 'https://smoke.example.com/list.m3u', enabled: true })
    });
    ok(r.status === 200 && r.body.data.key === 'smoke-custom', '新增来源无需授权确认字段');
    // 不传 key 时服务端自动生成唯一内部标识（前端界面已不再要求填写 key）
    r = await req('/api/sources', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: '自动标识A', type: 'm3u', url: 'https://smoke.example.com/auto-a.m3u', enabled: true })
    });
    const autoKeyA = r.status === 200 ? r.body.data.key : '';
    r = await req('/api/sources', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: '自动标识B', type: 'm3u', url: 'https://smoke.example.com/auto-b.m3u', enabled: true })
    });
    const autoKeyB = r.status === 200 ? r.body.data.key : '';
    ok(/^src_[0-9a-f]{12}$/.test(autoKeyA) && /^src_[0-9a-f]{12}$/.test(autoKeyB) && autoKeyA !== autoKeyB,
      '新增来源不传 key 时自动生成唯一内部标识');
    if (autoKeyA) await req('/api/sources/' + autoKeyA, { method: 'DELETE' });
    if (autoKeyB) await req('/api/sources/' + autoKeyB, { method: 'DELETE' });
    // 编辑来源
    r = await req('/api/sources/smoke-custom', {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: '冒烟改名', enabled: false })
    });
    ok(r.status === 200 && r.body.data.name === '冒烟改名' && r.body.data.enabled === false, '来源可编辑（名称/启用状态）');
    // 删除来源
    r = await req('/api/sources/iptv-mo', { method: 'DELETE' });
    ok(r.status === 200, '来源 iptv-mo 可删除');
    r = await req('/api/sources');
    ok(!r.body.data.some((s) => s.key === 'iptv-mo'), '删除后列表不再出现');
    // 再次查询触发 ensureSeed，确认不会复活
    r = await req('/api/stats');
    r = await req('/api/sources');
    ok(!r.body.data.some((s) => s.key === 'iptv-mo'), 'ensureSeed 不会把已删除的来源加回');
    // txt 类型来源可添加
    r = await req('/api/sources', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ key: 'smoke-txt', name: '冒烟TXT', type: 'txt', url: 'https://smoke.example.com/list.txt', enabled: true })
    });
    ok(r.status === 200 && r.body.data.type === 'txt', '可添加 txt 类型来源');
    await req('/api/sources/smoke-txt', { method: 'DELETE' });
    // 启用/停用切换（PATCH enabled 往返）
    r = await req('/api/sources/smoke-custom', {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: true })
    });
    ok(r.status === 200 && r.body.data.enabled === true, '来源可重新启用');
    // 清理自定义来源
    await req('/api/sources/smoke-custom', { method: 'DELETE' });

    console.log('\n── 单来源更新 / 自定义分组与订阅 ──');
    // 单来源更新：POST /api/fetch { keys:[...] } 只返回该来源（iptv-cn 未被前面的删除测试移除）
    r = await req('/api/fetch', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ keys: ['iptv-cn'] }) });
    ok(r.status === 200 && (r.body.data.results || []).length === 1 && r.body.data.results[0].key === 'iptv-cn', '单来源更新只处理指定来源');
    // 建组
    r = await req('/api/groups', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'SMOKE组' }) });
    ok(r.status === 200 && r.body.data.token && r.body.data.id, '新建分组返回 id 与 token');
    const grp = r.body.data;
    // 取一个频道加入
    const chId = (await req('/api/channels?page=1&pageSize=1')).body.data.items[0].id;
    r = await req('/api/groups/members', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ groupId: grp.id, channelIds: [chId] }) });
    ok(r.status === 200 && r.body.data.added === 1, '加入成员成功');
    r = await req('/api/groups/' + encodeURIComponent(grp.id));
    ok(r.status === 200 && r.body.data.members.length === 1, '分组详情返回成员');
    ok(!!r.body.data.members[0].name && r.body.data.members[0].name !== r.body.data.members[0].channel_id,
      '分组详情成员带频道名（不依赖当前页缓存）');
    r = await req('/api/groups/of-channel?channelId=' + encodeURIComponent(chId));
    ok(r.status === 200 && r.body.data.indexOf(grp.id) >= 0, 'of-channel 返回该频道所在分组');
    // 组内分类：默认自动归类、可手动调整、members-map 归属映射、订阅 group-title 使用分类
    r = await req('/api/groups/' + encodeURIComponent(grp.id));
    const defCatVal = r.body.data.members[0].category;
    ok(['央视频道', '卫视频道', '其他频道'].indexOf(defCatVal) >= 0, '加入成员时自动分配组内分类（' + defCatVal + '）');
    r = await req('/api/groups/members-map');
    ok(r.status === 200 && Array.isArray(r.body.data[chId]) && r.body.data[chId][0].id === grp.id && r.body.data[chId][0].category === defCatVal,
      'members-map 返回频道所属分组与分类（供频道页高亮）');
    r = await req('/api/groups/' + encodeURIComponent(grp.id) + '/members/category', {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ channelId: chId, category: '自定义分类A' })
    });
    ok(r.status === 200 && r.body.data.members[0].category === '自定义分类A', '手动修改组内成员分类');
    const catSub = await fetch(BASE + '/sub/' + grp.token + '?format=m3u');
    const catSubBody = await catSub.text();
    ok(catSubBody.includes('group-title="自定义分类A"'), 'M3U 订阅 group-title 使用组内分类');
    r = await req('/api/groups/' + encodeURIComponent(grp.id) + '/members/category', {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ channelId: 'nonexistent', category: 'X' })
    });
    ok(r.status === 404, '修改不在组内的成员分类返回 404');
    r = await req('/api/groups/' + encodeURIComponent(grp.id) + '/members/auto-classify', { method: 'POST' });
    ok(r.status === 200 && r.body.data.updated >= 1 && ['央视频道', '卫视频道', '其他频道'].indexOf(r.body.data.group.members[0].category) >= 0,
      '一键按名称自动分类生效');
    // 订阅 m3u
    let subRes = await fetch(BASE + '/sub/' + grp.token + '?format=m3u');
    let subBody = await subRes.text();
    ok(subRes.status === 200 && /^#EXTM3U/.test(subBody) && subBody.includes('/api/stream?u='), 'M3U 订阅输出含 EXTINF 与代理地址');
    ok(subBody.includes('x-tvg-url="') && subBody.includes('/epg/' + grp.token + '.xml"'), '分组 M3U 头部 x-tvg-url 指向分组聚合 EPG');
    ok(!subBody.includes('tvg-id="' + chId + '"'), '分组 M3U tvg-id 不再使用内部哈希 ID');
    const epgXmlRes = await fetch(BASE + '/epg/' + grp.token + '.xml');
    const epgXmlBody = await epgXmlRes.text();
    ok(epgXmlRes.status === 200 && epgXmlBody.startsWith('<?xml') && epgXmlBody.includes('<channel id="') && epgXmlBody.trim().endsWith('</tv>'),
      '分组聚合 EPG /epg/<token>.xml 输出有效 XMLTV');
    const badEpgRes = await fetch(BASE + '/epg/badtoken.xml');
    ok(badEpgRes.status === 404, '无效令牌的聚合 EPG 返回 404');
    subRes = await fetch(BASE + '/sub/' + grp.token + '?format=txt');
    subBody = await subRes.text();
    const txtFirst = subBody.trim().split('\n')[0];
    const txtName = txtFirst.slice(0, txtFirst.indexOf(','));
    const txtAddr = txtFirst.slice(txtFirst.indexOf(',') + 1);
    ok(subRes.status === 200 && txtName.length > 0 && txtAddr.includes('/api/stream?u='),
      'TXT 订阅输出「频道名,地址」（' + txtName + '）');
    ok(txtName === (await req('/api/groups/' + encodeURIComponent(grp.id))).body.data.members[0].name,
      'TXT 订阅频道名与分组详情一致');
    // 订阅模式：proxy / direct / hybrid + 特殊 UA 处理（如肥羊 qqlive）
    let grpMembersForSub = (await req('/api/groups/' + encodeURIComponent(grp.id))).body.data.members;
    const blockOf = (body, id) => {
      const m = grpMembersForSub.find((x) => x.channel_id === id || x.id === id);
      const nm = String((m && m.name) || '').replace(/"/g, "'");
      const arr = body.split('\n');
      const i = arr.findIndex((l) => l.startsWith('#EXTINF') && l.indexOf('tvg-name="' + nm + '"') >= 0);
      return i < 0 ? '' : arr.slice(i, i + 3).join('\n');
    };
    r = await req('/api/groups/' + encodeURIComponent(grp.id), { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ subscriptionMode: 'invalid' }) });
    ok(r.status === 400, '非法订阅模式返回 400');
    await req('/api/channels', { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ids: [chId], patch: { userAgent: 'TestUA/1.0' } }) });
    r = await req('/api/groups/' + encodeURIComponent(grp.id), { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ subscriptionMode: 'direct' }) });
    ok(r.status === 200 && r.body.data.subscription_mode === 'direct', '切换分组为直连模式');
    subRes = await fetch(BASE + '/sub/' + grp.token + '?format=m3u');
    subBody = await subRes.text();
    ok(blockOf(subBody, chId).includes('#EXTVLCOPT:http-user-agent=TestUA/1.0') && !subBody.includes('/api/stream?u='),
      '直连模式输出原生地址并用 #EXTVLCOPT 携带 UA');
    subRes = await fetch(BASE + '/sub/' + grp.token + '?format=txt');
    subBody = await subRes.text();
    ok(!subBody.includes('/api/stream?u=') && subBody.trim().split('\n')[0].includes(','), '直连模式 TXT 输出原生地址且带频道名');
    // 加入无 UA 频道，验证混合模式
    await req('/api/import', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: '无UA频道：https://smoke.example.com/plain.m3u8' }) });
    const plainId = (await req('/api/channels?q=' + encodeURIComponent('无UA频道') + '&pageSize=1')).body.data.items[0].id;
    await req('/api/groups/members', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ groupId: grp.id, channelIds: [plainId] }) });
    grpMembersForSub = (await req('/api/groups/' + encodeURIComponent(grp.id))).body.data.members;
    r = await req('/api/groups/' + encodeURIComponent(grp.id), { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ subscriptionMode: 'hybrid' }) });
    ok(r.status === 200 && r.body.data.subscription_mode === 'hybrid', '切换分组为混合模式');
    subRes = await fetch(BASE + '/sub/' + grp.token + '?format=m3u');
    subBody = await subRes.text();
    ok(blockOf(subBody, chId).includes('/api/stream?u=') && decodeURIComponent(blockOf(subBody, chId)).includes('ua=TestUA/1.0'),
      '混合模式中有 UA 的频道仍走代理并带 UA');
    ok(blockOf(subBody, plainId).includes('https://smoke.example.com/plain.m3u8') && !blockOf(subBody, plainId).includes('/api/stream?u='),
      '混合模式中无 UA 的频道直连原生地址');
    subRes = await fetch(BASE + '/sub/badtoken?format=m3u');
    ok(subRes.status === 404, '无效订阅令牌返回 404');
    // 分组订阅按名称自然排序：CCTV1 < CCTV2 < CCTV10，A < B < C
    const sortNames = ['CCTV10', 'CCTV2', 'A频道', 'CCTV1', 'C频道', 'B频道'];
    r = await req('/api/import', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: sortNames.map((n, i) => n + '：https://sort.example.com/' + i + '.m3u8').join('\n') })
    });
    const sortIds = [];
    for (const n of sortNames) {
      const found = (await req('/api/channels?q=' + encodeURIComponent(n) + '&pageSize=30')).body.data.items;
      const hit = found.find((x) => x.name === n);
      if (hit) sortIds.push(hit.id);
    }
    r = await req('/api/groups', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'SMOKE排序组' }) });
    const sgrp = r.body.data;
    await req('/api/groups/members', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ groupId: sgrp.id, channelIds: sortIds }) });
    const expectNames = ['A频道', 'B频道', 'C频道', 'CCTV1', 'CCTV2', 'CCTV10'];
    const expectIdx = [2, 5, 4, 3, 1, 0];
    r = await req('/api/groups/' + encodeURIComponent(sgrp.id));
    ok(r.status === 200 && JSON.stringify(r.body.data.members.map((m) => m.name)) === JSON.stringify(expectNames),
      '分组详情成员按名称自然排序（' + r.body.data.members.map((m) => m.name).join(' → ') + '）');
    const sortM3u = await (await fetch(BASE + '/sub/' + sgrp.token + '?format=m3u')).text();
    const m3uNames = sortM3u.split('\n').filter((l) => l.startsWith('#EXTINF')).map((l) => (l.match(/tvg-name="([^"]+)"/) || [])[1]);
    ok(JSON.stringify(m3uNames) === JSON.stringify(expectNames), '分组 M3U 订阅按名称自然排序（' + m3uNames.join(' → ') + '）');
    const sortTxt = (await (await fetch(BASE + '/sub/' + sgrp.token + '?format=txt')).text()).trim().split('\n');
    ok(sortTxt.length === expectIdx.length && sortTxt.every((u, i) => u.startsWith(expectNames[i] + ',') && u.includes(expectIdx[i] + '.m3u8')),
      '分组 TXT 订阅按名称自然排序');
    await req('/api/groups/' + encodeURIComponent(sgrp.id), { method: 'DELETE' });
    // 移出 + 删除
    await req('/api/groups/members', { method: 'DELETE', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ groupId: grp.id, channelIds: [chId] }) });
    r = await req('/api/groups/' + encodeURIComponent(grp.id), { method: 'DELETE' });
    ok(r.status === 200, '删除分组成功');

    console.log('\n── 端口设置接口 ──');
    r = await req('/api/config/port', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ port: 0 }) });
    ok(r.status === 400, '非法端口返回 400');
    r = await req('/api/config/port', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ port: Number(process.env.SMOKE_PORT || 8793) }) });
    ok(r.status === 200 && r.body.data.changed === false, '相同端口返回 changed=false（不触发切换）');

    console.log('\n── 错误处理 ──');
    r = await req('/api/channels/nonexistent-id');
    ok(r.status === 404 && r.body.error.code === 'NOT_FOUND', '不存在的频道返回 404 规范错误');
    r = await req('/api/import', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: '' }) });
    ok(r.status === 400, '空导入返回 400');
    r = await req('/api/no-such-endpoint');
    ok(r.status === 404, '未知接口返回 404');

    console.log('\n── 静态资源 ──');
    r = await fetch(BASE + '/');
    ok(r.status === 200 && (await r.text()).includes('直播源归集'), '首页 HTML 可访问');
    r = await fetch(BASE + '/app.js');
    ok(r.status === 200, '前端脚本可访问');

    console.log('\n── H.265 编码探测与流代理安全 ──');
    const stream = require(path.join(ROOT, 'server', 'stream'));
    function tsPacket(pid, pusi, payload) {
      const b = Buffer.alloc(188);
      b[0] = 0x47; b[1] = (pusi ? 0x40 : 0) | ((pid >> 8) & 0x1f); b[2] = pid & 0xff; b[3] = 0x10;
      payload.copy(b, 4); return b;
    }
    function synthTs(videoType) {
      const pat = Buffer.alloc(17);
      pat[0] = 0; pat[2] = 0xb0; pat[3] = 13; pat[5] = 0xc1;
      pat[10] = 1; pat[11] = 0x10; // program 1 → PMT PID 0x1000
      const pmt = Buffer.alloc(26);
      pmt[0] = 0; pmt[1] = 2; pmt[2] = 0xb0; pmt[3] = 18; pmt[5] = 0xc1;
      pmt[9] = 0xe0; // PCR PID
      pmt[13] = videoType; // 视频 stream_type
      pmt[14] = 0xe1; pmt[15] = 0x2c; pmt[16] = 0xf0;
      pmt[18] = 0x0f; pmt[19] = 0xe1; pmt[20] = 0x2e; pmt[21] = 0xf0; // AAC 音频
      return Buffer.concat([tsPacket(0, true, pat), tsPacket(0x1000, true, pmt), ts(0x1000, false, Buffer.alloc(184))]);
      function ts(pid, pusi, payload) { return tsPacket(pid, pusi, payload); }
    }
    ok(stream.parseTsVideoCodec(synthTs(0x24)) === 'hevc', 'PMT 解析：0x24 识别为 H.265/HEVC');
    ok(stream.parseTsVideoCodec(synthTs(0x1b)) === 'h264', 'PMT 解析：0x1B 识别为 H.264');
    ok(stream.parseTsVideoCodec(Buffer.alloc(64)) === 'unknown', '空数据返回 unknown');
    ok(stream.rewritePlaylist('#EXTM3U\nseg1.ts\nseg2.ts', 'http://cdn.example.com/live/a.m3u8', false)
      .includes('/api/stream?u='), 'm3u8 分片改写为同源代理地址');
    ok(stream.rewritePlaylist('#EXTM3U\nseg.ts', 'http://cdn.example.com/a.m3u8', true)
      .includes('transcode=1'), '转码标记写入分片代理地址');
    let safe = true;
    try { stream.assertSafeUrl('http://169.254.169.254/latest/meta-data/'); safe = false; } catch (e) {}
    ok(safe, '云元数据地址被拒绝');
    r = await req('/api/stream-info?u=' + encodeURIComponent('http://servicefailure.example/na.m3u8'));
    ok(r.status === 200 && r.body && r.body.data && 'videoCodec' in r.body.data, 'stream-info 端点正常返回');

    // channel-info：用本地临时 server 提供一个 master m3u8，验证分辨率解析
    const http = require('http');
    const m3u8Server = http.createServer((req, res) => {
      if (req.url && req.url.indexOf('missing.ts') >= 0) {
        res.writeHead(404); res.end('not found'); return;
      }
      if (req.url && req.url.indexOf('raw.ts') >= 0) {
        // 裸 TS 单播流（rtp 源形态）：直接含 H.264 SPS，无 m3u8 清单
        res.writeHead(200, { 'Content-Type': 'video/mp2t' });
        res.end(Buffer.concat([Buffer.from('47000010000000010000000167', 'hex'), Buffer.from('000000016764001eacd940a03db01100000300010000030032', 'hex')]));
        return;
      }
      if (req.url && req.url.indexOf('redir.m3u8') >= 0) {
        res.writeHead(302, { Location: '/real/list.m3u8' }); return res.end();
      }
      if (req.url && req.url.indexOf('/real/list.m3u8') >= 0) {
        res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl' });
        return res.end('#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXTINF:4\nseg.ts\n');
      }
      if (req.url && req.url.indexOf('ua-only') >= 0) {
        if (req.headers['user-agent'] !== 'MyCustomUA/1.0') { res.writeHead(403); return res.end('UA required'); }
        res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl' });
        return res.end('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=8000000,RESOLUTION=1920x1080,CODECS="avc1.640028"\nhigh.m3u8\n');
      }
      if (req.url && req.url.indexOf('seg.ts') >= 0) {
        // 含 H.264 SPS 的最小分片（640x480，含防竞争字节 00 00 03）
        res.writeHead(200, { 'Content-Type': 'video/mp2t' });
        res.end(Buffer.from('000000016764001eacd940a03db01100000300010000030032', 'hex'));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl' });
      const body = req.url && req.url.indexOf('empty') >= 0
        ? '#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXTINF:4\nmissing.ts\n'
        : (req.url && req.url.indexOf('single') >= 0
          ? '#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXTINF:4\nseg.ts\n'
          : (req.url && req.url.indexOf('sd') >= 0
          ? '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=2000000,RESOLUTION=1280x720,CODECS="avc1.4d401f"\nlow.m3u8\n'
            : '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=8000000,RESOLUTION=1920x1080,CODECS="avc1.640028"\nhigh.m3u8\n'));
      res.end(body);
    });
    await new Promise((resolve) => m3u8Server.listen(8942, '127.0.0.1', resolve));
    r = await req('/api/channel-info?u=' + encodeURIComponent('http://127.0.0.1:8942/master.m3u8') + '&name=' + encodeURIComponent('测试频道'));
    ok(r.status === 200 && r.body.data.resolution === '1920x1080' && r.body.data.quality === '1080p', 'channel-info 解析 RESOLUTION 得到 1080p');
    // 按地址为维度批量探测：不同地址返回各自画质，且保持顺序
    r = await req('/api/channel-info/batch', {
      method: 'POST',
      body: JSON.stringify({ items: [
        { url: 'http://127.0.0.1:8942/master.m3u8', name: '测试A' },
        { url: 'http://127.0.0.1:8942/sd.m3u8', name: '测试B' }
      ] })
    });
    const bi = r.body && r.body.data;
    ok(r.status === 200 && Array.isArray(bi) && bi.length === 2, 'channel-info/batch 返回逐条地址结果');
    ok(bi && bi[0].quality === '1080p' && bi[1].quality === '720p', '批量探测按地址维度区分画质（1080p / 720p）');
    r = await req('/api/channel-info/batch', { method: 'POST', body: JSON.stringify({ items: [] }) });
    ok(r.status === 400, 'channel-info/batch 拒绝空列表');
    // 单码率流：清单无 RESOLUTION，从分片 SPS 解析出分辨率
    r = await req('/api/channel-info?u=' + encodeURIComponent('http://127.0.0.1:8942/single.m3u8') + '&name=' + encodeURIComponent('单码率测试'));
    ok(r.status === 200 && r.body.data.resolution === '640x480' && r.body.data.quality === '480p', '单码率流从分片 SPS 解析出 640x480/480p');
    ok(String(r.body.data.note).indexOf('SPS') >= 0, '标注分辨率来自 SPS 解析');
    // 裸 TS 流（rtp 源形态）：无 m3u8 清单，直接从响应流解析 SPS
    r = await req('/api/channel-info?u=' + encodeURIComponent('http://127.0.0.1:8942/raw.ts') + '&name=' + encodeURIComponent('组播测试'));
    ok(r.status === 200 && r.body.data.resolution === '640x480' && r.body.data.quality === '480p', '裸 TS 流（rtp 源）直接解析出 640x480/480p');
    // 画质未知时的手动重试：默认命中缓存，refresh=1 绕过缓存重新探测
    const emptyInfoUrl = encodeURIComponent('http://127.0.0.1:8942/empty.m3u8');
    r = await req('/api/channel-info?u=' + emptyInfoUrl + '&name=' + encodeURIComponent('无画质词'));
    ok(r.status === 200 && !r.body.data.quality && !r.body.data.resolution, '首次探测画质未知并写入缓存');
    r = await req('/api/channel-info?u=' + emptyInfoUrl + '&name=' + encodeURIComponent('安徽卫视高清'));
    ok(r.status === 200 && !r.body.data.quality, '相同地址重复请求命中缓存，不二次探测');
    r = await req('/api/channel-info?u=' + emptyInfoUrl + '&name=' + encodeURIComponent('安徽卫视高清') + '&refresh=1');
    ok(r.status === 200 && r.body.data.quality === '720p', 'refresh=1 绕过缓存重新探测出 720p');
    // 名称后缀兜底（中文与数字）
    r = await req('/api/channel-info?u=' + encodeURIComponent('http://127.0.0.1:8942/empty.m3u8') + '&name=' + encodeURIComponent('安徽卫视高清'));
    ok(r.status === 200 && r.body.data.quality === '720p', '名称含「高清」时兜底 720p');
    // SPS 解析单测：H.264/H.265 3/4 字节 start code + fMP4 avcC
    const S = require('../server/sps');
    const h264Sps = Buffer.from('6764001eacd940a03db01100000300010000030032', 'hex');
    ok(S.parseResolution(Buffer.concat([Buffer.from([0, 0, 0, 1]), h264Sps])).width === 640, 'H.264 SPS 解析 640x480');
    const avcC = Buffer.concat([Buffer.from('avcC'), Buffer.from([1, 0x64, 0, 0x1e, 0xff, 0xe1, 0, 0x15]), h264Sps]);
    ok(S.parseResolution(avcC).height === 480, 'fMP4 avcC 内嵌 SPS 解析');
    let bs = '';
    const bu = (v, n) => { bs += v.toString(2).padStart(n, '0'); };
    const bue = (v) => { const x = v + 1, L = Math.floor(Math.log2(x)) + 1; bs += '0'.repeat(L - 1) + x.toString(2).padStart(L, '0'); };
    bu(0, 4); bu(0, 3); bu(1, 1); bu(0, 2); bu(0, 1); bu(1, 5); bu(0, 32); bu(0, 4); bu(0, 44); bu(93, 8);
    bue(0); bue(1); bue(1920); bue(1080); bu(0, 1);
    bs += '0'.repeat((8 - bs.length % 8) % 8);
    const hevcNal = Buffer.concat([Buffer.from([0x42, 0x01]), Buffer.from(bs.match(/.{8}/g).map((x) => parseInt(x, 2)))]);
    const hevcRes = S.parseResolution(Buffer.concat([Buffer.from([0, 0, 0, 1]), hevcNal]));
    ok(hevcRes && hevcRes.width === 1920 && hevcRes.height === 1080 && hevcRes.codec === 'hevc', 'H.265 SPS 解析 1920x1080');

    console.log('\n── 播放 User-Agent ──');
    const UA = 'MyCustomUA/1.0';
    const uaUrl = 'http://127.0.0.1:8942/ua-only.m3u8';
    const PXMOD = require('../server/proxy');
    ok(PXMOD.sanitizeUA('A\r\nX: evil') === '', 'UA 边界校验拒绝换行防头注入');
    r = await req('/api/stream?u=' + encodeURIComponent(uaUrl));
    ok(r.status === 403, '未提供 UA 时源站拒绝（403）');
    const uaStream = await fetch(BASE + '/api/stream?u=' + encodeURIComponent(uaUrl) + '&ua=' + encodeURIComponent(UA));
    const uaBody = await uaStream.text();
    ok(uaStream.status === 200 && uaBody.includes('&ua=' + encodeURIComponent(UA)), '流代理使用指定 UA 且分片地址透传 ua');
    r = await req('/api/channel-info?u=' + encodeURIComponent(uaUrl) + '&name=' + encodeURIComponent('UA测试') + '&ua=' + encodeURIComponent(UA));
    ok(r.status === 200 && r.body.data.quality === '1080p', '画质探测使用指定 UA');
    r = await req('/api/settings', { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ playback: { userAgent: UA } }) });
    ok(r.status === 200 && r.body.data.playback.userAgent === UA, '保存全局默认 UA');
    const uaStream2 = await fetch(BASE + '/api/stream?u=' + encodeURIComponent(uaUrl));
    ok(uaStream2.status === 200, '未显式传 ua 时应用全局默认 UA');
    await req('/api/settings', { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ playback: { userAgent: '' } }) });
    r = await req('/api/sources', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ key: 'ua-src', name: 'UA来源', type: 'm3u', url: uaUrl, ua: UA, enabled: true }) });
    ok(r.status === 200 && r.body.data.ua === UA, '来源可设置所需 UA');
    r = await req('/api/fetch', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ keys: ['ua-src'] }) });
    ok(r.status === 200 && r.body.data.results[0].ok, '来源抓取使用来源级 UA');
    await req('/api/sources/ua-src', { method: 'DELETE' });
    // 302 重定向后 m3u8 相对分片必须基于最终 URL 解析
    const rr = await fetch(BASE + '/api/stream?u=' + encodeURIComponent('http://127.0.0.1:8942/redir.m3u8'));
    const rbody = decodeURIComponent(await rr.text());
    ok(rr.status === 200 && rbody.includes('http://127.0.0.1:8942/real/seg.ts'),
      '302 重定向后相对分片基于最终 URL 解析');
    m3u8Server.close();

    console.log('\n── 停用禁更 / 清空来源 / 关键词自动分组 ──');
    const CORE = require('../server/lib/core');
    // 关键词分组纯函数
    ok(CORE.autoGroupName('CCTV-5 体育') === '央视频道'
      && CORE.autoGroupName('CGTN 纪录') === '央视频道'
      && CORE.autoGroupName('央视一套') === '央视频道', '关键词：CCTV/CGTN/央视 → 央视频道');
    ok(CORE.autoGroupName('湖南卫视') === '卫视频道'
      && CORE.autoGroupName('浙江卫视') === '卫视频道', '关键词：卫视 → 卫视频道');
    ok(CORE.autoGroupName('BBC World') === '其他频道', '其余频道 → 其他频道');
    const autoItems = [{ name: 'CCTV-1', sourceGroups: {} }, { name: '湖南卫视', sourceGroups: {} }, { name: '本地台', sourceGroups: {} }];
    const autoR = CORE.ensureAutoGroups(autoItems, 'auto-key');
    ok(autoR.applied && autoR.counts['央视频道'] === 1 && autoR.counts['卫视频道'] === 1 && autoR.counts['其他频道'] === 1,
      '无分组来源自动分为央视频道/卫视频道/其他频道 3 组');
    const keepItems = [{ name: 'CCTV-1', sourceGroups: { k: ['新闻'] } }, { name: '湖南卫视', sourceGroups: {} }];
    ok(CORE.ensureAutoGroups(keepItems, 'k').applied === false, '已有有效分组的来源不被自动分组覆盖');
    const placeholderItems = [{ name: 'CCTV-1', sourceGroups: { k: ['全部分组'] } }];
    ok(CORE.ensureAutoGroups(placeholderItems, 'k').applied === true, '仅“全部分组”占位视为无分组，触发自动分组');
    // 单一来源级大分组（如“广东广州组播 广东电信”）等同无分组，触发自动分组
    const bulkItems = [
      { name: 'CCTV-1', sourceGroups: { '广东广州': ['广东广州组播 广东电信'] } },
      { name: '湖南卫视', sourceGroups: { '广东广州': ['广东广州组播 广东电信'] } },
      { name: '本地台', sourceGroups: { '广东广州': ['广东广州组播 广东电信'] } }
    ];
    const bulkR = CORE.ensureAutoGroups(bulkItems, '广东广州', '广东广州组播 广东电信');
    ok(bulkR.applied && bulkR.counts['央视频道'] === 1 && bulkR.counts['卫视频道'] === 1 && bulkR.counts['其他频道'] === 1,
      '单一来源级大分组自动划分为央视/卫视/其他');
    ok(CORE.ensureAutoGroups([{ name: 'CCTV-1', sourceGroups: { k: ['体育'] } }], 'k').applied === false,
      '单一内容分类分组（如“体育”）不被误判为大分组');
    r = await req('/api/sources/nonexistent/regroup', { method: 'POST', body: JSON.stringify({}) });
    ok(r.status === 404, '重新分组：来源不存在返回 404', JSON.stringify(r));

    // 停用来源不可单源更新（iptv-cn 存在且当前启用）
    r = await req('/api/sources/iptv-cn', { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ enabled: false }) });
    ok(r.status === 200 && r.body.data.enabled === false, '可停用来源 iptv-cn');
    r = await req('/api/fetch', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ keys: ['iptv-cn'] }) });
    ok(r.status === 400 && /停用/.test(r.body.error.message), '停用来源无法单源更新（返回 400 提示）');
    r = await req('/api/sources/iptv-cn', { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ enabled: true }) });
    ok(r.status === 200 && r.body.data.enabled === true, '可重新启用来源 iptv-cn');

    // 清空来源：把 manual-import 的频道加入分组，清空后频道与分组成员都应消失
    r = await req('/api/import', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: '清空测试频道：https://smoke.example.com/clr.m3u8' }) });
    const clrId = (await req('/api/channels?q=' + encodeURIComponent('清空测试频道'))).body.data.items[0].id;
    const g2 = await req('/api/groups', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'CLR组' }) });
    await req('/api/groups/members', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ groupId: g2.body.data.id, channelIds: [clrId] }) });
    ok((await req('/api/groups/' + g2.body.data.id)).body.data.members.length === 1, '清空前频道已在分组中');
    r = await req('/api/sources/manual-import/channels', { method: 'DELETE' });
    ok(r.status === 200 && r.body.data.removed >= 1, '清空来源返回删除条数');
    ok((await req('/api/channels?q=' + encodeURIComponent('清空测试频道'))).body.data.total === 0, '清空后该来源频道已删除');
    ok((await req('/api/groups/' + g2.body.data.id)).body.data.members.length === 0, '清空后分组成员级联移除');
    await req('/api/groups/' + g2.body.data.id, { method: 'DELETE' });

    console.log('\n── 新功能：设置 / EPG / 备份恢复 / 线路测速 / 订阅增强 ──');
    // 设置读写
    r = await req('/api/settings');
    ok(r.status === 200 && r.body.data.epg && r.body.data.autoProbe, '设置接口返回 EPG 与定时检测配置');
    r = await req('/api/settings', { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ autoProbe: { enabled: true, intervalMin: 30, scope: 'ok' } }) });
    ok(r.status === 200 && r.body.data.autoProbe.enabled === true && r.body.data.autoProbe.intervalMin === 30, '设置可更新定时检测配置');
    // 恢复默认，避免污染测试后状态
    await req('/api/settings', { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ autoProbe: { enabled: false, intervalMin: 720, scope: 'all' } }) });

    // EPG：纯解析函数验证（零网络）
    const EPG = require('../server/epg');
    const xmltv = '<?xml version="1.0"?><tv>' +
      '<channel id="CCTV1"><display-name>央视一套</display-name></channel>' +
      '<programme start="20261221190000 +0800" stop="20261221193000 +0800" channel="CCTV1"><title>新闻联播</title></programme>' +
      '</tv>';
    const parsed = EPG.parseXmltv(xmltv);
    ok(parsed.programmes.size === 1 && parsed.programmes.get('CCTV1')[0].title === '新闻联播', 'EPG 解析 XMLTV 频道与节目');
    ok(EPG.parseTvTime('20261221190000 +0800') === Date.UTC(2026, 11, 21, 11, 0, 0), 'EPG 时间解析含时区偏移');
    r = await req('/api/epg/status');
    ok(r.status === 200 && 'loaded' in r.body.data && 'channels' in r.body.data, 'EPG 状态接口正常');

    // 备份与恢复：下载备份 → 校验 → 恢复往返（测试库，独立端口）
    const bkRes = await fetch(BASE + '/api/backup');
    const bkBuf = Buffer.from(await bkRes.arrayBuffer());
    ok(bkRes.status === 200 && bkBuf.slice(0, 16).toString('utf8') === 'SQLite format 3\u0000', '备份接口返回合法 SQLite 文件');
    const bkB64 = bkBuf.toString('base64');
    r = await req('/api/backup/validate', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ base64: bkB64 }) });
    ok(r.status === 200 && r.body.data.channels >= 0 && 'groups' in r.body.data, '备份校验返回频道/分组统计');
    r = await req('/api/restore', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ base64: bkB64 }) });
    ok(r.status === 200 && r.body.data.ok === true && r.body.data.channels >= 0, '恢复备份往返成功');
    ok((await req('/api/health')).status === 200, '恢复后服务仍正常响应');

    // 线路测速：空列表与 SSRF 拦截
    r = await req('/api/speed', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ urls: [] }) });
    ok(r.status === 200 && r.body.data.results.length === 0, '线路测速空列表返回空结果');
    r = await req('/api/speed', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ urls: ['file:///C:/Windows/win.ini'] }) });
    ok(r.status === 200 && r.body.data.results[0].ok === false, '线路测速拒绝非 http 地址');

    // 订阅增强：txt 订阅地址走代理（相对 /api/stream）
    r = await req('/api/groups', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: '订阅增强组' }) });
    const subG = r.body.data;
    const subCh = (await req('/api/channels?q=' + encodeURIComponent('央视'))).body.data.items[0];
    if (subCh) {
      await req('/api/groups/members', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ groupId: subG.id, channelIds: [subCh.id] }) });
      const txtRes = await fetch(BASE + '/sub/' + subG.token + '?format=txt');
      const txtBody = await txtRes.text();
      ok(txtBody.includes('/api/stream?u='), 'txt 订阅地址经同源代理输出');
    } else {
      ok(true, 'txt 订阅增强（跳过：无可用频道）');
    }
    await req('/api/groups/' + subG.id, { method: 'DELETE' });

    console.log('\n── 定时检测接口 ──');
    r = await req('/api/probe-status');
    ok(r.status === 200 && 'running' in r.body.data, '检测状态接口正常');

    console.log('\n── 访问控制：管理口令 / 只读令牌 ──');
    r = await req('/api/auth/status');
    ok(r.status === 200 && 'required' in r.body.data, '鉴权状态接口正常');

    // 本机判定：回环、Docker 网桥网关视为本机，普通容器网段不视为本机
    const authMod = require('../server/auth');
    ok(authMod.isLocal('127.0.0.1') && authMod.isLocal('::1'), '回环地址视为本机');
    ok(authMod.isLocal('172.17.0.1') && authMod.isLocal('::ffff:172.17.0.1'), 'Docker 网桥网关视为本机');
    ok(!authMod.isLocal('172.17.0.2') && !authMod.isLocal('192.168.0.5'), '容器网段与局域网地址不视为本机');

    // 未启用口令时应全部放行
    r = await req('/api/sources');
    ok(r.status === 200, '未启用口令时管理接口可直接访问');

    // 设置口令（本机请求）
    r = await req('/api/auth/password', { method: 'POST', body: JSON.stringify({ password: 'smoke-test-123' }) });
    ok(r.status === 200, '可设置管理口令');

    // 设置后，未带凭证的请求应 401
    r = await req('/api/sources');
    ok(r.status === 401, '启用口令后未登录访问管理接口返回 401');

    // 错误口令
    r = await req('/api/auth/login', { method: 'POST', body: JSON.stringify({ password: 'wrong-password' }) });
    ok(r.status === 401, '错误口令登录返回 401');

    // 正确口令 → 拿到 Cookie
    const loginRes = await fetch(BASE + '/api/auth/login', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: 'smoke-test-123' })
    });
    const setCookie = (loginRes.headers.getSetCookie && loginRes.headers.getSetCookie()[0]) || '';
    const authCookie = setCookie.split(';')[0];
    ok(loginRes.status === 200 && authCookie.indexOf('ls_auth=') === 0, '正确口令登录下发会话 Cookie');

    // 带 Cookie 可访问管理接口
    r = await req('/api/sources', { headers: { Cookie: authCookie } });
    ok(r.status === 200, '携带会话 Cookie 后可访问管理接口');

    // 只读令牌：可读不可写
    r = await req('/api/auth/tokens', {
      method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: authCookie },
      body: JSON.stringify({ name: '冒烟只读' })
    });
    const readTok = r.body.data && r.body.data.token;
    ok(r.status === 200 && !!readTok, '可创建只读令牌');

    r = await req('/api/channels', { headers: { 'X-Read-Token': readTok } });
    ok(r.status === 200, '只读令牌可访问只读接口');

    r = await req('/api/groups', {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Read-Token': readTok },
      body: JSON.stringify({ name: '不应创建' })
    });
    ok(r.status === 403, '只读令牌访问写接口返回 403');

    // 关闭口令，恢复后续测试环境
    r = await req('/api/auth/password', { method: 'DELETE', headers: { Cookie: authCookie } });
    ok(r.status === 200, '可关闭管理口令');
    r = await req('/api/sources');
    ok(r.status === 200, '关闭口令后管理接口恢复放行');

    console.log('\n── 订阅令牌控制：撤销 / 过期 / 限次 ──');
    const tokG = await req('/api/groups', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: '令牌控制测试组' }) });
    const tokGid = tokG.body.data.id;
    const tokVal = tokG.body.data.token;
    const subUrl = BASE + '/sub/' + tokVal + '?format=m3u';

    let tokRes = await fetch(subUrl);
    ok(tokRes.status === 200, '订阅地址可正常拉取');

    // 设置最大拉取次数为 1，第二次应被拒
    r = await req('/api/groups/' + tokGid + '/token', { method: 'PATCH', body: JSON.stringify({ maxHits: 1 }) });
    ok(r.status === 200, '可设置订阅令牌最大拉取次数');
    tokRes = await fetch(subUrl);
    ok(tokRes.status === 403, '超出拉取次数后订阅返回 403');

    // 撤销
    r = await req('/api/groups/' + tokGid + '/token', { method: 'PATCH', body: JSON.stringify({ enabled: false }) });
    ok(r.status === 200, '可撤销订阅令牌');
    tokRes = await fetch(subUrl);
    ok(tokRes.status === 403, '撤销后订阅地址失效');

    // 重新生成令牌 → 旧令牌失效
    r = await req('/api/groups/' + tokGid + '/token', { method: 'PATCH', body: JSON.stringify({ enabled: true, regenerate: true }) });
    const newTok = r.body.data.token;
    ok(r.status === 200 && newTok && newTok !== tokVal, '可重新生成订阅令牌');
    tokRes = await fetch(BASE + '/sub/' + newTok + '?format=m3u');
    ok(tokRes.status === 200, '新令牌可正常拉取');
    tokRes = await fetch(subUrl);
    ok(tokRes.status === 404 || tokRes.status === 403, '重新生成后旧令牌立即失效');
    await req('/api/groups/' + tokGid, { method: 'DELETE' });

    console.log('\n── 同名近似频道：扫描与合并 ──');
    const CoreLib = require('../server/lib/core.js');
    ok(CoreLib.normalizeChannelName('湖南卫视 HD') === '湖南卫视', '频道名归一化剔除画质后缀');
    ok(CoreLib.sameChannelName('湖南卫视', '湖南卫视（高清）') === true, '括号内画质标注不影响同一判定');
    ok(CoreLib.sameChannelName('CCTV-1', 'CCTV-12') === false, '不同序号频道不被误判为同一');
    ok(CoreLib.sameChannelName('CCTV-1', 'CCTV1') === true, '连字符差异不影响同一判定');
    ok(CoreLib.sameChannelName('CGTN', 'CGTN阿语') === false, '不同语种频道不被误判为同一');
    ok(CoreLib.sameChannelName('CCTV4', 'CCTV4K') === false, '含 4K 的独立频道不被误判为同一');
    ok(CoreLib.sameChannelName('CCTV-8', 'CCTV-8 HD') === true, '带 HD 后缀的同台被正确识别');
    ok(CoreLib.normalizeChannelName('台湾') === '台湾', '地名中的"台"不被误删');

    // 导入一组近似重名的频道，验证扫描与合并
    await req('/api/import', {
      method: 'POST',
      body: JSON.stringify({ text: '湖南卫视,http://dup-a.example.com/1.m3u8\n湖南卫视 HD,http://dup-a.example.com/2.m3u8\nCCTV-9,http://dup-a.example.com/3.m3u8' })
    });
    r = await req('/api/channels/duplicates');
    ok(r.status === 200 && Array.isArray(r.body.data), '重复频道扫描接口正常');
    const dupClusters = r.body.data;
    const hunanCluster = dupClusters.find((c) => c.items.some((i) => i.name.indexOf('湖南卫视') === 0));
    ok(!!hunanCluster, '扫描出名称近似的重复簇');

    if (hunanCluster) {
      const mergeRes = await req('/api/channels/merge', { method: 'POST', body: JSON.stringify({ ids: hunanCluster.items.map((i) => i.id) }) });
      ok(mergeRes.status === 200 && mergeRes.body.data.removed > 0, '可合并重复频道');
      const after = await req('/api/channels?q=' + encodeURIComponent('湖南卫视'));
      ok(after.body.data.total === 1, '合并后只保留一条主条目');
      ok(after.body.data.items[0].altUrls.length >= 1, '合并后其余地址并入备用地址');
    }

    console.log('\n── 来源健康度看板 ──');
    r = await req('/api/source-health');
    ok(r.status === 200 && Array.isArray(r.body.data), '来源健康度接口正常');
    const healthRows = r.body.data;
    ok(healthRows.length > 0, '健康度返回各来源统计');
    const firstH = healthRows[0];
    ok('okRate' in firstH && 'total' in firstH && 'avgMs' in firstH, '健康度含可用率/频道数/平均延迟字段');

    console.log('\n── 组播转单播 ──');
    r = await req('/api/multicast/status');
    ok(r.status === 200 && 'activeSessions' in r.body.data, '组播状态接口正常');
    ok(r.body.data.iface.indexOf('auto') >= 0 || !!r.body.data.iface, '组播网卡配置可读');
    // 安全边界：非组播地址、非法协议、云元数据均拒绝
    for (const bad of ['udp://192.168.1.1:5146', 'http://239.77.0.91:5146', 'udp://224.0.0.1:5146', 'udp://169.254.169.254:5146']) {
      const br = await req('/api/multicast?u=' + encodeURIComponent(bad));
      ok(br.status === 400, '拒绝非法组播地址 ' + bad);
    }
    // 地址解析与 RTP 解包（纯函数）
    const mc = require('../server/multicast');
    const mcParsed = mc.parseMulticast('rtp://239.77.0.91:5146');
    ok(mcParsed.group === '239.77.0.91' && mcParsed.port === 5146 && mcParsed.rtp === true, '解析 rtp 组播地址');
    const rtpPkt = Buffer.alloc(12 + 188); rtpPkt[0] = 0x80; rtpPkt[1] = 33; rtpPkt[12] = 0x47;
    const ts = mc.extractTs(rtpPkt, true);
    ok(ts && ts.length === 188 && ts[0] === 0x47, '剥离 RTP 头得到 TS 包');
    const rawTs = Buffer.alloc(188); rawTs[0] = 0x47;
    ok(mc.extractTs(rawTs, false).length === 188, '裸 TS 透传');
    // 真实组播接收 → HTTP 单播 TS
    const dgram = require('dgram');
    const sender = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    await new Promise((resolve) => sender.bind(() => { sender.setMulticastLoopback(true); resolve(); }));
    const tsPkt = Buffer.alloc(188); tsPkt[0] = 0x47; tsPkt[1] = 0x40; tsPkt[2] = 0x11;
    const mcTimer = setInterval(() => sender.send(tsPkt, 5146, '239.77.0.91'), 100);
    let mcOk = false, mcStatus = 0, mcFirstByte = -1;
    try {
      const ac = new AbortController();
      const mr = await fetch(BASE + '/api/multicast?u=' + encodeURIComponent('udp://239.77.0.91:5146'), { signal: ac.signal });
      mcStatus = mr.status;
      if (mr.ok) {
        const chunk = await mr.body.getReader().read();
        mcFirstByte = Buffer.from(chunk.value || [])[0];
        mcOk = mcFirstByte === 0x47;
      }
      ac.abort();
    } catch (e) { /* 断开属正常 */ }
    clearInterval(mcTimer);
    try { sender.close(); } catch (e) {}
    ok(mcStatus === 200 && mcOk, 'UDP 组播转 HTTP 单播 TS 流（端到端）', 'HTTP ' + mcStatus + ' first=0x' + mcFirstByte.toString(16));

    console.log('\n── 网络代理配置 ──');
    const PX_AGENT_PORT = 8948, PX_TARGET_PORT = 8949;
    let proxyHits = 0;
    const pxTarget = http.createServer((req2, res) => {
      res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl' });
      res.end('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=8000000,RESOLUTION=1920x1080,CODECS="avc1.640028"\nhigh.m3u8\n');
    });
    await new Promise((resolve) => pxTarget.listen(PX_TARGET_PORT, '127.0.0.1', resolve));
    const pxAgent = http.createServer((req2, res) => {
      proxyHits++;
      const u = new URL(req2.url);
      const p = http.request({ host: u.hostname, port: u.port, path: u.pathname + u.search, method: req2.method, headers: req2.headers }, (up) => {
        res.writeHead(up.statusCode, up.headers); up.pipe(res);
      });
      p.on('error', (e) => { res.writeHead(502); res.end(e.message); });
      req2.pipe(p);
    });
    await new Promise((resolve) => pxAgent.listen(PX_AGENT_PORT, '127.0.0.1', resolve));
    const PX = 'http://127.0.0.1:' + PX_AGENT_PORT;
    const PXU = 'http://127.0.0.1:' + PX_TARGET_PORT + '/px.m3u8';
    const P = require('../server/proxy');
    ok(P.parseProxy(PX).port === PX_AGENT_PORT, '解析代理地址');
    ok((() => { try { P.parseProxy('socks5://127.0.0.1:1080'); return false; } catch (e) { return e.status === 400; } })(), '拒绝 SOCKS 代理并给出明确错误');
    ok(P.matchNoProxy('a.example.com', 80, '*.example.com') && !P.matchNoProxy('other.com', 80, '*.example.com'), 'NO_PROXY 通配符匹配');
    r = await req('/api/settings', { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ proxy: { enabled: true, url: 'socks5://127.0.0.1:1080' } }) });
    ok(r.status === 400, '设置接口拒绝非法代理协议');
    proxyHits = 0;
    r = await req('/api/settings', { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ proxy: { enabled: true, url: PX, noProxy: '' } }) });
    ok(r.status === 200 && r.body.data.proxy.enabled, '保存全局代理设置');
    r = await req('/api/channel-info?u=' + encodeURIComponent(PXU) + '&name=' + encodeURIComponent('代理测试'));
    ok(r.status === 200 && r.body.data.quality === '1080p' && proxyHits > 0, '服务端外网请求经全局代理成功（命中 ' + proxyHits + ' 次）');
    r = await req('/api/proxy/test', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ url: PX, target: PXU }) });
    ok(r.status === 200 && r.body.data.ok && r.body.data.via === '127.0.0.1:' + PX_AGENT_PORT, '代理连通性测试接口返回成功');
    r = await req('/api/sources', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ key: 'px-src', name: '代理来源', type: 'm3u', url: PXU, proxy: PX }) });
    ok(r.status === 200 && r.body.data.proxy === PX, '新建来源可指定专用代理');
    r = await req('/api/sources/px-src', { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ proxy: '' }) });
    ok(r.status === 200 && r.body.data.proxy === '', '清空来源专用代理');
    await req('/api/sources/px-src', { method: 'DELETE' });
    // 关闭全局代理，仅给来源配置专用代理，验证归集链路确实透传 proxy 字段
    await req('/api/settings', { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ proxy: { enabled: false, url: '', noProxy: '' } }) });
    proxyHits = 0;
    r = await req('/api/sources', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ key: 'px-fetch-src', name: '代理归集测试', type: 'm3u', url: PXU, proxy: PX, enabled: true }) });
    ok(r.status === 200, '创建仅带专用代理的测试来源');
    r = await req('/api/fetch', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ keys: ['px-fetch-src'] }) });
    ok(r.status === 200 && r.body.data.results[0].ok && proxyHits > 0, '归集时使用来源专用代理（命中 ' + proxyHits + ' 次）');
    await req('/api/sources/px-fetch-src', { method: 'DELETE' });
    pxAgent.close(); pxTarget.close();

  } catch (e) {
    fail++;
    console.log('\n测试异常: ' + e.stack);
  } finally {
    child.kill('SIGTERM');
    await sleep(300);
    console.log('\n══════════════════════════════════');
    console.log(`通过 ${pass} 项，失败 ${fail} 项`);
    process.exitCode = fail ? 1 : 0;
  }
})();
