/**
 * 하루 이야기 마크다운형 순수 텍스트 파서·직렬화·요약 유틸 (세 앱 공통).
 *
 * 저장 형식 (day_notes.text 한 칸, 스키마 변경 없음):
 * - 첫 줄이 `# `로 시작하면 제목(선택)
 * - 사진은 한 줄에 하나씩 `![](photo:<key>)`
 * - 나머지 줄은 본문 문단 (문단 사이는 빈 줄 1개)
 * - 기존 평문 하루 이야기는 제목·사진 없는 본문 문단으로 그대로 읽힌다.
 */

export const MAX_STORY_LEN = 20000;
export const MAX_STORY_PHOTOS = 60;
export const PHOTO_TAG_LINE_RE = /^!\[\]\(photo:([^)\s]+)\)$/;

export type StoryBlock =
  | { id: string; type: 'text'; text: string }
  | { id: string; type: 'photo'; key: string };

export interface ParsedStory {
  title: string;
  blocks: StoryBlock[];
}

export interface StorySummary {
  title: string;
  firstLine: string;
  heading: string;
  photoCount: number;
  hasContent: boolean;
  preview: string;
}

let blockSeq = 0;

export function createBlockId(): string {
  blockSeq += 1;
  return `sb-${blockSeq}`;
}

export function makeTextBlock(text = ''): StoryBlock {
  return { id: createBlockId(), type: 'text', text };
}

export function makePhotoBlock(key: string): StoryBlock {
  return { id: createBlockId(), type: 'photo', key };
}

/** day_notes.text 원문을 제목 + 블록 목록으로 파싱한다. */
export function parseStory(raw: string | null | undefined): ParsedStory {
  if (!raw) return { title: '', blocks: [] };
  const normalized = raw.replace(/\r\n?/g, '\n');
  if (!normalized.trim()) return { title: '', blocks: [] };

  const lines = normalized.split('\n');
  let title = '';
  let startIdx = 0;

  if (lines[0].startsWith('# ')) {
    title = lines[0].slice(2).trim();
    startIdx = 1;
    while (startIdx < lines.length && lines[startIdx].trim() === '') {
      startIdx += 1;
    }
  }

  const blocks: StoryBlock[] = [];
  let paraLines: string[] = [];

  const flushPara = () => {
    if (paraLines.length === 0) return;
    const joined = paraLines.join('\n').replace(/^\n+|\n+$/g, '');
    if (joined.trim()) {
      blocks.push(makeTextBlock(joined));
    }
    paraLines = [];
  };

  for (let i = startIdx; i < lines.length; i += 1) {
    const line = lines[i];
    const trimmed = line.trim();
    const photoMatch = PHOTO_TAG_LINE_RE.exec(trimmed);
    if (photoMatch) {
      flushPara();
      blocks.push(makePhotoBlock(photoMatch[1]));
    } else if (trimmed === '') {
      flushPara();
    } else {
      paraLines.push(line);
    }
  }
  flushPara();

  return { title, blocks };
}

/** 제목 + 블록 목록을 day_notes.text 원문으로 직렬화한다. */
export function serializeStory(title: string, blocks: StoryBlock[]): string {
  const sections: string[] = [];
  const cleanTitle = title.replace(/\r?\n/g, ' ').trim();
  if (cleanTitle) {
    sections.push(`# ${cleanTitle}`);
  }

  for (const block of blocks) {
    if (block.type === 'photo') {
      const key = block.key.trim();
      if (key) sections.push(`![](photo:${key})`);
    } else {
      const cleaned = block.text.replace(/\r\n?/g, '\n').replace(/^\s*\n+|\n+\s*$/g, '');
      if (cleaned.trim()) {
        sections.push(cleaned);
      }
    }
  }

  return sections.join('\n\n').trim();
}

export function countStoryPhotos(blocks: StoryBlock[]): number {
  let count = 0;
  for (const b of blocks) {
    if (b.type === 'photo') count += 1;
  }
  return count;
}

export function extractPhotoKeys(blocks: StoryBlock[]): string[] {
  const seen = new Set<string>();
  const keys: string[] = [];
  for (const b of blocks) {
    if (b.type === 'photo' && b.key && !seen.has(b.key)) {
      seen.add(b.key);
      keys.push(b.key);
    }
  }
  return keys;
}

/** 날짜 머리글·홈 카드용 짧은 요약 (제목 우선, 없으면 첫 문단 앞부분 + 사진 수). */
export function summarizeStory(raw: string | null | undefined): StorySummary {
  if (!raw || !raw.trim()) {
    return { title: '', firstLine: '', heading: '', photoCount: 0, hasContent: false, preview: '' };
  }
  const { title, blocks } = parseStory(raw);
  let firstLine = '';
  let photoCount = 0;

  for (const b of blocks) {
    if (b.type === 'photo') {
      photoCount += 1;
    } else if (!firstLine) {
      const line = b.text
        .split('\n')
        .map(s => s.trim())
        .find(Boolean);
      if (line) firstLine = line;
    }
  }

  const heading = title || firstLine;
  const hasContent = Boolean(heading || photoCount > 0);
  const preview = heading && photoCount > 0
    ? `${heading} · 사진 ${photoCount}`
    : heading
      ? heading
      : photoCount > 0
        ? `사진 ${photoCount}`
        : '';

  return { title, firstLine, heading, photoCount, hasContent, preview };
}

/** 409 충돌 안내 · 이전 기록 미리보기용 (해시 태그 대신 사람이 읽을 수 있는 형태로). */
export function formatStoryReadablePreview(raw: string | null | undefined): string {
  if (!raw || !raw.trim()) return '';
  const { title, blocks } = parseStory(raw);
  const parts: string[] = [];
  if (title) parts.push(title);

  let photoRun = 0;
  const flushPhotoRun = () => {
    if (photoRun <= 0) return;
    parts.push(photoRun === 1 ? '[사진]' : `[사진 ${photoRun}장]`);
    photoRun = 0;
  };

  for (const b of blocks) {
    if (b.type === 'photo') {
      photoRun += 1;
    } else {
      flushPhotoRun();
      parts.push(b.text);
    }
  }
  flushPhotoRun();
  return parts.join('\n');
}

const WEEKDAYS = ['일', '월', '화', '수', '목', '금', '토'];

export function isValidStoryDate(date: unknown): date is string {
  if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return false;
  const [y, m, d] = date.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

export function formatStoryDateHeading(date: string): string {
  if (!isValidStoryDate(date)) return date;
  const [y, m, d] = date.split('-').map(Number);
  const dow = WEEKDAYS[new Date(y, m - 1, d).getDay()];
  return `${y}년 ${m}월 ${d}일 ${dow}요일`;
}

export function formatStoryDateShort(date: string): string {
  if (!isValidStoryDate(date)) return date;
  const [y, m, d] = date.split('-').map(Number);
  const dow = WEEKDAYS[new Date(y, m - 1, d).getDay()];
  return `${m}월 ${d}일 (${dow})`;
}

export function formatLastEditedTime(
  updatedAt: string | null | undefined,
  storyDate?: string,
): string {
  if (!updatedAt) return '';
  const m = updatedAt.match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}:\d{2})/);
  if (!m) return updatedAt.slice(0, 16);
  const fullDate = `${m[1]}-${m[2]}-${m[3]}`;
  if (storyDate && fullDate === storyDate) return m[4];
  return `${m[2]}/${m[3]} ${m[4]}`;
}
