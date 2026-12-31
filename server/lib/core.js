/*!
 * 直播源归集 · 核心逻辑
 * ------------------------------------------------------------
 * 纯函数模块：解析、归一化、去重、检索、导出、来源抓取、有效性探测。
 * 不依赖 DOM；网络请求通过 fetchImpl 注入，因此浏览器与 Node 均可运行、可测试。
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.LiveCore = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  /* ==========================================================
   * 1. 常量与数据字段设计
   * ========================================================== */

  var FORMAT_TAG = 'livesrc-collection';
  var FORMAT_VERSION = 1;

  /** 检测状态：blocked 表示浏览器受限无法验证，与 fail（确认不可用）严格区分 */
  var STATUS = {
    unknown:  { key: 'unknown',  label: '未检测',   tone: 'muted',   desc: '尚未检测' },
    checking: { key: 'checking', label: '检测中',   tone: 'info',    desc: '正在请求' },
    ok:       { key: 'ok',       label: '可用',     tone: 'success', desc: '成功返回播放清单或媒体流' },
    fail:     { key: 'fail',     label: '不可用',   tone: 'danger',  desc: '返回错误或超时' },
    blocked:  { key: 'blocked',  label: '无法验证', tone: 'warn',    desc: '浏览器跨域或协议受限，无法判断' }
  };
  var STATUS_KEYS = ['unknown', 'checking', 'ok', 'fail', 'blocked'];

  /** 允许出现在结果里的流协议 */
  var STREAM_SCHEMES = ['http:', 'https:', 'rtmp:', 'rtmps:', 'rtsp:', 'mms:', 'udp:', 'srt:'];
  /** 允许抓取的来源协议（抓取动作只走 HTTP(S)） */
  var FETCH_SCHEMES = ['http:', 'https:'];

  var QUALITY_ORDER = ['2160p', '1440p', '1080p', '720p', '576p', '540p', '480p', '360p', '240p', 'HD', 'SD'];

  /**
   * 数据字段设计（单一事实来源）
   * 导出、字段说明页、校验都读这张表。
   */
  var FIELD_SCHEMA = [
    { key: 'id',          type: 'string',   group: '标识', label: '唯一 ID',      desc: '主键 = 归一化地址的哈希。同一地址无论来自几个来源都只有一条记录' },
    { key: 'name',        type: 'string',   group: '基础', label: '频道名称',     desc: '显示名，已剥离画质后缀（如 "(720p)"）' },
    { key: 'altNames',    type: 'string[]', group: '基础', label: '别名',         desc: '上游提供的其他名称，参与搜索' },
    { key: 'url',         type: 'string',   group: '基础', label: '播放地址',     desc: '原始地址，未做任何改写' },
    { key: 'altUrls',     type: 'string[]', group: '基础', label: '备用地址',     desc: '被去重合并掉的其他原始地址。主地址检测失败时自动回退，播放地址不会丢失' },
    { key: 'normUrl',     type: 'string',   group: '标识', label: '归一化地址',   desc: '去重依据：协议与主机小写、去掉默认端口与锚点、查询参数排序' },
    { key: 'channelId',   type: 'string',   group: '基础', label: '上游频道 ID',  desc: '来源内部的频道标识，可用于跨来源关联' },
    { key: 'feed',        type: 'string',   group: '基础', label: '信号源标识',   desc: '同一频道的不同信号源（如 SD / HD / 地区版）' },

    { key: 'country',     type: 'string',   group: '归属', label: '国家/地区代码', desc: 'ISO 3166-1 二位码' },
    { key: 'countryName', type: 'string',   group: '归属', label: '国家/地区',     desc: '中文显示名' },
    { key: 'flag',        type: 'string',   group: '归属', label: '旗帜',         desc: '仅用于展示' },
    { key: 'region',      type: 'string',   group: '归属', label: '主要区域',     desc: '优先取亚太/美洲/非洲/欧洲，否则取首个区域' },
    { key: 'regionName',  type: 'string',   group: '归属', label: '区域名称',     desc: '主要区域的中文名' },
    { key: 'regions',     type: 'string[]', group: '归属', label: '全部区域',     desc: '该国家/地区所属的全部区域代码，区域筛选按此匹配' },
    { key: 'language',    type: 'string',   group: '归属', label: '语言代码',     desc: '按国家/地区的主要语言推导（上游未提供逐频道语言）' },
    { key: 'languageName',type: 'string',   group: '归属', label: '语言',         desc: '语言中文名' },

    { key: 'categories',  type: 'string[]', group: '内容', label: '分类 ID',      desc: '一个频道可属于多个分类' },
    { key: 'categoryName',type: 'string',   group: '内容', label: '分类',         desc: '分类中文名，多个用 / 连接' },
    { key: 'cnGroup',     type: 'string',   group: '内容', label: '国内频道分组', desc: '中国大陆频道的分组：央视 / 卫视 / 地方台；非中国大陆频道为空' },
    { key: 'quality',     type: 'string',   group: '内容', label: '画质',         desc: '如 1080p / 720p / SD' },
    { key: 'labels',      type: 'string[]', group: '内容', label: '上游标签',     desc: '如 Not 24/7（非全天）、Geo-blocked（有地区限制）' },
    { key: 'isNsfw',      type: 'boolean',  group: '内容', label: '成人内容',     desc: '默认在列表中隐藏' },
    { key: 'isRadio',     type: 'boolean',  group: '内容', label: '广播电台',     desc: '按名称与地址特征推断' },
    { key: 'logo',        type: 'string',   group: '内容', label: '台标地址',     desc: '可能为空' },
    { key: 'website',     type: 'string',   group: '内容', label: '官方网站',     desc: '频道官方站点' },

    { key: 'userAgent',   type: 'string',   group: '播放', label: '所需 UA',      desc: '部分源要求特定 User-Agent；浏览器无法附带，检测结果可能不准' },
    { key: 'referrer',    type: 'string',   group: '播放', label: '所需 Referer', desc: '部分源要求特定 Referer；浏览器无法附带' },

    { key: 'status',      type: 'enum',     group: '检测', label: '检测状态',     desc: 'unknown 未检测 / checking 检测中 / ok 可用 / fail 不可用 / blocked 无法验证' },
    { key: 'statusCode',  type: 'number',   group: '检测', label: 'HTTP 状态码',  desc: '检测时返回的状态码，失败或无法验证时为 null' },
    { key: 'statusNote',  type: 'string',   group: '检测', label: '检测说明',     desc: '人类可读的原因，例如"HLS 清单""HTTP 404""请求超时"' },
    { key: 'statusAt',    type: 'number',   group: '检测', label: '检测时间',     desc: '毫秒时间戳' },

    { key: 'sources',     type: 'string[]', group: '来源', label: '来源标识',     desc: '该地址被哪些来源命中（去重合并后可能多个）' },
    { key: 'sourceNames', type: 'string[]', group: '来源', label: '来源名称',     desc: '来源显示名' },
    { key: 'sourceGroups', type: 'object',  group: '来源', label: '来源自带分组', desc: '形如 {来源key: [分组名]}，保留 group-title 原文，按来源独立；用于「按来源筛选后按该来源分组呈现」' },
    { key: 'dupCount',    type: 'number',   group: '来源', label: '合并来源数',   desc: '= sources.length，用于展示去重成果' },
    { key: 'firstSeen',   type: 'number',   group: '来源', label: '首次入库',     desc: '第一次抓到的时间' },
    { key: 'lastSeen',    type: 'number',   group: '来源', label: '最近命中',     desc: '最近一次抓取仍存在的时间' },

    { key: 'favorite',    type: 'boolean',  group: '用户', label: '收藏',         desc: '本地标记，重新抓取不会覆盖' },
    { key: 'tags',        type: 'string[]', group: '用户', label: '自定义标签',   desc: '本地标签，参与搜索' },
    { key: 'note',        type: 'string',   group: '用户', label: '备注',         desc: '本地备注，参与搜索' }
  ];

  /** 导出列（CSV / JSON 通用） */
  var EXPORT_FIELDS = [
    { key: 'name',         label: '名称' },
    { key: 'url',          label: '播放地址' },
    { key: 'altUrls',      label: '备用地址' },
    { key: 'countryName',  label: '国家/地区' },
    { key: 'categoryName', label: '分类' },
    { key: 'sourceGroups', label: '来源分组' },
    { key: 'cnGroup',      label: '国内分组' },
    { key: 'regionName',   label: '区域' },
    { key: 'languageName', label: '语言' },
    { key: 'quality',      label: '画质' },
    { key: 'labels',       label: '上游标签' },
    { key: 'status',       label: '检测状态' },
    { key: 'statusNote',   label: '检测说明' },
    { key: 'statusAt',     label: '检测时间' },
    { key: 'favorite',     label: '收藏' },
    { key: 'tags',         label: '标签' },
    { key: 'note',         label: '备注' },
    { key: 'sourceNames',  label: '来源' },
    { key: 'channelId',    label: '频道ID' },
    { key: 'website',      label: '官网' },
    { key: 'firstSeen',    label: '首次入库' },
    { key: 'lastSeen',     label: '最近命中' },
    { key: 'id',           label: 'ID' }
  ];

  /* ---------- 本地化字典 ---------- */

  /** 中国香港、中国澳门、中国台湾按中国地区展示，并在筛选中归入"中国（含港澳台）" */
  var CHINA_GROUP = ['CN', 'HK', 'MO', 'TW'];
  var CHINA_GROUP_CODE = 'CN_ALL';

  var COUNTRY_ZH = {
    CN: '中国', HK: '中国香港', MO: '中国澳门', TW: '中国台湾',
    US: '美国', CA: '加拿大', MX: '墨西哥', BR: '巴西', AR: '阿根廷', CL: '智利', CO: '哥伦比亚',
    PE: '秘鲁', VE: '委内瑞拉', EC: '厄瓜多尔', BO: '玻利维亚', PY: '巴拉圭', UY: '乌拉圭',
    CR: '哥斯达黎加', PA: '巴拿马', DO: '多米尼加', CU: '古巴', PR: '波多黎各', JM: '牙买加',
    GB: '英国', IE: '爱尔兰', FR: '法国', DE: '德国', IT: '意大利', ES: '西班牙', PT: '葡萄牙',
    NL: '荷兰', BE: '比利时', LU: '卢森堡', CH: '瑞士', AT: '奥地利', SE: '瑞典', NO: '挪威',
    DK: '丹麦', FI: '芬兰', IS: '冰岛', PL: '波兰', CZ: '捷克', SK: '斯洛伐克', HU: '匈牙利',
    RO: '罗马尼亚', BG: '保加利亚', GR: '希腊', HR: '克罗地亚', RS: '塞尔维亚', SI: '斯洛文尼亚',
    UA: '乌克兰', RU: '俄罗斯', BY: '白俄罗斯', LT: '立陶宛', LV: '拉脱维亚', EE: '爱沙尼亚',
    MD: '摩尔多瓦', GE: '格鲁吉亚', AM: '亚美尼亚', AZ: '阿塞拜疆', KZ: '哈萨克斯坦',
    UZ: '乌兹别克斯坦', KG: '吉尔吉斯斯坦', TJ: '塔吉克斯坦', TM: '土库曼斯坦', MN: '蒙古',
    JP: '日本', KR: '韩国', KP: '朝鲜', IN: '印度', PK: '巴基斯坦', BD: '孟加拉国',
    LK: '斯里兰卡', NP: '尼泊尔', MM: '缅甸', TH: '泰国', VN: '越南', KH: '柬埔寨', LA: '老挝',
    MY: '马来西亚', SG: '新加坡', ID: '印度尼西亚', PH: '菲律宾', BN: '文莱', TL: '东帝汶',
    AU: '澳大利亚', NZ: '新西兰', FJ: '斐济', PG: '巴布亚新几内亚', TR: '土耳其', CY: '塞浦路斯',
    IL: '以色列', PS: '巴勒斯坦', JO: '约旦', LB: '黎巴嫩', SY: '叙利亚', IQ: '伊拉克',
    IR: '伊朗', SA: '沙特阿拉伯', AE: '阿联酋', QA: '卡塔尔', KW: '科威特', BH: '巴林',
    OM: '阿曼', YE: '也门', EG: '埃及', LY: '利比亚', TN: '突尼斯', DZ: '阿尔及利亚',
    MA: '摩洛哥', SD: '苏丹', ET: '埃塞俄比亚', KE: '肯尼亚', TZ: '坦桑尼亚', UG: '乌干达',
    NG: '尼日利亚', GH: '加纳', SN: '塞内加尔', CI: '科特迪瓦', CM: '喀麦隆', ZA: '南非',
    ZW: '津巴布韦', ZM: '赞比亚', AO: '安哥拉', MZ: '莫桑比克', MG: '马达加斯加', MU: '毛里求斯',
    AF: '阿富汗', AL: '阿尔巴尼亚', BA: '波黑', MK: '北马其顿', ME: '黑山', MT: '马耳他',
    AD: '安道尔', MC: '摩纳哥', SM: '圣马力诺', VA: '梵蒂冈', LI: '列支敦士登'
  };

  var CATEGORY_ZH = {
    auto: '汽车', animation: '动画', business: '财经', classic: '经典', comedy: '喜剧',
    cooking: '美食', culture: '文化', documentary: '纪录片', education: '教育',
    entertainment: '娱乐', family: '家庭', general: '综合', interactive: '互动', kids: '少儿',
    legislative: '政务', lifestyle: '生活', movies: '电影', music: '音乐', news: '新闻',
    outdoor: '户外', public: '公共', relax: '休闲', religious: '宗教', series: '剧集',
    science: '科学', shop: '购物', sports: '体育', travel: '旅游', weather: '天气',
    woman: '女性', xxx: '成人'
  };

  var REGION_ZH = {
    AFR: '非洲', AMER: '美洲', APAC: '亚太', ARAB: '阿拉伯世界', ASEAN: '东南亚国家联盟',
    ASIA: '亚洲', BALKAN: '巴尔干', BENELUX: '比荷卢', CARIB: '加勒比', CAS: '中亚',
    CEE: '中东欧', CENAMER: '中美洲', CEU: '中欧', CIS: '独联体', EAF: '东非', EAS: '东亚',
    EMEA: '欧洲、中东与非洲', EU: '欧盟', EUR: '欧洲', GCC: '海湾合作委员会',
    HISPAM: '西班牙语美洲', LAC: '拉丁美洲与加勒比', LATAM: '拉丁美洲', MAGHREB: '马格里布',
    MENA: '中东与北非', MIDEAST: '中东', NAM: '北美', NEU: '北欧', NORAM: '北美洲',
    NORD: '北欧五国', OCE: '大洋洲', SAF: '南部非洲', SAS: '南亚', SEA: '东南亚',
    SER: '南欧', SOUTHAM: '南美洲', SSA: '撒哈拉以南非洲', UN: '联合国', WAF: '西非',
    WAS: '西亚', WER: '西欧', WW: '全球'
  };

  var LANGUAGE_ZH = {
    zho: '中文', eng: '英语', jpn: '日语', kor: '韩语', fra: '法语', deu: '德语',
    spa: '西班牙语', rus: '俄语', ita: '意大利语', por: '葡萄牙语', nld: '荷兰语',
    ara: '阿拉伯语', hin: '印地语', ben: '孟加拉语', tur: '土耳其语', vie: '越南语',
    tha: '泰语', ind: '印尼语', msa: '马来语', fil: '菲律宾语', pol: '波兰语',
    ces: '捷克语', slk: '斯洛伐克语', hun: '匈牙利语', ron: '罗马尼亚语', ell: '希腊语',
    swe: '瑞典语', nor: '挪威语', dan: '丹麦语', fin: '芬兰语', ukr: '乌克兰语',
    srp: '塞尔维亚语', hrv: '克罗地亚语', bul: '保加利亚语', heb: '希伯来语',
    fas: '波斯语', urd: '乌尔都语', tam: '泰米尔语', tel: '泰卢固语', mar: '马拉地语',
    guj: '古吉拉特语', pan: '旁遮普语', mal: '马拉雅拉姆语', kan: '卡纳达语',
    sin: '僧伽罗语', nep: '尼泊尔语', khm: '高棉语', lao: '老挝语', mya: '缅甸语',
    mon: '蒙古语', kaz: '哈萨克语', uzb: '乌兹别克语', aze: '阿塞拜疆语',
    geo: '格鲁吉亚语', hye: '亚美尼亚语', cat: '加泰罗尼亚语', eus: '巴斯克语',
    glg: '加利西亚语', slv: '斯洛文尼亚语', lit: '立陶宛语', lav: '拉脱维亚语',
    est: '爱沙尼亚语', isl: '冰岛语', gle: '爱尔兰语', cym: '威尔士语', mlt: '马耳他语',
    sqi: '阿尔巴尼亚语', mkd: '马其顿语', bos: '波斯尼亚语', pus: '普什图语',
    prd: '波斯语', tuk: '土库曼语', smo: '萨摩亚语', afr: '南非荷兰语', amh: '阿姆哈拉语',
    hau: '豪萨语', yor: '约鲁巴语', zul: '祖鲁语', xho: '科萨语', som: '索马里语',
    swa: '斯瓦希里语', mfe: '毛里求斯克里奥尔语', hat: '海地克里奥尔语'
  };

  /** 画质写法归一 */
  var QUALITY_MAP = {
    '4k': '2160p', 'uhd': '2160p', '2160p': '2160p', '1440p': '1440p',
    'fhd': '1080p', '1080p': '1080p', '1080i': '1080p',
    '720p': '720p', '576p': '576p', '540p': '540p', '480p': '480p',
    '360p': '360p', '240p': '240p', 'hd': 'HD', 'sd': 'SD'
  };

  /* ==========================================================
   * 2. 基础工具
   * ========================================================== */

  /**
   * 播放策略选择（纯函数，便于测试）。
   * 参考 hls.js README：优先 Hls.isSupported()，其次原生 HLS，都没有则无法在网页内播放。
   */
  function choosePlaybackStrategy(env) {
    env = env || {};
    if (env.hlsSupported) return 'hls';
    if (env.nativeHls) return 'native';
    return 'none';
  }

  /** 稳定哈希（FNV 变体双通道），不依赖 crypto，浏览器与 Node 结果一致 */
  function hashId(str) {
    var s = String(str == null ? '' : str);
    var h1 = 0x811c9dc5, h2 = 0x01000193;
    for (var i = 0; i < s.length; i++) {
      var c = s.charCodeAt(i);
      h1 ^= c; h1 = Math.imul(h1, 0x01000193) >>> 0;
      h2 ^= (c + i) & 0xffff; h2 = Math.imul(h2, 0x85ebca6b) >>> 0;
    }
    return ('00000000' + (h1 >>> 0).toString(16)).slice(-8) +
           ('00000000' + (h2 >>> 0).toString(16)).slice(-8);
  }

  function pad2(n) { return (n < 10 ? '0' : '') + n; }

  function fmtBytes(bytes) {
    var b = Number(bytes) || 0;
    if (b < 1024) return b + ' B';
    if (b < 1024 * 1024) return (b / 1024).toFixed(1) + ' KB';
    if (b < 1024 * 1024 * 1024) return (b / 1024 / 1024).toFixed(2) + ' MB';
    return (b / 1024 / 1024 / 1024).toFixed(2) + ' GB';
  }

  function fmtTime(ts) {
    if (!ts) return '—';
    var d = new Date(ts);
    return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()) +
      ' ' + pad2(d.getHours()) + ':' + pad2(d.getMinutes());
  }

  function fmtAgo(ts, now) {
    if (!ts) return '从未';
    var diff = (now || Date.now()) - ts;
    if (diff < 0) diff = 0;
    var min = Math.floor(diff / 60000);
    if (min < 1) return '刚刚';
    if (min < 60) return min + ' 分钟前';
    var h = Math.floor(min / 60);
    if (h < 24) return h + ' 小时前';
    var d = Math.floor(h / 24);
    if (d < 30) return d + ' 天前';
    return fmtTime(ts);
  }

  function fmtDuration(ms) {
    var s = Math.max(0, Math.round(ms / 1000));
    if (s < 60) return s + ' 秒';
    var m = Math.floor(s / 60);
    if (m < 60) return m + ' 分 ' + (s % 60) + ' 秒';
    var h = Math.floor(m / 60);
    return h + ' 小时 ' + (m % 60) + ' 分';
  }

  function union(a, b) {
    var out = [];
    var seen = Object.create(null);
    (a || []).concat(b || []).forEach(function (v) {
      if (v == null || v === '') return;
      var k = String(v);
      if (seen[k]) return;
      seen[k] = 1;
      out.push(v);
    });
    return out;
  }

  function isEmptyVal(v) {
    if (v === null || v === undefined || v === '') return true;
    if (Array.isArray(v)) return v.length === 0;
    if (v === false) return true;
    return false;
  }

  /* ==========================================================
   * 3. 地址处理与去重
   * ========================================================== */

  function schemeOf(url) {
    var m = /^\s*([a-zA-Z][a-zA-Z0-9+.\-]*):/.exec(String(url || ''));
    return m ? (m[1].toLowerCase() + ':') : '';
  }

  function isStreamUrl(url) {
    return STREAM_SCHEMES.indexOf(schemeOf(url)) >= 0;
  }

  function isFetchableUrl(url) {
    return FETCH_SCHEMES.indexOf(schemeOf(url)) >= 0;
  }

  /**
   * 地址归一化——去重的唯一依据。
   * 规则：去空白 → 协议/主机小写 → 去掉默认端口 → 去掉锚点 → 查询参数排序 → 去掉根路径尾斜杠。
   * 不改动路径大小写与参数值，避免把语义不同的地址误判为重复。
   */
  function normalizeUrl(raw) {
    if (typeof raw !== 'string') return '';
    var s = raw.trim();
    if (!s) return '';
    try {
      var u = new URL(s);
      u.hash = '';
      u.hostname = u.hostname.toLowerCase();
      if ((u.protocol === 'http:' && u.port === '80') || (u.protocol === 'https:' && u.port === '443')) u.port = '';
      var entries = [];
      u.searchParams.forEach(function (v, k) { entries.push([k, v]); });
      if (entries.length) {
        entries.sort(function (a, b) {
          if (a[0] !== b[0]) return a[0] < b[0] ? -1 : 1;
          return a[1] < b[1] ? -1 : (a[1] > b[1] ? 1 : 0);
        });
        var sp = new URLSearchParams();
        entries.forEach(function (e) { sp.append(e[0], e[1]); });
        u.search = sp.toString();
      }
      var out = u.toString();
      if (u.pathname === '/' && out.charAt(out.length - 1) === '/') out = out.slice(0, -1);
      return out;
    } catch (e) {
      return s.replace(/\s+/g, '');
    }
  }

  /* ==========================================================
   * 4. 解析器
   * ========================================================== */

  /** 从 #EXTINF 行中取出标题（引号内的逗号不算分隔符） */
  function splitExtInf(line) {
    var inQ = false;
    for (var i = 0; i < line.length; i++) {
      var c = line.charAt(i);
      if (c === '"') inQ = !inQ;
      else if (c === ',' && !inQ) return line.slice(i + 1).trim();
    }
    return '';
  }

  /** tvg-id 形如 "ABNChina.us@SD" → 频道 ID / 国家码 / 信号源 */
  function parseTvgId(tvgId) {
    var s = String(tvgId || '').trim();
    if (!s) return { channelId: '', country: '', feed: '', raw: '' };
    var at = s.lastIndexOf('@');
    var feed = at >= 0 ? s.slice(at + 1) : '';
    var base = at >= 0 ? s.slice(0, at) : s;
    var dot = base.lastIndexOf('.');
    var country = '';
    if (dot >= 0) {
      var c = base.slice(dot + 1);
      if (/^[a-zA-Z]{2}$/.test(c)) country = c.toUpperCase();
    }
    return { channelId: base, country: country, feed: feed, raw: s };
  }

  /** 名称尾部常带画质，如 "ABN China (720p)" */
  function extractQuality(name) {
    var s = String(name || '').trim();
    var m = /\s*[(（]\s*(2160p|4k|1440p|1080p|1080i|720p|576p|540p|480p|360p|240p|hd|sd|fhd|uhd)\s*[)）]\s*$/i.exec(s);
    if (!m) return { name: s, quality: '' };
    var q = QUALITY_MAP[m[1].toLowerCase()] || m[1];
    return { name: s.slice(0, m.index).trim(), quality: q };
  }

  function guessRadio(name, url) {
    return /\bradio\b/i.test(String(name || '')) || /\/radio|\.radio\.|radio\//i.test(String(url || ''));
  }

  /**
   * 解析 M3U / M3U8 播放列表
   * 支持 #EXTINF 属性、#EXTVLCOPT 与 #KODIPROP 中的 UA / Referer。
   */
  /** 提取 m3u 头部声明的 EPG 地址（#EXTM3U x-tvg-url="..." 或 url-tvg="..."） */
  function parseM3uHeaderEpg(text) {
    var lines = String(text || '').replace(/^\uFEFF/, '').split(/\r?\n/);
    for (var i = 0; i < Math.min(lines.length, 30); i++) {
      var line = lines[i].trim();
      if (!/^#EXTM3U\b/i.test(line)) continue;
      var m = /(?:x-tvg-url|url-tvg)\s*=\s*"([^"]+)"/i.exec(line) || /(?:x-tvg-url|url-tvg)\s*=\s*([^\s]+)/i.exec(line);
      if (m) {
        var u = m[1].trim();
        return /^https?:\/\//i.test(u) ? u : '';
      }
    }
    return '';
  }

  function parseM3U(text) {
    var lines = String(text || '').replace(/^\uFEFF/, '').split(/\r?\n/);
    var items = [];
    var pending = null, ua = '', ref = '', extGroup = '';
    var attrRe = /([A-Za-z0-9_-]+)\s*=\s*"([^"]*)"/g;

    for (var i = 0; i < lines.length; i++) {
      var line = lines[i].trim();
      if (!line) continue;

      if (line.charAt(0) === '#') {
        if (/^#EXTINF/i.test(line)) {
          var attrs = {};
          var m;
          attrRe.lastIndex = 0;
          while ((m = attrRe.exec(line))) attrs[m[1].toLowerCase()] = m[2];
          pending = { attrs: attrs, title: splitExtInf(line) };
          ua = ''; ref = '';
        } else if (/^#EXTGRP/i.test(line)) {
          // 参考 iptv-playlist-parser：#EXTGRP 是 group-title 之外的另一种分组写法
          extGroup = line.slice(line.indexOf(':') + 1).trim();
        } else if (/^#EXTVLCOPT/i.test(line)) {
          var kv = line.slice(line.indexOf(':') + 1);
          var eq = kv.indexOf('=');
          if (eq > 0) {
            var k = kv.slice(0, eq).trim().toLowerCase();
            var v = kv.slice(eq + 1).trim();
            if (k === 'http-user-agent' || k === 'user-agent') ua = v;
            if (k === 'http-referrer' || k === 'http-referer' || k === 'referrer') ref = v;
          }
        } else if (/^#KODIPROP/i.test(line)) {
          var kv2 = line.slice(line.indexOf(':') + 1);
          var eq2 = kv2.indexOf('=');
          if (eq2 > 0) {
            var k2 = kv2.slice(0, eq2).trim().toLowerCase();
            var v2 = kv2.slice(eq2 + 1).trim();
            if (k2.indexOf('useragent') >= 0) ua = v2;
            if (k2.indexOf('referer') >= 0) ref = v2;
          }
        }
        continue;
      }

      if (!/^[a-zA-Z][a-zA-Z0-9+.\-]*:\/\//.test(line)) continue;

      var a = (pending && pending.attrs) || {};
      var tvgId = a['tvg-id'] || a['tvgid'] || '';
      var tid = parseTvgId(tvgId);
      var rawName = (pending && pending.title) || '';
      // 先剥标签（[Not 24/7] / [Geo-blocked]）再剥画质，两者常同时出现在名称尾部
      var lb = extractLabels(rawName);
      var q = extractQuality(lb.name || rawName);
      var name = q.name || lb.name || rawName || tid.channelId || line;
      var tvgName = a['tvg-name'] || a['tvgname'] || '';
      var altNames = tvgName && tvgName !== name ? [tvgName] : [];
      var rawLabels = lb.labels.slice();

      items.push({
        name: name,
        altNames: altNames,
        url: line,
        channelId: tid.channelId,
        tvgId: tvgId,
        feed: tid.feed,
        country: tid.country,
        // 参考 iptv-playlist-parser：group-title 优先，其次 #EXTGRP
        category: a['group-title'] || a['group'] || extGroup || '',
        // 参考 iptv-playlist-parser：lang 属性优先，其次才由国家推导
        language: a['lang'] || a['language'] || '',
        logo: a['tvg-logo'] || a['tvglogo'] || '',
        quality: q.quality,
        userAgent: ua,
        referrer: ref,
        labels: rawLabels,
        isRadio: guessRadio(name, line)
      });
      pending = null; ua = ''; ref = ''; extGroup = '';
    }
    return items;
  }

  /** 宽松的 JSON 条目解析：兼容多种字段命名 */
  function parseJsonItems(data) {
    var arr = null;
    if (Array.isArray(data)) arr = data;
    else if (data && typeof data === 'object') {
      if (Array.isArray(data.items)) arr = data.items;
      else if (Array.isArray(data.data)) arr = data.data;
      else if (Array.isArray(data.streams)) arr = data.streams;
      else if (Array.isArray(data.channels)) arr = data.channels;
      else if (Array.isArray(data.list)) arr = data.list;
    }
    if (!arr) return [];

    var out = [];
    arr.forEach(function (o) {
      if (!o || typeof o !== 'object') return;
      var url = o.url || o.stream || o.stream_url || o.link || o.src || o.address || '';
      if (typeof url !== 'string' || !url.trim()) return;
      var name = o.name || o.title || o.channel || o.channel_name || o.display_name || '';
      out.push({
        name: String(name || '').trim(),
        url: url.trim(),
        channelId: o.channelId || o.channel_id || o.id || '',
        feed: o.feed || '',
        country: o.country || o.cc || o.country_code || '',
        category: o.category || o.categories || o.group || o.group_title || '',
        logo: o.logo || o.tvg_logo || o.icon || '',
        quality: o.quality || '',
        language: o.language || o.lang || '',
        labels: Array.isArray(o.labels) ? o.labels : [],
        userAgent: o.userAgent || o.user_agent || '',
        referrer: o.referrer || o.referer || '',
        website: o.website || '',
        altNames: Array.isArray(o.altNames) ? o.altNames : (Array.isArray(o.alt_names) ? o.alt_names : []),
        isNsfw: !!(o.isNsfw || o.is_nsfw || o.nsfw),
        isRadio: typeof o.isRadio === 'boolean' ? o.isRadio : guessRadio(name, url),
        favorite: !!o.favorite,
        tags: Array.isArray(o.tags) ? o.tags : [],
        note: typeof o.note === 'string' ? o.note : '',
        // 以下字段仅在本工具导出的完整记录中出现，用于无损回读
        altUrls: Array.isArray(o.altUrls) ? o.altUrls : [],
        status: o.status || '',
        statusCode: o.statusCode == null ? null : o.statusCode,
        statusNote: typeof o.statusNote === 'string' ? o.statusNote : '',
        statusAt: o.statusAt || null,
        firstSeen: o.firstSeen || null,
        lastSeen: o.lastSeen || null,
        sourceGroups: (o.sourceGroups && typeof o.sourceGroups === 'object') ? o.sourceGroups : {},
        _full: !!o.normUrl
      });
    });
    return out;
  }

  /* ---------- 混杂文本提取 / 标签 / 国内频道归组 ---------- */

  // 明显不是媒体流的资源：从论坛文本里提取时排除图片、脚本、网页与文档链接
  var NON_MEDIA_EXT = /\.(?:jpg|jpeg|png|gif|webp|bmp|ico|svg|css|js|pdf|docx?|xlsx?|pptx?|zip|rar|7z|tar|gz|html?|php|asp|aspx|jsp|txt|exe|apk|dmg|deb)(?:[?#]|$)/i;
  var URL_SCAN_RE = /((?:https?|rtmps?|rtsp|mms|udp|srt):\/\/[^\s<>"'\u3000\uFF01\uFF0C\u3002\uFF1B\u3001\uFF08\uFF09\u3010\u3011|\\]+)/gi;
  var TAIL_PUNCT = /[)\]】》>），。；、！？!?,;:>"'`]+$/;

  function decodeEntities(s) {
    return String(s || '')
      .replace(/&amp;/gi, '&')
      .replace(/&lt;/gi, '<').replace(/&gt;/gi, '>')
      .replace(/&quot;/gi, '"')
      .replace(/&#(?:39|x27);|&apos;/gi, "'")
      .replace(/&nbsp;/gi, ' ');
  }

  function trimUrlTail(u) {
    var s = String(u || ''), prev;
    do { prev = s; s = s.replace(TAIL_PUNCT, ''); } while (s !== prev);
    return s;
  }

  /** 从地址之前的同行文字猜频道名：支持「央视一套：url」与 markdown「[央视一套](url)」 */
  function nameBeforeUrl(text, pos) {
    var before = String(text || '').slice(0, pos);
    var ls = Math.max(before.lastIndexOf('\n'), before.lastIndexOf('\r')) + 1;
    var line = before.slice(ls).trim();
    // Markdown 链接文字：[名称](url) —— 取方括号内的文字
    var md = /\[([^\]\n]{1,60})\]\([^)]*$/.exec(line);
    if (md) return md[1].trim();
    // 「名称：url」或「名称: url」—— 冒号可能正好是行尾
    var colon = Math.max(line.lastIndexOf('：'), line.lastIndexOf(':'));
    if (colon >= 0) {
      var head = line.slice(0, colon).trim().replace(/^[\d\s.\-、)）]+/, '').trim();
      if (head && head.length <= 40 && !/:\/\//.test(head)) return head;
    }
    // 「名称,url」—— 行尾正是逗号（逗号后紧跟地址，逗号前即名称）
    // 不带此规则时，"湖南卫视 HD,http://…" 会被误取成 "HD"
    if (/[,，]\s*$/.test(line)) {
      var comma = Math.max(line.lastIndexOf('，'), line.lastIndexOf(','));
      var head2 = line.slice(0, comma).trim().replace(/^[\d\s.\-、)）]+/, '').trim();
      if (head2 && head2.length <= 40 && !/:\/\//.test(head2)) return head2;
    }
    // 否则先剥掉行内方括号标签（[高清] / [Not 24/7]），再取最后一段
    var cleaned = line.replace(/[\[【][^\]】]{1,40}[\]】]/g, ' ').trim();
    var seg = cleaned.split(/[\s,，;；|｜、]+/).filter(Boolean).pop() || '';
    seg = seg.replace(/^[\[【(（"'`]+/, '').replace(/[】)）\]"'`：:]+$/, '').trim();
    if (!seg || seg.length > 40 || /:\/\//.test(seg)) return '';
    return seg;
  }

  /**
   * 从任意混杂文本中提取流地址：论坛帖子、markdown、HTML 片段、聊天记录均可。
   * 返回 [{ url, name, index }]，按出现顺序、按地址去重。
   * 只做中立的提取与归类，不判断版权，也不预置任何来源。
   */
  function extractStreamUrls(text) {
    var src = decodeEntities(String(text || ''));
    var out = [], seen = Object.create(null), m, guard = 0;
    URL_SCAN_RE.lastIndex = 0;
    while ((m = URL_SCAN_RE.exec(src)) && guard++ < 5000) {
      var u = trimUrlTail(m[1]);
      if (!isStreamUrl(u)) continue;
      if (NON_MEDIA_EXT.test(u)) continue;
      var key = normalizeUrl(u) || u;
      if (seen[key]) continue;
      seen[key] = 1;
      var ls = Math.max(src.lastIndexOf('\n', m.index), src.lastIndexOf('\r', m.index)) + 1;
      var le = src.indexOf('\n', m.index); if (le < 0) le = src.length;
      out.push({
        url: u,
        name: nameBeforeUrl(src, m.index),
        rawLine: src.slice(ls, m.index),
        index: m.index
      });
    }
    return out;
  }

  /** 把名称尾部的方括号标记（Not 24/7、Geo-blocked 等）抽到 labels */
  var LABEL_TAIL_RE = /[\s]*[\[【(（]\s*([^\[\]【】()（）]{1,40}?)\s*[\]】)）]\s*$/;
  function extractLabels(name) {
    var s = String(name || '').trim(), labels = [];
    for (var g = 0; g < 8; g++) {
      var m = LABEL_TAIL_RE.exec(s);
      if (!m) break;
      var v = m[1].trim();
      if (/^(2160p|4k|1440p|1080p|1080i|720p|576p|540p|480p|360p|240p|hd|sd|fhd|uhd)$/i.test(v)) break;
      s = s.slice(0, m.index).trim();
      if (v && labels.indexOf(v) < 0) labels.push(v);
    }
    return { name: s, labels: labels };
  }

  var SATELLITE_WORD_RE = /卫视|Satellite\s*TV|BRTV|SMG|Dragon\s*TV|TVB|凤凰/i;
  var SATELLITE_NAME_RE = /Beijing|Shanghai|东方|Tianjin|Chongqing|Hebei|Shanxi|Inner Mongolia|Liaoning|Jilin|Heilongjiang|Jiangsu|Zhejiang|Anhui|Fujian|Jiangxi|Shandong|Henan|Hubei|Hunan|Guangdong|Guangxi|Hainan|Sichuan|Guizhou|Yunnan|Tibet|Shaanxi|Gansu|Qinghai|Ningxia|Xinjiang|北京|上海|天津|重庆|河北|山西|内蒙古|辽宁|吉林|黑龙江|江苏|浙江|安徽|福建|江西|山东|河南|湖北|湖南|广东|广西|海南|四川|贵州|云南|西藏|陕西|甘肃|青海|宁夏|新疆/i;

  /** 国内频道层级：央视 / 卫视 / 地方台。仅作归组展示；调用方先确认 country=CN。 */
  function cnTier(name, channelId) {
    var s = String(name || '') + ' ' + String(channelId || '');
    if (/\bCCTV\b|央视|中央电视|CGTN|中国国际电视/i.test(s)) return '央视';
    if (SATELLITE_WORD_RE.test(s) || (SATELLITE_NAME_RE.test(s) && /\bTV\b|电视|卫视/i.test(s))) return '卫视';
    return '地方台';
  }

  /**
   * 纯文本 / 混杂文本导入。
   * 除整行地址外，支持论坛帖子里嵌在句子、markdown 链接、中文频道名后的地址。
   * "# 注释" 仍作为紧随其后地址的频道名提示。
   */
  function parseTxtUrls(text) {
    var src = String(text || '').replace(/^\uFEFF/, '');
    var lines = src.split(/\r?\n/);
    var comments = [];
    lines.forEach(function (ln, i) {
      var t = ln.trim();
      if (t.charAt(0) === '#') comments.push({ line: i, name: t.replace(/^#+\s*/, '') });
    });
    var lineEnds = [];
    var acc = 0;
    lines.forEach(function (ln) { acc += ln.length + 1; lineEnds.push(acc); });

    var found = extractStreamUrls(src);
    var out = [];
    found.forEach(function (f) {
      var lineIdx = 0;
      // lineEnds[i] 是第 i 行结束位置；地址起点落在哪一行，lineIdx 就指向哪一行
      while (lineIdx < lineEnds.length && lineEnds[lineIdx] <= f.index) lineIdx++;
      if (lineIdx >= lineEnds.length) lineIdx = lineEnds.length - 1;
      var name = f.name;
      if (!name) {
        // 注释只关联紧随其后、中间无空行以外内容的地址；遇到其他地址行即停止
        var note = '';
        for (var i = lineIdx - 1; i >= 0; i--) {
          var prev = lines[i].trim();
          if (!prev) continue;
          var c = comments.filter(function (x) { return x.line === i; })[0];
          if (c) { note = c.name; break; }
          break; // 其他非空行（如另一个地址）→ 不跨行关联
        }
        if (note) name = note;
      }
      if (!name) {
        try { name = new URL(f.url).hostname; } catch (e) { name = f.url; }
      }
      var q = extractQuality(name);
      // 标签可能在名称里，也可能留在地址之前的原文行里（被 nameBeforeUrl 剥离过）
      var fromName = extractLabels(q.name);
      var fromLine = extractLabels(f.rawLine || '');
      var allLabels = union(fromName.labels, fromLine.labels);
      out.push({
        name: fromName.name || name,
        altNames: [],
        url: f.url, channelId: '', feed: '', country: '', category: '',
        logo: '', quality: q.quality, labels: allLabels, userAgent: '', referrer: '',
        isRadio: guessRadio(fromName.name || name, f.url)
      });
    });
    return out;
  }

  /** 判断导入内容的格式 */
  function detectFormat(text) {
    var t = String(text || '').replace(/^\uFEFF/, '').trim();
    if (!t) return 'empty';
    if (/^#EXTM3U/i.test(t)) return 'm3u';
    if (t.charAt(0) === '{' || t.charAt(0) === '[') return 'json';
    // 纯地址列表（整行就是地址）仍判 txt；否则只要文本里能提取到流地址，就判为混杂文本
    if (/^[a-zA-Z][a-zA-Z0-9+.\-]*:\/\//.test(t)) return 'txt';
    if (extractStreamUrls(t).length) return 'mixed';
    return 'unknown';
  }

  /**
   * 统一导入入口
   * 返回 { format, items, full, warnings }；full 表示条目已是完整记录（含用户字段）。
   */
  function parseImport(text, dict) {
    var fmt = detectFormat(text);
    var warnings = [];
    var res = { format: fmt, items: [], full: false, warnings: warnings };

    if (fmt === 'empty') { warnings.push('内容为空'); return res; }
    if (fmt === 'unknown') {
      warnings.push('无法识别格式：既不是 M3U 播放列表，也不是 JSON 或地址列表');
      return res;
    }
    if (fmt === 'm3u') { res.items = parseM3U(text); }
    else if (fmt === 'txt' || fmt === 'mixed') {
      res.items = parseTxtUrls(text);
      if (fmt === 'mixed') warnings.push('已从混杂文本中提取地址：频道名按上下文推断，请核对后使用');
    }
    else if (fmt === 'json') {
      var data;
      try { data = JSON.parse(String(text).replace(/^\uFEFF/, '')); }
      catch (e) { warnings.push('JSON 解析失败：' + (e && e.message || e)); return res; }
      var isOurs = data && typeof data === 'object' && data.format === FORMAT_TAG;
      res.items = parseJsonItems(data);
      res.full = isOurs || res.items.some(function (x) { return x._full; });
      if (!res.items.length) warnings.push('JSON 中没有找到可用的直播地址（需要 url / stream / link 字段）');
    }
    var bad = res.items.filter(function (x) { return !isStreamUrl(x.url); }).length;
    if (bad) warnings.push('已忽略 ' + bad + ' 条非受支持协议的地址');
    res.items = res.items.filter(function (x) { return isStreamUrl(x.url); });
    return res;
  }

  /* ==========================================================
   * 5. 字典与记录构建
   * ========================================================== */

  function buildDict(countries, categories, regions) {
    // 远程数据里的键可能撞上 Object.prototype（如 __proto__），用无原型对象承字典
    var d = {
      countryName: Object.create(null), flag: Object.create(null), countryLanguages: Object.create(null),
      regionOf: Object.create(null), regionsOf: Object.create(null), regionName: Object.create(null),
      categoryName: Object.create(null), categoryByName: Object.create(null),
      countryList: [], categoryList: [], regionList: []
    };

    (countries || []).forEach(function (c) {
      var code = String(c.code || '').toUpperCase();
      if (!code) return;
      d.countryName[code] = COUNTRY_ZH[code] || c.name || code;
      d.flag[code] = c.flag || '';
      d.countryLanguages[code] = (c.languages || []).slice();
      d.countryList.push({ code: code, name: d.countryName[code], en: c.name || '', flag: d.flag[code] });
    });

    (categories || []).forEach(function (c) {
      var id = String(c.id || '').toLowerCase();
      if (!id) return;
      d.categoryName[id] = CATEGORY_ZH[id] || c.name || id;
      d.categoryByName[id] = id;
      d.categoryByName[String(c.name || '').toLowerCase()] = id;
      d.categoryByName[d.categoryName[id].toLowerCase()] = id;
      d.categoryList.push({
        id: id, name: d.categoryName[id], en: c.name || '',
        desc: c.description || '', nsfw: id === 'xxx'
      });
    });

    (regions || []).forEach(function (r) {
      var code = String(r.code || '').toUpperCase();
      if (!code) return;
      d.regionName[code] = REGION_ZH[code] || r.name || code;
      d.regionList.push({ code: code, name: d.regionName[code], en: r.name || '' });
      (r.countries || []).forEach(function (cc) {
        var k = String(cc).toUpperCase();
        if (!d.regionsOf[k]) d.regionsOf[k] = [];
        if (d.regionsOf[k].indexOf(code) < 0) d.regionsOf[k].push(code);
      });
    });

    // 主要区域：优先取大洲级，避免显示成"全球""联合国"这类无信息量的区域
    var PRIMARY = ['APAC', 'AMER', 'AFR', 'EUR'];
    Object.keys(d.regionsOf).forEach(function (cc) {
      var arr = d.regionsOf[cc];
      var hit = PRIMARY.filter(function (x) { return arr.indexOf(x) >= 0; });
      d.regionOf[cc] = hit[0] || arr[0] || '';
    });

    var zhSort = function (a, b) { return String(a.name).localeCompare(String(b.name), 'zh-Hans-CN'); };
    d.countryList.sort(zhSort);
    d.categoryList.sort(zhSort);
    d.regionList.sort(function (a, b) {
      var ia = PRIMARY.indexOf(a.code), ib = PRIMARY.indexOf(b.code);
      if (ia >= 0 || ib >= 0) return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib);
      return zhSort(a, b);
    });

    return d;
  }

  /**
   * 解析「来源自带分组」的原文列表。
   * 与 normalizeCategories 的区别：这里保留原文（不翻译、不改小写），
   * 因为中文分组名（如 vbskycn 的「央视频道」）本身就是筛选依据，不能被归一改写。
   */
  function parseSourceGroups(input) {
    if (!input) return [];
    var parts = Array.isArray(input) ? input : String(input).split(/[;,，、|/]+/);
    var out = [];
    parts.forEach(function (p) {
      var s = String(p == null ? '' : p).trim();
      if (s && out.indexOf(s) < 0) out.push(s);
    });
    return out;
  }

  // 关键词自动分组：仅在来源没有有效自带分组时启用
  var AUTO_GROUP_PLACEHOLDERS = ['全部分组', '全部', '所有', '默认', '未分类', '其他', '其它', '无', '全部频道', '未知'];
  // 来源级 / 运营商级宏观标签：带这些词的单一分组等同于没分组
  var BULK_GROUP_TAGS = ['组播', '电信', '联通', '移动', '广电', '有线', 'iptv', '运营商', '默认', '全部', '所有', '直播源', '频道列表'];
  var AUTO_GROUP_RULES = [
    { name: '央视频道', test: function (n) { return /(CCTV|CGTN|央视)/i.test(n); } },
    { name: '卫视频道', test: function (n) { return /卫视/.test(n); } }
  ];
  var AUTO_GROUP_OTHER = '其他频道';

  /** 按频道名推断关键词分组名（央视 / 卫视 / 其他） */
  function autoGroupName(name) {
    var n = String(name || '');
    for (var i = 0; i < AUTO_GROUP_RULES.length; i++) {
      if (AUTO_GROUP_RULES[i].test(n)) return AUTO_GROUP_RULES[i].name;
    }
    return AUTO_GROUP_OTHER;
  }

  /** 判断分组名是否为来源级兜底大分组（含来源标识或运营商/组播等宏观标签） */
  function isBulkGroup(name, srcKey, srcName) {
    var g = String(name || '').trim();
    if (AUTO_GROUP_PLACEHOLDERS.indexOf(g) >= 0) return true;
    var lower = g.toLowerCase();
    if (srcKey && lower.indexOf(String(srcKey).toLowerCase()) >= 0) return true;
    if (srcName && lower.indexOf(String(srcName).toLowerCase()) >= 0) return true;
    for (var i = 0; i < BULK_GROUP_TAGS.length; i++) {
      if (lower.indexOf(BULK_GROUP_TAGS[i]) >= 0) return true;
    }
    return false;
  }

  /** 判断一组分组名里是否存在「有效」分组（排除占位名） */
  function hasEffectiveGroup(groups) {
    if (!Array.isArray(groups)) return false;
    for (var i = 0; i < groups.length; i++) {
      var g = String(groups[i] || '').trim();
      if (!g) continue;
      if (AUTO_GROUP_PLACEHOLDERS.indexOf(g) >= 0) continue;
      return true;
    }
    return false;
  }

  /**
   * 若某来源下所有频道均无有效来源分组，或仅有一个来源级兜底大分组
   * （如「广东广州组播 广东电信」），则按关键词为它们自动打 3 组。
   * 就地修改 items 的 sourceGroups[srcKey]，返回是否应用与分到的组名计数。
   */
  function ensureAutoGroups(items, srcKey, srcName) {
    if (!Array.isArray(items) || !items.length || !srcKey) return { applied: false, counts: {} };
    var allGroups = [];
    items.forEach(function (it) {
      var gs = it.sourceGroups && it.sourceGroups[srcKey];
      (Array.isArray(gs) ? gs : []).forEach(function (g) {
        g = String(g || '').trim();
        if (g && allGroups.indexOf(g) < 0) allGroups.push(g);
      });
    });
    // 只有一个分组且是来源级/运营商级宏观标签时，等同无有效分组
    var singleBulk = allGroups.length === 1 && isBulkGroup(allGroups[0], srcKey, srcName);
    var anyEffective = !singleBulk && allGroups.some(function (g) {
      return AUTO_GROUP_PLACEHOLDERS.indexOf(g) < 0;
    });
    if (anyEffective) return { applied: false, counts: {} };
    var counts = Object.create(null);
    items.forEach(function (it) {
      var g = autoGroupName(it.name || it.altNames && it.altNames[0] || '');
      if (!it.sourceGroups || typeof it.sourceGroups !== 'object') it.sourceGroups = {};
      it.sourceGroups[srcKey] = [g];
      counts[g] = (counts[g] || 0) + 1;
    });
    return { applied: true, counts: counts };
  }

  /** 合并两个来源分组映射：同一来源 key 的分组取并集 */
  function mergeSourceGroups(base, inc) {
    var out = {};
    Object.keys(base || {}).forEach(function (k) {
      if (Array.isArray(base[k]) && base[k].length) out[k] = base[k].slice();
    });
    Object.keys(inc || {}).forEach(function (k) {
      if (!Array.isArray(inc[k]) || !inc[k].length) return;
      out[k] = out[k] ? union(out[k], inc[k]) : inc[k].slice();
    });
    return out;
  }

  /** 取某条目在指定来源下的分组名数组 */
  function groupsOfSource(item, sourceKey) {
    var m = item && item.sourceGroups;
    if (!m || !sourceKey) return [];
    return Array.isArray(m[sourceKey]) ? m[sourceKey] : [];
  }

  /** 某条目所有来源下的分组文本（用于搜索） */
  function allSourceGroupText(item) {
    var m = item && item.sourceGroups;
    if (!m) return '';
    var out = [];
    Object.keys(m).forEach(function (k) {
      if (Array.isArray(m[k])) out = out.concat(m[k]);
    });
    return out.join(' ');
  }

  /** 分类归一：接受 ID、英文名、中文名，可多值 */
  function normalizeCategories(input, dict) {
    if (!input) return [];
    var parts = Array.isArray(input) ? input : String(input).split(/[;,/、|]+/);
    var out = [];
    parts.forEach(function (p) {
      var s = String(p == null ? '' : p).trim();
      if (!s) return;
      var low = s.toLowerCase();
      var byName = dict && dict.categoryByName;
      var id = byName && byName[low] ? byName[low] : low.replace(/\s+/g, '-');
      if (out.indexOf(id) < 0) out.push(id);
    });
    return out;
  }

  function categoryLabel(cats, dict) {
    return (cats || []).map(function (c) {
      return (dict && dict.categoryName && dict.categoryName[c]) || CATEGORY_ZH[c] || c;
    }).join(' / ');
  }

  /** 由原始条目 + 来源 + 字典构建标准记录；地址不合法返回 null */
  function buildItem(raw, src, dict) {
    if (!raw || typeof raw.url !== 'string') return null;
    var url = raw.url.trim();
    if (!isStreamUrl(url)) return null;
    var norm = normalizeUrl(url);
    if (!norm) return null;

    dict = dict || {};
    var cc = String(raw.country || '').toUpperCase();
    var catRaw = raw.category != null ? raw.category : (raw.groupTitle != null ? raw.groupTitle : (raw.group || ''));
    var cats = normalizeCategories(catRaw, dict);
    // 来源自带分组：按来源 key 独立保存原文分组，不经翻译归一
    var sg = {};
    // JSON 无损回读：保留原记录里已按来源归属的分组
    if (raw.sourceGroups && typeof raw.sourceGroups === 'object') {
      Object.keys(raw.sourceGroups).forEach(function (k) {
        var arr = parseSourceGroups(raw.sourceGroups[k]);
        if (arr.length) sg[k] = arr;
      });
    }
    var srcKey = src && src.key ? String(src.key) : '';
    if (srcKey) {
      var ownGroups = parseSourceGroups(catRaw);
      if (ownGroups.length) {
        sg[srcKey] = sg[srcKey] ? union(sg[srcKey], ownGroups) : ownGroups;
      }
    }
    var regions = (dict.regionsOf && dict.regionsOf[cc]) || [];
    var primaryRegion = (dict.regionOf && dict.regionOf[cc]) || '';
    var lang = raw.language || ((dict.countryLanguages && dict.countryLanguages[cc]) || [])[0] || '';
    var now = Date.now();
    var name = String(raw.name || '').trim();

    return {
      id: hashId(norm),
      name: name || norm,
      altNames: Array.isArray(raw.altNames) ? raw.altNames.slice() : [],
      url: url,
      altUrls: Array.isArray(raw.altUrls) ? raw.altUrls.slice() : [],
      normUrl: norm,
      channelId: raw.channelId || '',
      tvgId: raw.tvgId || '',
      feed: raw.feed || '',

      country: cc,
      countryName: (dict.countryName && dict.countryName[cc]) || COUNTRY_ZH[cc] || cc,
      flag: (dict.flag && dict.flag[cc]) || '',
      region: primaryRegion,
      regionName: (dict.regionName && dict.regionName[primaryRegion]) || REGION_ZH[primaryRegion] || '',
      regions: regions.slice(),
      language: lang,
      languageName: LANGUAGE_ZH[lang] || lang,

      categories: cats,
      categoryName: categoryLabel(cats, dict),
      sourceGroups: sg,
      cnGroup: cc === 'CN' ? cnTier(name || raw.channelId || '', raw.channelId) : '',
      quality: raw.quality || '',
      labels: Array.isArray(raw.labels) ? raw.labels.slice() : [],
      isNsfw: !!raw.isNsfw,
      isRadio: !!raw.isRadio,
      logo: raw.logo || '',
      website: raw.website || '',

      userAgent: raw.userAgent || '',
      referrer: raw.referrer || '',

      status: 'unknown',
      statusCode: null,
      statusNote: '',
      statusAt: null,

      sources: src && src.key ? [src.key] : [],
      sourceNames: src && src.name ? [src.name] : [],
      dupCount: 1,
      firstSeen: now,
      lastSeen: now,

      favorite: !!raw.favorite,
      tags: Array.isArray(raw.tags) ? raw.tags.slice() : [],
      note: typeof raw.note === 'string' ? raw.note : ''
    };
  }

  /**
   * 合并同一地址的多条记录。
   * 原则：用户数据（收藏/标签/备注/检测结果）永远保留旧值；元数据"择非空者补全"。
   */
  function mergeItem(base, inc, dict) {
    var out = Object.assign({}, base);
    var SCALAR = ['name', 'altNames', 'channelId', 'tvgId', 'feed', 'country', 'countryName', 'flag',
      'region', 'regionName', 'language', 'languageName', 'categoryName', 'cnGroup', 'quality', 'logo', 'website',
      'userAgent', 'referrer', 'isNsfw', 'isRadio'];
    SCALAR.forEach(function (k) {
      if (isEmptyVal(out[k]) && !isEmptyVal(inc[k])) out[k] = inc[k];
    });
    // 名称：旧名像主机名而新名更像频道名时，采用新名
    if (inc.name && /^[a-z0-9.-]+\.[a-z]{2,}$/i.test(String(base.name || '')) && !/^[a-z0-9.-]+\.[a-z]{2,}$/i.test(String(inc.name))) {
      out.name = inc.name;
    }
    // 去重但不丢数据：被合并掉的原始地址进入备用地址，被合并掉的名称进入别名（仍可被搜索到）
    var altUrls = union(base.altUrls, inc.altUrls);
    [base.url, inc.url].forEach(function (u) {
      if (u && u !== out.url && altUrls.indexOf(u) < 0) altUrls.push(u);
    });
    out.altUrls = altUrls;
    var altNames = union(base.altNames, inc.altNames);
    [base.name, inc.name].forEach(function (n) {
      if (n && n !== out.name && altNames.indexOf(n) < 0) altNames.push(n);
    });
    out.altNames = altNames;
    out.categories = union(base.categories, inc.categories);
    out.categoryName = categoryLabel(out.categories, dict);
    out.sourceGroups = mergeSourceGroups(base.sourceGroups, inc.sourceGroups);
    out.regions = union(base.regions, inc.regions);
    out.labels = union(base.labels, inc.labels);
    out.sources = union(base.sources, inc.sources);
    out.sourceNames = union(base.sourceNames, inc.sourceNames);
    out.dupCount = out.sources.length || 1;
    out.firstSeen = Math.min(base.firstSeen || Infinity, inc.firstSeen || Infinity);
    out.lastSeen = Math.max(base.lastSeen || 0, inc.lastSeen || 0);
    // 旧记录里可能带完整字段（导入场景），保留用户态
    out.favorite = !!base.favorite;
    out.tags = Array.isArray(base.tags) ? base.tags : [];
    out.note = typeof base.note === 'string' ? base.note : '';
    return out;
  }

  /**
   * 批量并入现有集合。
   * 返回 { added, updated, merged, unchanged, invalid }
   */
  function mergeInto(map, incoming, dict) {
    var st = { added: 0, updated: 0, merged: 0, unchanged: 0, invalid: 0 };
    (incoming || []).forEach(function (inc) {
      if (!inc || !inc.id) { st.invalid++; return; }
      var ex = map.get(inc.id);
      if (!ex) { map.set(inc.id, inc); st.added++; return; }
      st.merged++;
      var before = JSON.stringify(ex);
      var m = mergeItem(ex, inc, dict);
      map.set(inc.id, m);
      if (JSON.stringify(m) !== before) st.updated++; else st.unchanged++;
    });
    return st;
  }

  /** 对数组做一次性去重（用于导入前的统计与演示） */
  function dedupeList(items, dict) {
    var map = new Map();
    var removed = 0;
    (items || []).forEach(function (it) {
      if (!it || !it.id) { removed++; return; }
      var ex = map.get(it.id);
      if (!ex) map.set(it.id, it);
      else { map.set(it.id, mergeItem(ex, it, dict)); removed++; }
    });
    return { list: Array.from(map.values()), removed: removed };
  }

  /* ==========================================================
   * 6. 检索
   * ========================================================== */

  /**
   * 检索语法：
   *   普通词：空格分隔，全部命中（AND）
   *   "短语"：整体匹配
   *   -词：排除
   */
  function buildQuery(q) {
    var s = String(q || '').trim();
    var phrases = [], words = [], excludes = [];
    var re = /(-?)"([^"]+)"|(\S+)/g, m;
    while ((m = re.exec(s))) {
      if (m[2] !== undefined) {
        (m[1] === '-' ? excludes : phrases).push(m[2].toLowerCase());
      } else {
        var w = m[3];
        if (w.charAt(0) === '-') { if (w.length > 1) excludes.push(w.slice(1).toLowerCase()); }
        else words.push(w.toLowerCase());
      }
    }
    return {
      phrases: phrases, words: words, excludes: excludes,
      empty: !phrases.length && !words.length && !excludes.length
    };
  }

  function haystack(it) {
    return [
      it.name, (it.altNames || []).join(' '), it.countryName, it.country,
      it.categoryName, it.cnGroup, (it.categories || []).join(' '), it.regionName,
      it.languageName, it.language, (it.sourceNames || []).join(' '),
      it.channelId, (it.tags || []).join(' '), it.note, it.url,
      (it.labels || []).join(' '), it.quality, allSourceGroupText(it)
    ].filter(Boolean).join(' \u0001 ').toLowerCase();
  }

  function matchItem(it, query, hay) {
    if (!query || query.empty) return true;
    var h = hay || haystack(it);
    var i;
    for (i = 0; i < query.excludes.length; i++) if (h.indexOf(query.excludes[i]) >= 0) return false;
    for (i = 0; i < query.phrases.length; i++) if (h.indexOf(query.phrases[i]) < 0) return false;
    for (i = 0; i < query.words.length; i++) if (h.indexOf(query.words[i]) < 0) return false;
    return true;
  }

  /* ==========================================================
   * 频道名归一化与相似度（用于识别同一频道的重复条目）
   * ========================================================== */

  // 画质/清晰度等后缀词，归一化时剔除
  // 注意：不收录「电视」「台」「台长」等易出现在地名词里的字（"台湾"→"湾" 会误伤）
  var NAME_NOISE = [
    '高清', '超清', '标清', '蓝光', '免费', '直播', '频道'
  ];
  // 英文画质标记只作为独立词移除，避免破坏 "HDSky" 这类含字母的台名
  // 刻意不含 4k/8k：数字频道名里 4K 常是编号的一部分（CCTV4K 是另一个台，不是 CCTV4 的画质版）
  var NAME_NOISE_EN = ['hd', 'fhd', 'uhd', 'sd', 'hq', 'tv', 'live'];

  /**
   * 把频道名归一化为"比较键"：
   * 去括号内容、去画质后缀、去空格与标点、全角转半角、统一小写。
   * 例："湖南卫视 HD" / "湖南卫视（高清）" / "湖南 卫视" → "湖南卫视"
   */
  function normalizeChannelName(raw) {
    var s = String(raw == null ? '' : raw);
    // 全角转半角
    s = s.replace(/[\uFF01-\uFF5E]/g, function (c) {
      return String.fromCharCode(c.charCodeAt(0) - 0xFEE0);
    }).replace(/\u3000/g, ' ');
    // 去掉括号中的内容（可能是画质、语言、地区标注）
    s = s.replace(/[（(\[【][^）)\]】]*[）)\]】]/g, ' ');
    // 去掉中文画质后缀词
    NAME_NOISE.forEach(function (w) {
      var re = new RegExp(w, 'g');
      s = s.replace(re, ' ');
    });
    // 去掉英文画质标记（作为独立词，前后不是字母）
    NAME_NOISE_EN.forEach(function (w) {
      var re = new RegExp('(^|[^a-z0-9])' + w + '($|[^a-z0-9])', 'gi');
      s = s.replace(re, function (m, a, b) { return a && b ? ' ' + b : (a || b || ' '); });
    });
    // 只保留字母、数字与中文
    s = s.replace(/[^\u4e00-\u9fa5a-z0-9]+/gi, '');
    return s.toLowerCase();
  }

  /**
   * 两条频道名是否指向同一频道。
   * 判定标准：归一化后完全相同。
   *
   * 刻意不用「前缀包含」规则——那会把 CGTN 与 CGTN阿语、CCTV4 与 CCTV4K
   * 这类不同频道误判为同一个（它们前缀相同但确实是不同台）。
   * 归一化已能覆盖真正的同名变体：
   *   "湖南卫视" / "湖南卫视 HD" / "湖南卫视（高清）" → 湖南卫视
   *   "CCTV-1" / "CCTV1"                          → cctv1
   */
  function sameChannelName(a, b) {
    var x = normalizeChannelName(a);
    var y = normalizeChannelName(b);
    if (!x || !y) return false;
    return x === y;
  }

  /**
   * 在一组频道里找出"同名近似"的簇。
   * 按归一化键直接分组（同键必然同名），返回 [{ key, items: [item...] }]。
   */
  function clusterByName(items) {
    var list = items || [];
    var buckets = Object.create(null);
    var order = [];
    for (var i = 0; i < list.length; i++) {
      var it = list[i];
      var key = normalizeChannelName(it.name);
      if (!key) continue;
      if (!buckets[key]) { buckets[key] = []; order.push(key); }
      buckets[key].push(it);
    }
    return order
      .filter(function (k) { return buckets[k].length > 1; })
      .map(function (k) { return { key: k, items: buckets[k] }; });
  }

  /** 可用性评分：已确认可用优先，其次未检测/无法验证，确认不可用垫底；Geo-blocked / 非全天降权 */
  function availabilityScore(it) {
    var base = { ok: 4, unknown: 3, blocked: 2, checking: 2, fail: 0 }[it.status];
    if (base == null) base = 3;
    var labels = (it.labels || []).join(' ');
    if (/geo.?block/i.test(labels)) base -= 0.6;
    if (/not\s*24/i.test(labels)) base -= 0.2;
    // 同一档内，最近检测过的更靠前
    return base + (it.statusAt ? 0.01 : 0);
  }

  var SORTERS = {
    name: function (a, b) { return String(a.name).localeCompare(String(b.name), 'zh-Hans-CN'); },
    availability: function (a, b) {
      var d = availabilityScore(b) - availabilityScore(a);
      if (Math.abs(d) > 0.0001) return d;
      return String(a.name).localeCompare(String(b.name), 'zh-Hans-CN');
    },
    country: function (a, b) { return String(a.countryName).localeCompare(String(b.countryName), 'zh-Hans-CN'); },
    quality: function (a, b) {
      var ia = QUALITY_ORDER.indexOf(a.quality), ib = QUALITY_ORDER.indexOf(b.quality);
      return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib);
    },
    status: function (a, b) { return STATUS_KEYS.indexOf(a.status) - STATUS_KEYS.indexOf(b.status); },
    firstSeen: function (a, b) { return (a.firstSeen || 0) - (b.firstSeen || 0); },
    lastSeen: function (a, b) { return (a.lastSeen || 0) - (b.lastSeen || 0); },
    statusAt: function (a, b) { return (a.statusAt || 0) - (b.statusAt || 0); }
  };

  function sortItems(items, key, dir) {
    var fn = SORTERS[key] || SORTERS.name;
    var out = items.slice().sort(fn);
    if (dir === 'desc') out.reverse();
    return out;
  }

  /* ==========================================================
   * 7. 导出
   * ========================================================== */

  function exportValue(it, key) {
    var v = it[key];
    if (Array.isArray(v)) return v.join(';');
    if (key === 'sourceGroups' && v && typeof v === 'object') {
      var seg = [];
      Object.keys(v).forEach(function (k) {
        if (Array.isArray(v[k]) && v[k].length) seg.push(k + ': ' + v[k].join(';'));
      });
      return seg.join(' | ');
    }
    if (typeof v === 'boolean') return v ? '是' : '否';
    if (key === 'status') return (STATUS[v] && STATUS[v].label) || v || '';
    if (key === 'statusAt' || key === 'firstSeen' || key === 'lastSeen') return v ? fmtTime(v) : '';
    if (v == null) return '';
    return String(v);
  }

  function toCSV(items, fields) {
    var cols = fields || EXPORT_FIELDS;
    var esc = function (v) {
      var s = v == null ? '' : String(v);
      return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
    };
    var rows = [cols.map(function (c) { return esc(c.label || c.key); }).join(',')];
    (items || []).forEach(function (it) {
      rows.push(cols.map(function (c) { return esc(exportValue(it, c.key)); }).join(','));
    });
    return rows.join('\r\n');
  }

  function m3uAttr(v) {
    return String(v == null ? '' : v).replace(/"/g, "'").replace(/[\r\n]/g, ' ');
  }

  /** 生成可直接给播放器使用的 M3U；传入 dict 可让 group-title 用中文分类名 */
  function toM3U(items, dict) {
    var out = ['#EXTM3U'];
    (items || []).forEach(function (it) {
      var attrs = ['-1'];
      if (it.channelId) attrs.push('tvg-id="' + m3uAttr(it.channelId) + '"');
      if (it.logo) attrs.push('tvg-logo="' + m3uAttr(it.logo) + '"');
      var group = it.categoryName ||
        (it.categories && it.categories.length ? categoryLabel(it.categories, dict) : '') ||
        it.countryName || '';
      if (group) attrs.push('group-title="' + m3uAttr(group) + '"');
      out.push('#EXTINF:' + attrs.join(' ') + ',' + String(it.name || '').replace(/[\r\n]/g, ' '));
      out.push(it.url);
    });
    return out.join('\n') + '\n';
  }

  /** 完整 JSON（可无损再导入，保留收藏/标签/备注/检测结果） */
  function toJSON(items, sources, meta) {
    return {
      format: FORMAT_TAG,
      version: FORMAT_VERSION,
      exportedAt: new Date().toISOString(),
      count: (items || []).length,
      meta: meta || {},
      sources: sources || [],
      items: items || []
    };
  }

  /* ==========================================================
   * 8. 网络层（注入 fetchImpl）
   * ========================================================== */

  function wrapProxy(prefix, url) {
    if (!prefix) return url;
    return prefix.indexOf('{url}') >= 0
      ? prefix.replace('{url}', encodeURIComponent(url))
      : prefix + encodeURIComponent(url);
  }

  function makeTimeout(ms) {
    if (typeof AbortController === 'undefined') {
      return { signal: undefined, done: function () {}, abort: function () {} };
    }
    var ctrl = new AbortController();
    var timer = setTimeout(function () { ctrl.abort(); }, ms);
    return {
      signal: ctrl.signal,
      done: function () { clearTimeout(timer); },
      abort: function () { clearTimeout(timer); try { ctrl.abort(); } catch (e) {} }
    };
  }

  function describeError(err) {
    if (!err) return '未知错误';
    if (err.name === 'AbortError') return '请求超时';
    var msg = String(err.message || err);
    if (/Failed to fetch|NetworkError|Load failed|network/i.test(msg)) {
      return '网络或跨域受限（浏览器禁止读取该地址）';
    }
    return msg;
  }

  /**
   * 取文本：先直连，失败且配置了代理时再走代理。
   * ctx: { fetchImpl, timeout, proxy, signal }
   */
  async function fetchText(url, ctx) {
    ctx = ctx || {};
    var f = ctx.fetchImpl || (typeof fetch !== 'undefined' ? fetch : null);
    if (!f) throw new Error('当前环境不支持 fetch');
    if (!isFetchableUrl(url)) throw new Error('仅支持 http/https 来源地址');

    var attempts = [{ url: url, via: 'direct' }];
    if (ctx.proxy) attempts.push({ url: wrapProxy(ctx.proxy, url), via: 'proxy' });

    var lastErr = null;
    for (var i = 0; i < attempts.length; i++) {
      var a = attempts[i];
      var t = makeTimeout(ctx.timeout || 20000);
      try {
        // MDN：no-cache 会做条件请求（ETag / If-None-Match），未变更时走 304 + 本地缓存；
        // no-store 则完全绕过缓存。抓取来源用 no-cache，探测仍用 no-store。
        var res = await f(a.url, { method: 'GET', signal: t.signal, cache: ctx.cache || 'no-cache', redirect: 'follow' });
        if (!res.ok) {
          lastErr = new Error('HTTP ' + res.status + (res.statusText ? ' ' + res.statusText : ''));
          if (res.status >= 400 && res.status < 500) break; // 4xx 不重试
          continue;
        }
        return await res.text();
      } catch (e) {
        lastErr = e;
      } finally {
        t.done();
      }
    }
    throw new Error(describeError(lastErr));
  }

  async function fetchJson(url, ctx) {
    var text = await fetchText(url, ctx);
    try { return JSON.parse(text.replace(/^\uFEFF/, '')); }
    catch (e) { throw new Error('返回内容不是合法 JSON：' + (e && e.message || e)); }
  }

  /* ---------- 来源执行器 ---------- */

  var IPTV_API_BASE = 'https://iptv-org.github.io/api/';
  var IPTV_PLAYLIST_BASE = 'https://iptv-org.github.io/iptv/';

  /**
   * 运行一个来源，返回标准记录数组。
   * src.type: m3u | txt | json | iptv-api
   */
  async function runSource(src, ctx) {
    ctx = ctx || {};
    var dict = ctx.dict;
    var prog = ctx.onProgress || function () {};

    if (src.type === 'm3u') {
      prog({ phase: 'download', label: '下载播放列表', source: src.key });
      var text = await fetchText(src.url, ctx);
      if (ctx.meta) ctx.meta.epgUrl = parseM3uHeaderEpg(text);
      prog({ phase: 'parse', label: '解析播放列表', source: src.key });
      var raws = parseM3U(text);
      return raws.map(function (r) { return buildItem(r, src, dict); }).filter(Boolean);
    }

    if (src.type === 'txt') {
      prog({ phase: 'download', label: '下载地址列表', source: src.key });
      var text = await fetchText(src.url, ctx);
      prog({ phase: 'parse', label: '解析地址列表', source: src.key });
      // TXT 源按混杂文本解析：整行地址或含地址的帖子文本均可
      var raws = parseTxtUrls(text);
      return raws.map(function (r) { return buildItem(r, src, dict); }).filter(Boolean);
    }

    if (src.type === 'json') {
      prog({ phase: 'download', label: '下载 JSON', source: src.key });
      var data = await fetchJson(src.url, ctx);
      prog({ phase: 'parse', label: '解析 JSON', source: src.key });
      return parseJsonItems(data).map(function (r) { return buildItem(r, src, dict); }).filter(Boolean);
    }

    if (src.type === 'iptv-api') return await runIptvApi(src, ctx);

    throw new Error('未知的来源类型：' + src.type);
  }

  /** iptv-org 官方 API：streams + channels 两张表按频道 ID 关联 */
  async function runIptvApi(src, ctx) {
    var dict = ctx.dict || {};
    var base = src.base || IPTV_API_BASE;
    ctx.onProgress && ctx.onProgress({ phase: 'download', label: '下载直播流列表', source: src.key });
    var streams = await fetchJson(base + 'streams.json', ctx);

    ctx.onProgress && ctx.onProgress({ phase: 'download', label: '下载频道元数据', source: src.key });
    var channels = await fetchJson(base + 'channels.json', ctx);

    ctx.onProgress && ctx.onProgress({ phase: 'parse', label: '关联频道信息', source: src.key });
    var chMap = Object.create(null);
    (channels || []).forEach(function (c) { if (c && c.id) chMap[c.id] = c; });

    var out = [];
    (streams || []).forEach(function (s) {
      if (!s || typeof s.url !== 'string') return;
      var ch = s.channel ? chMap[s.channel] : null;
      var raw = {
        name: (ch && ch.name) || s.title || '',
        altNames: (ch && ch.alt_names) || [],
        url: s.url,
        channelId: s.channel || '',
        feed: s.feed || '',
        country: (ch && ch.country) || '',
        category: (ch && ch.categories) || [],
        quality: s.quality || '',
        labels: s.labels || [],
        logo: '',
        website: (ch && ch.website) || '',
        userAgent: s.user_agent || '',
        referrer: s.referrer || '',
        isNsfw: !!(ch && ch.is_nsfw),
        isRadio: guessRadio((ch && ch.name) || s.title, s.url)
      };
      var it = buildItem(raw, src, dict);
      if (it) out.push(it);
    });
    return out;
  }

  /* ---------- 候选播放列表（自动发现） ---------- */

  /**
   * 依据官方字典生成候选播放列表目录。
   * 只生成官方站点上确实存在的路径：index / categories / countries / languages。
   */
  function buildCatalog(dict, base) {
    base = base || IPTV_PLAYLIST_BASE;
    var list = [];
    list.push({
      id: 'index', kind: 'index', code: '', name: '全部频道',
      keywords: '全部 all index 全球 完整', url: base + 'index.m3u', nsfw: false
    });
    (dict.categoryList || []).forEach(function (c) {
      list.push({
        id: 'cat-' + c.id, kind: 'category', code: c.id, name: c.name,
        keywords: [c.name, c.en, c.id, '分类'].join(' '),
        url: base + 'categories/' + c.id + '.m3u', nsfw: !!c.nsfw
      });
    });
    (dict.countryList || []).forEach(function (c) {
      list.push({
        id: 'country-' + c.code, kind: 'country', code: c.code, name: c.name,
        keywords: [c.name, c.en, c.code, '国家 地区'].join(' '),
        url: base + 'countries/' + c.code.toLowerCase() + '.m3u', nsfw: false
      });
    });
    return list;
  }

  function matchCatalog(entry, query) {
    return matchItem({ name: entry.name, altNames: [entry.keywords || '', entry.code || ''] }, query);
  }

  /* ---------- 有效性探测 ---------- */

  async function readHead(res, limit) {
    try {
      if (res.body && typeof res.body.getReader === 'function') {
        var reader = res.body.getReader();
        var chunk = await reader.read();
        try { await reader.cancel(); } catch (e) {}
        var txt = new TextDecoder('utf-8').decode(chunk && chunk.value ? chunk.value : new Uint8Array(0));
        return txt.slice(0, limit);
      }
    } catch (e) { /* 落到下面的兜底 */ }
    try { return (await res.text()).slice(0, limit); } catch (e2) { return ''; }
  }

  /**
   * 探测单个地址。
   * 关键原则：浏览器无法判断时返回 blocked，绝不伪装成 ok 或 fail。
   */
  async function probeSingle(url, item, ctx, f) {
    var extra = [];
    if (item.userAgent) extra.push('该源要求特定 UA，浏览器无法附带');
    if (item.referrer) extra.push('该源要求特定 Referer，浏览器无法附带');
    var suffix = extra.length ? '；' + extra.join('；') : '';

    if (!isFetchableUrl(url)) {
      return { status: 'blocked', code: null, note: '非 HTTP(S) 协议，浏览器无法检测' + suffix };
    }

    var attempts = [{ url: url, via: 'direct' }];
    if (ctx.proxy) attempts.push({ url: wrapProxy(ctx.proxy, url), via: 'proxy' });

    var lastErr = null;
    for (var i = 0; i < attempts.length; i++) {
      var a = attempts[i];
      var t = makeTimeout(ctx.timeout || 12000);
      var t0 = Date.now();
      // 让外部取消信号能中断在途请求，而不是仅停止派发新任务
      let onAbort = function () { t.abort(); };
      if (ctx.signal) {
        if (ctx.signal.aborted) onAbort();
        else ctx.signal.addEventListener('abort', onAbort);
      }
      try {
        var res = await f(a.url, { method: 'GET', signal: t.signal, cache: 'no-store', redirect: 'follow' });
        if (!res.ok) {
          return { status: 'fail', code: res.status, ms: Date.now() - t0, note: 'HTTP ' + res.status + (res.statusText ? ' ' + res.statusText : '') + suffix };
        }
        var head = (await readHead(res, 1024)).trim();
        var ct = String(res.headers && res.headers.get ? res.headers.get('content-type') : '').toLowerCase();
        var kind;
        if (/^#EXTM3U/i.test(head) || /#EXT-X-/i.test(head) || ct.indexOf('mpegurl') >= 0) kind = 'HLS 播放清单';
        else if (ct.indexOf('video/') === 0 || ct.indexOf('audio/') === 0) kind = '直出媒体流';
        else if (head) kind = '返回正常（非 HLS 清单）';
        else kind = '返回正常（空响应体）';
        return {
          status: 'ok', code: res.status, ms: Date.now() - t0,
          note: kind + (a.via === 'proxy' ? '（经代理）' : '') + suffix
        };
      } catch (e) {
        lastErr = e;
        if (e && e.name === 'AbortError') {
          if (ctx.signal && ctx.signal.aborted) {
            return { status: 'blocked', code: null, ms: Date.now() - t0, note: '检测已取消' };
          }
          return { status: 'fail', code: null, ms: Date.now() - t0, note: '请求超时（' + (ctx.timeout || 12000) + 'ms）' + suffix };
        }
      } finally {
        t.done();
        if (ctx.signal) ctx.signal.removeEventListener('abort', onAbort);
      }
    }
    return { status: 'blocked', code: null, ms: Date.now() - t0, note: describeError(lastErr) + suffix };
  }

  /**
   * 探测一条记录：先主地址，失败则自动回退备用地址。
   * 返回 { status, code, note, usedUrl }
   */
  async function probeUrl(item, ctx) {
    ctx = ctx || {};
    var f = ctx.fetchImpl || (typeof fetch !== 'undefined' ? fetch : null);
    if (!f) return { status: 'blocked', code: null, note: '当前环境不支持 fetch' };

    var maxAlt = ctx.maxAlt == null ? 3 : ctx.maxAlt;
    var urls = [item.url].concat((item.altUrls || []).slice(0, maxAlt));
    var first = null;

    for (var i = 0; i < urls.length; i++) {
      var r = await probeSingle(urls[i], item, ctx, f);
      r.usedUrl = urls[i];
      if (r.status === 'ok') {
        if (i > 0) r.note = '主地址不可用，已改用备用地址；' + r.note;
        return r;
      }
      if (!first) first = r;
    }
    if (first && urls.length > 1) first.note = first.note + '；已尝试 ' + urls.length + ' 个地址';
    return first;
  }

  /**
   * 并发探测。
   * onProgress(done,total,item,result)；支持 ctx.signal 取消；返回 Map(id → result)
   */
  async function probeMany(items, ctx) {
    ctx = ctx || {};
    var conc = Math.max(1, Math.min(20, ctx.concurrency || 5));
    var results = new Map();
    var total = items.length, done = 0, idx = 0, cancelled = false;
    if (ctx.signal) {
      if (ctx.signal.aborted) cancelled = true;
      else ctx.signal.addEventListener('abort', function () { cancelled = true; });
    }

    async function worker() {
      while (idx < total && !cancelled) {
        var it = items[idx++];
        var r;
        try { r = await probeUrl(it, ctx); }
        catch (e) { r = { status: 'blocked', code: null, note: describeError(e) }; }
        results.set(it.id, r);
        done++;
        if (ctx.onProgress) ctx.onProgress(done, total, it, r);
      }
    }
    var ws = [];
    for (var i = 0; i < conc; i++) ws.push(worker());
    await Promise.all(ws);
    return results;
  }

  /* ==========================================================
   * 9. 校验与统计
   * ========================================================== */

  var SOURCE_TYPES = ['m3u', 'txt', 'json', 'iptv-api'];

  /** 自定义来源表单校验，返回 { errors, warnings } */
  function validateSource(input) {
    var errors = [], warnings = [];
    var name = String(input.name || '').trim();
    var type = String(input.type || '').trim();
    var url = String(input.url || '').trim();

    if (!name) errors.push('请填写来源名称');
    else if (name.length > 60) errors.push('来源名称不能超过 60 个字符');
    if (SOURCE_TYPES.indexOf(type) < 0) errors.push('请选择来源类型');

    if (type === 'm3u' || type === 'txt' || type === 'json') {
      if (!url) errors.push('请填写来源地址');
      else if (!isFetchableUrl(url)) errors.push('来源地址必须以 http:// 或 https:// 开头');
      else {
        try {
          var u = new URL(url);
          if (u.protocol === 'http:') warnings.push('该地址不是 HTTPS，传输可能被篡改，建议改用 HTTPS');
        } catch (e) { errors.push('来源地址格式不正确'); }
      }
    }
    if (!input.acknowledged) errors.push('请确认该来源为公开可访问、且你有权使用');
    return { errors: errors, warnings: warnings };
  }

  /** 汇总统计 */
  function summarize(items) {
    var s = { total: items.length, ok: 0, fail: 0, blocked: 0, unknown: 0, checking: 0, favorite: 0, nsfw: 0, merged: 0, sources: {} };
    items.forEach(function (it) {
      s[it.status] = (s[it.status] || 0) + 1;
      if (it.favorite) s.favorite++;
      if (it.isNsfw) s.nsfw++;
      if (it.dupCount > 1) s.merged++;
      (it.sources || []).forEach(function (k) { s.sources[k] = (s.sources[k] || 0) + 1; });
    });
    return s;
  }

  return {
    FORMAT_TAG: FORMAT_TAG,
    FORMAT_VERSION: FORMAT_VERSION,
    STATUS: STATUS,
    STATUS_KEYS: STATUS_KEYS,
    FIELD_SCHEMA: FIELD_SCHEMA,
    EXPORT_FIELDS: EXPORT_FIELDS,
    STREAM_SCHEMES: STREAM_SCHEMES,
    FETCH_SCHEMES: FETCH_SCHEMES,
    QUALITY_ORDER: QUALITY_ORDER,
    CHINA_GROUP: CHINA_GROUP,
    CHINA_GROUP_CODE: CHINA_GROUP_CODE,
    COUNTRY_ZH: COUNTRY_ZH,
    CATEGORY_ZH: CATEGORY_ZH,
    REGION_ZH: REGION_ZH,
    LANGUAGE_ZH: LANGUAGE_ZH,
    IPTV_API_BASE: IPTV_API_BASE,
    IPTV_PLAYLIST_BASE: IPTV_PLAYLIST_BASE,
    SOURCE_TYPES: SOURCE_TYPES,

    hashId: hashId,
    choosePlaybackStrategy: choosePlaybackStrategy,
    fmtBytes: fmtBytes,
    fmtTime: fmtTime,
    fmtAgo: fmtAgo,
    fmtDuration: fmtDuration,
    union: union,
    schemeOf: schemeOf,
    isStreamUrl: isStreamUrl,
    isFetchableUrl: isFetchableUrl,
    normalizeUrl: normalizeUrl,
    splitExtInf: splitExtInf,
    parseTvgId: parseTvgId,
    extractQuality: extractQuality,
    extractLabels: extractLabels,
    extractStreamUrls: extractStreamUrls,
    cnTier: cnTier,
    availabilityScore: availabilityScore,
    parseM3U: parseM3U,
    parseM3uHeaderEpg: parseM3uHeaderEpg,
    parseJsonItems: parseJsonItems,
    parseTxtUrls: parseTxtUrls,
    detectFormat: detectFormat,
    parseImport: parseImport,
    buildDict: buildDict,
    normalizeCategories: normalizeCategories,
    categoryLabel: categoryLabel,
    parseSourceGroups: parseSourceGroups,
    mergeSourceGroups: mergeSourceGroups,
    groupsOfSource: groupsOfSource,
    allSourceGroupText: allSourceGroupText,
    autoGroupName: autoGroupName,
    isBulkGroup: isBulkGroup,
    ensureAutoGroups: ensureAutoGroups,
    buildItem: buildItem,
    mergeItem: mergeItem,
    mergeInto: mergeInto,
    dedupeList: dedupeList,
    buildQuery: buildQuery,
    haystack: haystack,
    matchItem: matchItem,
    normalizeChannelName: normalizeChannelName,
    sameChannelName: sameChannelName,
    clusterByName: clusterByName,
    sortItems: sortItems,
    exportValue: exportValue,
    toCSV: toCSV,
    toM3U: toM3U,
    toJSON: toJSON,
    wrapProxy: wrapProxy,
    describeError: describeError,
    fetchText: fetchText,
    fetchJson: fetchJson,
    runSource: runSource,
    buildCatalog: buildCatalog,
    matchCatalog: matchCatalog,
    probeUrl: probeUrl,
    probeMany: probeMany,
    validateSource: validateSource,
    summarize: summarize
  };
});
