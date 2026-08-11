import { config } from "./config.ts";
import { claimNextRun, heartbeat } from "./database.ts";
import { executeReviewRun, workerIdentity } from "./review-runner.ts";

let stopping = false;
let active = false;

async function tick(): Promise<void> {
  heartbeat("worker", workerIdentity);
  if (stopping || active) return;
  const run = claimNextRun(workerIdentity);
  if (!run) return;
  active = true;
  console.log("[worker:run] claimed", { runId: run.id, type: run.job_type, repository: run.repository_name, sha: run.commit_sha });
  try { await executeReviewRun(run); }
  finally { active = false; }
}

console.log("[gravity-worker] running locally", { workerIdentity, pollIntervalMs: config.pollIntervalMs, projectCommandsEnabled: config.executeProjectCommands });
await tick();
const timer = setInterval(() => { tick().catch((error) => console.error("[worker:tick]", error)); }, config.pollIntervalMs);

function shutdown() {
  stopping = true;
  clearInterval(timer);
  if (!active) process.exit(0);
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
