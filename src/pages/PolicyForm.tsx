import { useEffect, useMemo, useState } from "react";
import { supabase } from "../lib/supabase";
import { CATEGORY_LABEL, POLICY_TYPE_LABEL } from "../lib/insuranceParser.ts";
import type { AssetCategory, PolicyType } from "../lib/insuranceParser.ts";
import { Notice, errText, fmt, toNum } from "../lib/ui";
import { CHATGPT_PROMPT, parsePolicyText } from "../lib/policyText.ts";
import type { TextPolicy } from "../lib/policyText.ts";
import { cleanCompany } from "../lib/insuranceParser.ts";

// Формуляр за нова полица, редакция или подновяване.
// Обектите се избират от активите (търсене по рег. № / марка) или се създава нов актив на място.
// Вноските се разпределят по равно с един бутон и после може да се коригират.

export interface PolicyDraft {
  id: number | null;
  policy_no: string;
  company: string;
  policy_type: PolicyType;
  type_raw: string;
  insurer: string;
  broker: string;
  beneficiary: string;
  loan_ref: string;
  pledge_until: string;
  valid_from: string;
  valid_to: string;
  premium: string; // обща дължима сума С данъка (това се плаща по вноските)
  premium_tax: string; // в т.ч. данък
  status: "active" | "terminated" | "not_renewed";
  note: string;
  renewal_of: number | null;
}

interface Asset {
  id: number;
  reg_no: string | null;
  name: string;
  asset_type: string | null;
  category: AssetCategory;
  company: string | null;
  status: string;
}

interface ItemRow { asset: Asset; sum_insured: string }

interface InstRow {
  due_date: string;
  amount: string;
  paid_amount: string;
  paid_date: string;
  paid_source: string | null;
  debit_note: string;
  cancelled: boolean;
  note: string;
}

export const emptyDraft = (): PolicyDraft => ({
  id: null, policy_no: "", company: "", policy_type: "mtpl", type_raw: "", insurer: "", broker: "", beneficiary: "",
  loan_ref: "", pledge_until: "", valid_from: "", valid_to: "", premium: "", premium_tax: "", status: "active", note: "", renewal_of: null,
});

const pad = (n: number) => String(n).padStart(2, "0");
function addMonths(d: string, m: number) {
  const [y, mo, day] = d.split("-").map(Number);
  const t = new Date(y, mo - 1 + m, 1);
  const last = new Date(t.getFullYear(), t.getMonth() + 1, 0).getDate();
  return `${t.getFullYear()}-${pad(t.getMonth() + 1)}-${pad(Math.min(day, last))}`;
}
function addDays(d: string, n: number) {
  const t = new Date(d + "T12:00:00");
  t.setDate(t.getDate() + n);
  return `${t.getFullYear()}-${pad(t.getMonth() + 1)}-${pad(t.getDate())}`;
}
const yearEnd = (from: string) => addDays(addMonths(from, 12), -1);
const n2 = (v: number) => (Math.round(v * 100) / 100).toFixed(2);
const normReg = (s: string) => s.toUpperCase().replace(/[АВЕКМНОРСТУХ]/g, (c) => ({ А: "A", В: "B", Е: "E", К: "K", М: "M", Н: "H", О: "O", Р: "P", С: "C", Т: "T", У: "Y", Х: "X" })[c] ?? c).replace(/[\s\-.]/g, "");

async function loadAssets(): Promise<Asset[]> {
  const out: Asset[] = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await supabase.from("assets").select("id,reg_no,name,asset_type,category,company,status").order("id").range(from, from + 999);
    if (error) throw error;
    out.push(...((data ?? []) as Asset[]));
    if (!data || data.length < 1000) return out;
  }
}

export default function PolicyForm({ mode, policyId, initial, onClose, onSaved }: {
  mode: "new" | "edit" | "renew";
  policyId: number | null;          // за edit/renew: полицата, от която се зарежда
  initial?: Partial<PolicyDraft>;
  onClose: () => void;
  onSaved: (id: number) => void;
}) {
  const [d, setD] = useState<PolicyDraft>({ ...emptyDraft(), ...initial });
  const [items, setItems] = useState<ItemRow[]>([]);
  const [inst, setInst] = useState<InstRow[]>([]);
  const [count, setCount] = useState(1);
  const [assets, setAssets] = useState<Asset[]>([]);
  const [lists, setLists] = useState<{ insurer: string[]; broker: string[]; beneficiary: string[]; company: string[] }>({ insurer: [], broker: [], beneficiary: [], company: [] });
  const [q, setQ] = useState("");
  const [newAsset, setNewAsset] = useState<{ category: AssetCategory; reg_no: string; asset_type: string; name: string } | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(mode !== "new");
  const [paste, setPaste] = useState<{ open: boolean; text: string; msg: string | null; warn: string[] }>({ open: false, text: "", msg: null, warn: [] });
  const [unmatched, setUnmatched] = useState<{ reg_no: string | null; asset_type: string | null; name: string | null; sum_insured: number | null }[]>([]);

  // номенклатури + активи
  useEffect(() => {
    (async () => {
      try {
        const [a, parties, comps] = await Promise.all([
          loadAssets(),
          supabase.from("ins_parties").select("kind,name").order("name"),
          supabase.from("ins_policies").select("company").limit(5000),
        ]);
        setAssets(a);
        const ps = (parties.data ?? []) as { kind: string; name: string }[];
        setLists({
          insurer: ps.filter((p) => p.kind === "insurer").map((p) => p.name),
          broker: ps.filter((p) => p.kind === "broker").map((p) => p.name),
          beneficiary: ps.filter((p) => p.kind === "beneficiary").map((p) => p.name),
          company: [...new Set(((comps.data ?? []) as { company: string }[]).map((c) => c.company))].sort((x, y) => x.localeCompare(y, "bg")),
        });
      } catch (e) {
        setErr(errText(e));
      }
    })();
  }, []);

  // съществуваща полица (редакция или подновяване)
  useEffect(() => {
    if (!policyId) return;
    (async () => {
      const [p, it, ins, tx] = await Promise.all([
        supabase.from("v_ins_policies").select("*").eq("id", policyId).single(),
        supabase.from("ins_policy_items").select("sum_insured,assets(id,reg_no,name,asset_type,category,company,status)").eq("policy_id", policyId),
        supabase.from("ins_installments").select("*").eq("policy_id", policyId).order("seq"),
        supabase.from("ins_policies").select("premium_tax").eq("id", policyId).single(),
      ]);
      if (p.error) { setErr(errText(p.error)); setLoading(false); return; }
      const x = p.data as Record<string, unknown>;
      const s = (k: string) => (x[k] === null || x[k] === undefined ? "" : String(x[k]));
      const base: PolicyDraft = {
        id: mode === "edit" ? policyId : null,
        policy_no: mode === "edit" ? s("policy_no") : "",
        company: s("company"), policy_type: s("policy_type") as PolicyType, type_raw: s("type_raw"),
        insurer: s("insurer"), broker: s("broker"), beneficiary: s("beneficiary"), loan_ref: s("loan_ref"), pledge_until: s("pledge_until"),
        valid_from: s("valid_from"), valid_to: s("valid_to"), premium: s("premium"),
        premium_tax: tx.data?.premium_tax === null || tx.data?.premium_tax === undefined ? "" : String(tx.data.premium_tax),
        status: (s("status") || "active") as PolicyDraft["status"], note: mode === "edit" ? s("note") : "",
        renewal_of: mode === "renew" ? policyId : (x.renewal_of as number | null) ?? null,
      };
      const its = ((it.data ?? []) as unknown as { sum_insured: number | null; assets: Asset | null }[])
        .filter((i) => i.assets).map((i) => ({ asset: i.assets!, sum_insured: i.sum_insured === null ? "" : String(i.sum_insured) }));
      const insRows = ((ins.data ?? []) as Record<string, unknown>[]).map((r) => ({
        due_date: String(r.due_date), amount: String(r.amount ?? ""),
        paid_amount: r.paid_amount === null ? "" : String(r.paid_amount), paid_date: (r.paid_date as string) ?? "",
        paid_source: (r.paid_source as string) ?? null, debit_note: (r.debit_note as string) ?? "",
        cancelled: !!r.cancelled, note: (r.note as string) ?? "",
      }));
      if (mode === "renew") {
        // нова година: датите +1 година, без номер и без плащания; премията остава за ориентир
        const from = addDays(base.valid_to, 1);
        base.valid_from = from;
        base.valid_to = yearEnd(from);
        base.status = "active";
        setInst(insRows.map((r) => ({ ...r, due_date: addMonths(r.due_date, 12), paid_amount: "", paid_date: "", paid_source: null, debit_note: "", cancelled: false, note: "" })));
      } else {
        setInst(insRows);
      }
      setCount(Math.max(1, insRows.length));
      setD(base);
      setItems(its);
      setLoading(false);
    })();
  }, [policyId, mode]);

  const set = <K extends keyof PolicyDraft>(k: K, v: PolicyDraft[K]) => setD((x) => ({ ...x, [k]: v }));

  // „Постави от текст“: попълва формуляра от текста във фиксиран формат (напр. от ChatGPT за сканирана полица)
  function applyText() {
    const t = parsePolicyText(paste.text);
    if (t.recognized === 0) return setPaste((p) => ({ ...p, msg: "Не разпознах нито едно поле. Провери дали текстът е във формата от промпта.", warn: [] }));
    applyParsed(t);
  }

  // „Зареди от PDF“: файлът се чете само в браузъра и не се качва никъде
  async function loadPdf(file: File) {
    setPaste({ open: false, text: "", msg: `Чета ${file.name}…`, warn: [] });
    try {
      const { readPdf } = await import("../lib/pdfExtract.ts");
      const { parsePolicyLines } = await import("../lib/pdfPolicy.ts");
      const { lines, fields } = await readPdf(file);
      const t = parsePolicyLines(lines, fields);
      if (t.recognized === 0)
        return setPaste({ open: false, text: "", msg: "Не успях да разчета полицата от този PDF.", warn: t.warnings });
      applyParsed(t);
    } catch (e) {
      setPaste({ open: false, text: "", msg: `Грешка при четене на PDF: ${e instanceof Error ? e.message : String(e)}`, warn: [] });
    }
  }

  function applyParsed(t: TextPolicy) {
    // фирмата: към вече съществуващото изписване, ако съвпада
    const company = t.company ? lists.company.find((c) => cleanCompany(c) === t.company) ?? t.company : null;
    setD((x) => ({
      ...x,
      company: company ?? x.company,
      policy_type: t.policy_type ?? x.policy_type,
      type_raw: t.type_raw ?? x.type_raw,
      policy_no: t.policy_no ?? x.policy_no,
      insurer: t.insurer ?? x.insurer,
      broker: t.broker ?? x.broker,
      beneficiary: t.beneficiary ?? x.beneficiary,
      loan_ref: t.loan_ref ?? x.loan_ref,
      pledge_until: t.pledge_until ?? x.pledge_until,
      valid_from: t.valid_from ?? x.valid_from,
      valid_to: t.valid_to ?? x.valid_to,
      premium: t.premium !== null ? String(t.premium) : x.premium,
      premium_tax: t.premium_tax !== null ? String(t.premium_tax) : t.premium !== null ? "" : x.premium_tax,
      note: t.note ?? x.note,
    }));
    // обекти: по рег. № от активите; другите — за създаване
    const found: ItemRow[] = [];
    const missing: typeof unmatched = [];
    for (const it of t.items) {
      const a = it.reg_no ? assets.find((x) => x.reg_no === it.reg_no) : undefined;
      if (a && !items.some((i) => i.asset.id === a.id) && !found.some((i) => i.asset.id === a.id))
        found.push({ asset: a, sum_insured: it.sum_insured === null ? "" : String(it.sum_insured) });
      else if (!a) missing.push(it);
    }
    setItems((xs) => [...xs, ...found]);
    setUnmatched(missing);
    if (t.installments.length) {
      setInst(t.installments.map((i) => ({ due_date: i.due_date, amount: i.amount.toFixed(2), paid_amount: "", paid_date: "", paid_source: null, debit_note: "", cancelled: false, note: "" })));
      setCount(t.installments.length);
    }
    setPaste({ open: false, text: "", warn: t.warnings,
      msg: `Попълнени ${t.recognized} полета; обекти: ${found.length} намерени${missing.length ? `, ${missing.length} нови за създаване` : ""}; вноски: ${t.installments.length}. Провери всичко преди „Запиши“.` });
  }

  function guessCategory(it: { reg_no: string | null; asset_type: string | null; name: string | null }): AssetCategory {
    const s = `${it.asset_type ?? ""} ${it.name ?? ""}`.toLowerCase();
    if (d.policy_type === "crop") return "crop";
    if (/лек автомобил|товарен автомобил/.test(s)) return "car";
    if (/ремарке|дрон|стоки|движими/.test(s)) return "other";
    if (/сград|склад|база|помп|пивот|съоръж|имущество/.test(s)) return "building";
    if (it.reg_no && /^[A-Z]{1,2}\d{4}[A-Z]{2}$/.test(it.reg_no)) return "car";
    return "machinery";
  }

  function onFrom(v: string) {
    setD((x) => ({ ...x, valid_from: v, valid_to: v && (!x.valid_to || x.valid_to <= v || x.valid_to === yearEnd(x.valid_from)) ? yearEnd(v) : x.valid_to }));
  }

  function spread() {
    const premium = toNum(d.premium);
    if (premium === null || !d.valid_from) return setErr("За разпределяне трябват премия и дата „от“.");
    setErr(null);
    const n = Math.max(1, count);
    const step = Math.max(1, Math.floor(12 / n));
    const base = Math.round((premium / n) * 100) / 100;
    setInst(Array.from({ length: n }, (_, k) => ({
      due_date: addMonths(d.valid_from, k * step),
      amount: n2(k === n - 1 ? premium - base * (n - 1) : base),
      paid_amount: "", paid_date: "", paid_source: null, debit_note: "", cancelled: false, note: "",
    })));
  }

  const setI = (k: number, patch: Partial<InstRow>) => setInst((xs) => xs.map((x, i) => (i === k ? { ...x, ...patch } : x)));

  const instSum = inst.filter((i) => !i.cancelled).reduce((s, i) => s + (toNum(i.amount) ?? 0), 0);
  const premiumNum = toNum(d.premium);
  const sumMismatch = premiumNum !== null && inst.length > 0 && Math.abs(instSum - premiumNum) > 0.01;

  const found = useMemo(() => {
    const s = q.trim();
    if (s.length < 2) return [];
    const r = normReg(s), t = s.toLowerCase();
    const chosen = new Set(items.map((i) => i.asset.id));
    return assets
      .filter((a) => !chosen.has(a.id) && ((a.reg_no ?? "").includes(r) || a.name.toLowerCase().includes(t) || (a.asset_type ?? "").toLowerCase().includes(t)))
      .slice(0, 12);
  }, [q, assets, items]);

  async function createAsset() {
    if (!newAsset) return;
    if (!newAsset.name.trim()) return setErr("Новият актив трябва да има марка/описание.");
    setErr(null);
    const reg = newAsset.reg_no.trim() ? normReg(newAsset.reg_no) : null;
    const { data, error } = await supabase.from("assets").insert({
      category: newAsset.category, reg_no: reg, name: newAsset.name.trim(), asset_type: newAsset.asset_type.trim() || null,
      company: d.company.trim() || null, source: "manual",
    }).select("id,reg_no,name,asset_type,category,company,status").single();
    if (error) return setErr(error.code === "23505" ? `Актив с рег. № ${reg} вече има — потърси го в полето отгоре.` : errText(error));
    const a = data as Asset;
    setAssets((xs) => [...xs, a]);
    setItems((xs) => [...xs, { asset: a, sum_insured: "" }]);
    setNewAsset(null);
  }

  async function save() {
    setErr(null);
    if (!d.policy_no.trim()) return setErr("Въведи номер на полицата.");
    if (!d.company.trim()) return setErr("Въведи фирма.");
    if (!d.valid_from || !d.valid_to) return setErr("Въведи датите на полицата.");
    if (d.valid_to < d.valid_from) return setErr("„До“ е преди „От“.");
    if (inst.some((i) => !i.due_date || toNum(i.amount) === null)) return setErr("Всяка вноска трябва да има падеж и сума.");
    setBusy(true);
    const { data, error } = await supabase.rpc("ins_save_policy", {
      p: { ...d, premium: d.premium ? toNum(d.premium) : null, premium_tax: d.premium_tax ? toNum(d.premium_tax) : null },
      p_items: items.map((i) => ({ asset_id: i.asset.id, sum_insured: toNum(i.sum_insured) })),
      p_inst: inst.map((i) => ({
        due_date: i.due_date, amount: toNum(i.amount), paid_amount: toNum(i.paid_amount), paid_date: i.paid_date || null,
        paid_source: i.paid_source, debit_note: i.debit_note, cancelled: i.cancelled, note: i.note,
      })),
    });
    setBusy(false);
    if (error) return setErr(errText(error));
    onSaved(data as number);
  }

  const title = mode === "new" ? "Нова полица" : mode === "edit" ? `Редакция на полица ${d.policy_no}` : "Подновяване на полица";

  return (
    <div style={{ position: "fixed", inset: 0, background: "rgba(0,0,0,.35)", zIndex: 50, display: "flex", justifyContent: "center", alignItems: "flex-start", overflow: "auto", padding: "30px 10px" }}
         onClick={(e) => e.target === e.currentTarget && onClose()}>
      <div style={{ background: "var(--panel, #fff)", borderRadius: 10, padding: "18px 22px", width: "min(1150px, 100%)", boxShadow: "0 10px 40px rgba(0,0,0,.25)" }}>
        <div className="page-head">
          <h2 style={{ margin: 0 }}>{title}</h2>
          <button className="btn" onClick={onClose}>Затвори</button>
        </div>
        {mode === "renew" && <p className="muted small">Датите и падежите са преместени с година напред. Въведи новия номер и премията и натисни „Разпредели“, ако премията е различна.</p>}
        {loading ? <p className="muted">Зареждане…</p> : (
          <>
            <div className="toolbar" style={{ marginTop: 0 }}>
              <label className="btn" style={{ cursor: "pointer" }}>
                📄 Зареди от PDF
                <input type="file" accept="application/pdf,.pdf" style={{ display: "none" }}
                       onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ""; if (f) void loadPdf(f); }} />
              </label>
              <button className="btn" onClick={() => setPaste((p) => ({ ...p, open: !p.open }))}>📋 Постави от текст</button>
              <button className="btn" onClick={() => navigator.clipboard?.writeText(CHATGPT_PROMPT).then(() => setPaste((p) => ({ ...p, msg: "Промптът за ChatGPT е копиран. Постави го в ChatGPT заедно със сканираната полица.", warn: [] })))}>
                Копирай промпта за ChatGPT
              </button>
            </div>
            {paste.open && (
              <div style={{ background: "#f6f8f7", padding: 10, borderRadius: 6, marginBottom: 8 }}>
                <p className="small muted" style={{ margin: "0 0 6px" }}>
                  Постави текста от ChatGPT (форматът „Фирма: …“, „Полица №: …“, „Обект: …“, „Вноска: …“). Попълват се само разпознатите полета; останалото остава както е.
                </p>
                <textarea value={paste.text} onChange={(e) => setPaste((p) => ({ ...p, text: e.target.value }))} rows={10} style={{ width: "100%", fontFamily: "monospace", fontSize: 12 }} placeholder={"Фирма: КРИСТЕРА АГРО ЕООД\nВид: КАСКО\nПолица №: …"} />
                <div className="toolbar">
                  <button className="btn primary" onClick={applyText} disabled={!paste.text.trim()}>Попълни формуляра</button>
                  <button className="btn" onClick={() => setPaste({ open: false, text: "", msg: null, warn: [] })}>Отказ</button>
                </div>
              </div>
            )}
            {paste.msg && <Notice kind={paste.warn.length ? "warn" : "ok"}>{paste.msg}{paste.warn.map((w) => <div key={w} className="small">• {w}</div>)}</Notice>}

            <h3>Полица</h3>
            <div className="toolbar">
              <label>Фирма *
                <input list="pf-company" value={d.company} onChange={(e) => set("company", e.target.value)} style={{ minWidth: 220 }} />
              </label>
              <label>Вид *
                <select value={d.policy_type} onChange={(e) => set("policy_type", e.target.value as PolicyType)}>
                  {Object.entries(POLICY_TYPE_LABEL).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
                </select>
              </label>
              <label>Вид (подробно)
                <input value={d.type_raw} onChange={(e) => set("type_raw", e.target.value)} placeholder="напр. ИНДУСТРИАЛЕН ПОЖАР И КРАЖБА" style={{ minWidth: 220 }} />
              </label>
              <label>Полица № *
                <input value={d.policy_no} onChange={(e) => set("policy_no", e.target.value)} style={{ minWidth: 200 }} />
              </label>
            </div>
            <div className="toolbar">
              <label>Застраховател
                <input list="pf-insurer" value={d.insurer} onChange={(e) => set("insurer", e.target.value)} />
              </label>
              <label>Посредник
                <input list="pf-broker" value={d.broker} onChange={(e) => set("broker", e.target.value)} />
              </label>
              <label>В полза на (банка / лизинг / ДФЗ)
                <input list="pf-beneficiary" value={d.beneficiary} onChange={(e) => set("beneficiary", e.target.value)} />
              </label>
              <label>Кредит / лизинг
                <input value={d.loan_ref} onChange={(e) => set("loan_ref", e.target.value)} />
              </label>
              <label>Залог до
                <input type="date" value={d.pledge_until} onChange={(e) => set("pledge_until", e.target.value)} />
              </label>
            </div>
            <div className="toolbar">
              <label>Валидна от *
                <input type="date" value={d.valid_from} onChange={(e) => onFrom(e.target.value)} />
              </label>
              <label>Валидна до *
                <input type="date" value={d.valid_to} onChange={(e) => set("valid_to", e.target.value)} />
              </label>
              <label title="Общата дължима сума по полицата, с данъка — това, което се плаща по вноските">Премия с данък, EUR
                <input value={d.premium} onChange={(e) => set("premium", e.target.value)} style={{ width: 110 }} />
              </label>
              <label title="Данък по ЗДЗП (2%), включен в премията">в т.ч. данък
                <input value={d.premium_tax} onChange={(e) => set("premium_tax", e.target.value)} style={{ width: 80 }} />
              </label>
              <label>Премия без данък
                <input readOnly tabIndex={-1} value={toNum(d.premium) !== null && toNum(d.premium_tax) !== null ? fmt((toNum(d.premium) as number) - (toNum(d.premium_tax) as number)) : ""}
                       style={{ width: 100, background: "#f3f4f3" }} />
              </label>
              <label>Статус
                <select value={d.status} onChange={(e) => set("status", e.target.value as PolicyDraft["status"])}>
                  <option value="active">активна</option>
                  <option value="not_renewed">не се подновява</option>
                  <option value="terminated">прекратена</option>
                </select>
              </label>
              <label style={{ flex: 1, minWidth: 220 }}>Бележка
                <input value={d.note} onChange={(e) => set("note", e.target.value)} />
              </label>
            </div>

            <h3>Обекти ({items.length})</h3>
            <div className="toolbar">
              <label>Добави актив: търси по рег. №, марка или вид
                <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="напр. CB1518KE, B08388, JOHN DEERE, склад" style={{ minWidth: 320 }} />
              </label>
              <button className="btn" onClick={() => setNewAsset({ category: "machinery", reg_no: "", asset_type: "", name: "" })}>+ Нов актив</button>
            </div>
            {found.length > 0 && (
              <table className="grid compact" style={{ width: "auto", marginBottom: 8 }}>
                <tbody>
                  {found.map((a) => (
                    <tr key={a.id} className="clickable-row" style={{ cursor: "pointer" }} onClick={() => { setItems((xs) => [...xs, { asset: a, sum_insured: "" }]); setQ(""); }}>
                      <td className="mono">{a.reg_no}</td><td>{a.asset_type}</td><td>{a.name}</td><td>{CATEGORY_LABEL[a.category]}</td>
                      <td className="small muted">{a.company}</td><td><span className="btn small">добави</span></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
            {q.trim().length >= 2 && !found.length && <p className="muted small">Няма такъв актив. Създай го с „+ Нов актив“.</p>}
            {newAsset && (
              <div className="toolbar" style={{ background: "#f6f8f7", padding: 8, borderRadius: 6 }}>
                <label>Категория
                  <select value={newAsset.category} onChange={(e) => setNewAsset({ ...newAsset, category: e.target.value as AssetCategory })}>
                    {Object.entries(CATEGORY_LABEL).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
                  </select>
                </label>
                <label>Рег. № (ако има)
                  <input value={newAsset.reg_no} onChange={(e) => setNewAsset({ ...newAsset, reg_no: e.target.value })} style={{ width: 130 }} />
                </label>
                <label>Вид (както в счетоводството)
                  <input value={newAsset.asset_type} onChange={(e) => setNewAsset({ ...newAsset, asset_type: e.target.value })} placeholder="Колесен трактор" />
                </label>
                <label>Марка / описание *
                  <input value={newAsset.name} onChange={(e) => setNewAsset({ ...newAsset, name: e.target.value })} placeholder="JOHN DEERE 8R 410" style={{ minWidth: 220 }} />
                </label>
                <button className="btn primary" onClick={createAsset}>Създай и добави</button>
                <button className="btn" onClick={() => setNewAsset(null)}>Отказ</button>
              </div>
            )}
            {unmatched.length > 0 && (
              <Notice kind="warn">
                Тези обекти от текста ги няма в активите. Създай ги (или ги потърси с друго изписване горе):
                {unmatched.map((u, k) => (
                  <div key={k} className="small" style={{ display: "flex", gap: 8, alignItems: "center", marginTop: 4 }}>
                    <span className="mono">{u.reg_no ?? "—"}</span> {u.asset_type} {u.name}{u.sum_insured !== null ? ` · ${fmt(u.sum_insured)}` : ""}
                    <button className="btn small" onClick={() => {
                      setNewAsset({ category: guessCategory(u), reg_no: u.reg_no ?? "", asset_type: u.asset_type ?? "", name: u.name ?? u.asset_type ?? "" });
                      setUnmatched((xs) => xs.filter((_, i) => i !== k));
                    }}>Създай</button>
                  </div>
                ))}
              </Notice>
            )}
            {items.length > 0 && (
              <table className="grid compact" style={{ width: "auto" }}>
                <thead><tr><th>Рег. №</th><th>Вид</th><th>Марка / описание</th><th>Категория</th><th>Застр. сума</th><th></th></tr></thead>
                <tbody>
                  {items.map((it, k) => (
                    <tr key={it.asset.id}>
                      <td className="mono">{it.asset.reg_no}</td>
                      <td>{it.asset.asset_type}</td>
                      <td>{it.asset.name}{it.asset.status !== "active" && <span className="tag">{it.asset.status === "sold" ? "продаден" : it.asset.status === "scrapped" ? "бракуван" : "за продажба"}</span>}</td>
                      <td>{CATEGORY_LABEL[it.asset.category]}</td>
                      <td><input value={it.sum_insured} onChange={(e) => setItems((xs) => xs.map((x, i) => (i === k ? { ...x, sum_insured: e.target.value } : x)))} style={{ width: 110 }} /></td>
                      <td><button className="btn small danger" onClick={() => setItems((xs) => xs.filter((_, i) => i !== k))}>махни</button></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}

            <h3>Вноски ({inst.length})</h3>
            <div className="toolbar">
              <label>Брой вноски
                <select value={count} onChange={(e) => setCount(+e.target.value)}>
                  {[1, 2, 3, 4, 6, 12].map((n) => <option key={n} value={n}>{n}</option>)}
                </select>
              </label>
              <button className="btn" onClick={spread}>Разпредели премията по равно</button>
              <button className="btn" onClick={() => setInst((xs) => [...xs, { due_date: d.valid_from, amount: "", paid_amount: "", paid_date: "", paid_source: null, debit_note: "", cancelled: false, note: "" }])}>+ Вноска</button>
              {inst.length > 0 && <span className={sumMismatch ? "notice-warn" : "muted"} style={{ padding: "4px 8px", borderRadius: 4 }}>Сума на вноските: {fmt(instSum)}{sumMismatch ? ` ≠ премия ${fmt(premiumNum)}` : ""}</span>}
            </div>
            {inst.length > 0 && (
              <table className="grid compact editable" style={{ width: "auto" }}>
                <thead><tr><th>№</th><th>Падеж</th><th>Сума</th><th>Платено</th><th>Дата на плащане</th><th>Дебит нота</th><th>Анулирана</th><th>Бележка</th><th></th></tr></thead>
                <tbody>
                  {inst.map((i, k) => (
                    <tr key={k} className={i.cancelled ? "dim" : ""}>
                      <td>{k + 1}</td>
                      <td><input type="date" value={i.due_date} onChange={(e) => setI(k, { due_date: e.target.value })} /></td>
                      <td><input value={i.amount} onChange={(e) => setI(k, { amount: e.target.value })} style={{ width: 90 }} /></td>
                      <td>
                        <input value={i.paid_amount} onChange={(e) => setI(k, { paid_amount: e.target.value, paid_source: "manual" })} style={{ width: 90 }} />
                        {!i.paid_amount && <button className="btn small" title="Платена цялата сума днес"
                          onClick={() => { const t = new Date(); setI(k, { paid_amount: i.amount, paid_date: `${t.getFullYear()}-${pad(t.getMonth() + 1)}-${pad(t.getDate())}`, paid_source: "manual" }); }}>платена</button>}
                      </td>
                      <td><input type="date" value={i.paid_date} onChange={(e) => setI(k, { paid_date: e.target.value, paid_source: "manual" })} /></td>
                      <td><input value={i.debit_note} onChange={(e) => setI(k, { debit_note: e.target.value })} style={{ width: 110 }} /></td>
                      <td style={{ textAlign: "center" }}><input type="checkbox" checked={i.cancelled} onChange={(e) => setI(k, { cancelled: e.target.checked })} /></td>
                      <td><input value={i.note} onChange={(e) => setI(k, { note: e.target.value })} style={{ minWidth: 160 }} /></td>
                      <td><button className="btn small danger" onClick={() => setInst((xs) => xs.filter((_, x) => x !== k))}>×</button></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}

            {err && <Notice kind="err">{err}</Notice>}
            <div className="toolbar" style={{ marginTop: 16 }}>
              <button className="btn primary" onClick={save} disabled={busy}>{busy ? "Записване…" : "Запиши полицата"}</button>
              <button className="btn" onClick={onClose}>Отказ</button>
            </div>

            <datalist id="pf-company">{lists.company.map((x) => <option key={x} value={x} />)}</datalist>
            <datalist id="pf-insurer">{lists.insurer.map((x) => <option key={x} value={x} />)}</datalist>
            <datalist id="pf-broker">{lists.broker.map((x) => <option key={x} value={x} />)}</datalist>
            <datalist id="pf-beneficiary">{lists.beneficiary.map((x) => <option key={x} value={x} />)}</datalist>
          </>
        )}
      </div>
    </div>
  );
}
