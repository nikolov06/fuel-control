import { useEffect, useMemo, useState } from "react";
import { supabase } from "../lib/supabase";
import { Notice, errText, fmt, prevMonth, downloadXlsx, toNum } from "../lib/ui";

type Row = Record<string, string | number | null>;

const NUM_COLS: [string, number][] = [
  ["Км", 0], ["Гориво начало (л)", 1], ["Заредено (л)", 2], ["Гориво край (л)", 1], ["Изразходвано (л)", 2],
  ["л/100 км", 2], ["Норма л/100км", 2], ["Откл. от норма %", 1], ["CAN разход (л)", 1], ["Стойност зареждания", 2],
];

const TEXT_COLS = ["Фирма", "Рег. номер", "Водач", "Марка", "Модел", "Бележки"];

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

  useEffect(() => {
    setLoading(true);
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
          }
          return out;
        }),
      );
    });
  }, [month]);

  const companies = useMemo(() => [...new Set(rows.map((r) => r["Фирма"] as string | null))], [rows]);

  const shown = useMemo(
    () =>
      rows
        .filter((r) => (company === "" ? r["Фирма"] !== null : company === "—" ? r["Фирма"] === null : r["Фирма"] === company))
        .filter((r) => !onlyFlags || r["Бележки"])
        .filter((r) =>
          Object.entries(filters).every(([k, q]) => {
            if (!q.trim()) return true;
            if (TEXT_COLS.includes(k)) return matchText(r[k], q);
            const d = NUM_COLS.find(([c]) => c === k)?.[1] ?? 2;
            return matchNum(r[k], q, d);
          }),
        )
        .sort((a, b) => String(a["Фирма"] ?? "яя").localeCompare(String(b["Фирма"] ?? "яя")) || String(a["Рег. номер"]).localeCompare(String(b["Рег. номер"]))),
    [rows, company, onlyFlags, filters],
  );

  const activeFilters = Object.values(filters).filter((q) => q.trim()).length;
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
        {activeFilters > 0 && (
          <button className="btn" onClick={() => setFilters({})}>
            Изчисти филтрите ({activeFilters})
          </button>
        )}
        <span className="spacer" />
        <button className="btn" onClick={() => downloadXlsx(shown, month, `spravka_${month}.xlsx`)} disabled={!shown.length}>
          Excel
        </button>
      </div>
      <div className="stats">
        <div><b>{shown.length}</b><span>машини</span></div>
        <div><b>{fmt(tot("Км"), 0)}</b><span>км</span></div>
        <div><b>{fmt(tot("Заредено (л)"))} л</b><span>заредено</span></div>
        <div><b>{fmt(tot("Стойност зареждания"))}</b><span>стойност</span></div>
      </div>
      <Notice kind="info">
        Това е справката по GPS данните. Разпределението за счетоводството (Кол-во / За изписване / Остатък) идва след като изберете начин на изписване.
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
                <th>Фирма</th><th>Рег. номер</th><th>Водач</th><th>Марка</th><th>Модел</th>
                {NUM_COLS.map(([k]) => (
                  <th key={k} className="num">{k}</th>
                ))}
                <th>Бележки</th>
              </tr>
              <tr className="filter-row">
                {filterCell("Фирма")}
                {filterCell("Рег. номер")}
                {filterCell("Водач")}
                {filterCell("Марка")}
                {filterCell("Модел")}
                {NUM_COLS.map(([k]) => filterCell(k, true))}
                {filterCell("Бележки")}
              </tr>
            </thead>
            <tbody>
              {shown.map((r) => (
                <tr key={String(r["Рег. номер"])} className={r["Бележки"] ? "row-warn" : ""}>
                  <td className="nowrap">{r["Фирма"]}</td>
                  <td className="mono strong">{r["Рег. номер"]}</td>
                  <td className="nowrap">{r["Водач"]}</td>
                  <td className="nowrap">{r["Марка"]}</td>
                  <td className="nowrap">{r["Модел"]}</td>
                  {NUM_COLS.map(([k, d]) => (
                    <td key={k} className="num">{fmt(r[k], d)}</td>
                  ))}
                  <td className="small notes">{r["Бележки"]}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
