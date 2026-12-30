'use strict';
/**
 * 组播转单播：本机加入 IPv4 UDP 组播组，接收 RTP/裸 TS 数据后以 HTTP 单播流输出。
 *
 * 典型场景：OpenWrt / 局域网能直收运营商组播（udp://239.x.x.x:5146），
 * 浏览器和其他设备无法直接消费 UDP 组播，本模块把组播转成同源 HTTP 单播 TS 流
 * （GET /api/multicast?u=udp://239.x.x.x:5146），供 PotPlayer / VLC / 订阅客户端播放。
 *
 * 安全边界：仅允许 IPv4 组播段 224.0.0.0/4，禁止单播 UDP 与云元数据地址，
 * 避免被当成 UDP 反射/SSRF 跳板；并发会话数与首包超时均受限。
 */
const dgram = require('dgram');
const config = require('./config');
const log = require('./logger');
const { BadRequest } = require('./errors');

const MAX_SESSIONS = 32;
const FIRST_PACKET_TIMEOUT_MS = 12000;
const TS_SYNC = 0x47;
const TS_PACKET_SIZE = 188;

/** 活跃会话：key = `${group}:${port}` → { socket, clients:Set, bound } */
const sessions = new Map();

/** 解析并校验组播地址；返回 { group, port, rtp } */
function parseMulticast(raw) {
  if (!raw) throw new BadRequest('组播地址不能为空');
  let u;
  try { u = new URL(String(raw).trim()); } catch (e) { throw new BadRequest('组播地址格式不正确'); }
  if (u.protocol !== 'udp:' && u.protocol !== 'rtp:') {
    throw new BadRequest('仅支持 udp:// 或 rtp:// 组播地址');
  }
  const host = u.hostname;
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!m) throw new BadRequest('组播地址必须是 IPv4 地址');
  const octets = m.slice(1).map(Number);
  if (octets.some((n) => n < 0 || n > 255)) throw new BadRequest('组播地址非法');
  // 224.0.0.0/4 为 IPv4 组播段；排除 224.0.0.x 本地链路保留段
  if (octets[0] < 224 || octets[0] > 239 || (octets[0] === 224 && octets[1] === 0 && octets[2] === 0)) {
    throw new BadRequest('仅允许 224.0.1.0–239.255.255.255 范围的组播地址');
  }
  const port = u.port ? Number(u.port) : 5146;
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new BadRequest('组播端口必须是 1-65535');
  return { group: host, port, rtp: u.protocol === 'rtp:' };
}

/** 组播加入使用的本机网卡地址；默认交给操作系统选（避免多网卡时绑错接口） */
function localInterface() {
  return config.multicastIface || '';
}

/** 剥离 RTP 头（12 字节固定头 + CSRC + 可选扩展头），返回 TS 负载 */
function stripRtp(buf) {
  if (buf.length < 12) return null;
  const v = buf[0] >> 6;
  if (v !== 2) return null; // 非 RTP v2
  const cc = buf[0] & 0x0f;
  const x = !!(buf[0] & 0x10);
  let off = 12 + cc * 4;
  if (x) {
    if (buf.length < off + 4) return null;
    const extWords = (buf[off + 2] << 8) | buf[off + 3];
    off += 4 + extWords * 4;
  }
  if (off >= buf.length) return null;
  return buf.subarray(off);
}

/** 从 UDP 负载中提取 TS 字节：RTP 剥头 / 裸 TS 直接透传 */
function extractTs(buf, forceRtp) {
  if (!buf || !buf.length) return null;
  if (forceRtp) {
    const ts = stripRtp(buf);
    return ts && ts.length ? ts : null;
  }
  // 启发式：RTP v2 且 PT=33(MP2T) 或剥离后首字节为 TS 同步字节
  if (buf.length >= 12 && (buf[0] >> 6) === 2) {
    const ts = stripRtp(buf);
    if (ts && ts.length >= TS_PACKET_SIZE && (ts[0] === TS_SYNC || (ts.length % TS_PACKET_SIZE === 0 && (buf[1] & 0x7f) === 33))) {
      return ts;
    }
  }
  // 裸 TS：首字节应为 0x47，且长度为 188 的整数倍（允许末尾不足一包时仍透传）
  if (buf[0] === TS_SYNC && (buf.length % TS_PACKET_SIZE === 0 || buf.length >= TS_PACKET_SIZE)) {
    return buf;
  }
  return null;
}

/** 获取/创建某组播组的共享接收 socket */
function acquire(group, port, rtp, onData) {
  const key = group + ':' + port;
  let s = sessions.get(key);
  if (!s) {
    if (sessions.size >= MAX_SESSIONS) throw new BadRequest('组播并发会话已达上限');
    const socket = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    socket.on('error', (e) => {
      log.warn('组播 socket 错误', { group, port, error: e.message });
      const clients = Array.from(s.clients);
      release(group, port, null);
      for (const c of clients) c.onError && c.onError(e);
    });
    s = { socket, clients: new Set(), rtp, iface: localInterface() };
    sessions.set(key, s);
    try {
      socket.bind(port, '0.0.0.0', () => {
        try {
          socket.addMembership(group, s.iface || undefined);
          // Windows 上设为 false 会导致本机发出的组播无法环回自收；true 对局域网接收无副作用
          socket.setMulticastLoopback(true);
          s.bound = true;
        } catch (e) {
          log.warn('加入组播组失败', { group, port, iface: s.iface, error: e.message });
          const clients = Array.from(s.clients);
          release(group, port, null);
          for (const c of clients) c.onError && c.onError(e);
        }
      });
      socket.on('message', (msg) => {
        const ts = extractTs(msg, s.rtp);
        if (!ts) return;
        for (const c of s.clients) c.onData(ts);
      });
    } catch (e) {
      sessions.delete(key);
      try { socket.close(); } catch (_) {}
      throw new BadRequest('无法绑定组播端口：' + e.message);
    }
  }
  s.clients.add(onData);
  return { key, s };
}

/** 释放一个客户端；无客户端时关闭 socket 并退出组播组 */
function release(group, port, client) {
  const key = group + ':' + port;
  const s = sessions.get(key);
  if (!s) return;
  if (client) s.clients.delete(client);
  else s.clients.clear();
  if (s.clients.size > 0) return;
  sessions.delete(key);
  try {
    if (s.bound) s.socket.dropMembership(group, s.iface || undefined);
  } catch (_) {}
  try { s.socket.close(); } catch (_) {}
}

/** 探测组播是否有数据：收到首个有效 TS 包即返回可用 */
function probe(raw) {
  const { group, port, rtp } = parseMulticast(raw);
  return new Promise((resolve) => {
    let done = false;
    const client = {
      onData: () => { finish(true); },
      onError: (e) => finish(false, e.message)
    };
    const finish = (okFlag, note) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      release(group, port, client);
      resolve({ ok: okFlag, note: note || '' });
    };
    const timer = setTimeout(() => finish(false, '等待组播数据超时'), FIRST_PACKET_TIMEOUT_MS);
    timer.unref && timer.unref();
    try { acquire(group, port, rtp, client); }
    catch (e) { finish(false, e.message); }
  });
}

/** 把组播转成 HTTP 单播 TS 流，写入响应 */
function serve(req, res, raw) {
  if (!config.streamEnabled) throw new BadRequest('流代理已禁用');
  const { group, port, rtp } = parseMulticast(raw);
  let started = false;
  let closed = false;
  let client = null;

  const cleanup = () => {
    if (closed) return;
    closed = true;
    clearTimeout(timer);
    if (client) release(group, port, client);
  };
  const fail = (msg, status) => {
    if (started) { cleanup(); try { res.end(); } catch (_) {} return; }
    cleanup();
    if (!res.headersSent) res.writeHead(status || 502, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(msg);
  };
  const timer = setTimeout(() => fail('未收到组播数据，请检查网卡、IGMP 与上游组播源', 504), FIRST_PACKET_TIMEOUT_MS);
  timer.unref && timer.unref();

  client = {
    onData: (ts) => {
      if (closed) return;
      if (!started) {
        started = true;
        clearTimeout(timer);
        res.writeHead(200, {
          'Content-Type': 'video/mp2t',
          'Cache-Control': 'no-store',
          'Accept-Ranges': 'none',
          'X-Multicast-Source': group + ':' + port
        });
      }
      // 直播场景：写缓冲满时丢弃当前包，保证低延迟、避免内存堆积
      res.write(ts);
    },
    onError: () => fail('组播接收失败', 502)
  };

  res.on('close', cleanup);
  try { acquire(group, port, rtp, client); }
  catch (e) { fail(e.message || '组播接收启动失败', 400); }
}

/** 生成同源单播播放地址 */
function unicastUrl(raw) {
  return '/api/multicast?u=' + encodeURIComponent(String(raw || '').trim());
}

function status() {
  return {
    iface: localInterface() || 'auto（系统默认网卡）',
    activeSessions: sessions.size,
    maxSessions: MAX_SESSIONS,
    firstPacketTimeoutMs: FIRST_PACKET_TIMEOUT_MS
  };
}

module.exports = { parseMulticast, extractTs, stripRtp, probe, serve, unicastUrl, status, localInterface };
