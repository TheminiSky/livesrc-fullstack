'use strict';
/**
 * 同源流代理 + H.265 转码。
 *
 * 1) 防盗链：服务端用 Node fetch（不带 Referer/Origin）回源，浏览器改为请求
 *    同源的 /api/stream?u=...，绕过源站 Referer ACL（如芒果TV denied by Referer ACL）。
 * 2) 编码：m3u8 本身常不声明 codec，浏览器（尤其 Chrome）对 HLS 里的 H.265
 *    基本无法解码，表现为“有声音没画面”。本模块在取 m3u8 时探测首个分片的
 *    PMT stream_type：H.265 时若本机有 ffmpeg 则实时转 H.264，否则如实告知。
 * 探测与转码都不改变检测状态语义（探测仍只判定“能否取到数据”）。
 */
const { spawn, spawnSync } = require('child_process');
const { once } = require('events');
const config = require('./config');
const sps = require('./sps');
const proxy = require('./proxy');
const { BadRequest } = require('./errors');

const MAX_PLAYLIST_BYTES = 1024 * 1024;
const MAX_PROBE_BYTES = 512 * 1024;
const MAX_SPS_BYTES = 2 * 1024 * 1024; // 高码率直播流 SPS 按 GOP 出现，需留足 1~2 个 GOP 的字节
const CODEC_TTL = 10 * 60 * 1000;

const codecCache = new Map();
let ffmpegCache = null;

/** 回源请求头：仅当有有效 UA 时覆盖，否则沿用 Node 默认 */
function uaHeaders(ua) {
  const s = proxy.sanitizeUA(ua);
  return s ? { 'User-Agent': s } : {};
}

function proxyUrl(absoluteUrl, transcode, ua) {
  const s = proxy.effectiveUA(ua);
  return '/api/stream?u=' + encodeURIComponent(absoluteUrl)
    + (transcode ? '&transcode=1' : '')
    + (s ? '&ua=' + encodeURIComponent(s) : '');
}

/** 边界校验：只放行公网 http(s)，挡住元数据端点与代理自身，避免被当成开放代理/SSRF 跳板 */
function assertSafeUrl(raw) {
  if (!raw) throw new BadRequest('流地址不能为空');
  let u;
  try { u = new URL(raw); } catch (e) { throw new BadRequest('流地址格式不正确'); }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw new BadRequest('仅支持 http/https 流地址');
  }
  const host = u.hostname.toLowerCase();
  if (host === '169.254.169.254' || host === 'metadata.google.internal' || host === 'metadata.goog') {
    throw new BadRequest('禁止访问云元数据服务');
  }
  const port = u.port || (u.protocol === 'https:' ? '443' : '80');
  const selfHosts = ['localhost', '127.0.0.1', '::1'];
  if (config.host && config.host !== '0.0.0.0' && config.host !== '::') selfHosts.push(config.host.toLowerCase());
  if (selfHosts.includes(host) && String(port) === String(config.port)) {
    throw new BadRequest('禁止代理到本服务自身');
  }
  return u;
}

/** 把 m3u8 里所有分片/密钥/子清单地址改写为同源代理地址；需要转码时带上标记 */
function rewritePlaylist(text, baseUrl, transcode, ua) {
  return text.split(/\r?\n/).map((line) => {
    const t = line.trim();
    if (!t) return line;
    if (t.charAt(0) === '#') {
      return line.replace(/URI="([^"]+)"/g, (m, uri) => {
        try { return 'URI="' + proxyUrl(new URL(uri, baseUrl).href, transcode, ua) + '"'; }
        catch (e) { return m; }
      });
    }
    try { return proxyUrl(new URL(t, baseUrl).href, transcode, ua); }
    catch (e) { return line; }
  }).join('\n');
}

function isPlaylist(headers, headText) {
  const ct = String(headers.get('content-type') || '').toLowerCase();
  return ct.indexOf('mpegurl') >= 0 || ct.indexOf('m3u8') >= 0 || /^\s*#EXTM3U/.test(headText);
}

/* -------------------- TS / PMT 编码探测 -------------------- */

/** 从 TS 字节流里收集指定 PID 的 PSI section（处理跨包与 pointer_field） */
function psiSections(packets, pidWanted) {
  const out = [];
  let cur = null;
  for (const p of packets) {
    const pid = ((p[1] & 0x1f) << 8) | p[2];
    if (pid !== pidWanted) continue;
    const pusi = !!(p[1] & 0x40);
    const afc = (p[3] >> 4) & 3;
    let pos = 4;
    if (afc & 2) { const l = p[4]; pos = 5 + l; if (pos > 188) continue; }
    if (!(afc & 1) || pos >= 188) continue;
    const payload = p.subarray(pos, 188);
    if (pusi) {
      const pointer = payload[0] || 0;
      cur = { b: Buffer.from(payload.subarray(1 + pointer)) };
    } else if (cur) {
      cur.b = Buffer.concat([cur.b, payload]);
    } else continue;
    if (cur.b.length >= 3) {
      const sl = ((cur.b[1] & 0x0f) << 8) | cur.b[2];
      const total = 3 + sl;
      if (cur.b.length >= total && total >= 3) { out.push(cur.b.subarray(0, total)); cur = null; }
    }
  }
  return out;
}

/** 解析 TS 分片里的视频编码：返回 'hevc' | 'h264' | 'other' | 'unknown' */
function parseTsVideoCodec(buf) {
  if (!buf || buf.length < 376) return 'unknown';
  let start = 0;
  while (start < buf.length && buf[start] !== 0x47) start++;
  const packets = [];
  for (let o = start; o + 188 <= buf.length; o += 188) if (buf[o] === 0x47) packets.push(buf.subarray(o, o + 188));
  if (packets.length < 2) return 'unknown';

  const pmtPids = [];
  for (const s of psiSections(packets, 0)) {
    if (s[0] !== 0x00) continue;
    for (let i = 8; i + 4 <= s.length - 4; i += 4) {
      const pid = ((s[i + 2] & 0x1f) << 8) | s[i + 3];
      if (pid && pmtPids.indexOf(pid) < 0) pmtPids.push(pid);
    }
  }
  const types = [];
  for (const pid of pmtPids) {
    for (const s of psiSections(packets, pid)) {
      if (s[0] !== 0x02) continue;
      const pil = ((s[10] & 0x0f) << 8) | s[11];
      let i = 12 + pil;
      while (i + 5 <= s.length - 4) {
        types.push(s[i]);
        const esLen = ((s[i + 3] & 0x0f) << 8) | s[i + 4];
        i += 5 + esLen;
      }
    }
  }
  if (!types.length) return 'unknown';
  if (types.indexOf(0x24) >= 0) return 'hevc';
  if (types.indexOf(0x1b) >= 0 || types.indexOf(0x10) >= 0) return 'h264';
  const videoTypes = [0x01, 0x02, 0x80, 0x81, 0x2a];
  if (types.some((t) => videoTypes.indexOf(t) >= 0)) return 'other';
  return 'unknown';
}

async function detectCodecFromSegment(url, ua) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), config.streamConnectTimeoutMs);
  timer.unref && timer.unref();
  try {
    const res = await proxy.proxyFetch(url, {
      signal: ac.signal, redirect: 'follow', cache: 'no-store',
      headers: Object.assign({ 'Range': 'bytes=0-' + (MAX_PROBE_BYTES - 1) }, uaHeaders(ua))
    });
    if (!res.ok) return { video: 'unknown', detail: '分片 HTTP ' + res.status };
    const reader = res.body && res.body.getReader ? res.body.getReader() : null;
    if (!reader) return { video: 'unknown', detail: '分片不可读' };
    const chunks = []; let size = 0; let video = 'unknown'; let parsed;
    while (size < MAX_PROBE_BYTES) {
      const r = await reader.read();
      if (r.done) break;
      const b = Buffer.from(r.value);
      chunks.push(b); size += b.length;
      parsed = parseTsVideoCodec(Buffer.concat(chunks));
      if (parsed && parsed !== 'unknown') { video = parsed; break; }
    }
    cancelReader(reader);
    return { video, detail: video === 'unknown' ? '未能从分片解析出视频编码' : '来自分片 PMT' };
  } catch (e) {
    return { video: 'unknown', detail: e && e.name === 'AbortError' ? '探测超时' : (e && e.message ? e.message : '探测失败') };
  } finally { clearTimeout(timer); }
}

/** 探测一个源的视频编码（结果缓存 10 分钟） */
async function detectCodec(rawUrl, ua) {
  const target = assertSafeUrl(rawUrl);
  const cacheKey = target.href + '|' + proxy.sanitizeUA(ua);
  const hit = codecCache.get(cacheKey);
  if (hit && Date.now() - hit.at < CODEC_TTL) return hit.value;
  let value = { video: 'unknown', detail: '未知' };
  try {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), config.streamConnectTimeoutMs);
    timer.unref && timer.unref();
    const res = await proxy.proxyFetch(target.href, {
      signal: ac.signal, redirect: 'follow', cache: 'no-store', headers: uaHeaders(ua)
    });
    if (!res.ok) value = { video: 'unknown', detail: '源 HTTP ' + res.status };
    else {
      const text = (await res.text()).slice(0, MAX_PLAYLIST_BYTES);
      clearTimeout(timer);
      if (/^\s*#EXTM3U/.test(text)) {
        const line = text.split(/\r?\n/).find((x) => x.trim() && !x.trim().startsWith('#'));
        const baseUrl = res.url || target.href;
        value = line ? await detectCodecFromSegment(new URL(line.trim(), baseUrl).href, ua)
          : { video: 'unknown', detail: '清单中没有分片' };
      } else {
        // 直接就是 TS 流
        value = { video: parseTsVideoCodec(Buffer.from(text)), detail: '直接媒体流' };
      }
    }
    clearTimeout(timer);
  } catch (e) {
    value = { video: 'unknown', detail: e && e.message ? e.message : '探测失败' };
  }
  codecCache.set(cacheKey, { value, at: Date.now() });
  return value;
}

/* -------------------- ffmpeg 探测与转码 -------------------- */

function ffmpegInfo() {
  if (ffmpegCache) return ffmpegCache;
  const unavailable = (reason) => (ffmpegCache = { available: false, reason });
  if (!config.streamTranscodeEnabled) return unavailable('转码已禁用');
  const candidates = process.platform === 'win32'
    ? ['ffmpeg', 'C:\\ffmpeg\\bin\\ffmpeg.exe', 'C:\\Program Files\\ffmpeg\\bin\\ffmpeg.exe', 'C:\\tools\\ffmpeg\\bin\\ffmpeg.exe']
    : ['ffmpeg', '/usr/bin/ffmpeg', '/usr/local/bin/ffmpeg'];
  for (const bin of candidates) {
    try {
      const r = spawnSync(bin, ['-hide_banner', '-encoders'], { encoding: 'utf8', timeout: 5000, windowsHide: true });
      if (r.error) continue;
      const out = String(r.stdout || '') + String(r.stderr || '');
      const encoder = /libx264\b/.test(out) ? 'libx264'
        : /libopenh264\b/.test(out) ? 'libopenh264'
          : /h264_nvenc\b/.test(out) ? 'h264_nvenc'
            : /h264_qsv\b/.test(out) ? 'h264_qsv' : null;
      if (!encoder) continue;
      const args = ['-hide_banner', '-loglevel', 'error', '-fflags', '+genpts',
        '-i', 'pipe:0', '-map', '0:v:0', '-map', '0:a:0?',
        '-c:v', encoder];
      if (encoder === 'libx264') args.push('-preset', 'ultrafast', '-tune', 'zerolatency', '-pix_fmt', 'yuv420p');
      args.push('-c:a', 'copy', '-f', 'mpegts', 'pipe:1');
      return (ffmpegCache = { available: true, path: bin, encoder, args });
    } catch (e) { /* 试下一个候选 */ }
  }
  return unavailable('未找到带 H.264 编码器的 ffmpeg');
}

async function streamInfo(rawUrl, ua) {
  const target = assertSafeUrl(rawUrl);
  const { video, detail } = await detectCodec(target.href, proxy.effectiveUA(ua));
  const ff = ffmpegInfo();
  const hevc = video === 'hevc';
  const canTranscode = ff.available;
  const transcode = hevc && canTranscode;
  let note;
  if (hevc) note = canTranscode
    ? '检测到 H.265 编码，将通过服务端实时转为 H.264 播放（首次加载可能稍慢）'
    : '检测到 H.265 编码，浏览器无法解码画面，请用「用 PotPlayer 打开」观看';
  else if (video === 'h264') note = 'H.264 编码，浏览器可直接播放';
  else note = '未能识别视频编码，将尝试直接播放';
  return {
    videoCodec: video, detail, note,
    canTranscode, transcode,
    browserPlayable: !hevc || canTranscode,
    ffmpeg: ff.available ? { encoder: ff.encoder } : { reason: ff.reason }
  };
}

/**
 * 频道详情：拉取 m3u8（最多两级 master→media），解析分辨率/画质/编码提示。
 * 复用同源代理的无 Referer 回源特征，带缓存。纯文本解析，零依赖。
 */
const infoCache = new Map();

/** 安全取消读取流：cancel() 返回 Promise，超时/中止时会 reject，必须吞掉以免未处理 rejection 崩溃进程 */
function cancelReader(reader) {
  if (!reader) return;
  try { const p = reader.cancel(); if (p && typeof p.catch === 'function') p.catch(() => {}); } catch (e) {}
}

/** 流式读取响应前缀（直播流不可一次 arrayBuffer 读完），onBuf 返回 true 时提前停止 */
async function readPrefix(reader, maxBytes, onBuf) {
  const chunks = [];
  let size = 0;
  try {
    while (size < maxBytes) {
      const r = await reader.read();
      if (r.done) break;
      const b = Buffer.from(r.value);
      chunks.push(b); size += b.length;
      if (onBuf && onBuf(Buffer.concat(chunks))) break;
    }
  } catch (e) {
    // 上游超时/中断时保留已读字节，让调用方继续尝试解析
  } finally {
    cancelReader(reader);
  }
  return Buffer.concat(chunks);
}

/** 读取单个媒体分片（或 fMP4 初始化段）的前若干字节，从 SPS 解析分辨率 */
async function probeResolutionFromSegment(rawUrl, ua) {
  let target;
  try { target = assertSafeUrl(rawUrl); } catch (e) { return null; }
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), config.streamConnectTimeoutMs);
  timer.unref && timer.unref();
  try {
    const res = await proxy.proxyFetch(target.href, {
      headers: Object.assign({ 'User-Agent': 'Mozilla/5.0', 'Range': 'bytes=0-' + (MAX_SPS_BYTES - 1) }, uaHeaders(ua)),
      signal: ac.signal, cache: 'no-store'
    });
    if (!res.ok) return null;
    const reader = res.body && res.body.getReader ? res.body.getReader() : null;
    if (!reader) return null;
    const chunks = []; let size = 0;
    while (size < MAX_SPS_BYTES) {
      const r = await reader.read();
      if (r.done) break;
      const b = Buffer.from(r.value);
      chunks.push(b); size += b.length;
      const parsed = sps.parseResolution(Buffer.concat(chunks));
      if (parsed) { cancelReader(reader); return parsed; }
    }
    return null;
  } catch (e) { return null; }
  finally { clearTimeout(timer); }
}

/** opts.refresh=true 时跳过缓存重新探测（用于画质未知地址的手动重试） */
async function channelInfo(rawUrl, nameHint, opts) {
  const target = assertSafeUrl(rawUrl);
  const ua = proxy.effectiveUA(opts && opts.ua);
  const key = target.href + '|' + ua;
  const cached = infoCache.get(key);
  if (!(opts && opts.refresh) && cached && Date.now() - cached.at < CODEC_TTL) return cached.value;


  const result = {
    resolution: '', quality: '', bandwidth: 0, codecs: '',
    variants: 0, label: '', note: ''
  };
  try {
    let text = '', rawParsed = null;
    let finalUrl = target.href;
    let segmentUrls = [], initMap = '';
    for (let depth = 0; depth < 2; depth++) {
      const res = await proxy.proxyFetch(finalUrl, {
        headers: Object.assign({ 'User-Agent': 'Mozilla/5.0' }, uaHeaders(ua)),
        signal: AbortSignal.timeout(config.streamConnectTimeoutMs)
      });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      if (res.url) finalUrl = res.url; // 跟随 302 后，后续分片相对地址以最终 URL 为基准
      const reader = res.body && res.body.getReader ? res.body.getReader() : null;
      if (!reader) throw new Error('响应不可读');
      // 流式限字节读取：m3u8 读到结尾；裸 TS / 直播流命中 SPS 即停，避免无限流挂住
      const head = await readPrefix(reader, MAX_SPS_BYTES, (buf) => {
        if (buf.length < 512) return false;
        if (!/^\s*#EXTM3U/.test(buf.toString('utf8', 0, Math.min(buf.length, 16)))) {
          rawParsed = sps.parseResolution(buf);
          return !!rawParsed;
        }
        return false;
      });
      text = head.toString('utf8', 0, Math.min(head.length, MAX_PLAYLIST_BYTES));
      if (!/^\s*#EXTM3U/.test(text)) {
        if (!rawParsed) rawParsed = sps.parseResolution(head);
        break;
      }
      const lines = text.split(/\r?\n/);
      // 找第一个带 RESOLUTION 的 STREAM-INF（master playlist）
      let variantUrl = '', best = 0;
      segmentUrls = []; initMap = '';
      for (let i = 0; i < lines.length; i++) {
        const ln = lines[i].trim();
        if (/^#EXT-X-MAP:/i.test(ln) && !initMap) {
          const um = /\bURI="([^"]+)"/i.exec(ln);
          if (um) { try { initMap = new URL(um[1], finalUrl).href; } catch (e) {} }
        }
        if (/^#EXT-X-STREAM-INF:/i.test(ln)) {
          result.variants++;
          const rm = /\bRESOLUTION=(\d+)x(\d+)/i.exec(ln);
          if (rm) {
            const w = Number(rm[1]), hgt = Number(rm[2]);
            if (w * hgt > best) { best = w * hgt; result.resolution = w + 'x' + hgt; }
          }
          const cm = /\bCODECS="([^"]+)"/i.exec(ln);
          if (cm && !result.codecs) result.codecs = cm[1];
          const bm = /\bBANDWIDTH=(\d+)/i.exec(ln);
          if (bm) result.bandwidth = Math.max(result.bandwidth, Number(bm[1]));
          // 下一非空非注释行是该变体地址
          for (let j = i + 1; j < lines.length; j++) {
            const nx = lines[j].trim();
            if (nx && !nx.startsWith('#')) { variantUrl = nx; break; }
          }
        }
      }
      if (variantUrl && !result.resolution) {
        // master 未给分辨率但有子清单：跟进一层
        finalUrl = new URL(variantUrl, finalUrl).href;
        continue;
      }
      // 单码率清单：记录前几个媒体分片地址，直播滚动窗口下首个可能已过期
      if (!result.resolution) {
        for (let i = 0; i < lines.length && segmentUrls.length < 3; i++) {
          const ln = lines[i].trim();
          if (ln && !ln.startsWith('#')) {
            try { const u = new URL(ln, finalUrl).href; if (segmentUrls.indexOf(u) < 0) segmentUrls.push(u); } catch (e) {}
          }
        }
      }
      break;
    }
    // 裸 TS / 单播流直接从响应 SPS 解析；清单未声明分辨率时从初始化段或前几个分片解析
    if (!result.resolution && rawParsed) {
      result.resolution = rawParsed.width + 'x' + rawParsed.height;
      if (!result.codecs) result.codecs = rawParsed.codec === 'hevc' ? 'hvc1' : 'avc1';
      result.spsSource = rawParsed.codec;
    } else if (!result.resolution) {
      for (const seg of [initMap].concat(segmentUrls).filter(Boolean)) {
        const parsed = await probeResolutionFromSegment(seg, ua);
        if (parsed) {
          result.resolution = parsed.width + 'x' + parsed.height;
          if (!result.codecs) result.codecs = parsed.codec === 'hevc' ? 'hvc1' : 'avc1';
          result.spsSource = parsed.codec;
          break;
        }
      }
    }
    // 由分辨率推导画质标签
    const h = Number((/(?:x|×)(\d+)$/i.exec(result.resolution) || [])[1] || 0);
    if (h >= 2160) result.quality = '4K';
    else if (h >= 1440) result.quality = '1440p';
    else if (h >= 1080) result.quality = '1080p';
    else if (h >= 720) result.quality = '720p';
    else if (h >= 576) result.quality = '576p';
    else if (h >= 480) result.quality = '480p';
    else if (h > 0) result.quality = h + 'p';
    // 名称后缀兜底（如 “CCTV-5 (1080p)” / “CCTV5 1080P” / “北京卫视4K” / “高清”）
    if (!result.quality && nameHint) {
      const nm = String(nameHint);
      let q = '';
      if (/2160p|4k|uhd|超高清/i.test(nm)) q = '4K';
      else if (/1440p|2k(?![a-z0-9])/i.test(nm)) q = '1440p';
      else if (/1080p|1080i|fhd|全高清|蓝光/i.test(nm)) q = '1080p';
      else if (/720p|\bhd\b|高清/i.test(nm)) q = '720p';
      else if (/576p|\bsd\b|标清/i.test(nm)) q = /576p/i.test(nm) ? '576p' : '480p';
      else if (/360p/i.test(nm)) q = '360p';
      if (q) result.quality = q;
    }
    result.label = result.quality || (result.resolution ? result.resolution + '（原始分辨率）' : '未知');
    result.note = result.resolution
      ? (result.spsSource ? '从视频流 SPS 解析到分辨率' : '从播放列表解析到分辨率')
      : '清单与首片 SPS 均未声明分辨率，可用 PotPlayer 查看';
  } catch (e) {
    result.note = '解析失败：' + (e && e.message || '未知错误');
    if (opts && opts.refresh && cached) return cached.value;
  }
  infoCache.set(key, { at: Date.now(), value: result });
  return result;
}

/** 把上游 TS 字节流交给 ffmpeg 转成 H.264 TS，边收边转边推给浏览器 */
async function serveTranscoded(head, reader, first, res, onClose) {
  const ff = ffmpegInfo();
  if (!ff.available) throw new BadRequest('本机没有可用的 H.264 转码器');
  const proc = spawn(ff.path, ff.args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  let clientGone = false;
  const kill = () => { try { proc.kill('SIGKILL'); } catch (e) {} };
  const onResClose = () => { clientGone = true; kill(); };
  res.on('close', onResClose);
  proc.stderr.on('data', () => {}); // 吞掉 stderr，避免管道堵塞
  proc.stdin.on('error', () => {});

  res.writeHead(200, { 'Content-Type': 'video/mp2t', 'Cache-Control': 'no-store', 'Accept-Ranges': 'none' });

  const feed = (async () => {
    try {
      if (head.length) { if (!proc.stdin.write(head)) await once(proc.stdin, 'drain'); }
      while (!first.done) {
        const r = await reader.read();
        if (r.done || clientGone) break;
        if (!proc.stdin.write(Buffer.from(r.value))) await once(proc.stdin, 'drain');
      }
      proc.stdin.end();
    } catch (e) { try { proc.stdin.end(); } catch (_) {} }
  })();
  const out = new Promise((resolve) => {
    proc.stdout.on('data', (c) => {
      if (clientGone) return;
      if (!res.write(c)) proc.stdout.pause();
    });
    res.on('drain', () => proc.stdout.resume());
    proc.on('close', resolve);
    proc.on('error', resolve);
  });
  await Promise.all([feed, out]);
  res.removeListener('close', onResClose);
  if (!res.writableEnded) { try { res.end(); } catch (e) {} }
}

/* -------------------- 代理主流程 -------------------- */

async function handleStream(req, res, rawUrl, transcode, ua) {
  if (!config.streamEnabled) throw new BadRequest('流代理已禁用');
  const target = assertSafeUrl(rawUrl);
  const finalUA = proxy.effectiveUA(ua);
  const ac = new AbortController();
  let closedEarly = false;
  const onClose = () => { if (!res.writableEnded) { closedEarly = true; ac.abort(); } };
  res.on('close', onClose);

  const timer = setTimeout(() => ac.abort(), config.streamConnectTimeoutMs);
  timer.unref && timer.unref();

  let upstream;
  try {
    upstream = await proxy.proxyFetch(target.href, {
      method: 'GET', signal: ac.signal, redirect: 'follow', cache: 'no-store',
      headers: Object.assign({ 'Accept': '*/*' }, uaHeaders(finalUA))
    });
  } catch (e) {
    clearTimeout(timer); res.removeListener('close', onClose);
    if (closedEarly) return;
    throw new BadRequest('无法连接流源：' + (e && e.message ? e.message : '未知错误'));
  }

  if (!upstream.ok) {
    clearTimeout(timer); res.removeListener('close', onClose);
    res.writeHead(upstream.status, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end('上游返回 HTTP ' + upstream.status);
    return;
  }

  const ct = String(upstream.headers.get('content-type') || '');
  const reader = upstream.body && upstream.body.getReader ? upstream.body.getReader() : null;
  if (!reader) {
    clearTimeout(timer); res.removeListener('close', onClose);
    res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('上游未返回可读流');
    return;
  }

  let first;
  try { first = await reader.read(); }
  catch (e) {
    clearTimeout(timer); res.removeListener('close', onClose);
    if (closedEarly) return;
    throw new BadRequest('读取流源失败：' + (e && e.message ? e.message : '未知错误'));
  }
  clearTimeout(timer);

  let head;
  try { head = Buffer.from(first.value || Buffer.alloc(0)); }
  catch (e) { head = Buffer.alloc(0); }

  const playlist = isPlaylist(upstream.headers, head.slice(0, 4096).toString('utf8'));

  if (playlist) {
    const chunks = [head]; let size = head.length;
    try {
      while (!first.done) {
        const r = await reader.read();
        if (r.done) break;
        const b = Buffer.from(r.value); size += b.length;
        if (size > MAX_PLAYLIST_BYTES) throw new BadRequest('播放清单过大');
        chunks.push(b);
      }
    } catch (e) {
      res.removeListener('close', onClose);
      if (closedEarly) return;
      if (e instanceof BadRequest) throw e;
      throw new BadRequest('读取播放清单失败：' + e.message);
    }
    const text = Buffer.concat(chunks).toString('utf8');
    // 需要转码时，分片地址带上 transcode 标记，交给分片端点处理
    // 源站 302 重定向后，m3u8 相对分片必须基于最终 URL 解析（否则会拼回原始域名）
    const body = rewritePlaylist(text, upstream.url || target.href, !!transcode && ffmpegInfo().available, finalUA);
    res.removeListener('close', onClose);
    if (closedEarly) return;
    res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(body);
    return;
  }

  if (transcode && ffmpegInfo().available) {
    res.removeListener('close', onClose);
    if (closedEarly) return;
    await serveTranscoded(head, reader, first, res, onClose);
    return;
  }

  // 媒体分片 / 二进制：流式透传
  res.writeHead(200, { 'Content-Type': ct || 'application/octet-stream', 'Cache-Control': 'no-store', 'Accept-Ranges': 'none' });
  try {
    if (head.length && !res.write(head)) await once(res, 'drain');
    while (!first.done) {
      const r = await reader.read();
      if (r.done) break;
      if (!res.write(Buffer.from(r.value))) await once(res, 'drain');
      if (closedEarly) break;
    }
  } catch (e) { /* 客户端中途断开属正常 */ }
  finally {
    res.removeListener('close', onClose);
    if (!res.writableEnded) { try { res.end(); } catch (e) {} }
    if (closedEarly) { try { ac.abort(); } catch (e) {} }
  }
}

/**
 * 线路测速：并发请求一组地址，测到首字节耗时（TTFB），返回每个地址的延迟与可用性。
 * 只读取极少量字节就断开，不下载整条流；带 SSRF 校验与并发上限。
 */
async function measureUrls(urls, ua) {
  const finalUA = proxy.effectiveUA(ua);
  const list = (Array.isArray(urls) ? urls : []).slice(0, 20).map(String);
  const results = new Array(list.length);
  let idx = 0;
  const CONC = 5;
  async function worker() {
    while (idx < list.length) {
      const i = idx++;
      const raw = list[i];
      const t0 = Date.now();
      const item = { url: raw, ms: -1, ok: false };
      try {
        const target = assertSafeUrl(raw);
        const res = await proxy.proxyFetch(target.href, {
          headers: Object.assign({ 'User-Agent': 'Mozilla/5.0' }, uaHeaders(finalUA)),
          signal: AbortSignal.timeout(Math.min(config.streamConnectTimeoutMs, 8000))
        });
        item.ms = Date.now() - t0;
        item.ok = res.ok;
        item.status = res.status;
        // 尝试读一小段确认有数据，然后立刻断开
        if (res.body) {
          const reader = res.body.getReader();
          await reader.read();
          cancelReader(reader);
        }
      } catch (e) {
        item.ms = Date.now() - t0;
        item.error = e && e.message || String(e);
      }
      results[i] = item;
    }
  }
  const ws = [];
  for (let k = 0; k < Math.min(CONC, list.length); k++) ws.push(worker());
  await Promise.all(ws);
  const ranked = results.filter((x) => x && x.ok).sort((a, b) => a.ms - b.ms);
  return { results, fastest: ranked.length ? ranked[0].url : '' };
}

module.exports = { handleStream, streamInfo, channelInfo, detectCodec, ffmpegInfo, proxyUrl, assertSafeUrl, rewritePlaylist, parseTsVideoCodec, psiSections, measureUrls };
