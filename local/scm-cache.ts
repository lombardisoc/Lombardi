import { createHash } from "node:crypto";
import type { AzurePullRequest, AzureRepositorySnapshot } from "./azure-devops.ts";
import { database, now } from "./database.ts";

export function replaceRepositoryCache(project: string, repositories: AzureRepositorySnapshot[]): void {
  database.exec("BEGIN IMMEDIATE");
  try {
    database.prepare("DELETE FROM scm_repository_cache WHERE project = ?").run(project);
    const insert = database.prepare("INSERT INTO scm_repository_cache(repository_id, project, payload_json, updated_at) VALUES (?, ?, ?, ?)");
    for (const repository of repositories) insert.run(repository.id, project, JSON.stringify(repository), now());
    database.exec("COMMIT");
  } catch (error) {
    database.exec("ROLLBACK");
    throw error;
  }
}

export function replacePullRequestCache(project: string, repositoryId: string, pullRequests: AzurePullRequest[]): void {
  database.exec("BEGIN IMMEDIATE");
  try {
    database.prepare("DELETE FROM scm_pull_request_cache WHERE project = ? AND repository_id = ?").run(project, repositoryId);
    const insert = database.prepare("INSERT INTO scm_pull_request_cache(id, project, repository_id, pull_request_id, payload_json, updated_at) VALUES (?, ?, ?, ?, ?, ?)");
    for (const pullRequest of pullRequests) {
      const id = createHash("sha256").update(`${project}:${repositoryId}:${pullRequest.pullRequestId}`).digest("hex");
      insert.run(id, project, repositoryId, String(pullRequest.pullRequestId), JSON.stringify(pullRequest), now());
    }
    database.exec("COMMIT");
  } catch (error) {
    database.exec("ROLLBACK");
    throw error;
  }
}

export function cachedRepositories(project: string): AzureRepositorySnapshot[] {
  const rows = database.prepare("SELECT payload_json FROM scm_repository_cache WHERE project = ? ORDER BY json_extract(payload_json, '$.name')").all(project) as unknown as Array<{ payload_json: string }>;
  return rows.map((row) => JSON.parse(row.payload_json) as AzureRepositorySnapshot);
}

export function cachedPullRequests(project: string, repositoryId: string): AzurePullRequest[] {
  const rows = database.prepare("SELECT payload_json FROM scm_pull_request_cache WHERE project = ? AND repository_id = ? ORDER BY CAST(pull_request_id AS INTEGER)").all(project, repositoryId) as unknown as Array<{ payload_json: string }>;
  return rows.map((row) => JSON.parse(row.payload_json) as AzurePullRequest);
}
