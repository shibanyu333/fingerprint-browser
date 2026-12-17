// 内置网络抓包（CDP Network 域）。
//
// 设计参考了优秀开源项目的成熟做法，但代码为自研实现：
// - Chrome DevTools Protocol Network 域（Chrome DevTools / Lighthouse 使用同一套事件）
// - Playwright 的 network 事件缓冲模型：按 requestId 关联请求/响应/响应体
// - HAR 1.2 导出格式（BrowserMob Proxy / chrome-har 使用的交换格式）
// - mitmproxy 的「按序记录 + 可过滤查询」思路，但这里直接复用浏览器原生 CDP，
//   不需要安装 CA 证书，也不会破坏 HTTPS 证书链。
//
// 抓包数据保存在 data/captures/<profileId>/ 下，权限 0600/0700，包含请求头、
// Cookie、请求体和响应体，属于敏感数据，只通过本机管理 API/CLI 访问。

import fs from 'node:fs';
import path from 'node:path';
import WebSocket from 'ws';
import { DATA_DIR, isProfileId, newId } from './store.js';
import { browserWsUrl } from './cdp-stealth.js';

const CAPTURE_ROOT = path.join(DATA_DIR, 'captures');
const CAPTURE_ID_RE = /^cap_[a-z0-9]+$/i;
const SUPPORTED_TARGETS = new Set(['page', 'iframe', 'webview', 'worker', 'shared_worker']);
const SUPPORTED_TARGET_LABEL = 'page, iframe, worker';

const active = new Map(); // profileId -> CaptureSession
const starting = new Map(); // profileId -> Promise

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const clampInt = (value, min, max, fallback) => {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(n)));
};
const clampNumber = (value, min, max, fallback) => {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
};

// Drop sensitive fields before an event reaches any queue, filter or disk writer.
function networkMetadata(p) {
  function address(raw) {
    try {
      const u = new URL(raw);
      return ['http:', 'https:', 'ws:', 'wss:'].includes(u.protocol)
        ? u.origin + u.pathname : u.protocol;
    } catch { return ''; }
  }
  const response = r => r && ({
    url: address(r.url), status: r.status, mimeType: r.mimeType,
    protocol: r.protocol, fromDiskCache: r.fromDiskCache,
    fromServiceWorker: r.fromServiceWorker, encodedDataLength: r.encodedDataLength,
  });
  return {
    requestId: p.requestId, type: p.type, timestamp: p.timestamp,
    wallTime: p.wallTime, encodedDataLength: p.encodedDataLength,
    url: address(p.url), errorText: /^net::ERR_[A-Z_]+$/.test(p.errorText) ? p.errorText : '',
    request: p.request && { url: address(p.request.url), method: p.request.method },
    response: response(p.response), redirectResponse: response(p.redirectResponse),
  };
}

function normalizeOptions(input = {}) {
  return {
    metadataOnly: input.metadataOnly === true,
    captureBodies: input.metadataOnly !== true && input.captureBodies !== false && input.bodies !== false,
    maxBodyBytes: clampInt(input.maxBodyBytes ?? input.maxBody, 1024, 16 * 1024 * 1024, 1024 * 1024),
    maxPostDataBytes: clampInt(input.maxPostDataBytes, 1024, 4 * 1024 * 1024, 256 * 1024),
    maxEntries: clampInt(input.maxEntries, 100, 50000, 5000),
    maxWebSocketFrames: input.metadataOnly === true ? 0 : clampInt(input.maxWebSocketFrames, 0, 5000, 500),
    maxWebSocketFrameBytes: clampInt(input.maxWebSocketFrameBytes, 256, 1024 * 1024, 8192),
  };
}

function ensureCaptureDir(profileId) {
  if (!isProfileId(profileId)) throw new Error('环境 ID 格式无效');
  const dir = path.join(CAPTURE_ROOT, profileId);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try { fs.chmodSync(dir, 0o700); } catch { /* 非 POSIX 或权限已由上层控制 */ }
  return dir;
}

function capturePaths(profileId, captureId) {
  if (!CAPTURE_ID_RE.test(String(captureId || ''))) throw new Error('抓包记录 ID 无效');
  const dir = ensureCaptureDir(profileId);
  const base = path.join(dir, captureId);
  return { meta: `${base}.meta.json`, requests: `${base}.requests.jsonl` };
}

function writeMeta(profileId, meta) {
  const files = capturePaths(profileId, meta.id);
  const tmp = `${files.meta}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(meta, null, 2), { mode: 0o600, flag: 'wx' });
    fs.renameSync(tmp, files.meta);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

function readMetaFile(profileId, captureId) {
  const files = capturePaths(profileId, captureId);
  try {
    return JSON.parse(fs.readFileSync(files.meta, 'utf8'));
  } catch {
    return null;
  }
}

function listStoredMeta(profileId, limit = 50) {
  if (!isProfileId(profileId)) return [];
  const dir = path.join(CAPTURE_ROOT, profileId);
  if (!fs.existsSync(dir)) return [];
  const metas = [];
  for (const name of fs.readdirSync(dir)) {
    if (!name.endsWith('.meta.json')) continue;
    const captureId = name.slice(0, -'.meta.json'.length);
    if (!CAPTURE_ID_RE.test(captureId)) continue;
    const meta = readMetaFile(profileId, captureId);
    if (meta && meta.id) metas.push(meta);
  }
  metas.sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0));
  return metas.slice(0, limit);
}

function loadStoredRequests(profileId, captureId) {
  const files = capturePaths(profileId, captureId);
  if (!fs.existsSync(files.requests)) return [];
  const entries = [];
  for (const line of fs.readFileSync(files.requests, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    try {
      const row = JSON.parse(line);
      if (row?.type === 'request' && row.request) entries.push(row.request);
    } catch { /* 跳过损坏的行 */ }
  }
  entries.sort((a, b) => (a.seq || 0) - (b.seq || 0));
  return entries;
}

function cleanupOldCaptures(profileId, keep = 30) {
  try {
    const dir = path.join(CAPTURE_ROOT, profileId);
    if (!fs.existsSync(dir)) return;
    const metas = listStoredMeta(profileId, 10000);
    for (const meta of metas.slice(keep)) {
      const files = capturePaths(profileId, meta.id);
      fs.rmSync(files.meta, { force: true });
      fs.rmSync(files.requests, { force: true });
    }
  } catch { /* 清理失败不影响抓包 */ }
}

export function removeCaptureStorage(profileId) {
  if (!isProfileId(profileId)) return;
  fs.rmSync(path.join(CAPTURE_ROOT, profileId), { recursive: true, force: true });
}

// ---------------------------------------------------------------- 工具函数

function headersObject(input) {
  const out = {};
  if (!input || typeof input !== 'object') return out;
  for (const [key, value] of Object.entries(input)) {
    if (value === undefined || value === null) continue;
    out[String(key)] = Array.isArray(value) ? value.join(', ') : String(value);
  }
  return out;
}

function mergeHeaders(base, override) {
  // 后到的来源只补缺，不覆盖更精确的原始请求头
  return { ...headersObject(base), ...headersObject(override) };
}

function truncateText(text, maxBytes) {
  if (text === null || text === undefined) return { value: null, truncated: false, size: 0 };
  const string = String(text);
  const size = Buffer.byteLength(string, 'utf8');
  if (size <= maxBytes) return { value: string, truncated: false, size };
  const buf = Buffer.from(string, 'utf8').subarray(0, maxBytes);
  return { value: buf.toString('utf8'), truncated: true, size };
}

function summarizeInitiator(initiator) {
  if (!initiator || typeof initiator !== 'object') return null;
  const out = { type: initiator.type || '' };
  if (initiator.url) out.url = initiator.url;
  if (initiator.lineNumber !== undefined) out.lineNumber = initiator.lineNumber;
  if (initiator.columnNumber !== undefined) out.columnNumber = initiator.columnNumber;
  if (initiator.requestId) out.requestId = initiator.requestId;
  return out;
}

function internal(obj, key, value) {
  Object.defineProperty(obj, key, { value, writable: true, configurable: true, enumerable: false });
}

function summarizeRequest(entry) {
  return {
    id: entry.id,
    seq: entry.seq,
    captureId: entry.captureId,
    state: entry.state,
    method: entry.method,
    url: entry.url,
    status: entry.status,
    statusText: entry.statusText,
    mimeType: entry.mimeType,
    resourceType: entry.resourceType,
    startedAt: entry.startedAt,
    durationMs: entry.durationMs,
    failed: entry.failed,
    errorText: entry.errorText,
    targetId: entry.targetId,
    targetType: entry.targetType,
    encodedDataLength: entry.encodedDataLength,
    bodySize: entry.responseBody?.size ?? entry.bodySize ?? null,
    bodyTruncated: !!entry.responseBody?.truncated,
    hasBody: !!entry.responseBody,
    bodyPending: !!entry.bodyPending,
    postDataLength: entry.postData ? Buffer.byteLength(entry.postData, 'utf8') : 0,
    wsFrames: entry.wsFrames ? entry.wsFrames.length : 0,
  };
}

function computeCounts(entries) {
  let completed = 0;
  let pending = 0;
  let failed = 0;
  let incomplete = 0;
  let webSockets = 0;
  for (const e of entries) {
    if (e.state === 'complete') completed += 1;
    else if (e.state === 'failed') failed += 1;
    else if (e.state === 'incomplete') incomplete += 1;
    else pending += 1;
    if (e.resourceType === 'WebSocket') webSockets += 1;
  }
  return { requests: entries.length, completed, pending, failed, incomplete, webSockets };
}

// ---------------------------------------------------------------- 查询/过滤

export function filterRequests(entries, params = {}) {
  let list = Array.isArray(entries) ? [...entries] : [];
  const method = params.method ? String(params.method).toUpperCase() : '';
  const type = params.type || params.resourceType;
  const typeLower = type ? String(type).toLowerCase() : '';
  const status = params.status !== undefined && params.status !== '' ? String(params.status).toLowerCase() : '';
  const url = params.url ? String(params.url).toLowerCase() : '';
  const search = params.search ? String(params.search).toLowerCase() : '';
  const tab = params.tab ? String(params.tab) : '';
  const after = params.after !== undefined && params.after !== '' && Number.isFinite(Number(params.after))
    ? Number(params.after) : null;
  const before = params.before !== undefined && params.before !== '' && Number.isFinite(Number(params.before))
    ? Number(params.before) : null;
  const failedOnly = params.failed === true || params.failed === '1' || params.failed === 'true';

  list = list.filter((e) => {
    if (method && String(e.method || '').toUpperCase() !== method) return false;
    if (typeLower && String(e.resourceType || '').toLowerCase() !== typeLower) return false;
    if (tab && e.targetId !== tab && e.tabId !== tab) return false;
    if (after !== null && (e.seq || 0) <= after) return false;
    if (before !== null && (e.seq || 0) >= before) return false;
    if (failedOnly && !e.failed && e.state !== 'failed') return false;
    if (status) {
      const code = Number(e.status);
      if (/^[1-5]xx$/.test(status)) {
        if (!Number.isFinite(code) || String(code).length !== 3 || String(code)[0] !== status[0]) return false;
      } else if (/^\d{3}$/.test(status)) {
        if (code !== Number(status)) return false;
      } else if (String(e.status ?? '') !== status) {
        return false;
      }
    }
    if (url && !String(e.url || '').toLowerCase().includes(url)) return false;
    if (search) {
      const hay = [
        e.url,
        e.method,
        e.errorText,
        e.postData,
        e.requestHeaders ? JSON.stringify(e.requestHeaders) : '',
        e.responseHeaders ? JSON.stringify(e.responseHeaders) : '',
        e.responseBody && !e.responseBody.base64Encoded ? e.responseBody.text : '',
      ].join('\n').toLowerCase();
      if (!hay.includes(search)) return false;
    }
    return true;
  });

  list.sort((a, b) => (a.seq || 0) - (b.seq || 0));
  if (String(params.order || '').toLowerCase() === 'desc') list.reverse();
  return list;
}

function resolveContext(profileId, captureId) {
  if (!isProfileId(profileId)) throw new Error('环境 ID 格式无效');
  const session = active.get(profileId);
  if (session && (!captureId || session.meta.id === captureId)) {
    return { active: true, session, meta: session.snapshotMeta(), entries: session.entries };
  }
  const metas = listStoredMeta(profileId, 200);
  if (!metas.length) throw new Error('还没有抓包记录，请先执行 capture-start');
  const meta = captureId ? metas.find((m) => m.id === captureId) : metas[0];
  if (!meta) throw new Error('找不到指定的抓包记录');
  const entries = loadStoredRequests(profileId, meta.id);
  return { active: false, meta: { ...meta, counts: meta.counts || computeCounts(entries) }, entries };
}

export function listCaptureRequests(profileId, params = {}) {
  const ctx = resolveContext(profileId, params.captureId || params.capture);
  const latestSeq = ctx.entries.reduce((max, e) => Math.max(max, e.seq || 0), 0);
  const all = filterRequests(ctx.entries, params);
  const limit = clampInt(params.limit, 1, 2000, 50);
  const after = params.after !== undefined && params.after !== '' && Number.isFinite(Number(params.after))
    ? Number(params.after) : null;
  const order = String(params.order || '').toLowerCase();
  let selected;
  if (after !== null || order === 'asc' || order === 'desc') selected = all.slice(0, limit);
  else selected = all.slice(-limit);
  const hasMore = all.length > selected.length;
  const nextSeq = selected.length ? Math.max(...selected.map((e) => e.seq || 0)) : (after ?? latestSeq);
  return {
    capture: ctx.meta,
    active: ctx.active,
    requests: selected.map(summarizeRequest),
    total: all.length,
    latestSeq,
    nextSeq,
    hasMore,
  };
}

export function getCaptureRequest(profileId, idOrSeq, captureId) {
  const ctx = resolveContext(profileId, captureId);
  const key = String(idOrSeq ?? '').trim();
  if (!key) throw new Error('请提供请求 ID 或序号');
  const entry = ctx.entries.find((e) => e.id === key)
    || ctx.entries.find((e) => String(e.seq) === key);
  if (!entry) throw new Error(`找不到请求 ${key}（可用 capture-list 查看当前抓包里的请求）`);
  return { capture: ctx.meta, active: ctx.active, request: entry };
}

// ---------------------------------------------------------------- HAR 1.2

function harHeaders(headers) {
  return Object.entries(headersObject(headers)).map(([name, value]) => ({ name, value }));
}

function parseCookieHeader(value) {
  if (!value) return [];
  return String(value).split(';').map((part) => {
    const i = part.indexOf('=');
    if (i === -1) return null;
    return { name: part.slice(0, i).trim(), value: part.slice(i + 1).trim() };
  }).filter(Boolean);
}

function harCookies(headers) {
  const h = headersObject(headers);
  return parseCookieHeader(h.Cookie || h.cookie || '');
}

function parseQueryString(url) {
  try {
    const parsed = new URL(String(url || ''));
    return [...parsed.searchParams.entries()].map(([name, value]) => ({ name, value }));
  } catch {
    return [];
  }
}

function headerValue(headers, name) {
  const lower = String(name).toLowerCase();
  for (const [key, value] of Object.entries(headersObject(headers))) {
    if (key.toLowerCase() === lower) return value;
  }
  return '';
}

export function buildHar(capture, requests, { includeBodies = true, includeWebSockets = true } = {}) {
  const entries = (requests || []).map((req) => {
    const reqHeaders = headersObject(req.requestHeaders);
    const resHeaders = headersObject(req.responseHeaders);
    const bodySize = req.responseBody?.size ?? req.bodySize ?? 0;
    const duration = Math.max(0, Number(req.durationMs) || 0);
    const request = {
      method: req.method || 'GET',
      url: req.url || '',
      httpVersion: req.protocol || 'HTTP/1.1',
      cookies: harCookies(reqHeaders),
      headers: harHeaders(reqHeaders),
      queryString: parseQueryString(req.url),
      headersSize: -1,
      bodySize: req.postData ? Buffer.byteLength(req.postData, 'utf8') : 0,
    };
    if (req.postData !== null && req.postData !== undefined) {
      request.postData = {
        mimeType: headerValue(reqHeaders, 'content-type') || 'application/octet-stream',
        text: req.postData,
      };
    }
    const content = {
      size: bodySize,
      mimeType: req.mimeType || '',
    };
    if (includeBodies && req.responseBody) {
      if (req.responseBody.base64Encoded) {
        content.text = req.responseBody.text;
        content.encoding = 'base64';
      } else {
        content.text = req.responseBody.text;
      }
    }
    const response = {
      status: Number(req.status) || 0,
      statusText: req.statusText || '',
      httpVersion: req.protocol || 'HTTP/1.1',
      cookies: [],
      headers: harHeaders(resHeaders),
      content,
      redirectURL: req.redirectUrl || '',
      headersSize: -1,
      bodySize,
    };
    const entry = {
      startedDateTime: new Date(req.startedAt || Date.now()).toISOString(),
      time: duration,
      request,
      response,
      cache: {},
      timings: { blocked: 0, dns: -1, connect: -1, send: 0, wait: duration, receive: 0, ssl: -1 },
      _resourceType: req.resourceType || undefined,
      _state: req.state,
      _targetId: req.targetId || undefined,
      _responseBodyTruncated: req.responseBody?.truncated || undefined,
      _failureText: req.failed || req.errorText ? (req.errorText || 'failed') : undefined,
    };
    if (includeWebSockets && req.wsFrames?.length) {
      entry._webSocketMessages = req.wsFrames.map((frame) => ({
        type: frame.direction,
        time: (frame.at || 0) / 1000,
        opcode: frame.opcode,
        data: frame.payloadData,
        _truncated: frame.truncated || undefined,
      }));
    }
    return entry;
  });
  return {
    log: {
      version: '1.2',
      creator: { name: 'fingerprint-browser', version: '1.0.0' },
      browser: capture?.profileId ? { name: 'fingerprint-browser', version: '1.0.0' } : undefined,
      pages: [],
      entries,
    },
  };
}

export function exportHar(profileId, params = {}) {
  const ctx = resolveContext(profileId, params.captureId || params.capture);
  const entries = params.filters ? filterRequests(ctx.entries, params.filters) : ctx.entries;
  return {
    capture: ctx.meta,
    har: buildHar(ctx.meta, entries, {
      includeBodies: params.includeBodies !== false && params.includeBodies !== '0' && params.includeBodies !== 0,
      includeWebSockets: params.includeWebSockets !== false,
    }),
  };
}

// ---------------------------------------------------------------- 正在运行的抓包会话

class CaptureSession {
  constructor(profileId, options, cdpPort) {
    this.profileId = profileId;
    this.options = options;
    this.cdpPort = cdpPort;
    this.id = newId('cap');
    this.startedAt = Date.now();
    this.endedAt = 0;
    this.status = 'active';
    this.entries = [];
    this.byId = new Map();
    this.activeByKey = new Map();
    this.pendingReqExtra = new Map();
    this.pendingResExtra = new Map();
    this.sessions = new Map(); // sessionId -> { sessionId, targetId, type, url, ready, enabled }
    this.pending = new Map(); // cdp id -> { resolve, reject, timer }
    this.nextMsgId = 0;
    this.nextSeq = 0;
    this.dropped = 0;
    this.ws = null;
    this.wsClosed = false;
    this.stopping = false;
    this.stopPromise = null;
    this.files = null;
    this.meta = {
      id: this.id,
      profileId,
      startedAt: this.startedAt,
      endedAt: 0,
      status: 'active',
      cdpPort,
      options,
      counts: computeCounts([]),
    };
  }

  snapshotMeta() {
    return {
      ...this.meta,
      endedAt: this.endedAt,
      status: this.status,
      counts: computeCounts(this.entries),
      droppedEntries: this.dropped,
    };
  }

  async start() {
    const wsUrl = await browserWsUrl(this.cdpPort, 20);
    if (!wsUrl) throw new Error('连不上浏览器调试端口，请确认环境正在运行且已开启调试端口');
    this.files = capturePaths(this.profileId, this.id);
    fs.writeFileSync(this.files.requests, '', { mode: 0o600 });
    writeMeta(this.profileId, this.meta);

    const ws = new WebSocket(wsUrl, { perMessageDeflate: false, maxPayload: 256 * 1024 * 1024 });
    this.ws = ws;
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('连接浏览器调试端口超时')), 8000);
      ws.once('open', () => { clearTimeout(timer); resolve(); });
      ws.once('error', (err) => { clearTimeout(timer); reject(err); });
    }).catch((err) => {
      try { ws.close(); } catch { /* ignore */ }
      throw err;
    });
    ws.on('error', () => { /* close 事件里统一处理 */ });
    ws.on('message', (raw) => this.onMessage(raw));
    ws.on('close', () => {
      this.wsClosed = true;
      this.failPending(new Error('浏览器调试连接已关闭'));
      if (!this.stopping) this.stop('browser-closed').catch(() => {});
    });

    try {
      await this.send('Target.setDiscoverTargets', { discover: true });
      await this.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true });
      const { targetInfos = [] } = await this.send('Target.getTargets');
      const tasks = [];
      for (const info of targetInfos) {
        if (!SUPPORTED_TARGETS.has(info.type)) continue;
        if (this.sessionsWithTarget(info.targetId)) continue;
        tasks.push(this.attachTarget(info));
      }
      await Promise.allSettled(tasks);
    } catch (err) {
      await this.stop('error').catch(() => {});
      throw err;
    }
    this.meta.counts = computeCounts(this.entries);
    writeMeta(this.profileId, this.meta);
  }

  sessionsWithTarget(targetId) {
    for (const rec of this.sessions.values()) if (rec.targetId === targetId) return true;
    return false;
  }

  async attachTarget(info) {
    try {
      const { sessionId } = await this.send('Target.attachToTarget', { targetId: info.targetId, flatten: true });
      await this.enableSession(sessionId, info);
    } catch {
      /* 目标可能在枚举后立即关闭，忽略 */
    }
  }

  enableSession(sessionId, targetInfo) {
    if (this.sessions.has(sessionId)) return this.sessions.get(sessionId).ready;
    const record = {
      sessionId,
      targetId: targetInfo?.targetId || '',
      type: targetInfo?.type || '',
      url: targetInfo?.url || '',
      enabled: false,
      ready: Promise.resolve(),
    };
    this.sessions.set(sessionId, record);
    if (!SUPPORTED_TARGETS.has(record.type)) {
      this.send('Runtime.runIfWaitingForDebugger', {}, sessionId).catch(() => {});
      return record.ready;
    }
    record.ready = (async () => {
      try {
        await this.send('Network.enable', this.options.metadataOnly ? { maxPostDataSize: 0 } : {
          maxPostDataSize: this.options.maxPostDataBytes,
          maxTotalBufferSize: Math.min(200 * 1024 * 1024, this.options.maxBodyBytes * 16 + 16 * 1024 * 1024),
          maxResourceBufferSize: Math.min(64 * 1024 * 1024, this.options.maxBodyBytes * 4 + 4 * 1024 * 1024),
        }, sessionId);
        record.enabled = true;
      } catch {
        /* 某些 worker 目标不支持 Network.enable */
      }
      if (record.type === 'page' || record.type === 'iframe') {
        this.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true }, sessionId)
          .catch(() => {});
      }
    })();
    return record.ready;
  }

  send(method, params = {}, sessionId = '', timeoutMs = 12000) {
    return new Promise((resolve, reject) => {
      if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
        reject(new Error('浏览器调试连接未就绪'));
        return;
      }
      const id = ++this.nextMsgId;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP 命令超时：${method}`));
      }, timeoutMs);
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

  failPending(error) {
    for (const item of this.pending.values()) {
      clearTimeout(item.timer);
      item.reject(error);
    }
    this.pending.clear();
  }

  onMessage(raw) {
    let msg;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      return;
    }
    if (msg.id && this.pending.has(msg.id)) {
      const item = this.pending.get(msg.id);
      this.pending.delete(msg.id);
      clearTimeout(item.timer);
      if (msg.error) item.reject(new Error(msg.error.message || 'CDP 命令失败'));
      else item.resolve(msg.result || {});
      return;
    }
    if (!msg.method) return;
    this.onEvent(msg.method, msg.params || {}, msg.sessionId || '');
  }

  onEvent(method, params, sessionId) {
    if (method === 'Target.attachedToTarget') {
      const rec = params.targetInfo || {};
      if (rec.type && !SUPPORTED_TARGETS.has(rec.type)) {
        this.send('Runtime.runIfWaitingForDebugger', {}, params.sessionId).catch(() => {});
        return;
      }
      this.enableSession(params.sessionId, rec);
      return;
    }
    if (method === 'Target.detachedFromTarget') {
      this.sessions.delete(params.sessionId || '');
      return;
    }
    if (!sessionId) return;
    const info = this.sessions.get(sessionId);
    if (!info?.enabled) return;

    if (this.options.metadataOnly) {
      if (method.endsWith('ExtraInfo') || method.startsWith('Network.webSocketFrame')) return;
      params = networkMetadata(params);
    }
    switch (method) {
      case 'Network.requestWillBeSent':
        this.onRequestWillBeSent(params, sessionId, info);
        break;
      case 'Network.requestWillBeSentExtraInfo':
        this.onRequestExtraInfo(params, sessionId);
        break;
      case 'Network.responseReceived':
        this.onResponseReceived(params, sessionId, info);
        break;
      case 'Network.responseReceivedExtraInfo':
        this.onResponseExtraInfo(params, sessionId);
        break;
      case 'Network.loadingFinished':
        this.onLoadingFinished(params, sessionId);
        break;
      case 'Network.loadingFailed':
        this.onLoadingFailed(params, sessionId);
        break;
      case 'Network.webSocketCreated':
        this.onWebSocketCreated(params, sessionId, info);
        break;
      case 'Network.webSocketWillSendHandshakeRequest':
        this.onWebSocketHandshakeRequest(params, sessionId);
        break;
      case 'Network.webSocketHandshakeResponseReceived':
        this.onWebSocketHandshakeResponse(params, sessionId);
        break;
      case 'Network.webSocketFrameSent':
        this.onWebSocketFrame(params, sessionId, 'sent');
        break;
      case 'Network.webSocketFrameReceived':
        this.onWebSocketFrame(params, sessionId, 'received');
        break;
      case 'Network.webSocketClosed':
        this.onWebSocketClosed(params, sessionId);
        break;
      default:
        break;
    }
  }

  keyOf(sessionId, requestId) {
    return `${sessionId}|${requestId}`;
  }

  createEntry(sessionId, info, input) {
    const seq = ++this.nextSeq;
    const post = truncateText(input.postData ?? null, this.options.maxPostDataBytes);
    const entry = {
      id: `r${seq}`,
      seq,
      captureId: this.id,
      state: 'pending',
      resourceType: input.resourceType || '',
      method: input.method || '',
      url: input.url || '',
      requestHeaders: headersObject(input.headers),
      postData: post.value,
      postDataTruncated: post.truncated,
      postDataSize: post.size,
      startedAt: input.wallTime ? Math.round(input.wallTime * 1000) : Date.now(),
      timestamp: input.timestamp ?? null,
      frameId: input.frameId || '',
      targetId: info?.targetId || '',
      targetType: info?.type || '',
      initiator: summarizeInitiator(input.initiator),
      status: null,
      statusText: '',
      mimeType: '',
      responseHeaders: {},
      remoteIPAddress: '',
      protocol: '',
      fromDiskCache: false,
      fromServiceWorker: false,
      encodedDataLength: null,
      durationMs: null,
      finishedAt: null,
      failed: false,
      errorText: '',
      redirected: false,
      redirectUrl: '',
      responseBody: null,
      bodySize: null,
      bodyPending: false,
      bodyTruncated: false,
      bodyError: '',
      wsConnected: false,
      wsClosed: false,
      wsFrames: null,
      wsDroppedFrames: 0,
    };
    internal(entry, 'sessionId', sessionId);
    internal(entry, 'requestId', input.requestId || '');
    internal(entry, 'persisted', false);
    internal(entry, 'finalizePromise', null);
    internal(entry, 'responseTimestamp', null);
    internal(entry, 'synthetic', false);

    this.entries.push(entry);
    this.byId.set(entry.id, entry);
    if (this.entries.length > this.options.maxEntries) {
      const idx = this.entries.findIndex((e) => e.state !== 'pending' && !e.bodyPending);
      if (idx !== -1) {
        const [removed] = this.entries.splice(idx, 1);
        this.byId.delete(removed.id);
        this.dropped += 1;
      }
    }
    return entry;
  }

  onRequestWillBeSent(params, sessionId, info) {
    const key = this.keyOf(sessionId, params.requestId);
    const existing = this.activeByKey.get(key);
    if (existing && params.redirectResponse) {
      this.finishRedirect(existing, params.redirectResponse, params.timestamp);
    } else if (existing && existing.state === 'pending' && existing.method === params.request?.method && existing.url !== params.request?.url) {
      // 极少数重定向不附带 redirectResponse，按重定向处理旧条目
      existing.state = 'complete';
      existing.redirected = true;
      this.persistEntry(existing);
    }

    const request = params.request || {};
    if (existing && existing.state === 'pending' && existing.synthetic && !params.redirectResponse) {
      // WebSocket/响应先于 requestWillBeSent 到达时复用同一条记录，避免重复
      existing.method = request.method || existing.method;
      existing.url = request.url || existing.url;
      existing.requestHeaders = mergeHeaders(request.headers, existing.requestHeaders);
      const post = truncateText(request.postData ?? null, this.options.maxPostDataBytes);
      existing.postData = post.value;
      existing.postDataTruncated = post.truncated;
      existing.postDataSize = post.size;
      existing.resourceType = params.type || existing.resourceType;
      existing.frameId = params.frameId || existing.frameId;
      existing.initiator = summarizeInitiator(params.initiator) || existing.initiator;
      existing.timestamp = params.timestamp ?? existing.timestamp;
      internal(existing, 'synthetic', false);
      return;
    }
    const entry = this.createEntry(sessionId, info, {
      requestId: params.requestId,
      url: request.url,
      method: request.method,
      headers: request.headers,
      postData: request.postData,
      resourceType: params.type,
      initiator: params.initiator,
      frameId: params.frameId,
      timestamp: params.timestamp,
      wallTime: params.wallTime,
    });
    const pendingExtra = this.pendingReqExtra.get(key);
    if (pendingExtra) {
      entry.requestHeaders = mergeHeaders(pendingExtra, entry.requestHeaders);
      this.pendingReqExtra.delete(key);
    }
    this.activeByKey.set(key, entry);
  }

  onRequestExtraInfo(params, sessionId) {
    const key = this.keyOf(sessionId, params.requestId);
    const entry = this.activeByKey.get(key);
    if (!entry) {
      this.pendingReqExtra.set(key, headersObject(params.headers));
      return;
    }
    entry.requestHeaders = mergeHeaders(params.headers, entry.requestHeaders);
  }

  onResponseReceived(params, sessionId, info) {
    const key = this.keyOf(sessionId, params.requestId);
    let entry = this.activeByKey.get(key);
    const response = params.response || {};
    if (!entry) {
      // 抓包在请求发出后才连上时，补齐已经开始的请求
      entry = this.createEntry(sessionId, info, {
        requestId: params.requestId,
        url: response.url,
        method: '',
        headers: response.requestHeaders,
        resourceType: params.type,
        timestamp: params.timestamp,
        wallTime: params.timestamp,
      });
      internal(entry, 'synthetic', true);
      this.activeByKey.set(key, entry);
    }
    entry.resourceType = params.type || entry.resourceType;
    entry.status = response.status;
    entry.statusText = response.statusText || '';
    entry.mimeType = response.mimeType || '';
    entry.responseHeaders = mergeHeaders(entry.responseHeaders, response.headers);
    entry.remoteIPAddress = response.remoteIPAddress || '';
    entry.protocol = response.protocol || '';
    entry.fromDiskCache = !!response.fromDiskCache;
    entry.fromServiceWorker = !!response.fromServiceWorker;
    if (response.encodedDataLength !== undefined) entry.encodedDataLength = response.encodedDataLength;
    internal(entry, 'responseTimestamp', params.timestamp ?? null);
    const pendingExtra = this.pendingResExtra.get(key);
    if (pendingExtra) {
      entry.responseHeaders = mergeHeaders(pendingExtra.headers, entry.responseHeaders);
      if (entry.status === null && pendingExtra.statusCode) entry.status = pendingExtra.statusCode;
      this.pendingResExtra.delete(key);
    }
  }

  onResponseExtraInfo(params, sessionId) {
    const key = this.keyOf(sessionId, params.requestId);
    const entry = this.activeByKey.get(key);
    if (!entry) {
      this.pendingResExtra.set(key, { headers: params.headers, statusCode: params.statusCode });
      return;
    }
    entry.responseHeaders = mergeHeaders(params.headers, entry.responseHeaders);
    if (entry.status === null && params.statusCode) entry.status = params.statusCode;
  }

  onLoadingFinished(params, sessionId) {
    const key = this.keyOf(sessionId, params.requestId);
    const entry = this.activeByKey.get(key);
    if (!entry || entry.state !== 'pending') return;
    if (entry.resourceType === 'WebSocket') {
      if (params.encodedDataLength !== undefined) entry.encodedDataLength = params.encodedDataLength;
      return;
    }
    entry.state = 'complete';
    entry.finishedAt = Date.now();
    if (entry.timestamp !== null && params.timestamp !== undefined) {
      entry.durationMs = Math.max(0, Math.round((params.timestamp - entry.timestamp) * 1000));
    } else {
      entry.durationMs = Math.max(0, entry.finishedAt - entry.startedAt);
    }
    if (params.encodedDataLength !== undefined) entry.encodedDataLength = params.encodedDataLength;

    const shouldFetch = this.options.captureBodies
      && entry.method !== 'HEAD'
      && entry.status !== 204
      && entry.status !== 304
      && !entry.failed;
    if (shouldFetch) {
      entry.bodyPending = true;
      const task = this.fetchResponseBody(entry, sessionId, params.requestId)
        .catch((err) => { entry.bodyError = err.message; })
        .finally(() => {
          entry.bodyPending = false;
          this.persistEntry(entry);
          this.emitEntry(entry);
        });
      internal(entry, 'finalizePromise', task);
    } else {
      this.persistEntry(entry);
      this.emitEntry(entry);
    }
  }

  onLoadingFailed(params, sessionId) {
    const key = this.keyOf(sessionId, params.requestId);
    const entry = this.activeByKey.get(key);
    if (!entry || entry.state !== 'pending') return;
    entry.state = 'failed';
    entry.failed = true;
    entry.errorText = params.errorText || params.blockedReason || 'request failed';
    entry.finishedAt = Date.now();
    if (entry.timestamp !== null && params.timestamp !== undefined) {
      entry.durationMs = Math.max(0, Math.round((params.timestamp - entry.timestamp) * 1000));
    } else {
      entry.durationMs = Math.max(0, entry.finishedAt - entry.startedAt);
    }
    this.persistEntry(entry);
    this.emitEntry(entry);
  }

  finishRedirect(entry, redirectResponse, timestamp) {
    if (entry.state !== 'pending') return;
    entry.status = redirectResponse.status;
    entry.statusText = redirectResponse.statusText || '';
    entry.mimeType = redirectResponse.mimeType || '';
    entry.responseHeaders = mergeHeaders(entry.responseHeaders, redirectResponse.headers);
    entry.remoteIPAddress = redirectResponse.remoteIPAddress || '';
    entry.protocol = redirectResponse.protocol || '';
    entry.redirected = true;
    entry.redirectUrl = headerValue(redirectResponse.headers, 'location') || redirectResponse.url || '';
    entry.encodedDataLength = redirectResponse.encodedDataLength ?? null;
    entry.state = 'complete';
    entry.finishedAt = Date.now();
    if (entry.timestamp !== null && timestamp !== undefined) {
      entry.durationMs = Math.max(0, Math.round((timestamp - entry.timestamp) * 1000));
    } else {
      entry.durationMs = Math.max(0, entry.finishedAt - entry.startedAt);
    }
    this.persistEntry(entry);
    this.emitEntry(entry);
  }

  async fetchResponseBody(entry, sessionId, requestId) {
    const result = await this.send('Network.getResponseBody', { requestId }, sessionId, 12000);
    const max = this.options.maxBodyBytes;
    const base64Encoded = !!result.base64Encoded;
    let text = result.body ?? '';
    let size;
    let truncated = false;
    if (base64Encoded) {
      const buf = Buffer.from(text, 'base64');
      size = buf.length;
      if (buf.length > max) {
        text = buf.subarray(0, max).toString('base64');
        truncated = true;
      }
    } else {
      const buf = Buffer.from(text, 'utf8');
      size = buf.length;
      if (buf.length > max) {
        text = buf.subarray(0, max).toString('utf8');
        truncated = true;
      }
    }
    entry.responseBody = { text, base64Encoded, size, truncated };
    entry.bodySize = size;
    entry.bodyTruncated = truncated;
  }

  ensureWebSocketEntry(params, sessionId, info) {
    const key = this.keyOf(sessionId, params.requestId);
    let entry = this.activeByKey.get(key);
    if (!entry) {
      entry = this.createEntry(sessionId, info, {
        requestId: params.requestId,
        url: params.url,
        method: 'GET',
        headers: {},
        resourceType: 'WebSocket',
        initiator: params.initiator,
      });
      internal(entry, 'synthetic', true);
      this.activeByKey.set(key, entry);
    }
    entry.resourceType = 'WebSocket';
    if (!entry.wsFrames) entry.wsFrames = [];
    return entry;
  }

  onWebSocketCreated(params, sessionId, info) {
    const entry = this.ensureWebSocketEntry(params, sessionId, info);
    if (params.url) entry.url = params.url;
  }

  onWebSocketHandshakeRequest(params, sessionId) {
    const key = this.keyOf(sessionId, params.requestId);
    const entry = this.activeByKey.get(key);
    if (!entry) return;
    const request = params.request || {};
    entry.requestHeaders = mergeHeaders(entry.requestHeaders, request.headers);
    if (params.wallTime) entry.startedAt = Math.round(params.wallTime * 1000);
    if (params.timestamp !== undefined) entry.timestamp = params.timestamp;
  }

  onWebSocketHandshakeResponse(params, sessionId) {
    const key = this.keyOf(sessionId, params.requestId);
    const entry = this.activeByKey.get(key);
    if (!entry) return;
    const response = params.response || {};
    entry.status = response.status;
    entry.statusText = response.statusText || '';
    entry.responseHeaders = mergeHeaders(entry.responseHeaders, response.headers);
    entry.wsConnected = true;
  }

  onWebSocketFrame(params, sessionId, direction) {
    const key = this.keyOf(sessionId, params.requestId);
    const entry = this.activeByKey.get(key);
    if (!entry) return;
    if (!entry.wsFrames) entry.wsFrames = [];
    if (entry.wsFrames.length >= this.options.maxWebSocketFrames) {
      entry.wsDroppedFrames += 1;
      return;
    }
    const frame = params.response || params.frame || {};
    const payload = truncateText(frame.payloadData ?? '', this.options.maxWebSocketFrameBytes);
    entry.wsFrames.push({
      direction,
      at: params.timestamp ? Math.round(params.timestamp * 1000) : Date.now(),
      opcode: frame.opcode,
      payloadData: payload.value || '',
      truncated: payload.truncated,
    });
  }

  onWebSocketClosed(params, sessionId) {
    const key = this.keyOf(sessionId, params.requestId);
    const entry = this.activeByKey.get(key);
    if (!entry) return;
    entry.wsClosed = true;
    if (entry.state !== 'pending') return;
    entry.state = 'complete';
    entry.finishedAt = Date.now();
    if (entry.timestamp !== null && params.timestamp !== undefined) {
      entry.durationMs = Math.max(0, Math.round((params.timestamp - entry.timestamp) * 1000));
    } else {
      entry.durationMs = Math.max(0, entry.finishedAt - entry.startedAt);
    }
    this.persistEntry(entry);
    this.emitEntry(entry);
  }

  emitEntry(entry) {
    this.lastChangedAt = Date.now();
    if (this.entryVersion === undefined) this.entryVersion = 0;
    this.entryVersion += 1;
    if (entry) this.lastEntryId = entry.id;
  }

  persistEntry(entry) {
    if (!this.files) return;
    if (entry.persisted) return;
    internal(entry, 'persisted', true);
    try {
      fs.appendFileSync(this.files.requests, `${JSON.stringify({ type: 'request', request: entry })}\n`, { mode: 0o600 });
    } catch (err) {
      console.error(`[capture] 写入抓包记录失败：${err.message}`);
    }
  }

  async stop(reason = 'stopped') {
    if (this.stopPromise) return this.stopPromise;
    this.stopPromise = (async () => {
      this.stopping = true;
      const pendingBody = this.entries
        .map((e) => e.finalizePromise)
        .filter(Boolean);
      if (pendingBody.length) {
        await Promise.race([
          Promise.allSettled(pendingBody),
          delay(1500),
        ]);
      }
      try {
        if (this.ws && this.ws.readyState === WebSocket.OPEN) this.ws.close();
        if (this.ws && this.ws.readyState !== WebSocket.CLOSED) {
          setTimeout(() => { try { this.ws?.terminate(); } catch { /* ignore */ } }, 300).unref?.();
        }
      } catch { /* ignore */ }
      this.failPending(new Error('抓包已停止'));
      // 等待因连接关闭而被中断的响应体任务收尾
      const stillPending = this.entries.map((e) => e.finalizePromise).filter(Boolean);
      if (stillPending.length) {
        await Promise.race([Promise.allSettled(stillPending), delay(800)]);
      }
      for (const entry of this.entries) {
        if (entry.state === 'pending') {
          entry.state = 'incomplete';
          entry.finishedAt = Date.now();
          entry.errorText = entry.errorText || '抓包结束时请求尚未完成';
        }
        this.persistEntry(entry);
      }
      this.status = reason === 'browser-closed' ? 'browser-closed' : reason === 'error' ? 'error' : 'stopped';
      this.endedAt = Date.now();
      this.meta = {
        ...this.meta,
        endedAt: this.endedAt,
        status: this.status,
        counts: { ...computeCounts(this.entries), droppedEntries: this.dropped },
      };
      try {
        writeMeta(this.profileId, this.meta);
        cleanupOldCaptures(this.profileId);
      } catch (err) {
        console.error(`[capture] 写入抓包元数据失败：${err.message}`);
      }
      if (active.get(this.profileId) === this) active.delete(this.profileId);
      return this.meta;
    })();
    return this.stopPromise;
  }
}

// ---------------------------------------------------------------- 对外 API 操作

export async function startCapture(profileId, options = {}, cdpPort = 0) {
  if (!isProfileId(profileId)) throw new Error('环境 ID 格式无效');
  if (active.has(profileId)) {
    const err = new Error('该环境正在抓包，请先执行 capture-stop 停止当前抓包');
    err.status = 409;
    throw err;
  }
  if (!Number.isInteger(cdpPort) || cdpPort < 1 || cdpPort > 65535) {
    const err = new Error('环境未运行或当前会话没有调试端口；请先打开环境并开启自动化端口（开启屏幕伪装/位置自动配置时也会自动提供调试端口）');
    err.status = 409;
    throw err;
  }
  if (starting.has(profileId)) {
    const err = new Error('该环境正在启动抓包，请稍候');
    err.status = 409;
    throw err;
  }
  const task = (async () => {
    const opts = normalizeOptions(options);
    const session = new CaptureSession(profileId, opts, cdpPort);
    await session.start();
    active.set(profileId, session);
    return { capture: session.snapshotMeta(), active: true };
  })();
  starting.set(profileId, task);
  try {
    return await task;
  } finally {
    starting.delete(profileId);
  }
}

export async function stopCapture(profileId, captureId = '') {
  if (!isProfileId(profileId)) throw new Error('环境 ID 格式无效');
  const session = active.get(profileId);
  if (!session) {
    const metas = listStoredMeta(profileId, 20);
    const meta = captureId ? metas.find((m) => m.id === captureId) : metas[0];
    return { capture: meta || null, alreadyStopped: true };
  }
  if (captureId && session.id !== captureId) {
    const metas = listStoredMeta(profileId, 20);
    const meta = metas.find((m) => m.id === captureId);
    return { capture: meta || null, alreadyStopped: true };
  }
  const meta = await session.stop('stopped');
  return { capture: { ...meta, counts: { ...(meta.counts || {}), droppedEntries: session.dropped } }, active: false };
}

export async function stopCaptureForProfile(profileId) {
  if (active.get(profileId)) {
    try { await stopCapture(profileId); } catch { /* 关闭环境时忽略抓包关闭错误 */ }
  }
}

export function captureStatus(profileId, captureId = '') {
  if (!isProfileId(profileId)) throw new Error('环境 ID 格式无效');
  if (captureId && !CAPTURE_ID_RE.test(String(captureId))) throw new Error('抓包记录 ID 无效');
  const session = active.get(profileId);
  if (session && (!captureId || session.meta.id === captureId)) {
    return { active: true, capture: session.snapshotMeta() };
  }
  const metas = listStoredMeta(profileId, 200);
  const meta = captureId ? metas.find((m) => m.id === captureId) : metas[0];
  return { active: !!session && (!captureId || session.meta.id === captureId), capture: meta || null };
}

export async function waitForCaptureRequest(profileId, params = {}, timeoutMs = 30000) {
  if (!isProfileId(profileId)) throw new Error('环境 ID 格式无效');
  const timeout = clampNumber(timeoutMs, 100, 120000, 30000);
  const deadline = Date.now() + timeout;
  let after = params.after !== undefined && params.after !== '' && Number.isFinite(Number(params.after))
    ? Number(params.after) : null;

  for (;;) {
    const ctx = resolveContext(profileId, params.captureId || params.capture);
    if (after === null) {
      after = ctx.entries.reduce((max, e) => Math.max(max, e.seq || 0), 0);
    }
    const filters = { ...params, after };
    const candidates = filterRequests(ctx.entries, filters);
    const ready = candidates.find((e) => e.state !== 'pending' && !e.bodyPending);
    if (ready) {
      return { capture: ctx.meta, active: ctx.active, request: ready };
    }
    if (!ctx.active) {
      const err = new Error('抓包已停止，没有等到匹配的新请求');
      err.status = 408;
      throw err;
    }
    if (Date.now() >= deadline) {
      const err = new Error(`等待匹配请求超时（${Math.round(timeout / 1000)}s）`);
      err.status = 408;
      throw err;
    }
    await delay(120);
  }
}

export const CAPTURE_TARGET_TYPES = SUPPORTED_TARGET_LABEL;
