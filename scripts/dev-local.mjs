import { existsSync, readFileSync } from "node:fs";
import { spawn, spawnSync } from "node:child_process";

function loadEnv(path) {
  if (!existsSync(path)) return {};
  return Object.fromEntries(readFileSync(path, "utf8").split(/\r?\n/).flatMap((line) => {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) return [];
    const match = trimmed.match(/^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/);
    if (!match) return [];
    let value = match[2].trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) value = value.slice(1, -1);
    return [[match[1], value]];
  }));
}

const env = { ...process.env, ...loadEnv(".env") };
const npmCommand = process.platform === "win32" ? "npm.cmd" : "npm";
if (!existsSync("dist/server/index.js")) {
  const build = spawnSync(npmCommand, ["run", "build"], { env, stdio: "inherit" });
  if (build.status !== 0) process.exit(build.status ?? 1);
}

const processes = [
  { name: "web", command: npmCommand, args: ["run", "start:web"] },
  { name: "api", command: process.execPath, args: ["local/api-server.ts"] },
  { name: "poller", command: process.execPath, args: ["local/poller.ts"] },
  { name: "worker", command: process.execPath, args: ["local/worker.ts"] },
];

const children = processes.map(({ name, command, args }) => {
  const child = spawn(command, args, { env, stdio: "inherit" });
  child.once("exit", (code, signal) => {
    if (!stopping) {
      console.error(`[gravity-local] ${name} stopped`, { code, signal });
      shutdown(code ?? 1);
    }
  });
  return child;
});

let stopping = false;
console.log("[gravity-local] web:     http://localhost:3000");
console.log(`[gravity-local] api:     http://127.0.0.1:${env.GRAVITY_API_PORT ?? "4040"}`);
console.log(`[gravity-local] polling: every ${Number(env.GRAVITY_AZDO_POLL_MS ?? 180000) / 60000} minutes`);

function shutdown(exitCode = 0) {
  if (stopping) return;
  stopping = true;
  children.forEach((child) => child.kill("SIGTERM"));
  setTimeout(() => process.exit(exitCode), 800).unref();
}

process.on("SIGINT", () => shutdown(0));
process.on("SIGTERM", () => shutdown(0));
