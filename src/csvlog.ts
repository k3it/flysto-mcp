// Parsing of avionics CSV logs: layout detection, timestamps, power-on sessions,
// trimming to data newer than a cutoff, and per-column statistics for a time window.
//
// Supported timestamp layouts:
//   Dynon SkyView / HDX user data log: "GPS Date & Time" (yyyy-MM-dd HH:mm:ss, UTC),
//     power-on sessions marked by "Session Time" resetting to zero.
//   Garmin G3X / G1000 style: "Lcl Date" + "Lcl Time" + "UTCOfst" (local time and UTC offset).
// Other CSVs still get whole-file statistics; they just cannot be trimmed or sliced by time.

export interface CsvLayout {
  lines: string[]; // all lines, original text (no line terminators)
  starts: number[]; // character offset of each line in the original text
  headerLine: number; // index of the (first) header line
  dataStart: number; // index of the first data line
  header: string[];
  timeOf: ((cells: string[]) => number | undefined) | null; // epoch ms (UTC)
  timeSource: string | null;
  sessionCol: number; // index of "Session Time", or -1
}

export function splitCsv(line: string): string[] {
  // Avionics CSVs do not quote fields in practice.
  return line.split(",").map((s) => s.trim());
}

function isNum(s: string): boolean {
  return s !== "" && !Number.isNaN(Number(s));
}

function findCol(header: string[], re: RegExp): number {
  return header.findIndex((h) => re.test(h));
}

export function parseLayout(text: string): CsvLayout {
  const lines: string[] = [];
  const starts: number[] = [];
  const re = /\r?\n/g;
  let pos = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    lines.push(text.slice(pos, m.index));
    starts.push(pos);
    pos = m.index + m[0].length;
  }
  if (pos < text.length) {
    lines.push(text.slice(pos));
    starts.push(pos);
  }

  // Header: first non-empty line not starting with "#".
  let headerLine = 0;
  while (headerLine < lines.length && (lines[headerLine].trim() === "" || lines[headerLine].startsWith("#"))) headerLine++;
  let header = headerLine < lines.length ? splitCsv(lines[headerLine]) : [];
  let dataStart = headerLine + 1;
  // A second, mostly non-numeric header row (as in G3X logs) is merged into the names.
  if (dataStart < lines.length - 1) {
    const second = splitCsv(lines[dataStart]);
    if (!lines[dataStart].startsWith("#") && second.filter(isNum).length / Math.max(second.length, 1) < 0.2) {
      header = header.map((h, i) => (second[i] && second[i] !== h ? `${h} (${second[i]})` : h));
      dataStart++;
    }
  }
  // Unique, non-empty names.
  const seen = new Map<string, number>();
  header = header.map((h, i) => {
    const base = h || `col${i + 1}`;
    const n = (seen.get(base) ?? 0) + 1;
    seen.set(base, n);
    return n > 1 ? `${base}#${n}` : base;
  });

  let timeOf: CsvLayout["timeOf"] = null;
  let timeSource: string | null = null;

  const gps = findCol(header, /^GPS Date & Time/i);
  if (gps >= 0) {
    timeSource = `${header[gps]} (UTC)`;
    timeOf = (c) => {
      const s = c[gps];
      if (!s || !/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}/.test(s)) return undefined;
      const t = Date.parse(s.replace(" ", "T") + "Z");
      return Number.isNaN(t) ? undefined : t;
    };
  } else {
    const d = findCol(header, /Lcl Date/i);
    const t = findCol(header, /Lcl Time/i);
    const o = findCol(header, /UTCOfst/i);
    if (d >= 0 && t >= 0) {
      timeSource = `${header[d]} + ${header[t]}${o >= 0 ? ` + ${header[o]}` : " (no UTC offset column, treated as UTC)"}`;
      timeOf = (c) => {
        const ds = c[d];
        const ts = c[t];
        if (!ds || !ts || !/^\d{4}-\d{2}-\d{2}$/.test(ds) || !/^\d{1,2}:\d{2}:\d{2}/.test(ts)) return undefined;
        let off = "Z";
        if (o >= 0 && c[o]) {
          const om = /^([+-])?(\d{1,2}):?(\d{2})?$/.exec(c[o]);
          if (om) off = `${om[1] ?? "+"}${om[2].padStart(2, "0")}:${om[3] ?? "00"}`;
        }
        const v = Date.parse(`${ds}T${ts.padStart(8, "0")}${off}`);
        return Number.isNaN(v) ? undefined : v;
      };
    }
  }

  return { lines, starts, headerLine, dataStart, header, timeOf, timeSource, sessionCol: findCol(header, /^Session Time$/i) };
}

export interface Session {
  firstLine: number; // index into layout.lines
  lastLine: number;
  rows: number;
  firstTime?: number; // epoch ms of the first row that has a timestamp
  lastTime?: number;
}

// Group data rows into power-on sessions. Dynon: "Session Time" going backwards starts a new session.
// Without a session column, a gap of more than 10 minutes (or time going backwards) starts one.
export function sessions(layout: CsvLayout): Session[] {
  const out: Session[] = [];
  let cur: Session | null = null;
  let prevSess = -Infinity;
  let prevTime: number | undefined;
  for (let i = layout.dataStart; i < layout.lines.length; i++) {
    const line = layout.lines[i];
    if (line.trim() === "" || line.startsWith("#")) continue;
    const cells = splitCsv(line);
    if (cells.length < 2) continue;
    const t = layout.timeOf?.(cells);
    let boundary = cur === null;
    if (layout.sessionCol >= 0) {
      const sv = Number(cells[layout.sessionCol]);
      if (!Number.isNaN(sv) && cells[layout.sessionCol] !== "") {
        if (sv < prevSess) boundary = true;
        prevSess = sv;
      }
    } else if (t !== undefined && prevTime !== undefined && (t - prevTime > 10 * 60_000 || t < prevTime - 60_000)) {
      boundary = true;
    }
    if (boundary) {
      cur = { firstLine: i, lastLine: i, rows: 0 };
      out.push(cur);
    }
    cur!.lastLine = i;
    cur!.rows++;
    if (t !== undefined) {
      if (cur!.firstTime === undefined) cur!.firstTime = t;
      cur!.lastTime = t;
      prevTime = t;
    }
  }
  return out;
}

export interface TrimResult {
  text: string | null; // null when nothing is newer than the cutoff
  totalSessions: number;
  keptSessions: number;
  keptRows: number;
  keptFrom?: string;
  keptTo?: string;
  originalChars: number;
  keptChars: number;
}

// Keep the header (and any leading metadata lines) plus every session that starts after the cutoff.
// Sessions are kept whole, including rows logged before the GPS had a fix.
export function trimAfter(text: string, layout: CsvLayout, cutoffMs: number): TrimResult {
  const all = sessions(layout);
  const idx = all.findIndex((s) => s.firstTime !== undefined && s.firstTime > cutoffMs);
  const base = { totalSessions: all.length, originalChars: text.length };
  if (idx < 0) return { ...base, text: null, keptSessions: 0, keptRows: 0, keptChars: 0 };
  // Sessions with no timestamps right before the first newer one belong to it (no GPS fix yet).
  let first = idx;
  while (first > 0 && all[first - 1].firstTime === undefined) first--;
  const kept = all.slice(first);
  const headerEnd = layout.starts[layout.dataStart] ?? text.length;
  const body = text.slice(layout.starts[kept[0].firstLine]);
  const out = text.slice(0, headerEnd) + body;
  const times = kept.flatMap((s) => [s.firstTime, s.lastTime]).filter((t): t is number => t !== undefined);
  return {
    ...base,
    text: out,
    keptSessions: kept.length,
    keptRows: kept.reduce((a, s) => a + s.rows, 0),
    keptFrom: times.length ? new Date(Math.min(...times)).toISOString() : undefined,
    keptTo: times.length ? new Date(Math.max(...times)).toISOString() : undefined,
    keptChars: out.length,
  };
}

export function latestTime(layout: CsvLayout): number | undefined {
  let max: number | undefined;
  for (const s of sessions(layout)) if (s.lastTime !== undefined && (max === undefined || s.lastTime > max)) max = s.lastTime;
  return max;
}

export interface ColumnStats {
  column: string;
  count: number;
  min: number;
  max: number;
  mean: number;
  first: number;
  last: number;
  maxAt?: string;
  minAt?: string;
}

export interface CsvSummary {
  file: string;
  rows: number;
  timeSource?: string | null;
  window?: { from: string; to: string };
  dataFrom?: string;
  dataTo?: string;
  columnCount: number;
  columns?: string[]; // all column names, only when no column filter was given
  stats: ColumnStats[];
  note?: string;
}

// Per-column statistics, optionally limited to rows inside [fromMs, toMs].
export function summarize(
  name: string,
  layout: CsvLayout,
  opts: { columns?: string[]; maxColumns?: number; fromMs?: number; toMs?: number } = {},
): CsvSummary {
  const { header } = layout;
  const filters = opts.columns?.map((f) => f.toLowerCase()).filter(Boolean);
  const wanted = header
    .map((h, i) => ({ h, i }))
    .filter(({ h }) => !filters?.length || filters.some((f) => h.toLowerCase().includes(f)));
  const windowed = opts.fromMs !== undefined && opts.toMs !== undefined && layout.timeOf !== null;

  const acc = wanted.map(({ h }) => ({
    column: h, count: 0, min: Infinity, max: -Infinity, sum: 0, first: NaN, last: NaN,
    minT: undefined as number | undefined, maxT: undefined as number | undefined,
  }));
  let rows = 0;
  let tMin: number | undefined;
  let tMax: number | undefined;
  let lastT: number | undefined; // carry the last seen timestamp over rows without one

  for (let r = layout.dataStart; r < layout.lines.length; r++) {
    const line = layout.lines[r];
    if (line.trim() === "" || line.startsWith("#")) continue;
    const cells = splitCsv(line);
    if (cells.length < 2) continue;
    const t = layout.timeOf?.(cells);
    if (t !== undefined) lastT = t;
    if (windowed) {
      if (t === undefined || t < opts.fromMs! || t > opts.toMs!) continue;
    }
    rows++;
    const rt = t ?? lastT;
    if (rt !== undefined) {
      if (tMin === undefined || rt < tMin) tMin = rt;
      if (tMax === undefined || rt > tMax) tMax = rt;
    }
    for (let k = 0; k < wanted.length; k++) {
      const s = cells[wanted[k].i];
      if (s === undefined || !isNum(s)) continue;
      const v = Number(s);
      const a = acc[k];
      a.count++;
      if (v < a.min) { a.min = v; a.minT = rt; }
      if (v > a.max) { a.max = v; a.maxT = rt; }
      a.sum += v;
      if (Number.isNaN(a.first)) a.first = v;
      a.last = v;
    }
  }

  const round = (v: number) => Math.round(v * 1000) / 1000;
  const iso = (t?: number) => (t === undefined ? undefined : new Date(t).toISOString().replace(".000Z", "Z"));
  const numeric = acc
    .filter((a) => a.count > 0 && a.count >= rows * 0.05)
    .map((a) => {
      const st: ColumnStats = {
        column: a.column, count: a.count, min: round(a.min), max: round(a.max),
        mean: round(a.sum / a.count), first: round(a.first), last: round(a.last),
      };
      if (a.maxT !== undefined && a.max !== a.min) { st.maxAt = iso(a.maxT); st.minAt = iso(a.minT); }
      return st;
    });
  const max = opts.maxColumns ?? 60;
  const notes: string[] = [];
  if (numeric.length > max) notes.push(`${numeric.length - max} more numeric columns not shown. Pass "columns" to pick specific ones (for example ["CHT", "EGT", "Oil"]).`);
  if (opts.fromMs !== undefined && !layout.timeOf) notes.push("No timestamp column recognized, so statistics cover the whole file, not just this flight.");
  if (windowed && rows === 0) notes.push("No rows fall inside the flight's time window.");
  return {
    file: name,
    rows,
    timeSource: layout.timeSource,
    window: windowed ? { from: iso(opts.fromMs)!, to: iso(opts.toMs)! } : undefined,
    dataFrom: iso(tMin),
    dataTo: iso(tMax),
    columnCount: header.length,
    columns: filters?.length ? undefined : header.filter((h) => !/^col\d+$/.test(h)),
    stats: numeric.slice(0, max),
    note: notes.length ? notes.join(" ") : undefined,
  };
}
