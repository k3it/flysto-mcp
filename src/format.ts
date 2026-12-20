// Turns FlySto log JSON into a compact shape that is cheaper for a model to read.
import type { FlyStoLog, FlyStoParam } from "./client.js";

function paramValue(p: FlyStoParam): unknown {
  if (p.crew) return p.crew.map((c) => `${c.name} (${c.role}, id ${c.id})`);
  if (p.value === undefined) return undefined;
  let v = p.units ? `${p.value} ${p.units}` : p.value;
  if (p.level && p.level !== "normal") v = `${v} [${p.level}]`;
  return v;
}

export function flattenParams(params?: FlyStoParam[]): Record<string, unknown> | undefined {
  if (!params?.length) return undefined;
  const out: Record<string, unknown> = {};
  for (const p of params) {
    const v = paramValue(p);
    if (v !== undefined) out[p.name] = v;
  }
  return out;
}

export function compactLog(log: FlyStoLog): Record<string, unknown> {
  const out: Record<string, unknown> = {
    id: log.id,
    date: log.date,
    aircraft: log.aircraft,
    "aircraft-id": log["aircraft-id"],
    from: log.from,
    to: log.to,
    url: log.url,
  };
  if (log.files?.length) {
    out.files = log.files.map((f) => ({ id: f.id, name: f.name, format: f.format, size: f.size }));
  }
  const params = flattenParams(log.parameters);
  if (params) out.parameters = params;
  if (log.takeoffs?.length) {
    out.takeoffs = log.takeoffs.map((t) => ({
      time: t.time,
      airport: t.airport,
      runway: t.runway,
      ...(flattenParams(t.parameters) ?? {}),
    }));
  }
  if (log.approaches?.length) {
    out.approaches = log.approaches.map((a) => ({
      time: a.time,
      type: a.type,
      airport: a.airport,
      runway: a.runway,
      ...(flattenParams(a.parameters) ?? {}),
    }));
  }
  if (log.flags?.length) {
    out.flags = log.flags.map((f) => ({
      id: f.id,
      severity: f.severity,
      status: f.status,
      description: f.description,
      ...(f.tags?.length ? { tags: f.tags } : {}),
      ...(f.remarks ? { remarks: f.remarks } : {}),
    }));
  }
  // Drop undefined keys.
  for (const k of Object.keys(out)) if (out[k] === undefined) delete out[k];
  return out;
}
