import { useCallback, useEffect, useMemo, useState } from "react";

/**
 * Подредба и видимост на колоните на таблица, запазени в localStorage.
 *
 * - allKeys: всички колони в реда по подразбиране
 * - pinned: колони, които винаги са най-отпред (в този ред) и не могат да се скрият
 *
 * Нови колони, които ги няма в запазената настройка, се добавят в края (видими).
 */
export interface ColumnLayout {
  /** Всички колони в текущия ред (вкл. скритите) */
  order: string[];
  /** Само видимите колони в текущия ред */
  visible: string[];
  isHidden: (key: string) => boolean;
  isPinned: (key: string) => boolean;
  toggle: (key: string) => void;
  /** Премества с delta позиции (-1 нагоре, +1 надолу) */
  move: (key: string, delta: number) => void;
  /** Премества key преди (или след) target */
  moveTo: (key: string, target: string, after?: boolean) => void;
  showAll: () => void;
  reset: () => void;
  /** true, ако подредбата/видимостта се различава от тази по подразбиране */
  customized: boolean;
}

interface Saved {
  order: string[];
  hidden: string[];
}

function readSaved(storageKey: string): Saved | null {
  try {
    const raw = localStorage.getItem(storageKey);
    if (!raw) return null;
    const v = JSON.parse(raw) as Partial<Saved>;
    return {
      order: Array.isArray(v.order) ? v.order.filter((x): x is string => typeof x === "string") : [],
      hidden: Array.isArray(v.hidden) ? v.hidden.filter((x): x is string => typeof x === "string") : [],
    };
  } catch {
    return null;
  }
}

/** Привежда реда към валидно състояние: само познати колони, без повторения, pinned отпред, новите в края */
function normalizeOrder(order: string[], allKeys: string[], pinned: string[]): string[] {
  const known = new Set(allKeys);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const k of [...pinned, ...order, ...allKeys]) {
    if (!known.has(k) || seen.has(k)) continue;
    seen.add(k);
    out.push(k);
  }
  return out;
}

export function useColumnLayout(storageKey: string, allKeys: string[], pinned: string[] = []): ColumnLayout {
  const allSig = allKeys.join("\u0001");
  const pinSig = pinned.join("\u0001");

  const [state, setState] = useState<Saved>(() => {
    const s = readSaved(storageKey);
    return { order: s?.order ?? allKeys, hidden: s?.hidden ?? [] };
  });

  // Винаги работим с нормализиран ред (ако колоните се променят между версиите)
  const order = useMemo(() => normalizeOrder(state.order, allKeys, pinned), [state.order, allSig, pinSig]);
  const hidden = useMemo(
    () => new Set(state.hidden.filter((k) => allKeys.includes(k) && !pinned.includes(k))),
    [state.hidden, allSig, pinSig],
  );

  useEffect(() => {
    try {
      localStorage.setItem(storageKey, JSON.stringify({ order, hidden: [...hidden] }));
    } catch {
      /* localStorage недостъпен (частен режим и т.н.) */
    }
  }, [storageKey, order, hidden]);

  const isPinned = useCallback((k: string) => pinned.includes(k), [pinSig]);
  const isHidden = useCallback((k: string) => hidden.has(k), [hidden]);

  const setOrder = (next: string[]) => setState((s) => ({ ...s, order: normalizeOrder(next, allKeys, pinned) }));

  const toggle = (k: string) => {
    if (pinned.includes(k)) return;
    setState((s) => ({ ...s, hidden: hidden.has(k) ? [...hidden].filter((x) => x !== k) : [...hidden, k] }));
  };

  const move = (k: string, delta: number) => {
    if (pinned.includes(k)) return;
    const i = order.indexOf(k);
    const j = i + delta;
    if (i < 0 || j < pinned.length || j >= order.length) return;
    const next = [...order];
    next.splice(i, 1);
    next.splice(j, 0, k);
    setOrder(next);
  };

  const moveTo = (k: string, target: string, after = false) => {
    if (k === target || pinned.includes(k)) return;
    const next = order.filter((x) => x !== k);
    let j = next.indexOf(target);
    if (j < 0) return;
    if (after) j += 1;
    next.splice(Math.max(j, pinned.length), 0, k);
    setOrder(next);
  };

  const showAll = () => setState((s) => ({ ...s, hidden: [] }));
  const reset = () => setState({ order: allKeys, hidden: [] });

  const visible = useMemo(() => order.filter((k) => !hidden.has(k)), [order, hidden]);
  const defaultOrder = normalizeOrder(allKeys, allKeys, pinned);
  const customized = hidden.size > 0 || order.some((k, i) => k !== defaultOrder[i]);

  return { order, visible, isHidden, isPinned, toggle, move, moveTo, showAll, reset, customized };
}
