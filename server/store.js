import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const DATA_DIR = path.join(ROOT, 'data');
export const PROFILE_DIR = path.join(ROOT, 'profiles');
export const BROWSER_DIR = path.join(ROOT, 'browsers');

export function newId(prefix = 'p') {
  return `${prefix}_${crypto.randomBytes(6).toString('hex')}`;
}

export function isProfileId(id) {
  return typeof id === 'string' && /^[a-z0-9_-]+$/i.test(id);
}

export function profileDir(id) {
  if (!isProfileId(id)) throw new Error('环境 ID 格式无效');
  return path.join(PROFILE_DIR, id);
}

export function removeProfileDir(id) {
  fs.rmSync(profileDir(id), { recursive: true, force: true });
  fs.rmSync(path.join(DATA_DIR, 'dock-apps', 'env-' + id), { recursive: true, force: true });
}

export async function profileDirSize(id) {
  const pending = [profileDir(id)];
  let total = 0;
  while (pending.length) {
    const entry = pending.pop();
    try {
      const stat = await fs.promises.lstat(entry);
      if (stat.isDirectory()) {
        for (const child of await fs.promises.readdir(entry)) {
          pending.push(path.join(entry, child));
        }
      } else if (stat.isFile()) {
        total += stat.size;
      }
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
    }
  }
  return total;
}
