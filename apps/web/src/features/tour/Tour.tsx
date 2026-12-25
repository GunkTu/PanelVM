import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Button } from '../../components';
import type { TourStep } from './steps';

interface Box {
  top: number;
  left: number;
  width: number;
  height: number;
}

const CARD_WIDTH = 360;
const GAP = 14;
const EDGE = 16;

/** Posisi elemen yang disorot, diperbarui berkala karena halaman bisa masih memuat atau bergeser. */
function useTargetBox(target: string | undefined, stepId: string): Box | null {
  const [state, setState] = useState<{ step: string; box: Box | null }>({ step: '', box: null });
  useEffect(() => {
    let scrolled = false;
    const measure = () => {
      const el = target ? document.querySelector<HTMLElement>(`[data-tour="${target}"]`) : null;
      let box: Box | null = null;
      if (el) {
        if (!scrolled && el.getBoundingClientRect().width > 0) {
          el.scrollIntoView?.({ block: 'center', inline: 'nearest' });
          scrolled = true;
        }
        const r = el.getBoundingClientRect();
        const visible =
          r.width > 0 && r.height > 0 && r.right > 0 && r.left < window.innerWidth && r.bottom > 0;
        if (visible) box = { top: r.top, left: r.left, width: r.width, height: r.height };
      }
      setState((prev) =>
        prev.step === stepId && JSON.stringify(prev.box) === JSON.stringify(box)
          ? prev
          : { step: stepId, box },
      );
    };
    measure();
    const timer = setInterval(measure, 150);
    return () => clearInterval(timer);
  }, [target, stepId]);
  return state.step === stepId ? state.box : null;
}

/** Kartu diletakkan di samping, bawah, atau atas elemen; di layar sempit menempel di tepi. */
function cardPosition(box: Box | null, height: number): { top: number; left: number } {
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const width = Math.min(CARD_WIDTH, vw - EDGE * 2);
  const clamp = (v: number, max: number) => Math.max(EDGE, Math.min(v, max));
  const center = { left: clamp((vw - width) / 2, vw), top: clamp((vh - height) / 2, vh) };
  if (!box) return center;
  const bottomEdge = vh - height - EDGE;
  if (vw < 640)
    return { left: EDGE, top: box.top + box.height / 2 > vh / 2 ? EDGE : clamp(bottomEdge, vh) };
  const right = box.left + box.width;
  if (right + GAP + width <= vw - EDGE)
    return { left: right + GAP, top: clamp(box.top, bottomEdge) };
  const left = clamp(right - width, vw - width - EDGE);
  if (box.top + box.height + GAP <= bottomEdge) return { left, top: box.top + box.height + GAP };
  if (box.top - GAP - height >= EDGE) return { left, top: box.top - GAP - height };
  return center;
}

/**
 * Tutorial bersorot: halaman digelapkan kecuali bagian yang dibahas, dengan tombol Lewati, Sebelumnya, dan Lanjut.
 * Selama tutorial terbuka, klik ke halaman di belakangnya ditahan.
 */
export function Tour({
  steps,
  onStep,
  onClose,
}: {
  steps: TourStep[];
  /** Dipanggil saat langkah berganti, untuk berpindah halaman atau membuka menu. */
  onStep: (s: TourStep) => void;
  onClose: () => void;
}) {
  const [list] = useState(steps);
  const [index, setIndex] = useState(0);
  const step = list[index]!;
  const last = index === list.length - 1;
  const box = useTargetBox(step.target, step.id);
  const card = useRef<HTMLDivElement>(null);
  const [height, setHeight] = useState(220);
  const titleId = useId();
  const bodyId = useId();

  const stepCallback = useRef(onStep);
  const closeCallback = useRef(onClose);
  useEffect(() => {
    stepCallback.current = onStep;
    closeCallback.current = onClose;
  });
  useEffect(() => {
    stepCallback.current(step);
    card.current?.focus();
  }, [step]);
  useLayoutEffect(() => {
    if (card.current?.offsetHeight) setHeight(card.current.offsetHeight);
  }, [index]);

  const next = () => (last ? onClose() : setIndex(index + 1));
  const prev = () => setIndex(Math.max(0, index - 1));

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') closeCallback.current();
      else if (e.key === 'ArrowRight') setIndex((i) => Math.min(list.length - 1, i + 1));
      else if (e.key === 'ArrowLeft') setIndex((i) => Math.max(0, i - 1));
      else if (e.key === 'Tab' && card.current) {
        // Fokus keyboard tetap di dalam kartu tutorial.
        const buttons = [...card.current.querySelectorAll<HTMLButtonElement>('button:enabled')];
        const at = buttons.indexOf(document.activeElement as HTMLButtonElement);
        const to = at < 0 ? 0 : (at + (e.shiftKey ? -1 : 1) + buttons.length) % buttons.length;
        e.preventDefault();
        buttons[to]?.focus();
      }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [list.length]);

  return createPortal(
    <div className="fixed inset-0 z-50">
      {box ? (
        <div
          aria-hidden="true"
          className="pointer-events-none absolute rounded-xl border-2 border-yellow transition-all duration-200"
          style={{
            top: box.top - 5,
            left: box.left - 5,
            width: box.width + 10,
            height: box.height + 10,
            boxShadow: '0 0 0 9999px rgb(10 21 40 / 0.65)',
          }}
        />
      ) : (
        <div aria-hidden="true" className="absolute inset-0 bg-navy-dark/65" />
      )}
      <div
        ref={card}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={bodyId}
        tabIndex={-1}
        style={cardPosition(box, height)}
        className="absolute w-[22.5rem] max-w-[calc(100vw-2rem)] rounded-2xl bg-surface p-5 shadow-(--shadow-pop) focus:outline-none"
      >
        <p className="text-xs font-medium text-slate-500">
          Tutorial · {index + 1} dari {list.length}
        </p>
        <h2 id={titleId} className="mt-1 text-base font-semibold text-ink">
          {step.title}
        </h2>
        <p id={bodyId} className="mt-2 text-sm text-slate-600">
          {step.body}
        </p>
        <div aria-hidden="true" className="mt-4 h-1 overflow-hidden rounded-full bg-slate-200">
          <div
            className="h-full rounded-full bg-yellow transition-all duration-200"
            style={{ width: `${((index + 1) / list.length) * 100}%` }}
          />
        </div>
        <div className="mt-4 flex items-center justify-between gap-2">
          {last ? (
            <span />
          ) : (
            <Button variant="subtle" size="sm" onClick={onClose}>
              Lewati
            </Button>
          )}
          <div className="flex gap-2">
            <Button variant="ghost" size="sm" disabled={index === 0} onClick={prev}>
              Sebelumnya
            </Button>
            <Button size="sm" onClick={next}>
              {last ? 'Selesai' : 'Lanjut'}
            </Button>
          </div>
        </div>
      </div>
    </div>,
    document.body,
  );
}
