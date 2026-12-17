// Cookie 读取/导出。
//
// 优先复用浏览器原生 CDP：Network.getAllCookies 能拿到 HttpOnly、Secure、
// 加密存储的完整 Cookie 值，不依赖 SQLite 解密和系统钥匙串，也不会改动页面。
// 环境必须正在运行并有调试端口；读取完临时标签页会立即关闭。
//
// 输出格式：
// - JSON：Cookie 数组（字段兼容 CDP / Playwright / 常见导出工具）
// - Netscape cookies.txt：可被 curl、yt-dlp、浏览器扩展等直接读取

import WebSocket from 'ws';
import { browserWsUrl } from './cdp-stealth.js';

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function httpJson(url, timeoutMs = 4000) {
  const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs), redirect: 'error' });
  if (!res.ok) throw new Error(`读取浏览器接口失败（HTTP ${res.status}）`);
  return res.json();
}

class CdpClient {
  constructor(url, timeoutMs = 8000) {
    this.url = url;
    this.timeoutMs = timeoutMs;
    this.nextId = 0;
    this.pending = new Map();
    this.ws = null;
  }

  async connect() {
    const ws = new WebSocket(this.url, { perMessageDeflate: false, maxPayload: 32 * 1024 * 1024 });
    this.ws = ws;
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('连接浏览器调试端口超时')), this.timeoutMs);
      ws.once('open', () => { clearTimeout(timer); resolve(); });
      ws.once('error', (err) => { clearTimeout(timer); reject(err); });
    }).catch((err) => {
      try { ws.close(); } catch { /* ignore */ }
      throw err;
    });
    ws.on('message', (raw) => {
      let msg;
      try { msg = JSON.parse(raw.toString()); } catch { return; }
      if (!msg.id || !this.pending.has(msg.id)) return;
      const item = this.pending.get(msg.id);
      this.pending.delete(msg.id);
      clearTimeout(item.timer);
      if (msg.error) item.reject(new Error(msg.error.message || 'CDP 命令失败'));
      else item.resolve(msg.result || {});
    });
    ws.on('close', () => this.rejectAll(new Error('浏览器调试连接已关闭')));
    ws.on('error', () => this.rejectAll(new Error('浏览器调试连接出错')));
  }

  send(method, params = {}, sessionId = '') {
    return new Promise((resolve, reject) => {
      if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
        reject(new Error('浏览器调试连接未就绪'));
        return;
      }
      const id = ++this.nextId;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP 命令超时：${method}`));
      }, this.timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err);
      }
    });
  }

  rejectAll(error) {
    for (const item of this.pending.values()) {
      clearTimeout(item.timer);
      item.reject(error);
    }
    this.pending.clear();
  }

  close() {
    this.rejectAll(new Error('连接已关闭'));
    try { this.ws?.close(); } catch { /* ignore */ }
  }
}

async function cookiesFromPage(pageWsUrl, timeoutMs) {
  const client = new CdpClient(pageWsUrl, timeoutMs);
  await client.connect();
  try {
    const result = await client.send('Network.getAllCookies', {});
    return result.cookies || [];
  } finally {
    client.close();
  }
}

async function cookiesFromBrowserSession(port, timeoutMs) {
  const wsUrl = await browserWsUrl(port, 20);
  if (!wsUrl) throw new Error('连不上浏览器调试端口，请确认环境正在运行且有调试端口');
  const client = new CdpClient(wsUrl, timeoutMs);
  await client.connect();
  let targetId = '';
  try {
    const created = await client.send('Target.createTarget', { url: 'about:blank', background: true });
    targetId = created.targetId || '';
    if (!targetId) throw new Error('无法在浏览器中创建临时页面来读取 Cookie');
    const attached = await client.send('Target.attachToTarget', { targetId, flatten: true });
    const sessionId = attached.sessionId || '';
    if (!sessionId) throw new Error('无法连接到临时页面来读取 Cookie');
    const result = await client.send('Network.getAllCookies', {}, sessionId);
    return result.cookies || [];
  } finally {
    if (targetId) {
      try { await client.send('Target.closeTarget', { targetId }); } catch { /* 忽略关闭失败 */ }
    }
    client.close();
  }
}

export function normalizeCookies(cookies) {
  const list = Array.isArray(cookies) ? cookies : [];
  return list.map((c) => {
    const expires = Number(c.expires);
    const session = c.session === true || !Number.isFinite(expires) || expires <= 0;
    const cookie = {
      name: String(c.name ?? ''),
      value: String(c.value ?? ''),
      domain: String(c.domain ?? ''),
      path: String(c.path || '/'),
      expires: session ? null : expires,
      session,
      secure: !!c.secure,
      httpOnly: !!c.httpOnly,
      sameSite: c.sameSite || '',
      priority: c.priority || '',
      size: Number.isFinite(Number(c.size)) ? Number(c.size) : Buffer.byteLength(`${c.name || ''}${c.value || ''}`),
      sourceScheme: c.sourceScheme || '',
      sourcePort: Number.isFinite(Number(c.sourcePort)) ? Number(c.sourcePort) : -1,
    };
    if (c.partitionKey) cookie.partitionKey = c.partitionKey;
    return cookie;
  }).sort((a, b) => (
    a.domain.localeCompare(b.domain)
    || a.path.localeCompare(b.path)
    || a.name.localeCompare(b.name)
  ));
}

export function filterCookies(cookies, domain = '') {
  const target = String(domain || '').trim().toLowerCase().replace(/^\./, '');
  if (!target) return cookies;
  return cookies.filter((c) => {
    const host = String(c.domain || '').toLowerCase().replace(/^\./, '');
    return host === target || host.endsWith(`.${target}`);
  });
}

export function cookieDomainSummary(cookies) {
  const counts = new Map();
  for (const c of cookies) {
    const domain = c.domain || '(empty)';
    counts.set(domain, (counts.get(domain) || 0) + 1);
  }
  return [...counts.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([domain, count]) => ({ domain, count }));
}

export function toNetscapeCookies(cookies) {
  const lines = [
    '# Netscape HTTP Cookie File',
    '# Generated by fingerprint-browser. Handle as sensitive credentials.',
    '',
  ];
  for (const c of cookies) {
    const domain = String(c.domain || '').replace(/[\t\r\n]/g, '');
    if (!domain) continue;
    const includeSub = domain.startsWith('.') ? 'TRUE' : 'FALSE';
    const path = String(c.path || '/').replace(/[\t\r\n]/g, '');
    const expiry = c.session || !c.expires || c.expires <= 0 ? 0 : Math.floor(c.expires);
    const name = String(c.name || '').replace(/[\t\r\n]/g, '');
    const value = String(c.value || '').replace(/[\t\r\n]/g, ' ');
    const prefix = c.httpOnly ? '#HttpOnly_' : '';
    lines.push([
      `${prefix}${domain}`,
      includeSub,
      path,
      c.secure ? 'TRUE' : 'FALSE',
      String(expiry),
      name,
      value,
    ].join('\t'));
  }
  return `${lines.join('\n')}\n`;
}

export async function readProfileCookies(port, options = {}) {
  if (!Number.isInteger(Number(port)) || Number(port) < 1 || Number(port) > 65535) {
    const err = new Error('环境未运行或当前会话没有调试端口，无法读取 Cookie；请先打开环境并确保开启自动化/调试端口');
    err.status = 409;
    throw err;
  }
  const timeoutMs = Number(options.timeoutMs) || 8000;
  let raw = null;
  // 优先复用已打开的页面，避免在用户窗口里闪现临时标签页
  try {
    const targets = await httpJson(`http://127.0.0.1:${port}/json/list`);
    const page = targets.find((t) => t.type === 'page' && t.webSocketDebuggerUrl && !String(t.url || '').startsWith('devtools:'));
    if (page) {
      try {
        raw = await cookiesFromPage(page.webSocketDebuggerUrl, timeoutMs);
      } catch {
        raw = null;
      }
    }
  } catch {
    /* 浏览器可能还没有页面列表，走浏览器级临时页面 */
  }
  if (!raw) {
    try {
      raw = await cookiesFromBrowserSession(port, timeoutMs);
    } catch (err) {
      const wrapped = new Error(`读取浏览器 Cookie 失败：${err.message}`);
      wrapped.status = 409;
      throw wrapped;
    }
  }
  const cookies = filterCookies(normalizeCookies(raw), options.domain || '');
  return {
    cookies,
    domains: cookieDomainSummary(cookies),
  };
}

export async function waitForBrowserReady(port, timeoutMs = 6000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await browserWsUrl(port, 1)) return true;
    await delay(150);
  }
  return false;
}
