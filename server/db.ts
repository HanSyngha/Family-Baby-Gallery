import Database from 'better-sqlite3';
import path from 'path';
import fs from 'fs';

const DATA_DIR = path.resolve('data');
const DB_PATH = path.join(DATA_DIR, 'peanut.db');

// 데이터 디렉토리 생성
fs.mkdirSync(path.join(DATA_DIR, 'originals'), { recursive: true });
fs.mkdirSync(path.join(DATA_DIR, 'thumbnails'), { recursive: true });

const db = new Database(DB_PATH);

// WAL 모드 + 성능 설정
db.pragma('journal_mode = WAL');
db.pragma('synchronous = NORMAL');
db.pragma('foreign_keys = ON');

// 테이블 생성
db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    provider TEXT NOT NULL,
    providerId TEXT NOT NULL,
    name TEXT NOT NULL,
    profileImage TEXT,
    role TEXT DEFAULT 'member',
    status TEXT NOT NULL DEFAULT 'approved',
    intro TEXT NOT NULL DEFAULT '',
    requestedAt TEXT,
    decidedAt TEXT,
    decidedBy INTEGER,
    createdAt TEXT DEFAULT (datetime('now', '+9 hours')),
    UNIQUE(provider, providerId)
  );

  CREATE TABLE IF NOT EXISTS media (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    uploaderId INTEGER NOT NULL REFERENCES users(id),
    filename TEXT NOT NULL,
    originalName TEXT NOT NULL,
    mimeType TEXT NOT NULL,
    type TEXT NOT NULL,
    size INTEGER NOT NULL,
    width INTEGER,
    height INTEGER,
    duration REAL,
    hash TEXT,
    createdAt TEXT DEFAULT (datetime('now', '+9 hours'))
  );

  CREATE TABLE IF NOT EXISTS views (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    mediaId INTEGER NOT NULL REFERENCES media(id) ON DELETE CASCADE,
    userId INTEGER NOT NULL REFERENCES users(id),
    createdAt TEXT DEFAULT (datetime('now', '+9 hours')),
    UNIQUE(mediaId, userId)
  );

  CREATE TABLE IF NOT EXISTS downloads (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    mediaId INTEGER NOT NULL REFERENCES media(id) ON DELETE CASCADE,
    userId INTEGER NOT NULL REFERENCES users(id),
    createdAt TEXT DEFAULT (datetime('now', '+9 hours')),
    UNIQUE(mediaId, userId)
  );

  CREATE TABLE IF NOT EXISTS likes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    mediaId INTEGER NOT NULL REFERENCES media(id) ON DELETE CASCADE,
    userId INTEGER NOT NULL REFERENCES users(id),
    createdAt TEXT DEFAULT (datetime('now', '+9 hours')),
    UNIQUE(mediaId, userId)
  );

  CREATE TABLE IF NOT EXISTS comments (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    mediaId INTEGER NOT NULL REFERENCES media(id) ON DELETE CASCADE,
    userId INTEGER NOT NULL REFERENCES users(id),
    content TEXT NOT NULL,
    createdAt TEXT DEFAULT (datetime('now', '+9 hours'))
  );

  CREATE TABLE IF NOT EXISTS push_subscriptions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    userId INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    endpoint TEXT NOT NULL UNIQUE,
    keys TEXT NOT NULL,
    createdAt TEXT DEFAULT (datetime('now', '+9 hours'))
  );

  CREATE INDEX IF NOT EXISTS idx_media_created ON media(createdAt DESC);
  CREATE INDEX IF NOT EXISTS idx_media_uploader ON media(uploaderId);
  CREATE INDEX IF NOT EXISTS idx_views_media ON views(mediaId);
  CREATE INDEX IF NOT EXISTS idx_downloads_media ON downloads(mediaId);
  CREATE INDEX IF NOT EXISTS idx_likes_media ON likes(mediaId);
  CREATE INDEX IF NOT EXISTS idx_comments_media ON comments(mediaId);
  CREATE TABLE IF NOT EXISTS favorites (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    mediaId INTEGER NOT NULL REFERENCES media(id) ON DELETE CASCADE,
    userId INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    createdAt TEXT DEFAULT (datetime('now', '+9 hours')),
    UNIQUE(mediaId, userId)
  );

  CREATE TABLE IF NOT EXISTS shares (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    mediaId INTEGER NOT NULL REFERENCES media(id) ON DELETE CASCADE,
    userId INTEGER NOT NULL REFERENCES users(id),
    createdAt TEXT DEFAULT (datetime('now', '+9 hours'))
  );

  CREATE INDEX IF NOT EXISTS idx_push_user ON push_subscriptions(userId);
  CREATE INDEX IF NOT EXISTS idx_favorites_media ON favorites(mediaId);
  CREATE INDEX IF NOT EXISTS idx_shares_media ON shares(mediaId);
`);

// 마이그레이션: 기존 DB에 hash 컬럼 추가
try {
  db.exec('ALTER TABLE media ADD COLUMN hash TEXT');
} catch {
  // 이미 존재하면 무시
}
try { db.exec('CREATE INDEX IF NOT EXISTS idx_media_hash ON media(hash)'); } catch {}

// 마이그레이션: users에 banned 컬럼 추가
try { db.exec('ALTER TABLE users ADD COLUMN banned INTEGER DEFAULT 0'); } catch {}

// 마이그레이션: users에 승인제 컬럼 추가 (기존 가족 사용자는 모두 approved 유지)
try { db.exec("ALTER TABLE users ADD COLUMN status TEXT NOT NULL DEFAULT 'approved'"); } catch {}
try { db.exec("ALTER TABLE users ADD COLUMN intro TEXT NOT NULL DEFAULT ''"); } catch {}
try { db.exec('ALTER TABLE users ADD COLUMN requestedAt TEXT'); } catch {}
try { db.exec('ALTER TABLE users ADD COLUMN decidedAt TEXT'); } catch {}
try { db.exec('ALTER TABLE users ADD COLUMN decidedBy INTEGER'); } catch {}

// 마이그레이션: 카카오 프사 http URL → https 승격 (HTTPS 사이트 mixed-content 차단 방지)
try { db.exec("UPDATE users SET profileImage = 'https://' || substr(profileImage, 8) WHERE profileImage LIKE 'http://%'"); } catch {}

// 마이그레이션: media에 uploadedAt 컬럼 추가 (실제 업로드 시각)
try { db.exec('ALTER TABLE media ADD COLUMN uploadedAt TEXT'); } catch {}

// 마이그레이션: media에 source 컬럼 추가 ('local' | 'family')
try { db.exec("ALTER TABLE media ADD COLUMN source TEXT DEFAULT 'local'"); } catch {}

// 마이그레이션: comments에 parentId(대댓글), editedAt(수정 표시) 컬럼 추가
try { db.exec('ALTER TABLE comments ADD COLUMN parentId INTEGER REFERENCES comments(id) ON DELETE CASCADE'); } catch {}
try { db.exec('ALTER TABLE comments ADD COLUMN editedAt TEXT'); } catch {}

// 갤러리 이벤트 자막 (날짜 범위 → 'N일차' 자동). 앱별 독립 보관.
try {
  db.exec(`CREATE TABLE IF NOT EXISTS gallery_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    startDate TEXT NOT NULL,
    endDate TEXT NOT NULL,
    title TEXT NOT NULL,
    color TEXT NOT NULL DEFAULT '#946b2d',
    createdBy INTEGER,
    createdAt TEXT DEFAULT (datetime('now', '+9 hours'))
  )`);
  db.exec('CREATE INDEX IF NOT EXISTS idx_gallery_events_date ON gallery_events(startDate, endDate)');
} catch {}

// 마이그레이션: views 테이블 UNIQUE 제약 제거 (조회할 때마다 카운트)
try {
  const hasUnique = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='views'").get() as { sql: string } | undefined;
  if (hasUnique && hasUnique.sql.includes('UNIQUE')) {
    db.exec(`
      CREATE TABLE views_new (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        mediaId INTEGER NOT NULL REFERENCES media(id) ON DELETE CASCADE,
        userId INTEGER NOT NULL REFERENCES users(id),
        createdAt TEXT DEFAULT (datetime('now', '+9 hours'))
      );
      INSERT INTO views_new SELECT * FROM views;
      DROP TABLE views;
      ALTER TABLE views_new RENAME TO views;
      CREATE INDEX IF NOT EXISTS idx_views_media ON views(mediaId);
    `);
    console.log('Migrated views table: removed UNIQUE constraint');
  }
} catch {}

// 기존 파일들의 해시를 채워넣기 (quick hash: head+tail+size)
import crypto from 'crypto';
const CHUNK = 4 * 1024 * 1024;
const unhashed = db.prepare('SELECT id, filename FROM media WHERE hash IS NULL').all() as { id: number; filename: string }[];
if (unhashed.length > 0) {
  const update = db.prepare('UPDATE media SET hash = ? WHERE id = ?');
  for (const row of unhashed) {
    try {
      const filePath = path.join(DATA_DIR, 'originals', row.filename);
      if (!fs.existsSync(filePath)) continue;
      const stat = fs.statSync(filePath);
      const hash = crypto.createHash('sha256');
      if (stat.size <= CHUNK) {
        hash.update(fs.readFileSync(filePath));
      } else {
        const fd = fs.openSync(filePath, 'r');
        const head = Buffer.alloc(CHUNK);
        const tail = Buffer.alloc(CHUNK);
        fs.readSync(fd, head, 0, CHUNK, 0);
        fs.readSync(fd, tail, 0, CHUNK, stat.size - CHUNK);
        fs.closeSync(fd);
        hash.update(head);
        hash.update(tail);
        const sizeBuf = Buffer.alloc(8);
        sizeBuf.writeDoubleBE(stat.size);
        hash.update(sizeBuf);
      }
      update.run(hash.digest('hex'), row.id);
    } catch {}
  }
  console.log(`Backfilled hash for ${unhashed.length} existing files`);
}

// 웹 세션 refresh token(기기 세션). family와 같은 모델 — 평문은 쿠키에만, 서버는 SHA-256 해시만 저장.
db.exec(`CREATE TABLE IF NOT EXISTS device_sessions (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  userId      INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  tokenHash   TEXT NOT NULL UNIQUE,
  deviceName  TEXT,
  createdAt   TEXT DEFAULT (datetime('now', '+9 hours')),
  lastUsedAt  TEXT,
  revokedAt   TEXT
)`);
try { db.exec('CREATE INDEX IF NOT EXISTS idx_device_sessions_user ON device_sessions(userId)'); } catch {}

// 땅콩패밀리 DB 연결 (볼륨 마운트 시)
const FAMILY_DATA_DIR = process.env.FAMILY_DATA_DIR || '';
let familyDb: InstanceType<typeof Database> | null = null;

if (FAMILY_DATA_DIR) {
  const familyDbPath = path.join(FAMILY_DATA_DIR, 'peanut-family.db');
  if (fs.existsSync(familyDbPath)) {
    try {
      familyDb = new Database(familyDbPath);
      familyDb.pragma('journal_mode = WAL');
      familyDb.pragma('busy_timeout = 10000');
      console.log('[DB] Connected to peanut-family.db (땅콩패밀리)');
    } catch (err: any) {
      console.warn(`[DB] peanut-family.db 연결 실패: ${err?.message || err}`);
      familyDb = null;
    }
  }
}

export { familyDb };
export default db;

// ── 설이 키우기 (게임) ─────────────────────────────────────────────────────
// 유저당 세이브 1개(세이브 스커밍 방지). 게임 상태 전체는 state JSON에 담고,
// 리더보드에 쓰는 값만 컬럼으로 빼서 랭킹 쿼리가 JSON을 안 뒤지게 한다.
db.exec(`CREATE TABLE IF NOT EXISTS game_saves (
  userId      INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  state       TEXT NOT NULL,
  day         INTEGER NOT NULL DEFAULT 1,
  albumCount  INTEGER NOT NULL DEFAULT 0,
  score       INTEGER NOT NULL DEFAULT 0,
  bestStreak  INTEGER NOT NULL DEFAULT 0,
  finished    INTEGER NOT NULL DEFAULT 0,
  grade       TEXT,
  clearedAt   TEXT,
  createdAt   TEXT DEFAULT (datetime('now', '+9 hours')),
  updatedAt   TEXT DEFAULT (datetime('now', '+9 hours'))
)`);
try { db.exec('CREATE INDEX IF NOT EXISTS idx_game_album ON game_saves(albumCount DESC)'); } catch {}
try { db.exec('CREATE INDEX IF NOT EXISTS idx_game_streak ON game_saves(bestStreak DESC)'); } catch {}

// ── 크리스마스 '설이 트리 꾸미기' (한시 기능) ────────────────────────────────
db.exec(`CREATE TABLE IF NOT EXISTS xmas_ornaments (
  id        INTEGER PRIMARY KEY AUTOINCREMENT,
  userId    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  sticker   TEXT NOT NULL,
  x         REAL NOT NULL,
  y         REAL NOT NULL,
  createdAt TEXT DEFAULT (datetime('now', '+9 hours'))
)`);
try { db.exec('CREATE INDEX IF NOT EXISTS idx_xmas_user_date ON xmas_ornaments(userId, createdAt)'); } catch {}
// 3D 트리(2026-12-17): 트리 둘레 각도(라디안, 0 = 정면). 옛 장식은 NULL → 화면이 x로 계산
try { db.exec('ALTER TABLE xmas_ornaments ADD COLUMN angle REAL'); } catch {}

// ── 짱짱월드컵 (한시 기능, 2026-12-26~): 한 사람 한 번의 결과(후보 목록은 data/worldcup-pool.json) ──
db.exec(`CREATE TABLE IF NOT EXISTS worldcup_votes (
  userId    INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  first     INTEGER NOT NULL,
  second    INTEGER NOT NULL,
  third1    INTEGER NOT NULL,
  third2    INTEGER NOT NULL,
  createdAt TEXT DEFAULT (datetime('now', '+9 hours'))
)`);

// ── 2027 송구영신 말씀뽑기 (한 사람 한 번, 중복 없는 카드 배정 — 카드·목록은 data/newyear-verse-pool.json) ──
db.exec(`CREATE TABLE IF NOT EXISTS newyear_verse_draws (
  userId   INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  cardId   INTEGER NOT NULL UNIQUE,
  drawnAt  TEXT DEFAULT (datetime('now', '+9 hours'))
)`);

// ── 일회성 사용자 확인 설문 (문구는 data/active-survey.json에서 런타임 로드) ──
db.exec(`CREATE TABLE IF NOT EXISTS user_surveys (
  surveyKey TEXT NOT NULL,
  userId    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  answer    TEXT NOT NULL,
  memo      TEXT NOT NULL DEFAULT '',
  createdAt TEXT DEFAULT (datetime('now', '+9 hours')),
  PRIMARY KEY (surveyKey, userId)
)`);
