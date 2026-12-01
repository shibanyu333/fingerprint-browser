import { createHash } from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import { access, mkdir, mkdtemp, readFile, rename, rm } from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { DATA_DIR } from './store.js';

const compile = promisify(execFile);
const source = fileURLToPath(new URL('./physical-route.swift', import.meta.url));
let compilation;

async function prepareBinary() {
  if (process.platform !== 'darwin') throw new Error('物理网卡直连需要 macOS');
  const cache = path.join(DATA_DIR, 'native');
  const digest = createHash('sha256').update(await readFile(source)).digest('hex').slice(0, 16);
  const binary = path.join(cache, `physical-route-${process.arch}-${digest}`);
  try {
    await access(binary, constants.X_OK);
    return binary;
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
  await mkdir(cache, { mode: 0o700, recursive: true });
  const work = await mkdtemp(path.join(cache, 'build-'));
  const output = path.join(work, 'physical-route');
  try {
    await compile('/usr/bin/xcrun', ['swiftc', '-O', source, '-o', output], { timeout: 120000 });
    await rename(output, binary);
  } catch (err) {
    throw new Error('无法编译物理网卡组件，请确认已安装 Xcode 命令行工具。' + String(err.stderr || err.message).trim().slice(0, 400));
  } finally {
    await rm(work, { force: true, recursive: true });
  }
  return binary;
}

export class PhysicalRoute {
  async listen() {
    compilation ??= prepareBinary().catch((err) => { compilation = null; throw err; });
    const child = spawn(await compilation, [], { stdio: ['pipe', 'pipe', 'pipe'] });
    this.child = child;
    return new Promise((resolve, reject) => {
      let log = '';
      let output = '';
      const timer = setTimeout(() => {
        this.close();
        reject(new Error('等待物理网卡超时，请检查 Wi-Fi 或有线网络'));
      }, 10000);
      child.stderr.setEncoding('utf8').on('data', (chunk) => { log = (log + chunk).slice(-500); });
      child.once('error', (err) => { clearTimeout(timer); reject(err); });
      child.once('exit', () => {
        clearTimeout(timer);
        this.exited = true;
        reject(new Error(log.trim() || '物理网卡直连服务已停止'));
        this.onExit?.();
      });
      child.stdout.setEncoding('utf8').on('data', (chunk) => {
        output += chunk;
        if (!output.includes('\n')) return;
        const port = Number(output.trim());
        clearTimeout(timer);
        if (Number.isInteger(port) && port > 0 && port <= 65535) resolve(port);
        else { this.close(); reject(new Error('物理网卡直连服务返回了无效端口')); }
      });
    });
  }

  close() {
    this.onExit = null;
    this.child?.kill();
  }
}
