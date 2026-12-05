import { parentPort } from 'node:worker_threads';
import xlsx from 'node-xlsx';
const port = parentPort!;
port.once('message', (input: Uint8Array) => {
  try {
    const workbook = Buffer.from(input);
    const metadata = xlsx.parseMetadata(workbook, { cellHTML: false, bookVBA: false, WTF: true });
    if (!metadata.length || metadata.length > 16 || metadata.some(({ data }) => data && (data.e.r > 200 || data.e.c > 8))) throw new Error();
    const sheets = xlsx.parse(workbook, { raw: false, sheetRows: 202, cellHTML: false, bookVBA: false, WTF: true });
    if (!sheets.length || sheets.length > 16) throw new Error();
    let total = 0;
    const result = sheets.map(({ name, data }) => {
      if (name.length > 120 || data.length > 201 || data.some((row) => row.length > 9)) throw new Error();
      const content = data.map((row) => Array.from({ length: 9 }, (_, i) => {
        const value = String(row[i] ?? '');
        if (value.length > 1024 || value.includes('\0')) throw new Error();
        return `"${value.replaceAll('"', '""')}"`;
      }).join(',')).join('\n');
      total += Buffer.byteLength(content);
      if (total > 196608) throw new Error();
      return { name, content };
    });
    port.postMessage({ sheets: result });
  } catch { port.postMessage({ error: true }); }
});
port.postMessage({ ready: true });
