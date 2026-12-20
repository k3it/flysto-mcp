#!/usr/bin/env node
// flysto-mcp: an MCP server for the FlySto Public API (https://www.flysto.net).
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { readFile, readdir, stat, mkdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve, extname, basename } from "node:path";
import { FlyStoClient, DEFAULT_BASE_URL } from "./client.js";
import type { FlyStoLog } from "./client.js";
import { compactLog } from "./format.js";
import { isZip, zipOne, unzipFiles, bytesToText, textToBytes } from "./logfile.js";
import { parseLayout, trimAfter, latestTime, summarize } from "./csvlog.js";

const VERSION = "0.3.0";
const READ_ONLY = /^(1|true|yes)$/i.test(process.env.FLYSTO_READ_ONLY ?? "");

if (!process.env.FLYSTO_API_TOKEN) {
  console.error("flysto-mcp: set FLYSTO_API_TOKEN (create one at https://www.flysto.net/account/api).");
  process.exit(1);
}
const client = new FlyStoClient(process.env.FLYSTO_API_TOKEN, process.env.FLYSTO_BASE_URL ?? DEFAULT_BASE_URL);

const server = new McpServer({ name: "flysto-mcp", version: VERSION });

// ---------- helpers ----------

function ok(data: unknown) {
  return { content: [{ type: "text" as const, text: typeof data === "string" ? data : JSON.stringify(data, null, 1) }] };
}

function fail(err: unknown) {
  const msg = err instanceof Error ? err.message : String(err);
  return { isError: true, content: [{ type: "text" as const, text: msg }] };
}

async function run<T>(fn: () => Promise<T>) {
  try {
    return ok(await fn());
  } catch (e) {
    return fail(e);
  }
}

function expandPath(p: string): string {
  if (p === "~") return homedir();
  if (p.startsWith("~/")) return join(homedir(), p.slice(2));
  return resolve(p);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// Check processing state a few times with growing gaps. FlySto asks clients not to poll hard,
// so this makes at most a handful of requests and then hands back the fileId.
async function waitForProcessing(fileId: string, maxSeconds: number) {
  const gaps = [5, 10, 15, 30, 60];
  let waited = 0;
  for (const gap of gaps) {
    if (waited + gap > maxSeconds) break;
    await sleep(gap * 1000);
    waited += gap;
    const { data } = await client.fileState(fileId);
    if (data?.processed) return { ...data, waitedSeconds: waited };
  }
  return { processed: false, waitedSeconds: waited, note: "Still processing. Check later with flysto_check_upload." };
}

// ---------- log times, aircraft and upload cutoff ----------

const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?(\.\d+)?Z$/;
const iso = (ms: number) => new Date(ms).toISOString().replace(".000Z", "Z");
const mb = (n: number) => Math.round((n / 1048576) * 100) / 100;

// Every UTC time FlySto reports for a log: startup, brakes off/on, takeoff, landing, shutdown,
// plus the times of its takeoffs and approaches.
function logTimes(log: FlyStoLog): number[] {
  const out: number[] = [];
  for (const p of log.parameters ?? []) {
    if (typeof p.value === "string" && ISO_RE.test(p.value)) out.push(Date.parse(p.value));
  }
  for (const x of [...(log.takeoffs ?? []), ...(log.approaches ?? [])]) {
    if (x.time && ISO_RE.test(x.time)) out.push(Date.parse(x.time));
  }
  return out;
}

// First takeoff to last landing, from FlySto's takeoff/landing times or its takeoff and approach lists.
function airborneWindow(log: FlyStoLog): [number, number] | null {
  const param = (n: string) => {
    const v = log.parameters?.find((p) => p.name.toLowerCase() === n)?.value;
    return typeof v === "string" && ISO_RE.test(v) ? Date.parse(v) : undefined;
  };
  const offs = (log.takeoffs ?? []).map((t) => Date.parse(t.time)).filter((t) => !Number.isNaN(t));
  const ons = (log.approaches ?? [])
    .filter((a) => !a.type || /landing/i.test(a.type))
    .map((a) => Date.parse(a.time))
    .filter((t) => !Number.isNaN(t));
  const start = offs.length ? Math.min(...offs) : param("takeoff time");
  const end = ons.length ? Math.max(...ons) : param("landing time");
  return start !== undefined && end !== undefined && end > start ? [start, end] : null;
}

interface Aircraft {
  id: string;
  tail: string;
}
let aircraftCache: Aircraft[] | null = null;

async function aircraftList(): Promise<Aircraft[]> {
  if (!aircraftCache) {
    const { data } = await client.json<{ aircraft?: { id: string; "tail-number"?: string }[] }>("/aircraft");
    aircraftCache = (data?.aircraft ?? []).map((a) => ({ id: a.id, tail: a["tail-number"] ?? "" }));
  }
  return aircraftCache;
}

const normTail = (s: string) => s.toUpperCase().replace(/[^A-Z0-9]/g, "");

// Dynon export names look like "2026-12-19-<TAIL>-SN<serial>-<version>-USER_LOG_DATA.csv".
function tailFromFileName(name: string): string | undefined {
  return /^\d{4}-\d{2}-\d{2}-([A-Za-z0-9]+)-SN\d+/.exec(name)?.[1];
}

// Which FlySto aircraft a file belongs to: the given id or tail, else the tail in a Dynon file name,
// else the only aircraft in the account. Undefined if it can't be told.
async function resolveAircraft(given: string | undefined, fileName: string): Promise<Aircraft | undefined> {
  const list = await aircraftList();
  const want = given ?? tailFromFileName(fileName);
  if (want) {
    const hit = list.find((a) => a.id === want || normTail(a.tail) === normTail(want));
    if (!hit) {
      throw new Error(
        `Aircraft "${want}" is not in this FlySto account. Known: ${list.map((a) => `${a.tail || "?"} (${a.id})`).join(", ") || "none"}.`,
      );
    }
    return hit;
  }
  return list.length === 1 ? list[0] : undefined;
}

interface Cutoff {
  ms: number | null; // null when FlySto has no logs for the aircraft
  fromLog?: { id: string; date: string; from?: string; to?: string };
}
// The newest time FlySto already has data for on this aircraft, from its newest logs of any type
// (flights and engine runs). Uploads keep only data after this.
// Looked up fresh on every call: uploads from other devices or apps move it.
async function flystoCutoff(aircraftId: string): Promise<Cutoff> {
  const { data } = await client.listLogs({ aircraft: aircraftId, type: "all", detail: "essential", limit: 5 });
  let best: Cutoff = { ms: null };
  for (const log of data.logs ?? []) {
    const times = logTimes(log);
    // No times on the log: fall back to the start of its date, which uploads a bit more, never less.
    const ms = times.length ? Math.max(...times) : Date.parse(`${log.date} 00:00:00 UTC`);
    if (!Number.isNaN(ms) && (best.ms === null || ms > best.ms)) {
      best = { ms, fromLog: { id: log.id, date: log.date, from: log.from, to: log.to } };
    }
  }
  return best;
}

interface Prepared {
  file: string;
  action: "upload whole" | "upload trimmed" | "skip";
  zip?: Uint8Array;
  reason: string;
  originalMB: number;
  uploadMB?: number; // zipped size
  sessions?: { total: number; kept: number; keptRows: number; keptFrom?: string; keptTo?: string };
  latestDataInFile?: string;
}

// Read a log file (or a ZIP holding one) and decide what to send. With a cutoff, a file with
// timestamps is cut down to the power-on sessions that start after it; a file with nothing newer
// is skipped. Sessions are kept whole, including rows logged before the GPS had a fix.
async function prepareUpload(path: string, cutoffMs: number | null): Promise<Prepared> {
  const raw = new Uint8Array(await readFile(path));
  let name = basename(path);
  let content: Uint8Array = raw;
  if (isZip(raw)) {
    const files = unzipFiles(raw);
    if (files.length !== 1) throw new Error(`${name} is a ZIP with ${files.length} files. FlySto needs exactly one log file per ZIP.`);
    name = basename(files[0].name);
    content = files[0].bytes;
  }
  const base = { file: name, originalMB: mb(content.length) };
  const whole = (reason: string): Prepared => {
    const zip = isZip(raw) ? raw : zipOne(name, content);
    return { ...base, action: "upload whole", zip, uploadMB: mb(zip.length), reason };
  };
  if (cutoffMs === null) return whole("No cutoff: FlySto has no logs for this aircraft yet, or only_new is off.");

  const text = bytesToText(content);
  const layout = parseLayout(text);
  if (!layout.timeOf) return whole("No timestamp column recognized, so the file can't be compared with the cutoff.");
  const latest = latestTime(layout);
  const tr = trimAfter(text, layout, cutoffMs);
  const sessions = { total: tr.totalSessions, kept: tr.keptSessions, keptRows: tr.keptRows, keptFrom: tr.keptFrom, keptTo: tr.keptTo };
  if (!tr.text) {
    return {
      ...base, action: "skip", sessions,
      latestDataInFile: latest !== undefined ? iso(latest) : undefined,
      reason: `Nothing in this file starts after ${iso(cutoffMs)}, the newest data FlySto already has for this aircraft.`,
    };
  }
  if (tr.keptChars === text.length) return { ...whole("Everything in the file is newer than the cutoff."), sessions };
  const zip = zipOne(name, textToBytes(tr.text));
  return {
    ...base, action: "upload trimmed", zip, uploadMB: mb(zip.length), sessions,
    reason: `Kept ${tr.keptSessions} of ${tr.totalSessions} power-on sessions, the ones starting after ${iso(cutoffMs)}.`,
  };
}

async function cutoffFor(path: string, aircraft: string | undefined, onlyNew: boolean, explicit?: string) {
  if (!onlyNew) return { cutoffMs: null as number | null, aircraft: undefined as Aircraft | undefined, cutoff: undefined as Cutoff | undefined };
  if (explicit) {
    const ms = Date.parse(explicit);
    if (Number.isNaN(ms)) throw new Error(`Bad cutoff time: ${explicit}. Use ISO 8601 UTC, for example 2026-12-12T18:00:00Z.`);
    return { cutoffMs: ms, aircraft: undefined, cutoff: { ms } as Cutoff };
  }
  const ac = await resolveAircraft(aircraft, basename(path));
  if (!ac) {
    throw new Error(
      "Can't tell which aircraft this file is for, so there's no cutoff. Pass 'aircraft' (tail number or id from flysto_list_aircraft), pass 'cutoff', or set only_new to false to upload the whole file.",
    );
  }
  const cutoff = await flystoCutoff(ac.id);
  return { cutoffMs: cutoff.ms, aircraft: ac, cutoff };
}

function describeCutoff(c: { cutoffMs: number | null; aircraft?: Aircraft; cutoff?: Cutoff }) {
  return {
    aircraft: c.aircraft ? `${c.aircraft.tail} (${c.aircraft.id})` : undefined,
    cutoff: c.cutoffMs !== null ? iso(c.cutoffMs) : null,
    cutoffFromLog: c.cutoff?.fromLog,
  };
}

const detailSchema = z
  .enum(["brief", "essential", "full"])
  .describe("brief: id, date, aircraft, route. essential: plus files, flags, crew, tags, remarks and times. full: everything, including all parameters of each takeoff and approach.");

// ---------- read tools ----------

server.registerTool(
  "flysto_list_logs",
  {
    title: "List FlySto logs",
    description:
      "List flights/logs from the user's FlySto account, newest first, with optional filters. Returns a compact list plus 'next' (for the following page) and 'timestamp' (pass as 'after' later to get only newer logs). Only logs whose aircraft and original file are in the user's own account are visible.",
    inputSchema: {
      last: z.enum(["7days", "30days", "90days", "year"]).optional().describe("Quick date range. Overrides from_date/to_date."),
      from_date: z.string().optional().describe("Start date, yyyy-MM-dd or yyyy-MM-ddTHHmmss"),
      to_date: z.string().optional().describe("End date, yyyy-MM-dd or yyyy-MM-ddTHHmmss"),
      type: z.enum(["all", "engine-started", "flight", "a2b"]).optional().describe("Log type. Default flight."),
      airports: z.string().optional().describe("Airport codes in uppercase, optional from:/to: prefixes, comma separated. Example: from:KDEN,to:KASE"),
      aircraft: z.string().optional().describe("Aircraft or aircraft group IDs (from flysto_list_aircraft), comma separated"),
      models: z.string().optional().describe("Aircraft model IDs, comma separated; prefix * for custom models"),
      crew: z.string().optional().describe("Crew filter: 1 | 1|2 (OR) | 1,2 (AND) | 1:2 (member 1 in role 2)"),
      tags: z.string().optional().describe("Only logs with all these tags, comma separated"),
      no_tags: z.string().optional().describe("Exclude logs with these tags"),
      flag_tags: z.string().optional(),
      no_flag_tags: z.string().optional(),
      detail: detailSchema.optional().describe("Default essential here (smaller than FlySto's default of full)."),
      limit: z.number().int().min(1).max(250).optional().describe("Logs per page. Default 25."),
      after: z.string().optional().describe("Only logs added after this timestamp (from an earlier response)"),
      next: z.string().optional().describe("The 'next' URL from a previous response, to get the following page. Other filters are ignored when set."),
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  async (a) =>
    run(async () => {
      const { data } = a.next
        ? await client.listLogsByUrl(a.next)
        : await client.listLogs({
            last: a.last,
            "from-date": a.from_date,
            "to-date": a.to_date,
            type: a.type,
            airports: a.airports,
            aircraft: a.aircraft,
            models: a.models,
            crew: a.crew,
            tags: a.tags,
            "no-tags": a.no_tags,
            "flag-tags": a.flag_tags,
            "no-flag-tags": a.no_flag_tags,
            detail: a.detail ?? "essential",
            limit: a.limit ?? 25,
            after: a.after,
          });
      return {
        count: data.logs?.length ?? 0,
        logs: (data.logs ?? []).map(compactLog),
        next: data.next,
        timestamp: data.timestamp,
      };
    }),
);

server.registerTool(
  "flysto_get_log",
  {
    title: "Get one FlySto log",
    description:
      "Get one log with its parameters (times, distances, fuel, crew, tags, remarks), takeoffs, approaches (with FlySto's per-approach analysis) and flags.",
    inputSchema: {
      log_id: z.string().describe("Log ID from flysto_list_logs or an upload"),
      detail: detailSchema.optional().describe("Default full."),
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  async ({ log_id, detail }) => run(async () => compactLog((await client.getLog(log_id, detail)).data)),
);

server.registerTool(
  "flysto_list_aircraft",
  {
    title: "List aircraft",
    description: "List the user's aircraft and aircraft groups with their IDs (use the IDs with the aircraft filter of flysto_list_logs).",
    inputSchema: {},
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  async () => run(async () => (await client.listAircraft()).data),
);

server.registerTool(
  "flysto_list_crew",
  {
    title: "List crew",
    description: "List the user's crew members with their IDs (for the crew filter and flysto_set_log_crew).",
    inputSchema: {},
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  async () => run(async () => (await client.listCrew()).data),
);

server.registerTool(
  "flysto_check_upload",
  {
    title: "Check upload processing",
    description: "Check whether an uploaded file has been processed and which logs it created. Call it once, not in a loop.",
    inputSchema: { file_id: z.string() },
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  async ({ file_id }) => run(async () => (await client.fileState(file_id)).data),
);

server.registerTool(
  "flysto_summarize_flight_data",
  {
    title: "Summarize recorded data for a flight",
    description:
      "Download the original avionics log behind a flight and return per-column statistics (min, max, mean, first, last, and the UTC time of the min and max) instead of raw data. With log_id, only rows inside that flight's time window (from FlySto's startup/brakes/shutdown times) are used, which matters for Dynon exports that hold many flights in one file. Use 'columns' to focus, for example [\"CHT\", \"EGT\", \"Oil\", \"Angle of Attack\"].",
    inputSchema: {
      log_id: z.string().optional().describe("Flight to summarize. Preferred."),
      file_id: z.string().optional().describe("Or a file ID from a log's 'files' list; then the whole file is used unless from/to are given."),
      from: z.string().optional().describe("Override window start, ISO 8601 UTC"),
      to: z.string().optional().describe("Override window end, ISO 8601 UTC"),
      phase: z.enum(["block", "airborne"]).optional().describe("block (default): startup or brakes off to shutdown or brakes on. airborne: first takeoff to last landing, which leaves out taxi data such as AOA pegged at zero airspeed."),
      pad_seconds: z.number().int().min(0).max(3600).optional().describe("Seconds added before and after the window. Default 60 for block, 0 for airborne."),
      columns: z.array(z.string()).optional().describe("Case-insensitive substrings of column names to include"),
      max_columns: z.number().int().min(1).max(300).optional().describe("Default 60"),
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  async ({ log_id, file_id, from, to, phase, pad_seconds, columns, max_columns }) =>
    run(async () => {
      if (!log_id && !file_id) throw new Error("Give log_id or file_id.");
      let fileIds: string[] = file_id ? [file_id] : [];
      let fromMs = from ? Date.parse(from) : undefined;
      let toMs = to ? Date.parse(to) : undefined;
      let flight: Record<string, unknown> = {};
      if (log_id) {
        const { data: log } = await client.getLog(log_id, "essential");
        flight = { id: log.id, date: log.date, aircraft: log.aircraft, from: log.from, to: log.to };
        if (!file_id) fileIds = (log.files ?? []).map((f) => f.id);
        if (!fileIds.length) throw new Error("This log has no original files to download.");
        let times = logTimes(log);
        if (phase === "airborne") {
          const air = airborneWindow(log);
          if (!air) throw new Error("FlySto has no takeoff and landing times for this log, so there is no airborne window. Use phase 'block' or from/to.");
          times = air;
          flight.phase = "airborne";
        }
        const pad = (pad_seconds ?? (phase === "airborne" ? 0 : 60)) * 1000;
        if (fromMs === undefined && times.length) fromMs = Math.min(...times) - pad;
        if (toMs === undefined && times.length) toMs = Math.max(...times) + pad;
      }
      const summaries = [];
      for (const id of fileIds) {
        const { bytes, filename } = await client.downloadFile(id);
        const files = isZip(bytes) ? unzipFiles(bytes) : [{ name: filename ?? id, bytes }];
        for (const f of files) {
          if (!/\.(csv|txt)$/i.test(f.name)) {
            summaries.push({ file: f.name, sizeMB: mb(f.bytes.length), note: "Not a CSV file, no summary." });
            continue;
          }
          summaries.push(summarize(f.name, parseLayout(bytesToText(f.bytes)), { columns, maxColumns: max_columns, fromMs, toMs }));
        }
      }
      return { flight: log_id ? flight : undefined, summaries };
    }),
);

server.registerTool(
  "flysto_download_log_file",
  {
    title: "Download an original log file",
    description: "Download an original log file from FlySto and save the unzipped file(s) to a folder on this computer. Returns the saved paths.",
    inputSchema: {
      file_id: z.string(),
      dest_dir: z.string().describe("Folder to save into; created if missing. ~ is allowed."),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
  },
  async ({ file_id, dest_dir }) =>
    run(async () => {
      const dir = expandPath(dest_dir);
      await mkdir(dir, { recursive: true });
      const { bytes, filename } = await client.downloadFile(file_id);
      const files = isZip(bytes) ? unzipFiles(bytes) : [{ name: filename ?? `${file_id}.bin`, bytes }];
      const saved: string[] = [];
      for (const f of files) {
        const p = join(dir, basename(f.name));
        await writeFile(p, f.bytes);
        saved.push(p);
      }
      return { saved };
    }),
);

// ---------- write tools ----------

if (!READ_ONLY) {
  server.registerTool(
    "flysto_upload_log",
    {
      title: "Upload a log file",
      description:
        "Upload one avionics log file (CSV, or a ZIP holding one file) from this computer to FlySto, sending only data FlySto doesn't have yet. By default it looks up the newest data FlySto has for the aircraft (from the tail number in a Dynon export's file name, the 'aircraft' argument, or the only aircraft in the account) and keeps only the power-on sessions that start after it, so a Dynon SkyView/HDX USER_LOG_DATA export that holds weeks of flights uploads just the new ones. A file with nothing newer is not uploaded. Use dry_run first to see the cutoff and what would be sent. Waits briefly for processing and reports the created logs.",
      inputSchema: {
        path: z.string().describe("Path to the log file. ~ is allowed."),
        aircraft: z.string().optional().describe("Tail number or FlySto aircraft id. Optional for Dynon exports (read from the file name) or single-aircraft accounts."),
        only_new: z.boolean().optional().describe("Default true. false uploads the whole file."),
        cutoff: z.string().optional().describe("Override the cutoff, ISO 8601 UTC (for example 2026-12-12T18:00:00Z)"),
        dry_run: z.boolean().optional().describe("Report the cutoff and what would be uploaded, without uploading"),
        wait_seconds: z.number().int().min(0).max(120).optional().describe("How long to wait for processing (a few checks with growing gaps). Default 30, 0 to skip."),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async ({ path, aircraft, only_new, cutoff, dry_run, wait_seconds }) =>
      run(async () => {
        const p = expandPath(path);
        const c = await cutoffFor(p, aircraft, only_new ?? true, cutoff);
        const prep = await prepareUpload(p, c.cutoffMs);
        const { zip, ...report } = prep;
        const info = { ...describeCutoff(c), ...report };
        if (dry_run || prep.action === "skip" || !zip) return { dryRun: !!dry_run, ...info };
        const { fileId, duplicate } = await client.uploadZip(zip);
        if (duplicate) {
          const { data } = await client.fileState(fileId);
          return { ...info, fileId, duplicate: true, note: "FlySto already had this exact content; no new logs created.", ...data };
        }
        const state = await waitForProcessing(fileId, wait_seconds ?? 30);
        return { ...info, fileId, duplicate: false, ...state };
      }),
  );

  server.registerTool(
    "flysto_upload_folder",
    {
      title: "Upload new log files from a folder",
      description:
        "Upload log files from a folder (a Dynon USB stick, or a G3X SD card's data_log folder) to FlySto, sending only data newer than what FlySto has for each aircraft (see flysto_upload_log). Files are processed oldest first and the cutoff moves forward after each one, so overlapping Dynon exports never send the same session twice. Does not wait for processing; use flysto_check_upload with the returned file IDs later.",
      inputSchema: {
        folder: z.string().describe("Folder path. ~ is allowed."),
        aircraft: z.string().optional().describe("Tail number or FlySto aircraft id, if it can't be read from the file names"),
        only_new: z.boolean().optional().describe("Default true. false uploads every matching file whole."),
        extensions: z.array(z.string()).optional().describe("File extensions to include. Default [\".csv\"]."),
        modified_since: z.string().optional().describe("Only files modified on or after this date (yyyy-mm-dd)"),
        max_files: z.number().int().min(1).max(200).optional().describe("Consider at most this many of the newest files. Default 20."),
        dry_run: z.boolean().optional().describe("Report the cutoff and what each file would send, without uploading"),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async ({ folder, aircraft, only_new, extensions, modified_since, max_files, dry_run }) =>
      run(async () => {
        const dir = expandPath(folder);
        const exts = (extensions ?? [".csv"]).map((e) => (e.startsWith(".") ? e : `.${e}`).toLowerCase());
        const since = modified_since ? new Date(modified_since).getTime() : 0;
        if (Number.isNaN(since)) throw new Error(`Bad modified_since date: ${modified_since}`);
        const entries = await readdir(dir);
        const candidates: { path: string; mtime: number; size: number }[] = [];
        for (const e of entries) {
          if (e.startsWith(".") || !exts.includes(extname(e).toLowerCase())) continue;
          const p = join(dir, e);
          const s = await stat(p);
          if (s.isFile() && s.mtimeMs >= since && s.size > 0) candidates.push({ path: p, mtime: s.mtimeMs, size: s.size });
        }
        candidates.sort((x, y) => y.mtime - x.mtime);
        // Newest N, then processed oldest first so the running cutoff only moves forward.
        const picked = candidates.slice(0, max_files ?? 20).reverse();
        const onlyNew = only_new ?? true;
        const running = new Map<string, number | null>(); // aircraft id -> cutoff for the next file
        const results: Record<string, unknown>[] = [];
        for (const c of picked) {
          try {
            let cut = await cutoffFor(c.path, aircraft, onlyNew);
            const key = cut.aircraft?.id ?? "";
            if (onlyNew && running.has(key)) cut = { ...cut, cutoffMs: running.get(key)! };
            const prep = await prepareUpload(c.path, cut.cutoffMs);
            const { zip, ...report } = prep;
            const row: Record<string, unknown> = { ...describeCutoff(cut), ...report };
            if (!dry_run && zip && prep.action !== "skip") {
              const { fileId, duplicate } = await client.uploadZip(zip);
              row.fileId = fileId;
              row.status = duplicate ? "duplicate" : "uploaded";
            } else {
              row.status = prep.action === "skip" ? "skipped" : "would upload";
            }
            // Move this aircraft's cutoff past everything in the file just handled.
            if (onlyNew && prep.action !== "skip") {
              const latest = latestTime(parseLayout(bytesToText(new Uint8Array(await readFile(c.path)))));
              if (latest !== undefined) running.set(key, Math.max(latest, cut.cutoffMs ?? -Infinity));
            } else if (onlyNew && !running.has(key)) {
              running.set(key, cut.cutoffMs);
            }
            results.push(row);
          } catch (e) {
            results.push({ file: basename(c.path), status: "error", error: e instanceof Error ? e.message : String(e) });
          }
        }
        const count = (s: string) => results.filter((r) => r.status === s).length;
        return {
          folder: dir,
          dryRun: !!dry_run,
          matching: candidates.length,
          considered: picked.length,
          uploaded: count("uploaded"),
          wouldUpload: count("would upload"),
          skipped: count("skipped"),
          duplicates: count("duplicate"),
          errors: count("error"),
          results,
        };
      }),
  );

  server.registerTool(
    "flysto_set_log_tags",
    {
      title: "Replace a log's tags",
      description: "Replace all tags of a log. Send the full list; an empty list removes all tags.",
      inputSchema: { log_id: z.string(), tags: z.array(z.string()) },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    },
    async ({ log_id, tags }) => run(async () => (await client.setLogJson(log_id, "tags", tags), { ok: true, log_id, tags })),
  );

  server.registerTool(
    "flysto_set_log_remarks",
    {
      title: "Replace a log's remarks",
      description: "Replace the remarks of a log with plain text. Empty text clears them.",
      inputSchema: { log_id: z.string(), remarks: z.string() },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    },
    async ({ log_id, remarks }) => run(async () => (await client.setLogText(log_id, "remarks", remarks), { ok: true, log_id })),
  );

  server.registerTool(
    "flysto_set_log_value",
    {
      title: "Set a weight, fuel or total value",
      description:
        "Set one weight, fuel or aircraft total value on a log. Numbers without units use the user's FlySto units; weights may add lb/kg, fuel may add usg/L. A log has one weight, so setting one weight clears the others. Use 'null' to clear.",
      inputSchema: {
        log_id: z.string(),
        property: z.enum([
          "ramp-weight",
          "takeoff-weight",
          "landing-weight",
          "zero-fuel-weight",
          "payload",
          "start-fuel",
          "end-fuel",
          "used-fuel",
          "fuel-uplift",
          "total-airtime",
          "total-engine-time",
          "total-flights",
          "total-landings",
          "total-startups",
        ]),
        value: z.string().describe("For example '1650 lb', '24 usg', '1273.4', or 'null'"),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    },
    async ({ log_id, property, value }) =>
      run(async () => (await client.setLogText(log_id, property, value), { ok: true, log_id, property, value })),
  );

  server.registerTool(
    "flysto_set_log_crew",
    {
      title: "Replace a log's crew",
      description:
        "Replace the full crew of a log. Anyone not listed is removed. Each entry needs a role (PIC, Pilot Flying, Pilot Monitoring, Instructor, Examiner, Student, Passenger, Copilot, Companion; exact case) and either a crew id (from flysto_list_crew) or a name (creates the member if new).",
      inputSchema: {
        log_id: z.string(),
        crew: z.array(
          z.object({
            id: z.number().int().optional(),
            name: z.string().optional(),
            role: z.union([z.string(), z.number().int()]),
          }),
        ),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    },
    async ({ log_id, crew }) => run(async () => (await client.setLogJson(log_id, "crew", crew), { ok: true, log_id, crew })),
  );

  server.registerTool(
    "flysto_set_flag_status",
    {
      title: "Set a flag's review status",
      description:
        "Set the review status of one flag on one log: included (counts in Insights), excluded, unreviewed, or null to reset. Does not change flag rules.",
      inputSchema: {
        log_id: z.string(),
        flag_id: z.number().int(),
        status: z.enum(["included", "excluded", "unreviewed", "null"]),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async ({ log_id, flag_id, status }) =>
      run(async () => (await client.setFlagText(log_id, flag_id, "status", status), { ok: true, log_id, flag_id, status })),
  );

  server.registerTool(
    "flysto_set_flag_remarks",
    {
      title: "Replace a flag's remarks",
      description: "Replace the remarks of one flag on one log. Empty text clears them.",
      inputSchema: { log_id: z.string(), flag_id: z.number().int(), remarks: z.string() },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    },
    async ({ log_id, flag_id, remarks }) =>
      run(async () => (await client.setFlagText(log_id, flag_id, "remarks", remarks), { ok: true, log_id, flag_id })),
  );

  server.registerTool(
    "flysto_set_flag_tags",
    {
      title: "Replace a flag's tags",
      description: "Replace all tags of one flag on one log. Flag tags are separate from log tags.",
      inputSchema: { log_id: z.string(), flag_id: z.number().int(), tags: z.array(z.string()) },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    },
    async ({ log_id, flag_id, tags }) =>
      run(async () => (await client.setFlagTags(log_id, flag_id, tags), { ok: true, log_id, flag_id, tags })),
  );
}

// ---------- start ----------

const transport = new StdioServerTransport();
await server.connect(transport);
console.error(`flysto-mcp ${VERSION} running on stdio${READ_ONLY ? " (read-only)" : ""}`);
