// Builds plugin/server/index.mjs (one self-contained file, committed for the Claude plugin)
// and flysto-mcp.mcpb (Claude Desktop extension).
import { build } from "esbuild";
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { fileURLToPath } from "node:url";

process.chdir(fileURLToPath(new URL("..", import.meta.url)));
const read = (f) => readFileSync(f, "utf8");
const json = (f) => JSON.parse(read(f));

const version = json("package.json").version;
const server = json("server.json");
const others = {
  "manifest.json": json("manifest.json").version,
  "plugin.json": json("plugin/.claude-plugin/plugin.json").version,
  "server.json": server.version,
  "server.json package": server.packages[0].version,
  "src/index.ts": /const VERSION = "([^"]+)"/.exec(read("src/index.ts"))?.[1],
};
for (const [name, v] of Object.entries(others)) {
  if (v !== version) throw new Error(`${name} is version ${v}, package.json is ${version}`);
}

await build({
  entryPoints: ["src/index.ts"],
  outfile: "plugin/server/index.mjs",
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node18",
  legalComments: "eof",
  // CommonJS dependencies call require() for Node built-ins.
  banner: { js: 'import { createRequire as __createRequire } from "node:module";\nconst require = __createRequire(import.meta.url);' },
});
cpSync("LICENSE", "plugin/LICENSE");

const stage = "build/mcpb";
rmSync("build", { recursive: true, force: true });
mkdirSync(`${stage}/server`, { recursive: true });
cpSync("plugin/server/index.mjs", `${stage}/server/index.mjs`);
cpSync("manifest.json", `${stage}/manifest.json`);
cpSync("assets/icon.png", `${stage}/icon.png`);
cpSync("README.md", `${stage}/README.md`);
cpSync("LICENSE", `${stage}/LICENSE`);
const cli = "node_modules/@anthropic-ai/mcpb/dist/cli/cli.js";
execFileSync(process.execPath, [cli, "pack", stage, "build/flysto-mcp.mcpb"], { stdio: "inherit" });
