import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, mkdir, rename, rm, readdir, writeFile, stat, readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { DATA_DIR, isProfileId } from './store.js';
import { iconSvg, managerColor } from '../web/identity.js';

const run = promisify(execFile);
const setIcon = `function run(args) {
  ObjC.import('AppKit');
  const image = $.NSImage.alloc.initWithContentsOfFile(args[0]);
  if (!image || image.isNil() || !$.NSWorkspace.sharedWorkspace.setIconForFileOptions(image, args[1], 0))
    throw new Error('macOS 未能设置应用图标');
}`;

// Finder custom icons are metadata. Both the executable and its signed resources
// stay intact. APFS clones share the engine's file blocks with the original.
export async function dockBrowser(executable, id, name, color, manager = false) {
  if (process.platform !== 'darwin') return executable;
  if (!isProfileId(id)) throw new Error('图标环境 ID 无效');
  const original = path.resolve(executable, '../../..');
  const info = await readFile(path.join(original, 'Contents', 'Info.plist'));
  const svg = iconSvg(color);
  const key = createHash('sha256').update(original).update(info).update(svg).digest('hex').slice(0, 16);
  const label = String(name).replace(/[/\x00-\x1f:]/g, '_').trim().slice(0, 48) || '环境';
  const root = path.join(DATA_DIR, 'dock-apps', manager ? 'manager' : 'env-' + id);
  const cache = path.join(root, key);
  const bundle = manager ? '指纹浏览器.app' : `指纹 · ${label}.app`;
  const target = path.join(cache, bundle);
  const relative = path.relative(original, executable);
  const binary = path.join(target, relative);
  try { await stat(binary); return binary; } catch (e) { if (e.code !== 'ENOENT') throw e; }
  await mkdir(root, { recursive: true, mode: 0o700 });
  await mkdir(cache, { recursive: true, mode: 0o700 });
  const work = await mkdtemp(path.join(root, '.build-'));
  try {
    const clone = path.join(work, bundle);
    const drawing = path.join(work, 'icon.svg');
    const png = path.join(work, 'icon.png');
    await writeFile(drawing, svg);
    await run('/usr/bin/sips', ['-s', 'format', 'png', drawing, '--out', png]);
    await run('/bin/cp', ['-cR', original, clone]);
    await run('/usr/bin/osascript', ['-l', 'JavaScript', '-e', setIcon, png, clone]);
    try { await rename(clone, target); }
    catch (e) { if (!['EEXIST', 'ENOTEMPTY'].includes(e.code)) throw e; await stat(binary); }
  } finally { await rm(work, { recursive: true, force: true }); }
  // A visible profile is prepared only after the launcher verified it is stopped.
  // Retire old engine versions and old display names once the new copy is ready.
  if (!manager) {
    for (const entry of await readdir(root)) {
      if (entry !== key && /^[0-9a-f]{16}$/.test(entry)) {
        await rm(path.join(root, entry), { recursive: true, force: true });
      }
    }
    for (const entry of await readdir(cache)) {
      if (entry !== bundle && entry.startsWith('指纹 · ') && entry.endsWith('.app')) {
        await rm(path.join(cache, entry), { recursive: true, force: true });
      }
    }
  }
  return binary;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  console.log(await dockBrowser(process.argv[2], 'manager', '指纹浏览器', managerColor, true));
}
