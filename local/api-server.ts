import { execFileSync } from "node:child_process";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { hostname } from "node:os";
import { config, configurationState } from "./config.ts";
import { database, getRunDetails, heartbeat, isPollingEnabled, listReviewRuns, setRuntimeSetting } from "./database.ts";
import { graphSnapshot } from "./graph.ts";
import { peopleSnapshot } from "./people.ts";
import { repositoryHealthSnapshot } from "./health.ts";
import { enqueueManualRun } from "./queue.ts";
import { cachedPullRequests, cachedRepositories } from "./scm-cache.ts";

const runtimeVersions = {
  git: commandVersion("git", ["--version"]),
  copilot: commandVersion(config.copilotBin, ["--version"]),
  node: process.version,
};

function commandVersion(command: string, args: string[]): string | null {
  try { return execFileSync(command, args, { encoding: "utf8", timeout: 5_000 }).trim().split("\n")[0] ?? null; }
  catch { return null; }
}

function json(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "Access-Control-Allow-Origin": "http://localhost:3000",
    "Access-Control-Allow-Headers": "authorization, content-type",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  });
  response.end(JSON.stringify(body));
}

async function readJson(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    length += buffer.length;
    if (length > 2_000_000) throw new Error("Request body exceeds 2 MB");
    chunks.push(buffer);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

function statusPayload() {
  const worker = database.prepare("SELECT * FROM runtime_heartbeats WHERE process_name = 'worker'").get() as { pid: number; version: string | null; updated_at: string } | undefined;
  const poller = database.prepare("SELECT * FROM runtime_heartbeats WHERE process_name = 'poller'").get() as { pid: number; version: string | null; updated_at: string } | undefined;
  const workerAge = worker ? Date.now() - Date.parse(worker.updated_at) : Number.POSITIVE_INFINITY;
  const pollerAge = poller ? Date.now() - Date.parse(poller.updated_at) : Number.POSITIVE_INFINITY;
  let pollerDetails: unknown = null;
  try { pollerDetails = poller?.version ? JSON.parse(poller.version) : null; } catch { pollerDetails = poller?.version ?? null; }
  const counts = database.prepare("SELECT state, COUNT(*) AS count FROM review_runs GROUP BY state").all() as unknown as Array<{ state: string; count: number }>;
  return {
    mode: "local",
    machine: hostname(),
    api: { online: true, pid: process.pid, port: config.apiPort },
    worker: { online: workerAge < 15_000, ...worker },
    poller: { online: pollerAge < 15_000, pid: poller?.pid, updated_at: poller?.updated_at, details: pollerDetails },
    versions: runtimeVersions,
    configuration: configurationState(),
    settings: { pollingEnabled: isPollingEnabled() },
    queue: Object.fromEntries(counts.map((row) => [row.state, row.count])),
  };
}

async function route(request: IncomingMessage, response: ServerResponse): Promise<void> {
  const url = new URL(request.url ?? "/", `http://${request.headers.host ?? "localhost"}`);
  const method = request.method ?? "GET";
  if (method === "OPTIONS") return json(response, 204, null);
  if (method === "GET" && (url.pathname === "/health" || url.pathname === "/api/status")) return json(response, 200, statusPayload());
  if (method === "GET" && url.pathname === "/api/settings/polling") return json(response, 200, { enabled: isPollingEnabled() });
  if (method === "POST" && url.pathname === "/api/settings/polling") {
    const payload = await readJson(request) as { enabled?: unknown };
    if (typeof payload.enabled !== "boolean") return json(response, 400, { error: "enabled must be a boolean" });
    setRuntimeSetting("polling_enabled", String(payload.enabled));
    console.log("[api:polling] changed", { enabled: payload.enabled });
    return json(response, 200, { enabled: payload.enabled });
  }
  if (method === "GET" && url.pathname === "/api/review-runs") return json(response, 200, { value: listReviewRuns() });
  if (method === "GET" && url.pathname === "/api/graph") return json(response, 200, graphSnapshot(url.searchParams.get("project") ?? config.azureProject));
  if (method === "GET" && url.pathname === "/api/people") return json(response, 200, peopleSnapshot(url.searchParams.get("project") ?? config.azureProject));
  if (method === "GET" && url.pathname === "/api/repository-health") return json(response, 200, repositoryHealthSnapshot(url.searchParams.get("project") ?? config.azureProject));
  if (method === "GET" && url.pathname.startsWith("/api/review-runs/")) {
    const value = getRunDetails(decodeURIComponent(url.pathname.slice("/api/review-runs/".length)));
    return json(response, value ? 200 : 404, value ?? { error: "Review run not found" });
  }
  if (method === "POST" && url.pathname === "/api/review-runs") {
    const result = enqueueManualRun(await readJson(request) as Parameters<typeof enqueueManualRun>[0]);
    console.log("[api:manual-review] queued", result);
    return json(response, 202, result);
  }
  if (method === "POST" && url.pathname.startsWith("/api/review-runs/") && url.pathname.endsWith("/retry")) {
    const id = decodeURIComponent(url.pathname.slice("/api/review-runs/".length, -"/retry".length));
    const run = getRunDetails(id);
    if (!run) return json(response, 404, { error: "Review run not found" });
    database.exec("BEGIN IMMEDIATE");
    try {
      database.prepare("DELETE FROM findings WHERE review_run_id = ?").run(id);
      database.prepare("DELETE FROM run_events WHERE review_run_id = ?").run(id);
      database.prepare("UPDATE review_runs SET state = 'queued', result = NULL, error = NULL, started_at = NULL, completed_at = NULL, claimed_by = NULL WHERE id = ? AND is_current = 1").run(id);
      database.exec("COMMIT");
    } catch (error) {
      database.exec("ROLLBACK");
      throw error;
    }
    console.log("[api:retry-review] queued", { reviewRunId: id });
    return json(response, 202, { accepted: true, reviewRunId: id });
  }
  if (method === "GET" && url.pathname === "/api/scm/repositories") {
    const value = cachedRepositories(url.searchParams.get("project") ?? config.azureProject);
    return json(response, 200, { value });
  }
  if (method === "GET" && url.pathname === "/api/scm/pull-requests") {
    const repositoryId = url.searchParams.get("repositoryId");
    if (!repositoryId) return json(response, 400, { error: "repositoryId is required" });
    const value = cachedPullRequests(url.searchParams.get("project") ?? config.azureProject, repositoryId);
    return json(response, 200, { value });
  }
  return json(response, 404, { error: "Not found" });
}

const server = createServer((request, response) => {
  console.log("[api:request]", { method: request.method, url: request.url });
  route(request, response).catch((error: unknown) => {
    console.error("[api:error]", error);
    if (!response.headersSent) json(response, 500, { error: error instanceof Error ? error.message : "Internal error" });
    else response.end();
  });
});

heartbeat("api", runtimeVersions.node);
setInterval(() => heartbeat("api", runtimeVersions.node), 5_000).unref();
server.listen(config.apiPort, config.apiHost, () => {
  console.log(`[gravity-api] listening on http://${config.apiHost}:${config.apiPort}`);
});

function shutdown() { server.close(() => process.exit(0)); }
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
