// Парсер за файла „Застраховки“ (лист „Застраховки - списък“)
//
// Вход: редовете на листа като масив от масиви (readSheetRows от ui.tsx).
// Изход: активи, полици (с обектите и вноските им) и списък за преглед.
//
// Правила:
//  - Ред с премия (колона „Евро“) започва нова полица. Ред без премия е още един обект
//    към последната полица със същия номер над него.
//  - Видът на актива се пази точно както е във файла (счетоводният термин).
//    Категорията е само за групиране и не променя категорията на колите от модула за гориво.
//  - Вноски: датите от колоните „дата на вн.“; сума = премия / брой (разликата от закръглянето е в последната).

export type AssetCategory = "car" | "truck" | "machinery" | "building" | "crop" | "other";
export type PolicyType = "casco" | "mtpl" | "property" | "crop" | "accident" | "other";
export type PolicyStatus = "active" | "terminated" | "not_renewed";
export type AssetStatus = "active" | "for_sale" | "sold" | "scrapped";

export interface InsAsset {
  key: string;
  category: AssetCategory;
  reg_no: string | null;
  name: string;
  asset_type: string | null;
  company: string | null;
  crop: string | null;
  season: string | null;
  status: AssetStatus | null;     // само ако файлът казва, че е продаден/бракуван
  status_date: string | null;
}

export interface InsInstallment {
  seq: number;
  due_date: string;
  amount: number;
  cancelled: boolean;
}

export interface InsPolicy {
  key: string;
  policy_no: string;
  company: string;
  policy_type: PolicyType;
  type_raw: string | null;
  insurer: string | null;
  insurer_raw: string | null;
  broker: string | null;
  broker_raw: string | null;
  beneficiary: string | null;
  beneficiary_raw: string | null;
  loan_ref: string | null;
  pledge_until: string | null;
  valid_from: string;
  valid_to: string;
  premium: number | null;
  currency: string;
  installments_count: number;
  status: PolicyStatus;
  note: string | null;
  source_rows: number[];
  items: { asset_key: string; sum_insured: number | null; row: number }[];
  installments: InsInstallment[];
}

export interface ReviewRow {
  row: number;                    // ред в Excel
  level: "skip" | "warn";         // skip = не се импортира; warn = импортира се, но провери
  reason: string;
  text: string;
}

export interface InsParseResult {
  assets: InsAsset[];
  policies: InsPolicy[];
  review: ReviewRow[];
  rows: number;
}

// ---------- Колони (A = 0) ----------
const C = {
  company: 0, note1: 1, note2: 2, beneficiary: 3, loan: 4, pledge: 5, insurer: 6, type: 7, policy: 8,
  reg: 9, kind: 10, model: 11, sum: 12, broker: 13, currency: 14, premium: 15, count: 16,
  from: 17, to: 18, d1: 19, d2: 20, d3: 21, d4: 22, debit: 25, paid: 26, paidDate: 27, comment: 28,
};

// ---------- Помощни ----------
const pad = (n: number) => String(n).padStart(2, "0");
const iso = (y: number, m: number, d: number) => `${y}-${pad(m)}-${pad(d)}`;

function validYmd(y: number, m: number, d: number): string | null {
  if (y < 1990 || y > 2100 || m < 1 || m > 12 || d < 1) return null;
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return d > last ? null : iso(y, m, d);
}

function str(v: unknown): string {
  if (v === null || v === undefined) return "";
  if (v instanceof Date) return toDate(v) ?? "";
  return String(v).replace(/\s+/g, " ").trim();
}

function num(v: unknown): number | null {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  const s = str(v).replace(/\s/g, "").replace(",", ".");
  if (!s) return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

/** Дата от Excel: Date, сериен номер или текст (1.7.2024, 17.06 2025, 30.062025). Грешна → null. */
export function toDate(v: unknown): string | null {
  if (v === null || v === undefined || v === "") return null;
  if (v instanceof Date) {
    if (Number.isNaN(v.getTime())) return null;
    const d = new Date(v.getTime() + 12 * 3600e3); // SheetJS понякога дава 23:59:59 на предния ден
    return validYmd(d.getFullYear(), d.getMonth() + 1, d.getDate());
  }
  if (typeof v === "number") {
    if (v < 20000 || v > 80000) return null;
    const d = new Date(Date.UTC(1899, 11, 30) + Math.round(v) * 86400e3);
    return validYmd(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate());
  }
  const s = str(v);
  const m = s.match(/(\d{1,2})\s*\.\s*(\d{1,2})\s*[.\s]?\s*(\d{4})/);
  if (m) return validYmd(+m[3], +m[2], +m[1]);
  const i = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (i) return validYmd(+i[1], +i[2], +i[3]);
  return null;
}

/** „Изтича лиз/залог“: дата, 11.2025 като число, „м.08.2025“ → последния ден на месеца */
function toMonthEnd(v: unknown): string | null {
  if (v === null || v === undefined || v === "") return null;
  if (v instanceof Date) return toDate(v);
  if (typeof v === "number") {
    if (v > 20000) return toDate(v);
    const m = Math.floor(v);
    const y = Math.round((v - m) * 10000);
    if (m >= 1 && m <= 12 && y > 1990) return iso(y, m, new Date(Date.UTC(y, m, 0)).getUTCDate());
    return null;
  }
  const s = str(v);
  const full = toDate(s);
  if (full) return full;
  const mm = s.match(/(\d{1,2})\s*\.\s*(\d{4})/);
  if (mm) {
    const m = +mm[1], y = +mm[2];
    if (m >= 1 && m <= 12) return iso(y, m, new Date(Date.UTC(y, m, 0)).getUTCDate());
  }
  return null;
}

function addMonths(d: string, months: number): string {
  const [y, m, day] = d.split("-").map(Number);
  const t = new Date(Date.UTC(y, m - 1 + months, 1));
  const last = new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth() + 1, 0)).getUTCDate();
  return iso(t.getUTCFullYear(), t.getUTCMonth() + 1, Math.min(day, last));
}
function addDays(d: string, days: number): string {
  const [y, m, day] = d.split("-").map(Number);
  const t = new Date(Date.UTC(y, m - 1, day + days));
  return iso(t.getUTCFullYear(), t.getUTCMonth() + 1, t.getUTCDate());
}

const LAT_TO_CYR: Record<string, string> = { A: "А", B: "В", E: "Е", K: "К", M: "М", H: "Н", O: "О", P: "Р", C: "С", T: "Т", X: "Х" };
const CYR_TO_LAT: Record<string, string> = { А: "A", В: "B", Е: "E", К: "K", М: "M", Н: "H", О: "O", Р: "P", С: "C", Т: "T", У: "Y", Х: "X" };

/** Рег. № като в модула за гориво: 'СВ 1518 КЕ' → 'CB1518KE' */
export function normalizeReg(p: string): string {
  return p.toUpperCase().replace(/[АВЕКМНОРСТУХ]/g, (c) => CYR_TO_LAT[c] ?? c).replace(/[\s\-.]/g, "");
}

/** Фирма: 'КОМЕРСЕООД' → 'КОМЕРС ЕООД', 'ДИАСВЕТ EООД' (латинско E) → кирилица */
export function cleanCompany(v: unknown): string {
  let s = str(v).toUpperCase().replace(/[ABEKMHOPCTX]/g, (c) => LAT_TO_CYR[c] ?? c);
  s = s.replace(/\s*-\s*/g, " - ").replace(/\s+/g, " ").trim();
  if (!/\s(ЕООД|ООД|ЕАД|АД)$/.test(s)) s = s.replace(/(ЕООД|ЕАД|ООД)$/, " $1").replace(/\s+/g, " ");
  return s;
}

const LEGAL = /(^|\s)(ЗАД|ЗК|ЕООД|ООД|ЕАД|АД)(?=\s|$|,)/g;
function cleanName(v: unknown): string {
  return str(v).toUpperCase().replace(LEGAL, " ").replace(/\s+/g, " ").trim();
}

export function canonInsurer(raw: string): string | null {
  const s = cleanName(raw);
  if (!s) return null;
  const known: [RegExp, string][] = [
    [/АЛИАНЦ/, "АЛИАНЦ"], [/ДЖЕНЕРАЛИ/, "ДЖЕНЕРАЛИ"], [/УНИКА/, "УНИКА"], [/ГРУПАМА/, "ГРУПАМА"],
    [/ОЗК/, "ОЗК"], [/ДЗИ/, "ДЗИ"], [/АРМЕЕЦ/, "АРМЕЕЦ"], [/БУЛСТРАД/, "БУЛСТРАД"], [/ЛЕВ ИНС/, "ЛЕВ ИНС"],
    [/ПОРШЕ/, "ПОРШЕ ЗАСТРАХОВАНЕ"], [/COVERDRON/, "COVERDRON"],
  ];
  return known.find(([r]) => r.test(s))?.[1] ?? s;
}

export function canonBroker(raw: string): string | null {
  const s = cleanName(raw);
  if (!s) return null;
  const known: [RegExp, string][] = [
    [/ДЖЕНЕРАЛ БРОКЕР КЛУБ/, "ДЖЕНЕРАЛ БРОКЕР КЛУБ"],
    [/ЛЕВ ИНС.*ДЖЕНЕРАЛ БРОКЕР/, "ДЖЕНЕРАЛ БРОКЕР"],
    [/^ДЖЕНЕРАЛ БРОКЕР$/, "ДЖЕНЕРАЛ БРОКЕР"],
    [/ДЖЕНЕРАЛИ ЗАСТРАХОВАНЕ/, "ДЖЕНЕРАЛИ (директно)"],
    [/УНИКРЕДИТ/, "УНИКРЕДИТ ЗАСТРАХОВАТЕЛЕН БРОКЕР"],
    [/ОТП ЗАСТРАХОВАТЕЛЕН/, "ОТП ЗАСТРАХОВАТЕЛЕН БРОКЕР"],
    [/ОББ ЗАСТРАХОВАТЕЛЕН|^ОББ$/, "ОББ ЗАСТРАХОВАТЕЛЕН БРОКЕР"],
    [/ПОРШЕ/, "ПОРШЕ ИНШУРЪНС БРОКЕР"],
    [/^КОМЕРС/, "КОМЕРС"],
    [/^ЕУРАТЕК/, "ЕУРАТЕК"],
    [/^АЛИАНЦ$/, "АЛИАНЦ (директно)"],
    [/^ГРУПАМА$/, "ГРУПАМА (директно)"],
    [/^АРМЕЕЦ$/, "АРМЕЕЦ (директно)"],
  ];
  return known.find(([r]) => r.test(s))?.[1] ?? s;
}

/** „В полза“: банка/лизинг/ДФЗ. Връща и дата „ДО …“, ако е вписана в текста. */
export function parseBeneficiary(raw: string): { name: string | null; until: string | null; sold: boolean } {
  const s = str(raw).toUpperCase();
  if (!s) return { name: null, until: null, sold: false };
  // не е ползващо лице, а бележка за статуса
  if (/ПРОДАДЕН|ОСВОБОДЕН ЗАЛОГ|БРАКУВАН|ПРОДАЖБА|ЛИЧНО|РАЗЧЕТ/.test(s)) return { name: null, until: null, sold: /ПРОДАДЕН/.test(s) };
  const until = (() => {
    const m = s.match(/ДО\s+(\d{1,2}\.\d{1,2}\.\d{4})/);
    return m ? toDate(m[1]) : null;
  })();
  const dfz = /ДФЗ/.test(s);
  let bank: string | null = null;
  if (/ОББ ИНТЕРЛИЙЗ/.test(s)) bank = "ОББ ИНТЕРЛИЙЗ";
  else if (/ОББ/.test(s)) bank = "ОББ";
  else if (/ДСК/.test(s)) bank = "БАНКА ДСК";
  else if (/АЛИАНЦ/.test(s)) bank = /ЛИЗИНГ/.test(s) ? "АЛИАНЦ ЛИЗИНГ" : "АЛИАНЦ БАНК";
  else if (/УНИКРЕДИТ/.test(s)) bank = /ЛИЗИНГ/.test(s) ? "УНИКРЕДИТ ЛИЗИНГ" : "УНИКРЕДИТ БУЛБАНК";
  else if (/ОТП/.test(s)) bank = "ОТП ЛИЗИНГ";
  else if (/ЕУРАТЕК|ЕУТОТЕК/.test(s)) bank = "ЕУРАТЕК ФИНАНС";
  else if (/ПОРШЕ/.test(s)) bank = "ПОРШЕ ЛИЗИНГ";
  const name = dfz ? (bank ? `ДФЗ / ${bank}` : "ДФЗ") : bank ?? s.replace(/\s+/g, " ").trim();
  return { name, until, sold: false };
}

export function policyType(h: string): PolicyType {
  const s = h.toUpperCase();
  if (/КУЛТ|ДЪЖД/.test(s)) return "crop";
  if (/КАСКО/.test(s)) return "casco";
  if (/^ГО([^А-Я]|$)|ГРАЖДАНСКА/.test(s)) return "mtpl";
  if (/ПОЖАР|ИМУЩЕСТВО|КРАЖБА|БЕДСТВИЯ/.test(s)) return "property";
  if (/ЗЛОПОЛУКА/.test(s)) return "accident";
  return "other";
}

function category(kind: string, model: string, ptype: PolicyType): AssetCategory {
  if (ptype === "crop") return "crop";
  const t = `${kind} ${model}`.toLowerCase();
  if (/ремарке|дрон|движими вещи|зърно (на склад|в бази)|стоки/.test(t)) return "other";
  if (/лек автомобил|товарен автомобил|пасат/.test(t)) return "car";
  if (/сград|база|склад|съоръж|пивот|помп|нагн|обект|поливн|дъждов|хидрант|линии|тръбопровод|трафо|имущество|росица|модерниз|зърнобаза|зърносуш|^с\.|кардам|девня|градинарово/.test(t))
    return "building";
  return "machinery";
}

function cleanCrop(v: string): string {
  return v.toUpperCase()
    .replace(/ЗЕМ(ЕДЕЛСКИ)?\.?\s*КУЛТ[А-Я]*/g, "")
    .replace(/\s*,\s*/g, ", ").replace(/\s+И\s+/g, ", ")
    .replace(/\s+/g, " ").replace(/^[\s,/]+|[\s,/]+$/g, "");
}

/** Стопанска година по началото на полицата: от 1 септември нататък → следващата реколта */
function season(from: string): string {
  const [y, m] = from.split("-").map(Number);
  return m >= 9 ? `${y}/${y + 1}` : `${y - 1}/${y}`;
}

function policyKey(v: unknown): string {
  return str(v).toUpperCase().replace(/^ЗП\s*/, "").replace(/[№\s]/g, "");
}

function regFrom(v: unknown): string | null {
  const s = str(v);
  if (!s || /^(НЯМА|NO|-+|ПО ОПИС|БЕЗ( РЕГ.*)?)$/i.test(s.replace(/\s+/g, " ").trim())) return null;
  const ser = s.match(/СЕР\.?\s*№?\s*([\w-]+)/i);
  if (ser) return `SN-${ser[1].toUpperCase()}`;
  const first = s.split("/")[0];
  const r = normalizeReg(first);
  return r.length >= 4 ? r : null;
}

function firstDateIn(s: string): string | null {
  const m = s.match(/\d{1,2}\.\d{1,2}\.\d{4}/);
  return m ? toDate(m[0]) : null;
}

// ---------- Основна функция ----------
export function parseInsuranceRows(rows: unknown[][]): InsParseResult {
  const review: ReviewRow[] = [];
  const assets = new Map<string, InsAsset>();
  const policies: InsPolicy[] = [];
  const lastByNo = new Map<string, InsPolicy>();
  let count = 0;

  const start = str(rows[0]?.[0]).toLowerCase().startsWith("фирма") ? 1 : 0;

  for (let i = start; i < rows.length; i++) {
    const r = rows[i] ?? [];
    if (!r.some((v) => str(v) !== "")) continue;
    count++;
    const rowNo = i + 1;
    const say = (level: ReviewRow["level"], reason: string) =>
      review.push({ row: rowNo, level, reason, text: [str(r[C.company]), str(r[C.type]), str(r[C.policy]), str(r[C.reg]), str(r[C.kind]), str(r[C.model])].filter(Boolean).join(" | ") });

    const company = cleanCompany(r[C.company]);
    const noRaw = str(r[C.policy]);
    const no = policyKey(r[C.policy]);
    const premium = num(r[C.premium]);
    const notes = [r[C.note1], r[C.note2], r[C.debit], r[C.comment]].map(str).filter(Boolean);
    const noteText = notes.join("; ");

    // ----- полица: нова или продължение -----
    let p: InsPolicy | undefined;
    // Премията е на втория ред на полицата, а първият е без премия: попълва се първият
    const prev = no ? lastByNo.get(no) : undefined;
    const twin = premium !== null && premium !== 0 && prev && prev.premium === null
      && prev.policy_type === policyType(str(r[C.type])) && prev.valid_from === toDate(r[C.from]) ? prev : undefined;
    if (twin) {
      p = twin;
      p.source_rows.push(rowNo);
      p.premium = Math.round(premium! * 100) / 100;
      const n = Math.max(1, Math.round(num(r[C.count]) ?? 1));
      const dates = [C.d1, C.d2, C.d3, C.d4].map((c) => toDate(r[c])).filter((d): d is string => !!d);
      const ds = dates.length ? dates : [p.valid_from];
      const cnt = Math.max(n, ds.length);
      const step = Math.max(1, Math.floor(12 / cnt));
      while (ds.length < cnt) ds.push(addMonths(ds[ds.length - 1], step));
      const base = Math.round((p.premium / cnt) * 100) / 100;
      p.installments_count = cnt;
      p.installments = ds.map((d, k) => ({
        seq: k + 1, due_date: d, cancelled: false,
        amount: k === cnt - 1 ? Math.round((p!.premium! - base * (cnt - 1)) * 100) / 100 : base,
      }));
      // премахва предупреждението „полица без премия“ за първия ред
      const w = review.findIndex((x) => x.row === p!.source_rows[0] && x.reason === "полица без премия");
      if (w >= 0) review.splice(w, 1);
    } else if ((premium === null || premium === 0) && no && lastByNo.has(no)) {
      p = lastByNo.get(no)!;
      p.source_rows.push(rowNo);
      if (noteText && !(p.note ?? "").includes(noteText)) p.note = [p.note, noteText].filter(Boolean).join("; ");
    } else {
      if (!company) { say("skip", "няма фирма"); continue; }
      if (!no) { say("skip", "няма номер на полица"); continue; }
      const typeRaw = str(r[C.type]);
      const ptype = policyType(typeRaw);

      let from = toDate(r[C.from]);
      let to = toDate(r[C.to]);
      const instDates = [C.d1, C.d2, C.d3, C.d4].map((c) => toDate(r[c])).filter((d): d is string => !!d);
      if (!from && str(r[C.from]) && !to) { say("skip", `грешна дата „валидна от“: ${str(r[C.from])}`); continue; }
      if (!from && to) { from = addDays(addMonths(to, -12), 1); say("warn", "няма/грешна дата „валидна от“ — изчислена от „валидна до“"); }
      if (!from && instDates.length) { from = instDates[0]; say("warn", "няма дата „валидна от“ — взета е датата на първата вноска"); }
      if (!from) { say("skip", "няма дати на полицата"); continue; }
      if (!to || to < from) {
        if (to && to < from) say("warn", `„валидна до“ (${to}) е преди „валидна от“ — приета е 1 година`);
        else if (premium !== null) say("warn", "няма дата „валидна до“ — приета е 1 година");
        to = addDays(addMonths(from, 12), -1);
      }
      if (premium === null) say("warn", "полица без премия");
      if (+from.slice(0, 4) < 2020) say("warn", `подозрителна година на „валидна от“: ${from}`);
      if (typeof r[C.policy] === "number" || /0{6,}$/.test(no)) say("warn", "номерът на полицата е въведен като число и може да е с изгубени цифри");

      const ben = parseBeneficiary(str(r[C.beneficiary]));
      const pledgeRaw = r[C.pledge];
      const pledge = toMonthEnd(pledgeRaw) ?? ben.until;
      if (str(pledgeRaw) && !toMonthEnd(pledgeRaw) && !/ПОДНОВЯВА/i.test(str(pledgeRaw))) say("warn", `неразпозната дата „Изтича лиз/залог“: ${str(pledgeRaw)}`);
      if (/ПОДНОВЯВА/i.test(str(pledgeRaw))) notes.push(str(pledgeRaw).toLowerCase());

      const cur = str(r[C.currency]).toUpperCase();
      if (cur && !/EUR|ЕUR/.test(cur)) say("warn", `валута „${str(r[C.currency])}“ — сумата е взета от колона „Евро“`);

      const benRaw = str(r[C.beneficiary]);
      if (benRaw && !ben.name) notes.push(benRaw);
      const all = notes.join("; ");
      const status: PolicyStatus = /прекрат/i.test(all) ? "terminated"
        : /не\s+(се\s+)?подновява|няма да се подновява|да не се подновява|не подновяваме/i.test(all) ? "not_renewed" : "active";

      // ----- вноски -----
      let n = Math.max(1, Math.round(num(r[C.count]) ?? 1));
      const installments: InsInstallment[] = [];
      if (premium !== null && premium !== 0) {
        let dates = instDates;
        if (dates.length && dates.length !== n) {
          say("warn", `броят вноски (${n}) не съвпада с датите (${dates.length})`);
          if (dates.length > n) n = dates.length;
        }
        if (!dates.length) dates = [from];
        const step = Math.max(1, Math.floor(12 / n));
        while (dates.length < n) dates = [...dates, addMonths(dates[dates.length - 1], step)];
        const total = Math.round(premium * 100) / 100;
        const base = Math.round((total / n) * 100) / 100;
        for (let k = 1; k <= n; k++) {
          installments.push({
            seq: k, due_date: dates[k - 1],
            amount: k === n ? Math.round((total - base * (n - 1)) * 100) / 100 : base,
            cancelled: false,
          });
        }
        if (n >= 4 && /(четвърта|4-?та)\s+вноска\s+няма да се плаща/i.test(all)) installments[3].cancelled = true;
      }

      const insurerRaw = str(r[C.insurer]);
      const brokerRaw = str(r[C.broker]);
      if (!insurerRaw) say("warn", "няма застраховател");
      p = {
        key: `P${policies.length + 1}`,
        policy_no: noRaw.replace(/\s+/g, " "),
        company, policy_type: ptype, type_raw: typeRaw || null,
        insurer: canonInsurer(insurerRaw), insurer_raw: insurerRaw || null,
        broker: canonBroker(brokerRaw), broker_raw: brokerRaw || null,
        beneficiary: ben.name, beneficiary_raw: str(r[C.beneficiary]) || null,
        loan_ref: str(r[C.loan]) || null,
        pledge_until: pledge,
        valid_from: from, valid_to: to,
        premium: premium === null ? null : Math.round(premium * 100) / 100,
        currency: "EUR",
        installments_count: n,
        status,
        note: notes.join("; ") || null,
        source_rows: [rowNo],
        items: [],
        installments,
      };
      policies.push(p);
      lastByNo.set(no, p);
    }

    // ----- обект (актив) -----
    const kind = str(r[C.kind]);
    const model = str(r[C.model]);
    const reg = regFrom(r[C.reg]);
    const cat = category(kind, model, p.policy_type);
    const sum = num(r[C.sum]);
    if (!kind && !model && !reg) {
      if (premium !== null) say("warn", "редът няма обект (рег. №, вид, марка)");
      continue;
    }

    let a: InsAsset;
    const allNotes = [r[C.note1], r[C.note2], r[C.comment], r[C.beneficiary]].map(str).join(" ");
    const sold = /продаден/i.test(allNotes);
    const scrapped = /бракуван/i.test(allNotes);
    const forSale = /за продажба|предвиден за продажба/i.test(allNotes);
    const status: AssetStatus | null = scrapped ? "scrapped" : sold ? "sold" : forSale ? "for_sale" : null;
    const statusDate = status === "sold" || status === "scrapped" ? firstDateIn(allNotes.slice(allNotes.search(/продаден|бракуван/i))) : null;

    if (cat === "crop") {
      const crop = cleanCrop(kind || model) || "НЕПОСОЧЕНА";
      const s = season(p.valid_from);
      const key = `C|${p.company}|${crop}|${s}`;
      a = assets.get(key) ?? { key, category: "crop", reg_no: null, name: crop, asset_type: kind || model, company: p.company, crop, season: s, status: null, status_date: null };
    } else if (reg) {
      const key = `R|${reg}`;
      a = assets.get(key) ?? { key, category: cat, reg_no: reg, name: model || kind, asset_type: kind || null, company: company || p.company, crop: null, season: null, status: null, status_date: null };
      if (!a.asset_type && kind) a.asset_type = kind;
      if ((!a.name || a.name === a.asset_type) && model) a.name = model;
    } else {
      // без рег. №: видът е описанието (напр. „Обект 1, м-ст Лонгоза…“), марката/мястото се добавя
      const name = kind && model ? `${kind} — ${model}` : kind || model;
      const key = `N|${cat}|${p.company}|${name.toUpperCase()}`;
      a = assets.get(key) ?? { key, category: cat, reg_no: null, name, asset_type: kind || null, company: p.company, crop: null, season: null, status: null, status_date: null };
    }
    if (status) { a.status = status; a.status_date = statusDate ?? a.status_date; }
    assets.set(a.key, a);

    const existing = p.items.find((x) => x.asset_key === a.key);
    if (existing) {
      if (sum !== null) existing.sum_insured = (existing.sum_insured ?? 0) + sum;
    } else {
      p.items.push({ asset_key: a.key, sum_insured: sum, row: rowNo });
    }
  }

  return { assets: [...assets.values()], policies, review, rows: count };
}

export const CATEGORY_LABEL: Record<AssetCategory, string> = {
  car: "Автомобили", truck: "Камиони", machinery: "Земеделска техника",
  building: "Сгради и съоръжения", crop: "Земеделски култури", other: "Други",
};

export const POLICY_TYPE_LABEL: Record<PolicyType, string> = {
  casco: "КАСКО", mtpl: "ГО", property: "Имущество", crop: "Земеделски култури", accident: "Злополука", other: "Друга",
};
