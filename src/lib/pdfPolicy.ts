// Разчитане на застрахователна полица от PDF (истински PDF, не сканиран).
// Вход: редовете текст (от pdfExtract.ts) и формулярните полета (Булстрад пази данните в тях).
// Изход: същата структура като „Постави от текст“, за да попълни формуляра „Нова полица“.
//
// Подход: общи правила по етикетите, които са почти еднакви при всички застрахователи
// („Полица №“, „от … до …“, „Обща дължима сума“, таблица с вноски, „Рег. №“),
// плюс изключения за отделни бланки. Каквото не е разпознато, остава празно за ръчно попълване.

import { canonBroker, canonInsurer, cleanCompany, normalizeReg, parseBeneficiary } from "./insuranceParser.ts";
import type { PolicyType } from "./insuranceParser.ts";
import { BGN_PER_EUR } from "./policyText.ts";
import type { TextPolicy } from "./policyText.ts";

const MONTHS: Record<string, number> = {
  януари: 1, февруари: 2, март: 3, април: 4, май: 5, юни: 6, юли: 7, август: 8, септември: 9, октомври: 10, ноември: 11, декември: 12,
};

const pad = (n: number) => String(n).padStart(2, "0");
const DATE_RE = /(\d{1,2})[./-](\d{1,2})[./-](\d{4})/;
// сума с точно 2 знака след десетичния знак; хилядите може да са с интервал или запетая
const AMT = String.raw`\d{1,3}(?:[  ,]\d{3})+[.,]\d{2}|\d+[.,]\d{2}`;

function ymd(d: string, m: string, y: string): string | null {
  const D = +d, M = +m, Y = +y;
  if (Y < 2000 || Y > 2100 || M < 1 || M > 12 || D < 1 || D > 31) return null;
  return `${Y}-${pad(M)}-${pad(D)}`;
}
function firstDate(s: string): string | null {
  const m = s.match(DATE_RE);
  return m ? ymd(m[1], m[2], m[3]) : null;
}
export function money(s: string): number | null {
  const t = s.replace(/[  ]/g, "");
  const lc = t.lastIndexOf(","), ld = t.lastIndexOf(".");
  const n = lc > ld ? t.replace(/\./g, "").replace(",", ".") : t.replace(/,/g, "");
  const v = Number(n);
  return Number.isFinite(v) ? v : null;
}
const isBgn = (cur: string | undefined) => !!cur && /^(bgn|лв|лева)/i.test(cur);

/** „9 август 2026“ → „09.08.2026“ */
function normalizeMonthNames(s: string): string {
  return s.replace(/(\d{1,2})\s+(януари|февруари|март|април|май|юни|юли|август|септември|октомври|ноември|декември)\s+(\d{4})/gi,
    (_, d, m, y) => `${pad(+d)}.${pad(MONTHS[m.toLowerCase()])}.${y}`);
}

const INSURERS: [RegExp, string][] = [
  [/уника|uniqa/gi, "УНИКА"], [/армеец|armeec/gi, "АРМЕЕЦ"], [/coverdron|starr europe/gi, "COVERDRON"],
  [/озк/gi, "ОЗК"], [/алианц|allianz/gi, "АЛИАНЦ"], [/дженерали|generali/gi, "ДЖЕНЕРАЛИ"],
  [/булстрад|bulstrad/gi, "БУЛСТРАД"], [/групама|groupama/gi, "ГРУПАМА"], [/дзи|dzi insurance/gi, "ДЗИ"],
  [/евроинс|euroins/gi, "ЕВРОИНС"], [/лев инс|lev ins/gi, "ЛЕВ ИНС"], [/порше застраховане|porsche/gi, "ПОРШЕ ЗАСТРАХОВАНЕ"],
];

function detectInsurer(text: string): string | null {
  // първо по етикета „Застраховател“
  const lab = text.match(/застраховател(?:\/insurer)?\s*[:|]\s*\|?\s*([^\n,]{3,80})/i);
  if (lab) {
    const hit = INSURERS.find(([re]) => new RegExp(re.source, "i").test(lab[1]));
    if (hit) return hit[1];
  }
  let best: string | null = null, n = 0;
  for (const [re, name] of INSURERS) {
    const c = (text.match(re) ?? []).length;
    if (c > n) { n = c; best = name; }
  }
  return best;
}

function detectType(lines: string[], text: string): { type: PolicyType; raw: string | null } {
  const head = lines.slice(0, 25).join("\n");
  const tests: [RegExp, PolicyType][] = [
    [/гражданска\s+отговорност|third party liability/i, "mtpl"],
    [/каско|(?<![а-я])кас о(?![а-я])/i, "casco"],
    [/земеделски\s+култури|застрахована\s+култура/i, "crop"],
    [/пожар|имуществ|взлом|природни бедствия/i, "property"],
    [/злополука/i, "accident"],
  ];
  for (const src of [head, text]) {
    for (const [re, t] of tests) {
      const m = src.match(re);
      if (m) {
        const line = src.split("\n").find((l) => re.test(l)) ?? "";
        const raw = line.replace(/^.*?(застраховка|за застраховане на|за застраховка)\s*/i, "").replace(/[„“"]/g, "").replace(/\s*\|.*$/, "").replace(/[\s/]+$/, "").trim();
        if (/^кас о$/i.test(raw)) return { type: t, raw: "Каско" };
        return { type: t, raw: raw && raw.length <= 70 && /[а-яa-z]{3}/i.test(raw) ? raw : null };
      }
    }
  }
  if (/coverdrone|airborne/i.test(text)) return { type: "other", raw: "Дрон" };
  if (/BG\s?\/\s?\d{2}\s?\/\s?\d{12}/.test(text)) return { type: "mtpl", raw: null }; // номерът на ГО винаги е BG/xx/…
  return { type: "other", raw: null };
}

function policyNo(lines: string[]): string | null {
  const bad = /лиценз|разрешение|удостоверение|license|рег\.|регистрационен|талон|iban/i;
  const pick = (s: string) => {
    const m = s.match(/№\.?\s*\|?\s*([A-ZА-Я0-9][A-ZА-Я0-9/\-\s]{4,40}?)(?=\s*\||\s+\/\s|\s+от\s|$)/);
    const v = m ? m[1].trim().replace(/\s{2,}/g, " ") : null;
    return v && /\d{5,}/.test(v.replace(/[\s/-]/g, "")) ? v : null;
  };
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (!/полица|policy|insurance policy/i.test(l) || bad.test(l)) continue;
    if (/policy no\.?/i.test(l)) {
      const m = l.match(/policy no\.?\s*\|?\s*([A-Z0-9]{6,})/i);
      if (m) return m[1];
    }
    const own = pick(l);
    if (own) return own;
    for (const nx of lines.slice(i + 1, i + 4)) {
      if (bad.test(nx)) continue;
      const v = pick(nx);
      if (v) return v;
    }
  }
  // повреден шрифт (етикетът „полица“ не се чете): самостоятелен ред „№ 26-0300/390/5000183“
  for (const l of lines.slice(0, 30)) {
    const m = l.match(/^№\s*([A-ZА-Я0-9][A-ZА-Я0-9/\-]{7,30})$/);
    if (m && /\d{6,}/.test(m[1].replace(/[/-]/g, ""))) return m[1];
  }
  // ГО с повреден шрифт: номерът BG/01/125002576033 си личи и без етикета
  const go = lines.join("\n").match(/BG\s?\/\s?\d{2}\s?\/\s?\d{12}/);
  return go ? go[0].replace(/\s/g, "") : null;
}

function period(text: string): { from: string | null; to: string | null } {
  const D = String.raw`(\d{1,2}[./-]\d{1,2}[./-]\d{4})`;
  const T = String.raw`(?:\d{2}[.:]\d{2}(?:[.:]\d{2})?\s*(?:часа|ч\.)?\s*(?:на)?\s*)?`;
  const pats = [
    new RegExp(String.raw`(?:^|[^а-я])(?:от|from)(?:\/from)?[:\s|][^\d\n]{0,25}?${T}${D}[\s\S]{0,60}?(?:^|[^а-я])(?:до|to)(?:\/to)?[:\s|][^\d\n]{0,25}?${T}${D}`, "im"),
    // шрифт с изгубени букви: само „00.00 часа на Д … 24.00 часа на Д“
    new RegExp(String.raw`\d{2}[.:]\d{2}(?:[.:]\d{2})?\s*часа на\s*${D}[\s\S]{0,80}?\d{2}[.:]\d{2}(?:[.:]\d{2})?\s*часа на\s*${D}`, "i"),
    new RegExp(String.raw`начало:?\s*${D}[\s\S]{0,60}?край:?\s*${D}`, "i"),
    new RegExp(String.raw`начало[^\d\n]{0,40}${D}[\s\S]{0,80}?край[^\d\n]{0,40}${D}`, "i"),
  ];
  for (const re of pats) {
    const m = text.match(re);
    if (m) {
      const f = firstDate(m[1]), t = firstDate(m[2]);
      if (f && t && t > f) return { from: f, to: t };
    }
  }
  const to = text.match(new RegExp(String.raw`(?:срок на договора|valid until)[^\n]{0,60}?${D}`, "i"));
  // култури: покритието няма фиксиран срок → от датата на сключване
  const from = to ? null : text.match(new RegExp(String.raw`дата на (?:сключване|издаване)[^\d\n]{0,20}${D}`, "i"));
  return { from: from ? firstDate(from[1]) : null, to: to ? firstDate(to[1]) : null };
}

/** Обща дължима сума (с данъка и фондовете); EUR с предимство пред BGN */
function totalDue(text: string): { amount: number; bgn: boolean } | null {
  const re = new RegExp(String.raw`(?:общ[оа]\s+дължим[аи]|total\s+(?:amount\s+)?due)[^:|\n\d]{0,70}[:|]?\s*\|?([\s\S]{0,70})`, "gi");
  let fallback: { amount: number; bgn: boolean } | null = null;
  for (const m of text.matchAll(re)) {
    const win = m[1];
    const am = [...win.matchAll(new RegExp(String.raw`(?:(EUR|BGN|€)\s*)?(${AMT})\s*(EUR|BGN|евро|лв\.?|лева|€)?`, "gi"))];
    for (const a of am) {
      const cur = (a[1] || a[3] || "").toLowerCase();
      const v = money(a[2]);
      if (v === null || v <= 0) continue;
      if (/eur|евро|€/.test(cur)) return { amount: v, bgn: false };
      if (isBgn(cur) && !fallback) fallback = { amount: v, bgn: true };
    }
  }
  if (fallback) return fallback;
  // Coverdrone: „Premium (inclusive of Insurance Premium Tax) … TOTAL | € 380.72“
  const en = text.match(new RegExp(String.raw`premium \(inclusive[\s\S]{0,120}?total\s*\|?\s*€\s*(${AMT})`, "i"));
  if (en) { const v = money(en[1]); if (v) return { amount: v, bgn: false }; }
  // повреден шрифт: „Об а      ма сума  о „Кас о” | 943.50 EUR“
  const g2 = text.match(new RegExp(String.raw`ма сума[^\n|]{0,40}\|\s*(${AMT})\s*(EUR|BGN)(?!\s*\/)`, "i"));
  if (g2) { const v = money(g2[1]); if (v) return { amount: v, bgn: g2[2].toUpperCase() === "BGN" }; }
  // повреден шрифт: „… сума … | 1350.00 BGN/“ ↵ „690.24 EUR“
  const g = text.match(new RegExp(String.raw`сума[^\n]{0,100}\|\s*(${AMT})\s*BGN\s*\/\s*\n?\s*(${AMT})\s*EUR`, "i"));
  if (g) { const v = money(g[2]); if (v) return { amount: v, bgn: false }; }
  return null;
}

interface Inst { due_date: string; amount: number; bgn: boolean; tax?: number }

/** Таблица с вноски: ред „№ | дата | суми…“ — взима общата сума (най-голямата в евро на реда) */
function installments(lines: string[], text: string): Inst[] {
  const rows: Inst[] = [];
  const rowRe = new RegExp(String.raw`^(?:\d{1,2}\.?|[IVX]{1,4})\s*(?:вноска|[\sа-я]{0,8})?\s*\|?\s*(\d{1,2}[./-]\d{1,2}[./-]\d{4})\s*(?:г\.)?\s*\|?\s*(.*)$`, "i");
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(rowRe);
    if (!m) continue;
    const date = firstDate(m[1]);
    if (!date) continue;
    let rest = m[2];
    // сумата в лева понякога е на следващия ред („288.21 EUR/“ ↵ „563.69 BGN“)
    if (/\/\s*$/.test(rest) && lines[i + 1] && new RegExp(`^(${AMT})\\s*(BGN|лв)`, "i").test(lines[i + 1])) rest += " " + lines[i + 1];
    const amounts = [...rest.matchAll(new RegExp(String.raw`(${AMT})\s*\|?\s*(EUR|BGN|евро|лв\.?|€)?`, "gi"))]
      .map((a) => ({ v: money(a[1]) ?? 0, cur: (a[2] || "").toLowerCase() }))
      .filter((a) => a.v > 0);
    if (!amounts.length) continue;
    const eur = amounts.filter((a) => !isBgn(a.cur));
    // без колоната в лева: сума ≈ друга × 1,95583
    const noBgn = eur.filter((a) => !eur.some((b) => b !== a && Math.abs(b.v * BGN_PER_EUR - a.v) < 0.03));
    // колони „премия | данък | обща сума“: данъкът е малката сума, за която премия + данък = обща
    const vs = noBgn.map((a) => a.v);
    const total = vs.length ? Math.max(...vs) : 0;
    const tax = vs.find((t) => t < total * 0.1 && vs.some((n) => n !== t && Math.abs(n + t - total) < 0.015));
    if (noBgn.length) rows.push({ due_date: date, amount: total, bgn: false, tax });
    else rows.push({ due_date: date, amount: Math.max(...amounts.map((a) => a.v)), bgn: true });
  }
  // ОЗК: „1-ва вноска в размер на 470.25 евро до 04.09.2026г., 2-ра вноска: 470.25 евро до 01.12.2026г.“
  if (!rows.length) {
    for (const m of text.matchAll(new RegExp(String.raw`(${AMT})\s*(евро|EUR|лв\.?|BGN)\.?\s*до\s*(\d{1,2}[./-]\d{1,2}[./-]\d{4})`, "gi"))) {
      const d = firstDate(m[3]), v = money(m[1]);
      if (d && v) rows.push({ due_date: d, amount: v, bgn: isBgn(m[2]) });
    }
  }
  // „Еднократно в срок до 01.07.2024“ / „Срок за внасяне на 230,27 EUR до 10.01.2026“
  if (!rows.length) {
    const m = text.match(new RegExp(String.raw`(?:еднократно в срок до|срок за внасяне на\s*(${AMT})\s*(EUR|BGN|евро|лв)?\s*до)\s*(\d{1,2}[./-]\d{1,2}[./-]\d{4})`, "i"));
    if (m) {
      const d = firstDate(m[3]);
      if (d) rows.push({ due_date: d, amount: m[1] ? money(m[1]) ?? 0 : 0, bgn: isBgn(m[2]) });
    }
  }
  // еднакви дати (напр. Дженерали ГО: фондове + премия) → една вноска
  const merged: Inst[] = [];
  for (const r of rows) {
    if (rows.indexOf(r) !== rows.findIndex((x) => x.due_date === r.due_date && x.amount === r.amount && x.bgn === r.bgn)) continue; // същата таблица на втора страница
    const same = merged.find((x) => x.due_date === r.due_date && x.bgn === r.bgn);
    if (same) { same.amount = Math.round((same.amount + r.amount) * 100) / 100; same.tax = undefined; }
    else merged.push({ ...r });
  }
  return merged.sort((a, b) => a.due_date.localeCompare(b.due_date));
}

const PLATE_CAR = /(?<![A-ZА-Я0-9])([ABCEHKMOPTXYАВСЕНКМОРТХУ]{1,2})\s?(\d{4})\s?([ABCEHKMOPTXYАВСЕНКМОРТХУ]{2})(?![A-ZА-Я0-9])/g;
const PLATE_MACH = /(?<![A-ZА-Я0-9])([BВTТ])\s?(\d{5})\s?([AА])?(?![A-ZА-Я0-9])/g;

function plates(lines: string[]): string[] {
  const out: string[] = [];
  const skip = /iban|bic|еик|тел\.|телефон|разрешение|лиценз|рама|vin|шаси|двигател|талон|служ\.|легитимац|договор №|сметка/i;
  for (const l of lines) {
    const labeled = /рег(\.|истрационен)|дкн|registration/i.test(l);
    if (skip.test(l) && !labeled) continue;
    const src = labeled ? l.replace(/(рама|vin|шаси|двигател)[^|]*/gi, "") : l;
    for (const re of [PLATE_CAR, PLATE_MACH]) {
      for (const m of src.matchAll(re)) {
        const p = normalizeReg(m[0]);
        if (!out.includes(p)) out.push(p);
      }
    }
  }
  return out;
}

function labeled(text: string, labelRe: string): string | null {
  const m = text.match(new RegExp(String.raw`(?:${labelRe})\s*[:|]\s*\|?\s*([^|\n,]{2,80})`, "i"));
  return m ? m[1].trim() : null;
}

function companyGuess(text: string): string | null {
  const cands: string[] = [];
  const re = /(?:лизингополучател|застраховащ|застрахован|собственик\s*\(застрахован\)|policyholder|name of insured|(?:^|\|\s*)(?:име|дружество))(?![а-яa-z])(?:[^:|\n]{0,25})?[ \t]*[:|][ \t]*\|?[ \t]*(?:фирма:[ \t]*\|?[ \t]*|име:[ \t]*\|?[ \t]*)?([^|,\n/]{3,60})/gim;
  for (const m of text.matchAll(re)) {
    const v = m[1].trim();
    if (/^(всички|собственикът|\d|по |съгласно|ЕИК|адрес|зад|„|"|застраховател)/i.test(v) || !/[А-ЯA-Z]{3}/.test(v)) continue;
    cands.push(v);
  }
  // лизингодателят/банката не е нашата фирма
  const ours = cands.find((c) => /(ЕООД|ООД|ЕАД|EOOD|OOD)(?![А-Яа-яA-Za-z])/i.test(c) && !/лизинг|банк|застраховане|leasing/i.test(c));
  const v = ours ?? cands.find((c) => !/лизинг|банк|застраховане/i.test(c)) ?? null;
  if (!v) return null;
  // латиница (Kristera Agro EOOD) → кирилица
  const lat = v.toUpperCase().replace(/EOOD/g, "ЕООД").replace(/\bOOD\b/g, "ООД");
  return cleanCompany(/[A-Z]{3,}/.test(lat) ? lat.replace(/KRISTERA/g, "КРИСТЕРА").replace(/AGRO/g, "АГРО") : lat);
}

function brokerGuess(text: string): string | null {
  const m = text.match(/(?:застраховате\s?л?ен посредник|посредник\/служител|служител\/посредник|intermediary)[^:\n]{0,30}:[ \t]*\|?[ \t]*([^,\n|]{3,60})/i);
  const v = m?.[1]?.replace(/\s+код(?![а-я]).*$/i, "").trim();
  return v && !/^(удостоверение|\(|договор)/i.test(v) ? canonBroker(v) : null;
}

function beneficiaryGuess(text: string): string | null {
  const m1 = text.match(/(?:трето\s+)?ползващо(?:\s+се)?\s+лице\s*[:\n]\s*\|?\s*([^|,\n]{3,60})/i);
  if (m1 && !/^[•\-–]|застрахован/i.test(m1[1].trim())) return parseBeneficiary(m1[1]).name;
  const m2 = text.match(/^\s*([^\n]{3,80}?),\s*ЕИК[^\n]*?-\s*(?:ползващо лице|кредитодател|лизингодател)/im);
  if (m2) return parseBeneficiary(m2[1]).name;
  // Алианц, специални условия: „… обезщетение, но не повече от 92,500.00 EUR на АЛИАНЦ БАНК БЪЛГАРИЯ, ЕГН/БУЛСТАТ“
  const m4 = text.match(new RegExp(String.raw`(?:EUR|лв\.?) на ([А-Я][А-Я ]{4,50}?),\s*(?:\n\s*)?ЕГН\s*\/\s*БУ\s?Л?СТАТ`));
  if (m4) return parseBeneficiary(m4[1].replace(/А ИАНЦ/, "АЛИАНЦ").replace(/БЪ ГАРИЯ/, "БЪЛГАРИЯ")).name;
  const m3 = text.match(/застраховащ[^:\n]{0,20}:\s*([^,\n|]*лизинг[^,\n|]*)/i);
  if (m3) return parseBeneficiary(m3[1]).name;
  return null;
}

/** Данъкът върху премията (2% по ЗДЗП). Сумата е такава, че обща = без данък + данък. */
function premiumTax(lines: string[], total: number, bgn: boolean): number | null {
  const amt = new RegExp(String.raw`(?:(EUR|BGN|€)\s*)?(${AMT})\s*(EUR|BGN|евро|лв\.?|€)?`, "gi");
  for (const l of lines) {
    const m = l.match(/данък(?:\s*2\s*%)?(?:\s*(?:по|в\/у|върху)\s*(?:з\.?д\.?з\.?п\.?|зп|застрахователните\s+премии))?(?:\/tax[^:]*)?\s*[:|]/i);
    if (!m || /^(вноска|брой вноски|вноски)/i.test(l) || /\|.*данък.*\|/i.test(l) && !/\d/.test(l.slice((m.index ?? 0)))) continue;
    for (const a of l.slice((m.index ?? 0) + m[0].length).matchAll(amt)) {
      const cur = a[1] || a[3] || "";
      if (cur && isBgn(cur) !== bgn) continue;
      const v = money(a[2]);
      // данъкът е 2% от премията без данък: total ≈ 51 × данъка (± закръгляне по вноски)
      // 2% от премията (ОЗК: от 96% от нея; ГО: общата включва и фондовете) → под 2,1% от общата
      if (v && v > 0 && v <= total * 0.021) return v;
      break; // първата сума след етикета не е данък → следващ ред
    }
  }
  return null;
}

/** Застрахователна сума (стойността на обекта) — НЕ премията. Търси по етикет, пропуска суми до думата „премия“. */
function sumInsured(lines: string[], exclude: number[]): { amount: number; bgn: boolean } | null {
  const labels = [
    /застрахована сума на мпс/i,
    /застрахователна сума на мпс/i,
    /общ[ао]\s+застрахователна\s+сума/i,
    /total sum insured/i,
    /за покритие по клауза/i,
    /застрахователна\s+сума(?!\s*(?:в|\(|\/лимит|за всеки))/i,
    /sum insured/i,
  ];
  const amtRe = new RegExp(String.raw`(?:(EUR|BGN|€)\s*)?(${AMT})\s*(EUR|BGN|евро|лв\.?|€)?`, "gi");
  const ok = (v: number | null) => v !== null && v >= 100 && !exclude.some((x) => Math.abs(x - v) < 0.01);
  for (const lab of labels) {
    for (let i = 0; i < lines.length; i++) {
      const m = lines[i].match(lab);
      if (!m) continue;
      // текстът след етикета на същия ред; ако там няма сума — следващият ред
      const after = lines[i].slice((m.index ?? 0) + m[0].length);
      for (const win of [after, lines[i + 1] ?? ""]) {
        if (/премия|premium|самоучастие|лимит на отговорност/i.test(win.split(/\d/)[0])) continue;
        for (const a of win.matchAll(amtRe)) {
          const pre = win.slice(0, a.index ?? 0);
          if (/премия|данък|самоучастие/i.test(pre.slice(-40))) continue;
          const v = money(a[2]);
          if (ok(v)) return { amount: v as number, bgn: isBgn(a[1] || a[3]) };
        }
        if (win === after && /\d/.test(after)) break;
      }
    }
  }
  // Дженерали имущество: таблица „… Застрахователна сума в EUR“ и ред „Общо: | 130 685.50“
  const h = lines.findIndex((l) => /застрахователна сума в (EUR|BGN)/i.test(l));
  if (h >= 0) {
    const cur = lines[h].match(/сума в (EUR|BGN)/i)![1];
    for (const l of lines.slice(h + 1, h + 15)) {
      const m = l.match(new RegExp(String.raw`^общо:?\s*\|?\s*(${AMT})`, "i"));
      if (m && ok(money(m[1]))) return { amount: money(m[1]) as number, bgn: cur.toUpperCase() === "BGN" };
    }
  }
  return null;
}

/** Булстрад: стойностите са във формулярни полета BLSTRKSPOL_* */
function fromBulstradFields(f: Record<string, string>, r: TextPolicy) {
  const g = (k: string) => (f[k] ?? "").trim();
  if (!g("BLSTRKSPOL_001_NUM")) return false;
  r.policy_no = g("BLSTRKSPOL_001_NUM");
  r.valid_from = ymd(g("BLSTRKSPOL_005_FROMDAY"), g("BLSTRKSPOL_006_FROMMONTH"), g("BLSTRKSPOL_007_FROMYEAR"));
  r.valid_to = ymd(g("BLSTRKSPOL_010_TILLDAY"), g("BLSTRKSPOL_011_TILLMONTH"), g("BLSTRKSPOL_012_TILLYEAR"));
  r.company = g("BLSTRKSPOL_101_USER") ? cleanCompany(g("BLSTRKSPOL_101_USER")) : null;
  r.broker = g("BLSTRKSPOL_508") ? canonBroker(g("BLSTRKSPOL_508")) : null;
  const eur = money(g("BLSTRKSPOL_242_EURO"));
  r.premium = eur;
  const tax = money(g("BLSTRKSPOL_242_SUMA"));
  if (tax && eur && tax < eur * 0.1) r.premium_tax = tax;
  const sum = money(g("BLSTRKSPOL_223_SUM1"));
  const reg = g("BLSTRKSPOL_201_LP");
  if (reg) {
    r.items.push({
      reg_no: normalizeReg(reg),
      asset_type: g("BLSTRKSPOL_202_KIND") || null,
      name: [g("BLSTRKSPOL_205_MARKA"), g("BLSTRKSPOL_206_MODEL"), g("BLSTRKSPOL_207_MODIFI")].filter((x) => x && !/^друг/i.test(x)).join(" ") || null,
      sum_insured: sum && sum >= 100 ? sum : null,
    });
  }
  if (eur && r.valid_from) r.installments.push({ due_date: r.valid_from, amount: eur });
  r.warnings.push("Булстрад: сумите в лева в полицата не се ползват; премията е „Общо дължима сума евро“. Провери броя вноски.");
  return true;
}

export function parsePolicyLines(rawLines: string[], fields: Record<string, string> = {}): TextPolicy {
  const lines = rawLines.map((l) => normalizeMonthNames(l.replace(/\u0000+/g, " ").replace(/ {2,}/g, " "))).filter((l) => l && l !== "--- page ---");
  const text = lines.join("\n");
  const r: TextPolicy = {
    company: null, policy_type: null, type_raw: null, policy_no: null, insurer: null, broker: null, beneficiary: null,
    loan_ref: null, pledge_until: null, valid_from: null, valid_to: null, premium: null, premium_tax: null, note: null,
    items: [], installments: [], warnings: [], recognized: 0,
  };
  if (text.replace(/\s/g, "").length < 200 && !Object.keys(fields).length) {
    r.warnings.push("В PDF-а няма текст (сканиран е). Ползвай „Копирай промпта за ChatGPT“ и „Постави от текст“.");
    return r;
  }

  // шрифт без кодировка за част от буквите: „Зас рахо а е на  о   а“
  const broken = lines.filter((l) => /\u0000/.test(l)).length;
  if (broken > lines.length * 0.1)
    r.warnings.push("Част от буквите в този PDF не се четат (особен шрифт). Провери внимателно попълненото или ползвай пътя през ChatGPT.");
  r.insurer = detectInsurer(text);
  const t = detectType(lines, text);
  r.policy_type = t.type;
  r.type_raw = t.raw;

  if (r.insurer === "БУЛСТРАД" && fromBulstradFields(fields, r)) {
    r.beneficiary = beneficiaryGuess(text);
  } else {
    r.policy_no = policyNo(lines);
    const p = period(text);
    r.valid_from = p.from;
    r.valid_to = p.to;
    r.company = companyGuess(text);
    r.broker = brokerGuess(text);
    r.beneficiary = beneficiaryGuess(text);

    let inst = installments(lines, text);
    const due = totalDue(text);
    const anyBgn = inst.some((i) => i.bgn) || (!!due && due.bgn && !inst.length);
    const conv = (v: number, bgn: boolean) => (bgn ? Math.round((v / BGN_PER_EUR) * 100) / 100 : v);
    inst = inst.filter((i) => i.amount > 0 || inst.length === 1);
    if (inst.length === 1 && inst[0].amount === 0 && due) inst[0] = { ...inst[0], amount: due.amount, bgn: due.bgn };
    const instSum = Math.round(inst.reduce((a, i) => a + conv(i.amount, i.bgn), 0) * 100) / 100;
    // общата сума: сборът на вноските, ако съвпада с „Обща дължима сума“ или няма такава
    const dueIsOneInst = !!due && inst.length > 1 && inst.some((i) => Math.abs(i.amount - due.amount) < 0.01);
    if (due && !dueIsOneInst) {
      const dueEur = conv(due.amount, due.bgn);
      r.premium = dueEur;
      // Армеец: „ОБЩО ДЪЛЖИМА ЗАСТРАХОВАТЕЛНА ПРЕМИЯ“ е без данъка 2%, а таблицата е с него
      if (inst.length && instSum > dueEur && instSum - dueEur <= dueEur * 0.03) r.premium = instSum;
      else if (inst.length && Math.abs(instSum - dueEur) > 0.05) {
        r.warnings.push(`Сборът на вноските (${instSum.toFixed(2)}) не е равен на общата дължима сума (${dueEur.toFixed(2)}). Провери ги.`);
      }
    } else if (inst.length) {
      r.premium = instSum;
    }
    const rowTax = inst.length && inst.every((i) => i.tax !== undefined) ? Math.round(inst.reduce((a, i) => a + conv(i.tax!, i.bgn), 0) * 100) / 100 : null;
    if (rowTax !== null) r.premium_tax = rowTax;
    else if (r.premium !== null) {
      const totalOrig = due && !dueIsOneInst && Math.abs(conv(due.amount, due.bgn) - r.premium) < 0.01 ? due.amount : due && due.bgn ? r.premium * BGN_PER_EUR : r.premium;
      const t = premiumTax(lines, totalOrig, !!due && due.bgn && Math.abs(conv(due.amount, due.bgn) - r.premium) < 0.01);
      if (t !== null) r.premium_tax = due && due.bgn ? conv(t, true) : t;
    }
    r.installments = inst.map((i) => ({ due_date: i.due_date, amount: conv(i.amount, i.bgn) }));
    if (!r.installments.length && r.premium && r.valid_from) r.installments.push({ due_date: r.valid_from, amount: r.premium });
    // остатъкът от превалутирането отива в последната вноска
    if (anyBgn && r.premium !== null && r.installments.length) {
      const rest = r.installments.slice(0, -1).reduce((a, i) => a + i.amount, 0);
      const last = Math.round((r.premium - rest) * 100) / 100;
      if (Math.abs(last - r.installments[r.installments.length - 1].amount) < 0.05) r.installments[r.installments.length - 1].amount = last;
      r.warnings.push(`Сумите в полицата са в лева и са превалутирани в евро по ${BGN_PER_EUR}.`);
      if (due && due.bgn) r.note = `обща дължима сума ${due.amount.toFixed(2)} лв`;
    }

    // обекти
    const regs = plates(lines);
    const si = sumInsured(lines, [r.premium ?? -1, ...(due ? [due.amount] : []), ...inst.map((i) => i.amount)]);
    const siEur = si ? (si.bgn ? Math.round((si.amount / BGN_PER_EUR) * 100) / 100 : si.amount) : null;
    if (regs.length) {
      const model = labeled(text, String.raw`марка и модел|марка\/модел|мпс марка и модел|марка\/make|марка`);
      const kind = labeled(text, String.raw`вид на мпс\/ппс\/vehicle type|вид на мпс|тип мпс|категория|описание`);
      for (const reg of regs) {
        const rowsWith = lines.filter((l) => normalizeReg(l).includes(reg));
        let name: string | null = null;
        let sum: number | null = null;
        if (regs.length > 1) {
          // марка: текстът преди „рег. №“ в същата клетка, иначе следващите клетки на реда
          for (const row of rowsWith.filter((l) => /\|/.test(l))) {
            const segs = row.split("|").map((x) => x.trim());
            const idx = segs.findIndex((x) => normalizeReg(x).includes(reg));
            const before = segs[idx].replace(new RegExp(String.raw`(${AMT})\s*(EUR|€|евро).*$`, "i"), "").trim().replace(/(?:с\s+)?рег\.?\s*(?:№|номер)?\s*\S+$/i, "").replace(/^\d+(\.\d+)*\s*/, "").trim();
            const after = segs.slice(idx + 1, idx + 3).filter((x) => x && !/^[A-Z0-9]{10,}$/.test(x) && !/^(other|пълно каско)$/i.test(x) && !/\d{3,}/.test(x)).join(" ");
            name = name ?? (before.length > 3 && !/^[A-ZА-Я]{1,2}\d/.test(before) ? before : after || null);
            const amt = row.match(new RegExp(String.raw`(${AMT})\s*(?:EUR|€|евро)`, "i"));
            const v = amt ? money(amt[1]) : null;
            if (v && v >= 500 && sum === null) sum = v;
          }
        }
        r.items.push({ reg_no: reg, asset_type: regs.length === 1 ? kind : null, name: regs.length === 1 ? model : name, sum_insured: regs.length === 1 ? siEur : sum });
      }
    } else {
      // имущество / култури: един обект с описанието и общата застрахователна сума
      const crop = text.match(/застрахована\s+култура[^\n]*\n([^|\n]{3,60})\s*\|/i);
      const place = text.match(/(?<![а-я])с\.\s?[А-Я][а-я]+/)?.[0] ?? text.match(/гр\.\s?[А-Я][а-я]+/)?.[0] ?? null;
      const desc = crop ? crop[1].trim() : r.policy_type === "property" ? `Имущество${place ? " " + place : ""}` : /airborne/i.test(text) ? "Дрон" : null;
      const drone = desc === "Дрон";
      if (desc) r.items.push({ reg_no: null, asset_type: crop ? "Земеделска култура" : drone ? "Дрон" : "Имущество", name: desc, sum_insured: siEur });
    }
    if (!r.policy_no && !p.from && !p.to && r.premium === null) {
      r.warnings.push("Това не прилича на полица (може би опис или приложение). Зареди PDF-а на самата полица.");
      return r;
    }
    if (!r.policy_no) r.warnings.push("Не открих номера на полицата.");
    if (!r.valid_from && !r.valid_to) r.warnings.push("Не открих срока на полицата.");
    if (r.premium === null) r.warnings.push("Не открих общата дължима сума.");
  }

  if (r.valid_from && !r.valid_to) {
    const [y, m, d] = r.valid_from.split("-").map(Number);
    r.valid_to = new Date(Date.UTC(y + 1, m - 1, d - 1)).toISOString().slice(0, 10);
    r.warnings.push("Няма точен срок в полицата — приета е 1 година от датата на сключване. Провери го.");
  }
  if (r.valid_to && !r.valid_from) {
    const [y, m, d] = r.valid_to.split("-").map(Number);
    r.valid_from = new Date(Date.UTC(y - 1, m - 1, d + 1)).toISOString().slice(0, 10);
    r.warnings.push("Няма „валидна от“ — изчислена е 1 година преди „валидна до“.");
  }
  if (r.insurer) r.insurer = canonInsurer(r.insurer);
  r.recognized = [r.company, r.policy_type, r.policy_no, r.insurer, r.broker, r.beneficiary, r.valid_from, r.valid_to, r.premium]
    .filter((x) => x !== null && x !== undefined).length + r.items.length + r.installments.length;
  return r;
}
