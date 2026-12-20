// Tests for CSV log parsing, trimming and windowed statistics. All data here is synthetic.
import { test } from "node:test";
import assert from "node:assert/strict";
import { parseLayout, sessions, trimAfter, latestTime, summarize } from "../dist/csvlog.js";

// A small Dynon-style export: three power-on sessions. Each starts with rows logged before the
// GPS has a fix (no GPS time), and Session Time resets to zero at each power-on.
function dynonExport() {
  const header = "Session Time,GPS Fix Quality,GPS Date & Time,Indicated Airspeed (knots),Angle of Attack (%),CHT 1 (deg C),";
  const rows = [];
  const session = (startIso, seconds, ias) => {
    const t0 = Date.parse(startIso);
    for (let s = 0; s < 3; s++) rows.push(`${s}.06,0,,0.0,99,40,`); // no fix yet
    for (let s = 3; s < seconds; s++) {
      const t = new Date(t0 + s * 1000).toISOString().slice(0, 19).replace("T", " ");
      rows.push(`${s}.06,2,${t},${ias(s)},${s % 20},${100 + (s % 50)},`);
    }
  };
  session("2026-01-10T15:00:00Z", 120, (s) => (s > 30 ? 110 : 0));
  session("2026-01-17T16:00:00Z", 120, (s) => (s > 30 ? 120 : 0));
  session("2026-01-24T17:00:00Z", 120, (s) => (s > 30 ? 130 : 0));
  return header + "\r\n" + rows.join("\r\n") + "\r\n";
}

test("detects Dynon GPS time and power-on sessions", () => {
  const layout = parseLayout(dynonExport());
  assert.match(layout.timeSource, /GPS Date & Time/);
  const s = sessions(layout);
  assert.equal(s.length, 3);
  assert.equal(s[0].rows, 120);
  assert.equal(new Date(s[2].firstTime).toISOString(), "2026-01-24T17:00:03.000Z");
  assert.equal(new Date(latestTime(layout)).toISOString(), "2026-01-24T17:01:59.000Z");
});

test("trimAfter keeps whole sessions after the cutoff, header first, rows unchanged", () => {
  const text = dynonExport();
  const layout = parseLayout(text);
  const r = trimAfter(text, layout, Date.parse("2026-01-17T16:30:00Z"));
  assert.equal(r.keptSessions, 1);
  assert.equal(r.keptRows, 120); // includes the 3 rows before GPS fix
  const lines = r.text.split("\r\n");
  assert.equal(lines[0], text.split("\r\n")[0]);
  assert.match(lines[1], /^0\.06,0,,/); // the session's first (pre-fix) row
  assert.ok(text.endsWith(r.text.slice(r.text.indexOf("\r\n") + 2)), "body must be an exact tail of the original");
});

test("trimAfter keeps everything after an early cutoff and nothing after a late one", () => {
  const text = dynonExport();
  const layout = parseLayout(text);
  assert.equal(trimAfter(text, layout, Date.parse("2025-12-31T00:00:00Z")).keptChars, text.length);
  const none = trimAfter(text, layout, Date.parse("2026-01-24T17:01:59Z"));
  assert.equal(none.text, null);
  assert.equal(none.keptSessions, 0);
});

test("a session that straddles the cutoff is not re-sent", () => {
  const text = dynonExport();
  const layout = parseLayout(text);
  // Cutoff in the middle of session 2: only session 3 goes.
  const r = trimAfter(text, layout, Date.parse("2026-01-17T16:01:00Z"));
  assert.equal(r.keptSessions, 1);
  assert.equal(r.keptFrom, "2026-01-24T17:00:03.000Z");
});

test("summarize limits rows to a time window and reports when the max happened", () => {
  const layout = parseLayout(dynonExport());
  const s = summarize("x.csv", layout, {
    columns: ["airspeed", "angle of attack"],
    fromMs: Date.parse("2026-01-17T16:00:31Z"),
    toMs: Date.parse("2026-01-17T16:01:59Z"),
  });
  assert.equal(s.rows, 89);
  assert.equal(s.columns, undefined); // not repeated when filtering
  const ias = s.stats.find((c) => c.column.startsWith("Indicated"));
  assert.equal(ias.min, 120);
  assert.equal(ias.max, 120);
  const aoa = s.stats.find((c) => c.column.startsWith("Angle"));
  assert.equal(aoa.max, 19);
  assert.ok(aoa.maxAt.startsWith("2026-01-17T16:00:"));
});

test("Garmin style local time with UTC offset", () => {
  const text = [
    '#airframe_info, log_version="1.00", airframe_name="Test"',
    "Local Date (yyyy-mm-dd),Local Time (hh:mm:ss),UTC Offset (hh:mm),Oil Temp (deg F)",
    "Lcl Date,Lcl Time,UTCOfst,OilT",
    "2026-01-10,10:00:00,-05:00,150",
    "2026-01-10,10:00:01,-05:00,160",
  ].join("\n");
  const layout = parseLayout(text);
  assert.match(layout.timeSource, /Lcl Date/);
  assert.equal(new Date(latestTime(layout)).toISOString(), "2026-01-10T15:00:01.000Z");
  const s = summarize("g.csv", layout, { columns: ["OilT"] });
  assert.equal(s.stats[0].max, 160);
});

test("CSV without timestamps still summarizes and says it can't window", () => {
  const layout = parseLayout("a,b\n1,2\n3,4\n");
  assert.equal(layout.timeOf, null);
  const s = summarize("plain.csv", layout, { fromMs: 0, toMs: 1 });
  assert.equal(s.rows, 2);
  assert.match(s.note, /whole file/);
});
