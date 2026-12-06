const AVATAR_PALETTE = [
  '#A24B20',
  '#2F6F5E',
  '#3B6EA5',
  '#9A5B82',
  '#C27A2B',
  '#5C6BC0',
  '#2E7D6B',
  '#B85348',
];

export function avatarColor(seed: number | string | null | undefined): string {
  if (typeof seed === 'number' && Number.isFinite(seed)) {
    return AVATAR_PALETTE[Math.abs(seed) % AVATAR_PALETTE.length];
  }
  const str = String(seed ?? '');
  let hash = 0;
  for (let i = 0; i < str.length; i++) {
    hash = (hash * 31 + str.charCodeAt(i)) | 0;
  }
  return AVATAR_PALETTE[Math.abs(hash) % AVATAR_PALETTE.length];
}

export function avatarInitial(name: string | null | undefined): string {
  const trimmed = (name ?? '').trim();
  return trimmed ? Array.from(trimmed)[0] : '?';
}
