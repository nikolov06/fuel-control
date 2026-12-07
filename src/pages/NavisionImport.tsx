import { useEffect, useMemo, useState } from "react";
import { supabase } from "../lib/supabase";
import { forecastReinvoices, isGroupSupplier, normCompany, parseNavisionRows } from "../lib/navisionParser.ts";
import type { NavisionParseResult, NavisionRow, Reinvoice } from "../lib/navisionParser.ts";
import { Notice, errText, fmt, fmtTs, monthRange, readSheetRows } from "../lib/ui";

const COMPANIES = ["КРИСТЕРА", "АГРИКОРН СТАР", "БД АГРИ", "КОМЕРС"];

interface ImportResult {
  total: number;
  inserted: number;
  updated: number;
  replaced_manual: number;
  learned_items: number;
  matched_rows: number;
  unmatched_rows: number;
  no_plate_rows: number;
  reinvoice_excluded: number;
  reinvoice_review: number;
}

interface LukoilLite { plate: string; card: string | null; liters: number; ts: string; excluded_reason: string | null; fuel_category: string | null }
interface ManualLite { id: number; plate: string | null; liters: number; ts: string; station: string | null; product: string | null }

interface Resolved {
  r: NavisionRow;
  plate: string | null;
  byItem: boolean;              // колата е по артикула (няма номер в описанието)
  itemMismatch: string | null;  // артикулът е на друга кола
  fuel: string | null;
  re: Reinvoice | null;         // само за доставчици от групата
  replaces: ManualLite | null;
}

const month = (ts: string) => ts.slice(0, 7);
const key = (r: NavisionRow) => `${r.invoice_no}|${r.line_no}`;

export default function NavisionImport() {
  const [company, setCompany] = useState("");
  const [fileName, setFileName] = useState("");
  const [res, setRes] = useState<NavisionParseResult | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState<ImportResult | null>(null);
  const [vehicles, setVehicles] = useState<Map<string, string | null>>(new Map()); // рег. номер → вид гориво
  const [items, setItems] = useState<Map<string, string>>(new Map());
  const [lukoil, setLukoil] = useState<LukoilLite[]>([]);
  const [manual, setManual] = useState<ManualLite[]>([]);

  useEffect(() => {
    supabase.from("vehicles").select("plate,fuel_type")
      .then(({ data }) => setVehicles(new Map(((data ?? []) as { plate: string; fuel_type: string | null }[]).map((v) => [v.plate, v.fuel_type]))));
    supabase.from("navision_items").select("item_no,plate")
      .then(({ data }) => setItems(new Map(((data ?? []) as { item_no: string; plate: string }[]).map((x) => [x.item_no, x.plate]))));
  }, []);

  // Лукойл и ръчните редове за месеците от файла
  async function loadContext(p: NavisionParseResult, itemMap: Map<string, string>) {
    const all = [...p.rows, ...p.pieces];
    if (!all.length) return;
    const months = [...new Set(all.map((r) => month(r.ts)))].sort();
    const from = monthRange(months[0])[0];
    const to = monthRange(months[months.length - 1])[1];
    const plates = [...new Set(p.rows.map((r) => r.plate ?? (r.item_no ? itemMap.get(r.item_no) : undefined)).filter((x): x is string => !!x))];
    const [l, m] = await Promise.all([
      plates.length
        ? supabase.from("refuels").select("plate,card,liters,ts,excluded_reason,fuel_category")
            .eq("source", "lukoil").in("plate", plates).gte("ts", from).lt("ts", to).limit(10000)
        : Promise.resolve({ data: [], error: null }),
      supabase.from("refuels").select("id,plate,liters,ts,station,product")
        .eq("source", "manual").gte("ts", from).lt("ts", to).limit(10000),
    ]);
    const e = l.error || m.error;
    if (e) return setErr(errText(e));
    setLukoil((l.data ?? []) as LukoilLite[]);
    setManual((m.data ?? []) as ManualLite[]);
  }

  async function onFile(f: File | undefined) {
    setRes(null);
    setDone(null);
    setErr(null);
    setLukoil([]);
    setManual([]);
    if (!f) return;
    setFileName(f.name);
    try {
      const p = parseNavisionRows(await readSheetRows(f));
      setRes(p);
      await loadContext(p, items);
    } catch (e) {
      setErr(errText(e));
    }
  }

  const resolved = useMemo<Resolved[]>(() => {
    if (!res) return [];
    const base = res.rows.map((r) => {
      const byItemPlate = r.item_no ? items.get(r.item_no) ?? null : null;
      const plate = r.plate ?? byItemPlate;
      return {
        r, plate,
        byItem: !r.plate && !!byItemPlate,
        itemMismatch: r.plate && byItemPlate && byItemPlate !== r.plate ? byItemPlate : null,
        fuel: r.fuel_hint ?? (plate ? vehicles.get(plate) ?? null : null),
        re: null as Reinvoice | null,
        replaces: null as ManualLite | null,
      };
    });

    // Префактури: по кола и месец, срещу сбора на всяка карта в Лукойл
    const re = forecastReinvoices(
      base.map((x) => ({ plate: x.plate, liters: x.r.liters, ts: x.r.ts, supplier: x.r.supplier })),
      lukoil.map((l) => ({ ...l, excluded: !!l.excluded_reason })),
    );
    base.forEach((x, i) => (x.re = re[i]));

    // Ръчни редове, които съвпадат 1:1: кола + литри (±0,01) + бензиностанция = доставчик, същия месец
    const free = [...manual];
    for (const x of base) {
      if (!x.plate) continue;
      const i = free.findIndex((m) => m.plate === x.plate && month(m.ts) === month(x.r.ts)
        && Math.abs(Number(m.liters) - x.r.liters) <= 0.01 && normCompany(m.station) === normCompany(x.r.supplier));
      if (i >= 0) x.replaces = free.splice(i, 1)[0];
    }
    return base;
  }, [res, items, vehicles, lukoil, manual]);

  // Ръчни редове за месеца от доставчиците във файла, без съответствие
  const manualLeft = useMemo(() => {
    if (!res) return [];
    const used = new Set(resolved.map((x) => x.replaces?.id).filter(Boolean));
    const suppliers = new Set(res.invoices.map((i) => normCompany(i.supplier)));
    const months = new Set(res.rows.map((r) => month(r.ts)));
    return manual.filter((m) => !used.has(m.id) && months.has(month(m.ts)) && suppliers.has(normCompany(m.station)));
  }, [res, resolved, manual]);

  const replacing = resolved.filter((x) => x.replaces);
  const noPlate = resolved.filter((x) => !x.plate);
  const mismatched = resolved.filter((x) => x.itemMismatch);
  const totalLiters = resolved.reduce((s, x) => s + x.r.liters, 0);

  const bySupplier = useMemo(() => {
    const m = new Map<string, { invoices: Set<string>; rows: number; liters: number; excluded: number }>();
    for (const x of resolved) {
      const s = m.get(x.r.supplier) ?? { invoices: new Set(), rows: 0, liters: 0, excluded: 0 };
      s.invoices.add(x.r.invoice_no);
      s.rows++;
      s.liters += x.r.liters;
      if (x.re?.kind === "excluded") s.excluded += x.r.liters;
      m.set(x.r.supplier, s);
    }
    return [...m];
  }, [resolved]);

  async function doImport() {
    if (!res || !company) return;
    setBusy(true);
    setErr(null);
    const rows = res.rows.map((r) => ({
      invoice_no: r.invoice_no, line_no: r.line_no, supplier: r.supplier, item_no: r.item_no, description: r.description,
      plate: r.plate, fuel_hint: r.fuel_hint, ts: r.ts, liters: r.liters, amount: r.amount,
      unit_cost: r.unit_cost, discount_pct: r.discount_pct,
    }));
    const { data, error } = await supabase.rpc("import_navision", {
      p_rows: rows, p_file: fileName, p_company: company, p_replace_ids: replacing.map((x) => x.replaces!.id),
    });
    setBusy(false);
    if (error) return setErr(errText(error));
    setDone(data as ImportResult);
  }

  return (
    <div>
      <p className="muted">
        Качи файла с осчетоводените фактури за покупка от Navision (.xlsx), по един за фирма. Преди запис ще видиш какво е разпознато.
      </p>

      <div className="toolbar">
        <select value={company} onChange={(e) => setCompany(e.target.value)}>
          <option value="">Фирма-купувач…</option>
          {COMPANIES.map((c) => <option key={c}>{c}</option>)}
        </select>
        <input type="file" accept=".xlsx,.xls" onChange={(e) => onFile(e.target.files?.[0])} />
      </div>

      {err && <Notice kind="err">{err}</Notice>}

      {res && (
        <>
          <div className="stats">
            <div><b>{res.invoices.length}</b><span>фактури</span></div>
            <div><b>{res.rows.length}</b><span>реда в литри</span></div>
            <div><b>{fmt(totalLiters)} л</b><span>общо</span></div>
          </div>

          <table className="grid compact" style={{ maxWidth: 720 }}>
            <thead>
              <tr><th>Доставчик</th><th className="num">Фактури</th><th className="num">Редове</th><th className="num">Литри</th><th className="num">Префактура (не се брои)</th></tr>
            </thead>
            <tbody>
              {bySupplier.map(([s, v]) => (
                <tr key={s}>
                  <td>{s}{isGroupSupplier(s) && <span className="tag">от групата</span>}</td>
                  <td className="num">{v.invoices.size}</td><td className="num">{v.rows}</td>
                  <td className="num">{fmt(v.liters)}</td><td className="num">{v.excluded ? fmt(v.excluded) : ""}</td>
                </tr>
              ))}
            </tbody>
          </table>

          {res.pieces.length > 0 && (
            <Notice kind="warn">
              Не се импортират (мярка БР):{" "}
              {res.pieces.map((r) => `${r.invoice_no} ${r.description} ${fmt(r.liters, 0)} ${r.unit} – ${fmt(r.amount)}`).join("; ")}
            </Notice>
          )}
          {noPlate.length > 0 && (
            <Notice kind="warn">
              Без рег. номер (нито в описанието, нито по артикула) — ще отидат в „Неразпознати“:{" "}
              {noPlate.map((x) => `${x.r.invoice_no} ${x.r.supplier}: „${x.r.description}“ ${fmt(x.r.liters)} л`).join("; ")}
            </Notice>
          )}
          {mismatched.length > 0 && (
            <Notice kind="warn">
              Номерът в описанието е различен от колата на артикула (записва се по описанието):{" "}
              {mismatched.map((x) => `${x.r.invoice_no} ред ${x.r.line_no}: ${x.r.plate}, артикул ${x.r.item_no} → ${x.itemMismatch}`).join("; ")}
            </Notice>
          )}
          {res.skipped.length > 0 && (
            <Notice kind="warn">Пропуснати редове: {res.skipped.map((s) => `ред ${s.row} (${s.reason})`).join(", ")}</Notice>
          )}

          {replacing.length > 0 && (
            <>
              <h3>Ръчни редове, които ще се заменят ({replacing.length})</h3>
              <p className="muted small">Съвпадат 1:1 с ред от файла: кола, литри (±0,01) и бензиностанция = доставчик, в същия месец. Ще се изтрият и ще останат редовете от Navision.</p>
              <div className="table-wrap">
                <table className="grid compact">
                  <thead><tr><th>Рег. номер</th><th>Ръчен ред: дата</th><th>Бензиностанция</th><th className="num">Литри</th><th>→ Фактура</th><th>Описание</th></tr></thead>
                  <tbody>
                    {replacing.map((x) => (
                      <tr key={key(x.r)}>
                        <td className="mono">{x.plate}</td><td>{fmtTs(x.replaces!.ts)}</td><td>{x.replaces!.station}</td>
                        <td className="num">{fmt(x.replaces!.liters)}</td><td>{x.r.invoice_no}</td><td>{x.r.description}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </>
          )}
          {manualLeft.length > 0 && (
            <>
              <h3>Ръчни редове за месеца без съответствие в този файл ({manualLeft.length})</h3>
              <p className="muted small">
                Бензиностанцията им е доставчик от файла, но не съвпадат с ред от него. Остават. Може да са от файла на друга фирма —
                провери ги след импорта на всички фирми и ги изтрий от „Зареждания“, ако са излишни.
              </p>
              <div className="table-wrap">
                <table className="grid compact">
                  <thead><tr><th>Рег. номер</th><th>Дата</th><th>Бензиностанция</th><th>Стока</th><th className="num">Литри</th></tr></thead>
                  <tbody>
                    {manualLeft.map((m) => (
                      <tr key={m.id}>
                        <td className="mono">{m.plate}</td><td>{fmtTs(m.ts)}</td><td>{m.station}</td><td>{m.product}</td><td className="num">{fmt(m.liters)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </>
          )}

          {done ? (
            <Notice kind="ok">
              Готово: записани {done.inserted} нови реда, обновени {done.updated} (вече ги имаше)
              {done.replaced_manual > 0 ? `, заменени ръчни: ${done.replaced_manual}` : ""}. За наши машини: {done.matched_rows}, непознати:{" "}
              {done.unmatched_rows - done.no_plate_rows}, без номер: {done.no_plate_rows}. Префактури за целия месец (с файловете на другите фирми), които не се броят:{" "}
              {done.reinvoice_excluded}{done.reinvoice_review > 0 ? `, за проверка: ${done.reinvoice_review}` : ""}
              {done.learned_items > 0 ? `. Нови артикули → кола: ${done.learned_items}` : ""}.
            </Notice>
          ) : (
            <div className="toolbar">
              <button className="btn primary" onClick={doImport} disabled={busy || !company || !res.rows.length}>
                {busy ? "Записване…" : !company ? "Избери фирма-купувач" : `Импортирай ${res.rows.length} реда за ${company}`}
              </button>
            </div>
          )}

          <div className="table-wrap">
            <table className="grid compact">
              <thead>
                <tr>
                  <th>Фактура</th><th>Доставчик</th><th>Артикул</th><th>Описание</th><th>Рег. номер</th><th>Вид</th>
                  <th className="num">Литри</th><th className="num">Сума без ДДС</th><th className="num">Себест.</th><th className="num">Отст. %</th>
                  <th>Дата</th><th>Префактура</th>
                </tr>
              </thead>
              <tbody>
                {resolved.map((x) => (
                  <tr key={key(x.r)} className={x.plate && vehicles.has(x.plate) && x.re?.kind !== "excluded" ? "" : "dim"}>
                    <td className="mono small">{x.r.invoice_no}/{x.r.line_no}</td>
                    <td>{x.r.supplier}</td>
                    <td className="mono small">{x.r.item_no}</td>
                    <td>{x.r.description}</td>
                    <td className="mono">
                      {x.plate ?? "—"}
                      {!x.plate && <span className="tag">→ Неразпознати</span>}
                      {x.plate && !vehicles.has(x.plate) && <span className="tag">непозната</span>}
                      {x.byItem && <span className="tag">по артикул</span>}
                      {x.itemMismatch && <span className="tag" title={`Артикулът е на ${x.itemMismatch}`}>артикул ≠ номер</span>}
                      {x.replaces && <span className="tag">заменя ръчен</span>}
                    </td>
                    <td>{x.fuel ? <span className={`cat cat-${x.fuel}`}>{x.fuel}</span> : <span className="muted">?</span>}</td>
                    <td className="num">{fmt(x.r.liters)}</td>
                    <td className="num">{fmt(x.r.amount)}</td>
                    <td className="num">{fmt(x.r.unit_cost, 4)}</td>
                    <td className="num">{x.r.discount_pct ? fmt(x.r.discount_pct, 0) : ""}</td>
                    <td>{fmtTs(x.r.ts).slice(0, 10)}</td>
                    <td>
                      {x.re?.kind === "excluded" && (
                        <span className="tag" title={`Лукойл, карта ${x.re.card}: ${fmt(x.re.liters)} л${x.re.total ? " (общо с другите префактури за месеца)" : ""}`}>
                          не се брои{x.re.counts ? "" : " — провери (картата не се брои)"}
                        </span>
                      )}
                      {x.re?.kind === "check" && (
                        <span className="tag" title={`Лукойл за месеца: ${x.re.cards.map((c) => `карта ${c.card}: ${fmt(c.liters)} л`).join(", ")}`}>брои се — провери</span>
                      )}
                      {x.re?.kind === "own" && <span className="tag">собствен склад</span>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="muted small">
            Префактурите са прогноза спрямо Лукойл, който вече е в базата. Окончателната проверка се прави при запис и отново при всеки импорт на Лукойл.
          </p>
        </>
      )}
    </div>
  );
}
