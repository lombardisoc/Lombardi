import { createHash } from "node:crypto";
import { database, now, type ReviewRunRow } from "./database.ts";

export type QueueResult = { accepted: boolean; duplicate?: boolean; reviewRunId: string; action: "review" | "graph_refresh" };

export type PullRequestJob = {
  project: string;
  repositoryId: string;
  repositoryName: string;
  cloneUrl: string;
  pullRequestId: string;
  commitSha: string;
  sourceBranch: string;
  targetBranch: string;
  title: string;
  triggerName?: string;
  payload?: unknown;
};

export type GraphRefreshJob = {
  project: string;
  repositoryId: string;
  repositoryName: string;
  cloneUrl: string;
  commitSha: string;
  targetBranch?: string;
  triggerName?: string;
  payload?: unknown;
};

function identifier(parts: string[]): string {
  return createHash("sha256").update(parts.join(":"), "utf8").digest("hex");
}

export function enqueuePullRequest(input: PullRequestJob): QueueResult {
  const id = identifier(["review", input.project, input.repositoryId, input.pullRequestId, input.commitSha]);
  const existing = database.prepare("SELECT id FROM review_runs WHERE id = ?").get(id) as { id: string } | undefined;
  if (existing) return { accepted: true, duplicate: true, reviewRunId: id, action: "review" };

  database.exec("BEGIN IMMEDIATE");
  try {
    database.prepare(`
      UPDATE review_runs SET is_current = 0,
        state = CASE WHEN state = 'queued' THEN 'superseded' ELSE state END,
        completed_at = CASE WHEN state = 'queued' THEN ? ELSE completed_at END,
        error = CASE WHEN state = 'queued' THEN 'A newer pull request SHA was detected by polling' ELSE error END
      WHERE provider = 'azure-devops' AND project = ? AND repository_id = ? AND pull_request_id = ? AND commit_sha <> ?
    `).run(now(), input.project, input.repositoryId, input.pullRequestId, input.commitSha);
    database.prepare(`
      INSERT INTO review_runs(
        id, job_type, provider, project, repository_id, repository_name, clone_url,
        pull_request_id, commit_sha, source_branch, target_branch, title, state, result,
        trigger_name, is_current, error, queued_at, payload_json
      ) VALUES (?, 'review', 'azure-devops', ?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', NULL, ?, 1, NULL, ?, ?)
    `).run(
      id, input.project, input.repositoryId, input.repositoryName, input.cloneUrl,
      input.pullRequestId, input.commitSha, input.sourceBranch, input.targetBranch,
      input.title, input.triggerName ?? "azure-api-poll", now(), JSON.stringify(input.payload ?? input),
    );
    database.exec("COMMIT");
    return { accepted: true, reviewRunId: id, action: "review" };
  } catch (error) {
    database.exec("ROLLBACK");
    throw error;
  }
}

export function enqueueGraphRefresh(input: GraphRefreshJob): QueueResult {
  const id = identifier(["graph", input.project, input.repositoryId, input.commitSha]);
  const existing = database.prepare("SELECT id FROM review_runs WHERE id = ?").get(id) as { id: string } | undefined;
  if (existing) return { accepted: true, duplicate: true, reviewRunId: id, action: "graph_refresh" };
  database.prepare(`
    INSERT INTO review_runs(
      id, job_type, provider, project, repository_id, repository_name, clone_url,
      pull_request_id, commit_sha, source_branch, target_branch, title, state, result,
      trigger_name, is_current, error, queued_at, payload_json
    ) VALUES (?, 'graph_refresh', 'azure-devops', ?, ?, ?, ?, NULL, ?, NULL, ?, ?, 'queued', NULL, ?, 1, NULL, ?, ?)
  `).run(
    id, input.project, input.repositoryId, input.repositoryName, input.cloneUrl,
    input.commitSha, input.targetBranch ?? "main", `Refresh graph for ${input.repositoryName}`,
    input.triggerName ?? "azure-api-poll", now(), JSON.stringify(input.payload ?? input),
  );
  return { accepted: true, reviewRunId: id, action: "graph_refresh" };
}

export function enqueueManualRun(input: Partial<ReviewRunRow>): QueueResult {
  if (!input.project || !input.repository_id || !input.repository_name || !input.clone_url || !input.pull_request_id || !input.commit_sha) {
    throw new Error("project, repository, clone URL, pull request ID and commit SHA are required");
  }
  return enqueuePullRequest({
    project: input.project,
    repositoryId: input.repository_id,
    repositoryName: input.repository_name,
    cloneUrl: input.clone_url,
    pullRequestId: input.pull_request_id,
    commitSha: input.commit_sha,
    sourceBranch: input.source_branch ?? "unknown",
    targetBranch: input.target_branch ?? "main",
    title: input.title ?? `Pull request ${input.pull_request_id}`,
    triggerName: "manual-api",
    payload: input,
  });
}
