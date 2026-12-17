import fs from 'node:fs';
import path from 'node:path';
import { toNetscapeCookies } from '../server/cookies.js';

export const cookieCommands = {
  cookies: '读取或导出环境 Cookie（需环境运行；--domain 过滤 --out 文件 --format json|netscape）',
};

export async function cookieCommand(command, id, values, request) {
  if (command !== 'cookies') throw new Error(`未知 Cookie 命令 ${command}`);
  const format = values.format ? String(values.format).toLowerCase() : '';
  if (format && !['json', 'netscape'].includes(format)) {
    throw new Error('--format 仅支持 json 或 netscape');
  }
  const query = values.domain ? `?domain=${encodeURIComponent(values.domain)}` : '';
  const data = await request(`/api/profiles/${encodeURIComponent(id)}/cookies${query}`);

  if (!values.out) {
    if (format === 'netscape') return { __raw: toNetscapeCookies(data.cookies), __rawHasNewline: true };
    return data;
  }

  const outFormat = format || (/\.txt$/i.test(values.out) ? 'netscape' : 'json');
  const target = path.resolve(String(values.out));
  fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
  const content = outFormat === 'netscape'
    ? toNetscapeCookies(data.cookies)
    : `${JSON.stringify(data.cookies, null, 2)}\n`;
  fs.writeFileSync(target, content, { mode: 0o600 });
  try { fs.chmodSync(target, 0o600); } catch { /* 非 POSIX */ }
  return {
    profileId: data.profileId,
    name: data.name,
    count: data.count,
    format: outFormat,
    path: target,
    domains: data.domains,
  };
}
