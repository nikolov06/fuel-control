import { useEffect, useMemo, useState } from "react";
import { supabase } from "../lib/supabase";
import { CATEGORY_LABEL, POLICY_TYPE_LABEL } from "../lib/insuranceParser.ts";
import type { AssetCategory, PolicyType } from "../lib/insuranceParser.ts";
import { Notice, downloadXlsx, errText, fmt } from "../lib/ui";

// Падежи по месеци: месеците на годината по колони, групите (фирма, вид…) по редове.
// Клик на клетка показва вноските зад сумата.

type PayStatus = "paid" | "partial" | "overdue" | "due_soon" | "planned" | "cancelled";

interface Inst {
  id: number;
  policy_id: number;
  seq: number;
  due_date: string;
  amount: number;
  paid_amount: number | null;
  paid_date: string | null;
  remaining: number;
  pay_status: PayStatus;
  note: string | null;
  policy_no: string;
  company: string;
  policy_type: PolicyType;
  insurer: string | null;
  broker: string | null;
  category: AssetCategory | null;
  installments_count: number;
}

type GroupBy = "company" | "policy_type" | "category" | "insurer" | "broker";
type Measure = "amount" | "remaining" | "paid";

const GROUPS: { id: GroupBy; label: string }[] = [
  { id: "company", label: "Фирма" },
  { id: "policy_type", label: "Вид застраховка" },
  { id: "category", label: "Категория" },
  { id: "insurer", label: "Застраховател" },
  { id: "broker", label: "Посредник" },
];
const MEASURES: { id: Measure; label: string }[] = [
  { id: "amount", label: "Дължимо" },
  { id: "remaining", label: "Остава за плащане" },
  { id: "paid", label: "Платено" },
];
const MONTHS = ["яну", "фев", "мар", "апр", "май", "юни", "юли", "авг", "сеп", "окт", "ное", "дек"];

export const PAY_STATUS_LABEL: Record<PayStatus, string> = {
  paid: "платена", partial: "частично", overdue: "просрочена", due_soon: "до 30 дни", planned: "предстои", cancelled: "анулирана",
};

const fmtDate = (d: string | null) => (d ? d.split("-").reverse().join(".") : "");
const NONE = "—";

function groupValue(r: Inst, g: GroupBy): string {
  if (g === "policy_type") return POLICY_TYPE_LABEL[r.policy_type] ?? r.policy_type;
  if (g === "category") return r.category ? CATEGORY_LABEL[r.category] : NONE;
  return r[g] ?? NONE;
}
function measure(r: Inst, m: Measure): number {
  if (r.pay_status === "cancelled") return 0;
  if (m === "paid") return r.paid_amount ?? 0;
  if (m === "remaining") return Math.max(0, r.remaining);
  return r.amount;
}

/** Всички редове от изгледа (Supabase връща до 1000 на заявка) */
async function loadAll(): Promise<Inst[]> {
  const out: Inst[] = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await supabase
      .from("v_ins_installments")
      .select("id,policy_id,seq,due_date,amount,paid_amount,paid_date,remaining,pay_status,note,policy_no,company,policy_type,insurer,broker,category,installments_count")
      .order("due_date")
      .order("id")
      .range(from, from + 999);
    if (error) throw error;
    out.push(...((data ?? []) as Inst[]));
    if (!data || data.length < 1000) return out;
  }
}

export default function InsuranceDues() {
  const [rows, setRows] = useState<Inst[]>([]);
  const [err, setErr] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [year, setYear] = useState(new Date().getFullYear());
  const [groupBy, setGroupBy] = useState<GroupBy>("company");
  const [meas, setMeas] = useState<Measure>("amount");
  const [fCompany, setFCompany] = useState("");
  const [fType, setFType] = useState("");
  const [fCategory, setFCategory] = useState("");
  const [fInsurer, setFInsurer] = useState("");
  const [sel, setSel] = useState<{ group: string | null; month: number | null } | null>(null);

  useEffect(() => {
    loadAll().then(setRows).catch((e) => setErr(errText(e))).finally(() => setLoading(false));
  }, []);

  const opts = useMemo(() => {
    const u = (f: (r: Inst) => string | null) => [...new Set(rows.map(f).filter((x): x is string => !!x))].sort((a, b) => a.localeCompare(b, "bg"));
    return {
      years: [...new Set(rows.map((r) => +r.due_date.slice(0, 4)))].filter((y) => y >= 2020).sort(),
      companies: u((r) => r.company),
      insurers: u((r) => r.insurer),
    };
  }, [rows]);

  const filtered = useMemo(
    () => rows.filter((r) =>
      (!fCompany || r.company === fCompany) &&
      (!fType || r.policy_type === fType) &&
      (!fCategory || (r.category ?? "") === fCategory) &&
      (!fInsurer || r.insurer === fInsurer)),
    [rows, fCompany, fType, fCategory, fInsurer],
  );

  const inYear = useMemo(() => filtered.filter((r) => +r.due_date.slice(0, 4) === year), [filtered, year]);

  const pivot = useMemo(() => {
    const m = new Map<string, number[]>();
    for (const r of inYear) {
      const g = groupValue(r, groupBy);
      const arr = m.get(g) ?? Array(12).fill(0);
      arr[+r.due_date.slice(5, 7) - 1] += measure(r, meas);
      m.set(g, arr);
    }
    const lines = [...m].map(([g, v]) => ({ g, v, total: v.reduce((s, x) => s + x, 0) }))
      .filter((l) => l.total !== 0)
      .sort((a, b) => b.total - a.total);
    const colTotals = Array(12).fill(0) as number[];
    for (const l of lines) l.v.forEach((x, i) => (colTotals[i] += x));
    return { lines, colTotals, total: colTotals.reduce((s, x) => s + x, 0) };
  }, [inYear, groupBy, meas]);

  const kpi = useMemo(() => {
    const sum = (arr: Inst[], m: Measure) => arr.reduce((s, r) => s + measure(r, m), 0);
    const overdue = filtered.filter((r) => r.pay_status === "overdue" || (r.pay_status === "partial" && r.due_date < todayLocal()));
    const soon = filtered.filter((r) => r.pay_status === "due_soon");
    return {
      due: sum(inYear, "amount"), paid: sum(inYear, "paid"), left: sum(inYear, "remaining"),
      overdueN: overdue.length, overdue: sum(overdue, "remaining"),
      soonN: soon.length, soon: sum(soon, "remaining"),
    };
  }, [filtered, inYear]);

  const details = useMemo(() => {
    if (!sel) return [];
    return inYear.filter((r) =>
      (sel.group === null || groupValue(r, groupBy) === sel.group) &&
      (sel.month === null || +r.due_date.slice(5, 7) - 1 === sel.month));
  }, [sel, inYear, groupBy]);

  // сменен филтър → изчисти избраната клетка
  useEffect(() => setSel(null), [year, groupBy, fCompany, fType, fCategory, fInsurer]);

  const groupLabel = GROUPS.find((g) => g.id === groupBy)!.label;
  const measLabel = MEASURES.find((m) => m.id === meas)!.label;

  function exportPivot() {
    downloadXlsx(
      [
        ...pivot.lines.map((l) => ({
          [groupLabel]: l.g,
          ...Object.fromEntries(MONTHS.map((mn, i) => [mn, round2(l.v[i])])),
          "Общо": round2(l.total),
        })),
        { [groupLabel]: "ОБЩО", ...Object.fromEntries(MONTHS.map((mn, i) => [mn, round2(pivot.colTotals[i])])), "Общо": round2(pivot.total) },
      ],
      `${measLabel} ${year}`,
      `Застраховки_падежи_${year}.xlsx`,
    );
  }

  function exportDetails() {
    downloadXlsx(
      details.map((r) => ({
        "Падеж": fmtDate(r.due_date), "Фирма": r.company, "Вид": POLICY_TYPE_LABEL[r.policy_type],
        "Категория": r.category ? CATEGORY_LABEL[r.category] : "", "Полица №": r.policy_no,
        "Застраховател": r.insurer ?? "", "Посредник": r.broker ?? "", "Вноска": `${r.seq}/${r.installments_count}`,
        "Сума": r.amount, "Платено": r.paid_amount ?? "", "Дата на плащане": fmtDate(r.paid_date),
        "Статус": PAY_STATUS_LABEL[r.pay_status], "Бележка": r.note ?? "",
      })),
      "Вноски",
      `Застраховки_вноски_${year}.xlsx`,
    );
  }

  if (loading) return <p className="muted">Зареждане…</p>;
  if (err) return <Notice kind="err">{err}</Notice>;
  if (!rows.length) return <Notice kind="info">Няма вноски. Първо направи импорт от Excel.</Notice>;

  return (
    <div>
      <div className="toolbar">
        <label>Година
          <select value={year} onChange={(e) => setYear(+e.target.value)}>
            {opts.years.map((y) => <option key={y} value={y}>{y}</option>)}
          </select>
        </label>
        <label>Групирай по
          <select value={groupBy} onChange={(e) => setGroupBy(e.target.value as GroupBy)}>
            {GROUPS.map((g) => <option key={g.id} value={g.id}>{g.label}</option>)}
          </select>
        </label>
        <label>Покажи
          <select value={meas} onChange={(e) => setMeas(e.target.value as Measure)}>
            {MEASURES.map((m) => <option key={m.id} value={m.id}>{m.label}</option>)}
          </select>
        </label>
        <label>Фирма
          <select value={fCompany} onChange={(e) => setFCompany(e.target.value)}>
            <option value="">всички</option>
            {opts.companies.map((c) => <option key={c}>{c}</option>)}
          </select>
        </label>
        <label>Вид
          <select value={fType} onChange={(e) => setFType(e.target.value)}>
            <option value="">всички</option>
            {Object.entries(POLICY_TYPE_LABEL).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
          </select>
        </label>
        <label>Категория
          <select value={fCategory} onChange={(e) => setFCategory(e.target.value)}>
            <option value="">всички</option>
            {Object.entries(CATEGORY_LABEL).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
          </select>
        </label>
        <label>Застраховател
          <select value={fInsurer} onChange={(e) => setFInsurer(e.target.value)}>
            <option value="">всички</option>
            {opts.insurers.map((c) => <option key={c}>{c}</option>)}
          </select>
        </label>
        <button className="btn" onClick={exportPivot}>Свали в Excel</button>
      </div>

      <div className="stats">
        <div><b>{fmt(kpi.due)}</b><span>дължимо за {year}, EUR</span></div>
        <div><b>{fmt(kpi.paid)}</b><span>платено за {year}</span></div>
        <div><b>{fmt(kpi.left)}</b><span>остава за {year}</span></div>
        <div className={kpi.overdueN ? "stat-bad" : ""} style={{ cursor: "default" }}>
          <b>{fmt(kpi.overdue)}</b><span>просрочени ({kpi.overdueN} вноски)</span>
        </div>
        <div><b>{fmt(kpi.soon)}</b><span>до 30 дни ({kpi.soonN} вноски)</span></div>
      </div>

      <p className="muted small">{measLabel}, EUR. Клик на сума показва вноските зад нея.</p>
      <div className="table-wrap" style={{ maxHeight: "none" }}>
        <table className="grid compact">
          <thead>
            <tr>
              <th>{groupLabel}</th>
              {MONTHS.map((m) => <th key={m} className="num">{m}</th>)}
              <th className="num">Общо</th>
            </tr>
          </thead>
          <tbody>
            {pivot.lines.map((l) => (
              <tr key={l.g}>
                <td>{l.g}</td>
                {l.v.map((x, i) => (
                  <td key={i} className={`num${x ? " clickable" : " muted"}`}
                      style={cellStyle(sel, l.g, i)}
                      onClick={() => x && setSel({ group: l.g, month: i })}>
                    {x ? fmt(x, 0) : "·"}
                  </td>
                ))}
                <td className="num clickable" style={cellStyle(sel, l.g, null)} onClick={() => setSel({ group: l.g, month: null })}>
                  <b>{fmt(l.total, 0)}</b>
                </td>
              </tr>
            ))}
            <tr>
              <td><b>ОБЩО</b></td>
              {pivot.colTotals.map((x, i) => (
                <td key={i} className="num clickable" style={cellStyle(sel, null, i)} onClick={() => x && setSel({ group: null, month: i })}>
                  <b>{x ? fmt(x, 0) : "·"}</b>
                </td>
              ))}
              <td className="num"><b>{fmt(pivot.total, 0)}</b></td>
            </tr>
          </tbody>
        </table>
      </div>

      {sel && (
        <>
          <h3>
            Вноски: {sel.group ?? "всички"}, {sel.month === null ? `цялата ${year}` : `${MONTHS[sel.month]} ${year}`} ({details.length})
            {" "}<button className="btn small" onClick={exportDetails}>Свали в Excel</button>
            {" "}<button className="btn small" onClick={() => setSel(null)}>Затвори</button>
          </h3>
          <div className="table-wrap">
            <table className="grid compact">
              <thead>
                <tr>
                  <th>Падеж</th><th>Фирма</th><th>Вид</th><th>Категория</th><th>Полица №</th><th>Застраховател</th>
                  <th>Вноска</th><th className="num">Сума</th><th className="num">Платено</th><th>Статус</th><th>Бележка</th>
                </tr>
              </thead>
              <tbody>
                {details.map((r) => (
                  <tr key={r.id} className={r.pay_status === "cancelled" ? "dim" : ""}>
                    <td>{fmtDate(r.due_date)}</td>
                    <td>{r.company}</td>
                    <td>{POLICY_TYPE_LABEL[r.policy_type]}</td>
                    <td>{r.category ? CATEGORY_LABEL[r.category] : ""}</td>
                    <td className="mono small">{r.policy_no}</td>
                    <td>{r.insurer}</td>
                    <td>{r.seq}/{r.installments_count}</td>
                    <td className="num">{fmt(r.amount)}</td>
                    <td className="num">{fmt(r.paid_amount)}</td>
                    <td><span className={`pay pay-${r.pay_status}`}>{PAY_STATUS_LABEL[r.pay_status]}</span></td>
                    <td className="small muted">{r.note}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
    </div>
  );
}

function round2(n: number) {
  return Math.round(n * 100) / 100;
}

/** Днешната дата по местно време (не UTC) като YYYY-MM-DD */
export function todayLocal(): string {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function cellStyle(sel: { group: string | null; month: number | null } | null, group: string | null, month: number | null) {
  return sel && sel.group === group && sel.month === month ? { outline: "2px solid var(--accent)", outlineOffset: -2 } : undefined;
}
