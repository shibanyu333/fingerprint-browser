#!/usr/bin/env node
import { backgroundCommand, tabCommands } from './background-tabs.js';
import { captureCommands, captureCommand } from './capture-cli.js';
import { cookieCommands, cookieCommand } from './cookies-cli.js';
import { parseArgs } from 'node:util';
import { isProfileId } from '../server/store.js';

const commands = {
  ...Object.fromEntries(Object.entries(tabCommands).map(([name, description]) => [name, { description, path: '/api/profiles/:id/connection' }])),
  ...Object.fromEntries(Object.entries(captureCommands).map(([name, description]) => [name, { description, path: '/api/profiles/:id/capture' }])),
  ...Object.fromEntries(Object.entries(cookieCommands).map(([name, description]) => [name, { description, path: '/api/profiles/:id/cookies' }])),
  health: { description: '检查本机管理端', path: '/api/health' },
  list: { description: '列出环境 ID、运行状态和名称', path: '/api/v1/user/list' },
  start: { description: '打开环境（可用 --headless 无头启动，--headed 强制显示窗口）', path: '/api/profiles/:id/launch', method: 'POST' },
  connect: { description: '获取已开启自动化的运行环境的本机 CDP 地址', path: '/api/profiles/:id/connection' },
  stop: { description: '关闭环境', path: '/api/profiles/:id/close', method: 'POST' },
  trash: { description: '列出回收站中的环境', path: '/api/trash' },
  restore: { description: '按原 ID 和数据目录恢复环境', path: '/api/trash/:id/restore', method: 'POST' },
};

function printHelp(json) {
  const entries = Object.entries(commands).map(([name, { description, path }]) => ({
    name, arguments: path.includes(':id') ? ['id'] : [], description,
  }));
  if (json) return console.log(JSON.stringify({
    commands: entries,
    options: [
      '--port', '--json', '--help', '--headless', '--headed',
      '--url', '--tab', '--selector', '--text',
      '--capture', '--request', '--limit', '--after', '--before', '--order',
      '--method', '--status', '--type', '--search', '--failed', '--timeout', '--out',
      '--metadata-only', '--with-capture', '--no-bodies', '--no-websockets', '--max-body', '--max-post-data',
      '--max-entries', '--max-ws-frames', '--max-ws-frame-bytes',
      '--domain', '--format',
    ],
  }));
  console.log('用法：fingerprint-browser <命令> [--port 端口] [--json]');
  for (const entry of entries) {
    const usage = entry.arguments.length ? entry.name + ' <ID>' : entry.name;
    console.log('  ' + usage.padEnd(22) + entry.description);
  }
  console.log('先打开桌面 App 或运行 npm start。端口默认取 PORT 环境变量或 3131。');
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      tab: { type: 'string' }, url: { type: 'string' }, selector: { type: 'string' }, text: { type: 'string' },
      capture: { type: 'string' }, request: { type: 'string' },
      limit: { type: 'string' }, after: { type: 'string' }, before: { type: 'string' }, order: { type: 'string' },
      method: { type: 'string' }, status: { type: 'string' }, type: { type: 'string' }, search: { type: 'string' },
      timeout: { type: 'string' }, out: { type: 'string' },
      domain: { type: 'string' }, format: { type: 'string' },
      'metadata-only': { type: 'boolean' }, 'with-capture': { type: 'boolean' },
      failed: { type: 'boolean' }, 'no-bodies': { type: 'boolean' },
      'max-body': { type: 'string' }, 'max-post-data': { type: 'string' },
      'max-entries': { type: 'string' }, 'max-ws-frames': { type: 'string' },
      'max-ws-frame-bytes': { type: 'string' }, 'no-websockets': { type: 'boolean' },
      headless: { type: 'boolean' },
      headed: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
      json: { type: 'boolean' },
      port: { type: 'string' },
    },
  });
  const [command, id] = positionals;
  if (values.help || !command) return printHelp(values.json);
  if (!Object.hasOwn(commands, command)) {
    throw new Error(`未知命令 ${command}，可用 --help 查看用法`);
  }
  const { path, method = 'GET' } = commands[command];
  const singleProfile = path.includes(':id');
  if (singleProfile && (positionals.length !== 2 || !isProfileId(id))) {
    throw new Error(`用法：${command} <环境 ID>，可用 ${command === 'restore' ? 'trash' : 'list'} 查看 ID`);
  }
  if (!singleProfile && positionals.length !== 1) throw new Error(`${command} 无需参数`);
  if (values.headless && values.headed) throw new Error('--headless 与 --headed 不能同时使用');
  if ((values.headless || values.headed) && command !== 'start') throw new Error('--headless / --headed 仅适用于 start 命令');

  if (values['with-capture'] && command !== 'agent') throw new Error('--with-capture 仅适用于 agent');
  if (values['metadata-only'] && command !== 'capture-start') throw new Error('--metadata-only 仅适用于 capture-start');
  const port = values.port ?? process.env.PORT ?? '3131';
  if (!/^\d+$/.test(port) || Number(port) < 1 || Number(port) > 65535) {
    throw new Error('端口必须是 1 至 65535 的整数');
  }
  const base = `http://127.0.0.1:${port}`;
  async function request(route, method = 'GET', body) {
    let response;
    try {
      response = await fetch(base + route, {
        method,
        redirect: 'error',
        headers: body ? { 'Content-Type': 'application/json' } : undefined,
        body: body ? JSON.stringify(body) : undefined,
      });
    } catch (err) {
      throw new Error(`访问 ${base} 失败，请确认管理端已启动且端口正确（${err.cause?.code || err.message}）`);
    }
    const data = await response.json().catch(() => null);
    const success = route === '/api/v1/user/list' ? data?.code === 0 : data?.ok === true;
    if (!response.ok || !success) {
      const error = new Error(data?.error || data?.message || data?.msg || `管理端响应异常（HTTP ${response.status}）`);
      if (!response.ok) error.httpStatus = response.status;
      throw error;
    }
    return data;
  }
  if (Object.hasOwn(cookieCommands, command)) {
    const result = await cookieCommand(command, id, values, request);
    if (typeof result?.__raw === 'string') {
      process.stdout.write(result.__raw + (result.__rawHasNewline || values.json ? '' : '\n'));
      return;
    }
    return console.log(JSON.stringify({ ok: true, ...result }, null, values.json ? 0 : 2));
  }
  if (Object.hasOwn(captureCommands, command)) {
    const result = await captureCommand(command, id, values, request);
    if (typeof result?.__raw === 'string') {
      process.stdout.write(result.__raw + (values.json ? '' : '\n'));
      return;
    }
    return console.log(JSON.stringify({ ok: true, ...result }, null, values.json ? 0 : 2));
  }
  if (Object.hasOwn(tabCommands, command)) {
    const result = await backgroundCommand(command, id, values, request);
    return console.log(JSON.stringify({ ok: true, ...result }, null, values.json ? 0 : 2));
  }
  const body = command === 'start'
    ? (values.headless ? { headless: true } : values.headed ? { headless: false } : undefined)
    : undefined;
  const data = await request(path.replace(':id', id), method, body);
  if (values.json) return console.log(JSON.stringify(data));
  if (command === 'list') {
    const rows = data.data.list;
    if (!rows.length) return console.log('暂无环境');
    console.log('编号\tID\t状态\t名称');
    for (const row of rows) {
      const status = typeof row.running === 'boolean'
        ? (row.running ? (row.runningHeadless ? '无头运行' : '运行中') : '已关闭')
        : '未知';
      const name = String(row.name).replace(/[\x00-\x1f\x7f]/g, ' ');
      const warning = row.settingsWarning ? `（${row.settingsWarning}）` : '';
      console.log(`${String(row.profileNumber ?? '-').padStart(2, '0')}\t${row.user_id}\t${status}${warning}\t${name}`);
    }
  } else if (command === 'trash') {
    if (!data.profiles.length) return console.log('回收站为空');
    console.log('ID\t移入时间\t名称');
    for (const row of data.profiles) {
      console.log(`${row.id}\t${new Date(row.deletedAt).toLocaleString()}\t${String(row.name).replace(/[\x00-\x1f\x7f]/g, ' ')}`);
    }
  } else if (command === 'restore') {
    console.log(`已恢复环境 ${id}`);
  } else if (command === 'connect') {
    console.log(data.cdpUrl);
  } else if (command === 'health') {
    console.log(`管理端已就绪（${base}）`);
  } else {
    console.log(`${command === 'start' ? (data.info?.headless ? '已无头启动' : '已打开') : '已关闭'}环境 ${id}`);
  }
}

main().catch((err) => {
  console.error(process.argv.slice(2).includes('--json')
    ? JSON.stringify({ ok: false, error: err.message, httpStatus: err.httpStatus })
    : err.message);
  process.exitCode = 1;
});
