// Stored colors keep the Dock and the environment list in sync across renames.
const palette = ['#6854c4', '#bd4e28', '#2874aa', '#ba4679', '#986a15', '#484f9f', '#aa393f', '#377f96', '#965397'];
export const managerColor = '#43377c';

export function allocateColors(profiles) {
  const used = new Set();
  const missing = [];
  for (const p of profiles) {
    const color = String(p.iconColor || '').toLowerCase();
    if (/^#[0-9a-f]{6}$/.test(color) && !used.has(color)) {
      used.add(color);
      p.iconColor = color;
    } else missing.push(p);
  }
  let n = 0;
  for (const p of missing) {
    let color;
    do {
      const base = parseInt(palette[n % palette.length].slice(1), 16);
      // Each palette lane visits the full RGB space before repeating.
      const rgb = (base + Math.floor(n++ / palette.length) * 0x030507) & 0xffffff;
      color = '#' + rgb.toString(16).padStart(6, '0');
    } while (used.has(color));
    p.iconColor = color;
    used.add(color);
  }
}

export function iconSvg(color = managerColor) {
  if (!/^#[0-9a-f]{6}$/i.test(color)) color = managerColor;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" width="512" height="512" aria-hidden="true">
    <rect x="3" y="3" width="58" height="58" rx="15" fill="${color}"/>
    <g fill="none" stroke="#fff" stroke-width="3.1" stroke-linecap="round">
      <path d="M13 30c1-12 11-19 22-17 10 1 17 9 17 19"/>
      <path d="M14 39c4-3 4-6 5-10 2-8 10-12 17-9 7 2 10 8 9 15 0 5-1 8-3 12"/>
      <path d="M18 45c5-4 7-9 7-14 1-5 6-7 10-5 5 2 5 6 4 11-1 5-3 10-6 14"/>
      <path d="M24 49c5-5 8-12 8-17"/>
    </g></svg>`;
}
