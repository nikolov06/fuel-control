// Парсер за осчетоводени фактури за покупка от Navision (.xlsx), по един файл за фирма-купувач.
//
// Структура: блокове, по един за фактура →
//   [Редактиране - Осчетоводена фактура за покупка - PVI0059154 ∙ <доставчик>]
//   [заглавен ред: Вид, No., Описание, Количество, Код единица мярка, ..., Сума за ред Без ДДС, ..., Дата на осчетоводяване]
//   редове с Вид = "Артикул"
//
// Колоните се търсят по име във всеки блок, не по позиция.

import { normalizePlate, str, toNum, toTs } from "./lukoilParser.ts";

export interface NavisionRow {
  invoice_no: string;
  supplier: string;
  line_no: number;              // пореден ред "Артикул" във фактурата (от 1), заедно с редовете в БР
  item_no: string | null;       // "No."
  description: string;
  plate: string | null;         // рег. номер от описанието (нормализиран)
  fuel_hint: "Дизел" | "Бензин" | null; // само ако описанието го казва
  ts: string;                   // дата на осчетоводяване, 12:00
  liters: number;
  unit: string;
  amount: number | null;        // "Сума за ред Без ДДС"
  unit_cost: number | null;     // "Пряка ед. себест. Без ДДС"
  discount_pct: number | null;  // "Отст. за ред %"
  source_row: number;
}

export interface NavisionParseResult {
  rows: NavisionRow[];          // мярка Л: импортират се
  pieces: NavisionRow[];        // мярка БР (масла): показват се, не се импортират
  skipped: { row: number; reason: string; values: unknown[] }[];
  invoices: { invoice_no: string; supplier: string; lines: number }[];
  columns: string[];            // заглавният ред, както е във файла
}

const BLOCK_RE = /Осчетоводена\s+фактура\s+за\s+покупка\s*[-–—]\s*(\S+)\s*[∙·•|]\s*(.+?)\s*$/i;

type Col = "kind" | "no" | "desc" | "qty" | "unit" | "amount" | "cost" | "disc" | "date";
const COLS: [Col, RegExp][] = [
  ["kind", /^вид$/],
  ["no", /^no\.?$|^№$/],
  ["desc", /^описание$/],
  ["qty", /^количество$/],
  ["unit", /^код\s+единица\s+мярка$/],
  ["amount", /^сума\s+за\s+ред\s+без\s+ддс$/],
  ["cost", /^пряка\s+ед\.?\s*себест\.?\s+без\s+ддс$/],
  ["disc", /^отст\.?\s+за\s+ред\s*%$/],
  ["date", /^дата\s+на\s+осчетоводяване$/],
];
const REQUIRED: Col[] = ["kind", "desc", "qty", "unit", "amount", "date"];
const COL_LABEL: Record<Col, string> = {
  kind: "Вид", no: "No.", desc: "Описание", qty: "Количество", unit: "Код единица мярка",
  amount: "Сума за ред Без ДДС", cost: "Пряка ед. себест. Без ДДС", disc: "Отст. за ред %", date: "Дата на осчетоводяване",
};

const norm = (v: unknown) => (str(v) ?? "").toLowerCase().replace(/\s+/g, " ");

function headerMap(cells: unknown[]): Partial<Record<Col, number>> | null {
  const m: Partial<Record<Col, number>> = {};
  cells.forEach((c, i) => {
    const t = norm(c);
    for (const [k, re] of COLS) if (m[k] === undefined && re.test(t)) m[k] = i;
  });
  return m.kind !== undefined && m.desc !== undefined ? m : null;
}

// Рег. номер от описанието: "ГОРИВО СВ 1564 НВ", "ДАЧИЯ ДЪСТЪР В4913НТ" -> CB1564HB / B4913HT
export function plateFromDescription(desc: string): string | null {
  const t = desc.toUpperCase().replace(/ГОРИВО/g, " ");
  // само буквите, които се срещат в номерата, стават латиница; другите кирилски остават и пазят границата на думата
  const lat = t.replace(/[АВЕКМНОРСТУХ]/g, (c) => normalizePlate(c));
  const m = lat.match(/(?<![A-ZА-Я0-9])([A-Z]{1,2})\s*-?\s*(\d{4})\s*-?\s*([A-Z]{1,2})(?![A-ZА-Я0-9])/);
  return m ? `${m[1]}${m[2]}${m[3]}` : null;
}

export function fuelFromDescription(desc: string): "Дизел" | "Бензин" | null {
  const d = desc.toUpperCase();
  if (d.includes("БЕНЗИН")) return "Бензин";
  if (d.includes("ДИЗЕЛ")) return "Дизел";
  return null;
}

// Мярка: Л -> литри, БР -> бройки, друго -> не се знае
function unitKind(u: string | null): "L" | "PCS" | null {
  const x = (u ?? "").toUpperCase().replace(/[\s.]/g, "");
  if (["Л", "L", "ЛТ", "ЛИТЪР", "ЛИТРА"].includes(x)) return "L";
  if (["БР", "PCS", "БРОЙ", "БРОЯ"].includes(x)) return "PCS";
  return null;
}

export function parseNavisionRows(sheet: unknown[][]): NavisionParseResult {
  const rows: NavisionRow[] = [];
  const pieces: NavisionRow[] = [];
  const skipped: NavisionParseResult["skipped"] = [];
  const invoices: NavisionParseResult["invoices"] = [];

  let inv: { invoice_no: string; supplier: string; lines: number } | null = null;
  let col: Partial<Record<Col, number>> | null = null;
  let columns: string[] = [];

  sheet.forEach((cells, idx) => {
    const excelRow = idx + 1;
    const joined = cells.map((c) => str(c) ?? "").filter(Boolean).join(" ");
    const bm = joined.match(BLOCK_RE);
    if (bm) {
      inv = { invoice_no: bm[1], supplier: bm[2].replace(/\s+/g, " "), lines: 0 };
      invoices.push(inv);
      return;
    }
    if (!inv) return;

    // Заглавният ред е след първия блок (в примерите от 10.2026 — само веднъж на файл) и важи до следващото заглавие
    const h = headerMap(cells);
    if (h) {
      const missing = REQUIRED.filter((k) => h[k] === undefined);
      if (missing.length)
        throw new Error(`Фактура ${inv.invoice_no} (ред ${excelRow}): липсват колони ${missing.map((k) => `„${COL_LABEL[k]}“`).join(", ")}`);
      col = h;
      columns = cells.map((c) => str(c)).filter((c): c is string => !!c);
      return;
    }
    if (!col) return;

    const get = (k: Col) => (col![k] === undefined ? null : cells[col![k]!]);
    const kind = str(get("kind"));
    if (!kind) return;
    if (kind.toLowerCase() !== "артикул") {
      skipped.push({ row: excelRow, reason: `вид „${kind}“`, values: cells });
      return;
    }
    inv.lines++;
    const line_no = inv.lines;

    const description = str(get("desc")) ?? "";
    const qty = toNum(get("qty"));
    const unit = str(get("unit")) ?? "";
    const day = toTs(get("date"));
    const uk = unitKind(unit);
    if (qty === null || !day) {
      skipped.push({ row: excelRow, reason: qty === null ? "липсва количество" : "неразпозната дата", values: cells });
      return;
    }
    if (!uk) {
      skipped.push({ row: excelRow, reason: `мярка „${unit || "—"}“`, values: cells });
      return;
    }

    const row: NavisionRow = {
      invoice_no: inv.invoice_no,
      supplier: inv.supplier,
      line_no,
      item_no: str(get("no")),
      description,
      plate: plateFromDescription(description),
      fuel_hint: fuelFromDescription(description),
      ts: `${day.slice(0, 10)} 12:00:00`,
      liters: qty,
      unit,
      amount: toNum(get("amount")),
      unit_cost: toNum(get("cost")),
      discount_pct: toNum(get("disc")),
      source_row: excelRow,
    };
    (uk === "L" ? rows : pieces).push(row);
  });

  if (!invoices.length)
    throw new Error("Не е намерен ред „Осчетоводена фактура за покупка - … ∙ …“. Това файл от Navision ли е?");
  if (!col) throw new Error("Не е намерен заглавен ред (Вид, No., Описание, Количество, …)");
  return { rows, pieces, skipped, invoices, columns };
}

// Име на фирма за сравнение (като norm_company в базата): 'КРИСТЕРА АГРО ЕООД' -> 'КРИСТЕРААГРО'
export function normCompany(s: string | null | undefined): string {
  return (s ?? "")
    .toUpperCase()
    .replace(/(^|[^А-ЯA-Z])(ЕООД|ООД|ЕАД|АД|ЕТ|ДЗЗД)(?=[^А-ЯA-Z]|$)/g, "$1")
    .replace(/[^А-ЯA-Z0-9]/g, "");
}

export const GROUP_SUPPLIERS = ["КРИСТЕРААГРО", "БДАГРИ", "АГРООЙЛКОНСУЛТ"];
export const isGroupSupplier = (s: string | null | undefined) => GROUP_SUPPLIERS.includes(normCompany(s));

// ---------- Префактури срещу Лукойл (същото правило е в reconcile_reinvoices) ----------
export type Reinvoice =
  | { kind: "excluded"; card: string; liters: number; counts: boolean; total: boolean }
  | { kind: "check"; lukoil: number; cards: { card: string; liters: number }[] }
  | { kind: "own" };

export interface LukoilCardRow { plate: string | null; card: string | null; liters: number; ts: string; excluded: boolean; fuel_category: string | null }

// За всяка кола и месец: всяка префактура поотделно срещу сбора на всяка карта (една карта — една префактура);
// ако нищо не съвпадне и са няколко, общият им сбор; останалите: "провери", ако има карта, непокрита от префактура,
// иначе "собствен склад".
// Връща резултат за всеки ред на същата позиция; null, ако доставчикът не е от групата или няма кола.
export function forecastReinvoices(
  rows: { plate: string | null; liters: number; ts: string; supplier: string }[],
  lukoil: LukoilCardRow[],
): (Reinvoice | null)[] {
  const out: (Reinvoice | null)[] = rows.map(() => null);
  const groups = new Map<string, number[]>();
  rows.forEach((r, i) => {
    if (!r.plate || !isGroupSupplier(r.supplier)) return;
    const k = `${r.plate}|${r.ts.slice(0, 7)}`;
    groups.set(k, [...(groups.get(k) ?? []), i]);
  });
  for (const [k, idx] of groups) {
    const [plate, ym] = k.split("|");
    const cards = new Map<string, { liters: number; counts: boolean }>();
    for (const l of lukoil) {
      if (l.plate !== plate || l.ts.slice(0, 7) !== ym || !["Дизел", "Бензин"].includes(l.fuel_category ?? "Дизел")) continue;
      const c = cards.get(l.card ?? "—") ?? { liters: 0, counts: true };
      c.liters += Number(l.liters);
      c.counts &&= !l.excluded;
      cards.set(l.card ?? "—", c);
    }
    const sorted = [...cards].sort(([a], [b]) => a.localeCompare(b));
    const used = new Set<string>();
    for (const i of idx) {
      const hit = sorted.find(([card, c]) => !used.has(card) && Math.abs(c.liters - rows[i].liters) <= 0.01);
      if (hit) {
        used.add(hit[0]);
        out[i] = { kind: "excluded", card: hit[0], liters: hit[1].liters, counts: hit[1].counts, total: false };
      }
    }
    if (!used.size && idx.length > 1) {
      const total = idx.reduce((s, i) => s + rows[i].liters, 0);
      const hit = sorted.find(([, c]) => Math.abs(c.liters - total) <= 0.01);
      if (hit) for (const i of idx) out[i] = { kind: "excluded", card: hit[0], liters: hit[1].liters, counts: hit[1].counts, total: true };
    }
    // "Провери" само ако е останала карта, непокрита от префактура; иначе целият Лукойл е обяснен
    const left = idx.some((i) => out[i]?.kind === "excluded" && (out[i] as { total: boolean }).total)
      ? [] : sorted.filter(([card]) => !used.has(card));
    const leftTotal = left.reduce((s, [, c]) => s + c.liters, 0);
    for (const i of idx)
      if (!out[i]) out[i] = left.length
        ? { kind: "check", lukoil: leftTotal, cards: left.map(([card, c]) => ({ card, liters: c.liters })) }
        : { kind: "own" };
  }
  return out;
}
