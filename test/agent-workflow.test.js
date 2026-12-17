import test from 'node:test';
import WebSocket from 'ws';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { cp, symlink, mkdtemp, realpath, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { allocateColors } from '../web/identity.js';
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
  const fixture = http.createServer((_req, res) => {
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.end(`<title>Agent fixture</title><input id="field"><button id="apply">Apply</button><div id="out"></div>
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
  await symlink(path.join(project, 'node_modules'), path.join(root, 'node_modules'));
  const base = 'http://127.0.0.1:' + port;
  service = spawn(path.join(project, '.build/manager'), [], {
    cwd: root, env: { ...process.env, PORT: String(port) }, stdio: 'ignore',
  });
  for (let i = 0; i < 200; i++) {
    if (await fetch(base + '/api/health').then(r => r.ok, () => false)) break;
    await delay(100);
  }
  async function create(automation) {
    const response = await fetch(base + '/api/profiles', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'QA', automation, engineId: 'system-chrome', startUrl: 'about:blank' }),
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
  await cli('tab-click', a.id, ...managerTab, '--selector', `tr[data-id="${b.id}"] [data-act="agent"]`);
  assert.match((await cli('tab-read', a.id, ...managerTab)).text, /开启自动化并复制/);
  assert.equal((await cli('agent', a.id)).profileId, a.id);
});
