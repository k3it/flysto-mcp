// Draws assets/icon.png (512x512): an original mark, a flight track over a rounded square.
import { writeFileSync } from "node:fs";
import { deflateSync, crc32 } from "node:zlib";

const N = 512;
const px = Buffer.alloc((N * 4 + 1) * N);
const bez = (t) => {
  const p = [[96, 392], [150, 150], [290, 420], [400, 128]];
  const u = 1 - t;
  return [0, 1].map((i) => u * u * u * p[0][i] + 3 * u * u * t * p[1][i] + 3 * u * t * t * p[2][i] + t * t * t * p[3][i]);
};
const track = Array.from({ length: 800 }, (_, i) => bez(i / 799));
const clamp = (v) => Math.max(0, Math.min(1, v));
for (let y = 0; y < N; y++) {
  for (let x = 0; x < N; x++) {
    // rounded square with a vertical blue gradient, transparent outside
    const r = 112;
    const dx = Math.max(Math.abs(x - 255.5) - (240 - r), 0);
    const dy = Math.max(Math.abs(y - 255.5) - (240 - r), 0);
    const alpha = clamp(r - Math.hypot(dx, dy) + 0.5);
    let c = [20 + (y / N) * 4, 70 + (1 - y / N) * 60, 130 + (1 - y / N) * 80];
    let d = Infinity;
    for (const [a, b] of track) d = Math.min(d, Math.hypot(x - a, y - b));
    const ink = Math.max(clamp(13 - d), clamp(30 - Math.hypot(x - 96, y - 392)), clamp(46 - Math.hypot(x - 400, y - 128)));
    const target = Math.hypot(x - 400, y - 128) < 46 ? [255, 184, 60] : [255, 255, 255];
    c = c.map((v, i) => Math.round(v + (target[i] - v) * ink));
    px.set([...c, Math.round(alpha * 255)], y * (N * 4 + 1) + 1 + x * 4);
  }
}
const chunk = (type, data) => {
  const body = Buffer.concat([Buffer.from(type), data]);
  const out = Buffer.alloc(body.length + 8);
  out.writeUInt32BE(data.length, 0);
  body.copy(out, 4);
  out.writeUInt32BE(crc32(body), body.length + 4);
  return out;
};
const head = Buffer.alloc(13);
head.writeUInt32BE(N, 0);
head.writeUInt32BE(N, 4);
head.set([8, 6, 0, 0, 0], 8);
writeFileSync(new URL("../assets/icon.png", import.meta.url), Buffer.concat([
  Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", head), chunk("IDAT", deflateSync(px)), chunk("IEND", Buffer.alloc(0)),
]));
