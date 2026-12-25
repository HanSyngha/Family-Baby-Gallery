import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { build } from 'esbuild';

test('고아 정리는 큐에서 대기·처리 중인 원본을 30분이 넘어도 지우지 않고, 진짜 고아만 지운다', async t => {
  // 실제 큐와 정리 코드를 번들하되 DB·알림·변환은 가짜로 바꾼다.
  const result = await build({
    stdin: {
      contents: `
        export { cleanupOrphanFiles } from './server/orphan-cleanup.ts';
        export { enqueue } from './server/upload-queue.ts';
        export { waiting } from './server/media-processor.js';
        export { rows } from './server/db.js';`,
      resolveDir: process.cwd(),
    },
    bundle: true, write: false, format: 'esm', platform: 'node',
    plugins: [{ name: 'fixtures', setup(build) {
      build.onResolve({ filter: /\/(media-processor|push|db)\.js$/ }, args => ({ path: args.path.split('/').at(-1), namespace: 'fixture' }));
      build.onLoad({ filter: /.*/, namespace: 'fixture' }, args => ({ contents:
        args.path === 'media-processor.js' ? `
          export const waiting = new Map();
          export const processImage = filename => new Promise((resolve, reject) => waiting.set(filename, { resolve, reject }));
          export const processVideo = processImage;
        ` : args.path === 'push.js' ? 'export const sendPushToOthers = () => {};' : `
          export const rows = [{ filename: 'registered.mp4' }];
          export default { prepare: sql => ({
            all: () => rows,
            get: () => ({ name: 'test' }),
            run: (uploaderId, filename) => { if (sql.includes('INSERT INTO media')) rows.push({ filename }); },
          }) };
        `, loader: 'js' }));
    } }],
  });

  const repo = process.cwd();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orphan-cleanup-test-'));
  process.chdir(dir);
  t.after(() => { process.chdir(repo); fs.rmSync(dir, { recursive: true, force: true }); });

  const original = name => path.join(dir, 'data', 'originals', name);
  const hls = name => path.join(dir, 'data', 'hls', name);
  for (const sub of ['originals', 'thumbnails', 'hls']) fs.mkdirSync(path.join(dir, 'data', sub), { recursive: true });
  const hourAgo = new Date(Date.now() - 60 * 60 * 1000);
  for (const name of ['registered.mp4', 'processing.mp4', 'waiting.mp4', 'orphan.mp4', 'fresh.mp4']) {
    fs.writeFileSync(original(name), name);
    if (name !== 'fresh.mp4') fs.utimesSync(original(name), hourAgo, hourAgo);
  }
  fs.mkdirSync(hls('processing.mp4'));

  const code = result.outputFiles[0].text;
  const app = await import(`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`);
  const item = (filename, hash) => ({ filename, originalName: filename, mimeType: 'video/mp4', type: 'video', size: 1, uploaderId: 1, hash });
  app.enqueue(item('processing.mp4', 'a'));
  app.enqueue(item('waiting.mp4', 'b'));

  app.cleanupOrphanFiles();
  assert.equal(fs.existsSync(original('processing.mp4')), true, '처리 중인 원본');
  assert.equal(fs.existsSync(hls('processing.mp4')), true, '만들고 있는 HLS 폴더');
  assert.equal(fs.existsSync(original('waiting.mp4')), true, '대기 중인 원본');
  assert.equal(fs.existsSync(original('registered.mp4')), true, 'DB에 있는 원본');
  assert.equal(fs.existsSync(original('fresh.mp4')), true, '30분이 안 된 파일');
  assert.equal(fs.existsSync(original('orphan.mp4')), false, '진짜 고아');

  // 처리가 끝나 DB에 등록된 뒤에도 남아 있다
  app.waiting.get('processing.mp4').resolve({});
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(app.rows.some(r => r.filename === 'processing.mp4'), true);
  app.cleanupOrphanFiles();
  assert.equal(fs.existsSync(original('processing.mp4')), true);
  assert.equal(fs.existsSync(original('waiting.mp4')), true);
});
