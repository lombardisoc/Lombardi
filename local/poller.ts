import { hostname } from "node:os";
import { AzureDevOpsClient } from "./azure-devops.ts";
import { config, configurationState } from "./config.ts";
import { heartbeat, isPollingEnabled } from "./database.ts";
import { enqueueGraphRefresh, enqueuePullRequest } from "./queue.ts";
import { replacePullRequestCache, replaceRepositoryCache } from "./scm-cache.ts";

const azure = new AzureDevOpsClient();
const pollerIdentity = `${hostname()}:${process.pid}`;
let active = false;
let stopping = false;

function stripRef(value: string, fallback: string): string {
  return value.replace(/^refs\/heads\//, "") || fallback;
}

async function pollAzureDevOps(): Promise<void> {
  heartbeat("poller", JSON.stringify({ state: active ? "polling" : "idle", identity: pollerIdentity }));
  if (active || stopping) return;
  if (!isPollingEnabled()) {
    heartbeat("poller", JSON.stringify({ state: "paused", identity: pollerIdentity, azureCalls: 0 }));
    return;
  }
  if (!configurationState().azureConfigured) {
    heartbeat("poller", JSON.stringify({ state: "waiting-for-azure-config", identity: pollerIdentity }));
    return;
  }
  active = true;
  const started = Date.now();
  let repositoriesSeen = 0;
  let pullRequestsSeen = 0;
  let jobsQueued = 0;
  let errors = 0;
  console.log("[poller:cycle] started", { project: config.azureProject });
  try {
    const repositories = await azure.listRepositorySnapshots();
    replaceRepositoryCache(config.azureProject, repositories);
    repositoriesSeen = repositories.length;
    for (const repository of repositories) {
      try {
        const pullRequests = await azure.listPullRequests(repository.id);
        replacePullRequestCache(config.azureProject, repository.id, pullRequests);
        pullRequestsSeen += pullRequests.length;
        if (repository.headSha) {
          const graph = enqueueGraphRefresh({
            project: repository.project.name,
            repositoryId: repository.id,
            repositoryName: repository.name,
            cloneUrl: repository.remoteUrl,
            commitSha: repository.headSha,
            targetBranch: repository.defaultBranch ?? "main",
            payload: { source: "azure-api", repository, mainCommit: repository.headSha },
          });
          if (!graph.duplicate) jobsQueued += 1;
        }
        for (const pullRequest of pullRequests) {
          const commitSha = pullRequest.lastMergeSourceCommit?.commitId;
          if (!commitSha) {
            console.warn("[poller:pull-request] skipped without SHA", { repository: repository.name, pullRequestId: pullRequest.pullRequestId });
            continue;
          }
          const queued = enqueuePullRequest({
            project: repository.project.name,
            repositoryId: repository.id,
            repositoryName: repository.name,
            cloneUrl: repository.remoteUrl,
            pullRequestId: String(pullRequest.pullRequestId),
            commitSha,
            sourceBranch: stripRef(pullRequest.sourceRefName, "unknown"),
            targetBranch: stripRef(pullRequest.targetRefName, "main"),
            title: pullRequest.title,
            payload: { source: "azure-api", pullRequest },
          });
          if (!queued.duplicate) jobsQueued += 1;
        }
      } catch (error) {
        errors += 1;
        console.error("[poller:repository] failed", { repository: repository.name, error: error instanceof Error ? error.message : String(error) });
      }
    }
  } catch (error) {
    errors += 1;
    console.error("[poller:cycle] failed", { error: error instanceof Error ? error.message : String(error) });
  } finally {
    active = false;
    const summary = { state: errors ? "completed-with-errors" : "completed", identity: pollerIdentity, repositoriesSeen, pullRequestsSeen, jobsQueued, errors, durationMs: Date.now() - started, completedAt: new Date().toISOString() };
    heartbeat("poller", JSON.stringify(summary));
    console.log("[poller:cycle] completed", summary);
  }
}

console.log("[gravity-poller] polling Azure DevOps locally", { pollerIdentity, intervalMs: config.azurePollIntervalMs });
await pollAzureDevOps();
const pollTimer = setInterval(() => { void pollAzureDevOps(); }, config.azurePollIntervalMs);
const heartbeatTimer = setInterval(() => heartbeat("poller", JSON.stringify({ state: !isPollingEnabled() ? "paused" : active ? "polling" : configurationState().azureConfigured ? "idle" : "waiting-for-azure-config", identity: pollerIdentity })), 5_000);

function shutdown() {
  stopping = true;
  clearInterval(pollTimer);
  clearInterval(heartbeatTimer);
  if (!active) process.exit(0);
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
