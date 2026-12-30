'use strict';
/**
 * 零依赖视频分辨率探测：从 TS 分片 / fMP4 初始化段的 SPS 解析宽高。
 * 用于单码率 HLS（#EXT-X-STREAM-INF 未声明 RESOLUTION）的画质兜底。
 * 支持 H.264 (AVC) 与 H.265 (HEVC) 的 SPS，以及 avcC / hvcC box 内嵌 SPS。
 */
const MAX_SCAN_BYTES = 2 * 1024 * 1024;

/** 位读取器（大端） */
function bitReader(buf) {
  let pos = 0;
  const total = buf.length * 8;
  return {
    u(n) {
      let v = 0;
      for (let i = 0; i < n; i++) {
        if (pos >= total) throw new Error('SPS 位流不足');
        v = v * 2 + ((buf[pos >> 3] >> (7 - (pos & 7))) & 1);
        pos++;
      }
      return v;
    },
    ue() {
      let z = 0;
      while (this.u(1) === 0) { z++; if (z > 32) throw new Error('SPS exp-golomb 非法'); }
      return z ? (1 << z) - 1 + this.u(z) : 0;
    },
    se() {
      const v = this.ue();
      return v % 2 ? (v + 1) / 2 : -(v / 2);
    }
  };
}

/** 去除 H.264/HEVC RBSP 的防竞争字节 00 00 03 */
function removeEmulationPrevention(nal) {
  const out = [];
  for (let i = 0; i < nal.length; i++) {
    if (i >= 2 && nal[i] === 3 && nal[i - 1] === 0 && nal[i - 2] === 0) continue;
    out.push(nal[i]);
  }
  return Buffer.from(out);
}

/** 解析 H.264 SPS NAL（首字节已为 NAL header，如 0x67） */
function parseH264Sps(nal) {
  const rbsp = removeEmulationPrevention(nal.subarray(1));
  const r = bitReader(rbsp);
  const profile = r.u(8);
  r.u(8); // constraint flags + reserved
  r.u(8); // level_idc
  r.ue(); // seq_parameter_set_id
  let chroma = 1;
  if ([100, 110, 122, 244, 44, 83, 86, 118, 128, 138, 139, 134, 135].includes(profile)) {
    chroma = r.ue();
    if (chroma === 3) r.u(1); // separate_colour_plane_flag
    r.ue(); r.ue(); // bit_depth_luma/chroma_minus8
    r.u(1); // qpprime_y_zero_transform_bypass_flag
    if (r.u(1)) { // seq_scaling_matrix_present_flag
      const count = chroma === 3 ? 12 : 8;
      for (let i = 0; i < count; i++) {
        if (r.u(1)) {
          let last = 8, next = 8;
          const n = i < 6 ? 16 : 64;
          for (let j = 0; j < n; j++) {
            if (next !== 0) next = (last + r.se() + 256) % 256;
            last = next === 0 ? last : next;
          }
        }
      }
    }
  }
  r.ue(); // log2_max_frame_num_minus4
  const poc = r.ue();
  if (poc === 0) r.ue();
  else if (poc === 1) {
    r.u(1); r.se(); r.se();
    const n = r.ue();
    for (let i = 0; i < n; i++) r.se();
  }
  r.ue(); // max_num_ref_frames
  r.u(1); // gaps_in_frame_num_value_allowed_flag
  const wMbs = r.ue() + 1;
  const hMbs = r.ue() + 1;
  const frameOnly = r.u(1);
  if (!frameOnly) r.u(1); // mb_adaptive_frame_field_flag
  r.u(1); // direct_8x8_inference_flag
  let cropL = 0, cropR = 0, cropT = 0, cropB = 0;
  if (r.u(1)) { cropL = r.ue(); cropR = r.ue(); cropT = r.ue(); cropB = r.ue(); }
  // 若 chroma_format_idc=3 且 separate_colour_plane_flag=1，ChromaArrayType=0 → SubWidth/Height=1
  const subW = chroma === 1 || chroma === 2 ? 2 : 1;
  const subH = chroma === 1 ? 2 : 1;
  const width = wMbs * 16 - subW * (cropL + cropR);
  const height = hMbs * 16 * (2 - frameOnly) - subH * (2 - frameOnly) * (cropT + cropB);
  return valid(width, height) ? { width, height, codec: 'h264' } : null;
}

/** profile_tier_level(1, maxSubLayersMinus1)：HEVC SPS 的前置结构 */
function skipProfileTierLevel(r, maxSubLayersMinus1) {
  r.u(2); r.u(1); r.u(5); // profile_space / tier / idc
  r.u(32); // compatibility flags
  r.u(4); r.u(44); // constraint flags + reserved（不超 53 位整数）
  r.u(8); // level_idc
  const present = [], levels = [];
  for (let i = 0; i < maxSubLayersMinus1; i++) {
    present.push(r.u(1));
    levels.push(r.u(1));
  }
  if (maxSubLayersMinus1 > 0) for (let i = maxSubLayersMinus1; i < 8; i++) r.u(2);
  for (let i = 0; i < maxSubLayersMinus1; i++) {
    if (present[i]) { r.u(2); r.u(1); r.u(5); r.u(32); r.u(4); r.u(44); }
    if (levels[i]) r.u(8);
  }
}

/** 解析 H.265 SPS NAL（前两字节为 NAL header，如 0x42 0x01） */
function parseHevcSps(nal) {
  const rbsp = removeEmulationPrevention(nal.subarray(2));
  const r = bitReader(rbsp);
  r.u(4); // sps_video_parameter_set_id
  const maxSub = r.u(3);
  r.u(1); // temporal_id_nesting_flag
  skipProfileTierLevel(r, maxSub);
  r.ue(); // sps_seq_parameter_set_id
  const chroma = r.ue();
  let separate = false;
  if (chroma === 3) separate = r.u(1) === 1;
  const width = r.ue();
  const height = r.ue();
  if (r.u(1)) { // conformance_window_flag
    const l = r.ue(), ri = r.ue(), t = r.ue(), b = r.ue();
    const subW = (!separate && (chroma === 1 || chroma === 2)) ? 2 : 1;
    const subH = (!separate && chroma === 1) ? 2 : 1;
    return valid(width - subW * (l + ri), height - subH * (t + b)) ? { width: width - subW * (l + ri), height: height - subH * (t + b), codec: 'hevc' } : null;
  }
  return valid(width, height) ? { width, height, codec: 'hevc' } : null;
}

function valid(w, h) { return w >= 16 && w <= 16384 && h >= 16 && h <= 16384; }

/** 从 avcC / hvcC box 内容中提取内嵌 SPS */
function parseCodecBox(buf) {
  const tag = buf.subarray(0, 4).toString('latin1');
  // AVCDecoderConfigurationRecord：fourcc(4) + version(1) + profile(1) + compat(1) + level(1) + lengthSize(1) + numSPS(1)
  if (tag === 'avcC' && buf.length > 11) {
    const n = buf[9] & 0x1f;
    let off = 10;
    for (let i = 0; i < n && off + 2 <= buf.length; i++) {
      const len = buf.readUInt16BE(off); off += 2;
      if (off + len > buf.length) break;
      const res = parseH264Sps(buf.subarray(off, off + len));
      if (res) return res;
      off += len;
    }
  } else if (tag === 'hvcC' && buf.length > 27) {
    // HEVCDecoderConfigurationRecord：numOfArrays 在 fourcc 后第 22 字节（偏移 26）
    const nArrays = buf[26];
    let off = 27;
    for (let a = 0; a < nArrays && off + 3 <= buf.length; a++) {
      const nalType = buf[off] & 0x3f; off += 1;
      const n = buf.readUInt16BE(off); off += 2;
      for (let i = 0; i < n && off + 2 <= buf.length; i++) {
        const len = buf.readUInt16BE(off); off += 2;
        if (off + len > buf.length) break;
        if (nalType === 33) {
          const res = parseHevcSps(buf.subarray(off, off + len));
          if (res) return res;
        }
        off += len;
      }
    }
  }
  return null;
}

/**
 * 从任意媒体字节（TS 分片 / fMP4 初始化段 / 裸 ES）中解析分辨率。
 * 返回 { width, height, codec } 或 null。
 */
function parseResolution(buf) {
  if (!buf || buf.length < 16) return null;
  const scan = buf.length > MAX_SCAN_BYTES ? buf.subarray(0, MAX_SCAN_BYTES) : buf;
  // 1) fMP4 avcC / hvcC box（直接搜索 fourcc）
  for (const tag of ['avcC', 'hvcC']) {
    const idx = scan.indexOf(tag, 0, 'latin1');
    if (idx >= 0) {
      const res = parseCodecBox(scan.subarray(idx));
      if (res) return res;
    }
  }
  // 2) Annex-B start code 中的 SPS（兼容 3 字节 00 00 01 与 4 字节 00 00 00 01）
  for (let i = 0; i < scan.length - 5; i++) {
    if (scan[i] !== 0 || scan[i + 1] !== 0 || scan[i + 2] !== 1) continue;
    // 00 00 01 匹配位置 i 的后续第 3 字节即为 NAL 首字节（4 字节 start code 时 i 自然后移一位）
    const nal = i + 3;
    const h264Type = scan[nal] & 0x1f;
    const hevcType = (scan[nal] >> 1) & 0x3f;
    const end = Math.min(scan.length, nal + 256);
    // SPS 通常不足 256 字节；直接截取一段交给 bitReader（只读所需位，尾部多余字节无影响）
    if (h264Type === 7) { // H.264 SPS
      try { const res = parseH264Sps(scan.subarray(nal, end)); if (res) return res; } catch (e) {}
    } else if (hevcType === 33 && (scan[nal + 1] & 0x7f) === 1) { // H.265 SPS (如 0x42 0x01)
      try { const res = parseHevcSps(scan.subarray(nal, end)); if (res) return res; } catch (e) {}
    }
  }
  return null;
}

module.exports = { parseResolution, parseH264Sps, parseHevcSps, parseCodecBox };
