import { useEffect, useMemo, useRef, useState } from "react";
import type { DragEvent } from "react";
import { supabase } from "../lib/supabase";
import { Notice, errText, fmt, prevMonth, downloadXlsx, toNum } from "../lib/ui";
import { useColumnLayout } from "../lib/useColumnLayout";

type Row = Record<string, string | number | null>;

const NUM_COLS: [string, number][] = [
  ["Км", 0], ["Гориво начало (л)", 1], ["Заредено (л)", 2], ["Изразходвано (л)", 2], ["Гориво край (л)", 1], ["Гориво край GPS (л)", 1], ["Разлика GPS − край (л)", 1],
  ["л/100 км", 2], ["Норма л/100км", 2], ["Откл. от норма л/100км", 2], ["Откл. от норма %", 1], ["CAN разход (л)", 1], ["Стойност зареждания", 2],
];

const TEXT_COLS = ["Фирма", "Рег. номер", "Водач", "Марка", "Модел", "Изразходвано по", "Бележки"];

/** Всички колони на таблицата в реда по подразбиране */
const ALL_COLS = ["Рег. номер", "Водач", "Марка", "Модел", "Фирма", ...NUM_COLS.map(([k]) => k), "Изразходвано по", "Бележки"];
const PINNED = ["Рег. номер"];
const LAYOUT_KEY = "monthly-report-columns-v1";
const DIGITS = new Map(NUM_COLS);

/** Колони, които се коригират на ръка за месеца (сверка със счетоводството): колона -> поле в monthly_overrides и флаг от изгледа */
type OvrField = "opening_liters" | "used_liters" | "norm_l_100km";
const OVR_FIELDS: OvrField[] = ["opening_liters", "used_liters", "norm_l_100km"];
const EDITABLE: Record<string, { field: OvrField; flag: string }> = {
  "Гориво начало (л)": { field: "opening_liters", flag: "_ръчно_начало" },
  "Изразходвано (л)": { field: "used_liters", flag: "_ръчно_изразходвано" },
  "Норма л/100км": { field: "norm_l_100km", flag: "_ръчна_норма" },
};

/** Служебните колони от изгледа (флаговете за ръчна корекция) не се показват и не се изнасят */
const publicRow = (r: Row): Row => Object.fromEntries(Object.entries(r).filter(([k]) => !k.startsWith("_")));

/** Клетка с число, което се редактира с клик: Enter/излизане записва, Esc отказва, празно връща изчисленото */
function EditableNum({ value, digits, edited, onSave }: {
  value: string | number | null; digits: number; edited: boolean; onSave: (v: number | null) => Promise<void>;
}) {
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const start = () => {
    setText(value === null || value === undefined ? "" : String(value).replace(".", ","));
    setEditing(true);
  };
  async function commit() {
    const t = text.trim();
    const n = t === "" ? null : toNum(t);
    if (t !== "" && n === null) return; // невалидно число: остава в режим на редакция
    setBusy(true);
    try {
      await onSave(n);
      setEditing(false);
    } finally {
      setBusy(false);
    }
  }
  if (editing)
    return (
      <input
        className="num cell-edit"
        autoFocus
        disabled={busy}
        value={text}
        onChange={(e) => setText(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === "Enter") commit();
          if (e.key === "Escape") setEditing(false);
        }}
      />
    );
  return (
    <span
      className={`cell-editable${edited ? " edited" : ""}`}
      title={edited ? "Въведено на ръка. Изтрий стойността, за да се върне изчисленото." : "Кликни, за да коригираш за този месец"}
      onClick={start}
    >
      {fmt(value, digits) || "—"}
    </span>
  );
}

const CELL_CLASS: Record<string, string> = {
  "Рег. номер": "mono strong",
  Водач: "nowrap",
  Марка: "nowrap",
  Модел: "nowrap",
  Фирма: "nowrap",
  Бележки: "small notes",
};

/** Без значение от главни/малки букви и интервали */
const normText = (v: unknown) => String(v ?? "").toLowerCase().replace(/\s+/g, "");
/** Число като текст: без интервали (вкл. неразделими), запетая -> точка */
const normNum = (v: string) => v.replace(/[\s\u00a0\u202f]+/g, "").replace(",", ".");

function matchText(v: unknown, q: string): boolean {
  return normText(v).includes(normText(q));
}

function matchNum(v: unknown, q: string, digits: number): boolean {
  const t = q.trim();
  const m = t.match(/^(>=|<=|>|<|=)\s*(.+)$/);
  if (m) {
    const target = toNum(m[2]);
    if (target === null) return true; // недовършен израз (напр. само ">") -> не филтрира
    if (v === null || v === undefined || v === "") return false;
    const n = Number(v);
    if (Number.isNaN(n)) return false;
    switch (m[1]) {
      case ">": return n > target;
      case "<": return n < target;
      case ">=": return n >= target;
      case "<=": return n <= target;
      default: return n === target;
    }
  }
  if (v === null || v === undefined || v === "") return false;
  const needle = normNum(t);
  return normNum(String(v)).includes(needle) || normNum(fmt(v as number, digits)).includes(needle);
}

export default function MonthlyReport() {
  const [month, setMonth] = useState(prevMonth());
  const [rows, setRows] = useState<Row[]>([]);
  const [company, setCompany] = useState("");
  const [onlyFlags, setOnlyFlags] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [filters, setFilters] = useState<Record<string, string>>({});
  const [exportAll, setExportAll] = useState(false);
  const [panelOpen, setPanelOpen] = useState(false);
  const [drag, setDrag] = useState<string | null>(null);
  const [over, setOver] = useState<{ key: string; after: boolean } | null>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const cols = useColumnLayout(LAYOUT_KEY, ALL_COLS, PINNED);

  // Затваряне на панела при клик извън него
  useEffect(() => {
    if (!panelOpen) return;
    const onDown = (e: MouseEvent) => {
      if (panelRef.current && !panelRef.current.contains(e.target as Node)) setPanelOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [panelOpen]);

  const [reload, setReload] = useState(0);

  async function saveOverride(plate: string, field: OvrField, value: number | null) {
    const { data: cur, error: e1 } = await supabase
      .from("monthly_overrides").select(OVR_FIELDS.join(",")).eq("month", month).eq("plate", plate).maybeSingle();
    if (e1) { setErr(errText(e1)); throw e1; }
    const old = (cur ?? {}) as Partial<Record<OvrField, number | null>>;
    const next = { ...Object.fromEntries(OVR_FIELDS.map((f) => [f, old[f] ?? null])), [field]: value } as Record<OvrField, number | null>;
    const { error } =
      OVR_FIELDS.every((f) => next[f] === null)
        ? await supabase.from("monthly_overrides").delete().eq("month", month).eq("plate", plate)
        : await supabase.from("monthly_overrides").upsert({ month, plate, ...next, updated_at: new Date().toISOString() });
    if (error) { setErr(errText(error)); throw error; }
    setReload((x) => x + 1);
  }

  useEffect(() => {
    if (reload === 0) setLoading(true);
    Promise.all([
      supabase.from("v_monthly_fuel").select("*").eq("Месец", month),
      supabase.from("vehicles").select("plate,driver,brand,model_name"),
    ]).then(([{ data, error }, v]) => {
      setLoading(false);
      if (error) return setErr(errText(error));
      if (v.error) return setErr(errText(v.error));
      setErr(null);
      type VehRow = { plate: string; driver: string | null; brand: string | null; model_name: string | null };
      const veh = new Map(((v.data ?? []) as VehRow[]).map((x) => [x.plate, x]));
      // „Водач“, „Марка“, „Модел“ веднага след „Рег. номер“ (редът на ключовете определя и колоните в Excel)
      setRows(
        ((data ?? []) as Row[]).map((r) => {
          const out: Row = {};
          for (const [k, val] of Object.entries(r)) {
            out[k] = val;
            if (k === "Рег. номер") {
              const x = veh.get(String(val));
              out["Водач"] = x?.driver ?? null;
              out["Марка"] = x?.brand ?? null;
              out["Модел"] = x?.model_name ?? null;
            }
            // Разлика между реалното ниво по GPS и остатъка по формулата
            if (k === "Гориво край GPS (л)") {
              const gps = val === null ? null : Number(val);
              const end = r["Гориво край (л)"] === null ? null : Number(r["Гориво край (л)"]);
              out["Разлика GPS − край (л)"] = gps !== null && end !== null ? Math.round((gps - end) * 10) / 10 : null;
            }
          }
          return out;
        }),
      );
    });
  }, [month, reload]);

  const companies = useMemo(() => [...new Set(rows.map((r) => r["Фирма"] as string | null))], [rows]);

  const shown = useMemo(
    () =>
      rows
        .filter((r) => (company === "" ? r["Фирма"] !== null : company === "—" ? r["Фирма"] === null : r["Фирма"] === company))
        .filter((r) => !onlyFlags || r["Бележки"])
        .filter((r) =>
          Object.entries(filters).every(([k, q]) => {
            if (!q.trim() || cols.isHidden(k)) return true; // филтър на скрита колона не се прилага
            if (TEXT_COLS.includes(k)) return matchText(r[k], q);
            const d = NUM_COLS.find(([c]) => c === k)?.[1] ?? 2;
            return matchNum(r[k], q, d);
          }),
        )
        .sort((a, b) => String(a["Фирма"] ?? "яя").localeCompare(String(b["Фирма"] ?? "яя")) || String(a["Рег. номер"]).localeCompare(String(b["Рег. номер"]))),
    [rows, company, onlyFlags, filters, cols.isHidden],
  );

  const activeFilters = Object.entries(filters).filter(([k, q]) => q.trim() && !cols.isHidden(k)).length;
  const setFilter = (k: string, v: string) => setFilters((p) => ({ ...p, [k]: v }));
  const filterCell = (k: string, num = false) => (
    <th key={k} className={num ? "num" : undefined}>
      <input
        className={`col-filter${filters[k]?.trim() ? " active" : ""}`}
        value={filters[k] ?? ""}
        placeholder="🔍"
        title={num ? "Напр. >100, <0, >=5, <=5, =0 или част от числото" : "Търсене по част от текста"}
        onChange={(e) => setFilter(k, e.target.value)}
      />
    </th>
  );

  const tot = (k: string) => shown.reduce((a, r) => a + (Number(r[k]) || 0), 0);

  function exportXlsx() {
    // „всички колони“ -> целите редове в оригиналния ред; иначе само видимите в текущата подредба
    const data = exportAll
      ? shown.map(publicRow)
      : shown.map((r) => Object.fromEntries(cols.visible.map((k) => [k, r[k] ?? null])));
    downloadXlsx(data, month, `spravka_${month}.xlsx`);
  }

  // --- Влачене (общо за панела и заглавията) ---
  const dragProps = (k: string, mode: "panel" | "head") => {
    if (cols.isPinned(k)) {
      return {
        onDragOver: (e: DragEvent) => { if (drag) e.preventDefault(); },
        onDrop: (e: DragEvent) => { e.preventDefault(); endDrag(); },
      };
    }
    return {
      draggable: true,
      onDragStart: (e: DragEvent) => {
        setDrag(k);
        e.dataTransfer.effectAllowed = "move";
        e.dataTransfer.setData("text/plain", k);
      },
      onDragOver: (e: DragEvent) => {
        if (!drag) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = "move";
        // В панела: горна/долна половина на реда -> преди/след; в таблицата: винаги преди
        let after = false;
        if (mode === "panel") {
          const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
          after = e.clientY > r.top + r.height / 2;
        }
        if (over?.key !== k || over.after !== after) setOver({ key: k, after });
      },
      onDrop: (e: DragEvent) => {
        e.preventDefault();
        if (drag && drag !== k) cols.moveTo(drag, k, over?.key === k && over.after);
        endDrag();
      },
      onDragEnd: endDrag,
    };
  };
  function endDrag() {
    setDrag(null);
    setOver(null);
  }
  const dragClass = (k: string) =>
    [drag === k ? "dragging" : "", over?.key === k && drag !== k ? (over.after ? "drop-after" : "drop-before") : ""].join(" ").trim();

  return (
    <div>
      <div className="page-head">
        <h2>Месечна справка</h2>
        <span className="muted">км и гориво по GPS + зареждания</span>
      </div>
      <div className="toolbar">
        <input type="month" value={month} onChange={(e) => setMonth(e.target.value)} />
        <select value={company} onChange={(e) => setCompany(e.target.value)}>
          <option value="">Всички фирми (без техниката)</option>
          {companies.filter((c): c is string => !!c).sort().map((c) => (
            <option key={c}>{c}</option>
          ))}
          <option value="—">Без фирма (камиони, техника)</option>
        </select>
        <label className="check">
          <input type="checkbox" checked={onlyFlags} onChange={(e) => setOnlyFlags(e.target.checked)} /> само с бележки
        </label>
        <div className="col-menu" ref={panelRef}>
          <button className={`btn${cols.customized ? " active" : ""}`} onClick={() => setPanelOpen((o) => !o)}>
            ⚙ Колони{cols.customized ? ` (${cols.visible.length}/${cols.order.length})` : ""}
          </button>
          {panelOpen && (
            <div className="col-panel">
              <div className="col-panel-head">
                <b>Колони</b>
                <span className="muted small">влачи или ползвай ↑ ↓</span>
              </div>
              <ul>
                {cols.order.map((k, i) => {
                  const pinned = cols.isPinned(k);
                  return (
                    <li key={k} className={`${pinned ? "pinned " : ""}${dragClass(k)}`} {...dragProps(k, "panel")}>
                      <span className="grip" aria-hidden>{pinned ? "📌" : "⋮⋮"}</span>
                      <label className="check">
                        <input type="checkbox" checked={!cols.isHidden(k)} disabled={pinned} onChange={() => cols.toggle(k)} />
                        {k}
                      </label>
                      <span className="arrows">
                        <button className="btn small" disabled={pinned || i <= PINNED.length} onClick={() => cols.move(k, -1)} title="Нагоре">↑</button>
                        <button className="btn small" disabled={pinned || i === cols.order.length - 1} onClick={() => cols.move(k, 1)} title="Надолу">↓</button>
                      </span>
                    </li>
                  );
                })}
              </ul>
              <div className="col-panel-foot">
                <button className="btn small" onClick={cols.showAll}>Покажи всички</button>
                <button className="btn small" onClick={cols.reset}>По подразбиране</button>
              </div>
            </div>
          )}
        </div>
        {activeFilters > 0 && (
          <button className="btn" onClick={() => setFilters({})}>
            Изчисти филтрите ({activeFilters})
          </button>
        )}
        <span className="spacer" />
        <label className="check" title="Експорт на всички колони в оригиналния ред, без значение от настройката">
          <input type="checkbox" checked={exportAll} onChange={(e) => setExportAll(e.target.checked)} /> всички колони
        </label>
        <button className="btn" onClick={exportXlsx} disabled={!shown.length}>
          Excel
        </button>
      </div>
      <div className="stats">
        <div><b>{shown.length}</b><span>машини</span></div>
        <div><b>{fmt(tot("Км"), 0)}</b><span>км</span></div>
        <div><b>{fmt(tot("Заредено (л)"))} л</b><span>заредено</span></div>
        <div><b>{fmt(tot("Стойност зареждания"))}</b><span>стойност</span></div>
        {shown.some((r) => r["Разлика GPS − край (л)"] !== null) && (
          <div title="Сума от разликите между нивото по GPS и коригирания край (остатъка на счетоводството)">
            <b>{fmt(tot("Разлика GPS − край (л)"), 1)} л</b><span>GPS − край</span>
          </div>
        )}
      </div>
      <Notice kind="info">
        Това е справката по GPS данните. Гориво край = начало + заредено − изразходвано. Изразходвано е по CAN брояча, ако го има, иначе по пътния лист или км × норма
        („Изразходвано по“). Началото е краят на предходния месец. С клик се коригират за месеца „Гориво начало“, „Изразходвано“ и „Норма“;
        коригираните клетки са оцветени, а празна стойност връща изчисленото.
      </Notice>
      {err && <Notice kind="err">{err}</Notice>}
      {loading ? (
        <p className="muted">Зареждане…</p>
      ) : !rows.length ? (
        <p className="muted">Няма данни за {month}. Трябват снимки от Нетера към края на този и на предходния месец.</p>
      ) : (
        <div className="table-wrap">
          <table className="grid compact">
            <thead>
              <tr>
                {cols.visible.map((k) => (
                  <th
                    key={k}
                    className={`${DIGITS.has(k) ? "num " : ""}${cols.isPinned(k) ? "" : "col-drag "}${dragClass(k)}`}
                    title={cols.isPinned(k) ? undefined : "Влачи, за да преместиш колоната"}
                    {...dragProps(k, "head")}
                  >
                    {k}
                  </th>
                ))}
              </tr>
              <tr className="filter-row">
                {cols.visible.map((k) => filterCell(k, DIGITS.has(k)))}
              </tr>
            </thead>
            <tbody>
              {shown.map((r) => (
                <tr key={String(r["Рег. номер"])} className={r["Бележки"] ? "row-warn" : ""}>
                  {cols.visible.map((k) =>
                    EDITABLE[k] ? (
                      <td key={k} className="num">
                        <EditableNum
                          value={r[k]}
                          digits={DIGITS.get(k) ?? 2}
                          edited={!!r[EDITABLE[k].flag]}
                          onSave={(v) => saveOverride(String(r["Рег. номер"]), EDITABLE[k].field, v)}
                        />
                      </td>
                    ) : DIGITS.has(k) ? (
                      <td key={k} className="num">{fmt(r[k], DIGITS.get(k))}</td>
                    ) : (
                      <td key={k} className={CELL_CLASS[k]}>{r[k]}</td>
                    ),
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
