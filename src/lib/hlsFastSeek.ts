import type HlsType from 'hls.js';

/**
 * 앞부분을 잘게 나눈 재생목록(playlist.fast.m3u8)에는 키프레임으로 시작하지 않는 조각(fast_*)이 있다.
 * 아직 안 받은 그런 조각으로 바로 옮기면 hls.js가 같은 조각을 되풀이해 받으며 멈추므로, 0초부터 이어 받은 뒤 옮긴다.
 */
export function guardFastSeek(Hls: typeof HlsType, hls: HlsType, video: HTMLVideoElement): () => void {
  let want: number | null = null;
  const has = (t: number) => {
    for (let i = 0; i < video.buffered.length; i++) {
      if (t >= video.buffered.start(i) - 0.1 && t < video.buffered.end(i)) return true;
    }
    return false;
  };
  const onSeeking = () => {
    const t = video.currentTime;
    if (want !== null && t < 0.01) return; // 아래에서 0초로 되돌린 것
    want = null;
    if (has(t)) return;
    const frags = hls.levels[Math.max(0, hls.currentLevel)]?.details?.fragments;
    const i = frags?.findIndex(f => t < f.start + f.duration) ?? -1;
    if (!frags || i < 1 || !frags[i].relurl?.startsWith('fast_')) return;
    want = t;
    video.currentTime = 0;
  };
  video.addEventListener('seeking', onSeeking);
  hls.on(Hls.Events.FRAG_BUFFERED, () => {
    if (want === null || !has(want)) return;
    const t = want;
    want = null;
    video.currentTime = t;
  });
  return () => video.removeEventListener('seeking', onSeeking);
}
