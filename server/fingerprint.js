// 指纹参数生成：把一个 32 位种子 + 用户选择，转成 fingerprint-chromium 能识别的启动参数。
// 内核本身会用种子去派生 canvas / webgl / 音频 / 字体 / clientRects 等噪声，
// 这里只负责“人能看懂、需要跟出口 IP 对齐”的那部分：系统、UA、语言、时区、硬件。

const PLATFORMS = {
  windows: {
    label: 'Windows',
    versions: ['10.0.0', '15.0.0', '19.0.0'],
    uaOs: 'Windows NT 10.0; Win64; x64',
    cores: [4, 6, 8, 12, 16],
    memory: [8, 16, 32],
  },
  macos: {
    label: 'macOS',
    versions: ['13.6.0', '14.6.0', '15.3.0', '26.0.0'],
    uaOs: 'Macintosh; Intel Mac OS X 10_15_7',
    cores: [8, 10, 12, 16],
    memory: [8, 16, 32],
  },
  linux: {
    label: 'Linux',
    versions: ['6.5.0', '6.8.0'],
    uaOs: 'X11; Linux x86_64',
    cores: [4, 8, 12, 16],
    memory: [8, 16, 32],
  },
};

const BRANDS = {
  Chrome: ['146.0.7620.71', '147.0.7702.98', '148.0.7778.215'],
  Edge: ['146.0.3506.62', '147.0.3567.51', '148.0.3625.44'],
  Opera: ['122.0.5643.98', '123.0.5698.42'],
  Vivaldi: ['7.6.3800.52'],
};

// 常见真实分辨率，避免出现 1237x811 这种一看就是改过的窗口尺寸
export const SCREEN_PRESETS = [
  { w: 1920, h: 1080, label: '1920×1080 (最常见)' },
  { w: 1536, h: 864, label: '1536×864 (笔记本)' },
  { w: 1440, h: 900, label: '1440×900 (MacBook Air)' },
  { w: 1680, h: 1050, label: '1680×1050' },
  { w: 1366, h: 768, label: '1366×768' },
  { w: 2560, h: 1440, label: '2560×1440' },
];

// 常见国家/地区 → 浏览器语言与默认时区映射（其余 200+ ISO 国家码由下方 CLDR 自动推导兜底）
export const LOCALE_BY_COUNTRY = {
  US: { lang: 'en-US', accept: 'en-US,en', tz: 'America/New_York' },
  GB: { lang: 'en-GB', accept: 'en-GB,en-US,en', tz: 'Europe/London' },
  CA: { lang: 'en-CA', accept: 'en-CA,en-US,en', tz: 'America/Toronto' },
  AU: { lang: 'en-AU', accept: 'en-AU,en-US,en', tz: 'Australia/Sydney' },
  NZ: { lang: 'en-NZ', accept: 'en-NZ,en-GB,en-US,en', tz: 'Pacific/Auckland' },
  IE: { lang: 'en-IE', accept: 'en-IE,en-GB,en-US,en', tz: 'Europe/Dublin' },
  ZA: { lang: 'en-ZA', accept: 'en-ZA,en-GB,en-US,en', tz: 'Africa/Johannesburg' },
  DE: { lang: 'de-DE', accept: 'de-DE,de,en-US,en', tz: 'Europe/Berlin' },
  AT: { lang: 'de-AT', accept: 'de-AT,de,en-US,en', tz: 'Europe/Vienna' },
  CH: { lang: 'de-CH', accept: 'de-CH,de,fr-CH,fr,en-US,en', tz: 'Europe/Zurich' },
  FR: { lang: 'fr-FR', accept: 'fr-FR,fr,en-US,en', tz: 'Europe/Paris' },
  BE: { lang: 'nl-BE', accept: 'nl-BE,nl,fr-BE,fr,en-US,en', tz: 'Europe/Brussels' },
  ES: { lang: 'es-ES', accept: 'es-ES,es,en-US,en', tz: 'Europe/Madrid' },
  PT: { lang: 'pt-PT', accept: 'pt-PT,pt,en-US,en', tz: 'Europe/Lisbon' },
  IT: { lang: 'it-IT', accept: 'it-IT,it,en-US,en', tz: 'Europe/Rome' },
  NL: { lang: 'nl-NL', accept: 'nl-NL,nl,en-US,en', tz: 'Europe/Amsterdam' },
  SE: { lang: 'sv-SE', accept: 'sv-SE,sv,en-US,en', tz: 'Europe/Stockholm' },
  NO: { lang: 'nb-NO', accept: 'nb-NO,nb,no,en-US,en', tz: 'Europe/Oslo' },
  DK: { lang: 'da-DK', accept: 'da-DK,da,en-US,en', tz: 'Europe/Copenhagen' },
  FI: { lang: 'fi-FI', accept: 'fi-FI,fi,en-US,en', tz: 'Europe/Helsinki' },
  PL: { lang: 'pl-PL', accept: 'pl-PL,pl,en-US,en', tz: 'Europe/Warsaw' },
  CZ: { lang: 'cs-CZ', accept: 'cs-CZ,cs,en-US,en', tz: 'Europe/Prague' },
  HU: { lang: 'hu-HU', accept: 'hu-HU,hu,en-US,en', tz: 'Europe/Budapest' },
  RO: { lang: 'ro-RO', accept: 'ro-RO,ro,en-US,en', tz: 'Europe/Bucharest' },
  GR: { lang: 'el-GR', accept: 'el-GR,el,en-US,en', tz: 'Europe/Athens' },
  UA: { lang: 'uk-UA', accept: 'uk-UA,uk,ru,en-US,en', tz: 'Europe/Kyiv' },
  JP: { lang: 'ja-JP', accept: 'ja-JP,ja,en-US,en', tz: 'Asia/Tokyo' },
  KR: { lang: 'ko-KR', accept: 'ko-KR,ko,en-US,en', tz: 'Asia/Seoul' },
  SG: { lang: 'en-SG', accept: 'en-SG,en-US,en', tz: 'Asia/Singapore' },
  HK: { lang: 'zh-HK', accept: 'zh-HK,zh-TW,zh,en-US,en', tz: 'Asia/Hong_Kong' },
  TW: { lang: 'zh-TW', accept: 'zh-TW,zh,en-US,en', tz: 'Asia/Taipei' },
  MO: { lang: 'zh-MO', accept: 'zh-MO,zh-HK,zh-TW,zh,en-US,en', tz: 'Asia/Macau' },
  CN: { lang: 'zh-CN', accept: 'zh-CN,zh,en-US,en', tz: 'Asia/Shanghai' },
  MY: { lang: 'ms-MY', accept: 'ms-MY,ms,en-MY,en-US,en', tz: 'Asia/Kuala_Lumpur' },
  TH: { lang: 'th-TH', accept: 'th-TH,th,en-US,en', tz: 'Asia/Bangkok' },
  VN: { lang: 'vi-VN', accept: 'vi-VN,vi,en-US,en', tz: 'Asia/Ho_Chi_Minh' },
  ID: { lang: 'id-ID', accept: 'id-ID,id,en-US,en', tz: 'Asia/Jakarta' },
  PH: { lang: 'en-PH', accept: 'en-PH,en-US,en', tz: 'Asia/Manila' },
  IN: { lang: 'en-IN', accept: 'en-IN,en-US,en', tz: 'Asia/Kolkata' },
  PK: { lang: 'en-PK', accept: 'en-PK,ur-PK,ur,en-US,en', tz: 'Asia/Karachi' },
  BD: { lang: 'bn-BD', accept: 'bn-BD,bn,en-US,en', tz: 'Asia/Dhaka' },
  KH: { lang: 'km-KH', accept: 'km-KH,km,en-US,en', tz: 'Asia/Phnom_Penh' },
  BR: { lang: 'pt-BR', accept: 'pt-BR,pt,en-US,en', tz: 'America/Sao_Paulo' },
  MX: { lang: 'es-MX', accept: 'es-MX,es,en-US,en', tz: 'America/Mexico_City' },
  AR: { lang: 'es-AR', accept: 'es-AR,es,en-US,en', tz: 'America/Argentina/Buenos_Aires' },
  CL: { lang: 'es-CL', accept: 'es-CL,es,en-US,en', tz: 'America/Santiago' },
  CO: { lang: 'es-CO', accept: 'es-CO,es,en-US,en', tz: 'America/Bogota' },
  PE: { lang: 'es-PE', accept: 'es-PE,es,en-US,en', tz: 'America/Lima' },
  AE: { lang: 'ar-AE', accept: 'ar-AE,ar,en-US,en', tz: 'Asia/Dubai' },
  SA: { lang: 'ar-SA', accept: 'ar-SA,ar,en-US,en', tz: 'Asia/Riyadh' },
  IL: { lang: 'he-IL', accept: 'he-IL,he,en-US,en', tz: 'Asia/Jerusalem' },
  EG: { lang: 'ar-EG', accept: 'ar-EG,ar,en-US,en', tz: 'Africa/Cairo' },
  NG: { lang: 'en-NG', accept: 'en-NG,en-GB,en-US,en', tz: 'Africa/Lagos' },
  TR: { lang: 'tr-TR', accept: 'tr-TR,tr,en-US,en', tz: 'Europe/Istanbul' },
  RU: { lang: 'ru-RU', accept: 'ru-RU,ru,en-US,en', tz: 'Europe/Moscow' },
  KZ: { lang: 'ru-KZ', accept: 'ru-KZ,ru,kk-KZ,kk,en-US,en', tz: 'Asia/Almaty' },
};

export const platformOptions = () =>
  Object.entries(PLATFORMS).map(([key, v]) => ({ key, label: v.label, versions: v.versions }));

export const brandOptions = () =>
  Object.entries(BRANDS).map(([key, versions]) => ({ key, versions }));

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const pick = (rnd, arr) => arr[Math.floor(rnd() * arr.length) % arr.length];

export function randomSeed() {
  // fingerprint-chromium 要的是 32 位整数种子
  return Math.floor(Math.random() * 2147483647) + 1;
}

/**
 * 用种子补全所有没显式指定的指纹字段，保证同一个种子每次开出来完全一致。
 * 传入的字段优先，未传的按种子派生 —— 这样“换一个种子”＝“换一台电脑”。
 */
export function buildFingerprint(input = {}) {
  const seed = Number(input.seed) || randomSeed();
  const rnd = mulberry32(seed);

  const platform = PLATFORMS[input.platform] ? input.platform : pick(rnd, ['windows', 'windows', 'macos']);
  const plat = PLATFORMS[platform];
  const platformVersion = input.platformVersion || pick(rnd, plat.versions);

  const brand = BRANDS[input.brand] ? input.brand : 'Chrome';
  // 默认不指定版本号：内核自己生成的 navigator.userAgent 和 navigator.userAgentData 是一致的，
  // 一旦手动指定，UA 字符串仍是内核真实版本、而 userAgentData 变成指定值，两者对不上反而是破绽。
  const brandVersion = input.brandVersion || '';

  const screen = input.screen && input.screen.w ? input.screen : pick(rnd, SCREEN_PRESETS);

  return {
    seed,
    platform,
    platformVersion,
    brand,
    brandVersion,
    hardwareConcurrency: Number(input.hardwareConcurrency) || pick(rnd, plat.cores),
    deviceMemory: Number(input.deviceMemory) || pick(rnd, plat.memory),
    lang: input.lang || 'en-US',
    acceptLang: input.acceptLang || 'en-US,en',
    timezone: input.timezone || 'America/New_York',
    // 跟随出口 IP：打开或检测时用实际出口 IP 的国家/位置覆盖语言、时区和地理定位
    autoLocale: input.autoLocale !== false,
    geolocation: normalizeGeolocation(input.geolocation),
    webrtc: input.webrtc || 'disabled', // disabled = 只走代理，不泄露真实内网/公网 IP
    screen: { w: screen.w, h: screen.h },
    // 内核没有屏幕参数，不伪装的话 screen.* 会直接暴露这台 Mac 的真实分辨率
    spoofScreen: input.spoofScreen !== false,
    disableSpoofing: Array.isArray(input.disableSpoofing) ? input.disableSpoofing : [],
    customArgs: input.customArgs || '',
  };
}

// 版本号留空时预览用的兜底值，跟随当前打包的内核大版本
const DEFAULT_MAJOR = '148';

/** 展示用的 UA 预览（真实 UA 由内核按同样规则生成，这里只是让人看一眼对不对） */
export function uaPreview(fp) {
  const os = PLATFORMS[fp.platform]?.uaOs || PLATFORMS.windows.uaOs;
  const major = fp.brandVersion ? String(fp.brandVersion).split('.')[0] : DEFAULT_MAJOR;
  const base = `Mozilla/5.0 (${os}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`;
  if (fp.brand === 'Edge') return `${base} Edg/${major}.0.0.0`;
  if (fp.brand === 'Opera') return `${base} OPR/${major}.0.0.0`;
  if (fp.brand === 'Vivaldi') return `${base} Vivaldi/${major}.0.0.0`;
  return base;
}

/**
 * 把 ISO 3166-1 国家/地区码翻成语言与 Accept-Language。
 * 优先查内置映射表；表外国家通过 V8 内置的 ICU / CLDR Likely Subtags 自动推导，覆盖全球所有国家码。
 */
export function localeForCountry(code) {
  const upper = String(code || '').trim().toUpperCase();
  if (!/^[A-Z]{2}$/.test(upper) || upper === 'ZZ') return null;
  if (LOCALE_BY_COUNTRY[upper]) return LOCALE_BY_COUNTRY[upper];

  try {
    const maximized = new Intl.Locale(`und-${upper}`).maximize();
    const base = maximized.language;
    const region = maximized.region;
    if (!base || base === 'und' || region !== upper) return null;
    const candidate = `${base}-${region}`;
    const supported = Intl.DateTimeFormat.supportedLocalesOf([candidate, base]);
    const lang = supported.includes(candidate) ? candidate : (supported[0] || 'en-US');
    let accept;
    if (base === 'en') {
      accept = lang === 'en-US' ? 'en-US,en' : `${lang},en-US,en`;
    } else if (base === 'zh') {
      accept = maximized.script === 'Hant' ? `${candidate},zh-TW,zh,en-US,en` : `${candidate},zh-CN,zh,en-US,en`;
    } else {
      accept = `${candidate},${base},en-US,en`;
    }
    return { lang, accept, tz: '' };
  } catch {
    return null;
  }
}

// Only pass browser preferences derived from a fresh lookup to native launches.
// Never carry over device overrides, coordinates or a previous route's locale.
export function nativeLocale(info) {
  const loc = localeForCountry(info?.countryCode);
  if (!loc) return null;
  const timezone = info.timezone || loc.tz;
  if (typeof timezone !== 'string' || !timezone || /^[+-]/.test(timezone)) return null;
  try {
    new Intl.DateTimeFormat('en', { timeZone: timezone });
  } catch { return null; }
  return { lang: loc.lang, acceptLang: loc.accept, timezone };
}

export function normalizeGeolocation(input) {
  if (!input || typeof input !== 'object') return null;
  const latitude = Number(input.latitude ?? input.lat);
  const longitude = Number(input.longitude ?? input.lon ?? input.lng);
  if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) return null;
  if (latitude < -90 || latitude > 90 || longitude < -180 || longitude > 180) return null;
  const accuracy = Number(input.accuracy);
  return {
    latitude,
    longitude,
    accuracy: Number.isFinite(accuracy) && accuracy > 0 ? Math.round(accuracy) : 100,
  };
}

function geolocationFromIp(ipInfo) {
  return normalizeGeolocation({
    latitude: ipInfo.latitude ?? ipInfo.lat,
    longitude: ipInfo.longitude ?? ipInfo.lon ?? ipInfo.lng,
    accuracy: ipInfo.accuracy,
  });
}

/**
 * 根据出口 IP 检测结果更新指纹的语言、Accept-Language、时区与地理位置
 * （仅在 autoLocale 未关闭时生效）。地理位置坐标用于 CDP Geolocation 覆盖，
 * 与出口 IP 所在城市保持同一区域，避免出现「IP 在美国、定位在上海」。
 */
export function applyIpLocale(fp, ipInfo) {
  if (!fp || !ipInfo || fp.autoLocale === false) return { ...fp };
  const next = { ...fp };
  const loc = localeForCountry(ipInfo.countryCode);
  if (loc) {
    next.lang = loc.lang;
    next.acceptLang = loc.accept;
    if (!ipInfo.timezone && loc.tz) next.timezone = loc.tz;
  }
  if (ipInfo.timezone) next.timezone = ipInfo.timezone;
  const geolocation = geolocationFromIp(ipInfo);
  if (geolocation) next.geolocation = geolocation;
  return next;
}

/** @deprecated 保留旧名字给已有测试/调用方；与 applyIpLocale 等价 */
export const applyIpFingerprint = applyIpLocale;
