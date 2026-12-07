import { useEffect, useMemo, useState } from "react";
import { supabase } from "../lib/supabase";
import { parseLukoilRows, summarize } from "../lib/lukoilParser.ts";
import type { LukoilRow, ParseResult } from "../lib/lukoilParser.ts";
import { Notice, errText, fmt, fmtTs, readSheetRows } from "../lib/ui";

interface ImportResult {
  total: number;
  inserted: number;
  updated: number;
  duplicates: number;
  excluded_rows: number;
  matched_rows: number;
  unmatched_rows: number;
  reinvoice_excluded?: number;
  reinvoice_review?: number;
  fuel_types?: { filled: { plate: string; fuel_type: string }[]; mixed: { plate: string }[] };
}

interface FuelCard {
  card_no: string;
  plate: string;
  valid_from: string;
  valid_to: string | null;
  count_in_allocation: boolean;
}

// Колата за реда: първо по картата (към датата), после по рег. номера от файла. Същото правило е в import_refuels.
function resolve(r: LukoilRow, cards: Map<string, FuelCard>) {
  const c = r.card ? cards.get(r.card) : undefined;
  const day = r.ts.slice(0, 10);
  if (c && day >= c.valid_from && (!c.valid_to || day <= c.valid_to))
    return { plate: c.plate, byCard: c.plate !== r.plate, excluded: !c.count_in_allocation };
  return { plate: r.plate, byCard: false, excluded: false };
}

export default function LukoilImport() {
  const [known, setKnown] = useState<Set<string>>(new Set());
  const [fileName, setFileName] = useState("");
  const [res, setRes] = useState<ParseResult | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState<ImportResult | null>(null);
  const [onlyOurs, setOnlyOurs] = useState(true);
  const [cards, setCards] = useState<Map<string, FuelCard>>(new Map());

  useEffect(() => {
    supabase
      .from("vehicles")
      .select("plate")
      .then(({ data }) => setKnown(new Set((data ?? []).map((r: { plate: string }) => r.plate))));
    supabase
      .from("fuel_cards")
      .select("card_no,plate,valid_from,valid_to,count_in_allocation")
      .then(({ data }) => setCards(new Map(((data ?? []) as FuelCard[]).map((c) => [c.card_no, c]))));
  }, []);

  async function onFile(f: File | undefined) {
    setErr(null);
    setDone(null);
    setRes(null);
    if (!f) return;
    setFileName(f.name);
    try {
      const parsed = parseLukoilRows(await readSheetRows(f));
      if (!parsed.rows.length) setErr("Не намерих редове със зареждания. Това ли е справката от Лукойл?");
      setRes(parsed);
    } catch (e) {
      setErr(`Файлът не може да се прочете: ${errText(e)}`);
    }
  }

  const sum = useMemo(() => (res ? summarize(res) : null), [res]);

  const resolved = useMemo(() => (res?.rows ?? []).map((r) => ({ r, ...resolve(r, cards) })), [res, cards]);

  // По фирми: наши / чужди редове
  const byCompany = useMemo(() => {
    const m = new Map<string, { ours: number; foreign: number; liters: number }>();
    for (const { r, plate } of resolved) {
      const k = r.company ?? "(без фирма)";
      const s = m.get(k) ?? { ours: 0, foreign: 0, liters: 0 };
      if (known.has(plate)) s.ours++;
      else s.foreign++;
      s.liters += r.liters;
      m.set(k, s);
    }
    return [...m];
  }, [resolved, known]);

  const rows = resolved.filter((x) => !onlyOurs || known.has(x.plate));
  const byCardCount = resolved.filter((x) => x.byCard).length;
  const excludedCount = resolved.filter((x) => x.excluded).length;

  async function doImport() {
    if (!res) return;
    setBusy(true);
    setErr(null);
    const { data, error } = await supabase.rpc("import_lukoil", { p_rows: res.rows, p_file: fileName });
    setBusy(false);
    if (error) return setErr(errText(error));
    setDone(data as ImportResult);
  }

  return (
    <div>
      <p className="muted">Качи „Справка за включени покупки във фактура“ (.xlsx). Преди запис ще видиш какво е разпознато.</p>

      <div className="toolbar">
        <input type="file" accept=".xlsx,.xls" onChange={(e) => onFile(e.target.files?.[0])} />
      </div>

      {err && <Notice kind="err">{err}</Notice>}

      {res && sum && (
        <>
          <div className="stats">
            <div><b>{res.invoiceNo ?? "—"}</b><span>фактура{res.invoiceDate ? ` / ${res.invoiceDate.split("-").reverse().join(".")}` : ""}</span></div>
            <div><b>{sum.rows}</b><span>реда</span></div>
            <div><b>{sum.vehicles}</b><span>МПС</span></div>
            {Object.entries(sum.byCategory).map(([cat, s]) => (
              <div key={cat}>
                <b>{fmt(s.liters)} л</b>
                <span>{cat} ({s.count})</span>
              </div>
            ))}
          </div>

          {sum.nonFuel.length > 0 && (
            <Notice kind="warn">
              Не се импортират (AdBlue и стоки):{" "}
              {sum.nonFuel.map((r) => `${r.plate_raw} – ${r.product} ${fmt(r.amount)}`).join("; ")}
            </Notice>
          )}
          {res.merged.length > 0 && (
            <Notice kind="warn">
              Повтарящи се бонове (карта + бон + стока) — количествата са събрани в един ред:{" "}
              {res.merged.map((m) => `бон ${m.receipt_no} ${m.product}, редове ${m.source_rows.join(", ")} → ${fmt(m.liters)} л`).join("; ")}
            </Notice>
          )}
          {(byCardCount > 0 || excludedCount > 0) && (
            <Notice kind="warn">
              {byCardCount > 0 && `${byCardCount} реда са свързани с кола по картата (номерът във файла е различен). `}
              {excludedCount > 0 && `${excludedCount} реда са с карта, която не се брои в разпределението: записват се, но не влизат в „Заредено“.`}
            </Notice>
          )}
          {res.skipped.length > 0 && (
            <Notice kind="warn">Пропуснати редове: {res.skipped.map((s) => `ред ${s.row} (${s.reason})`).join(", ")}</Notice>
          )}

          <table className="grid compact" style={{ maxWidth: 620 }}>
            <thead>
              <tr><th>Фирма (по картата)</th><th className="num">Наши МПС</th><th className="num">Непознати</th><th className="num">Литри</th></tr>
            </thead>
            <tbody>
              {byCompany.map(([c, s]) => (
                <tr key={c} className={s.ours === 0 ? "dim" : ""}>
                  <td>{c}</td><td className="num">{s.ours}</td><td className="num">{s.foreign}</td><td className="num">{fmt(s.liters)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <p className="muted small">„Непознати“ са МПС, които ги няма в Машини. Записват се, но не влизат в сметката.</p>

          {done ? (
            <Notice kind="ok">
              Готово: записани {done.inserted} нови реда, обновени {done.updated} (вече ги имаше)
              {done.duplicates > 0 ? `, ${done.duplicates} без промяна` : ""}. За наши машини: {done.matched_rows}, за непознати:{" "}
              {done.unmatched_rows}{done.excluded_rows > 0 ? `, не се броят по картата: ${done.excluded_rows}` : ""}.
              {(done.reinvoice_excluded ?? 0) + (done.reinvoice_review ?? 0) > 0 &&
                ` Префактури от Navision за същия месец: не се броят ${done.reinvoice_excluded ?? 0}, за проверка ${done.reinvoice_review ?? 0}.`}
              {(done.fuel_types?.filled.length ?? 0) > 0 &&
                ` Попълнен вид гориво в Машини: ${done.fuel_types!.filled.map((f) => `${f.plate} ${f.fuel_type}`).join(", ")}.`}
              {(done.fuel_types?.mixed.length ?? 0) > 0 &&
                ` Без вид гориво, защото зареждат и дизел, и бензин (попълни ръчно): ${done.fuel_types!.mixed.map((f) => f.plate).join(", ")}.`}
            </Notice>
          ) : (
            <div className="toolbar">
              <button className="btn primary" onClick={doImport} disabled={busy}>
                {busy ? "Записване…" : `Импортирай ${res.rows.length} реда`}
              </button>
            </div>
          )}

          <div className="toolbar">
            <label className="check">
              <input type="checkbox" checked={onlyOurs} onChange={(e) => setOnlyOurs(e.target.checked)} /> покажи само нашите машини
            </label>
            <span className="muted small">{rows.length} реда</span>
          </div>
          <div className="table-wrap">
            <table className="grid compact">
              <thead>
                <tr>
                  <th>Рег. номер</th><th>Фирма</th><th>Дата и час</th><th>Стока</th><th>Вид</th>
                  <th className="num">Литри</th><th className="num">Стойност</th><th>Бензиностанция</th><th>Карта</th>
                </tr>
              </thead>
              <tbody>
                {rows.map(({ r, plate, byCard, excluded }, i) => (
                  <tr key={i} className={known.has(plate) && !excluded ? "" : "dim"}>
                    <td className="mono">
                      {plate}
                      {!known.has(plate) && <span className="tag">непозната</span>}
                      {byCard && <span className="tag" title={`Във файла: ${r.plate_raw}`}>по карта</span>}
                      {excluded && <span className="tag">не се брои</span>}
                    </td>
                    <td>{r.company}</td>
                    <td>{fmtTs(r.ts)}</td>
                    <td>{r.product}</td>
                    <td><span className={`cat cat-${r.fuel_category}`}>{r.fuel_category}</span></td>
                    <td className="num">{fmt(r.liters)}</td>
                    <td className="num">{fmt(r.amount)}</td>
                    <td>{r.station}</td>
                    <td className="mono small">{r.card}</td>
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
