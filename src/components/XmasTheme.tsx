import { useEffect, useRef, useState } from 'react';
import './XmasTheme.css';

// 크리스마스 테마(한시): 싱가포르 12월 25일 밤 12시가 지나면 저절로 꺼진다. 26일 월드컵 배포 때 코드도 걷어낸다.
const UNTIL = Date.parse('2026-12-26T00:00:00+08:00');

export function useXmasTheme(): boolean {
  const [on, setOn] = useState(() => Date.now() < UNTIL);
  useEffect(() => {
    if (!on) return;
    const check = () => { if (Date.now() >= UNTIL) setOn(false); };
    const t = setInterval(check, 60_000); // 폰이 잠들었다 깨도 맞게
    const meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
    const before = meta?.content;
    if (meta) meta.content = '#8f1d24';
    return () => { clearInterval(t); if (meta && before) meta.content = before; };
  }, [on]);
  return on;
}

const BULBS = ['#ffd54f', '#ff8a80', '#80d8ff', '#b9f6ca'];

/** 머리글 아래 눈 쌓인 가장자리 + 반짝이는 전구 */
export function XmasGarland() {
  return (
    <div className="xmas-garland" aria-hidden="true">
      {Array.from({ length: 48 }, (_, i) => (
        <i key={i} style={{ background: BULBS[i % 4], color: BULBS[i % 4], animationDelay: `${(i % 4) * 0.45}s` }} />
      ))}
    </div>
  );
}

/** 눈 — 화면 위에 그리기만 하고 누르는 것은 막지 않는다. 뷰어·창이 열려 있거나 앱이 가려지면 쉰다. */
export function XmasSnow({ paused }: { paused: boolean }) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const canvas = ref.current;
    const ctx = canvas?.getContext('2d');
    if (!canvas || !ctx || paused || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    let w = 0, h = 0, raf = 0, prev = 0;
    const flakes: { x: number; y: number; r: number; v: number; sway: number; p: number }[] = [];
    const resize = () => {
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      w = window.innerWidth;
      h = window.innerHeight;
      canvas.width = w * dpr;
      canvas.height = h * dpr;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      const count = Math.round(Math.min(130, Math.max(45, (w * h) / 6500)));
      while (flakes.length < count) {
        const r = 1.2 + Math.random() ** 2 * 3.6;
        flakes.push({ x: Math.random() * w, y: Math.random() * h, r, v: 16 + r * 13, sway: 6 + Math.random() * 16, p: Math.random() * 6.28 });
      }
      flakes.length = count;
    };
    const draw = (now: number) => {
      raf = requestAnimationFrame(draw);
      if (now - prev < 30) return; // 초당 약 30번이면 충분하다(배터리)
      const dt = Math.min(0.1, (now - prev) / 1000);
      prev = now;
      ctx.clearRect(0, 0, w, h);
      ctx.fillStyle = 'rgba(255, 255, 255, 0.88)';
      ctx.beginPath();
      for (const f of flakes) {
        f.y += f.v * dt;
        f.p += dt;
        if (f.y > h + 6) { f.y = -6; f.x = Math.random() * w; }
        const x = f.x + Math.sin(f.p) * f.sway;
        ctx.moveTo(x + f.r, f.y);
        ctx.arc(x, f.y, f.r, 0, 6.283);
      }
      ctx.fill();
    };
    resize();
    window.addEventListener('resize', resize);
    raf = requestAnimationFrame(draw);
    return () => {
      cancelAnimationFrame(raf);
      window.removeEventListener('resize', resize);
      ctx.clearRect(0, 0, w, h);
    };
  }, [paused]);
  return <canvas ref={ref} className="xmas-snow" aria-hidden="true" />;
}
