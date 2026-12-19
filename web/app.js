import { iconSvg, allocateColors, profileLabel } from './identity.js';
import { agentPrompt } from './agent-prompt.js';
'use strict';

const state = {
  profiles: [], groups: [], proxies: [], settings: {}, engines: [], options: null,
  view: 'profiles', group: 'all', search: '', selected: new Set(), installTimer: null,
};

const $ = (sel, root = document) => root.querySelector(sel);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmtBytes = (n) => {
  if (!n) return '0 B';
  const u = ['B', 'KB', 'MB', 'GB'];
  const i = Math.min(u.length - 1, Math.floor(Math.log(n) / Math.log(1024)));
  return `${(n / 1024 ** i).toFixed(i ? 1 : 0)} ${u[i]}`;
};
const ago = (ts) => {
  if (!ts) return '从未打开';
  const s = Math.floor((Date.now() - ts) / 1000);
  if (s < 60) return '刚刚';
  if (s < 3600) return `${Math.floor(s / 60)} 分钟前`;
  if (s < 86400) return `${Math.floor(s / 3600)} 小时前`;
  return `${Math.floor(s / 86400)} 天前`;
};

/** 代理检测结果里值得警告的部分 */
function ipWarnings(info) {
  if (!info) return '';
  const out = [];
  if (info.hosting || info.flaggedProxy) {
    out.push('⚠️ 被识别为机房 / 代理 IP，电商平台风控更严，建议换住宅 IP');
  }
  if (info.crossCheck?.conflict) {
    out.push(`⚠️ 两个地理库对这个 IP 判断不一致：ip-api 说 ${esc(info.timezone)}，`
      + `${esc(info.crossCheck.source)} 说 ${esc(info.crossCheck.timezone)}。`
      + '平台用的是哪一家不确定，可能被判"时区与 IP 不符"，建议换条定位更明确的 IP');
  }
  return out.map((t) => `<div class="sub" style="color:var(--amber);margin-top:4px">${t}</div>`).join('');
}

function toast(msg, kind = 'ok', ms = 3600) {
  const el = document.createElement('div');
  el.className = `toast ${kind}`;
  el.textContent = msg;
  $('#toasts').appendChild(el);
  setTimeout(() => el.remove(), ms);
}

async function api(path, opts = {}) {
  const res = await fetch(`/api${path}`, {
    method: opts.method || 'GET',
    headers: opts.body ? { 'Content-Type': 'application/json' } : {},
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  const data = await res.json().catch(() => ({ ok: false, error: '服务端返回了非 JSON' }));
  if (!res.ok || !data.ok) {
    const error = new Error(data.error || `请求失败 (${res.status})`);
    error.status = res.status;
    throw error;
  }
  return data;
}

let refreshVersion = 0;
async function refresh({ background = false } = {}) {
  const version = ++refreshVersion;
  const data = await api('/state');
  const options = state.options || await api('/options');
  if (version !== refreshVersion || (background && !canSyncProfiles())) return;
  const focus = document.activeElement;
  let focusSelector;
  if (background && document.hasFocus() && focus?.matches('button')) {
    if (focus.id) focusSelector = '#' + CSS.escape(focus.id);
    else if (focus.dataset.act) {
      const rowId = focus.closest('tr')?.dataset.id;
      if (rowId) focusSelector = `tr[data-id="${CSS.escape(rowId)}"] [data-act="${CSS.escape(focus.dataset.act)}"]`;
    }
  }
  allocateColors(data.profiles);
  Object.assign(state, {
    profiles: data.profiles, groups: data.groups, proxies: data.proxies,
    settings: data.settings, engines: data.engines, options,
  });
  const profileIds = new Set(data.profiles.map((p) => p.id));
  for (const id of state.selected) if (!profileIds.has(id)) state.selected.delete(id);
  render();
  if (focusSelector) $(focusSelector)?.focus({ preventScroll: true });
}

// ================================================================ 渲染

function render() {
  renderSidebar();
  const views = { profiles: renderProfiles, proxies: renderProxies, engines: renderEngines, settings: renderSettings };
  (views[state.view] || renderProfiles)();
  const fpEngine = state.engines.find((e) => e.kind === 'system' && e.installed) || state.engines.find(e => e.installed);
  $('#foot-status').innerHTML = fpEngine
    ? `内核：${esc(fpEngine.name)}`
    : '<span style="color:var(--amber)">未安装浏览器内核</span>';
}

function renderSidebar() {
  const counts = Object.create(null);
  for (const p of state.profiles) counts[p.group] = (counts[p.group] || 0) + 1;

  const items = [{ id: 'all', name: '全部环境' }, ...state.groups];
  $('#group-list').innerHTML = items.map((g) => `
    <div class="nav-item ${state.view === 'profiles' && state.group === g.id ? 'active' : ''}" data-group="${esc(g.id)}">
      <span>${esc(g.name)}</span>
      <span>
        ${g.id !== 'all' && g.id !== 'default' ? `<span class="edit" data-editgroup="${esc(g.id)}">改名</span> ` : ''}
        <span class="count">${g.id === 'all' ? state.profiles.length : counts[g.id] || 0}</span>
      </span>
    </div>`).join('');

  $('#proxy-count').textContent = state.proxies.length;
  document.querySelectorAll('.nav-item[data-view]').forEach((el) => {
    el.classList.toggle('active', state.view === el.dataset.view);
  });
}

function filteredProfiles() {
  const q = state.search.trim().toLowerCase();
  return state.profiles.filter((p) => {
    if (state.group !== 'all' && p.group !== state.group) return false;
    if (!q) return true;
    return [p.name, profileLabel(p.profileNumber), p.shop, p.account, p.notes, p.lastIpInfo?.ip, p.proxyLabel]
      .some((v) => String(v || '').toLowerCase().includes(q));
  });
}

function renderProfiles() {
  const list = filteredProfiles();
  const sel = state.selected;
  const visibleIds = new Set(list.map((profile) => profile.id));
  for (const id of sel) if (!visibleIds.has(id)) sel.delete(id);
  const runningCount = state.profiles.filter((p) => p.running).length;

  $('#topbar').innerHTML = `
    <h2>环境列表</h2>
    <span class="pill ${runningCount ? 'on' : 'off'}"><i class="dot"></i>运行中 ${runningCount}</span>
    <div class="spacer"></div>
    <button class="btn" id="btn-batch-open" ${sel.size ? '' : 'disabled'}>打开选中 (${sel.size})</button>
    <button class="btn" id="btn-batch-headless" ${sel.size ? '' : 'disabled'}>无头打开选中</button>
    <button class="btn" id="btn-batch-close" ${sel.size ? '' : 'disabled'}>关闭选中</button>
    <button class="btn danger" id="btn-close-all" ${runningCount ? '' : 'disabled'}>全部关闭</button>
    <button class="btn" id="btn-new-batch">批量创建</button>
    <button class="btn" id="btn-new-direct">新建直连环境</button>
    <button class="btn primary" id="btn-new">新建环境</button>`;

  $('#content').innerHTML = `
    ${state.options.nativeDevice ? '' : '<div class="callout">旧版管理端仍在运行。现有环境可继续使用。待环境全部关闭后，退出并重开管理窗口，即可使用 Go 版的本机模式、图标开关和轻量抓包。</div>'}
    ${state.options.nativeDevice && !state.options.nativeLocale ? '<div class="callout">当前管理端尚未支持本机模式的出口地区匹配。待所有环境结束后退出并重开管理端，新建环境即可默认匹配。</div>' : ''}
    <div class="searchbar">
      <input class="input" id="search" aria-label="搜索环境" placeholder="搜索编号 / 名称 / 店铺 / 账号 / IP…" value="${esc(state.search)}">
      ${sel.size ? `<select class="input" id="move-group" style="max-width:180px">
        <option value="">移动到分组…</option>
        ${state.groups.map((g) => `<option value="${esc(g.id)}">${esc(g.name)}</option>`).join('')}
      </select>` : ''}
    </div>
    ${list.length ? `
    <div class="table-wrap"><table>
      <thead><tr>
        <th style="width:34px"><input type="checkbox" id="check-all" aria-label="选择当前列表中的所有环境" ${list.every((p) => sel.has(p.id)) ? 'checked' : ''}></th>
        <th>环境</th><th>代理 / 出口 IP</th><th>指纹</th><th>状态</th><th style="text-align:right">操作</th>
      </tr></thead>
      <tbody>${list.map(rowHtml).join('')}</tbody>
    </table></div>` : `
    <div class="empty">
      <h3>${state.search ? '没有匹配的环境' : '还没有环境'}</h3>
      <p>${state.search ? '试试环境名称、店铺、账号或 IP。' : '为环境命名并选择浏览器配置，Cookie 和登录状态会保存在该环境的目录里。'}</p>
      ${state.search ? '' : '<button class="btn primary" id="btn-empty-new">创建第一个环境</button>'}
    </div>`}`;

  bindProfileEvents(list);
}

function rowHtml(p) {
  const ip = p.lastIpInfo;
  const fp = p.fingerprint;
  const platLabel = { windows: 'Windows', macos: 'macOS', linux: 'Linux' }[fp.platform] || fp.platform;

  const nativeRegion = state.options.nativeLocale && fp.autoLocale === true
    ? (fp.lang && fp.timezone && ip ? '上次匹配 · ' + esc(fp.lang) + ' · ' + esc(fp.timezone) : '语言、时区跟随出口 IP')
    : '跟随系统与浏览器';
  let ipHtml = '<span class="sub">未检测</span>';
  if (ip) {
    const risky = ip.hosting || ip.flaggedProxy;
    const tzConflict = ip.crossCheck?.conflict;
    const flags = [risky ? '机房IP' : '', tzConflict ? '时区库有分歧' : ''].filter(Boolean).join(' · ');
    ipHtml = `<span class="pill ${risky || tzConflict ? 'warn' : 'on'}">${esc(ip.ip)}</span>
      <div class="sub">${esc(ip.countryCode || '')} ${esc(ip.city || '')} · ${esc(ip.latency)}ms${flags ? ` · ${esc(flags)}` : ''}</div>`;
  }

  return `<tr data-id="${esc(p.id)}">
    <td><input type="checkbox" class="row-check" aria-label="选择环境：${esc(p.name)}" ${state.selected.has(p.id) ? 'checked' : ''}></td>
    <td>
      <div class="profile-identity"><span class="profile-icon" title="环境编号 ${profileLabel(p.profileNumber)}">${iconSvg(p.iconColor, p.profileNumber)}</span><div class="name-cell">
        <b>${esc(p.name)}</b>
        <span class="sub">${esc([p.shop, p.account].filter(Boolean).join(' · ') || p.notes || '—')}</span>
      </div>
      </div>
    </td>
    <td>
      <div class="sub mono">${esc(p.proxyLabel)}</div>
      ${ipHtml}
    </td>
    <td>
      <span class="pill">${p.deviceMode === 'native' ? '本机设备' : '自定义 · ' + esc(platLabel) + ' · ' + esc(fp.brand)}</span>${p.headless ? ' <span class="pill">无头</span>' : ''}
      <div class="sub">${p.deviceMode === 'native' ? nativeRegion : esc(fp.timezone) + ' · ' + esc(fp.lang) + ' · 种子 ' + esc(fp.seed)}${p.dockIcon ? ' · 保留图标' : ''}</div>
    </td>
    <td>
      ${p.running
    ? `<span class="pill on"><i class="dot"></i>${p.runtime?.background ? 'AI 后台运行' : p.runtime?.headless ? '无头运行' : '运行中'}</span><div class="sub">${p.runtime?.cdpPort ? `CDP :${p.runtime.cdpPort}` : ''}</div>
       ${p.runtime?.settingsWarning ? `<span class="pill warn">${esc(p.runtime.settingsWarning)}</span>` : ''}`
    : `<span class="pill off"><i class="dot"></i>未运行</span><div class="sub">${ago(p.lastRunAt)}</div>`}
    </td>
    <td class="actions">
      ${p.running
    ? `<button class="btn sm" data-act="close">关闭</button>`
    : p.headless
      ? `<button class="btn sm primary" data-act="open">无头打开</button><button class="btn sm" data-act="open-headed">有界面</button>`
      : `<button class="btn sm primary" data-act="open">打开</button><button class="btn sm" data-act="open-headless">无头</button>`}
      <button class="btn sm" data-act="agent">复制 AI 提示词</button>
      <button class="btn sm ghost" data-act="check">检测</button>
      <button class="btn sm ghost" data-act="edit">编辑</button>
      <button class="btn sm ghost" data-act="more">⋯</button>
    </td>
  </tr>`;
}

function bindProfileEvents(list) {
  const search = $('#search');
  if (search) {
    const applySearch = () => {
      if (state.search === search.value) return;
      state.search = search.value;
      const pos = search.selectionStart;
      renderProfiles();
      const s = $('#search');
      s.focus();
      s.setSelectionRange(pos, pos);
    };
    search.oninput = (e) => { if (!e.isComposing) applySearch(); };
    search.addEventListener('compositionend', applySearch);
  }

  const checkAll = $('#check-all');
  if (checkAll) {
    checkAll.indeterminate = !checkAll.checked && list.some((p) => state.selected.has(p.id));
    checkAll.onchange = (e) => {
      for (const { id } of list) {
        if (e.target.checked) state.selected.add(id);
        else state.selected.delete(id);
      }
      renderProfiles();
    };
  }

  const profilesById = new Map(list.map((p) => [p.id, p]));
  $('#content').querySelectorAll('tbody tr').forEach((tr) => {
    const id = tr.dataset.id;
    const p = profilesById.get(id);
    tr.querySelector('.row-check').onchange = (e) => {
      if (e.target.checked) state.selected.add(id);
      else state.selected.delete(id);
      renderProfiles();
    };
    tr.querySelectorAll('[data-act]').forEach((btn) => {
      btn.onclick = () => handleAction(btn.dataset.act, p, btn);
    });
  });

  const move = $('#move-group');
  if (move) {
    move.onchange = async (e) => {
      if (!e.target.value) return;
      await api('/batch/move-group', { method: 'POST', body: { ids: [...state.selected], group: e.target.value } });
      state.selected.clear();
      toast('已移动分组');
      refresh();
    };
  }

  const on = (sel, fn) => { const el = $(sel); if (el) el.onclick = fn; };
  on('#btn-new', () => profileModal(null));
  on('#btn-empty-new', () => profileModal(null));
  on('#btn-new-direct', (e) => quickCreateDirectProfile(e.currentTarget));
  on('#btn-new-batch', () => batchCreateModal());
  on('#btn-batch-open', () => batchOpen());
  on('#btn-batch-headless', () => batchOpen({ headless: true }));
  on('#btn-batch-close', async () => {
    await api('/batch/close', { method: 'POST', body: { ids: [...state.selected] } });
    toast('已关闭选中环境');
    refresh();
  });
  on('#btn-close-all', async () => {
    const count = state.profiles.filter((profile) => profile.running).length;
    if (!confirm(`关闭所有分组中正在运行的环境？当前共 ${count} 个，包含搜索结果以外的环境。`)) return;
    const r = await api('/batch/close-all', { method: 'POST', body: {} });
    toast(`已关闭 ${r.closed} 个环境`);
    refresh();
  });
}

async function handleAction(act, p, btn) {
  try {
    if (act === 'agent') return copyAgentPrompt(p);
    if (act === 'open' || act === 'open-headless' || act === 'open-headed') {
      btn.disabled = true;
      btn.textContent = '启动中…';
      const body = act === 'open-headless' ? { headless: true } : act === 'open-headed' ? { headless: false } : {};
      const r = await api(`/profiles/${p.id}/launch`, { method: 'POST', body });
      const langTag = r.info.fingerprint?.lang ? ` · ${r.info.fingerprint.lang}` : '';
      toast(`${r.info.headless ? '已无头启动' : '已打开'}「${p.name}」${r.info.ipInfo ? ` · 出口 ${r.info.ipInfo.ip}${langTag}` : ''}`);
      refresh();
    } else if (act === 'close') {
      await api(`/profiles/${p.id}/close`, { method: 'POST', body: {} });
      refresh();
    } else if (act === 'check') {
      btn.disabled = true;
      btn.textContent = '检测中…';
      const r = await api(`/profiles/${p.id}/check`, { method: 'POST', body: {} });
      const langTag = r.fingerprint?.lang ? ` · ${r.fingerprint.lang}` : '';
      toast(`${r.info.ip} · ${r.info.country} ${r.info.city}${langTag} · ${r.info.latency}ms`);
      refresh();
    } else if (act === 'edit') {
      profileModal(p);
    } else if (act === 'more') {
      moreMenu(p, btn);
    }
  } catch (err) {
    toast(err.message, 'err', 7000);
    refresh();
  }
}

async function batchOpen(opts = {}) {
  const ids = [...state.selected];
  const isHeadless = opts.headless === true;
  toast(`正在依次${isHeadless ? '无头启动' : '打开'} ${ids.length} 个环境…`);
  const body = { ids, ...(typeof opts.headless === 'boolean' ? { headless: opts.headless } : {}) };
  const r = await api('/batch/launch', { method: 'POST', body });
  const failed = r.results.filter((x) => !x.ok);
  if (failed.length) {
    toast(`${r.results.length - failed.length} 个已${isHeadless ? '无头启动' : '打开'}，${failed.length} 个失败：${failed.map((f) => `${f.name}(${f.error})`).join('；')}`, 'err', 10000);
  } else {
    toast(`${r.results.length} 个环境已全部${isHeadless ? '无头启动' : '打开'}`);
  }
  refresh();
}

async function copyAgentPrompt(p) {
  const prompt = agentPrompt(p, state.options.projectDir, location.port);
  async function copy() {
    try { await navigator.clipboard.writeText(prompt); toast('已复制该环境的 AI 提示词'); return true; }
    catch { return false; }
  }
  if (p.automation && await copy()) return;
  modal({
    title: 'AI 提示词 · ' + p.name,
    body: `${p.automation ? '' : '<p>此环境尚未开启自动化。开启后，本机 AI 可以操作该环境中的网页。</p>'}
      <textarea class="input prompt-preview" readonly aria-label="环境专属 AI 提示词">${esc(prompt)}</textarea>`,
    footer: `<button class="btn" data-close>关闭</button><button class="btn" data-x="copy">复制提示词</button>
      ${p.automation ? '' : '<button class="btn primary" data-x="enable">开启自动化并复制</button>'}`,
    onMount(root, close) {
      async function copyOrSelect() {
        if (await copy()) close();
        else { root.querySelector('textarea').select(); toast('提示词已选中，按 ⌘C 复制'); }
      }
      root.querySelector('[data-x=copy]').onclick = copyOrSelect;
      const enable = root.querySelector('[data-x=enable]');
      if (enable) enable.onclick = async () => {
        enable.disabled = true;
        try {
          await api('/profiles/' + p.id, { method: 'PUT', body: { automation: true } });
          await copyOrSelect();
          refresh();
        } catch (err) { enable.disabled = false; toast(err.message, 'err'); }
      };
    },
  });
}

function moreMenu(p, btn) {
  const portFlag = location.port && location.port !== '3131' ? ` --port ${location.port}` : '';
  const connectCommand = `npm run --silent cli -- connect ${p.id}${portFlag} --json`;
  modal({
    title: `${p.name}`,
    body: `
      <div class="callout">环境编号 <b>${profileLabel(p.profileNumber)}</b> · ID <code>${esc(p.id)}</code><br>创建于 ${new Date(p.createdAt).toLocaleString('zh-CN')}</div>
      ${p.automation && p.running ? `<div class="field"><label for="ai-connect">AI 连接命令</label>
        <input class="input" id="ai-connect" readonly value="${esc(connectCommand)}">
        <button class="btn" data-x="copy-connect">复制连接命令</button></div>` : ''}
      <div style="display:flex;flex-direction:column;gap:8px">
        ${p.running ? '' : '<button class="btn" data-x="open-headless">无头模式打开（后台无窗口）</button><button class="btn" data-x="open-headed">有界面打开（显示窗口）</button>'}
        <button class="btn" data-x="cookies">导出 Cookie（JSON / Netscape）</button>
        <button class="btn" data-x="capture">网络抓包（查看请求 / 导出 HAR）</button>
        <button class="btn" data-x="clone">克隆环境（独立数据目录）</button>
        ${p.deviceMode === 'native' ? '' : '<button class="btn" data-x="reseed">重新随机指纹</button>'}
        <button class="btn" data-x="force">强制打开（跳过代理检测）</button>
        <button class="btn" data-x="del">移入回收站</button>
        <button class="btn danger" data-x="purge">删除环境并清空 Cookie 数据</button>
      </div>`,
    footer: '<button class="btn" data-close>关闭</button>',
    onMount(root, close) {
      const copy = root.querySelector('[data-x=copy-connect]');
      if (copy) copy.onclick = async () => {
        try {
          await navigator.clipboard.writeText(connectCommand);
          toast('已复制 AI 连接命令');
        } catch {
          root.querySelector('#ai-connect').select();
          toast('已选中命令，可手动复制');
        }
      };
      const act = async (fn, msg) => {
        try { await fn(); close(); toast(msg); refresh(); } catch (e) { toast(e.message, 'err', 7000); }
      };
      const openHeadless = root.querySelector('[data-x=open-headless]');
      if (openHeadless) openHeadless.onclick = () => act(() => api(`/profiles/${p.id}/launch`, { method: 'POST', body: { headless: true } }), `已无头启动「${p.name}」`);
      const openHeaded = root.querySelector('[data-x=open-headed]');
      if (openHeaded) openHeaded.onclick = () => act(() => api(`/profiles/${p.id}/launch`, { method: 'POST', body: { headless: false } }), `已打开「${p.name}」`);
      const captureBtn = root.querySelector('[data-x=capture]');
      if (captureBtn) captureBtn.onclick = () => { close(); openCapturePanel(p); };
      const cookieBtn = root.querySelector('[data-x=cookies]');
      if (cookieBtn) cookieBtn.onclick = () => { close(); openCookiesModal(p); };
      root.querySelector('[data-x=clone]').onclick = () => act(() => api(`/profiles/${p.id}/clone`, { method: 'POST', body: {} }), '已克隆');
      if (root.querySelector('[data-x=reseed]')) root.querySelector('[data-x=reseed]').onclick = () => act(() => api(`/profiles/${p.id}/reseed`, { method: 'POST', body: {} }), '指纹已重新生成');
      root.querySelector('[data-x=force]').onclick = () => act(() => api(`/profiles/${p.id}/launch`, { method: 'POST', body: { force: true } }), '已强制打开（注意可能在用真实 IP）');
      root.querySelector('[data-x=del]').onclick = () => {
        if (!confirm(`将「${p.name}」移入回收站？可在「设置与备份」恢复环境及其原数据目录。`)) return;
        act(() => api(`/profiles/${p.id}`, { method: 'DELETE' }), '已移入回收站');
      };
      root.querySelector('[data-x=purge]').onclick = () => {
        if (!confirm(`彻底删除「${p.name}」？\n\n该环境的 Cookie、登录状态、缓存会一并抹掉，无法恢复。`)) return;
        act(() => api(`/profiles/${p.id}?purge=1`, { method: 'DELETE' }), '已彻底删除');
      };
    },
  });
}

// ================================================================ 环境编辑弹窗

async function quickCreateDirectProfile(btn) {
  const prevText = btn ? btn.textContent : '';
  if (btn) {
    btn.disabled = true;
    btn.textContent = '创建中…';
  }
  try {
    if (!state.options.nativeDevice) throw new Error('请在环境关闭后重启管理端，启用新版功能');
    const prefix = '直连环境';
    const existing = new Set(state.profiles.map((x) => x.name));
    let seq = 1;
    let name = `${prefix}-${String(seq).padStart(2, '0')}`;
    while (existing.has(name)) {
      seq += 1;
      name = `${prefix}-${String(seq).padStart(2, '0')}`;
    }
    await api('/profiles', {
      method: 'POST',
      body: { name, group: state.group === 'all' ? 'default' : state.group,
        proxy: { mode: 'direct' }, deviceMode: 'native' },
    });
    toast('已创建本机直连环境「' + name + '」');
    refresh();
  } catch (err) {
    toast(err.message, 'err', 7000);
  } finally {
    if (btn && btn.isConnected) {
      btn.disabled = false;
      btn.textContent = prevText;
    }
  }
}

function profileModal(p) {
  const isNew = !p;
  const opt = state.options;
  const draft = p ? structuredClone(p) : {
    name: '', group: state.group === 'all' ? 'default' : state.group,
    shop: '', account: '', notes: '', startUrl: '', engineId: '', automation: false, headless: false,
    deviceMode: opt.nativeDevice ? 'native' : 'custom', dockIcon: false,
    proxy: { mode: 'direct', type: 'socks5', host: '', port: '', username: '', password: '' },
    fingerprint: { platform: 'windows', brand: 'Chrome', lang: 'en-US', acceptLang: 'en-US,en', timezone: 'America/New_York', autoLocale: true, webrtc: 'disabled', seed: 0 },
    window: {},
  };
  draft.proxy = draft.proxy || { mode: 'direct' };
  if (!draft.proxy.mode || draft.proxy.mode === 'none') draft.proxy.mode = 'direct';
  let tab = 'basic';
  let manualLocaleTouched = !isNew;
  let routePreview = draft.lastIpInfo ? { info: draft.lastIpInfo, locale: null } : null;

  const formatRoutePreview = (res) => {
    if (!res?.info) return '';
    const info = res.info;
    const matchedLang = res.locale?.lang || (isNew ? '' : draft.fingerprint.lang) || '';
    const matchedTz = info.timezone || res.locale?.tz || (isNew ? '' : draft.fingerprint.timezone) || '';
    const geo = Number.isFinite(Number(info.latitude)) && Number.isFinite(Number(info.longitude))
      ? ` · 定位 ${Number(info.latitude).toFixed(2)},${Number(info.longitude).toFixed(2)}` : '';
    return `<span class="pill">${esc(info.ip)}</span>
      <span class="sub"> ${esc(info.country || info.countryCode || '')} ${esc(info.city || '')} · ${esc(matchedTz)}${matchedLang ? ` · 语言 ${esc(matchedLang)}` : ''}${esc(geo)}${info.latency ? ` · ${info.latency}ms` : ''}</span>
      ${ipWarnings(info)}`;
  };

  const tabsHtml = () => `
    <div class="tabs">
      ${[['basic', '基础'], ['proxy', '代理 IP'], ['fp', '指纹'], ['adv', '高级']]
    .map(([k, label]) => `<div class="tab ${tab === k ? 'active' : ''}" data-tab="${k}">${label}</div>`).join('')}
    </div>`;

  const bodyHtml = () => {
    if (tab === 'basic') {
      return `
        <div class="row">
          <div class="field"><label>环境名称 *</label><input class="input" data-f="name" value="${esc(draft.name)}" placeholder="例：US-Amazon-01"></div>
          <div class="field"><label>分组</label><select class="input" data-f="group">
            ${state.groups.map((g) => `<option value="${esc(g.id)}" ${draft.group === g.id ? 'selected' : ''}>${esc(g.name)}</option>`).join('')}
          </select></div>
        </div>
        <div class="row">
          <div class="field"><label>平台 / 店铺</label><input class="input" data-f="shop" value="${esc(draft.shop)}" placeholder="Amazon / TikTok Shop / eBay…"></div>
          <div class="field"><label>账号备注</label><input class="input" data-f="account" value="${esc(draft.account)}" placeholder="登录邮箱或账号名"></div>
        </div>
        <div class="field"><label>启动后自动打开网址</label><input class="input" data-f="startUrl" value="${esc(draft.startUrl)}" placeholder="https://sellercentral.amazon.com"></div>
        <div class="field"><label>备注</label><textarea class="input" data-f="notes" style="min-height:64px">${esc(draft.notes)}</textarea></div>`;
    }

    if (tab === 'proxy') {
      const px = draft.proxy || {};
      const mode = (!px.mode || px.mode === 'none') ? 'direct' : px.mode;
      return `
        <div class="callout">
          ${draft.deviceMode === 'native' ? (opt.nativeLocale && draft.fingerprint.autoLocale === true ? '每次启动都会重新检测所选线路的出口 IP，匹配网页语言和时区。' : '当前沿用系统与浏览器的区域设置。') : '开启自动匹配后，环境可按出口 IP 设置语言、时区和位置。'}
        </div>
        <div class="field"><label>代理来源</label><select class="input" data-f="proxy.mode">
          <option value="direct" ${mode === 'direct' ? 'selected' : ''}>直连模式（使用本机当前 IP）</option>
          ${opt.physicalRoute ? `<option value="physical" ${mode === 'physical' ? 'selected' : ''}>绕过本机代理（物理网卡直连）</option>` : ''}
          <option value="pool" ${mode === 'pool' ? 'selected' : ''}>从代理池选择</option>
          <option value="custom" ${mode === 'custom' ? 'selected' : ''}>单独填写</option>
        </select></div>
        ${mode === 'direct' ? `
        <div class="hint" style="margin-bottom:10px">使用电脑当前网络出口（开着代理软件就走当前节点，没开就走本地宽带）。</div>
        <button class="btn" data-x="test-direct">检测当前本机 IP</button>
        <div id="direct-test-result" style="margin-top:10px">${formatRoutePreview(routePreview)}</div>` : ''}
        ${mode === 'physical' ? `
        <div class="hint" style="margin-bottom:10px">强制通过 Wi-Fi 或有线网卡直连（跳过本机系统代理）。VPN 禁止网卡直连时网页将无法连接。</div>
        <button class="btn" data-x="test-direct">检测物理网卡出口 IP 并匹配指纹</button>
        <div id="direct-test-result" style="margin-top:10px">${formatRoutePreview(routePreview)}</div>` : ''}
        ${mode === 'pool' ? `
        <div class="field"><label>选择代理</label><select class="input" data-f="proxy.poolId">
          <option value="">— 请选择 —</option>
          ${state.proxies.map((x) => `<option value="${esc(x.id)}" ${px.poolId === x.id ? 'selected' : ''}>${esc(x.label)} (${esc(x.type)})</option>`).join('')}
        </select>${state.proxies.length ? '' : '<div class="hint">代理池是空的，先去左侧「代理池」添加。</div>'}</div>` : ''}
        ${mode === 'custom' ? `
        <div class="row">
          <div class="field" style="flex:0 0 130px"><label>类型</label><select class="input" data-f="proxy.type">
            ${['socks5', 'socks4', 'http', 'https'].map((t) => `<option ${px.type === t ? 'selected' : ''}>${t}</option>`).join('')}
          </select></div>
          <div class="field"><label>主机</label><input class="input" data-f="proxy.host" value="${esc(px.host)}" placeholder="1.2.3.4"></div>
          <div class="field" style="flex:0 0 110px"><label>端口</label><input class="input" data-f="proxy.port" value="${esc(px.port)}" placeholder="1080"></div>
        </div>
        <div class="row">
          <div class="field"><label>用户名</label><input class="input" data-f="proxy.username" value="${esc(px.username)}"></div>
          <div class="field"><label>密码</label><input class="input" type="password" data-f="proxy.password" value="${esc(px.password)}"></div>
        </div>
        <button class="btn" data-x="test-proxy">测试这条代理</button>
        <div id="proxy-test-result" style="margin-top:10px"></div>` : ''}`;
    }

    if (tab === 'fp') {
      const mode = opt.nativeDevice ? `<div class="field"><label>设备参数</label>
        <select class="input" data-f="deviceMode">
          <option value="native" ${draft.deviceMode === 'native' ? 'selected' : ''}>使用本机设备（轻量）</option>
          <option value="custom" ${draft.deviceMode !== 'native' ? 'selected' : ''}>自定义配置</option>
        </select></div>` : '';
      if (draft.deviceMode === 'native') return mode + `
        <div class="callout">使用已安装的系统浏览器和本机硬件。每个环境有独立的数据目录。朗读语音由浏览器和系统提供，不会随 IP 安装或替换。</div>
        ${opt.nativeLocale ? `<div class="field">
          <label class="check"><input type="checkbox" data-f="fingerprint.autoLocale" ${draft.fingerprint.autoLocale === true ? 'checked' : ''}>
            启动时按出口 IP 匹配网页语言和时区</label>
          <div class="hint">启动时向 ip-api.com 和 ipwho.is 查询出口地区。匹配失败时沿用浏览器和系统设置。不会更改定位权限或系统偏好。未开启自动化时，日期格式可能沿用系统设置。</div>
        </div>` : '<div class="hint">当前管理端仅支持跟随系统。待所有环境结束后重开管理端，即可使用出口地区匹配。</div>'}`;
      const fp = draft.fingerprint;
      const plat = opt.platforms.find((x) => x.key === fp.platform) || opt.platforms[0];
      const brand = opt.brands.find((x) => x.key === fp.brand) || opt.brands[0];
      const tzList = fp.timezone && !opt.timezones.includes(fp.timezone)
        ? [fp.timezone, ...opt.timezones]
        : opt.timezones;
      return mode + `
        <div class="callout">
          这里展示的是<b>配置值</b>。自定义系统、品牌和屏幕参数仅影响部分网页接口。不同内核支持的选项不同，种子不能代表一台真实设备。
        </div>
        <div class="row">
          <div class="field"><label>指纹种子</label>
            <div style="display:flex;gap:8px">
              <input class="input" data-f="fingerprint.seed" value="${esc(fp.seed || '')}" placeholder="留空自动生成">
              <button class="btn" data-x="reroll">换一个</button>
            </div>
          </div>
          <div class="field"><label>操作系统</label><select class="input" data-f="fingerprint.platform">
            ${opt.platforms.map((x) => `<option value="${esc(x.key)}" ${fp.platform === x.key ? 'selected' : ''}>${esc(x.label)}</option>`).join('')}
          </select></div>
        </div>
        <div class="row">
          <div class="field"><label>系统版本</label><select class="input" data-f="fingerprint.platformVersion">
            ${plat.versions.map((v) => `<option ${fp.platformVersion === v ? 'selected' : ''}>${esc(v)}</option>`).join('')}
          </select></div>
          <div class="field"><label>浏览器品牌</label><select class="input" data-f="fingerprint.brand">
            ${opt.brands.map((x) => `<option value="${esc(x.key)}" ${fp.brand === x.key ? 'selected' : ''}>${esc(x.key)}</option>`).join('')}
          </select></div>
          <div class="field"><label>品牌版本</label><select class="input" data-f="fingerprint.brandVersion">
            <option value="" ${!fp.brandVersion ? 'selected' : ''}>自动（推荐）</option>
            ${brand.versions.map((v) => `<option ${fp.brandVersion === v ? 'selected' : ''}>${esc(v)}</option>`).join('')}
          </select><div class="hint">改成固定版本会让 UA 字符串和 userAgentData 对不上，除非你清楚在做什么，否则保持自动。</div></div>
        </div>
        <div class="field">
          <label class="check"><input type="checkbox" data-f="fingerprint.autoLocale" ${fp.autoLocale !== false ? 'checked' : ''}>
            打开或检测时按当前出口 IP 自动配置语言、时区和地理位置（推荐）</label>
          <div class="hint">直连模式、物理网卡直连和代理模式均支持：自动识别当前出口 IP 所在国家、时区和城市坐标，同步设置浏览器语言、Accept-Language、时区与 Geolocation（Geolocation 坐标来自 IP 定位，精度约城市级，不会伪装成精确街道地址）。
            ${fp.geolocation ? `<br>当前定位：<span class="mono">${Number(fp.geolocation.latitude).toFixed(4)}, ${Number(fp.geolocation.longitude).toFixed(4)}</span>（accuracy ${esc(fp.geolocation.accuracy || 100)}m）` : ''}</div>
        </div>
        <div class="row">
          <div class="field"><label>语言</label><input class="input" data-f="fingerprint.lang" value="${esc(fp.lang)}"></div>
          <div class="field"><label>Accept-Language</label><input class="input" data-f="fingerprint.acceptLang" value="${esc(fp.acceptLang)}"></div>
        </div>
        <div class="row">
          <div class="field"><label>时区</label><select class="input" data-f="fingerprint.timezone">
            ${tzList.map((t) => `<option ${fp.timezone === t ? 'selected' : ''}>${esc(t)}</option>`).join('')}
          </select></div>
          <div class="field"><label>CPU 核心数</label><input class="input" data-f="fingerprint.hardwareConcurrency" value="${esc(fp.hardwareConcurrency || '')}" placeholder="按种子随机"></div>
          <div class="field"><label>WebRTC</label><select class="input" data-f="fingerprint.webrtc">
            <option value="disabled" ${fp.webrtc === 'disabled' ? 'selected' : ''}>禁止非代理 UDP（防 IP 泄露）</option>
            <option value="default" ${fp.webrtc === 'default' ? 'selected' : ''}>保持默认（不推荐）</option>
          </select></div>
        </div>
        <div class="row">
          <div class="field"><label>屏幕分辨率</label><select class="input" data-f="fingerprint.screenPreset">
            ${opt.screens.map((s) => `<option value="${s.w}x${s.h}" ${fp.screen?.w === s.w && fp.screen?.h === s.h ? 'selected' : ''}>${esc(s.label)}</option>`).join('')}
          </select></div>
          <div class="field" style="display:flex;align-items:flex-end;padding-bottom:8px">
            <label class="check"><input type="checkbox" data-f="fingerprint.spoofScreen" ${fp.spoofScreen !== false ? 'checked' : ''}>启用分辨率伪装</label>
          </div>
        </div>
        <div class="hint" style="margin-top:-6px">
          此处是网页报告的屏幕尺寸设置。窗口大小可在「高级」中调整。
        </div>`;
    }

    const fp = draft.fingerprint;
    const native = draft.deviceMode === 'native';
    const engines = state.engines.filter((e) => e.installed && (!native || e.kind === 'system'));
    return `
      <div class="field"><label>使用的浏览器内核</label><select class="input" data-f="engineId">
        <option value="">${native ? '自动选择系统浏览器' : '跟随默认（优先指纹内核）'}</option>
        ${draft.engineId && !engines.some((e) => e.id === draft.engineId) ? `<option value="${esc(draft.engineId)}" selected>${esc(draft.engineId)}（当前不可用）</option>` : ''}
        ${engines.map((e) => `<option value="${esc(e.id)}" ${draft.engineId === e.id ? 'selected' : ''}>${esc(e.name)}</option>`).join('')}
      </select><div class="hint">不同内核支持的设置有差异。指定内核后，打开环境前会检查它是否可用。</div></div>
      ${opt.nativeDevice ? `<div class="field"><label class="check"><input type="checkbox" data-f="dockIcon" ${draft.dockIcon === true ? 'checked' : ''}>
        关闭后保留独立应用图标</label>
        <div class="hint">有界面打开时，Dock 图标显示列表中的编号和颜色。默认随环境关闭清理，勾选后保留应用副本。无头模式无图标。</div></div>` : ''}
      <div class="field"><label class="check"><input type="checkbox" data-f="automation" ${draft.automation ? 'checked' : ''}>
        开启自动化端口（AI 调用、抓包和浏览器调试，重开环境生效）</label><div class="hint">网页可能识别到自动化状态。只向可信的本机工具提供连接地址。</div></div>
      <div class="field"><label class="check"><input type="checkbox" data-f="headless" ${draft.headless ? 'checked' : ''}>
        默认以无头模式启动（后台运行，不显示窗口和 Dock 图标）</label>
        <div class="hint">适合自动化脚本或 AI 后台操作；需要人工查看或登录时，可在列表或「⋯」菜单临时选择「有界面」打开。</div></div>
      <div class="row">
        <div class="field"><label>窗口宽</label><input class="input" data-f="window.width" value="${esc(draft.window?.width || '')}" placeholder="跟随全局设置"></div>
        <div class="field"><label>窗口高</label><input class="input" data-f="window.height" value="${esc(draft.window?.height || '')}" placeholder="跟随全局设置"></div>
      </div>
      ${native ? '' : `<div class="field"><label>关闭部分指纹伪装（排查网站显示异常时用）</label>
        <div style="display:flex;gap:14px;flex-wrap:wrap;margin-top:6px">
          ${['font', 'audio', 'canvas', 'clientrects', 'gpu'].map((k) => `
            <label class="check"><input type="checkbox" data-spoof="${k}" ${fp.disableSpoofing?.includes(k) ? 'checked' : ''}>${k}</label>`).join('')}
        </div>
        <div class="hint">比如某些网站画布渲染错乱，可以临时关掉 canvas 伪装。</div>
      </div>
      <div class="field"><label>自定义启动参数</label><input class="input" data-f="fingerprint.customArgs" value="${esc(fp.customArgs || '')}" placeholder="--disable-features=xxx --mute-audio"></div>`}`;
  };

  modal({
    title: isNew ? '新建环境' : `编辑：${p.name}`,
    body: `<div id="pm-tabs">${tabsHtml()}</div><div id="pm-body">${bodyHtml()}</div>`,
    footer: '<button class="btn" data-close>取消</button><button class="btn primary" data-x="save">保存</button>',
    onMount(root, close) {
      const rerender = () => {
        $('#pm-tabs', root).innerHTML = tabsHtml();
        $('#pm-body', root).innerHTML = bodyHtml();
        bind();
      };

      const setPath = (path, val) => {
        const keys = path.split('.');
        let obj = draft;
        while (keys.length > 1) {
          const k = keys.shift();
          obj[k] = obj[k] || {};
          obj = obj[k];
        }
        obj[keys[0]] = val;
      };

      const applyDetectedLocale = (info, locale, forceApply = false) => {
        if (!info) return;
        routePreview = { info, locale };
        draft.lastIpInfo = info;
        if (draft.deviceMode !== 'native' && (forceApply || (!manualLocaleTouched && draft.fingerprint.autoLocale !== false))) {
          if (locale?.lang) draft.fingerprint.lang = locale.lang;
          if (locale?.accept) draft.fingerprint.acceptLang = locale.accept;
          if (info.timezone) draft.fingerprint.timezone = info.timezone;
          else if (locale?.tz) draft.fingerprint.timezone = locale.tz;
          if (Number.isFinite(Number(info.latitude)) && Number.isFinite(Number(info.longitude))) {
            draft.fingerprint.geolocation = {
              latitude: Number(info.latitude),
              longitude: Number(info.longitude),
              accuracy: 100,
            };
          }
        }
      };

      function bind() {
        root.querySelectorAll('[data-tab]').forEach((el) => {
          el.onclick = () => { tab = el.dataset.tab; rerender(); };
        });

        root.querySelectorAll('[data-f]').forEach((el) => {
          const path = el.dataset.f;
          const isCheck = el.type === 'checkbox';
          el.onchange = () => {
            setPath(path, isCheck ? el.checked : el.value);
            if (['fingerprint.lang', 'fingerprint.acceptLang', 'fingerprint.timezone'].includes(path)) {
              manualLocaleTouched = true;
            }
            // 切换代理模式 / 系统 / 品牌时，下面的选项要跟着变
            if (['deviceMode', 'proxy.mode', 'fingerprint.platform', 'fingerprint.brand'].includes(path)) {
              if (path === 'deviceMode' && draft.deviceMode === 'native' && draft.engineId?.startsWith('fp-')) draft.engineId = '';
              if (path === 'deviceMode' && draft.deviceMode === 'custom' && !draft.fingerprint.platform) {
                draft.fingerprint = { platform: 'macos', brand: 'Chrome', lang: navigator.language, timezone: Intl.DateTimeFormat().resolvedOptions().timeZone, acceptLang: navigator.languages.join(','), autoLocale: draft.fingerprint.autoLocale !== false };
              }
              if (path === 'proxy.mode') routePreview = null;
              if (path === 'fingerprint.platform') draft.fingerprint.platformVersion = '';
              if (path === 'fingerprint.brand') draft.fingerprint.brandVersion = '';
              rerender();
            }
          };
        });

        root.querySelectorAll('[data-spoof]').forEach((el) => {
          el.onchange = () => {
            const set = new Set(draft.fingerprint.disableSpoofing || []);
            if (el.checked) set.add(el.dataset.spoof); else set.delete(el.dataset.spoof);
            draft.fingerprint.disableSpoofing = [...set];
          };
        });

        const reroll = root.querySelector('[data-x=reroll]');
        if (reroll) {
          reroll.onclick = () => {
            draft.fingerprint.seed = Math.floor(Math.random() * 2147483647) + 1;
            rerender();
          };
        }

        const testDirectBtn = root.querySelector('[data-x=test-direct]');
        if (testDirectBtn) {
          testDirectBtn.onclick = async () => {
            const out = $('#direct-test-result', root);
            testDirectBtn.disabled = true;
            out.innerHTML = '<span class="sub">检测当前出口 IP 中…</span>';
            try {
              const mode = draft.proxy?.mode === 'physical' ? 'physical' : 'direct';
              const r = await api('/ip/check', { method: 'POST', body: { mode } });
              applyDetectedLocale(r.info, r.locale, draft.fingerprint.autoLocale !== false);
              if (out.isConnected) out.innerHTML = formatRoutePreview(routePreview);
            } catch (err) {
              if (out.isConnected) out.innerHTML = `<span class="pill bad">失败</span> <span class="sub">${esc(err.message)}</span>`;
            }
            if (testDirectBtn.isConnected) testDirectBtn.disabled = false;
          };
        }

        const testBtn = root.querySelector('[data-x=test-proxy]');
        if (testBtn) {
          testBtn.onclick = async () => {
            const out = $('#proxy-test-result', root);
            testBtn.disabled = true;
            out.innerHTML = '<span class="sub">检测中…</span>';
            try {
              const r = await api('/proxies/check', { method: 'POST', body: draft.proxy });
              applyDetectedLocale(r.info, r.locale, draft.fingerprint.autoLocale !== false);
              const langTag = r.locale?.lang ? ` · 语言 ${esc(r.locale.lang)}` : '';
              out.innerHTML = `<span class="pill">${esc(r.info.ip)}</span>
                <span class="sub"> ${esc(r.info.country)} ${esc(r.info.city)} · ${esc(r.info.timezone)}${langTag} · ${r.info.latency}ms · ${esc(r.info.isp)}</span>
                ${ipWarnings(r.info)}`;
            } catch (err) {
              out.innerHTML = `<span class="pill bad">失败</span> <span class="sub">${esc(err.message)}</span>`;
            }
            testBtn.disabled = false;
          };
        }
      }

      bind();

      // 新建直连环境时在后台自动检测一次本机当前 IP，预先对齐语言、时区和位置（不阻塞保存）
      if (isNew && draft.deviceMode !== 'native' && draft.proxy.mode === 'direct') {
        api('/ip/check', { method: 'POST', body: { mode: 'direct' } }).then((r) => {
          if (!root.isConnected || draft.proxy.mode !== 'direct') return;
          applyDetectedLocale(r.info, r.locale, false);
          if (tab === 'proxy') {
            const out = $('#direct-test-result', root);
            if (out) out.innerHTML = formatRoutePreview(routePreview);
          } else if (tab === 'fp' && !manualLocaleTouched) {
            rerender();
          }
        }).catch(() => {});
      }

      root.querySelector('[data-x=save]').onclick = async () => {
        if (!draft.name.trim()) { toast('环境名称不能填空', 'err'); return; }
        const body = { ...draft };
        body.fingerprint = { ...draft.fingerprint, seed: Number(draft.fingerprint.seed) || 0 };
        if (body.fingerprint.screenPreset) {
          const [w, h] = String(body.fingerprint.screenPreset).split('x').map(Number);
          if (w && h) body.fingerprint.screen = { w, h };
          delete body.fingerprint.screenPreset;
        }
        if (body.window) {
          body.window = { width: Number(body.window.width) || 0, height: Number(body.window.height) || 0 };
        }
        try {
          if (isNew) await api('/profiles', { method: 'POST', body });
          else await api(`/profiles/${p.id}`, { method: 'PUT', body });
          close();
          toast(isNew ? '环境已创建' : '已保存');
          refresh();
        } catch (err) {
          toast(err.message, 'err', 7000);
        }
      };
    },
  });
}

function openCookiesModal(p) {
  let allCookies = [];
  const filterByDomain = (domain) => {
    const target = String(domain || '').trim().toLowerCase().replace(/^\./, '');
    if (!target) return allCookies;
    return allCookies.filter((c) => {
      const host = String(c.domain || '').toLowerCase().replace(/^\./, '');
      return host === target || host.endsWith('.' + target);
    });
  };
  const netscapeText = (cookies) => {
    const lines = ['# Netscape HTTP Cookie File', '# Generated by fingerprint-browser. Handle as sensitive credentials.', ''];
    for (const c of cookies) {
      const domain = String(c.domain || '').replace(/[\t\r\n]/g, '');
      if (!domain) continue;
      const includeSub = domain.startsWith('.') ? 'TRUE' : 'FALSE';
      const expiry = c.session || !c.expires || c.expires <= 0 ? 0 : Math.floor(c.expires);
      const prefix = c.httpOnly ? '#HttpOnly_' : '';
      const name = String(c.name || '').replace(/[\t\r\n]/g, '');
      const value = String(c.value || '').replace(/[\t\r\n]/g, ' ');
      lines.push([prefix + domain, includeSub, String(c.path || '/'), c.secure ? 'TRUE' : 'FALSE', String(expiry), name, value].join('\t'));
    }
    return lines.join('\n') + '\n';
  };
  modal({
    title: `导出 Cookie · ${p.name}`,
    body: `
      <div class="callout" id="ck-status">正在读取 Cookie…</div>
      <div class="field"><label>按域名过滤（例如 chatgpt.com，留空导出全部）</label>
        <input class="input" id="ck-domain" placeholder="chatgpt.com"></div>
      <div class="hint" id="ck-domains"></div>
      <div style="display:flex;gap:8px;margin-top:10px;flex-wrap:wrap">
        <button class="btn primary" data-x="ck-json">下载 JSON</button>
        <button class="btn" data-x="ck-netscape">下载 Netscape cookies.txt</button>
      </div>
      <div class="hint" style="margin-top:10px">Cookie 包含登录态（含 HttpOnly），属于敏感凭据，请妥善保管。环境需正在运行并具有调试端口；读取过程不会修改网页。</div>`,
    footer: '<button class="btn" data-close>关闭</button>',
    onMount(root, close) {
      const statusEl = $('#ck-status', root);
      const domainInput = $('#ck-domain', root);
      const domainsEl = $('#ck-domains', root);
      const jsonBtn = root.querySelector('[data-x=ck-json]');
      const netscapeBtn = root.querySelector('[data-x=ck-netscape]');
      const refreshStatus = () => {
        const selected = filterByDomain(domainInput.value);
        statusEl.innerHTML = `已读取 <b>${allCookies.length}</b> 条 Cookie${domainInput.value.trim() ? `，当前过滤后 <b>${selected.length}</b> 条` : ''}。
          <div class="sub">如环境未运行，请先打开环境（并确保开启自动化或调试端口）后再试。</div>`;
        jsonBtn.disabled = !selected.length;
        netscapeBtn.disabled = !selected.length;
        const summary = new Map();
        for (const c of allCookies) summary.set(c.domain || '(empty)', (summary.get(c.domain || '(empty)') || 0) + 1);
        domainsEl.innerHTML = allCookies.length
          ? '域名分布：' + [...summary.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([d, n]) => `${esc(d)} (${n})`).join(' · ')
          : '';
      };
      const download = (content, filename, type) => {
        const blob = new Blob([content], { type });
        const url = URL.createObjectURL(blob);
        const link = document.createElement('a');
        link.href = url;
        link.download = filename;
        link.click();
        setTimeout(() => URL.revokeObjectURL(url), 30000);
      };
      const suffix = () => (p.name || 'env').replace(/[^\w.-]+/g, '_');
      jsonBtn.onclick = () => {
        const selected = filterByDomain(domainInput.value);
        download(JSON.stringify(selected, null, 2) + '\n', `cookies-${suffix()}.json`, 'application/json');
      };
      netscapeBtn.onclick = () => {
        const selected = filterByDomain(domainInput.value);
        download(netscapeText(selected), `cookies-${suffix()}.txt`, 'text/plain');
      };
      domainInput.oninput = refreshStatus;
      refreshStatus();
      api(`/profiles/${p.id}/cookies`).then((data) => {
        if (!root.isConnected) return;
        allCookies = data.cookies || [];
        refreshStatus();
      }).catch((err) => {
        if (!root.isConnected) return;
        statusEl.innerHTML = `<span style="color:var(--red)">${esc(err.message)}</span>`;
        jsonBtn.disabled = true;
        netscapeBtn.disabled = true;
      });
    },
  });
}

function openCapturePanel(p) {
  let timer = null;
  let currentCapture = '';
  let active = false;
  modal({
    title: `网络抓包 · ${p.name}`,
    body: `
      <div class="callout" id="cap-status">正在读取抓包状态…</div>
      <div style="display:flex;gap:8px;margin-bottom:10px;flex-wrap:wrap">
        <button class="btn primary" data-x="cap-start">开始抓包</button>
        <button class="btn" data-x="cap-stop">停止</button>
        <button class="btn" data-x="cap-refresh">刷新</button>
        <button class="btn" data-x="cap-har">导出 HAR</button>
      </div>
      <label class="check"><input id="cap-light" type="checkbox" ${state.options.nativeDevice ? 'checked' : 'disabled'}>轻量抓包（保留网址路径、状态和耗时，省略查询参数、头、正文和消息帧）</label>
      <div id="cap-detail"></div>
      <div class="table-wrap" id="cap-list" style="max-height:340px"><div class="sub">加载中…</div></div>
      <div class="hint" style="margin-top:8px">抓包复用浏览器原生 CDP Network 域，不安装 CA 证书；覆盖当前已打开页面及之后新开的标签页。命令行可用 <code>capture-start / capture-list / capture-get / capture-wait / capture-har</code>。</div>`,
    footer: '<button class="btn" data-close>关闭</button>',
    onMount(root, close) {
      const statusEl = $('#cap-status', root);
      const listEl = $('#cap-list', root);
      const detailEl = $('#cap-detail', root);
      const startBtn = root.querySelector('[data-x=cap-start]');
      const stopBtn = root.querySelector('[data-x=cap-stop]');

      const updateButtons = () => {
        startBtn.disabled = active;
        $('#cap-light', root).disabled = active || !state.options.nativeDevice;
        stopBtn.disabled = !active;
      };

      const showDetail = async (requestId) => {
        detailEl.innerHTML = '<span class="sub">读取请求详情…</span>';
        try {
          const r = await api(`/profiles/${p.id}/capture/requests/${encodeURIComponent(requestId)}${currentCapture ? `?capture=${encodeURIComponent(currentCapture)}` : ''}`);
          const req = r.request;
          const bodyText = req.responseBody
            ? (req.responseBody.base64Encoded
              ? `（二进制内容，base64，共 ${req.responseBody.size} 字节，${req.responseBody.truncated ? '已截断' : '未截断'}）\n${req.responseBody.text}`
              : (`${req.responseBody.truncated ? '（已截断）' : ''}${req.responseBody.text}`))
            : (req.bodyPending ? '（响应体读取中…）' : '（无响应体）');
          detailEl.innerHTML = `<div class="callout">
            <b>${esc(req.method)}</b> ${esc(req.url)} · ${esc(req.status ?? '—')} ${esc(req.statusText || '')} · ${esc(req.durationMs ?? '—')}ms
            <div class="sub">${esc(req.resourceType || '')} · ${esc(req.state)} · 请求 ${req.id}（#${req.seq}）${req.failed ? ` · ${esc(req.errorText)}` : ''}</div>
          </div>
          <details open><summary>请求头</summary><pre class="mono" style="white-space:pre-wrap;max-height:160px;overflow:auto">${esc(JSON.stringify(req.requestHeaders || {}, null, 2))}</pre></details>
          ${req.postData ? `<details><summary>请求体</summary><pre class="mono" style="white-space:pre-wrap;max-height:180px;overflow:auto">${esc(req.postData)}</pre></details>` : ''}
          <details><summary>响应头</summary><pre class="mono" style="white-space:pre-wrap;max-height:160px;overflow:auto">${esc(JSON.stringify(req.responseHeaders || {}, null, 2))}</pre></details>
          <details open><summary>响应体</summary><pre class="mono" style="white-space:pre-wrap;max-height:240px;overflow:auto">${esc(bodyText)}</pre></details>
          ${req.wsFrames?.length ? `<details><summary>WebSocket 帧（${req.wsFrames.length}）</summary><pre class="mono" style="white-space:pre-wrap;max-height:200px;overflow:auto">${esc(JSON.stringify(req.wsFrames, null, 2))}</pre></details>` : ''}`;
        } catch (err) {
          detailEl.innerHTML = `<div class="sub" style="color:var(--red)">${esc(err.message)}</div>`;
        }
      };

      const refresh = async () => {
        if (!root.isConnected) { clearInterval(timer); return; }
        try {
          const st = await api(`/profiles/${p.id}/capture`);
          active = !!st.active;
          currentCapture = st.capture?.id || '';
          updateButtons();
          const c = st.capture;
          statusEl.innerHTML = c
            ? `<b>${active ? '抓包中' : '最近一次抓包'} · ${c.options?.metadataOnly ? '轻量' : '完整'}</b> · ${esc(c.id)} · ${new Date(c.startedAt).toLocaleString('zh-CN')}${c.endedAt ? ` → ${new Date(c.endedAt).toLocaleTimeString('zh-CN')}` : ''}
               <div class="sub">请求 ${c.counts?.requests || 0} · 完成 ${c.counts?.completed || 0} · 进行中 ${c.counts?.pending || 0} · 失败 ${c.counts?.failed || 0} · WebSocket ${c.counts?.webSockets || 0}${c.options?.captureBodies === false ? ' · 不保存响应体' : ''}</div>`
            : '还没有抓包记录。请先在「高级」开启自动化端口，重新打开环境后点击「开始抓包」。';
          const data = await api(`/profiles/${p.id}/capture/requests?limit=100&order=desc${currentCapture ? `&capture=${encodeURIComponent(currentCapture)}` : ''}`);
          if (!root.isConnected) return;
          if (!data.requests.length) {
            listEl.innerHTML = `<div class="sub" style="padding:8px">${active ? '等待请求…在环境里操作网页即可看到请求出现。' : '暂无请求记录。'}</div>`;
            return;
          }
          listEl.innerHTML = `<table style="min-width:0"><thead><tr><th>#</th><th>方法</th><th>状态</th><th>地址</th><th>类型</th><th>耗时</th><th>大小</th></tr></thead><tbody>
            ${data.requests.map((r) => `<tr data-req="${esc(r.id)}" style="cursor:pointer">
              <td class="sub">${esc(r.seq)}</td>
              <td><span class="pill">${esc(r.method || 'WS')}</span></td>
              <td class="${r.failed ? 'sub' : ''}" style="${r.failed ? 'color:var(--red)' : ''}">${esc(r.status ?? (r.state === 'pending' ? '…' : '—'))}</td>
              <td class="mono" style="max-width:320px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="${esc(r.url)}">${esc(String(r.url || '').slice(0, 160))}</td>
              <td class="sub">${esc(r.resourceType || '')}</td>
              <td class="sub">${r.durationMs != null ? `${esc(r.durationMs)}ms` : '—'}</td>
              <td class="sub">${fmtBytes(r.bodySize || r.encodedDataLength || 0)}</td>
            </tr>`).join('')}
          </tbody></table>`;
        } catch (err) {
          if (!root.isConnected) return;
          statusEl.innerHTML = `<span style="color:var(--red)">${esc(err.message)}</span>`;
          listEl.innerHTML = '';
          updateButtons();
        }
      };

      listEl.onclick = (e) => {
        const tr = e.target.closest('tr[data-req]');
        if (tr) showDetail(tr.dataset.req);
      };
      startBtn.onclick = async () => {
        startBtn.disabled = true;
        try {
          if ($('#cap-light', root).checked && !state.options.nativeDevice) throw new Error('旧版管理端不支持轻量抓包，请在环境关闭后重启管理端');
          await api(`/profiles/${p.id}/capture/start`, { method: 'POST', body: { metadataOnly: $('#cap-light', root).checked } });
          toast('已开始抓包');
          await refresh();
        } catch (err) { toast(err.message, 'err', 7000); startBtn.disabled = false; }
      };
      stopBtn.onclick = async () => {
        stopBtn.disabled = true;
        try {
          await api(`/profiles/${p.id}/capture/stop`, { method: 'POST', body: {} });
          toast('已停止抓包并保存记录');
          await refresh();
        } catch (err) { toast(err.message, 'err', 7000); stopBtn.disabled = false; }
      };
      root.querySelector('[data-x=cap-refresh]').onclick = () => refresh();
      root.querySelector('[data-x=cap-har]').onclick = async () => {
        try {
          const data = await api(`/profiles/${p.id}/capture/har${currentCapture ? `?capture=${encodeURIComponent(currentCapture)}` : ''}`);
          const blob = new Blob([JSON.stringify(data.har, null, 2)], { type: 'application/json' });
          const url = URL.createObjectURL(blob);
          const link = document.createElement('a');
          link.href = url;
          link.download = `capture-${currentCapture || 'latest'}.har`;
          link.click();
          setTimeout(() => URL.revokeObjectURL(url), 30000);
        } catch (err) { toast(err.message, 'err', 7000); }
      };
      refresh();
      timer = setInterval(refresh, 1500);
    },
  });
}

function batchCreateModal() {
  modal({
    title: '批量创建环境',
    body: `
      <div class="callout">每个环境都有独立的编号、颜色和浏览器数据目录。本机模式沿用这台电脑的设备参数，多个环境可能报告相同的硬件信息。</div>
      <div class="row">
        <div class="field"><label>名称前缀</label><input class="input" id="bc-name" value="环境" placeholder="US-Amazon"></div>
        <div class="field" style="flex:0 0 120px"><label>数量</label><input class="input" id="bc-count" value="5" type="number" min="1" max="100"></div>
      </div>
      <div class="row">
        <div class="field"><label>分组</label><select class="input" id="bc-group">
          ${state.groups.map((g) => `<option value="${esc(g.id)}" ${state.group === g.id ? 'selected' : ''}>${esc(g.name)}</option>`).join('')}
        </select></div>
        <div class="field"><label>设备参数</label><select class="input" id="bc-plat">
          ${state.options.nativeDevice ? '<option value="native">本机设备（轻量）</option>' : ''}
          <option value="">随机</option>
          <option value="windows">Windows</option>
          <option value="macos">macOS</option>
        </select></div>
      </div>
      <div class="field"><label>网络模式</label><select class="input" id="bc-mode">
        <option value="direct">直连模式（使用本机当前 IP）</option>
        ${state.options.physicalRoute ? '<option value="physical">绕过本机代理（物理网卡直连）</option>' : ''}
      </select></div>
      ${state.options.nativeLocale ? '<div class="field"><label class="check"><input type="checkbox" id="bc-locale" checked>启动时按出口 IP 匹配网页语言和时区</label></div>' : ''}
      <div class="field"><label class="check"><input type="checkbox" id="bc-headless">默认以无头模式启动（后台无窗口）</label></div>`,
    footer: '<button class="btn" data-close>取消</button><button class="btn primary" data-x="go">创建</button>',
    onMount(root, close) {
      root.querySelector('[data-x=go]').onclick = async () => {
        const body = {
          name: $('#bc-name', root).value.trim() || '环境',
          count: Number($('#bc-count', root).value) || 1,
          group: $('#bc-group', root).value,
          headless: $('#bc-headless', root).checked,
          proxy: { mode: $('#bc-mode', root)?.value || 'direct' },
          deviceMode: $('#bc-plat', root).value === 'native' ? 'native' : 'custom',
          fingerprint: { platform: $('#bc-plat', root).value || undefined, autoLocale: $('#bc-locale', root)?.checked },
        };
        try {
          const r = await api('/profiles', { method: 'POST', body });
          close();
          toast(`已创建 ${r.created.length} 个环境`);
          refresh();
        } catch (err) { toast(err.message, 'err'); }
      };
    },
  });
}

// ================================================================ 代理池

function renderProxies() {
  const usage = new Map();
  for (const p of state.profiles) {
    if (p.proxy?.mode !== 'pool') continue;
    const id = p.proxy.poolId;
    usage.set(id, (usage.get(id) || 0) + 1);
  }
  $('#topbar').innerHTML = `
    <h2>代理池</h2>
    <div class="spacer"></div>
    <button class="btn" id="btn-check-all-px">全部检测</button>
    <button class="btn" id="btn-import-px">批量导入</button>
    <button class="btn primary" id="btn-add-px">添加代理</button>`;

  $('#content').innerHTML = `
    <div class="callout">
      电商防关联的铁律：<b>一个店铺一个固定 IP</b>，优先住宅 / 静态 ISP，避开机房 IP 和共享出口。<br>
      这里支持 <code>socks5</code>、<code>socks4</code>、<code>http</code>、<code>https</code>，<b>带用户名密码的都能用</b>。
    </div>
    ${state.proxies.length ? `
    <div class="table-wrap"><table>
      <thead><tr><th>代理</th><th>类型</th><th>认证</th><th>最近检测</th><th>绑定环境</th><th style="text-align:right">操作</th></tr></thead>
      <tbody>${state.proxies.map((x) => {
    const used = usage.get(x.id);
    const c = x.lastCheck;
    return `<tr data-id="${esc(x.id)}">
          <td><b>${esc(x.label)}</b><div class="sub mono">${esc(x.host)}:${esc(x.port)}</div></td>
          <td><span class="pill">${esc(x.type)}</span></td>
          <td class="sub">${x.username ? `${esc(x.username)} / ••••••` : '无需认证'}</td>
          <td>${c ? `<span class="pill ${c.ok ? 'on' : 'bad'}">${esc(c.ip || '失败')}</span><div class="sub">${esc(c.countryCode || '')} ${esc(c.city || '')} ${c.latency ? `· ${esc(c.latency)}ms` : ''}</div>` : '<span class="sub">未检测</span>'}</td>
          <td class="sub">${used ? `${used} 个` : '—'}</td>
          <td class="actions">
            <button class="btn sm" data-px="check">检测</button>
            <button class="btn sm ghost" data-px="edit">编辑</button>
            <button class="btn sm ghost danger" data-px="del">删除</button>
          </td>
        </tr>`;
  }).join('')}</tbody>
    </table></div>` : '<div class="empty"><h3>代理池是空的</h3><p>先把你的 SOCKS5 加进来，再绑定到各个环境。</p></div>'}`;

  $('#btn-add-px').onclick = () => proxyModal(null);
  $('#btn-import-px').onclick = importProxyModal;
  $('#btn-check-all-px').onclick = async () => {
    toast(`正在检测 ${state.proxies.length} 条代理…`);
    for (const px of state.proxies) await checkOneProxy(px.id);
    refresh();
  };

  document.querySelectorAll('tbody tr').forEach((tr) => {
    const px = state.proxies.find((x) => x.id === tr.dataset.id);
    tr.querySelectorAll('[data-px]').forEach((btn) => {
      btn.onclick = async () => {
        const act = btn.dataset.px;
        if (act === 'edit') return proxyModal(px);
        if (act === 'del') {
          if (!confirm(`删除代理「${px.label}」？`)) return;
          try {
            await api(`/proxies/${px.id}`, { method: 'DELETE' });
            toast('已删除');
            refresh();
          } catch (err) {
            if (err.status === 409 && confirm(`${err.message}\n\n仍然删除吗？这些环境需要重新配置代理才能启动。`)) {
              try {
                await api(`/proxies/${px.id}?force=1`, { method: 'DELETE' });
                refresh();
              } catch (err) {
                toast(err.message, 'err');
              }
            } else if (err.status !== 409) {
              toast(err.message, 'err');
            }
          }
          return;
        }
        btn.disabled = true;
        btn.textContent = '…';
        await checkOneProxy(px.id);
        refresh();
      };
    });
  });
}

async function checkOneProxy(id) {
  const px = state.proxies.find((x) => x.id === id);
  try {
    const r = await api('/proxies/check', { method: 'POST', body: px });
    await api(`/proxies/${id}`, { method: 'PUT', body: { lastCheck: { ok: true, ...r.info } } });
  } catch (err) {
    await api(`/proxies/${id}`, { method: 'PUT', body: { lastCheck: { ok: false, error: err.message } } });
  }
}

function proxyModal(px) {
  const isNew = !px;
  const d = px ? { ...px } : { label: '', type: 'socks5', host: '', port: '', username: '', password: '', note: '' };
  modal({
    title: isNew ? '添加代理' : '编辑代理',
    body: `
      <div class="row">
        <div class="field" style="flex:0 0 130px"><label>类型</label><select class="input" id="px-type">
          ${['socks5', 'socks4', 'http', 'https'].map((t) => `<option ${d.type === t ? 'selected' : ''}>${t}</option>`).join('')}
        </select></div>
        <div class="field"><label>主机地址 *</label><input class="input" id="px-host" value="${esc(d.host)}" placeholder="proxy.example.com"></div>
        <div class="field" style="flex:0 0 110px"><label>端口 *</label><input class="input" id="px-port" value="${esc(d.port)}" placeholder="1080"></div>
      </div>
      <div class="row">
        <div class="field"><label>用户名</label><input class="input" id="px-user" value="${esc(d.username)}"></div>
        <div class="field"><label>密码</label><input class="input" id="px-pass" type="password" value="${esc(d.password)}"></div>
      </div>
      <div class="field"><label>备注名</label><input class="input" id="px-label" value="${esc(d.label)}" placeholder="留空则用 host:port"></div>
      <button class="btn" data-x="test">测试连通性</button>
      <div id="px-result" style="margin-top:10px"></div>`,
    footer: '<button class="btn" data-close>取消</button><button class="btn primary" data-x="save">保存</button>',
    onMount(root, close) {
      const collect = () => ({
        type: $('#px-type', root).value,
        host: $('#px-host', root).value.trim(),
        port: Number($('#px-port', root).value),
        username: $('#px-user', root).value.trim(),
        password: $('#px-pass', root).value,
        label: $('#px-label', root).value.trim() || `${$('#px-host', root).value.trim()}:${$('#px-port', root).value}`,
      });

      root.querySelector('[data-x=test]').onclick = async (e) => {
        const out = $('#px-result', root);
        e.target.disabled = true;
        out.innerHTML = '<span class="sub">检测中…</span>';
        try {
          const r = await api('/proxies/check', { method: 'POST', body: collect() });
          out.innerHTML = `<span class="pill on">${esc(r.info.ip)}</span> <span class="sub">${esc(r.info.country)} ${esc(r.info.city)} · ${esc(r.info.timezone)} · ${r.info.latency}ms</span>${ipWarnings(r.info)}`;
        } catch (err) {
          out.innerHTML = `<span class="pill bad">失败</span> <span class="sub">${esc(err.message)}</span>`;
        }
        e.target.disabled = false;
      };

      root.querySelector('[data-x=save]').onclick = async () => {
        const body = collect();
        if (!body.host || !body.port) return toast('主机和端口必填', 'err');
        try {
          if (isNew) await api('/proxies', { method: 'POST', body });
          else await api(`/proxies/${px.id}`, { method: 'PUT', body });
          close();
          toast('已保存');
          refresh();
        } catch (err) { toast(err.message, 'err'); }
      };
    },
  });
}

function importProxyModal() {
  modal({
    title: '批量导入代理',
    body: `
      <div class="callout">一行一条，下面几种写法都认：<br>
        <code>1.2.3.4:1080</code><br>
        <code>1.2.3.4:1080:用户名:密码</code><br>
        <code>socks5://用户名:密码@1.2.3.4:1080</code>
      </div>
      <div class="field"><label>默认类型（没写协议头时用）</label><select class="input" id="im-type">
        ${['socks5', 'socks4', 'http', 'https'].map((t) => `<option>${t}</option>`).join('')}
      </select></div>
      <div class="field"><label>代理列表</label><textarea class="input" id="im-text" style="min-height:180px" placeholder="每行一条…"></textarea></div>`,
    footer: '<button class="btn" data-close>取消</button><button class="btn primary" data-x="go">导入</button>',
    onMount(root, close) {
      root.querySelector('[data-x=go]').onclick = async () => {
        const body = { text: $('#im-text', root).value, type: $('#im-type', root).value };
        const r = await api('/proxies/import', { method: 'POST', body });
        close();
        toast(`导入 ${r.added} 条${r.errors.length ? `，${r.errors.length} 条格式不对被跳过` : ''}`, r.errors.length ? 'err' : 'ok', 6000);
        refresh();
      };
    },
  });
}

// ================================================================ 内核

function renderEngines() {
  $('#topbar').innerHTML = '<h2>浏览器内核</h2>';
  $('#content').innerHTML = `
    <div class="callout">
      指纹内核是 <b>fingerprint-chromium</b>（基于 ungoogled-chromium，BSD-3 协议）。
      自定义模式可使用该内核。本机模式使用已安装的系统浏览器。
    </div>
    <div id="engine-list">${state.engines.map(engineCard).join('')}</div>`;

  document.querySelectorAll('[data-install]').forEach((btn) => {
    btn.onclick = async () => {
      btn.disabled = true;
      await api(`/engines/${btn.dataset.install}/install`, { method: 'POST', body: {} });
      pollInstall();
    };
  });
}

function engineCard(e) {
  return `<div class="engine-card">
    <div class="grow">
      <h4>${esc(e.name)} ${e.kind === 'fingerprint' ? '<span class="pill on">指纹内核</span>' : '<span class="pill warn">系统浏览器</span>'}</h4>
      <div class="sub">${e.version ? `版本 ${esc(e.version)} · ` : ''}${e.installed ? '已安装' : '未安装'}</div>
      ${e.path ? `<div class="mono">${esc(e.path)}</div>` : ''}
    </div>
    ${e.installed
    ? '<span class="pill on"><i class="dot"></i>可用</span>'
    : e.downloadable ? `<button class="btn primary" data-install="${esc(e.id)}">下载安装</button>` : ''}
  </div>`;
}

async function pollInstall() {
  clearInterval(state.installTimer);
  state.installTimer = setInterval(async () => {
    const { installState: s } = await api('/engines/install-state');
    const list = $('#engine-list');
    if (!list) return clearInterval(state.installTimer);
    if (s.busy) {
      list.innerHTML = `${state.engines.map(engineCard).join('')}
        <div class="engine-card"><div class="grow">
          <h4>${esc(s.step)}</h4>
          <div class="progress"><i style="width:${s.percent}%"></i></div>
        </div><span class="sub">${s.percent}%</span></div>`;
    } else {
      clearInterval(state.installTimer);
      if (s.error) toast(`安装失败：${s.error}`, 'err', 8000);
      else if (s.percent === 100) toast('内核安装完成');
      refresh();
    }
  }, 700);
}

// ================================================================ 设置

function renderSettings() {
  const g = state.settings.windowGrid || {};
  $('#topbar').innerHTML = '<h2>设置与备份</h2>';
  $('#content').innerHTML = `
    <h3 style="font-size:14px;margin:0 0 12px">批量打开时的窗口排布</h3>
    <div class="row" style="max-width:620px">
      <div class="field"><label>每行几个窗口</label><input class="input" id="s-cols" value="${esc(g.cols)}"></div>
      <div class="field"><label>窗口宽</label><input class="input" id="s-w" value="${esc(g.width)}"></div>
      <div class="field"><label>窗口高</label><input class="input" id="s-h" value="${esc(g.height)}"></div>
    </div>
    <div class="row" style="max-width:620px">
      <div class="field"><label>横向间距</label><input class="input" id="s-gx" value="${esc(g.gapX)}"></div>
      <div class="field"><label>纵向间距</label><input class="input" id="s-gy" value="${esc(g.gapY)}"></div>
      <div class="field"><label>顶部留白</label><input class="input" id="s-oy" value="${esc(g.originY)}"></div>
    </div>
    <button class="btn primary" id="s-save">保存设置</button>

    <h3 style="font-size:14px;margin:30px 0 12px">备份与迁移</h3>
    <div class="callout">
      加密备份包含环境配置、指纹和代理密码。换电脑导入时需要备份密码。<br>
      Cookie 和登录状态保存在 <code>profiles/</code>，完整迁移请单独保管并复制项目文件夹。
    </div>
    <div style="display:flex;gap:8px">
      <button class="btn primary" id="s-export">导出加密备份</button>
      <button class="btn" id="s-import">导入备份</button>
      <button class="btn" id="s-export-plain">导出明文 JSON</button>
      <button class="btn" id="s-trash">环境回收站</button>
    </div>

    <h3 style="font-size:14px;margin:30px 0 12px">让 AI 连接浏览器</h3>
    <div class="callout">
      在环境列表点击「复制 AI 提示词」，将提示词和任务发给能使用本机终端的 AI。每份提示词绑定一个环境 ID。
      AI 可以复用已打开的窗口，在后台标签页中读取、点击和填写。关闭的环境可由 AI 以无窗口模式启动。
    </div>`;

  $('#s-save').onclick = async () => {
    const num = (id, fb) => Number($(`#${id}`).value) || fb;
    await api('/settings', {
      method: 'PUT',
      body: {
        windowGrid: {
          cols: num('s-cols', 4), width: num('s-w', 1024), height: num('s-h', 720),
          gapX: num('s-gx', 24), gapY: num('s-gy', 24), originX: 0, originY: num('s-oy', 40),
        },
      },
    });
    toast('设置已保存');
    refresh();
  };
  $('#s-trash').onclick = async (event) => {
    const button = event.currentTarget;
    button.disabled = true;
    try {
      const { profiles } = await api('/trash');
      if (!button.isConnected) return;
      modal({
        title: '环境回收站',
        body: profiles.length ? `<table><thead><tr><th>环境</th><th>移入时间</th><th>操作</th></tr></thead>
          <tbody>${profiles.map((p) => `<tr><td>${esc(p.name)}<div class="sub">${esc(p.id)}</div></td>
            <td>${esc(new Date(p.deletedAt).toLocaleString())}</td>
            <td><button class="btn" data-restore="${esc(p.id)}">恢复</button></td></tr>`).join('')}</tbody></table>`
          : '<p>回收站为空。</p>',
        footer: '<button class="btn" data-close>关闭</button>',
        onMount(root, close) {
          root.onclick = async (event) => {
            const restore = event.target.closest('[data-restore]');
            if (!restore) return;
            restore.disabled = true;
            try {
              await api(`/trash/${encodeURIComponent(restore.dataset.restore)}/restore`, { method: 'POST' });
              close();
              toast('已恢复到环境列表');
              await refresh();
            } catch (err) {
              toast(err.message, 'err');
              restore.disabled = false;
            }
          };
        },
      });
    } catch (err) {
      toast(err.message, 'err');
    } finally {
      button.disabled = false;
    }
  };
  $('#s-export').onclick = () => backupPasswordModal();
  $('#s-export-plain').onclick = () => {
    if (confirm('明文 JSON 包含环境配置和代理密码，任何拿到文件的人都能读取。继续导出？')) {
      window.location.href = '/api/export';
    }
  };
  $('#s-import').onclick = () => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = '.json';
    input.onchange = async () => {
      const file = input.files[0];
      if (!file) return;
      try {
        const { maxFileSize, isEncryptedBackup } = await import('./backup.js');
        if (file.size > maxFileSize) throw new Error('文件超过备份大小上限');
        const backup = JSON.parse(await file.text());
        if (isEncryptedBackup(backup)) backupPasswordModal(backup);
        else await importBackup(backup);
      } catch (err) { toast(err instanceof SyntaxError ? '备份文件不是有效的 JSON' : err.message, 'err'); }
    };
    input.click();
  };
}

async function importBackup(backup) {
  const r = await api('/import', { method: 'POST', body: backup });
  toast(`导入了 ${r.added} 个环境`);
  await refresh().catch((err) => toast(`已导入，刷新列表失败：${err.message}`, 'err'));
}

function backupPasswordModal(backup) {
  const exporting = !backup;
  modal({
    title: exporting ? '导出加密备份' : '导入加密备份',
    body: `<form id="backup-form"><div class="field">
      <label for="backup-password">备份密码</label>
      <input id="backup-password" class="input" type="password" required
        autocomplete="${exporting ? 'new-password' : 'current-password'}" ${exporting ? 'minlength="12"' : ''}>
      </div>${exporting ? `<div class="field"><label for="backup-repeat">再次输入密码</label>
        <input id="backup-repeat" class="input" type="password" required autocomplete="new-password"></div>
        <p class="sub">请使用至少 12 个字符，并妥善保存。遗失密码后无法恢复备份。</p>` : ''}
      <div role="alert" data-error></div></form>`,
    footer: `<button class="btn" data-close>取消</button>
      <button class="btn primary" form="backup-form" type="submit">${exporting ? '加密并下载' : '解密并导入'}</button>`,
    onMount: (el, close) => {
      const form = $('form', el);
      const field = $('#backup-password', el);
      const button = $('button[type="submit"]', el);
      const error = $('[data-error]', el);
      field.focus();
      form.onsubmit = async (event) => {
        event.preventDefault();
        if (button.disabled) return;
        const password = field.value;
        if (exporting && password !== $('#backup-repeat', el).value) {
          error.textContent = '两次输入的密码不一致';
          $('#backup-repeat', el).focus();
          return;
        }
        button.disabled = true;
        error.textContent = '';
        try {
          const { encryptBackup, decryptBackup } = await import('./backup.js');
          if (exporting) {
            const res = await fetch('/api/export', { cache: 'no-store' });
            if (!res.ok) throw new Error(`读取备份失败（HTTP ${res.status}）`);
            const encrypted = await encryptBackup(await res.json(), password);
            if (!el.isConnected) return;
            const file = new Blob([JSON.stringify(encrypted)], { type: 'application/json' });
            const url = URL.createObjectURL(file);
            const link = document.createElement('a');
            link.href = url;
            link.download = 'fpb-backup-encrypted.json';
            link.click();
            setTimeout(() => URL.revokeObjectURL(url), 30000);
          } else {
            const plain = await decryptBackup(backup, password);
            if (!el.isConnected) return;
            await importBackup(plain);
          }
          close();
        } catch (err) {
          error.textContent = err.message;
          field.focus();
        } finally {
          button.disabled = false;
        }
      };
    },
  });
}

// ================================================================ 通用弹窗

function modal({ title, body, footer, onMount }) {
  const overlay = document.createElement('div');
  overlay.className = 'overlay';
  overlay.innerHTML = `<div class="modal">
    <header><h3>${esc(title)}</h3></header>
    <div class="body">${body}</div>
    <footer>${footer || ''}</footer>
  </div>`;
  $('#modal-root').appendChild(overlay);

  const close = () => {
    document.removeEventListener('keydown', onEsc);
    overlay.remove();
  };
  overlay.onclick = (e) => { if (e.target === overlay) close(); };
  overlay.querySelectorAll('[data-close]').forEach((b) => { b.onclick = close; });
  const onEsc = (e) => {
    if (e.key === 'Escape') close();
  };
  document.addEventListener('keydown', onEsc);

  if (onMount) onMount(overlay.querySelector('.modal'), close);
}

// ================================================================ 启动

document.addEventListener('click', (e) => {
  const groupEl = e.target.closest('[data-group]');
  if (groupEl && !e.target.dataset.editgroup) {
    state.view = 'profiles';
    state.group = groupEl.dataset.group;
    state.selected.clear();
    render();
    return;
  }
  const editEl = e.target.closest('[data-editgroup]');
  if (editEl) {
    const g = state.groups.find((x) => x.id === editEl.dataset.editgroup);
    const name = prompt('分组名称', g.name);
    if (name === null) return;
    if (name.trim()) {
      api(`/groups/${g.id}`, { method: 'PUT', body: { name } }).then(refresh);
    } else if (confirm(`删除分组「${g.name}」？组内环境会移到"未分组"。`)) {
      api(`/groups/${g.id}`, { method: 'DELETE' }).then(refresh);
    }
    return;
  }
  const viewEl = e.target.closest('[data-view]');
  if (viewEl) {
    state.view = viewEl.dataset.view;
    render();
  }
});

$('#add-group').onclick = async () => {
  const name = prompt('新分组名称，例如：美国站 / TikTok / 备用号');
  if (!name || !name.trim()) return;
  await api('/groups', { method: 'POST', body: { name } });
  refresh();
};

function canSyncProfiles() {
  return state.options && state.view === 'profiles' && !document.hidden && !$('.overlay')
    && !document.activeElement?.matches('input, select, textarea');
}

let checkingProfiles = false;
let lastSyncError = '';
setInterval(async () => {
  if (checkingProfiles || !canSyncProfiles()) return;
  checkingProfiles = true;
  try {
    const response = await fetch('/api/v1/user/list');
    if (!response.ok) throw new Error(`管理端响应异常（${response.status}）`);
    const { data } = await response.json();
    const changed = data.list.length !== state.profiles.length || data.list.some((entry, i) => {
      const p = state.profiles[i];
      return p.id !== entry.user_id || p.name !== entry.name || p.group !== entry.group_id
        || p.notes !== entry.remark || p.running !== entry.running
        || !!p.headless !== !!entry.headless
        || !!p.runtime?.headless !== !!entry.runningHeadless
        || (p.runtime?.settingsWarning || '') !== (entry.settingsWarning || '');
    });
    if (changed && canSyncProfiles()) await refresh({ background: true });
    lastSyncError = '';
  } catch (err) {
    if (canSyncProfiles() && err.message !== lastSyncError) {
      toast(`环境列表同步失败：${err.message}`, 'err');
      lastSyncError = err.message;
    }
  } finally {
    checkingProfiles = false;
  }
}, 5000);

refresh().catch((err) => {
  document.body.innerHTML = `<div class="empty"><h3>连不上管理端</h3><p>${esc(err.message)}</p></div>`;
});
