import WebSocket from 'ws';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';

export const tabCommands = {
  agent: '连接本环境；若尚未打开则在后台启动，可加 --with-capture 开始轻量抓包',
  tabs: '列出本环境的网页和 tabId',
  'tab-open': '在本环境新建后台标签页（--url 网址）',
  'tab-read': '读取指定页面的文本和可操作元素（--tab ID）',
  'tab-locale': '读取网页语言、时区与朗读语音支持情况（--tab ID）',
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

// Some browsers populate voices asynchronously. Empty means unavailable at
// sample time, not proof that the system has no voices installed.
async function readLocale() {
  const synth = window.speechSynthesis;
  if (synth && !synth.getVoices().length) {
    await new Promise(resolve => {
      const ready = () => {
        clearTimeout(timer);
        synth.removeEventListener('voiceschanged', ready);
        resolve();
      };
      const timer = setTimeout(ready, 1000);
      synth.addEventListener('voiceschanged', ready);
    });
  }
  const voices = synth?.getVoices() ?? [];
  const { locale, timeZone } = Intl.DateTimeFormat().resolvedOptions();
  const primary = tag => tag.split(/[-_]/)[0].toLowerCase();
  return {
    language: navigator.language, languages: [...navigator.languages], locale, timeZone,
    voiceCount: voices.length,
    defaultVoiceLanguage: voices.find(v => v.default)?.lang ?? null,
    matchingVoiceCount: voices.filter(v => primary(v.lang) === primary(navigator.language)).length,
  };
}

// Serialized into the target page. Never use desktop input or activate a tab.
function pageAction(command, selector, text, headless) {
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
    return { visibility: document.visibilityState, title: document.title, url: location.href, text: (document.body?.innerText || '').slice(0, 16000), elements };
  }
  if (!headless && !document.hidden) throw new Error('目标页正在显示，已保留原页面。请用 tab-open 打开后台副本后操作');
  const hits = document.querySelectorAll(selector);
  if (hits.length !== 1) throw new Error('选择器须匹配一个元素，当前匹配 ' + hits.length + ' 个');
  const el = hits[0];
  if (el.matches(':disabled,[aria-disabled=true]')) throw new Error('元素已禁用');

  // Cover synchronous popups from both clicks and input/change handlers. Never
  // leave hooks in the page after the command or simulate a popup handshake.
  const opensElsewhere = name => name && !/^_(self|parent|top)$/i.test(name) && name !== window.name;
  let newUrl;
  let blocked = false;
  function queue(raw) {
    try {
      const url = new URL(raw, document.baseURI);
      if (/^https?:$/.test(url.protocol) && !url.username && !url.password && !newUrl) {
        newUrl = url.href;
        return;
      }
    } catch {}
    blocked = true;
  }
  function onClick(event) {
    const link = event.target.closest?.('a[href],area[href]');
    if (!link || link.hasAttribute('download') || event.defaultPrevented) return;
    if (!opensElsewhere(link.getAttribute('target') ?? document.querySelector('base[target]')?.target)) return;
    event.preventDefault();
    queue(link.href);
  }
  function onSubmit(event) {
    const name = event.submitter?.getAttribute('formtarget') ?? event.target.getAttribute('target')
      ?? document.querySelector('base[target]')?.target;
    if (!opensElsewhere(name) || event.defaultPrevented) return;
    event.preventDefault();
    blocked = true;
  }
  const open = window.open;
  const focus = window.focus;
  const popup = (url, name = '_blank') => {
    if (name && !opensElsewhere(name)) return open.call(window, url, name);
    if (url) queue(url);
    else blocked = true;
    return null;
  };
  const ignoreFocus = () => {};
  try {
    window.open = popup;
    window.focus = ignoreFocus;
    window.addEventListener('click', onClick);
    window.addEventListener('submit', onSubmit);
    const result = interact();
    if (newUrl) result.newUrl = newUrl;
    if (blocked) result.warning = '已拦截无法安全转到后台的弹窗或表单，请检查页面结果，勿重复提交';
    return result;
  } finally {
    window.removeEventListener('click', onClick);
    window.removeEventListener('submit', onSubmit);
    if (window.open === popup) window.open = open;
    if (window.focus === ignoreFocus) window.focus = focus;
  }

  function interact() {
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
    const result = { profileId: id, cdpUrl: base, headless: conn.headless };
    if (values['with-capture']) {
      const session = await request(endpoint + '/capture/start', 'POST', { metadataOnly: true, reuse: true });
      result.capture = { id: session.capture.id, reused: !!session.reused, metadataOnly: !!session.capture.options?.metadataOnly };
    }
    return result;
  }
  async function openBackground(raw) {
    const url = new URL(raw);
    if (!['https:', 'http:'].includes(url.protocol) && url.href !== 'about:blank') throw new Error('请输入 HTTP 或 HTTPS 网址');
    const version = await getJson(base + '/json/version');
    const { targetId } = await rpc(version.webSocketDebuggerUrl, 'Target.createTarget', { url: url.href, background: true });
    return targetId;
  }
  if (command === 'tab-open') return { tabId: await openBackground(values.url || 'about:blank') };
  const pages = (await getJson(base + '/json/list')).filter(p => p.type === 'page' && !p.url.startsWith('devtools:'));
  if (command === 'tabs') return { tabs: pages.map(p => ({ tabId: p.id, title: p.title, url: p.url })) };
  const target = pages.find(p => p.id === values.tab);
  if (!target) throw new Error('请用 tabs 核对本环境当前的标签页 ID，再传 --tab ID');
  if (command === 'tab-locale') {
    const result = await rpc(target.webSocketDebuggerUrl, 'Runtime.evaluate', {
      expression: '(' + readLocale.toString() + ')()', returnByValue: true, awaitPromise: true,
    });
    if (result.exceptionDetails) throw new Error('无法读取当前页面的语言和语音设置');
    return { tabId: target.id, ...result.result.value };
  }
  if (command !== 'tab-read' && !values.selector) throw new Error('请提供 --selector CSS');
  if (command === 'tab-fill' && values.text === undefined) throw new Error('请提供 --text 值');
  let headless = conn.headless;
  if (command !== 'tab-read' && typeof headless !== 'boolean') {
    // Managers started before this CLI update only report mode in the list.
    const list = await request('/api/v1/user/list');
    headless = list.data.list.find(p => p.user_id === id)?.runningHeadless;
  }
  const args = [command, values.selector ?? '', values.text ?? '', headless === true].map(v => JSON.stringify(v)).join(',');
  const result = await rpc(target.webSocketDebuggerUrl, 'Runtime.evaluate', { expression: '(' + pageAction.toString() + ')(' + args + ')', returnByValue: true });
  if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description?.split('\n')[0] || result.exceptionDetails.text);
  const { newUrl, ...action } = result.result.value;
  if (newUrl) {
    try { action.openedTabId = await openBackground(newUrl); }
    catch { action.warning = '原操作已执行，但未能打开后台新页。请核对结果，勿重复提交'; }
  }
  return { tabId: target.id, ...action };
}
