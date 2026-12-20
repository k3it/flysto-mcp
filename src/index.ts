#!/usr/bin/env node
// flysto-mcp: an MCP server for the FlySto Public API (https://www.flysto.net).
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { readFile, readdir, stat, mkdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve, extname, basename } from "node:path";
import { FlyStoClient, DEFAULT_BASE_URL } from "./client.js";
import { compactLog } from "./format.js";
import { isZip, zipSingleFile, zipEntryCount, unzipFiles, summarizeCsv } from "./logfile.js";

const VERSION = "0.1.0";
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

async function prepareZip(path: string): Promise<{ zip: Uint8Array; name: string }> {
  const bytes = new Uint8Array(await readFile(path));
  if (isZip(bytes)) {
    const n = zipEntryCount(bytes);
    if (n !== 1) throw new Error(`${path} is a ZIP with ${n} files. FlySto needs exactly one log file per ZIP.`);
    return { zip: bytes, name: basename(path) };
  }
  return { zip: zipSingleFile(path, bytes), name: basename(path) };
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
  "flysto_summarize_log_file",
  {
    title: "Summarize an original log file",
    description:
      "Download the original avionics log file(s) of a log (for example a Garmin G3X CSV) and return per-column statistics (min, max, mean, first, last) instead of raw data. Use 'columns' to focus on engine or flight parameters, for example [\"CHT\", \"EGT\", \"Oil\", \"FF\"]. Get file IDs from the 'files' list of flysto_get_log.",
    inputSchema: {
      file_id: z.string().describe("File ID from a log's 'files' list"),
      columns: z.array(z.string()).optional().describe("Case-insensitive substrings of column names to include"),
      max_columns: z.number().int().min(1).max(300).optional().describe("Default 60"),
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  async ({ file_id, columns, max_columns }) =>
    run(async () => {
      const { bytes, filename } = await client.downloadFile(file_id);
      const files = isZip(bytes) ? unzipFiles(bytes) : [{ name: filename ?? file_id, bytes }];
      return files.map((f) => {
        if (!/\.(csv|txt)$/i.test(f.name)) return { file: f.name, size: f.bytes.length, note: "Not a CSV file, no summary." };
        return summarizeCsv(f.name, new TextDecoder("latin1").decode(f.bytes), columns, max_columns);
      });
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
        "Upload one avionics log file (CSV or similar, or a ZIP containing exactly one file) from this computer to FlySto. Non-ZIP files are zipped automatically. FlySto detects duplicates by content. Waits briefly for processing and reports the created logs.",
      inputSchema: {
        path: z.string().describe("Path to the log file. ~ is allowed."),
        wait_seconds: z.number().int().min(0).max(120).optional().describe("How long to wait for processing (a few checks with growing gaps). Default 30, 0 to skip."),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async ({ path, wait_seconds }) =>
      run(async () => {
        const p = expandPath(path);
        const { zip, name } = await prepareZip(p);
        const { fileId, duplicate } = await client.uploadZip(zip);
        if (duplicate) {
          const { data } = await client.fileState(fileId);
          return { file: name, fileId, duplicate: true, note: "Already on FlySto; no new logs created.", ...data };
        }
        const state = await waitForProcessing(fileId, wait_seconds ?? 30);
        return { file: name, fileId, duplicate: false, ...state };
      }),
  );

  server.registerTool(
    "flysto_upload_folder",
    {
      title: "Upload new log files from a folder",
      description:
        "Upload log files from a folder (for example the G3X SD card's data_log folder) to FlySto. Files already on FlySto are reported as duplicates and skipped by FlySto. Does not wait for processing; use flysto_check_upload with the returned file IDs later.",
      inputSchema: {
        folder: z.string().describe("Folder path. ~ is allowed."),
        extensions: z.array(z.string()).optional().describe("File extensions to include. Default [\".csv\"]."),
        modified_since: z.string().optional().describe("Only files modified on or after this date (yyyy-mm-dd)"),
        max_files: z.number().int().min(1).max(200).optional().describe("Upload at most this many, newest first. Default 20."),
        dry_run: z.boolean().optional().describe("List what would be uploaded without uploading"),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async ({ folder, extensions, modified_since, max_files, dry_run }) =>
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
        const picked = candidates.slice(0, max_files ?? 20);
        if (dry_run) {
          return {
            folder: dir,
            matching: candidates.length,
            wouldUpload: picked.map((c) => ({ file: basename(c.path), size: c.size, modified: new Date(c.mtime).toISOString() })),
          };
        }
        const results = [];
        for (const c of picked) {
          try {
            const { zip } = await prepareZip(c.path);
            const { fileId, duplicate } = await client.uploadZip(zip);
            results.push({ file: basename(c.path), fileId, status: duplicate ? "duplicate" : "uploaded" });
          } catch (e) {
            results.push({ file: basename(c.path), status: "error", error: e instanceof Error ? e.message : String(e) });
          }
        }
        return {
          folder: dir,
          matching: candidates.length,
          attempted: picked.length,
          uploaded: results.filter((r) => r.status === "uploaded").length,
          duplicates: results.filter((r) => r.status === "duplicate").length,
          errors: results.filter((r) => r.status === "error").length,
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
