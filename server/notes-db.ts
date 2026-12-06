import Database from 'better-sqlite3';
import path from 'path';
import fs from 'fs';

/**
 * 한 줄 기록 전용 SQLite 스키마 (family · relatives · peanut-world 세 앱 공통).
 *
 * 사진 DB(peanut-family.db · peanut.db · peanut-world.db)와 완전히 분리된
 * `<family data dir>/peanut-notes.db` 한 파일에만 저장한다.
 * 세 컨테이너가 같은 파일을 WAL + busy_timeout=5000 으로 공유한다.
 */
export const NOTES_SCHEMA = `
  CREATE TABLE IF NOT EXISTS media_notes (
    key TEXT PRIMARY KEY,
    text TEXT NOT NULL,
    createdBy INTEGER NOT NULL,
    updatedBy INTEGER NOT NULL,
    createdAt TEXT NOT NULL DEFAULT (datetime('now', '+9 hours')),
    updatedAt TEXT NOT NULL DEFAULT (datetime('now', '+9 hours'))
  );

  CREATE TABLE IF NOT EXISTS day_notes (
    date TEXT PRIMARY KEY,
    text TEXT NOT NULL,
    createdBy INTEGER NOT NULL,
    updatedBy INTEGER NOT NULL,
    createdAt TEXT NOT NULL DEFAULT (datetime('now', '+9 hours')),
    updatedAt TEXT NOT NULL DEFAULT (datetime('now', '+9 hours'))
  );

  CREATE TABLE IF NOT EXISTS note_revisions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    kind TEXT NOT NULL CHECK (kind IN ('media', 'day')),
    key TEXT NOT NULL,
    text TEXT NOT NULL,
    editedBy INTEGER NOT NULL,
    editedAt TEXT NOT NULL DEFAULT (datetime('now', '+9 hours'))
  );

  CREATE INDEX IF NOT EXISTS idx_note_revisions_lookup
    ON note_revisions(kind, key, id DESC);

  CREATE TABLE IF NOT EXISTS note_nudges (
    date TEXT NOT NULL,
    userId INTEGER NOT NULL,
    sentAt TEXT NOT NULL DEFAULT (datetime('now', '+9 hours')),
    PRIMARY KEY (date, userId)
  );
`;

export const NOTES_ADMIN_FAMILY_IDS: readonly number[] = [1, 3];

export function isNotesAdminFamilyId(id: unknown): id is number {
  return typeof id === 'number' && Number.isInteger(id) && NOTES_ADMIN_FAMILY_IDS.includes(id);
}

let notesDb: InstanceType<typeof Database> | null = null;
let initialized = false;

/**
 * `<dataDir>/peanut-notes.db` 를 연다.
 * dataDir가 없거나 열기에 실패하면 기록 기능을 끄고 로그 1줄만 남긴다(사진 기능 무영향).
 */
export function initNotesDb(dataDir: string | null | undefined): InstanceType<typeof Database> | null {
  if (initialized) return notesDb;
  initialized = true;

  const trimmed = (dataDir || '').trim();
  if (!trimmed || !fs.existsSync(trimmed)) {
    console.warn('[Notes] 기록 기능 비활성화 (데이터 폴더 미설정 또는 접근 불가)');
    notesDb = null;
    return null;
  }

  const dbPath = path.join(trimmed, 'peanut-notes.db');
  try {
    const dbh = new Database(dbPath);
    dbh.pragma('journal_mode = WAL');
    dbh.pragma('synchronous = NORMAL');
    dbh.pragma('busy_timeout = 5000');
    dbh.exec(NOTES_SCHEMA);
    notesDb = dbh;
    console.log(`[Notes] peanut-notes.db 연결 완료 (${dbPath})`);
    return notesDb;
  } catch (err: any) {
    console.warn(`[Notes] 기록 기능 비활성화 (peanut-notes.db 열기 실패: ${err?.message || err})`);
    notesDb = null;
    return null;
  }
}

export function getNotesDb(): InstanceType<typeof Database> | null {
  return notesDb;
}

export function isNotesEnabled(): boolean {
  return notesDb !== null;
}

export function closeNotesDb(): void {
  if (notesDb) {
    try { notesDb.close(); } catch {}
    notesDb = null;
  }
  initialized = false;
}

/** KST 타임스탬프 (밀리초 포함 YYYY-MM-DD HH:MM:SS.SSS). 직전 시각보다 항상 뒤로 진행. */
export function nowKstTimestamp(after?: string | null): string {
  let ms = Date.now() + 9 * 3600 * 1000;
  let ts = new Date(ms).toISOString().replace('T', ' ').slice(0, 23);
  if (after && ts <= after) {
    const parsed = Date.parse(after.replace(' ', 'T') + 'Z');
    if (Number.isFinite(parsed)) {
      ms = Math.max(ms, parsed + 1);
      ts = new Date(ms).toISOString().replace('T', ' ').slice(0, 23);
    }
  }
  return ts;
}

/** KST YYYY-MM-DD 날짜 문자열 */
export function todayKstDate(now: Date = new Date()): string {
  return new Date(now.getTime() + 9 * 3600 * 1000).toISOString().slice(0, 10);
}

/** YYYY-MM-DD 유효 날짜 검사 (2026-02-30 같은 잘못된 날짜 거부) */
export function isValidDateStr(date: unknown): date is string {
  if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return false;
  const [y, m, d] = date.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

/** family users.name을 짧은 이름('승하'·'하람')으로 변환 */
export function formatShortName(fullName: string | null | undefined, familyUserId: number): string {
  const trimmed = (fullName || '').trim();
  if (trimmed) {
    if (/^[가-힣]{3}$/.test(trimmed)) return trimmed.slice(1);
    return trimmed;
  }
  if (familyUserId === 1) return '승하';
  if (familyUserId === 3) return '하람';
  return '관리자';
}

/** 여러 사진 key의 기록 존재 여부를 IN (...) 일괄 조회 (N+1 금지, 900개 청크) */
export function getNotedKeys(keys: string[]): Set<string> {
  const result = new Set<string>();
  if (!notesDb || keys.length === 0) return result;
  const unique = Array.from(new Set(keys.filter(Boolean)));
  const CHUNK = 900;
  try {
    for (let i = 0; i < unique.length; i += CHUNK) {
      const slice = unique.slice(i, i + CHUNK);
      const ph = slice.map(() => '?').join(',');
      const rows = notesDb.prepare(`SELECT key FROM media_notes WHERE key IN (${ph})`).all(...slice) as { key: string }[];
      for (const r of rows) result.add(r.key);
    }
  } catch (err: any) {
    console.warn(`[Notes] media_notes 일괄 조회 실패: ${err?.message || err}`);
  }
  return result;
}
