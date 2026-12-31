import { useState, useEffect, useRef } from 'react';
import { api, type NewYearVerseCard, type NewYearVerseState } from '../api';
import { useBackClose } from '../hooks/useBackClose';
import { showToast } from './ui/Toast';
import styles from './NewYearVerseModal.module.css';

interface Props {
  initialData: NewYearVerseState;
  onUpdate: (next: NewYearVerseState) => void;
  onClose: (justDrew: boolean) => void;
}

type Tab = 'mine' | 'others' | 'all';

const FAN_SLOTS = [
  { x: -104, y: 18, rot: -16 },
  { x: -52, y: 5, rot: -8 },
  { x: 0, y: 0, rot: 0 },
  { x: 52, y: 5, rot: 8 },
  { x: 104, y: 18, rot: 16 },
];

export default function NewYearVerseModal({ initialData, onUpdate, onClose }: Props) {
  const [data, setData] = useState<NewYearVerseState>(initialData);
  const [drawingId, setDrawingId] = useState<number | null>(null);
  const [flippedCard, setFlippedCard] = useState<NewYearVerseCard | null>(null);
  const [showResult, setShowResult] = useState<boolean>(!!initialData.done);
  const [justDrew, setJustDrew] = useState(false);
  const [tab, setTab] = useState<Tab>('mine');
  const [previewCard, setPreviewCard] = useState<{ card: NewYearVerseCard; ownerLabel: string } | null>(null);
  const timerRef = useRef<number | null>(null);

  useEffect(() => {
    setData(initialData);
    if (initialData.done && drawingId === null && !flippedCard) {
      setShowResult(true);
    }
  }, [initialData, drawingId, flippedCard]);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    };
  }, []);

  useBackClose(!!previewCard, () => setPreviewCard(null), 'verse-preview');
  useBackClose(true, () => {
    if (!previewCard) onClose(justDrew);
  }, 'verse-modal');

  const handleDraw = async (cardId: number) => {
    if (drawingId !== null || data.done || flippedCard) return;
    setDrawingId(cardId);
    try {
      const next = await api.drawNewYearVerse(cardId);
      const mineCard = next.mine?.card;
      if (mineCard) {
        const imgUrl = api.newYearVerseImageUrl(mineCard.id, false, mineCard.v);
        await new Promise<void>((resolve) => {
          const im = new Image();
          im.onload = () => resolve();
          im.onerror = () => resolve();
          im.src = imgUrl;
          window.setTimeout(resolve, 1200);
        });
        setFlippedCard(mineCard);
        setJustDrew(true);
        setData(next);
        onUpdate(next);
        timerRef.current = window.setTimeout(() => {
          setShowResult(true);
          setTab('mine');
          setDrawingId(null);
        }, 1250);
      } else {
        setData(next);
        onUpdate(next);
        setJustDrew(true);
        setShowResult(true);
        setDrawingId(null);
      }
    } catch (e: any) {
      showToast(e?.message || '잠시 후 다시 시도해 주세요');
      setDrawingId(null);
    }
  };

  const others = data.others ?? [];
  const allCards = data.allCards;
  const choices = data.choices ?? [];
  const inReveal = drawingId !== null || flippedCard !== null;

  return (
    <div className={styles.overlay} role="dialog" aria-modal="true" aria-label="2027 송구영신 말씀뽑기" onClick={() => onClose(justDrew)}>
      <div className={styles.sheet} onClick={e => e.stopPropagation()}>
        <div className={styles.header}>
          <div className={styles.titleWrap}>
            <span className={styles.eyebrow}>✨ 2027 송구영신 ✨</span>
            <h2 className={styles.title}>
              {showResult ? '설이가 전하는 새해 말씀' : '새해 말씀 뽑기'}
            </h2>
          </div>
          <button type="button" className={styles.closeBtn} onClick={() => onClose(justDrew)} aria-label="닫기">
            <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round">
              <path d="M18 6L6 18M6 6l12 12" />
            </svg>
          </button>
        </div>

        {!showResult ? (
          <div className={styles.body}>
            <p className={styles.intro}>
              {flippedCard ? (
                <><strong>2027년 새해 말씀</strong>이 열렸어요! ✨</>
              ) : (
                <>
                  설이가 정성껏 준비한 2027년 말씀 카드예요.<br />
                  포개진 <strong>{choices.length}장 중 1장</strong>을 골라주세요. (중복 없음 · 1인 1회)
                </>
              )}
            </p>

            <div className={styles.fanStage}>
              {choices.map((id, idx) => {
                const slot = FAN_SLOTS[idx] ?? { x: 0, y: 0, rot: 0 };
                const isSelected = drawingId === id;
                const isOther = inReveal && !isSelected;
                const isFlipped = isSelected && !!flippedCard;
                const z = isSelected ? 50 : idx + 1;
                return (
                  <button
                    key={id}
                    type="button"
                    disabled={inReveal}
                    className={`${styles.fanCardSlot} ${isSelected ? styles.fanSelected : ''} ${isOther ? styles.fanOtherOut : ''}`}
                    style={{
                      '--fan-x': `${slot.x}px`,
                      '--fan-y': `${slot.y}px`,
                      '--fan-rot': `${slot.rot}deg`,
                      zIndex: z,
                    } as React.CSSProperties}
                    onClick={() => void handleDraw(id)}
                    aria-label={`${idx + 1}번째 말씀 카드 뽑기`}
                  >
                    <div className={`${styles.flipCardInner} ${isFlipped ? styles.flipCardFlipped : ''}`}>
                      <div className={styles.flipFaceBack}>
                        <div className={styles.cardBackInner}>
                          <span className={styles.cardBackIcon} aria-hidden="true">📖</span>
                          <span className={styles.cardBackYear}>2027</span>
                          <span className={styles.cardBackNum}>{isSelected && !isFlipped ? '뽑는 중…' : `${idx + 1}`}</span>
                        </div>
                      </div>
                      <div className={styles.flipFaceFront}>
                        {isFlipped && flippedCard && (
                          <img
                            src={api.newYearVerseImageUrl(flippedCard.id, false, flippedCard.v)}
                            alt={`${flippedCard.ref} 말씀 카드`}
                            className={styles.flipRevealImg}
                          />
                        )}
                      </div>
                    </div>
                  </button>
                );
              })}
            </div>

            <div className={styles.drawMeta}>
              지금까지 {data.drawnCount ?? 0}명이 뽑았어요 · 남은 카드 {Math.max(0, (data.total ?? 0) - (data.drawnCount ?? 0))}장
            </div>
          </div>
        ) : (
          <div className={styles.body}>
            <div className={styles.tabs} role="tablist">
              <button
                type="button"
                role="tab"
                aria-selected={tab === 'mine'}
                className={`${styles.tabBtn} ${tab === 'mine' ? styles.tabActive : ''}`}
                onClick={() => setTab('mine')}
              >
                내 말씀
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={tab === 'others'}
                className={`${styles.tabBtn} ${tab === 'others' ? styles.tabActive : ''}`}
                onClick={() => setTab('others')}
              >
                가족 말씀 ({others.length})
              </button>
              {allCards && (
                <button
                  type="button"
                  role="tab"
                  aria-selected={tab === 'all'}
                  className={`${styles.tabBtn} ${tab === 'all' ? styles.tabActive : ''}`}
                  onClick={() => setTab('all')}
                >
                  전체 {allCards.length}장
                </button>
              )}
            </div>

            {tab === 'mine' && data.mine && (
              <div className={styles.mineWrap}>
                {justDrew && (
                  <div className={styles.congratsBadge}>🎉 2027년 새해 말씀이 도착했어요!</div>
                )}
                <div className={styles.photoFrame}>
                  <img
                    src={api.newYearVerseImageUrl(data.mine.card.id, false, data.mine.card.v)}
                    alt={`${data.mine.card.ref} 말씀 카드`}
                    className={styles.cardImage}
                  />
                </div>
                <div className={styles.verseBox}>
                  <p className={styles.verseText}>“{data.mine.card.text}”</p>
                  <p className={styles.verseRef}>- {data.mine.card.ref} (개역개정) -</p>
                </div>
                <div className={styles.actions}>
                  <a
                    href={api.newYearVerseImageUrl(data.mine.card.id, true, data.mine.card.v)}
                    download={`2027-newyear-verse-${data.mine.card.id}.jpg`}
                    className={styles.saveBtn}
                  >
                    말씀 카드 저장하기
                  </a>
                  <button
                    type="button"
                    className={styles.subBtn}
                    onClick={() => setTab('others')}
                  >
                    가족 말씀 구경하기
                  </button>
                </div>
              </div>
            )}

            {tab === 'others' && (
              <div className={styles.othersWrap}>
                {others.length === 0 ? (
                  <div className={styles.empty}>아직 뽑은 가족이 없어요.</div>
                ) : (
                  <div className={styles.grid}>
                    {others.map(o => (
                      <button
                        key={o.userId}
                        type="button"
                        className={styles.gridCard}
                        onClick={() => setPreviewCard({ card: o.card, ownerLabel: o.isMe ? `${o.name} (나)` : o.name })}
                      >
                        <div className={styles.gridThumbWrap}>
                          <img
                            src={api.newYearVerseImageUrl(o.card.id, false, o.card.v)}
                            alt={`${o.name}님의 ${o.card.ref} 말씀`}
                            className={styles.gridThumb}
                            loading="lazy"
                          />
                        </div>
                        <div className={styles.gridMeta}>
                          <div className={styles.personRow}>
                            {o.profileImage
                              ? <img src={o.profileImage} alt="" className={styles.personAvatar} />
                              : <span className={styles.personFallback}>{o.name[0]}</span>
                            }
                            <span className={styles.personName}>{o.name}{o.isMe ? ' · 나' : ''}</span>
                          </div>
                          <span className={styles.gridRef}>{o.card.ref}</span>
                        </div>
                      </button>
                    ))}
                  </div>
                )}
              </div>
            )}

            {tab === 'all' && allCards && (
              <div className={styles.othersWrap}>
                <p className={styles.adminNote}>관리자(승하·하람)만 전체 {allCards.length}장을 미리 볼 수 있어요.</p>
                <div className={styles.grid}>
                  {allCards.map(c => (
                    <button
                      key={c.id}
                      type="button"
                      className={styles.gridCard}
                      onClick={() => setPreviewCard({
                        card: c,
                        ownerLabel: c.drawnBy ? `${c.drawnBy.name}님 뽑음` : '아직 미뽑기',
                      })}
                    >
                      <div className={styles.gridThumbWrap}>
                        <img
                          src={api.newYearVerseImageUrl(c.id, false, c.v)}
                          alt={`${c.ref} 말씀 카드`}
                          className={styles.gridThumb}
                          loading="lazy"
                        />
                        <span className={c.drawnBy ? styles.badgeDrawn : styles.badgePending}>
                          {c.drawnBy ? c.drawnBy.name : '대기'}
                        </span>
                      </div>
                      <div className={styles.gridMeta}>
                        <span className={styles.gridRef}>#{c.id} {c.ref}</span>
                      </div>
                    </button>
                  ))}
                </div>
              </div>
            )}
          </div>
        )}
      </div>

      {previewCard && (
        <div className={styles.previewOverlay} onClick={e => { e.stopPropagation(); setPreviewCard(null); }}>
          <div className={styles.previewBox} onClick={e => e.stopPropagation()}>
            <div className={styles.previewHead}>
              <span className={styles.previewOwner}>{previewCard.ownerLabel}</span>
              <button type="button" className={styles.closeBtn} onClick={() => setPreviewCard(null)} aria-label="닫기">
                <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round">
                  <path d="M18 6L6 18M6 6l12 12" />
                </svg>
              </button>
            </div>
            <div className={styles.photoFrame}>
              <img
                src={api.newYearVerseImageUrl(previewCard.card.id, false, previewCard.card.v)}
                alt={`${previewCard.card.ref} 말씀 카드`}
                className={styles.cardImage}
              />
            </div>
            <div className={styles.verseBox}>
              <p className={styles.verseText}>“{previewCard.card.text}”</p>
              <p className={styles.verseRef}>- {previewCard.card.ref} (개역개정) -</p>
            </div>
            <a
              href={api.newYearVerseImageUrl(previewCard.card.id, true, previewCard.card.v)}
              download={`2027-newyear-verse-${previewCard.card.id}.jpg`}
              className={styles.saveBtn}
            >
              말씀 카드 저장하기
            </a>
          </div>
        </div>
      )}
    </div>
  );
}
