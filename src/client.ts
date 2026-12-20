// Thin HTTP client for the FlySto Public API.
// Docs: https://flysto.youtrack.cloud/articles/CS-A-5
// Swagger: https://www.flysto.net/public-api/swagger

export const DEFAULT_BASE_URL = "https://www.flysto.net/public-api";

export class FlyStoError extends Error {
  constructor(
    public status: number,
    message: string,
    public body?: string,
  ) {
    super(message);
    this.name = "FlyStoError";
  }
}

// What each status code usually means, per the FlySto docs.
const STATUS_HINTS: Record<number, string> = {
  400: "Invalid parameter or request body.",
  401: "Invalid API token, or the token lacks the permission this endpoint needs. Check the token's permissions at https://www.flysto.net/account/api.",
  403: "No access: the log, file, aircraft or crew member belongs to another account. The API only covers aircraft and log files in your own account.",
  404: "Not found: unknown or deleted log, file, aircraft, crew member or flag.",
  409: "Conflict.",
};

export interface RequestOptions {
  method?: "GET" | "POST" | "PUT" | "DELETE";
  query?: Record<string, string | number | undefined>;
  body?: BodyInit;
  contentType?: string;
  // Accept these statuses as non-errors (for example 409 on upload).
  okStatuses?: number[];
}

export class FlyStoClient {
  constructor(
    private token: string,
    private baseUrl: string = DEFAULT_BASE_URL,
  ) {
    if (!token) throw new Error("FLYSTO_API_TOKEN is not set.");
    this.baseUrl = baseUrl.replace(/\/+$/, "");
  }

  url(path: string, query?: RequestOptions["query"]): string {
    // Accept a full URL (for example the "next" link from a log list).
    const u = /^https?:\/\//.test(path) ? new URL(path) : new URL(this.baseUrl + path);
    if (query) {
      for (const [k, v] of Object.entries(query)) {
        if (v !== undefined && v !== "") u.searchParams.set(k, String(v));
      }
    }
    return u.toString();
  }

  async raw(path: string, opts: RequestOptions = {}): Promise<Response> {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.token}`,
      "User-Agent": "flysto-mcp",
    };
    if (opts.contentType) headers["Content-Type"] = opts.contentType;
    const res = await fetch(this.url(path, opts.query), {
      method: opts.method ?? "GET",
      headers,
      body: opts.body,
    });
    if (!res.ok && !(opts.okStatuses ?? []).includes(res.status)) {
      const text = await res.text().catch(() => "");
      const hint = STATUS_HINTS[res.status] ?? "";
      throw new FlyStoError(
        res.status,
        `FlySto API ${opts.method ?? "GET"} ${path} failed with HTTP ${res.status}. ${hint} ${text.slice(0, 500)}`.trim(),
        text,
      );
    }
    return res;
  }

  async json<T = unknown>(path: string, opts: RequestOptions = {}): Promise<{ status: number; data: T }> {
    const res = await this.raw(path, opts);
    const text = await res.text();
    return { status: res.status, data: (text ? JSON.parse(text) : null) as T };
  }

  // --- Read ---

  listLogs(query: Record<string, string | number | undefined>) {
    return this.json<LogListResponse>("/logs", { query });
  }

  listLogsByUrl(nextUrl: string) {
    if (!nextUrl.startsWith(this.baseUrl)) {
      throw new Error(`Refusing to follow a "next" URL outside ${this.baseUrl}.`);
    }
    return this.json<LogListResponse>(nextUrl);
  }

  getLog(logId: string, detail?: string) {
    return this.json<FlyStoLog>(`/logs/${enc(logId)}`, { query: { detail } });
  }

  listAircraft() {
    return this.json<unknown>("/aircraft");
  }

  listCrew() {
    return this.json<unknown>("/crew");
  }

  // --- Upload and files ---

  async uploadZip(zip: Uint8Array): Promise<{ fileId: string; duplicate: boolean }> {
    const { status, data } = await this.json<{ fileId: string }>("/log-upload", {
      method: "POST",
      contentType: "application/zip",
      body: zip as unknown as BodyInit,
      okStatuses: [409],
    });
    return { fileId: data?.fileId, duplicate: status === 409 };
  }

  fileState(fileId: string) {
    return this.json<{ processed: boolean; logs?: string[]; error?: string }>(`/log-files/${enc(fileId)}`);
  }

  async downloadFile(fileId: string): Promise<{ bytes: Uint8Array; filename?: string }> {
    const res = await this.raw(`/log-files/${enc(fileId)}/download`);
    const cd = res.headers.get("content-disposition") ?? "";
    const m = /filename\*?=(?:UTF-8'')?"?([^";]+)"?/i.exec(cd);
    return { bytes: new Uint8Array(await res.arrayBuffer()), filename: m ? decodeURIComponent(m[1]) : undefined };
  }

  // --- Write ---

  setLogJson(logId: string, property: "crew" | "tags", value: unknown) {
    return this.raw(`/logs/${enc(logId)}/${property}`, {
      method: "PUT",
      contentType: "application/json",
      body: JSON.stringify(value),
    });
  }

  setLogText(logId: string, property: string, value: string) {
    return this.raw(`/logs/${enc(logId)}/${enc(property)}`, {
      method: "PUT",
      contentType: "text/plain",
      body: value,
    });
  }

  setFlagText(logId: string, flagId: number | string, property: "status" | "remarks", value: string) {
    return this.raw(`/logs/${enc(logId)}/flag/${enc(String(flagId))}/${property}`, {
      method: "PUT",
      contentType: "text/plain",
      body: value,
    });
  }

  setFlagTags(logId: string, flagId: number | string, tags: string[]) {
    return this.raw(`/logs/${enc(logId)}/flag/${enc(String(flagId))}/tags`, {
      method: "PUT",
      contentType: "application/json",
      body: JSON.stringify(tags),
    });
  }
}

function enc(s: string): string {
  return encodeURIComponent(s);
}

// --- Types (partial, from the docs) ---

export interface FlyStoParam {
  name: string;
  value?: string | number;
  units?: string;
  level?: string;
  crew?: { id: number; name: string; role: string }[];
}

export interface FlyStoLog {
  id: string;
  url: string;
  date: string;
  aircraft?: string;
  "aircraft-id"?: string;
  from?: string;
  to?: string;
  files?: { id: string; name: string; size: number; format: string }[];
  parameters?: FlyStoParam[];
  takeoffs?: { time: string; airport?: string; runway?: string; parameters?: FlyStoParam[] }[];
  approaches?: { time: string; type?: string; airport?: string; runway?: string; parameters?: FlyStoParam[] }[];
  flags?: { id: number; url: string; status: string; severity: string; description: string; tags?: string[]; remarks?: string }[];
}

export interface LogListResponse {
  logs: FlyStoLog[];
  next?: string;
  timestamp?: string;
}
