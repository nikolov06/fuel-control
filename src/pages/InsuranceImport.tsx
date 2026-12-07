import { useEffect, useMemo, useState } from "react";
import { supabase } from "../lib/supabase";
import { CATEGORY_LABEL, POLICY_TYPE_LABEL, parseInsuranceRows } from "../lib/insuranceParser.ts";
import type { AssetCategory, InsParseResult, PolicyType } from "../lib/insuranceParser.ts";
import { Notice, downloadXlsx, errText, fmt, readSheetRows } from "../lib/ui";

interface ImportResult {
  replaced_policies: number;
  assets_new: number;
  assets_existing: number;
  policies: number;
  items: number;
  installments: number;
  installments_paid_assumed: number;
  renewals_linked: number;
}

const today = () => new Date().toISOString().slice(0, 10);
const fmtDate = (d: string) => d.split("-").reverse().join(".");

export default function InsuranceImport() {
  const [fileName, setFileName] = useState("");
  const [res, setRes] = useState<InsParseResult | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState<ImportResult | null>(null);
  const [assumePaid, setAssumePaid] = useState(true);
  const [paidBefore, setPaidBefore] = useState(today());
  const [existing, setExisting] = useState(0);

  useEffect(() => {
    supabase.from("ins_policies").select("id", { count: "exact", head: true }).eq("source", "excel")
      .then(({ count }) => setExisting(count ?? 0));
  }, [done]);

  async function onFile(f: File | undefined) {
    setRes(null);
    setDone(null);
    setErr(null);
    if (!f) return;
    setFileName(f.name);
    try {
      setRes(parseInsuranceRows(await readSheetRows(f)));
    } catch (e) {
      setErr(errText(e));
    }
  }

  const stats = useMemo(() => {
    if (!res) return null;
    const byCat = new Map<AssetCategory, number>();
    for (const a of res.assets) byCat.set(a.category, (byCat.get(a.category) ?? 0) + 1);
    const byType = new Map<PolicyType, { n: number; premium: number }>();
    for (const p of res.policies) {
      const t = byType.get(p.policy_type) ?? { n: 0, premium: 0 };
      t.n++;
      t.premium += p.premium ?? 0;
      byType.set(p.policy_type, t);
    }
    const byYear = new Map<string, { due: number; paid: number }>();
    for (const p of res.policies)
      for (const i of p.installments) {
        if (i.cancelled) continue;
        const y = i.due_date.slice(0, 4);
        const t = byYear.get(y) ?? { due: 0, paid: 0 };
        t.due += i.amount;
        if (assumePaid && i.due_date < paidBefore) t.paid += i.amount;
        byYear.set(y, t);
      }
    return {
      byCat: [...byCat].sort((a, b) => b[1] - a[1]),
      byType: [...byType].sort((a, b) => b[1].n - a[1].n),
      byYear: [...byYear].sort(),
      items: res.policies.reduce((s, p) => s + p.items.length, 0),
      installments: res.policies.reduce((s, p) => s + p.installments.length, 0),
      skip: res.review.filter((r) => r.level === "skip"),
      warn: res.review.filter((r) => r.level === "warn"),
    };
  }, [res, assumePaid, paidBefore]);

  async function doImport() {
    if (!res) return;
    if (existing && !confirm(`В базата вече има ${existing} полици от предишен импорт. Те ще бъдат заменени. Продължаваш ли?`)) return;
    setBusy(true);
    setErr(null);
    const { data, error } = await supabase.rpc("import_insurance", {
      p_assets: res.assets,
      p_policies: res.policies,
      p_file: fileName,
      p_paid_before: assumePaid ? paidBefore : null,
    });
    setBusy(false);
    if (error) return setErr(errText(error));
    setDone(data as ImportResult);
  }

  function downloadReview() {
    if (!res) return;
    downloadXlsx(
      res.review.map((r) => ({ "Ред": r.row, "Действие": r.level === "skip" ? "не се импортира" : "провери", "Причина": r.reason, "Данни": r.text })),
      "За преглед",
      "Застраховки_за_преглед.xlsx",
    );
  }

  return (
    <div>
      <p className="muted">
        Качи файла „Застраховки“ (.xlsx). Преди запис ще видиш какво е разпознато и кои редове трябва да се прегледат.
        Видът на актива („Товарен автомобил“, „Колесен трактор“…) се пази точно както е във файла; категориите на колите от модула за гориво не се променят.
      </p>

      <div className="toolbar">
        <input type="file" accept=".xlsx,.xls" onChange={(e) => onFile(e.target.files?.[0])} />
        {existing > 0 && <span className="muted small">В базата: {existing} полици от предишен импорт</span>}
      </div>

      {err && <Notice kind="err">{err}</Notice>}

      {res && stats && (
        <>
          <div className="stats">
            <div><b>{res.rows}</b><span>реда във файла</span></div>
            <div><b>{res.policies.length}</b><span>полици</span></div>
            <div><b>{stats.items}</b><span>обекта по полици</span></div>
            <div><b>{res.assets.length}</b><span>актива</span></div>
            <div><b>{stats.installments}</b><span>вноски</span></div>
          </div>

          <div style={{ display: "flex", gap: 24, flexWrap: "wrap", alignItems: "flex-start" }}>
            <table className="grid compact" style={{ width: "auto" }}>
              <thead><tr><th>Категория</th><th className="num">Активи</th></tr></thead>
              <tbody>
                {stats.byCat.map(([c, n]) => <tr key={c}><td>{CATEGORY_LABEL[c]}</td><td className="num">{n}</td></tr>)}
              </tbody>
            </table>
            <table className="grid compact" style={{ width: "auto" }}>
              <thead><tr><th>Вид застраховка</th><th className="num">Полици</th><th className="num">Премии, EUR</th></tr></thead>
              <tbody>
                {stats.byType.map(([t, v]) => (
                  <tr key={t}><td>{POLICY_TYPE_LABEL[t]}</td><td className="num">{v.n}</td><td className="num">{fmt(v.premium)}</td></tr>
                ))}
              </tbody>
            </table>
            <table className="grid compact" style={{ width: "auto" }}>
              <thead><tr><th>Падеж в</th><th className="num">Вноски, EUR</th><th className="num">от тях платени</th></tr></thead>
              <tbody>
                {stats.byYear.map(([y, v]) => (
                  <tr key={y}><td>{y}</td><td className="num">{fmt(v.due)}</td><td className="num">{fmt(v.paid)}</td></tr>
                ))}
              </tbody>
            </table>
          </div>

          {stats.skip.length > 0 && (
            <Notice kind="err">
              Няма да се импортират ({stats.skip.length}):{" "}
              {stats.skip.map((r) => `ред ${r.row} – ${r.reason} (${r.text})`).join("; ")}
            </Notice>
          )}
          {stats.warn.length > 0 && (
            <Notice kind="warn">
              Импортират се, но провери ({stats.warn.length}). Списъкът е и в Excel.{" "}
              <button className="btn small" onClick={downloadReview}>Свали списъка за преглед</button>
            </Notice>
          )}

          <h3>Плащания</h3>
          <p className="muted small">
            Във файла плащанията почти не са отбелязвани. Ако не ги приемем за платени, всички минали вноски ще излязат като просрочени.
            Тези вноски получават бележка „прието за платено при импорта“ и могат да се коригират поотделно.
          </p>
          <div className="toolbar">
            <label className="check">
              <input type="checkbox" checked={assumePaid} onChange={(e) => setAssumePaid(e.target.checked)} />
              Вноските с падеж преди
            </label>
            <input type="date" value={paidBefore} disabled={!assumePaid} onChange={(e) => setPaidBefore(e.target.value)} />
            <span className={assumePaid ? "" : "muted"}>да се смятат за платени</span>
          </div>

          {done ? (
            <Notice kind="ok">
              Готово: {done.policies} полици, {done.items} обекта, {done.installments} вноски
              {done.installments_paid_assumed ? ` (${done.installments_paid_assumed} приети за платени до ${fmtDate(paidBefore)})` : ""}.
              Нови активи: {done.assets_new}, вече съществуващи (вкл. колите от горивото): {done.assets_existing}.
              Свързани подновявания: {done.renewals_linked}.
              {done.replaced_policies ? ` Заменени полици от предишния импорт: ${done.replaced_policies}.` : ""}
            </Notice>
          ) : (
            <div className="toolbar">
              <button className="btn primary" onClick={doImport} disabled={busy || !res.policies.length}>
                {busy ? "Записване…" : `Импортирай ${res.policies.length} полици`}
              </button>
            </div>
          )}

          <h3>Полици ({res.policies.length})</h3>
          <div className="table-wrap">
            <table className="grid compact">
              <thead>
                <tr>
                  <th>Ред</th><th>Фирма</th><th>Вид</th><th>Полица №</th><th>Застраховател</th><th>Посредник</th>
                  <th>В полза на</th><th>От</th><th>До</th><th className="num">Премия</th><th className="num">Вноски</th>
                  <th className="num">Обекти</th><th>Бележка</th>
                </tr>
              </thead>
              <tbody>
                {res.policies.slice(0, 500).map((p) => (
                  <tr key={p.key} className={p.status === "active" ? "" : "dim"}>
                    <td className="small muted">{p.source_rows[0]}</td>
                    <td>{p.company}</td>
                    <td title={p.type_raw ?? ""}>{POLICY_TYPE_LABEL[p.policy_type]}</td>
                    <td className="mono small">{p.policy_no}</td>
                    <td>{p.insurer}</td>
                    <td>{p.broker}</td>
                    <td>{p.beneficiary}</td>
                    <td>{fmtDate(p.valid_from)}</td>
                    <td>{fmtDate(p.valid_to)}</td>
                    <td className="num">{fmt(p.premium)}</td>
                    <td className="num">{p.installments.length}</td>
                    <td className="num">{p.items.length}</td>
                    <td className="small">{p.status !== "active" && <span className="tag">{p.status === "terminated" ? "прекратена" : "не се подновява"}</span>} {p.note}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {res.policies.length > 500 && <p className="muted small">Показани са първите 500. Импортират се всички.</p>}
        </>
      )}
    </div>
  );
}
