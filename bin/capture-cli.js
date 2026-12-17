import fs from 'node:fs';
import path from 'node:path';

export const captureCommands = {
  'capture-start': '开始抓包（可用 --metadata-only 仅记录网络概要；--no-bodies --max-body --max-post-data --max-entries --max-ws-frames --max-ws-frame-bytes）',
  'capture-stop': '停止抓包并保存记录',
  'capture-status': '查看当前或最近一次抓包状态与数量（--capture 查看指定记录）',
  'capture-list': '列出捕获的请求（--limit --after --before --method --status --url --search --type --tab --failed --order --capture）',
  'capture-get': '查看单条请求的请求头、响应头与响应体（--request ID 或序号；--capture 指定记录）',
  'capture-wait': '等待下一条匹配的新请求（--url/--method/--status/--type/--search/--tab/--failed --after 序号 --timeout 秒）',
  'capture-har': '导出 HAR 1.2（--out 文件；未指定时输出到标准输出；--no-bodies / --no-websockets 可省略内容）',
};

const FILTER_KEYS = ['url', 'method', 'status', 'search', 'type', 'tab', 'after', 'before', 'limit', 'order', 'failed'];

function numeric(value) {
  if (value === undefined || value === '') return undefined;
  const n = Number(value);
  if (!Number.isFinite(n)) throw new Error(`需要数字参数，收到：${value}`);
  return n;
}

function buildQuery(values, extra = {}) {
  const params = new URLSearchParams();
  if (values.capture) params.set('capture', values.capture);
  for (const key of FILTER_KEYS) {
    if (values[key] !== undefined && values[key] !== '') params.set(key, String(values[key]));
  }
  if (values.failed) params.set('failed', '1');
  if (values['no-bodies']) params.set('bodies', '0');
  if (values['no-websockets']) params.set('websockets', '0');
  for (const [key, value] of Object.entries(extra)) {
    if (value !== undefined && value !== '') params.set(key, String(value));
  }
  return params.toString() ? `?${params}` : '';
}

export async function captureCommand(command, id, values, request) {
  const base = `/api/profiles/${encodeURIComponent(id)}/capture`;
  if (command === 'capture-start') {
    const body = {};
    if (values['metadata-only']) {
      if (!(await request('/api/options')).metadataCapture) throw new Error('当前管理端不支持轻量抓包，请在环境关闭后重启管理端');
      body.metadataOnly = true;
    }
    if (values['no-bodies']) body.captureBodies = false;
    if (values['max-body'] !== undefined) body.maxBodyBytes = numeric(values['max-body']);
    if (values['max-post-data'] !== undefined) body.maxPostDataBytes = numeric(values['max-post-data']);
    if (values['max-entries'] !== undefined) body.maxEntries = numeric(values['max-entries']);
    if (values['max-ws-frames'] !== undefined) body.maxWebSocketFrames = numeric(values['max-ws-frames']);
    if (values['max-ws-frame-bytes'] !== undefined) body.maxWebSocketFrameBytes = numeric(values['max-ws-frame-bytes']);
    return request(`${base}/start`, 'POST', body);
  }
  if (command === 'capture-stop') {
    return request(`${base}/stop`, 'POST', { captureId: values.capture || '' });
  }
  if (command === 'capture-status') {
    const query = values.capture ? `?capture=${encodeURIComponent(values.capture)}` : '';
    return request(base + query);
  }
  if (command === 'capture-list') {
    return request(`${base}/requests${buildQuery(values)}`);
  }
  if (command === 'capture-get') {
    if (!values.request) {
      throw new Error('请用 --request 指定请求 ID 或序号（可先用 capture-list 查看）');
    }
    const query = values.capture ? `?capture=${encodeURIComponent(values.capture)}` : '';
    return request(`${base}/requests/${encodeURIComponent(values.request)}${query}`);
  }
  if (command === 'capture-wait') {
    const body = {};
    if (values.capture) body.captureId = values.capture;
    for (const key of ['url', 'method', 'status', 'search', 'type', 'tab', 'after', 'before']) {
      if (values[key] !== undefined && values[key] !== '') {
        body[key] = key === 'after' || key === 'before' ? numeric(values[key]) : values[key];
      }
    }
    if (values.failed) body.failed = true;
    const seconds = values.timeout === undefined ? 30 : numeric(values.timeout);
    if (seconds < 0.1 || seconds > 120) throw new Error('--timeout 范围是 0.1 到 120 秒');
    body.timeoutMs = Math.round(seconds * 1000);
    return request(`${base}/wait`, 'POST', body);
  }
  if (command === 'capture-har') {
    const data = await request(`${base}/har${buildQuery(values)}`);
    const har = data.har;
    if (values.out) {
      const target = path.resolve(String(values.out));
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, JSON.stringify(har, null, 2), { mode: 0o600 });
      return {
        capture: data.capture?.id || '',
        path: target,
        entries: har?.log?.entries?.length || 0,
      };
    }
    return { __raw: JSON.stringify(har, null, values.json ? 0 : 2) };
  }
  throw new Error(`未知抓包命令 ${command}`);
}
