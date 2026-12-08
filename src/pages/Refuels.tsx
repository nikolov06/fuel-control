import { useEffect, useMemo, useState } from "react";
import { supabase } from "../lib/supabase";
import type { Refuel } from "../lib/types";
import { Notice, errText, fmt, fmtTs, monthRange, prevMonth, downloadXlsx } from "../lib/ui";
import { normalizePlate } from "../lib/lukoilParser.ts";

const SOURCE_LABEL: Record<string, string> = { lukoil: "Лукойл", navision: "Navision", manual: "ръчно", putni_list: "пътен лист" };

type VehInfo = { plate: string; driver: string | null; brand: string | null; model_name: string | null };

export default function Refuels() {
  const [month, setMonth] = useState(prevMonth());
  const [rows, setRows] = useState<Refuel[]>([]);
  const [veh, setVeh] = useState<Map<string, VehInfo>>(new Map());
  const [source, setSource] = useState("");
  const [q, setQ] = useState("");
  const [onlyOurs, setOnlyOurs] = useState(true);
  const [msg, setMsg] = useState<{ kind: "ok" | "err"; text: string } | null>(null);
  const [loading, setLoading] = useState(true);

  async function load() {
    setLoading(true);
    const [from, to] = monthRange(month);
    const [r, v] = await Promise.all([
      supabase.from("refuels").select("*").gte("ts", from).lt("ts", to).order("ts").limit(5000),
      supabase.from("vehicles").select("plate,driver,brand,model_name"),
    ]);
    setLoading(false);
    if (r.error) return setMsg({ kind: "err", text: errText(r.error) });
    setRows((r.data ?? []) as Refuel[]);
    setVeh(new Map(((v.data ?? []) as VehInfo[]).map((x) => [x.plate, x])));
  }
  useEffect(() => {
    load();
  }, [month]);

  const shown = useMemo(() => {
    const p = normalizePlate(q);
    const t = q.trim().toLowerCase();
    return rows.filter((r) => {
      const v = r.plate ? veh.get(r.plate) : undefined;
      return (
        (!onlyOurs || !!v) &&
        (!source || r.source === source) &&
        (!t ||
          (!!p && (r.plate ?? "").includes(p)) ||
          [v?.driver, v?.brand, v?.model_name].some((x) => (x ?? "").toLowerCase().includes(t)))
      );
    });
  }, [rows, veh, onlyOurs, source, q]);

  const totals = useMemo(() => {
    const t: Record<string, number> = {};
    for (const r of shown) if (!r.excluded_reason) t[r.fuel_category ?? "?"] = (t[r.fuel_category ?? "?"] ?? 0) + Number(r.liters);
    return t;
  }, [shown]);

  async function del(r: Refuel) {
    if (!window.confirm(`Да изтрия ли ръчното зареждане ${r.plate} ${fmtTs(r.ts)} ${fmt(r.liters)} л?`)) return;
    const { error } = await supabase.from("refuels").delete().eq("id", r.id);
    if (error) return setMsg({ kind: "err", text: errText(error) });
    setMsg({ kind: "ok", text: "Изтрито." });
    load();
  }

  function exportXlsx() {
    downloadXlsx(
      shown.map((r) => ({
        "Рег. номер": r.plate, Водач: veh.get(r.plate ?? "")?.driver ?? "", Марка: veh.get(r.plate ?? "")?.brand ?? "",
        Модел: veh.get(r.plate ?? "")?.model_name ?? "", "Дата и час": fmtTs(r.ts), Вид: r.fuel_category, Стока: r.product, Литри: Number(r.liters),
        "Ед. цена": r.unit_price, Стойност: r.amount, Бензиностанция: r.station, "Фирма (карта)": r.company, Карта: r.card,
        Фактура: r.invoice_no, Доставчик: r.supplier, Артикул: r.item_no, "Пряка ед. себест.": r.unit_cost, "Отст. %": r.discount_pct,
        "Не се брои": r.excluded_reason, "За проверка": r.review_note,
        Източник: r.source, Файл: r.source_file,
      })),
      month,
      `zarejdania_${month}.xlsx`,
    );
  }

  return (
    <div>
      <div className="page-head">
        <h2>Списък зареждания</h2>
        <span className="muted">{shown.length} реда</span>
      </div>
      <div className="toolbar">
        <input type="month" value={month} onChange={(e) => setMonth(e.target.value)} />
        <select value={source} onChange={(e) => setSource(e.target.value)}>
          <option value="">Всички източници</option>
          <option value="lukoil">Лукойл</option>
          <option value="navision">Navision</option>
          <option value="manual">Ръчни</option>
          <option value="putni_list">Пътни листове</option>
        </select>
        <input placeholder="Рег. №, водач, марка, модел" value={q} onChange={(e) => setQ(e.target.value)} style={{ width: 220 }} />
        <label className="check">
          <input type="checkbox" checked={onlyOurs} onChange={(e) => setOnlyOurs(e.target.checked)} /> само нашите машини
        </label>
        <span className="spacer" />
        <button className="btn" onClick={exportXlsx}>Excel</button>
      </div>
      <div className="stats">
        {Object.entries(totals).map(([k, v]) => (
          <div key={k}>
            <b>{fmt(v)} л</b>
            <span>{k}</span>
          </div>
        ))}
      </div>
      {msg && <Notice kind={msg.kind}>{msg.text}</Notice>}
      {loading ? (
        <p className="muted">Зареждане…</p>
      ) : (
        <div className="table-wrap">
          <table className="grid compact">
            <thead>
              <tr>
                <th>Рег. номер</th><th>Водач</th><th>Марка</th><th>Модел</th><th>Дата и час</th><th>Стока</th><th className="num">Литри</th><th className="num">Стойност</th>
                <th>Бензиностанция</th><th>Фирма (карта)</th><th>Източник</th><th></th>
              </tr>
            </thead>
            <tbody>
              {shown.map((r) => {
                const v = r.plate ? veh.get(r.plate) : undefined;
                return (
                <tr key={r.id} className={v && !r.excluded_reason ? "" : "dim"} title={[r.excluded_reason, r.review_note].filter(Boolean).join("\n") || undefined}>
                  <td className="mono">{r.plate}</td>
                  <td className="nowrap">{v?.driver}</td>
                  <td>{v?.brand}</td>
                  <td>{v?.model_name}</td>
                  <td>{fmtTs(r.ts)}</td>
                  <td><span className={`cat cat-${r.fuel_category}`}>{r.product}</span></td>
                  <td className="num">
                    {fmt(r.liters)}
                    {r.excluded_reason && <span className="tag">не се брои</span>}
                    {r.review_note && <span className="tag" title={r.review_note}>провери</span>}
                  </td>
                  <td className="num">{fmt(r.amount)}</td>
                  <td>{r.station}</td>
                  <td>{r.company}</td>
                  <td>{SOURCE_LABEL[r.source ?? ""] ?? r.source}</td>
                  <td>
                    {r.source === "manual" && (
                      <button className="btn small danger" onClick={() => del(r)}>Изтрий</button>
                    )}
                  </td>
                </tr>
                );
              })}
              {!shown.length && (
                <tr>
                  <td colSpan={12} className="muted center">Няма зареждания за {month}.</td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
