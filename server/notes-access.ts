import type { FastifyRequest, FastifyReply } from 'fastify';
import db, { familyDb } from './db.js';
import {
  initNotesDb,
  isNotesEnabled,
  isNotesAdminFamilyId,
  formatShortName,
  getNotedKeys,
} from './notes-db.js';

// family 데이터 폴더(FAMILY_DATA_DIR) 아래 같은 peanut-notes.db 열기
initNotesDb(process.env.FAMILY_DATA_DIR || null);

const adminCache = new Map<number, { fid: number | null; exp: number }>();
const ADMIN_TTL_MS = 60 * 1000;

const nameCache = new Map<number, { name: string; exp: number }>();
const NAME_TTL_MS = 5 * 60 * 1000;

export type FamilyAdminCheck =
  | { available: true; familyUserId: number | null }
  | { available: false; familyUserId: null };

/**
 * (provider, providerId)로 family DB(읽기만) users.id를 조회해 고정 관리자 ID(1·3)인지 판정한다.
 * - master 권한 부여(auth.ts)와 한 줄 기록 권한(notesAdminFamilyId)이 같은 기준을 공유한다.
 * - family DB를 열지 못했거나 조회 실패 시 available=false를 반환한다(호출부가 기존 role 유지).
 */
export function resolveFamilyAdminByAccount(provider: string, providerId: string): FamilyAdminCheck {
  if (!familyDb) return { available: false, familyUserId: null };
  try {
    const fam = familyDb.prepare('SELECT id FROM users WHERE provider = ? AND providerId = ?')
      .get(provider, providerId) as { id: number } | undefined;
    return {
      available: true,
      familyUserId: fam && isNotesAdminFamilyId(fam.id) ? fam.id : null,
    };
  } catch (err: any) {
    console.warn(`[AUTH] family 관리자 조회 실패: ${err?.message || err}`);
    return { available: false, familyUserId: null };
  }
}

/**
 * 로그인 사용자의 (provider, providerId)로 family DB(읽기만) users.id를 조회해
 * 고정 관리자 ID(1·3)일 때만 family userId를 돌려준다. 이름·role로 판정하지 않는다.
 */
export function notesAdminFamilyId(user: { userId?: unknown } | undefined | null): number | null {
  const uid = user?.userId;
  if (typeof uid !== 'number' || !Number.isInteger(uid)) return null;
  if (!familyDb) return null;

  const now = Date.now();
  const cached = adminCache.get(uid);
  if (cached && cached.exp > now) return cached.fid;

  let fid: number | null = null;
  try {
    const local = db.prepare('SELECT provider, providerId FROM users WHERE id = ?').get(uid) as
      | { provider: string; providerId: string }
      | undefined;
    if (local) {
      const check = resolveFamilyAdminByAccount(local.provider, local.providerId);
      if (!check.available) return null;
      fid = check.familyUserId;
    }
  } catch (err: any) {
    console.warn(`[Notes] family 관리자 조회 실패: ${err?.message || err}`);
    return null;
  }

  adminCache.set(uid, { fid, exp: now + ADMIN_TTL_MS });
  return fid;
}

export function canUserUseNotes(user: { userId?: unknown } | undefined | null): boolean {
  return isNotesEnabled() && notesAdminFamilyId(user) !== null;
}

export function requireNotesAdmin(request: FastifyRequest, reply: FastifyReply, done: () => void) {
  const familyUserId = notesAdminFamilyId((request as any).user);
  if (familyUserId === null) {
    reply.code(404).send({ error: 'Not found' });
    return;
  }
  if (!isNotesEnabled()) {
    reply.code(503).send({ error: '기록 기능을 사용할 수 없어요' });
    return;
  }
  (request as any).notesFamilyUserId = familyUserId;
  done();
}

export function getFamilyShortName(familyUserId: number): string {
  const now = Date.now();
  const cached = nameCache.get(familyUserId);
  if (cached && cached.exp > now) return cached.name;
  let fullName: string | null = null;
  if (familyDb) {
    try {
      const row = familyDb.prepare('SELECT name FROM users WHERE id = ?').get(familyUserId) as { name: string } | undefined;
      fullName = row?.name ?? null;
    } catch {}
  }
  const short = formatShortName(fullName, familyUserId);
  nameCache.set(familyUserId, { name: short, exp: now + NAME_TTL_MS });
  return short;
}

export function resolveMediaNoteKey(
  mediaId: number,
  _user: { userId: number; role?: string },
): { found: boolean; key: string | null } {
  if (!Number.isInteger(mediaId) || mediaId <= 0) return { found: false, key: null };
  const row = db.prepare('SELECT id, hash, filename FROM media WHERE id = ?').get(mediaId) as
    | { id: number; hash: string | null; filename: string }
    | undefined;
  if (!row) return { found: false, key: null };
  if (row.hash) return { found: true, key: row.hash };

  // 해시가 없으면 family DB에서 같은 filename의 family id를 찾아 fid:<id>로 매핑
  if (familyDb && row.filename) {
    try {
      const fam = familyDb.prepare(
        "SELECT id FROM media WHERE filename = ? ORDER BY CASE visibility WHEN 'shared' THEN 0 ELSE 1 END, id LIMIT 1",
      ).get(row.filename) as { id: number } | undefined;
      if (fam) return { found: true, key: `fid:${fam.id}` };
    } catch {}
  }
  return { found: true, key: null };
}

/** 관리자일 때만 목록 항목에 hasNote: true 일괄 부착 (IN (...) 1회 조회, 비관리자는 필드 자체 없음) */
export function attachHasNote<T extends { id: number; hash?: string | null; filename?: string }>(
  items: T[],
  user: { userId?: unknown } | undefined | null,
): void {
  if (!canUserUseNotes(user) || items.length === 0) return;

  // 해시 없는 항목이 있으면 family DB에서 filename으로 일괄 조회 (N+1 금지)
  const fallbackByFilename = new Map<string, string>();
  const missingHashFiles = Array.from(new Set(items.filter(it => !it.hash && it.filename).map(it => it.filename!)));
  if (missingHashFiles.length > 0 && familyDb) {
    try {
      const CHUNK = 900;
      for (let i = 0; i < missingHashFiles.length; i += CHUNK) {
        const slice = missingHashFiles.slice(i, i + CHUNK);
        const ph = slice.map(() => '?').join(',');
        const rows = familyDb.prepare(
          `SELECT id, filename FROM media WHERE filename IN (${ph}) ORDER BY CASE visibility WHEN 'shared' THEN 0 ELSE 1 END, id`,
        ).all(...slice) as { id: number; filename: string }[];
        for (const r of rows) {
          if (!fallbackByFilename.has(r.filename)) fallbackByFilename.set(r.filename, `fid:${r.id}`);
        }
      }
    } catch {}
  }

  const keys: (string | null)[] = items.map(it => {
    if (it.hash) return it.hash;
    if (it.filename) return fallbackByFilename.get(it.filename) ?? null;
    return null;
  });

  const validKeys = keys.filter((k): k is string => k !== null);
  const noted = getNotedKeys(validKeys);
  if (noted.size === 0) return;
  for (let i = 0; i < items.length; i++) {
    const k = keys[i];
    if (k && noted.has(k)) {
      (items[i] as any).hasNote = true;
    }
  }
}
