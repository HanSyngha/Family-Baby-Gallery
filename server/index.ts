import Fastify from 'fastify';
import fastifyCompress from '@fastify/compress';
import fastifyStatic from '@fastify/static';
import fastifyMultipart from '@fastify/multipart';
import fastifyCookie from '@fastify/cookie';
import fastifyCors from '@fastify/cors';
import path from 'path';
import fs from 'fs';
import zlib from 'node:zlib';
import { registerAuthRoutes, reconcileMasterRoles } from './auth.js';
import { registerMediaRoutes } from './routes/media.js';
import { registerInteractionRoutes } from './routes/interaction.js';
import { registerUserRoutes } from './routes/user.js';
import { registerGameRoutes } from './routes/game.js';
import { registerPushRoutes } from './push.js';
import { registerMediaNoteRoutes } from './routes/media-notes.js';
import { registerTimelineRoutes } from './routes/timeline.js';
import { registerWorldcupRoutes } from './routes/worldcup.js';
import { discardPendingUploadPushes } from './upload-queue.js';

// Node 20 기본 requestTimeout(5분)은 국제망 대용량 영상 업로드를 강제 종료시키므로 해제한다.
const app = Fastify({ logger: true, requestTimeout: 0 });

// 플러그인 등록
await app.register(fastifyCors, { origin: true, credentials: true });
await app.register(fastifyCookie);
await app.register(fastifyCompress, {
  global: true,
  globalDecompression: false,
  threshold: 1024,
  encodings: ['br', 'gzip', 'deflate'],
  zlibOptions: { level: 5 },
  brotliOptions: { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 4 } },
  // JSON·JS·CSS·HTML·SVG 등 텍스트 계열만 압축한다. 이미지·영상·HLS·octet-stream·Range(206)은 제외.
  customTypes: /^(?:text\/(?:html|css|plain|javascript|xml)|application\/(?:javascript|manifest\+json|json)|image\/svg\+xml)(?:;|$)/i,
});
await app.register(fastifyMultipart, { limits: { fileSize: 10 * 1024 * 1024 * 1024 } }); // 10GB
// 청크 업로드용 raw 바이너리 스트림 파서 (메모리 버퍼링 없이 디스크로 직행)
app.addContentTypeParser('application/octet-stream', (_req, payload, done) => {
  done(null, payload);
});

// 캐시 제어
app.addHook('onSend', (request, reply, _payload, done) => {
  // 사진·영상 라우트가 직접 정한 캐시(파일명이 UUID라 1년 immutable)는 덮지 않는다.
  // 그 밖의 API(목록·댓글 등 데이터)는 매번 새로 받는다.
  if (request.url.startsWith('/api/') && !reply.hasHeader('Cache-Control')) {
    reply.header('Cache-Control', 'no-store');
    const prevVary = reply.getHeader('Vary');
    if (!prevVary) {
      reply.header('Vary', 'Cookie');
    } else if (!String(prevVary).toLowerCase().includes('cookie')) {
      reply.header('Vary', `${prevVary}, Cookie`);
    }
  }
  if (request.url === '/sw.js') {
    reply.header('Cache-Control', 'no-cache, no-store');
  }
  done();
});

// 서버 시작 시 1회, family 고정 관리자(1·3) 외 master를 member로 내린다(행 삭제 없음).
reconcileMasterRoles();

// API 라우트 등록
registerAuthRoutes(app);
registerMediaRoutes(app);
registerInteractionRoutes(app);
registerUserRoutes(app);
registerGameRoutes(app);
registerPushRoutes(app);
registerMediaNoteRoutes(app);
registerTimelineRoutes(app);
registerWorldcupRoutes(app);

// SPA 정적 파일 서빙 (production)
const publicDir = path.resolve('dist/public');
if (fs.existsSync(publicDir)) {
  await app.register(fastifyStatic, {
    root: publicDir,
    prefix: '/',
    cacheControl: false,
    // assets/는 빌드 때 파일명에 해시가 붙어 배포마다 주소가 바뀐다 → 1년 캐시해도 새 코드가 바로 적용된다.
    // index.html·sw.js·manifest 등 이름이 고정된 파일은 매번 서버에 확인(안 바뀌었으면 304)한다.
    setHeaders: (res, filePath) => {
      res.setHeader('Cache-Control', filePath.includes(`${path.sep}assets${path.sep}`) ? 'public, max-age=31536000, immutable' : 'no-cache');
    },
  });

  // SPA fallback: API가 아닌 모든 요청을 index.html로
  app.setNotFoundHandler((request, reply) => {
    if (request.url.startsWith('/api/')) {
      reply.code(404).send({ error: 'Not found' });
    } else {
      reply.sendFile('index.html');
    }
  });
}

// 임시 파일 정리 (30분마다) - DB에 없는 고아 파일 삭제
import db from './db.js';

function cleanupOrphanFiles() {
  const originalsDir = path.resolve('data/originals');
  const thumbsDir = path.resolve('data/thumbnails');
  const hlsDir = path.resolve('data/hls');
  if (!fs.existsSync(originalsDir)) return;

  const dbFiles = new Set(
    (db.prepare('SELECT filename FROM media').all() as { filename: string }[]).map(r => r.filename)
  );

  const now = Date.now();
  const THIRTY_MIN = 30 * 60 * 1000;

  for (const file of fs.readdirSync(originalsDir)) {
    if (dbFiles.has(file)) continue;

    const filePath = path.join(originalsDir, file);
    const stat = fs.statSync(filePath);

    // 30분 이상 된 고아 파일만 삭제 (업로드 처리 중일 수 있으므로)
    if (now - stat.mtimeMs > THIRTY_MIN) {
      fs.unlinkSync(filePath);
      const thumbPath = path.join(thumbsDir, file + '.webp');
      if (fs.existsSync(thumbPath)) fs.unlinkSync(thumbPath);
      const hlsPath = path.join(hlsDir, file);
      if (fs.existsSync(hlsPath)) fs.rmSync(hlsPath, { recursive: true });
      console.log('Cleaned orphan file:', file);
    }
  }

  // HLS 디렉토리 중 원본도 없고 DB에도 없는 고아 정리
  // (원본이 있으면 아직 처리 중일 수 있으므로 건너뜀)
  if (fs.existsSync(hlsDir)) {
    for (const dir of fs.readdirSync(hlsDir)) {
      if (!dbFiles.has(dir) && !fs.existsSync(path.join(originalsDir, dir))) {
        fs.rmSync(path.join(hlsDir, dir), { recursive: true });
        console.log('Cleaned orphan HLS dir:', dir);
      }
    }
  }
}

setInterval(cleanupOrphanFiles, 30 * 60 * 1000);

const port = parseInt(process.env.PORT || '2280');
await app.listen({ port, host: '0.0.0.0' });
console.log(`Server running on port ${port}`);

for (const sig of ['SIGTERM', 'SIGINT'] as const) {
  process.once(sig, () => {
    discardPendingUploadPushes(sig);
    const forceExit = setTimeout(() => process.exit(0), 5000);
    forceExit.unref?.();
    app.close().finally(() => process.exit(0));
  });
}
