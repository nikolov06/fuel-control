import { Fragment, useEffect, useMemo, useState } from "react";
import { supabase } from "../lib/supabase";
import { CATEGORY_LABEL, POLICY_TYPE_LABEL } from "../lib/insuranceParser.ts";
import type { AssetCategory, PolicyType } from "../lib/insuranceParser.ts";
import { Notice, downloadXlsx, errText, fmt } from "../lib/ui";
import { PAY_STATUS_LABEL, todayLocal } from "./InsuranceDues";
import PolicyForm from "./PolicyForm";

// Полици: таблица с филтър под всяка колона, сортиране с клик на заглавието,
// разгъване на полица (обекти + вноски) и експорт на филтрираното в Excel.

interface Policy {
  id: number;
  policy_no: string;
  company: string;
  policy_type: PolicyType;
  type_raw: string | null;
  insurer: string | null;
  broker: string | null;
  beneficiary: string | null;
  loan_ref: string | null;
  pledge_until: string | null;
  valid_from: string;
  valid_to: string;
  premium: number | null;
  installments_count: number;
  status: "active" | "terminated" | "not_renewed";
  note: string | null;
  category: AssetCategory | null;
  items_count: number;
  sum_insured: number | null;
  renewed: boolean;
  source_rows: number[] | null;
}

interface Item {
  policy_id: number;
  sum_insured: number | null;
  assets: { reg_no: string | null; name: string; asset_type: string | null; category: AssetCategory; status: string } | null;
}

interface Inst {
  id: number;
  seq: number;
  due_date: string;
  amount: number;
  paid_amount: number | null;
  paid_date: string | null;
  pay_status: keyof typeof PAY_STATUS_LABEL;
  note: string | null;
}

type Validity = "valid" | "expiring" | "expired" | "future";
const VALIDITY_LABEL: Record<Validity, string> = { valid: "валидна", expiring: "изтича до 60 дни", expired: "изтекла", future: "предстои" };
const STATUS_LABEL: Record<Policy["status"], string> = { active: "", terminated: "прекратена", not_renewed: "не се подновява" };
const ASSET_STATUS: Record<string, string> = { active: "", for_sale: "за продажба", sold: "продаден", scrapped: "бракуван" };

const fmtDate = (d: string | null) => (d ? d.split("-").reverse().join(".") : "");
function addDays(d: string, n: number) {
  const t = new Date(d + "T12:00:00");
  t.setDate(t.getDate() + n);
  return `${t.getFullYear()}-${String(t.getMonth() + 1).padStart(2, "0")}-${String(t.getDate()).padStart(2, "0")}`;
}

async function loadPaged<T>(build: (from: number, to: number) => PromiseLike<{ data: unknown[] | null; error: unknown }>): Promise<T[]> {
  const out: T[] = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await build(from, from + 999);
    if (error) throw error;
    out.push(...((data ?? []) as T[]));
    if (!data || data.length < 1000) return out;
  }
}

// ---------- Колони ----------
interface Row extends Policy {
  validity: Validity;
  regs: string;          // рег. № на обектите, за търсене и показване
  assetsText: string;    // вид / марка на обектите, за търсене
}

type ColKey = "company" | "policy_type" | "category" | "policy_no" | "insurer" | "broker" | "beneficiary" | "valid_from" | "valid_to"
  | "validity" | "premium" | "installments_count" | "items_count" | "regs" | "note";

interface Col {
  key: ColKey;
  label: string;
  filter: "select" | "text" | "none";
  num?: boolean;
  text: (r: Row) => string;           // за филтъра, сортирането и експорта
  sortVal?: (r: Row) => number | string;
}

const COLS: Col[] = [
  { key: "company", label: "Фирма", filter: "select", text: (r) => r.company },
  { key: "policy_type", label: "Вид", filter: "select", text: (r) => POLICY_TYPE_LABEL[r.policy_type] },
  { key: "category", label: "Категория", filter: "select", text: (r) => (r.category ? CATEGORY_LABEL[r.category] : "") },
  { key: "policy_no", label: "Полица №", filter: "text", text: (r) => r.policy_no },
  { key: "regs", label: "Обекти (рег. №)", filter: "text", text: (r) => r.regs },
  { key: "insurer", label: "Застраховател", filter: "select", text: (r) => r.insurer ?? "" },
  { key: "broker", label: "Посредник", filter: "select", text: (r) => r.broker ?? "" },
  { key: "beneficiary", label: "В полза на", filter: "select", text: (r) => r.beneficiary ?? "" },
  { key: "valid_from", label: "От", filter: "text", text: (r) => fmtDate(r.valid_from), sortVal: (r) => r.valid_from },
  { key: "valid_to", label: "До", filter: "text", text: (r) => fmtDate(r.valid_to), sortVal: (r) => r.valid_to },
  { key: "validity", label: "Валидност", filter: "select", text: (r) => [VALIDITY_LABEL[r.validity], STATUS_LABEL[r.status], r.renewed ? "подновена" : ""].filter(Boolean).join(", ") },
  { key: "premium", label: "Премия", filter: "none", num: true, text: (r) => fmt(r.premium), sortVal: (r) => r.premium ?? 0 },
  { key: "installments_count", label: "Вн.", filter: "select", num: true, text: (r) => String(r.installments_count), sortVal: (r) => r.installments_count },
  { key: "items_count", label: "Обекти", filter: "none", num: true, text: (r) => String(r.items_count), sortVal: (r) => r.items_count },
  { key: "note", label: "Бележка", filter: "text", text: (r) => r.note ?? "" },
];

const norm = (s: string) => s.toLowerCase().replace(/\s+/g, "");

export default function InsurancePolicies() {
  const [policies, setPolicies] = useState<Policy[]>([]);
  const [items, setItems] = useState<Item[]>([]);
  const [err, setErr] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [filters, setFilters] = useState<Partial<Record<ColKey, string>>>({});
  const [search, setSearch] = useState("");
  const [sort, setSort] = useState<{ key: ColKey; desc: boolean }>({ key: "valid_to", desc: true });
  const [open, setOpen] = useState<number | null>(null);
  const [inst, setInst] = useState<Record<number, Inst[]>>({});
  const [reload, setReload] = useState(0);
  const [form, setForm] = useState<{ mode: "new" | "edit" | "renew"; id: number | null } | null>(null);
  const [saved, setSaved] = useState<string | null>(null);

  useEffect(() => {
    Promise.all([
      loadPaged<Policy>((a, b) => supabase.from("v_ins_policies")
        .select("id,policy_no,company,policy_type,type_raw,insurer,broker,beneficiary,loan_ref,pledge_until,valid_from,valid_to,premium,installments_count,status,note,category,items_count,sum_insured,renewed,source_rows")
        .order("id").range(a, b)),
      loadPaged<Item>((a, b) => supabase.from("ins_policy_items")
        .select("policy_id,sum_insured,assets(reg_no,name,asset_type,category,status)")
        .order("id").range(a, b)),
    ])
      .then(([p, i]) => { setPolicies(p); setItems(i); })
      .catch((e) => setErr(errText(e)))
      .finally(() => setLoading(false));
  }, [reload]);

  const itemsByPolicy = useMemo(() => {
    const m = new Map<number, Item[]>();
    for (const i of items) m.set(i.policy_id, [...(m.get(i.policy_id) ?? []), i]);
    return m;
  }, [items]);

  const rows = useMemo<Row[]>(() => {
    const today = todayLocal();
    const soon = addDays(today, 60);
    return policies.map((p) => {
      const its = itemsByPolicy.get(p.id) ?? [];
      const validity: Validity = p.valid_from > today ? "future" : p.valid_to < today ? "expired" : p.valid_to <= soon ? "expiring" : "valid";
      return {
        ...p,
        validity,
        regs: its.map((i) => i.assets?.reg_no).filter(Boolean).join(", "),
        assetsText: its.map((i) => `${i.assets?.asset_type ?? ""} ${i.assets?.name ?? ""}`).join(" "),
      };
    });
  }, [policies, itemsByPolicy]);

  // стойности за падащите менюта (за „Валидност“ — отделните етикети)
  const options = useMemo(() => {
    const o: Partial<Record<ColKey, string[]>> = {};
    for (const c of COLS.filter((c) => c.filter === "select")) {
      const vals = c.key === "validity"
        ? [...Object.values(VALIDITY_LABEL), "прекратена", "не се подновява", "подновена"]
        : [...new Set(rows.map(c.text))];
      o[c.key] = vals.sort((a, b) => (c.num ? +a - +b : a.localeCompare(b, "bg")));
    }
    return o;
  }, [rows]);

  const filtered = useMemo(() => {
    const q = norm(search);
    const active = COLS.filter((c) => filters[c.key]);
    const out = rows.filter((r) => {
      if (q && !norm(`${r.policy_no} ${r.regs} ${r.assetsText} ${r.company} ${r.note ?? ""}`).includes(q)) return false;
      for (const c of active) {
        const f = filters[c.key]!;
        const v = c.text(r);
        if (c.filter === "select") {
          if (c.key === "validity" ? !v.split(", ").includes(f) : f === "(празно)" ? v !== "" : v !== f) return false;
        } else if (!norm(v).includes(norm(f))) return false;
      }
      return true;
    });
    const col = COLS.find((c) => c.key === sort.key)!;
    const val = col.sortVal ?? col.text;
    out.sort((a, b) => {
      const x = val(a), y = val(b);
      const d = typeof x === "number" && typeof y === "number" ? x - y : String(x).localeCompare(String(y), "bg");
      return sort.desc ? -d : d;
    });
    return out;
  }, [rows, filters, search, sort]);

  const totals = useMemo(() => ({
    premium: filtered.reduce((s, r) => s + (r.premium ?? 0), 0),
    items: filtered.reduce((s, r) => s + r.items_count, 0),
  }), [filtered]);

  async function toggle(id: number) {
    if (open === id) return setOpen(null);
    setOpen(id);
    if (!inst[id]) {
      const { data, error } = await supabase.from("v_ins_installments")
        .select("id,seq,due_date,amount,paid_amount,paid_date,pay_status,note").eq("policy_id", id).order("seq");
      if (error) return setErr(errText(error));
      setInst((m) => ({ ...m, [id]: (data ?? []) as Inst[] }));
    }
  }

  function setFilter(k: ColKey, v: string) {
    setFilters((f) => ({ ...f, [k]: v || undefined }));
  }

  function exportPolicies() {
    downloadXlsx(
      filtered.map((r) => ({
        "Фирма": r.company, "Вид": POLICY_TYPE_LABEL[r.policy_type], "Вид (от файла)": r.type_raw ?? "",
        "Категория": r.category ? CATEGORY_LABEL[r.category] : "", "Полица №": r.policy_no,
        "Застраховател": r.insurer ?? "", "Посредник": r.broker ?? "", "В полза на": r.beneficiary ?? "",
        "Кредит/лизинг": r.loan_ref ?? "", "Залог до": fmtDate(r.pledge_until),
        "От": fmtDate(r.valid_from), "До": fmtDate(r.valid_to), "Валидност": COLS.find((c) => c.key === "validity")!.text(r),
        "Премия, EUR": r.premium ?? "", "Вноски": r.installments_count, "Обекти": r.items_count,
        "Застр. сума": r.sum_insured ?? "", "Рег. №": r.regs, "Бележка": r.note ?? "",
        "Ред в Excel": (r.source_rows ?? []).join(", "),
      })),
      "Полици",
      `Застраховки_полици_${todayLocal()}.xlsx`,
    );
  }

  function exportItems() {
    const out: Record<string, unknown>[] = [];
    for (const r of filtered)
      for (const i of itemsByPolicy.get(r.id) ?? [])
        out.push({
          "Фирма": r.company, "Вид": POLICY_TYPE_LABEL[r.policy_type], "Полица №": r.policy_no,
          "От": fmtDate(r.valid_from), "До": fmtDate(r.valid_to), "Застраховател": r.insurer ?? "",
          "Рег. №": i.assets?.reg_no ?? "", "Вид актив": i.assets?.asset_type ?? "", "Марка/описание": i.assets?.name ?? "",
          "Категория": i.assets ? CATEGORY_LABEL[i.assets.category] : "", "Статус актив": ASSET_STATUS[i.assets?.status ?? ""] ?? "",
          "Застр. сума": i.sum_insured ?? "",
        });
    downloadXlsx(out, "Обекти", `Застраховки_обекти_${todayLocal()}.xlsx`);
  }

  if (loading) return <p className="muted">Зареждане…</p>;
  if (err) return <Notice kind="err">{err}</Notice>;

  const anyFilter = search || Object.values(filters).some(Boolean);

  return (
    <div>
      <div className="toolbar">
        <button className="btn primary" onClick={() => setForm({ mode: "new", id: null })}>+ Нова полица</button>
        <label>Търсене (полица, рег. №, марка, бележка)
          <input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="напр. CB1518KE или JOHN DEERE" style={{ minWidth: 280 }} />
        </label>
        <button className="btn" onClick={() => setFilter("validity", "валидна")}>Само валидни</button>
        <button className="btn" onClick={() => setFilter("validity", "изтича до 60 дни")}>Изтичат до 60 дни</button>
        {anyFilter && <button className="btn" onClick={() => { setFilters({}); setSearch(""); }}>Изчисти филтрите</button>}
        <button className="btn" onClick={exportPolicies}>Свали полиците</button>
        <button className="btn" onClick={exportItems}>Свали обектите</button>
      </div>

      {saved && <Notice kind="ok">{saved}</Notice>}
      {form && (
        <PolicyForm mode={form.mode} policyId={form.id} onClose={() => setForm(null)}
          onSaved={(id) => {
            setSaved(form.mode === "edit" ? "Полицата е записана." : form.mode === "renew" ? "Подновената полица е записана." : "Новата полица е записана.");
            setForm(null);
            setInst({});
            setOpen(id);
            setReload((n) => n + 1);
          }} />
      )}

      <div className="stats">
        <div><b>{filtered.length}</b><span>полици{anyFilter ? ` от ${rows.length}` : ""}</span></div>
        <div><b>{fmt(totals.premium)}</b><span>премии, EUR</span></div>
        <div><b>{totals.items}</b><span>обекта</span></div>
      </div>

      <div className="table-wrap">
        <table className="grid compact">
          <thead>
            <tr>
              {COLS.map((c) => (
                <th key={c.key} className={c.num ? "num" : ""} style={{ cursor: "pointer", whiteSpace: "nowrap" }}
                    onClick={() => setSort((s) => ({ key: c.key, desc: s.key === c.key ? !s.desc : false }))}>
                  {c.label}{sort.key === c.key ? (sort.desc ? " ▼" : " ▲") : ""}
                </th>
              ))}
            </tr>
            <tr>
              {COLS.map((c) => (
                <th key={c.key} style={{ padding: "3px 4px" }}>
                  {c.filter === "select" && (
                    <select value={filters[c.key] ?? ""} onChange={(e) => setFilter(c.key, e.target.value)} style={{ width: "100%", maxWidth: 170, fontSize: 12 }}>
                      <option value="">всички</option>
                      {options[c.key]!.map((o) => <option key={o} value={o || "(празно)"}>{o || "(празно)"}</option>)}
                    </select>
                  )}
                  {c.filter === "text" && (
                    <input value={filters[c.key] ?? ""} onChange={(e) => setFilter(c.key, e.target.value)} placeholder="съдържа…" style={{ width: "100%", minWidth: 70, fontSize: 12 }} />
                  )}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {filtered.slice(0, 1000).map((r) => (
              <Fragment key={r.id}>
                <tr className={r.validity === "expired" || r.status !== "active" ? "dim" : ""} onClick={() => toggle(r.id)} style={{ cursor: "pointer" }}>
                  {COLS.map((c) => (
                    <td key={c.key} className={c.num ? "num" : c.key === "policy_no" || c.key === "regs" ? "mono small" : c.key === "note" ? "small" : ""}
                        style={c.key === "regs" || c.key === "note" ? { maxWidth: 260, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" } : undefined}
                        title={c.key === "regs" || c.key === "note" ? c.text(r) : undefined}>
                      {c.key === "validity" ? <ValidityTag r={r} /> : c.text(r)}
                    </td>
                  ))}
                </tr>
                {open === r.id && (
                  <tr>
                    <td colSpan={COLS.length} style={{ background: "#fafbfc", padding: "10px 14px" }}>
                      <div className="toolbar" style={{ marginTop: 0 }}>
                        <button className="btn small" onClick={() => setForm({ mode: "edit", id: r.id })}>Редактирай / отбележи плащане</button>
                        {!r.renewed && <button className="btn small" onClick={() => setForm({ mode: "renew", id: r.id })}>Поднови за следваща година</button>}
                      </div>
                      <PolicyDetails p={r} items={itemsByPolicy.get(r.id) ?? []} inst={inst[r.id]} />
                    </td>
                  </tr>
                )}
              </Fragment>
            ))}
          </tbody>
        </table>
      </div>
      {filtered.length > 1000 && <p className="muted small">Показани са първите 1000. Стесни с филтрите; експортът е за всички {filtered.length}.</p>}
    </div>
  );
}

function ValidityTag({ r }: { r: Row }) {
  const cls = r.validity === "expiring" ? "pay pay-due_soon" : r.validity === "valid" ? "pay pay-paid" : r.validity === "future" ? "pay pay-planned" : "pay pay-cancelled";
  return (
    <>
      <span className={cls}>{VALIDITY_LABEL[r.validity]}</span>
      {r.status !== "active" && <span className="tag">{STATUS_LABEL[r.status]}</span>}
      {r.renewed && <span className="tag">подновена</span>}
    </>
  );
}

function PolicyDetails({ p, items, inst }: { p: Row; items: Item[]; inst: Inst[] | undefined }) {
  return (
    <div style={{ display: "flex", gap: 24, flexWrap: "wrap", alignItems: "flex-start" }}>
      <div>
        <p className="small" style={{ margin: "0 0 6px" }}>
          <b>{p.type_raw}</b>
          {p.beneficiary && <> · в полза на <b>{p.beneficiary}</b></>}
          {p.loan_ref && <> · {p.loan_ref}</>}
          {p.pledge_until && <> · залог до {fmtDate(p.pledge_until)}</>}
          {p.source_rows?.length ? <span className="muted"> · ред в Excel {p.source_rows.join(", ")}</span> : null}
        </p>
        <table className="grid compact" style={{ width: "auto" }}>
          <thead><tr><th>Рег. №</th><th>Вид</th><th>Марка / описание</th><th>Категория</th><th className="num">Застр. сума</th></tr></thead>
          <tbody>
            {items.map((i, k) => (
              <tr key={k}>
                <td className="mono">{i.assets?.reg_no}</td>
                <td>{i.assets?.asset_type}</td>
                <td>{i.assets?.name}{i.assets && ASSET_STATUS[i.assets.status] && <span className="tag">{ASSET_STATUS[i.assets.status]}</span>}</td>
                <td>{i.assets ? CATEGORY_LABEL[i.assets.category] : ""}</td>
                <td className="num">{fmt(i.sum_insured)}</td>
              </tr>
            ))}
            {!items.length && <tr><td colSpan={5} className="muted">Няма обекти</td></tr>}
          </tbody>
        </table>
      </div>
      <div>
        <p className="small" style={{ margin: "0 0 6px" }}><b>Вноски</b></p>
        {!inst ? <p className="muted small">Зареждане…</p> : (
          <table className="grid compact" style={{ width: "auto" }}>
            <thead><tr><th>№</th><th>Падеж</th><th className="num">Сума</th><th className="num">Платено</th><th>Статус</th><th>Бележка</th></tr></thead>
            <tbody>
              {inst.map((i) => (
                <tr key={i.id}>
                  <td>{i.seq}</td>
                  <td>{fmtDate(i.due_date)}</td>
                  <td className="num">{fmt(i.amount)}</td>
                  <td className="num">{fmt(i.paid_amount)}</td>
                  <td><span className={`pay pay-${i.pay_status}`}>{PAY_STATUS_LABEL[i.pay_status]}</span></td>
                  <td className="small muted">{i.note}</td>
                </tr>
              ))}
              {!inst.length && <tr><td colSpan={6} className="muted">Няма вноски</td></tr>}
            </tbody>
          </table>
        )}
      </div>
    </div>
  );
}
