import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import { normalizeServers, runBenchmark } from "./public/measure.js";

const ROOT = path.dirname(fileURLToPath(import.meta.url));

function loadConfiguredServers() {
  const code = fs.readFileSync(path.join(ROOT, "public", "config.js"), "utf8");
  const sandbox = { window: {} };
  vm.createContext(sandbox);
  vm.runInContext(code, sandbox, { timeout: 1000 });
  return sandbox.window.SPEEDTEST_SERVERS || [];
}

function parseArgs(argv) {
  const opts = {};
  const urls = [];
  for (const arg of argv) {
    if (arg.startsWith("--duration-ms=")) opts.measureMs = Number(arg.slice("--duration-ms=".length));
    else if (arg.startsWith("--wake-ms=")) opts.wakeBudgetMs = Number(arg.slice("--wake-ms=".length));
    else if (arg.startsWith("--")) continue;
    else urls.push(arg);
  }
  return { opts, urls };
}

function serversFromUrls(urls) {
  return urls.map((url) => ({ name: url, url }));
}

const { opts, urls } = parseArgs(process.argv.slice(2));
const servers = urls.length ? serversFromUrls(urls) : loadConfiguredServers();
const list = normalizeServers(servers);

if (!list.length) {
  process.stdout.write(JSON.stringify({ results: [], error: "no servers configured" }) + "\n");
  process.exit(1);
}

const report = await runBenchmark(list, opts);
process.stdout.write(JSON.stringify(report, null, 2) + "\n");
process.exit(report.results.every((r) => r.ok) ? 0 : 2);
