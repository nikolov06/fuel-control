// Чете текста на PDF в браузъра (pdf.js). Файлът не се качва и не се съхранява.
// Връща редовете (буквите на един ред се сглобяват по позиция, големите празнини стават „ | “)
// и попълнените формулярни полета (Булстрад пази данните на полицата в тях).
import * as pdfjs from "pdfjs-dist";
import workerUrl from "pdfjs-dist/build/pdf.worker.min.mjs?url";

pdfjs.GlobalWorkerOptions.workerSrc = workerUrl;

interface Row { y: number; h: number; items: { x: number; w: number; s: string }[] }

export async function readPdf(file: File): Promise<{ lines: string[]; fields: Record<string, string> }> {
  const task = pdfjs.getDocument({ data: new Uint8Array(await file.arrayBuffer()), verbosity: 0 });
  const doc = await task.promise;
  const lines: string[] = [];
  const fields: Record<string, string> = {};
  try {
    for (let p = 1; p <= doc.numPages; p++) {
      const page = await doc.getPage(p);
      const tc = await page.getTextContent();
      const rows: Row[] = [];
      for (const it of tc.items) {
        if (!("str" in it) || !it.str.trim()) continue;
        const x = it.transform[4], y = it.transform[5], h = Math.abs(it.transform[3]) || 8;
        let row = rows.find((r) => Math.abs(r.y - y) < Math.max(2, h * 0.4));
        if (!row) rows.push((row = { y, h, items: [] }));
        row.items.push({ x, w: it.width, s: it.str });
      }
      rows.sort((a, b) => b.y - a.y);
      for (const r of rows) {
        r.items.sort((a, b) => a.x - b.x);
        let s = "";
        let end: number | null = null;
        for (const i of r.items) {
          if (end !== null) s += i.x - end > r.h * 1.2 ? " | " : i.x - end > r.h * 0.15 ? " " : "";
          s += i.s;
          end = i.x + i.w;
        }
        lines.push(s.replace(/\s+/g, " ").trim());
      }
      lines.push("--- page ---");
      for (const a of await page.getAnnotations()) {
        const v = (a as { fieldValue?: unknown }).fieldValue;
        const n = (a as { fieldName?: string }).fieldName;
        if (n && typeof v === "string" && v.trim() && !(n in fields)) fields[n] = v;
      }
    }
  } finally {
    void task.destroy();
  }
  return { lines, fields };
}
