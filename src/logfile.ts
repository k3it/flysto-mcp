// Zip handling and a generic summary of avionics CSV logs (Garmin G3X, G1000 and similar).
import { zipSync, unzipSync } from "fflate";
import { basename } from "node:path";

export function isZip(bytes: Uint8Array): boolean {
  return bytes.length > 3 && bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 0x03 && bytes[3] === 0x04;
}

// FlySto wants a ZIP with exactly one log file inside.
export function zipSingleFile(path: string, bytes: Uint8Array): Uint8Array {
  return zipSync({ [basename(path)]: bytes }, { level: 6 });
}

export function zipEntryCount(zip: Uint8Array): number {
  return Object.keys(unzipSync(zip)).filter((n) => !n.endsWith("/")).length;
}

export function unzipFiles(zip: Uint8Array): { name: string; bytes: Uint8Array }[] {
  return Object.entries(unzipSync(zip))
    .filter(([name]) => !name.endsWith("/"))
    .map(([name, bytes]) => ({ name, bytes }));
}

export interface ColumnStats {
  column: string;
  count: number;
  min: number;
  max: number;
  mean: number;
  first: number;
  last: number;
}

export interface CsvSummary {
  file: string;
  rows: number;
  columns: string[];
  firstRow?: Record<string, string>;
  lastRow?: Record<string, string>;
  stats: ColumnStats[];
  note?: string;
}

function splitCsv(line: string): string[] {
  // Avionics CSVs do not quote fields in practice; keep it simple and fast.
  return line.split(",").map((s) => s.trim());
}

function isNum(s: string): boolean {
  return s !== "" && !Number.isNaN(Number(s));
}

// Summarize a CSV log. Lines starting with "#" are metadata. The first other line is the header;
// if the next line is also mostly non-numeric, it is treated as a second header row.
export function summarizeCsv(name: string, text: string, columnFilter?: string[], maxColumns = 60): CsvSummary {
  const lines = text.split(/\r?\n/).filter((l) => l.trim() !== "" && !l.startsWith("#"));
  if (lines.length < 2) return { file: name, rows: 0, columns: [], stats: [], note: "No data rows found." };

  let header = splitCsv(lines[0]);
  let start = 1;
  const second = splitCsv(lines[1]);
  const numericShare = second.filter(isNum).length / Math.max(second.length, 1);
  if (numericShare < 0.2 && lines.length > 2) {
    header = header.map((h, i) => (second[i] && second[i] !== h ? `${h} (${second[i]})` : h));
    start = 2;
  }
  // Make names unique.
  const seen = new Map<string, number>();
  header = header.map((h) => {
    const n = (seen.get(h) ?? 0) + 1;
    seen.set(h, n);
    return n > 1 ? `${h}#${n}` : h || `col${n}`;
  });

  const filters = columnFilter?.map((f) => f.toLowerCase()).filter(Boolean);
  const wanted = header
    .map((h, i) => ({ h, i }))
    .filter(({ h }) => !filters?.length || filters.some((f) => h.toLowerCase().includes(f)));

  const acc = wanted.map(({ h }) => ({ column: h, count: 0, min: Infinity, max: -Infinity, sum: 0, first: NaN, last: NaN }));
  let rows = 0;
  let firstRow: string[] | undefined;
  let lastRow: string[] | undefined;
  for (let r = start; r < lines.length; r++) {
    const cells = splitCsv(lines[r]);
    if (cells.length < 2) continue;
    rows++;
    if (!firstRow) firstRow = cells;
    lastRow = cells;
    for (let k = 0; k < wanted.length; k++) {
      const s = cells[wanted[k].i];
      if (s === undefined || !isNum(s)) continue;
      const v = Number(s);
      const a = acc[k];
      a.count++;
      if (v < a.min) a.min = v;
      if (v > a.max) a.max = v;
      a.sum += v;
      if (Number.isNaN(a.first)) a.first = v;
      a.last = v;
    }
  }

  const round = (v: number) => Math.round(v * 1000) / 1000;
  const numeric = acc
    .filter((a) => a.count > 0 && a.count >= rows * 0.05)
    .map((a) => ({
      column: a.column,
      count: a.count,
      min: round(a.min),
      max: round(a.max),
      mean: round(a.sum / a.count),
      first: round(a.first),
      last: round(a.last),
    }));

  const toRecord = (cells?: string[]) => {
    if (!cells) return undefined;
    const o: Record<string, string> = {};
    // Only the first few non-numeric-ish context columns (date, time, waypoint and so on).
    header.slice(0, 6).forEach((h, i) => (o[h] = cells[i] ?? ""));
    return o;
  };

  const stats = numeric.slice(0, maxColumns);
  return {
    file: name,
    rows,
    columns: header,
    firstRow: toRecord(firstRow),
    lastRow: toRecord(lastRow),
    stats,
    note:
      numeric.length > stats.length
        ? `${numeric.length - stats.length} more numeric columns not shown. Pass "columns" to pick specific ones (for example ["CHT", "EGT", "Oil"]).`
        : undefined,
  };
}
