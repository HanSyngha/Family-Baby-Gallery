import type { FastifyInstance } from 'fastify';
import { authenticate, requireApproved } from '../auth.js';
import {
  getNotesDb,
  nowKstTimestamp,
  isValidDateStr,
} from '../notes-db.js';
import {
  requireNotesAdmin,
  getFamilyShortName,
  resolveMediaNoteKey,
  resolveNoteMediaKeys,
  listDayPhotos,
} from '../notes-access.js';

const MAX_MEDIA_NOTE_LEN = 500;
const MAX_DAY_NOTE_LEN = 20000;
const MAX_DAY_NOTE_PHOTOS = 60;
const MAX_RESOLVE_KEYS = 100;
const MAX_HISTORY_ITEMS = 20;
const MAX_BATCH_DAYS = 200;
const PHOTO_LINE_RE = /^!\[\]\(photo:[^)\s]+\)$/;

function countDayPhotoTags(text: string): number {
  let count = 0;
  for (const line of text.split(/\r?\n/)) {
    if (PHOTO_LINE_RE.test(line.trim())) count++;
  }
  return count;
}

interface NoteAuthor {
  id: number;
  name: string;
}

interface NotePayload {
  text: string | null;
  updatedBy?: NoteAuthor | null;
  updatedAt?: string | null;
  unavailable?: boolean;
}

interface RawNoteRow {
  text: string;
  updatedBy: number;
  updatedAt: string;
}

interface RawRevisionRow {
  id: number;
  text: string;
  editedBy: number;
  editedAt: string;
}

function formatNoteRow(row: RawNoteRow | undefined): NotePayload {
  if (!row) return { text: null };
  return {
    text: row.text,
    updatedBy: { id: row.updatedBy, name: getFamilyShortName(row.updatedBy) },
    updatedAt: row.updatedAt,
  };
}

function saveNoteTx(
  kind: 'media' | 'day',
  key: string,
  cleanedText: string,
  familyUserId: number,
  baseUpdatedAt: string | null | undefined,
  logTarget: string,
): { conflict: true; current: NotePayload } | { conflict: false; note: NotePayload } {
  const notesDb = getNotesDb()!;
  const table = kind === 'media' ? 'media_notes' : 'day_notes';
  const keyCol = kind === 'media' ? 'key' : 'date';

  const tx = notesDb.transaction(() => {
    const existing = notesDb.prepare(`SELECT text, updatedBy, updatedAt FROM ${table} WHERE ${keyCol} = ?`).get(key) as RawNoteRow | undefined;

    if (baseUpdatedAt !== undefined) {
      const currentUpdatedAt = existing ? existing.updatedAt : null;
      if (baseUpdatedAt !== currentUpdatedAt) {
        if (existing) {
          return { conflict: true as const, current: formatNoteRow(existing) };
        }
        const delRev = notesDb.prepare(
          'SELECT editedBy, editedAt FROM note_revisions WHERE kind = ? AND key = ? ORDER BY id DESC LIMIT 1',
        ).get(kind, key) as { editedBy: number; editedAt: string } | undefined;
        return {
          conflict: true as const,
          current: {
            text: null,
            updatedBy: delRev ? { id: delRev.editedBy, name: getFamilyShortName(delRev.editedBy) } : null,
            updatedAt: null,
          },
        };
      }
    }

    const now = nowKstTimestamp(existing?.updatedAt);

    // 빈 글 저장 = 삭제 (행 삭제 + revision에 이전 글 보관)
    if (cleanedText === '') {
      if (existing) {
        notesDb.prepare(
          'INSERT INTO note_revisions (kind, key, text, editedBy, editedAt) VALUES (?, ?, ?, ?, ?)',
        ).run(kind, key, existing.text, familyUserId, now);
        notesDb.prepare(`DELETE FROM ${table} WHERE ${keyCol} = ?`).run(key);
        console.log(`[Notes] ${kind} delete ${logTarget} by=${familyUserId} prevLen=${existing.text.length}`);
      }
      return { conflict: false as const, note: { text: null } };
    }

    if (existing) {
      if (existing.text === cleanedText) {
        return { conflict: false as const, note: formatNoteRow(existing) };
      }
      notesDb.prepare(
        'INSERT INTO note_revisions (kind, key, text, editedBy, editedAt) VALUES (?, ?, ?, ?, ?)',
      ).run(kind, key, existing.text, familyUserId, now);
      notesDb.prepare(
        `UPDATE ${table} SET text = ?, updatedBy = ?, updatedAt = ? WHERE ${keyCol} = ?`,
      ).run(cleanedText, familyUserId, now, key);
      console.log(`[Notes] ${kind} update ${logTarget} by=${familyUserId} len=${cleanedText.length}`);
    } else {
      notesDb.prepare(
        `INSERT INTO ${table} (${keyCol}, text, createdBy, updatedBy, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?)`,
      ).run(key, cleanedText, familyUserId, familyUserId, now, now);
      console.log(`[Notes] ${kind} create ${logTarget} by=${familyUserId} len=${cleanedText.length}`);
    }

    return {
      conflict: false as const,
      note: {
        text: cleanedText,
        updatedBy: { id: familyUserId, name: getFamilyShortName(familyUserId) },
        updatedAt: now,
      },
    };
  });

  // WAL 크로스 컨테이너 동시 쓰기 데드락 방지(BEGIN IMMEDIATE → busy_timeout 준수)
  return tx.immediate();
}

export function registerMediaNoteRoutes(app: FastifyInstance) {
  const gate = { preHandler: [authenticate, requireNotesAdmin] };

  // 사진 한 줄 읽기 전용 공개 (로그인한 친척도 볼 수 있음 — 글자만 반환, 작성자·시각·이력·키 제외)
  app.get('/api/media/:id/caption', { preHandler: [authenticate, requireApproved] }, async (request, reply) => {
    const rawId = (request.params as { id: string }).id;
    if (!/^[1-9]\d*$/.test(rawId)) return reply.code(404).send({ error: 'Not found' });
    const mediaId = Number(rawId);
    const resolved = resolveMediaNoteKey(mediaId, (request as any).user);
    if (!resolved.found) return reply.code(404).send({ error: 'Not found' });
    if (!resolved.key) return { text: null };

    const notesDb = getNotesDb();
    if (!notesDb) return { text: null };
    const row = notesDb.prepare(
      'SELECT text FROM media_notes WHERE key = ?',
    ).get(resolved.key) as { text: string } | undefined;
    return { text: row?.text ?? null };
  });

  // 사진 한 줄 조회
  app.get('/api/notes/media/:mediaId', gate, async (request, reply) => {
    const mediaId = Number((request.params as { mediaId: string }).mediaId);
    const resolved = resolveMediaNoteKey(mediaId, (request as any).user);
    if (!resolved.found) return reply.code(404).send({ error: 'Not found' });
    if (!resolved.key) return { text: null, unavailable: true };

    const row = getNotesDb()!.prepare(
      'SELECT text, updatedBy, updatedAt FROM media_notes WHERE key = ?',
    ).get(resolved.key) as RawNoteRow | undefined;
    return formatNoteRow(row);
  });

  // 사진 한 줄 저장 / 수정 / 삭제(빈 글)
  app.put('/api/notes/media/:mediaId', gate, async (request, reply) => {
    const mediaId = Number((request.params as { mediaId: string }).mediaId);
    const resolved = resolveMediaNoteKey(mediaId, (request as any).user);
    if (!resolved.found) return reply.code(404).send({ error: 'Not found' });
    if (!resolved.key) {
      return reply.code(422).send({ error: '이 사진은 원본 연결 정보가 없어 기록할 수 없어요' });
    }

    const body = (request.body as { text?: unknown; baseUpdatedAt?: unknown } | undefined) || {};
    if (typeof body.text !== 'string') {
      return reply.code(400).send({ error: '기록 내용을 입력해 주세요' });
    }
    const cleaned = body.text.trim();
    if (cleaned.length > MAX_MEDIA_NOTE_LEN) {
      return reply.code(400).send({ error: `${MAX_MEDIA_NOTE_LEN}자 이내로 입력해 주세요` });
    }
    if (body.baseUpdatedAt !== undefined && body.baseUpdatedAt !== null && typeof body.baseUpdatedAt !== 'string') {
      return reply.code(400).send({ error: '잘못된 baseUpdatedAt 형식이에요' });
    }

    const familyUserId = (request as any).notesFamilyUserId as number;
    const keyPrefix = resolved.key.slice(0, 8);
    const result = saveNoteTx(
      'media',
      resolved.key,
      cleaned,
      familyUserId,
      body.baseUpdatedAt as string | null | undefined,
      `id=${mediaId} key=${keyPrefix}`,
    );

    if (result.conflict) {
      console.log(`[Notes] media conflict id=${mediaId} key=${keyPrefix} by=${familyUserId}`);
      return reply.code(409).send({ current: result.current });
    }
    return result.note;
  });

  // 하루 이야기 조회
  app.get('/api/notes/day/:date', gate, async (request, reply) => {
    const { date } = request.params as { date: string };
    if (!isValidDateStr(date)) {
      return reply.code(400).send({ error: '날짜 형식이 올바르지 않아요' });
    }
    const row = getNotesDb()!.prepare(
      'SELECT text, updatedBy, updatedAt FROM day_notes WHERE date = ?',
    ).get(date) as RawNoteRow | undefined;
    return formatNoteRow(row);
  });

  // 하루 이야기 저장 / 수정 / 삭제(빈 글)
  app.put('/api/notes/day/:date', gate, async (request, reply) => {
    const { date } = request.params as { date: string };
    if (!isValidDateStr(date)) {
      return reply.code(400).send({ error: '날짜 형식이 올바르지 않아요' });
    }

    const body = (request.body as { text?: unknown; baseUpdatedAt?: unknown } | undefined) || {};
    if (typeof body.text !== 'string') {
      return reply.code(400).send({ error: '기록 내용을 입력해 주세요' });
    }
    const cleaned = body.text.trim();
    if (cleaned.length > MAX_DAY_NOTE_LEN) {
      return reply.code(400).send({ error: `${MAX_DAY_NOTE_LEN}자 이내로 입력해 주세요` });
    }
    if (countDayPhotoTags(cleaned) > MAX_DAY_NOTE_PHOTOS) {
      return reply.code(400).send({ error: `사진은 최대 ${MAX_DAY_NOTE_PHOTOS}장까지 넣을 수 있어요` });
    }
    if (body.baseUpdatedAt !== undefined && body.baseUpdatedAt !== null && typeof body.baseUpdatedAt !== 'string') {
      return reply.code(400).send({ error: '잘못된 baseUpdatedAt 형식이에요' });
    }

    const familyUserId = (request as any).notesFamilyUserId as number;
    const result = saveNoteTx(
      'day',
      date,
      cleaned,
      familyUserId,
      body.baseUpdatedAt as string | null | undefined,
      `date=${date}`,
    );

    if (result.conflict) {
      console.log(`[Notes] day conflict date=${date} by=${familyUserId}`);
      return reply.code(409).send({ current: result.current });
    }
    return result.note;
  });

  // 여러 날짜의 하루 이야기 일괄 조회 (갤러리 날짜 머리글용, N+1 방지)
  app.get('/api/notes/days', gate, async (request) => {
    const raw = String((request.query as { dates?: string }).dates || '');
    const dates = Array.from(
      new Set(
        raw
          .split(',')
          .map(s => s.trim())
          .filter(isValidDateStr),
      ),
    ).slice(0, MAX_BATCH_DAYS);

    const notes: Record<string, NotePayload> = {};
    if (dates.length === 0) return { notes };

    const ph = dates.map(() => '?').join(',');
    const rows = getNotesDb()!.prepare(
      `SELECT date, text, updatedBy, updatedAt FROM day_notes WHERE date IN (${ph})`,
    ).all(...dates) as (RawNoteRow & { date: string })[];

    for (const r of rows) {
      notes[r.date] = formatNoteRow(r);
    }
    return { notes };
  });

  // 이전 기록 목록 (최신순, 최대 20건)
  app.get('/api/notes/history', gate, async (request, reply) => {
    const { kind, id, date } = request.query as { kind?: string; id?: string; date?: string };
    let key: string | null = null;

    if (kind === 'media') {
      const mediaId = Number(id);
      const resolved = resolveMediaNoteKey(mediaId, (request as any).user);
      if (!resolved.found) return reply.code(404).send({ error: 'Not found' });
      if (!resolved.key) return { items: [] };
      key = resolved.key;
    } else if (kind === 'day') {
      if (!isValidDateStr(date)) {
        return reply.code(400).send({ error: '날짜 형식이 올바르지 않아요' });
      }
      key = date;
    } else {
      return reply.code(400).send({ error: 'kind는 media 또는 day여야 해요' });
    }

    const rows = getNotesDb()!.prepare(
      'SELECT id, text, editedBy, editedAt FROM note_revisions WHERE kind = ? AND key = ? ORDER BY id DESC LIMIT ?',
    ).all(kind, key, MAX_HISTORY_ITEMS) as RawRevisionRow[];

    return {
      items: rows.map(r => ({
        id: r.id,
        text: r.text,
        editedBy: { id: r.editedBy, name: getFamilyShortName(r.editedBy) },
        editedAt: r.editedAt,
      })),
    };
  });

  // 하루 이야기 사진 키 → 이 앱의 자기 mediaId 일괄 변환 (최대 100개, IN 1회)
  app.post('/api/notes/resolve', gate, async (request, reply) => {
    const body = (request.body as { keys?: unknown } | undefined) || {};
    if (!Array.isArray(body.keys)) {
      return reply.code(400).send({ error: 'keys 배열이 필요해요' });
    }
    if (body.keys.length > MAX_RESOLVE_KEYS) {
      return reply.code(400).send({ error: `한 번에 최대 ${MAX_RESOLVE_KEYS}개까지 조회할 수 있어요` });
    }
    const cleanKeys: string[] = [];
    for (const k of body.keys) {
      if (typeof k !== 'string') continue;
      const trimmed = k.trim();
      if (trimmed && trimmed.length <= 200) cleanKeys.push(trimmed);
    }
    const map = resolveNoteMediaKeys(cleanKeys, (request as any).user);
    return { map };
  });

  // 그날(갤러리 묶음 기준) 이 앱에서 볼 수 있는 사진·영상 목록 (시간순, 최대 300)
  app.get('/api/notes/day/:date/photos', gate, async (request, reply) => {
    const { date } = request.params as { date: string };
    if (!isValidDateStr(date)) {
      return reply.code(400).send({ error: '날짜 형식이 올바르지 않아요' });
    }
    const items = listDayPhotos(date, (request as any).user);
    return { items };
  });
}
