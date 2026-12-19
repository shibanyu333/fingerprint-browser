import test from 'node:test';
import WebSocket from 'ws';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { cp, writeFile, symlink, mkdtemp, realpath, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { allocateColors } from '../web/identity.js';
import { backgroundCommand } from '../bin/background-tabs.js';
import { agentPrompt } from '../web/agent-prompt.js';

const project = fileURLToPath(new URL('../', import.meta.url));
const run = promisify(execFile);
test('colors survive rename and cloning, prompts bind to one ID and management port', () => {
  const rows = Array.from({ length: 100 }, (_, i) => ({ id: 'env_' + i }));
  allocateColors(rows);
  const originals = rows.map(p => p.iconColor);
  rows.push({ ...rows[0], id: 'env_copy', name: 'renamed' });
  allocateColors(rows);
  assert.deepEqual(rows.slice(0, -1).map(p => p.iconColor), originals);
  assert.equal(new Set(rows.map(p => p.iconColor)).size, 101);
  const prompt = agentPrompt(rows.at(-1), "/Users/Test's Mac/指纹", '3210');
  assert.ok(prompt.includes("cd '/Users/Test'\\''s Mac/指纹'"));
  assert.ok(prompt.includes('tab-open env_copy --url "https://目标网址" --port 3210 --json'));
});

test('real Chrome opens and operates an inactive tab inside the selected environment', {
  skip: process.platform !== 'darwin' || !existsSync('/Applications/Google Chrome.app'),
  timeout: 60000,
}, async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'fpb-agent-test-'));
  let accept, observed;
  const fixture = http.createServer((req, res) => {
    if (req.url === '/regional') accept = req.headers['accept-language'];
    if (req.url === '/no-debug') {
      res.setHeader('Content-Type', 'text/html');
      res.end(`<script>fetch('/observed/' + navigator.language + '/' + Intl.DateTimeFormat().resolvedOptions().timeZone)</script>`);
      return;
    }
    if (req.url.startsWith('/observed/')) observed = req.url;
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.end(`<title>Agent fixture</title><input id="field"><button id="apply">Apply</button><div id="out"></div>
      <a id="other" target="_blank" href="/linked"><span>Open</span></a>
      <a id="cancel" target="_blank" href="/wrong" onclick="return false">Cancel</a>
      <button id="popup" onclick="window.focus();window.open('/popup')">Popup</button>
      <form target="_blank"><button id="send">Submit</button></form>
      <script>apply.onclick = () => { out.textContent = field.value + '-' + document.visibilityState; }</script>`);
  });
  fixture.listen(0, '127.0.0.1');
  await once(fixture, 'listening');
  const probe = http.createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const port = probe.address().port;
  await new Promise(resolve => probe.close(resolve));
  let service;
  t.after(async () => {
    if (service && service.exitCode === null && service.signalCode === null) {
      const end = once(service, 'exit');
      service.kill();
      await end;
    }
    await new Promise(resolve => fixture.close(resolve));
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  const files = ['bin', 'web', 'server', 'package.json'];
  await Promise.all(files.map(f => cp(path.join(project, f), path.join(root, f), { recursive: true })));
  // Test the complete native launch path without contacting public IP services.
  await writeFile(path.join(root, 'server/ipcheck.js'), `
    export async function checkProxy() { throw Error('Unexpected proxy'); }
    export async function checkDirectIp() {
      return { ip: '192.0.2.10', countryCode: 'JP', timezone: 'Asia/Tokyo', latitude: 35, longitude: 139 };
    }
  `);
  await symlink(path.join(project, 'node_modules'), path.join(root, 'node_modules'));
  const base = 'http://127.0.0.1:' + port;
  service = spawn(path.join(project, '.build/manager'), [], {
    cwd: root, env: { ...process.env, PORT: String(port) }, stdio: 'ignore',
  });
  for (let i = 0; i < 200; i++) {
    if (await fetch(base + '/api/health').then(r => r.ok, () => false)) break;
    await delay(100);
  }
  async function create(automation, overrides = {}) {
    const response = await fetch(base + '/api/profiles', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'QA', automation, fingerprint: { autoLocale: false }, engineId: 'system-chrome', startUrl: 'about:blank', ...overrides }),
    });
    assert.equal(response.ok, true);
    return (await response.json()).created[0];
  }
  async function cli(...args) {
    const { stdout } = await run(process.execPath, ['bin/fingerprint-browser.js', ...args, '--port', String(port), '--json'], { cwd: root });
    return JSON.parse(stdout);
  }
  const a = await create(true);
  const b = await create(false);
  await assert.rejects(cli('agent', b.id), /开启自动化/);
  await cli('agent', a.id);
  const initial = (await cli('tabs', a.id)).tabs;
  const opened = await cli('tab-open', a.id, '--url', 'http://127.0.0.1:' + fixture.address().port);
  const tab = ['--tab', opened.tabId];
  let view;
  for (let i = 0; i < 40; i++) {
    view = await cli('tab-read', a.id, ...tab);
    if (view.elements.some(e => e.selector === '#field')) break;
    await delay(50);
  }
  assert.equal(view.title, 'Agent fixture');
  await cli('tab-fill', a.id, ...tab, '--selector', '#field', '--text', 'saved');
  await cli('tab-click', a.id, ...tab, '--selector', '#apply');
  assert.match((await cli('tab-read', a.id, ...tab)).text, /saved-hidden/);
  assert.equal((await cli('tabs', a.id)).tabs.length, initial.length + 1);
  const active = initial.find(t => t.url === 'about:blank');
  const visibility = async id => (await cli('tab-read', a.id, '--tab', id)).visibility;
  assert.equal(await visibility(active.tabId), 'visible');
  for (const [selector, pathname] of [['#other span','/linked'], ['#popup','/popup']]) {
    const result = await cli('tab-click', a.id, ...tab, '--selector', selector);
    assert.ok(result.openedTabId);
    const child = await cli('tab-read', a.id, '--tab', result.openedTabId);
    assert.equal(child.visibility, 'hidden');
    assert.equal(new URL(child.url).pathname, pathname);
    assert.equal(await visibility(active.tabId), 'visible');
  }
  await cli('tab-click', a.id, ...tab, '--selector', '#cancel');
  assert.match((await cli('tab-click', a.id, ...tab, '--selector', '#send')).warning, /拦截/);
  assert.equal((await cli('tabs', a.id)).tabs.length, initial.length + 3);
  const connection = await cli('connect', a.id);
  // Exercise the headed guard without opening any desktop window.
  await assert.rejects(backgroundCommand('tab-click', a.id, { tab: active.tabId, selector: 'body' },
    async () => ({ ...connection, headless: false })), /正在显示/);
  await assert.rejects(cli('tab-read', a.id, '--tab', 'unrelated-id'), /本环境/);
  const manager = await cli('tab-open', a.id, '--url', base);
  const managerTab = ['--tab', manager.tabId];
  for (let i = 0; i < 40; i++) {
    const managerView = await cli('tab-read', a.id, ...managerTab);
    if (managerView.text.includes('复制 AI 提示词')) break;
    await delay(100);
  }
  // Capture only the test page's clipboard write; leave the user's pasteboard alone.
  const { cdpUrl } = await cli('agent', a.id);
  const targets = await (await fetch(cdpUrl + '/json/list')).json();
  const page = new WebSocket(targets.find(p => p.id === manager.tabId).webSocketDebuggerUrl);
  await once(page, 'open');
  try {
    const reply = once(page, 'message');
    page.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression:
      "Object.defineProperty(navigator, 'clipboard', { value: { writeText: async text => document.body.dataset.qaPrompt = text } })"
    } }));
    assert.ok(JSON.parse((await reply)[0]).result);
    await cli('tab-click', a.id, ...managerTab, '--selector', `tr[data-id="${a.id}"] [data-act="agent"]`);
    const copied = once(page, 'message');
    page.send(JSON.stringify({ id: 2, method: 'Runtime.evaluate', params: { expression:'document.body.dataset.qaPrompt', returnByValue:true } }));
    assert.equal(JSON.parse((await copied)[0]).result.result.value, agentPrompt(a, await realpath(root), String(port)));
  } finally {
    page.close();
  }
  const click = selector => cli('tab-click', a.id, ...managerTab, '--selector', selector);
  await click('#btn-new');
  await cli('tab-fill', a.id, ...managerTab, '--selector', '[data-f="name"]', '--text', 'Native UI QA');
  await click('[data-tab="fp"]');
  assert.match((await cli('tab-read', a.id, ...managerTab)).text, /使用已安装的系统浏览器/);
  await click('[data-tab="adv"]');
  await click('[data-f="dockIcon"]');
  await click('[data-x="save"]');
  const list = await cli('list');
  const added = list.data.list.find(profile => profile.name === 'Native UI QA');
  assert.equal(added.deviceMode, 'native');
  assert.equal(added.dockIcon, true);
  const state = async id => (await (await fetch(base + '/api/state')).json()).profiles.find(p => p.id === id);
  assert.equal((await state(added.user_id)).fingerprint.autoLocale, true);
  assert.equal((await state(a.id)).fingerprint.autoLocale, false);
  await cli('tab-click', a.id, ...managerTab, '--selector', `tr[data-id="${b.id}"] [data-act="agent"]`);
  assert.match((await cli('tab-read', a.id, ...managerTab)).text, /开启自动化并复制/);
  assert.equal((await cli('agent', a.id)).profileId, a.id);

  const startUrl = 'http://127.0.0.1:' + fixture.address().port + '/regional';
  const regional = await create(true, { name: 'Locale QA', fingerprint: undefined, startUrl });
  await cli('agent', regional.id);
  const profile = await state(regional.id);
  assert.equal(profile.runtime.headless, true);
  assert.equal(profile.fingerprint.lang, 'ja-JP');
  assert.equal(profile.fingerprint.geolocation, undefined);
  let target;
  for (let i = 0; i < 40; i++) {
    target = (await cli('tabs', regional.id)).tabs.find(t => t.url === startUrl);
    if (target) break;
    await delay(50);
  }
  assert.ok(target, 'expected regional page to load');
  assert.match(accept, /^ja-JP/);
  const second = await cli('tab-open', regional.id, '--url', startUrl + '?next');
  for (const item of [target, second]) {
    const read = await cli('tab-locale', regional.id, '--tab', item.tabId);
    assert.equal(read.language, 'ja-JP');
    assert.equal(read.locale, 'ja-JP');
    assert.equal(read.timeZone, 'Asia/Tokyo');
    assert.ok(read.voiceCount >= read.matchingVoiceCount);
  }
  const manual = await create(false, { fingerprint: undefined, startUrl: new URL('/no-debug', startUrl).href });
  const started = await cli('start', manual.id, '--headless');
  assert.equal(started.info.cdpPort, 0);
  for (let i = 0; i < 100 && !observed; i++) await delay(100);
  assert.equal(observed, '/observed/ja-JP/Asia/Tokyo');
});
