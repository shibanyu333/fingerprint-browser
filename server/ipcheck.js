// 通过出口线路（上游代理、本机当前网络/系统代理、或物理网卡 SOCKS）实际发请求，
// 拿到出口 IP / 国家 / 时区 —— 用返回的国家码和时区把浏览器指纹对齐，
// 避免「美国 IP + 中文语言 + 上海时区」这种一眼假的组合。
import http from 'node:http';
import https from 'node:https';
import tls from 'node:tls';
import { execFile } from 'node:child_process';
import { connectThrough, normalizeUpstream } from './proxy-relay.js';

const FIELDS = 'status,message,query,country,countryCode,regionName,city,lat,lon,timezone,isp,org,proxy,hosting,mobile';
const SECOND_FIELDS = 'ip,success,message,country,country_code,region,city,latitude,longitude,timezone,connection';

export async function checkProxy(proxyConfig, timeoutMs = 20000) {
  const up = normalizeUpstream(proxyConfig);
  return probeRoute(up, timeoutMs);
}

/**
 * 检测「直连模式（本机当前网络）」的实际出口 IP。
 * Chromium 不传 --proxy-server 时会自动跟随本机环境变量或 macOS 系统代理（例如 Clash / V2Ray / Surge 系统代理），
 * 而 Node.js 裸 socket 默认不会读 macOS 系统代理 —— 这里先对齐系统代理配置再探测，保证测到的就是浏览器真正走的出口。
 */
export async function checkDirectIp(timeoutMs = 8000) {
  const sysProxy = await detectSystemProxy();
  return probeRoute(sysProxy, timeoutMs);
}

async function probeRoute(up, timeoutMs = 20000) {
  const started = Date.now();
  const secondTimeout = Math.min(timeoutMs, 12000);

  // 第二个地理库既用来交叉校验，也作为 HTTP 80 被运营商/防火墙拦截时的 HTTPS 443 兜底。
  const [primaryOutcome, second] = await Promise.all([
    withTimeout(fetchJson(up, 'ip-api.com', 80, `/json/?fields=${FIELDS}`), timeoutMs)
      .then((data) => ({ ok: true, data }), (error) => ({ ok: false, error })),
    withTimeout(fetchJsonTls(up, 'ipwho.is', `/?fields=${SECOND_FIELDS}`), secondTimeout)
      .catch(() => null),
  ]);
  const latency = Date.now() - started;

  const result = primaryOutcome.ok ? primaryOutcome.data : null;
  const primaryValid = result && result.status !== 'fail' && result.query;
  const secondValid = second && second.success !== false && second.ip && second.country_code;

  if (!primaryValid && !secondValid) {
    throw primaryOutcome.error || new Error(result?.message || second?.message || '出口检测返回了无法解析的内容');
  }

  if (!primaryValid && secondValid) {
    return {
      crossCheck: null,
      ok: true,
      ip: second.ip,
      country: second.country || second.country_code,
      countryCode: second.country_code,
      region: second.region || '',
      city: second.city || '',
      latitude: Number.isFinite(Number(second.latitude)) ? Number(second.latitude) : null,
      longitude: Number.isFinite(Number(second.longitude)) ? Number(second.longitude) : null,
      timezone: second.timezone?.id || '',
      isp: second.connection?.isp || second.connection?.org || '',
      flaggedProxy: false,
      hosting: false,
      mobile: false,
      latency,
      checkedAt: Date.now(),
    };
  }

  const secondTz = secondValid ? (second.timezone?.id || '') : '';
  const crossCheck = secondValid
    ? {
      source: 'ipwho.is',
      timezone: secondTz,
      city: second.city || '',
      countryCode: second.country_code || '',
      // 只有时区真的不同才算冲突：城市名各家写法不一，不能拿来判断
      conflict: !!(secondTz && secondTz !== result.timezone),
    }
    : null;

  return {
    crossCheck,
    ok: true,
    ip: result.query,
    country: result.country,
    countryCode: result.countryCode,
    region: result.regionName,
    city: result.city,
    latitude: Number.isFinite(Number(result.lat)) ? Number(result.lat) : null,
    longitude: Number.isFinite(Number(result.lon)) ? Number(result.lon) : null,
    timezone: result.timezone,
    isp: result.isp || result.org || '',
    // ip-api 自己的风险标记：数据中心 IP 在电商平台上更容易被盯上
    flaggedProxy: !!result.proxy,
    hosting: !!result.hosting,
    mobile: !!result.mobile,
    latency,
    checkedAt: Date.now(),
  };
}

function parseEnvProxy(raw) {
  if (!raw) return null;
  try {
    const u = new URL(raw);
    const scheme = u.protocol.replace(':', '').toLowerCase();
    if (!['http', 'https', 'socks', 'socks5', 'socks5h', 'socks4'].includes(scheme)) return null;
    const type = scheme === 'socks5h' ? 'socks5' : scheme;
    const port = Number(u.port) || (type === 'https' ? 443 : 80);
    if (!u.hostname || !port) return null;
    return {
      type,
      host: u.hostname,
      port,
      username: decodeURIComponent(u.username || ''),
      password: decodeURIComponent(u.password || ''),
    };
  } catch {
    return null;
  }
}

export async function detectSystemProxy(env = process.env) {
  for (const key of ['ALL_PROXY', 'all_proxy', 'HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy']) {
    const parsed = parseEnvProxy(env[key]);
    if (parsed) return parsed;
  }
  if (process.platform !== 'darwin') return null;

  const out = await new Promise((resolve) => {
    execFile('/usr/sbin/scutil', ['--proxy'], { timeout: 1500 }, (err, stdout) => {
      resolve(err ? '' : String(stdout || ''));
    });
  });
  return parseScutilProxy(out);
}

export function parseScutilProxy(output) {
  if (!output) return null;
  const get = (key) => output.match(new RegExp(`^\\s*${key}\\s*:\\s*(.+)$`, 'm'))?.[1]?.trim() || '';
  if (get('SOCKSEnable') === '1' && get('SOCKSProxy') && Number(get('SOCKSPort')) > 0) {
    return { type: 'socks5', host: get('SOCKSProxy'), port: Number(get('SOCKSPort')), username: '', password: '' };
  }
  if (get('HTTPEnable') === '1' && get('HTTPProxy') && Number(get('HTTPPort')) > 0) {
    return { type: 'http', host: get('HTTPProxy'), port: Number(get('HTTPPort')), username: '', password: '' };
  }
  if (get('HTTPSEnable') === '1' && get('HTTPSProxy') && Number(get('HTTPSPort')) > 0) {
    return { type: 'http', host: get('HTTPSProxy'), port: Number(get('HTTPSPort')), username: '', password: '' };
  }
  return null;
}

function fetchJson(up, host, port, path) {
  return new Promise((resolve, reject) => {
    connectThrough(up, host, port).then((socket) => {
      const req = http.request(
        {
          createConnection: () => socket,
          host,
          port,
          path,
          method: 'GET',
          headers: { Host: host, 'User-Agent': 'curl/8.4.0', Accept: 'application/json', Connection: 'close' },
          setHost: false,
        },
        (res) => {
          let body = '';
          res.setEncoding('utf8');
          res.on('data', (c) => { body += c; });
          res.on('end', () => {
            socket.destroy();
            try {
              resolve(JSON.parse(body));
            } catch {
              reject(new Error(`响应不是 JSON（HTTP ${res.statusCode}）`));
            }
          });
        },
      );
      req.on('error', (e) => {
        socket.destroy();
        reject(e);
      });
      req.end();
    }).catch(reject);
  });
}

/** 走出口线路发一个 HTTPS 请求：先建立 TCP / 代理隧道，再在上面做 TLS 握手 */
function fetchJsonTls(up, host, path) {
  return new Promise((resolve, reject) => {
    connectThrough(up, host, 443).then((socket) => {
      // 隧道拿到的是裸 TCP，要自己在上面握 TLS；TLSSocket 会缓冲握手完成前的写入
      const secure = tls.connect({ socket, servername: host });
      secure.on('error', (e) => { socket.destroy(); reject(e); });

      const req = https.request(
        {
          createConnection: () => secure,
          servername: host,
          host,
          port: 443,
          path,
          method: 'GET',
          headers: { Host: host, 'User-Agent': 'curl/8.4.0', Accept: 'application/json', Connection: 'close' },
          setHost: false,
        },
        (res) => {
          let body = '';
          res.setEncoding('utf8');
          res.on('data', (c) => { body += c; });
          res.on('end', () => {
            secure.destroy();
            socket.destroy();
            try {
              resolve(JSON.parse(body));
            } catch {
              reject(new Error('交叉校验返回的不是 JSON'));
            }
          });
        },
      );
      req.on('error', (e) => { secure.destroy(); socket.destroy(); reject(e); });
      req.end();
    }).catch(reject);
  });
}

function withTimeout(promise, ms) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`出口检测超时（${ms / 1000}s）`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}
