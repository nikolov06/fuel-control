// Полица от текст: фиксиран формат „Ключ: стойност“, който колегите получават от ChatGPT
// (за сканирани полици) и поставят в „Нова полица → Постави от текст“.
// Парсерът е снизходителен: игнорира markdown (**, `, -), празни редове и главни/малки букви.

import { canonBroker, canonInsurer, cleanCompany, normalizeReg, parseBeneficiary, policyType, toDate } from "./insuranceParser.ts";
import type { PolicyType } from "./insuranceParser.ts";

export const BGN_PER_EUR = 1.95583;

/** Промптът, който колегата дава на ChatGPT заедно със сканираната полица */
export const CHATGPT_PROMPT = `Прочети приложената застрахователна полица и върни САМО следния текст, без нищо друго преди или след него.
Попълни стойностите от полицата. Ако нещо липсва, остави реда празен след двоеточието. Не измисляй стойности.

Фирма: (застрахованият / застраховащият, напр. КРИСТЕРА АГРО ЕООД)
Вид: (едно от: ГО, КАСКО, Имущество, Култури, Злополука, Друга)
Вид подробно: (както е в полицата, напр. ИНДУСТРИАЛЕН ПОЖАР И КРАЖБА)
Полица №:
Застраховател:
Посредник: (брокер / агент, ако има)
В полза на: (банка, лизинг или ДФЗ, ако има)
Кредит/лизинг: (номер на договор, ако има)
Залог до: (ДД.ММ.ГГГГ, ако има)
Валидна от: ДД.ММ.ГГГГ
Валидна до: ДД.ММ.ГГГГ
Премия: (ОБЩАТА ДЪЛЖИМА СУМА С ДАНЪКА, само число, напр. 1234,56)
Данък: (данъкът върху премията, напр. „Данък по ЗДЗП“, само число; ако няма, остави празно)
Валута: (EUR или BGN)
Бележка:
Обект: рег. № | вид | марка и модел или описание | застрахователна сума
Вноска: ДД.ММ.ГГГГ | сума

Правила:
- За всеки застрахован обект (машина, автомобил, сграда, култура) отделен ред „Обект:“. Ако няма рег. №, остави първото поле празно.
- За всяка вноска по погасителния план отделен ред „Вноска:“. Ако е еднократно плащане, един ред.
- „Застрахователна сума“ е стойността на обекта (напр. 92500), НЕ премията. Не я бъркай с премията.
- Суми само като числа, без валута и без интервали между хилядите.
- Дати само във вида ДД.ММ.ГГГГ.`;

export interface TextPolicy {
  company: string | null;
  policy_type: PolicyType | null;
  type_raw: string | null;
  policy_no: string | null;
  insurer: string | null;
  broker: string | null;
  beneficiary: string | null;
  loan_ref: string | null;
  pledge_until: string | null;
  valid_from: string | null;
  valid_to: string | null;
  premium: number | null; // обща дължима сума С данъка
  premium_tax: number | null; // данъкът (премията без данък = premium - premium_tax)
  note: string | null;
  items: { reg_no: string | null; asset_type: string | null; name: string | null; sum_insured: number | null }[];
  installments: { due_date: string; amount: number }[];
  warnings: string[];
  recognized: number; // колко полета са разпознати
}

const KEYS: Record<string, string> = {
  "фирма": "company", "застрахован": "company", "застраховащ": "company",
  "вид": "type", "вид застраховка": "type",
  "вид подробно": "type_raw",
  "полица №": "policy_no", "полица": "policy_no", "номер на полица": "policy_no", "№ на полица": "policy_no",
  "застраховател": "insurer",
  "посредник": "broker", "брокер": "broker",
  "в полза на": "beneficiary", "ползващо лице": "beneficiary",
  "кредит/лизинг": "loan_ref", "кредит": "loan_ref", "лизинг": "loan_ref",
  "залог до": "pledge_until",
  "валидна от": "valid_from", "от": "valid_from", "начало": "valid_from",
  "валидна до": "valid_to", "до": "valid_to", "край": "valid_to",
  "премия": "premium", "обща премия": "premium", "данък": "tax", "данък по здзп": "tax",
  "валута": "currency",
  "бележка": "note",
  "обект": "item",
  "вноска": "inst",
};

function num(s: string | undefined): number | null {
  if (!s) return null;
  const t = s.replace(/[^\d,.\-]/g, "");
  if (!t) return null;
  // 1.234,56 → 1234.56 ; 1,234.56 → 1234.56 ; 1234,56 → 1234.56
  const lastComma = t.lastIndexOf(","), lastDot = t.lastIndexOf(".");
  let n: string;
  if (lastComma > lastDot) n = t.replace(/\./g, "").replace(",", ".");
  else n = t.replace(/,/g, "");
  const v = Number(n);
  return Number.isFinite(v) ? v : null;
}

const TYPE_WORDS: [RegExp, PolicyType][] = [
  [/^го\b|гражданска/i, "mtpl"], [/каско/i, "casco"], [/имущ|пожар|кражба/i, "property"],
  [/култ|дъжд|градуш/i, "crop"], [/злопол/i, "accident"], [/друг/i, "other"],
];

export function parsePolicyText(text: string): TextPolicy {
  const r: TextPolicy = {
    company: null, policy_type: null, type_raw: null, policy_no: null, insurer: null, broker: null, beneficiary: null,
    loan_ref: null, pledge_until: null, valid_from: null, valid_to: null, premium: null, premium_tax: null, note: null,
    items: [], installments: [], warnings: [], recognized: 0,
  };
  let currency = "EUR";
  const unknown: string[] = [];

  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/[*`_#>]/g, "").replace(/^\s*[-•]\s*/, "").trim();
    if (!line) continue;
    const m = line.match(/^([^:]{1,30}):\s*(.*)$/);
    if (!m) continue;
    const key = KEYS[m[1].trim().toLowerCase()];
    const val = m[2].trim().replace(/^\((.*)\)$/, "").trim(); // „(…)“ от шаблона = празно
    if (!key) { unknown.push(m[1].trim()); continue; }
    if (!val) continue;
    r.recognized++;
    switch (key) {
      case "company": r.company = cleanCompany(val); break;
      case "type": r.policy_type = TYPE_WORDS.find(([re]) => re.test(val))?.[1] ?? policyType(val); break;
      case "type_raw": r.type_raw = val; break;
      case "policy_no": r.policy_no = val; break;
      case "insurer": r.insurer = canonInsurer(val); break;
      case "broker": r.broker = canonBroker(val); break;
      case "beneficiary": r.beneficiary = parseBeneficiary(val).name; break;
      case "loan_ref": r.loan_ref = val; break;
      case "pledge_until": r.pledge_until = toDate(val); if (!r.pledge_until) r.warnings.push(`Неразпозната дата „Залог до“: ${val}`); break;
      case "valid_from": r.valid_from = toDate(val); if (!r.valid_from) r.warnings.push(`Неразпозната дата „Валидна от“: ${val}`); break;
      case "valid_to": r.valid_to = toDate(val); if (!r.valid_to) r.warnings.push(`Неразпозната дата „Валидна до“: ${val}`); break;
      case "premium": r.premium = num(val); if (r.premium === null) r.warnings.push(`Неразпозната премия: ${val}`); break;
      case "tax": r.premium_tax = num(val); break;
      case "currency": currency = /bgn|лв|лев/i.test(val) ? "BGN" : "EUR"; break;
      case "note": r.note = val; break;
      case "item": {
        const [reg, type, name, sum] = val.split("|").map((x) => x.trim());
        const regN = reg && !/^(няма|-+|—)$/i.test(reg) ? normalizeReg(reg) : null;
        if (!regN && !type && !name) break;
        r.items.push({ reg_no: regN && regN.length >= 4 ? regN : null, asset_type: type || null, name: name || null, sum_insured: num(sum) });
        break;
      }
      case "inst": {
        const [d, a] = val.split("|").map((x) => x.trim());
        const due = toDate(d), amount = num(a);
        if (due && amount !== null) r.installments.push({ due_date: due, amount });
        else r.warnings.push(`Неразпозната вноска: ${val}`);
        break;
      }
    }
  }

  // Левове → евро (фиксиран курс); бележката пази оригинала
  if (currency === "BGN") {
    const conv = (v: number) => Math.round((v / BGN_PER_EUR) * 100) / 100;
    if (r.premium !== null) {
      r.note = [r.note, `премия ${r.premium.toFixed(2)} лв`].filter(Boolean).join("; ");
      r.premium = conv(r.premium);
      if (r.premium_tax !== null) r.premium_tax = conv(r.premium_tax);
    }
    const origSum = r.installments.reduce((a, i) => a + i.amount, 0);
    const origPremium = r.premium === null ? null : r.premium;
    r.installments = r.installments.map((i) => ({ ...i, amount: conv(i.amount) }));
    // ако вноските са били равни на премията, остатъкът от закръглянето отива в последната
    if (r.installments.length && r.premium !== null && origPremium !== null && Math.abs(origSum - origPremium * BGN_PER_EUR) < 0.02) {
      const rest = r.installments.slice(0, -1).reduce((a, i) => a + i.amount, 0);
      r.installments[r.installments.length - 1].amount = Math.round((r.premium - rest) * 100) / 100;
    }
    r.items = r.items.map((i) => ({ ...i, sum_insured: i.sum_insured === null ? null : conv(i.sum_insured) }));
    r.warnings.push(`Сумите са в лева и са превалутирани в евро по ${BGN_PER_EUR}.`);
  }

  if (!r.valid_to && r.valid_from) {
    const [y, m, d] = r.valid_from.split("-").map(Number);
    const t = new Date(Date.UTC(y + 1, m - 1, d - 1));
    r.valid_to = t.toISOString().slice(0, 10);
    r.warnings.push("Няма „Валидна до“ — приета е 1 година.");
  }
  if (r.premium !== null && r.installments.length) {
    const s = r.installments.reduce((a, i) => a + i.amount, 0);
    if (Math.abs(s - r.premium) > 0.05) r.warnings.push(`Сумата на вноските (${s.toFixed(2)}) не е равна на премията (${r.premium.toFixed(2)}).`);
  }
  if (unknown.length) r.warnings.push(`Пропуснати непознати полета: ${[...new Set(unknown)].join(", ")}.`);
  return r;
}
