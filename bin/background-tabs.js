import WebSocket from 'ws';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';

export const tabCommands = {
  agent: '连接本环境；若尚未打开则在后台启动，可加 --with-capture 开始轻量抓包',
  tabs: '列出本环境的网页和 tabId',
  'tab-open': '在本环境新建后台标签页（--url 网址）',
  'tab-read': '读取指定页面（--tab ID，可选 --selector CSS --match 名称 --interactive-only --max-chars 数量）',
  'tab-read-many': '并行读取本环境 1–8 个标签（--tab ID1,ID2，可选 --selector CSS --match 名称）',
  'tab-locale': '读取网页语言、时区与朗读语音支持情况（--tab ID）',
  'tab-click': '在指定页面点击（--tab ID --selector CSS，可选 --motion smooth --snapshot）',
  'tab-hover': '后台悬停（--tab ID --selector CSS，可选 --motion smooth --snapshot）',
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
function pageAction(command, selector, text, headless, options) {
  if (command === 'tab-read') {
    const root = selector ? document.querySelector(selector) : document.body;
    if (!root && !selector) return { visibility: document.visibilityState, title: document.title, url: location.href, text: '', elements: [], loading: true };
    if (!root) throw new Error('读取范围不存在，请核对选择器或等待页面加载');
    const controls = 'a[href],button,input:not([type=hidden]),textarea,select,[role=button],[contenteditable=true]';
    const needle = options.match?.trim().toLowerCase();
    const elements = [];
    let truncated = false;
    function collect(el) {
      if (!el.getClientRects().length) return;
      const label = (el.getAttribute('aria-label') || el.labels?.[0]?.innerText || el.innerText ||
        el.placeholder || el.name || el.title || '').trim().replace(/\s+/g, ' ').slice(0, 120);
      if (needle && !label.toLowerCase().includes(needle)) return;
      if (elements.length >= 80) { truncated = true; return; }
      const parts = [];
      for (let node = el; node && node !== document.body; node = node.parentElement) {
        if (node.id) { parts.unshift('#' + CSS.escape(node.id)); break; }
        let index = 1;
        for (let prev = node.previousElementSibling; prev; prev = prev.previousElementSibling) {
          if (prev.localName === node.localName) index++;
        }
        parts.unshift(node.localName + ':nth-of-type(' + index + ')');
      }
      elements.push({ selector: parts.join(' > '), label });
    }
    if (root.matches(controls)) collect(root);
    for (const el of root.querySelectorAll(controls)) {
      collect(el);
      if (truncated) break;
    }
    const body = options.interactiveOnly || needle ? '' : root.innerText || '';
    return { visibility: document.visibilityState, title: document.title, url: location.href,
      text: body.slice(0, options.maxChars), elements, truncated: truncated || body.length > options.maxChars };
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
    if (!link || event.defaultPrevented) return;
    if (link.hasAttribute('download') || !['http:', 'https:'].includes(link.protocol)) {
      event.preventDefault();
      blocked = true;
      return;
    }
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
    if (command === 'tab-click' || command === 'tab-hover') {
      el.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' });
      const box = el.getBoundingClientRect();
      const width = Math.min(innerWidth, box.right) - Math.max(0, box.left);
      const height = Math.min(innerHeight, box.bottom) - Math.max(0, box.top);
      const x = Math.max(0, box.left) + width / 2;
      const y = Math.max(0, box.top) + height / 2;
      const hit = (cx, cy) => el.isConnected && el.contains(document.elementFromPoint(cx, cy));
      if (width <= 0 || height <= 0 || !hit(x, y)) throw new Error('元素不可见或被遮挡，请重新读取');
      const smooth = options.motion === 'smooth';
      function fire(type, cx = x, cy = y) {
        const pointer = type.startsWith('pointer') || type === 'click';
        const EventClass = pointer ? PointerEvent : MouseEvent;
        el.dispatchEvent(new EventClass(type, {
          bubbles: type !== 'mouseenter', composed: true, cancelable: true, view: window,
          clientX: cx, clientY: cy, pointerId: 1, pointerType: 'mouse', isPrimary: true,
          button: type === 'pointermove' ? -1 : 0, buttons: type.endsWith('down') ? 1 : 0,
          detail: type === 'click' || type.endsWith('down') || type.endsWith('up') ? 1 : 0,
        }));
      }
      let moves = 0;
      if (smooth || command === 'tab-hover') {
        const horizontal = width >= height;
        const distance = smooth ? Math.min(36, Math.max(width, height) * 0.4) : 0;
        const steps = Math.ceil(distance / 4);
        const bend = Math.min(2, distance / 12, Math.min(width, height) / 4);
        for (let i = 0; i <= steps; i++) {
          const t = steps ? i / steps : 1;
          const along = distance * (t ** 3 * (10 + t * (-15 + 6 * t)) - 1);
          const across = i === steps ? 0 : Math.sin(Math.PI * t) * (bend + (Math.random() - 0.5) * Math.min(0.7, bend));
          const cx = x + (horizontal ? along : across);
          const cy = y + (horizontal ? across : along);
          if (!hit(cx, cy)) continue;
          if (!moves) {
            fire('pointerover', cx, cy);
            fire('mouseover', cx, cy);
            fire('mouseenter', cx, cy);
          }
          fire('pointermove', cx, cy);
          fire('mousemove', cx, cy);
          moves++;
          if (blocked || newUrl) break;
        }
      }
      if (command === 'tab-hover') return { hovered: true, moves };
      const available = () => !blocked && !newUrl && hit(x, y) && !el.matches(':disabled,[aria-disabled=true]');
      if (smooth && available()) {
        fire('pointerdown');
        fire('mousedown');
        el.focus?.({ preventScroll: true });
        fire('pointerup');
        fire('mouseup');
      }
      if (!available()) return { clicked: false, moves, warning: '目标已变化，请先核对页面结果' };
      if (smooth) fire('click');
      else el.click();
      return { clicked: true, moves };
    }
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

function readOptions(values) {
  const maxChars = Number(values.maxChars ?? values['max-chars'] ?? 16000);
  if (!Number.isInteger(maxChars) || maxChars < 1 || maxChars > 50000) throw new Error('maxChars 范围为 1–50000');
  if (values.match !== undefined && !values.match.trim()) throw new Error('match 需要控件名称关键词');
  return { maxChars, match: values.match, interactiveOnly: values.interactiveOnly ?? values['interactive-only'] };
}

async function evaluatePage(target, command, values, headless) {
  const options = command === 'tab-read' ? readOptions(values) : { motion: values.motion };
  const args = [command, values.selector ?? '', values.text ?? '', headless === true, options];
  const result = await rpc(target.webSocketDebuggerUrl, 'Runtime.evaluate', {
    expression: '(' + pageAction.toString() + ')(...' + JSON.stringify(args) + ')', returnByValue: true,
  });
  if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description?.split('\n')[0] || result.exceptionDetails.text);
  return { tabId: target.id, ...result.result.value };
}

export async function backgroundCommand(command, id, values, request) {
  if (values.motion !== undefined && (values.motion !== 'smooth' || !['tab-click','tab-hover'].includes(command))) {
    throw new Error('仅 tab-click 和 tab-hover 支持 --motion smooth');
  }
  const snapshot = values.snapshot === true ? { ...readOptions(values), selector: values.scope } : values.snapshot;
  if (snapshot) readOptions(snapshot);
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
    if (url.username || url.password || (!['https:', 'http:'].includes(url.protocol) && url.href !== 'about:blank')) throw new Error('请输入不含账号密码的 HTTP 或 HTTPS 网址');
    const version = await getJson(base + '/json/version');
    const { targetId } = await rpc(version.webSocketDebuggerUrl, 'Target.createTarget', { url: url.href, background: true });
    return targetId;
  }
  const listPages = async () => (await getJson(base + '/json/list')).filter(p => p.type === 'page' && !p.url.startsWith('devtools:'));
  async function observe(result, opening = false) {
    if (!snapshot) return result;
    const tabId = result.openedTabId || result.tabId;
    const deadline = Date.now() + 4000;
    for (;;) {
      try {
        const page = (await listPages()).find(p => p.id === tabId);
        if (!page || (opening && (!page.url || page.url === 'about:blank'))) throw new Error('等待页面加载');
        const view = await evaluatePage(page, 'tab-read', snapshot);
        if (view.loading || (opening && view.url === 'about:blank')) throw new Error('等待页面加载');
        return { ...result, snapshot: view };
      } catch (error) {
        if (Date.now() >= deadline || /not a valid selector|SyntaxError/i.test(error.message)) {
          return { ...result, snapshotError: error.message, nextAction: 'tab-read' };
        }
        await delay(100);
      }
    }
  }
  if (command === 'tab-open') {
    const url = values.url || 'about:blank';
    return observe({ tabId: await openBackground(url) }, url !== 'about:blank');
  }
  const pages = await listPages();
  if (command === 'tabs') return { tabs: pages.map(p => ({ tabId: p.id, title: p.title, url: p.url })) };
  if (command === 'tab-read-many') {
    const reads = values.reads ?? (values.tab || '').split(',').map(tab => ({ ...values, tab: tab.trim() }));
    if (!reads.length || reads.length > 8 || reads.some(r => !r.tab) || new Set(reads.map(r => r.tab)).size !== reads.length) {
      throw new Error('需要 1–8 个不同的标签页 ID');
    }
    const results = await Promise.all(reads.map(async read => {
      const target = pages.find(p => p.id === read.tab);
      try {
        if (!target) throw new Error('标签页不属于本环境或已关闭');
        const view = await evaluatePage(target, 'tab-read', { ...read, maxChars: read.maxChars ?? read['max-chars'] ?? 4000 });
        return { ok: true, ...view };
      } catch (error) {
        return { tabId: read.tab, ok: false, error: error.message };
      }
    }));
    const failed = results.filter(r => !r.ok).length;
    return { succeeded: results.length - failed, failed, results };
  }
  const target = pages.find(p => p.id === values.tab);
  if (!target) throw new Error('请用 tabs 核对本环境当前的标签页 ID，再传 --tab ID');
  if (command === 'close-owned-tab') {
    const state = await rpc(target.webSocketDebuggerUrl, 'Runtime.evaluate', { expression: 'document.hidden', returnByValue: true });
    if (state.result?.value !== true) throw new Error('目标页正在显示，已保留标签');
    const browser = await getJson(base + '/json/version');
    const closed = await rpc(browser.webSocketDebuggerUrl, 'Target.closeTarget', { targetId: target.id });
    if (!closed.success) throw new Error('关闭失败，请核对标签状态');
    return { closed: target.id };
  }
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
  const { newUrl, ...action } = await evaluatePage(target, command, values, headless);
  if (newUrl) {
    try { action.openedTabId = await openBackground(newUrl); }
    catch { action.warning = '原操作已执行，但未能打开后台新页。请核对结果，勿重复提交'; }
  }
  return observe(action, !!action.openedTabId);
}
