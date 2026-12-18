import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, mkdir, rename, rm, readdir, writeFile, stat, readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { DATA_DIR, isProfileId } from './store.js';
import { iconSvg, profileLabel } from '../web/identity.js';

const run = promisify(execFile);
const temporary = path.join(DATA_DIR, '.dock-runtime.noindex');
const registry = '/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister';
const activeCleanup = new Map();

// clonefile fails on unsupported volumes. Avoid falling back to a full copy
// of a multi-gigabyte browser. Finder icon metadata leaves signed files intact.
const cloneAndSetIcon = `function run(args) {
  ObjC.import('AppKit');
  ObjC.bindFunction('clonefile', ['int', ['char *','char *','int']]);
  if ($.clonefile(args[0], args[1], 0) !== 0) throw new Error('需要同一 APFS 卷');
  const image = $.NSImage.alloc.initWithContentsOfFile(args[2]);
  if (!image || image.isNil() || !$.NSWorkspace.sharedWorkspace.setIconForFileOptions(image, args[1], 0))
    throw new Error('macOS 未能设置应用图标');
}`;

async function unregister(app) {
  await run(registry, ['-u', app], { timeout: 4000 }).catch(() => {});
}

export function releaseIcon(session) {
  if (!/^run-[a-zA-Z0-9]{6}$/.test(session || '')) return Promise.resolve();
  if (activeCleanup.has(session)) return activeCleanup.get(session);
  const task = (async () => {
    const dir = path.join(temporary, session);
    const names = await readdir(dir).catch(() => []);
    for (const name of names) if (name.endsWith('.app')) await unregister(path.join(dir, name));
    await rm(dir, { recursive: true, force: true, maxRetries: 3 });
  })().catch(e => console.error('临时图标清理失败', e.code)).finally(() => activeCleanup.delete(session));
  activeCleanup.set(session, task);
  return task;
}

export async function drainIcons() {
  await Promise.all([...activeCleanup.values()]);
}

// Run before accepting launches. Do not remove a bundle that a surviving
// browser or helper is still using after a manager restart.
export async function recoverIcons(running) {
  const entries = await readdir(temporary, { withFileTypes: true }).catch(() => []);
  if (!entries.length) return;
  const ps = await run('/bin/ps', ['-axww', '-o', 'pid=,comm='], { maxBuffer: 8 << 20 }).catch(() => null);
  if (!ps) return;
  const lines = ps.stdout.split('\n');
  for (const entry of entries) {
    if (!entry.isDirectory() || !/^run-[a-zA-Z0-9]{6}$/.test(entry.name)) continue;
    const prefix = path.join(temporary, entry.name) + '/';
    const matches = lines.filter(line => line.includes(prefix));
    if (!matches.length) await releaseIcon(entry.name);
    for (const state of running.values()) {
      if (matches.some(line => parseInt(line, 10) === state.pid)) state.iconSession = entry.name;
    }
  }
}

export async function dockBrowser(executable, profile) {
  const { id, iconColor, profileNumber } = profile;
  if (process.platform !== 'darwin') return { path: executable };
  if (!isProfileId(id)) throw new Error('图标环境 ID 无效');
  const original = path.resolve(executable, '../../..');
  const relative = path.relative(original, executable);
  const label = profileLabel(profileNumber);
  const svg = iconSvg(iconColor, profileNumber);
  const persistent = profile.dockIcon === true;
  const root = persistent ? path.join(DATA_DIR, 'dock-apps', 'env-' + id) : temporary;
  const title = String(profile.name || '').replace(/[/\x00-\x1f:]/g, '_').trim().slice(0, 48);
  const bundle = persistent ? `指纹 · ${label} ${title}.app` : `环境 ${label}.app`;
  let dir, keep = false;
  try {
    await mkdir(root, { recursive: true, mode: 0o700 });
    let cache;
    if (persistent) {
      const info = await readFile(path.join(original, 'Contents', 'Info.plist'));
      const key = createHash('sha256').update(original).update(info).update(svg).digest('hex').slice(0, 16);
      cache = path.join(root, key);
      const binary = path.join(cache, bundle, relative);
      if (await stat(binary).catch(() => null)) return { path: binary };
      await mkdir(cache, { recursive: true, mode: 0o700 });
    }
    dir = await mkdtemp(path.join(root, persistent ? '.build-' : 'run-'));
    const clone = path.join(dir, bundle);
    const drawing = path.join(dir, 'icon.svg');
    const png = path.join(dir, 'icon.png');
    await writeFile(drawing, svg);
    await run('/usr/bin/sips', ['-s', 'format', 'png', drawing, '--out', png], { timeout: 8000 });
    await run('/usr/bin/osascript', ['-l', 'JavaScript', '-e', cloneAndSetIcon, original, clone, png], { timeout: 15000 });
    if (!persistent) {
      keep = true;
      return { path: path.join(clone, relative), session: path.basename(dir) };
    }
    const target = path.join(cache, bundle);
    await rename(clone, target);
    // Only retire previously generated copies for this same stopped profile.
    for (const entry of await readdir(root)) {
      if (/^[0-9a-f]{16}$/.test(entry) && path.join(root, entry) !== cache)
        await rm(path.join(root, entry), { recursive: true, force: true });
    }
    for (const entry of await readdir(cache)) {
      if (entry !== bundle && entry.startsWith('指纹 · ') && entry.endsWith('.app'))
        await rm(path.join(cache, entry), { recursive: true, force: true });
    }
    return { path: path.join(target, relative) };
  } catch (err) {
    if (persistent) throw err;
    return { path: executable, warning: '未能创建临时编号图标，已使用原浏览器图标' };
  } finally {
    if (dir && !keep) await rm(dir, { recursive: true, force: true });
  }
}
