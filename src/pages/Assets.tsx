import { useEffect, useMemo, useState } from "react";
import { supabase } from "../lib/supabase";
import { CATEGORY_LABEL } from "../lib/insuranceParser.ts";
import type { AssetCategory } from "../lib/insuranceParser.ts";
import { Notice, downloadXlsx, errText, fmt } from "../lib/ui";
import { todayLocal } from "./InsuranceDues";

// Активи: всичко, което се застрахова (коли и камиони от горивото, техника, сгради, култури, други).
// Показва текущото покритие (ГО, КАСКО, имущество) и позволява добавяне и редакция.

type Status = "active" | "for_sale" | "sold" | "scrapped";
const STATUS_LABEL: Record<Status, string> = { active: "активен", for_sale: "за продажба", sold: "продаден", scrapped: "бракуван" };

interface Asset {
  id: number;
  category: AssetCategory;
  reg_no: string | null;
  name: string;
  asset_type: string | null;
  company: string | null;
  location: string | null;
  crop: string | null;
  season: string | null;
  status: Status;
  status_date: string | null;
  note: string | null;
  source: string;
}

interface Cover {
  asset_id: number;
  sum_insured: number | null;
  ins_policies: { id: number; policy_no: string; policy_type: string; valid_from: string; valid_to: string; status: string; premium: number | null } | null;
}

interface Row extends Asset {
  policies: number;
  mtplTo: string | null;     // валидна ГО до
  cascoTo: string | null;    // валидно КАСКО до
  otherTo: string | null;    // друга валидна полица до (имущество, култури…)
  sumInsured: number | null; // по най-новата валидна полица
}

const fmtDate = (d: string | null) => (d ? d.split("-").reverse().join(".") : "");
const normReg = (s: string) => s.toUpperCase().replace(/[АВЕКМНОРСТУХ]/g, (c) => ({ А: "A", В: "B", Е: "E", К: "K", М: "M", Н: "H", О: "O", Р: "P", С: "C", Т: "T", У: "Y", Х: "X" })[c] ?? c).replace(/[\s\-.]/g, "");
const norm = (s: string) => s.toLowerCase().replace(/\s+/g, "");

async function loadPaged<T>(build: (a: number, b: number) => PromiseLike<{ data: unknown[] | null; error: unknown }>): Promise<T[]> {
  const out: T[] = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await build(from, from + 999);
    if (error) throw error;
    out.push(...((data ?? []) as T[]));
    if (!data || data.length < 1000) return out;
  }
}

// ---------- Колони: филтър под всяка колона и сортиране с клик на заглавието ----------
type ColKey = "category" | "reg_no" | "asset_type" | "name" | "company" | "status" | "mtplTo" | "cascoTo" | "otherTo" | "sumInsured" | "policies";
interface Col {
  key: ColKey;
  label: string;
  filter: "select" | "text" | "cover" | "none";
  num?: boolean;
  text: (r: Row) => string;
  sortVal?: (r: Row) => string | number;
}
const cover = (d: string | null) => (d ? fmtDate(d) : "");
const COLS: Col[] = [
  { key: "category", label: "Категория", filter: "select", text: (r) => CATEGORY_LABEL[r.category] },
  { key: "reg_no", label: "Рег. №", filter: "text", text: (r) => r.reg_no ?? "" },
  { key: "asset_type", label: "Вид", filter: "select", text: (r) => r.asset_type ?? "" },
  { key: "name", label: "Марка / описание", filter: "text", text: (r) => r.name },
  { key: "company", label: "Фирма", filter: "select", text: (r) => r.company ?? "" },
  { key: "status", label: "Статус", filter: "select", text: (r) => STATUS_LABEL[r.status] },
  { key: "mtplTo", label: "ГО до", filter: "cover", text: (r) => cover(r.mtplTo), sortVal: (r) => r.mtplTo ?? "" },
  { key: "cascoTo", label: "КАСКО до", filter: "cover", text: (r) => cover(r.cascoTo), sortVal: (r) => r.cascoTo ?? "" },
  { key: "otherTo", label: "Друга до", filter: "cover", text: (r) => cover(r.otherTo), sortVal: (r) => r.otherTo ?? "" },
  { key: "sumInsured", label: "Застр. сума", filter: "none", num: true, text: (r) => fmt(r.sumInsured, 0), sortVal: (r) => r.sumInsured ?? -1 },
  { key: "policies", label: "Полици", filter: "none", num: true, text: (r) => String(r.policies), sortVal: (r) => r.policies },
];
const EMPTY = "(празно)";
const DEFAULT_FILTERS: Partial<Record<ColKey, string>> = { status: "активен" };

export default function Assets() {
  const [assets, setAssets] = useState<Asset[]>([]);
  const [covers, setCovers] = useState<Cover[]>([]);
  const [err, setErr] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [reload, setReload] = useState(0);
  const [filters, setFilters] = useState<Partial<Record<ColKey, string>>>(DEFAULT_FILTERS);
  const [q, setQ] = useState("");
  const [sort, setSort] = useState<{ key: ColKey; desc: boolean }>({ key: "category", desc: false });
  const [edit, setEdit] = useState<Asset | "new" | null>(null);
  const [msg, setMsg] = useState<string | null>(null);

  useEffect(() => {
    setLoading(true);
    Promise.all([
      loadPaged<Asset>((a, b) => supabase.from("assets").select("*").order("id").range(a, b)),
      loadPaged<Cover>((a, b) => supabase.from("ins_policy_items")
        .select("asset_id,sum_insured,ins_policies(id,policy_no,policy_type,valid_from,valid_to,status,premium)").order("id").range(a, b)),
    ])
      .then(([a, c]) => { setAssets(a); setCovers(c); })
      .catch((e) => setErr(errText(e)))
      .finally(() => setLoading(false));
  }, [reload]);

  const rows = useMemo<Row[]>(() => {
    const today = todayLocal();
    const byAsset = new Map<number, Cover[]>();
    for (const c of covers) byAsset.set(c.asset_id, [...(byAsset.get(c.asset_id) ?? []), c]);
    return assets.map((a) => {
      const cs = byAsset.get(a.id) ?? [];
      const valid = cs.filter((c) => c.ins_policies && c.ins_policies.status === "active" && c.ins_policies.valid_from <= today && c.ins_policies.valid_to >= today);
      const maxTo = (t: (x: string) => boolean) => valid.filter((c) => t(c.ins_policies!.policy_type)).map((c) => c.ins_policies!.valid_to).sort().pop() ?? null;
      const newest = [...valid].sort((x, y) => (x.ins_policies!.valid_to < y.ins_policies!.valid_to ? 1 : -1))[0];
      return {
        ...a,
        policies: cs.length,
        mtplTo: maxTo((t) => t === "mtpl"),
        cascoTo: maxTo((t) => t === "casco"),
        otherTo: maxTo((t) => t !== "mtpl" && t !== "casco"),
        sumInsured: newest?.sum_insured ?? null,
      };
    });
  }, [assets, covers]);

  const options = useMemo(() => {
    const o: Partial<Record<ColKey, string[]>> = {};
    for (const c of COLS.filter((c) => c.filter === "select")) {
      const vals = [...new Set(rows.map(c.text))].map((v) => v || EMPTY);
      o[c.key] = vals.sort((a, b) => a.localeCompare(b, "bg"));
    }
    return o;
  }, [rows]);

  const filtered = useMemo(() => {
    const s = norm(q);
    const sr = normReg(q);
    const active = COLS.filter((c) => filters[c.key]);
    const out = rows.filter((r) => {
      if (s && !(r.reg_no ?? "").includes(sr) && !norm(`${r.name} ${r.asset_type ?? ""} ${r.note ?? ""} ${r.crop ?? ""}`).includes(s)) return false;
      for (const c of active) {
        const f = filters[c.key]!;
        const v = c.text(r);
        if (c.filter === "select") { if ((v || EMPTY) !== f) return false; }
        else if (c.filter === "cover") { if (f === "валидна" ? !v : !!v) return false; }
        else if (!norm(v).includes(norm(f)) && !(c.key === "reg_no" && v.includes(normReg(f)))) return false;
      }
      return true;
    });
    const col = COLS.find((c) => c.key === sort.key)!;
    const val = col.sortVal ?? col.text;
    out.sort((a, b) => {
      const x = val(a), y = val(b);
      // празните винаги най-отдолу
      if (x === "" && y !== "") return 1;
      if (y === "" && x !== "") return -1;
      const d = typeof x === "number" && typeof y === "number" ? x - y : String(x).localeCompare(String(y), "bg", { numeric: true });
      return sort.desc ? -d : d;
    });
    return out;
  }, [rows, filters, q, sort]);

  const byCat = useMemo(() => {
    const m = new Map<AssetCategory, number>();
    for (const r of filtered) m.set(r.category, (m.get(r.category) ?? 0) + 1);
    return m;
  }, [filtered]);

  const setFilter = (k: ColKey, v: string) => setFilters((f) => ({ ...f, [k]: v || undefined }));
  const onSort = (k: ColKey) => setSort((s) => ({ key: k, desc: s.key === k ? !s.desc : false }));

  function exportXlsx() {
    downloadXlsx(filtered.map((r) => ({
      "Категория": CATEGORY_LABEL[r.category], "Рег. №": r.reg_no ?? "", "Вид": r.asset_type ?? "", "Марка / описание": r.name,
      "Фирма": r.company ?? "", "Култура": r.crop ?? "", "Стоп. година": r.season ?? "",
      "Статус": STATUS_LABEL[r.status], "Дата статус": fmtDate(r.status_date),
      "ГО до": fmtDate(r.mtplTo), "КАСКО до": fmtDate(r.cascoTo), "Друга полица до": fmtDate(r.otherTo),
      "Застр. сума": r.sumInsured ?? "", "Полици общо": r.policies, "Бележка": r.note ?? "",
    })), "Активи", `Активи_${todayLocal()}.xlsx`);
  }

  if (loading && !assets.length) return <p className="muted">Зареждане…</p>;
  if (err) return <Notice kind="err">{err}</Notice>;

  const anyFilter = q || JSON.stringify(filters) !== JSON.stringify(DEFAULT_FILTERS);

  return (
    <div>
      <div className="page-head"><h2>Активи</h2></div>
      <p className="muted small">
        Всичко, което се застрахова. Колите и камионите идват от „Машини“ (горивото) и там се добавят; тук им се сменя само категорията.
        Видът („Товарен автомобил“, „Колесен трактор“…) е както в счетоводството. Клик на заглавие сортира; втори клик обръща реда.
      </p>

      <div className="toolbar">
        <button className="btn primary" onClick={() => setEdit("new")}>+ Нов актив</button>
        <label>Търсене (рег. №, марка, вид, бележка)
          <input value={q} onChange={(e) => setQ(e.target.value)} style={{ minWidth: 260 }} />
        </label>
        <button className="btn" onClick={() => setFilters({ ...DEFAULT_FILTERS, mtplTo: "няма" })}>Без валидна ГО</button>
        <button className="btn" onClick={() => setFilters({ ...DEFAULT_FILTERS, mtplTo: "няма", cascoTo: "няма", otherTo: "няма" })}>Без никаква полица днес</button>
        {anyFilter && <button className="btn" onClick={() => { setFilters(DEFAULT_FILTERS); setQ(""); }}>Изчисти филтрите</button>}
        <button className="btn" onClick={exportXlsx}>Свали в Excel</button>
      </div>

      {msg && <Notice kind="ok">{msg}</Notice>}

      <div className="stats">
        <div><b>{filtered.length}</b><span>актива</span></div>
        {[...byCat].map(([c, n]) => <div key={c}><b>{n}</b><span>{CATEGORY_LABEL[c]}</span></div>)}
      </div>

      <div className="table-wrap">
        <table className="grid compact">
          <thead>
            <tr>
              {COLS.map((c) => (
                <th key={c.key} className={c.num ? "num" : ""} style={{ cursor: "pointer", whiteSpace: "nowrap" }} onClick={() => onSort(c.key)}>
                  {c.label}{sort.key === c.key ? (sort.desc ? " ▼" : " ▲") : ""}
                </th>
              ))}
              <th></th>
            </tr>
            <tr>
              {COLS.map((c) => (
                <th key={c.key} style={{ padding: "3px 4px" }}>
                  {c.filter === "select" && (
                    <select value={filters[c.key] ?? ""} onChange={(e) => setFilter(c.key, e.target.value)} style={{ width: "100%", maxWidth: 180, fontSize: 12 }}>
                      <option value="">всички</option>
                      {options[c.key]!.map((o) => <option key={o} value={o}>{o}</option>)}
                    </select>
                  )}
                  {c.filter === "cover" && (
                    <select value={filters[c.key] ?? ""} onChange={(e) => setFilter(c.key, e.target.value)} style={{ fontSize: 12 }}>
                      <option value="">всички</option>
                      <option value="валидна">валидна</option>
                      <option value="няма">няма</option>
                    </select>
                  )}
                  {c.filter === "text" && (
                    <input value={filters[c.key] ?? ""} onChange={(e) => setFilter(c.key, e.target.value)} placeholder="съдържа…" style={{ width: "100%", minWidth: 80, fontSize: 12 }} />
                  )}
                </th>
              ))}
              <th></th>
            </tr>
          </thead>
          <tbody>
            {filtered.slice(0, 1500).map((r) => (
              <tr key={r.id} className={r.status === "sold" || r.status === "scrapped" ? "dim" : ""}>
                <td style={{ whiteSpace: "nowrap" }}>{CATEGORY_LABEL[r.category]}</td>
                <td className="mono" style={{ whiteSpace: "nowrap" }}>{r.reg_no}</td>
                <td>{r.asset_type}</td>
                <td>{r.name}{r.season && <span className="tag">{r.season}</span>}</td>
                <td className="small">{r.company}</td>
                <td>{r.status !== "active" ? <span className="tag">{STATUS_LABEL[r.status]}{r.status_date ? ` ${fmtDate(r.status_date)}` : ""}</span> : ""}</td>
                <td style={{ whiteSpace: "nowrap" }}>{r.mtplTo ? fmtDate(r.mtplTo) : r.policies && ["car", "truck", "machinery"].includes(r.category) && r.status === "active" ? <span className="pay pay-overdue">няма</span> : ""}</td>
                <td style={{ whiteSpace: "nowrap" }}>{fmtDate(r.cascoTo)}</td>
                <td style={{ whiteSpace: "nowrap" }}>{fmtDate(r.otherTo)}</td>
                <td className="num">{fmt(r.sumInsured, 0)}</td>
                <td className="num">{r.policies || <span className="muted">0</span>}</td>
                <td><button className="btn small" onClick={() => setEdit(r)}>Редактирай</button></td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {filtered.length > 1500 && <p className="muted small">Показани са първите 1500. Експортът е за всички.</p>}

      {edit && (
        <AssetForm asset={edit === "new" ? null : edit} companies={options.company?.filter((x) => x !== EMPTY) ?? []} types={options.asset_type?.filter((x) => x !== EMPTY) ?? []}
          canDelete={edit !== "new" && !(rows.find((r) => r.id === edit.id)?.policies)}
          onClose={() => setEdit(null)}
          onSaved={(m) => { setEdit(null); setMsg(m); setReload((n) => n + 1); }} />
      )}
    </div>
  );
}

function AssetForm({ asset, companies, types, canDelete, onClose, onSaved }: {
  asset: Asset | null;
  companies: string[];
  types: string[];
  canDelete: boolean;
  onClose: () => void;
  onSaved: (msg: string) => void;
}) {
  const fromVehicles = asset?.source === "vehicles";
  const [a, setA] = useState({
    category: asset?.category ?? "machinery" as AssetCategory,
    reg_no: asset?.reg_no ?? "",
    name: asset?.name ?? "",
    asset_type: asset?.asset_type ?? "",
    company: asset?.company ?? "",
    location: asset?.location ?? "",
    crop: asset?.crop ?? "",
    season: asset?.season ?? "",
    status: asset?.status ?? "active" as Status,
    status_date: asset?.status_date ?? "",
    note: asset?.note ?? "",
  });
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const set = (k: keyof typeof a, v: string) => setA((x) => ({ ...x, [k]: v }));

  async function save() {
    setErr(null);
    if (!a.name.trim()) return setErr("Въведи марка / описание.");
    if (fromVehicles && a.category !== "car" && a.category !== "truck") return setErr("Кола от горивото може да е само „Автомобили“ или „Камиони“.");
    setBusy(true);
    let error: unknown = null;
    if (fromVehicles) {
      // категорията на кола от горивото се сменя във vehicles (тригерът обновява активите)
      if (a.category !== asset!.category) {
        ({ error } = await supabase.from("vehicles").update({ category: a.category }).eq("plate", asset!.reg_no));
      }
      if (!error) {
        ({ error } = await supabase.from("assets").update({
          asset_type: a.asset_type.trim() || null, note: a.note.trim() || null,
        }).eq("id", asset!.id));
      }
    } else {
      const row = {
        category: a.category,
        reg_no: a.reg_no.trim() ? normReg(a.reg_no) : null,
        name: a.name.trim(),
        asset_type: a.asset_type.trim() || null,
        company: a.company.trim() || null,
        location: a.location.trim() || null,
        crop: a.category === "crop" ? a.crop.trim() || a.name.trim() : null,
        season: a.category === "crop" ? a.season.trim() || null : null,
        status: a.status,
        status_date: a.status_date || null,
        note: a.note.trim() || null,
      };
      ({ error } = asset
        ? await supabase.from("assets").update(row).eq("id", asset.id)
        : await supabase.from("assets").insert({ ...row, source: "manual" }));
    }
    setBusy(false);
    if (error) {
      const e = error as { code?: string };
      return setErr(e.code === "23505" ? "Вече има актив с този рег. № (или същата култура и година за фирмата)." : errText(error));
    }
    onSaved(asset ? "Активът е записан." : "Новият актив е добавен.");
  }

  async function del() {
    if (!asset || !confirm(`Да изтрия ли „${asset.name}“? Няма полици към него.`)) return;
    const { error } = await supabase.from("assets").delete().eq("id", asset.id);
    if (error) return setErr(errText(error));
    onSaved("Активът е изтрит.");
  }

  return (
    <div style={{ position: "fixed", inset: 0, background: "rgba(0,0,0,.35)", zIndex: 50, display: "flex", justifyContent: "center", alignItems: "flex-start", padding: "60px 10px", overflow: "auto" }}
         onClick={(e) => e.target === e.currentTarget && onClose()}>
      <div style={{ background: "var(--panel, #fff)", borderRadius: 10, padding: "18px 22px", width: "min(760px, 100%)", boxShadow: "0 10px 40px rgba(0,0,0,.25)" }}>
        <div className="page-head">
          <h2 style={{ margin: 0 }}>{asset ? "Редакция на актив" : "Нов актив"}</h2>
          <button className="btn" onClick={onClose}>Затвори</button>
        </div>
        {fromVehicles && (
          <Notice kind="info">Тази кола идва от „Машини“ (горивото). Рег. №, марката, фирмата и статусът се сменят там. Тук: категория (Автомобили / Камиони), вид и бележка.</Notice>
        )}
        <div className="toolbar">
          <label>Категория
            <select value={a.category} onChange={(e) => set("category", e.target.value)}>
              {Object.entries(CATEGORY_LABEL)
                .filter(([k]) => !fromVehicles || k === "car" || k === "truck")
                .map(([k, v]) => <option key={k} value={k}>{v}</option>)}
            </select>
          </label>
          <label>Рег. № / сериен №
            <input value={a.reg_no} disabled={fromVehicles} onChange={(e) => set("reg_no", e.target.value)} style={{ width: 140 }} />
          </label>
          <label>Вид (както в счетоводството)
            <input list="af-types" value={a.asset_type} onChange={(e) => set("asset_type", e.target.value)} style={{ minWidth: 200 }} />
          </label>
        </div>
        <div className="toolbar">
          <label style={{ flex: 1 }}>Марка / описание *
            <input value={a.name} disabled={fromVehicles} onChange={(e) => set("name", e.target.value)} />
          </label>
          <label>Фирма-собственик
            <input list="af-companies" value={a.company} disabled={fromVehicles} onChange={(e) => set("company", e.target.value)} style={{ minWidth: 220 }} />
          </label>
        </div>
        {a.category === "building" && (
          <div className="toolbar">
            <label style={{ flex: 1 }}>Местоположение (база / село)
              <input value={a.location} onChange={(e) => set("location", e.target.value)} />
            </label>
          </div>
        )}
        {a.category === "crop" && (
          <div className="toolbar">
            <label>Култура
              <input value={a.crop} onChange={(e) => set("crop", e.target.value)} placeholder="ПШЕНИЦА" />
            </label>
            <label>Стопанска година
              <input value={a.season} onChange={(e) => set("season", e.target.value)} placeholder="2026/2027" style={{ width: 110 }} />
            </label>
          </div>
        )}
        <div className="toolbar">
          <label>Статус
            <select value={a.status} disabled={fromVehicles} onChange={(e) => set("status", e.target.value)}>
              {Object.entries(STATUS_LABEL).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
            </select>
          </label>
          <label>Дата (продаден / бракуван)
            <input type="date" value={a.status_date} disabled={fromVehicles} onChange={(e) => set("status_date", e.target.value)} />
          </label>
          <label style={{ flex: 1 }}>Бележка
            <input value={a.note} onChange={(e) => set("note", e.target.value)} />
          </label>
        </div>
        {err && <Notice kind="err">{err}</Notice>}
        <div className="toolbar" style={{ marginTop: 14 }}>
          <button className="btn primary" onClick={save} disabled={busy}>{busy ? "Записване…" : "Запиши"}</button>
          <button className="btn" onClick={onClose}>Отказ</button>
          {asset && canDelete && !fromVehicles && <button className="btn danger" style={{ marginLeft: "auto" }} onClick={del}>Изтрий</button>}
        </div>
        <datalist id="af-companies">{companies.map((x) => <option key={x} value={x} />)}</datalist>
        <datalist id="af-types">{types.map((x) => <option key={x} value={x} />)}</datalist>
      </div>
    </div>
  );
}
