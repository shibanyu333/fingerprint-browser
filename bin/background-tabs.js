import WebSocket from 'ws';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';

export const tabCommands = {
  agent: '连接本环境；若尚未打开则在后台启动，可加 --with-capture 开始轻量抓包',
  tabs: '列出本环境的网页和 tabId',
  'tab-open': '在本环境新建后台标签页（--url 网址）',
  'tab-read': '读取指定页面的文本和可操作元素（--tab ID）',
  'tab-click': '在指定页面点击（--tab ID --selector CSS）',
  'tab-fill': '在指定页面填写输入框（--tab ID --selector CSS --text 值）',
};

async function rpc(url, method, params) {
  const ws = new WebSocket(url, { handshakeTimeout: 5000, perMessageDeflate: false });
  try {
    await once(ws, 'open');
    return await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('浏览器操作超时')), 12000);
      const finish = (fn, value) => { clearTimeout(timeout); fn(value); };
      ws.once('error', (err) => finish(reject, err));
      ws.once('close', () => finish(reject, new Error('标签页连接已结束')));
      ws.on('message', (msg) => {
        const response = JSON.parse(msg);
        if (response.id !== 1) return;
        if (response.error) finish(reject, new Error(response.error.message));
        else finish(resolve, response.result);
      });
      ws.send(JSON.stringify({ id: 1, method, params }));
    });
  } finally { ws.close(); }
}

// Serialized into the target page. Never use desktop input or activate a tab.
function pageAction(command, selector, text) {
  if (command === 'tab-read') {
    const elements = [...document.querySelectorAll('a[href],button,input:not([type=hidden]),textarea,select,[role=button],[contenteditable=true]')]
      .filter(el => el.getClientRects().length).slice(0, 80).map(el => {
        const parts = [];
        for (let node = el; node && node !== document.body; node = node.parentElement) {
          if (node.id) { parts.unshift('#' + CSS.escape(node.id)); break; }
          const peers = [...node.parentElement.children].filter(p => p.localName === node.localName);
          parts.unshift(node.localName + (peers.length > 1 ? ':nth-of-type(' + (peers.indexOf(node) + 1) + ')' : ''));
        }
        return { selector: parts.join(' > '), label: (el.getAttribute('aria-label') || el.labels?.[0]?.innerText || el.innerText || el.placeholder || el.name || '').trim().slice(0, 120) };
      });
    return { title: document.title, url: location.href, text: (document.body?.innerText || '').slice(0, 16000), elements };
  }
  const hits = document.querySelectorAll(selector);
  if (hits.length !== 1) throw new Error('选择器须匹配一个元素，当前匹配 ' + hits.length + ' 个');
  const el = hits[0];
  if (el.matches(':disabled,[aria-disabled=true]')) throw new Error('元素已禁用');
  if (command === 'tab-click') { el.click(); return { clicked: true }; }
  if (el.readOnly) throw new Error('输入框只读');
  if (el.isContentEditable) el.textContent = text;
  else {
    if (!el.matches('input:not([type=file]):not([type=checkbox]):not([type=radio]),textarea,select')) throw new Error('请选择可填写的输入框');
    const proto = el instanceof HTMLInputElement ? HTMLInputElement.prototype : el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLSelectElement.prototype;
    Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, text);
  }
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
  return { filled: true };
}

async function getJson(url) {
  const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(4000) });
  if (!response.ok) throw new Error('无法读取浏览器标签页');
  return response.json();
}

export async function backgroundCommand(command, id, values, request) {
  const endpoint = '/api/profiles/' + id;
  if (values['with-capture'] && !(await request('/api/options')).metadataCapture) {
    throw new Error('当前管理端不支持轻量抓包，请在环境关闭后重启管理端');
  }
  let conn;
  try { conn = await request(endpoint + '/connection'); }
  catch (err) {
    if (command !== 'agent' || err.httpStatus !== 409) throw err;
    const options = await request('/api/options');
    if (!options.backgroundAgents) throw new Error('当前管理端需在现有环境结束后重开，才能后台启动关闭的环境');
    const list = await request('/api/v1/user/list');
    const profile = list.data.list.find(p => p.user_id === id);
    if (!profile || profile.running) throw err;
    try { await request(endpoint + '/launch', 'POST', { background: true }); }
    catch (startError) { if (!/正在启动|已经在运行/.test(startError.message)) throw startError; }
    for (let i = 0; !conn; i++) {
      try { conn = await request(endpoint + '/connection'); }
      catch (e) { if (i >= 60 || ![409, 503].includes(e.httpStatus)) throw e; await delay(250); }
    }
  }
  if (conn.profileId !== id || !Number.isInteger(conn.cdpPort) || conn.cdpPort < 1 || conn.cdpPort > 65535) throw new Error('环境连接信息无效');
  const base = 'http://127.0.0.1:' + conn.cdpPort;
  if (command === 'agent') {
    const result = { profileId: id, cdpUrl: base };
    if (values['with-capture']) {
      const session = await request(endpoint + '/capture/start', 'POST', { metadataOnly: true, reuse: true });
      result.capture = { id: session.capture.id, reused: !!session.reused, metadataOnly: !!session.capture.options?.metadataOnly };
    }
    return result;
  }
  if (command === 'tab-open') {
    const url = new URL(values.url || 'about:blank');
    if (!['https:', 'http:'].includes(url.protocol) && url.href !== 'about:blank') throw new Error('请输入 HTTP 或 HTTPS 网址');
    const version = await getJson(base + '/json/version');
    const { targetId } = await rpc(version.webSocketDebuggerUrl, 'Target.createTarget', { url: url.href, background: true });
    return { tabId: targetId };
  }
  const pages = (await getJson(base + '/json/list')).filter(p => p.type === 'page' && !p.url.startsWith('devtools:'));
  if (command === 'tabs') return { tabs: pages.map(p => ({ tabId: p.id, title: p.title, url: p.url })) };
  const target = pages.find(p => p.id === values.tab);
  if (!target) throw new Error('请用 tabs 核对本环境当前的标签页 ID，再传 --tab ID');
  if (command !== 'tab-read' && !values.selector) throw new Error('请提供 --selector CSS');
  if (command === 'tab-fill' && values.text === undefined) throw new Error('请提供 --text 值');
  const args = [command, values.selector ?? '', values.text ?? ''].map(v => JSON.stringify(v)).join(',');
  const result = await rpc(target.webSocketDebuggerUrl, 'Runtime.evaluate', { expression: '(' + pageAction.toString() + ')(' + args + ')', returnByValue: true });
  if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description?.split('\n')[0] || result.exceptionDetails.text);
  return { tabId: target.id, ...result.result.value };
}
