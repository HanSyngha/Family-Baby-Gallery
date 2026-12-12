import { useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { api, type Timeline as TimelineData, type TimelineItem } from '../api';
import { markGalleryReturn } from '../lib/galleryReturn';
import './Timeline.css';

// 타임라인: 설이가 태어난 날부터 지금까지를 위아래로 훑는다. 해 → 달 → 큰 일.
// 날이나 달을 누르면 갤러리가 그 날짜에서 열린다.

const DOW = '일월화수목금토';
const dayLabel = (d: string) => {
  const dt = new Date(`${d}T12:00:00`);
  return `${Number(d.slice(5, 7))}월 ${Number(d.slice(8, 10))}일 (${DOW[dt.getDay()]})`;
};
const rangeLabel = (it: TimelineItem) =>
  it.endDate ? `${Number(it.date.slice(5, 7))}월 ${Number(it.date.slice(8, 10))}일 – ${Number(it.endDate.slice(5, 7))}월 ${Number(it.endDate.slice(8, 10))}일` : dayLabel(it.date);
const KIND: Record<TimelineItem['kind'], string> = { milestone: '기념일', event: '사건', story: '하루 이야기', busy: '많이 찍은 날' };

export default function Timeline() {
  const navigate = useNavigate();
  const [data, setData] = useState<TimelineData | null>(null);
  const [error, setError] = useState(false);
  const [year, setYear] = useState<string | null>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const chipsRef = useRef<HTMLDivElement>(null);

  const load = () => { setError(false); setData(null); let alive = true; api.getTimeline().then(d => { if (alive) setData(d); }).catch(() => { if (alive) setError(true); }); return () => { alive = false; }; };
  useEffect(() => load(), []);

  // 지금 보고 있는 해를 위쪽 줄에 표시
  useEffect(() => {
    const body = bodyRef.current;
    if (!body || !data) return;
    const io = new IntersectionObserver(entries => {
      for (const e of entries) if (e.isIntersecting) setYear((e.target as HTMLElement).dataset.year || null);
    }, { root: body, rootMargin: '-10% 0px -80% 0px' });
    body.querySelectorAll<HTMLElement>('[data-year]').forEach(el => io.observe(el));
    return () => io.disconnect();
  }, [data]);
  useEffect(() => {
    chipsRef.current?.querySelector<HTMLElement>('[aria-current="true"]')?.scrollIntoView({ inline: 'center', block: 'nearest', behavior: 'smooth' });
  }, [year]);

  const back = () => { if (window.history.length > 1) navigate(-1); else navigate('/'); };
  const open = (date: string) => { markGalleryReturn(date); navigate('/'); };
  const jumpYear = (y: string) => bodyRef.current?.querySelector(`[data-year="${y}"]`)?.scrollIntoView({ behavior: 'smooth', block: 'start' });

  return (
    <div className="tl-page">
      <header className="tl-head">
        <button type="button" className="tl-iconBtn" onClick={back} aria-label="뒤로">
          <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M15 18l-6-6 6-6" /></svg>
        </button>
        <div className="tl-title">
          <strong>타임라인</strong>
          <span>{data ? (data.first ? `설이가 태어난 날부터 지금까지 · ${data.total.toLocaleString()}장` : '아직 사진이 없어요') : error ? '불러오지 못했어요' : '불러오는 중…'}</span>
        </div>
      </header>

      {data && data.years.length > 1 && (
        <div className="tl-years" ref={chipsRef} role="navigation" aria-label="연도로 이동">
          {data.years.map(y => (
            <button key={y.year} type="button" className={`tl-yearChip ${year === y.year ? 'tl-yearChipOn' : ''}`} aria-current={year === y.year} onClick={() => jumpYear(y.year)}>{y.year}</button>
          ))}
        </div>
      )}

      <div className="tl-body" ref={bodyRef}>
        {!data && !error && (
          <div className="tl-skeleton" aria-hidden="true">{[0, 1, 2, 3, 4].map(i => <div key={i} className="tl-skelCard" />)}</div>
        )}
        {error && (
          <div className="tl-empty">
            <p>타임라인을 불러오지 못했어요</p>
            <button type="button" className="tl-retry" onClick={load}>다시 시도</button>
          </div>
        )}
        {data && data.years.length === 0 && <div className="tl-empty"><p>사진을 올리면 여기에 지나온 날들이 쌓여요</p></div>}

        {data?.years.map(y => (
          <section key={y.year} className="tl-year" data-year={y.year}>
            <h2 className="tl-yearHead"><b>{y.year}</b><span>{y.total.toLocaleString()}장</span></h2>
            <div className="tl-months">
              {y.months.map(m => (
                <div key={m.ym} className="tl-month">
                  <button type="button" className="tl-monthHead" onClick={() => open(`${m.ym}-31`)} aria-label={`${y.year}년 ${Number(m.ym.slice(5))}월 앨범 열기`}>
                    <i className="tl-dot" aria-hidden="true" />
                    <b>{Number(m.ym.slice(5))}월</b>
                    <span>{m.total.toLocaleString()}장</span>
                    <em aria-hidden="true">›</em>
                  </button>
                  {m.items.length > 0 && (
                    <div className="tl-items">
                      {m.items.map(it => (
                        <button key={`${it.kind}-${it.date}`} type="button" className={`tl-item tl-item-${it.kind}`} onClick={() => open(it.endDate ?? it.date)}>
                          <span className="tl-cover">
                            {it.cover ? <img src={api.thumbUrl(it.cover.id, it.cover.v)} alt="" loading="lazy" draggable={false} /> : <span className="tl-coverEmpty" aria-hidden="true">{it.kind === 'milestone' ? '♥' : '✎'}</span>}
                          </span>
                          <span className="tl-text">
                            <span className="tl-kind">{KIND[it.kind]}</span>
                            <span className="tl-name">{it.title ?? `사진 ${it.count.toLocaleString()}장 찍은 날`}</span>
                            <span className="tl-date">{it.kind === 'milestone' ? `${it.date.slice(0, 4)}년 ` : ''}{rangeLabel(it)}{it.title && it.count > 0 ? ` · ${it.count.toLocaleString()}장` : ''}</span>
                          </span>
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              ))}
            </div>
          </section>
        ))}
      </div>
    </div>
  );
}
