import { config } from "./config.ts";
import type { ReviewResult, ReviewRunRow } from "./database.ts";

type AzureList<T> = { count: number; value: T[] };

export type AzureRepository = { id: string; name: string; remoteUrl: string; webUrl?: string; defaultBranch?: string; project: { id: string; name: string } };
export type AzureRepositorySnapshot = Omit<AzureRepository, "defaultBranch"> & {
  defaultBranch: string | null;
  headSha: string | null;
  branchCount: number;
  isEmpty: boolean;
};
export type AzurePullRequest = {
  pullRequestId: number;
  title: string;
  sourceRefName: string;
  targetRefName: string;
  status: string;
  creationDate: string;
  createdBy?: { displayName?: string; uniqueName?: string };
  lastMergeSourceCommit?: { commitId?: string };
  repository: AzureRepository;
};
export type AzureGitRef = { name: string; objectId: string };
type AzureComment = { id: number; content?: string; isDeleted?: boolean };
type AzureThread = { id: number; comments?: AzureComment[] };

export class AzureDevOpsClient {
  private readonly organizationUrl: string;
  private readonly pat: string;

  constructor(organizationUrl = config.azureOrganizationUrl, pat = config.azurePat) {
    this.organizationUrl = organizationUrl.replace(/\/$/, "");
    this.pat = pat;
  }

  private async request<T>(path: string, init?: RequestInit): Promise<T> {
    if (!this.organizationUrl || !this.pat) throw new Error("Azure DevOps is not configured");
    const response = await fetch(`${this.organizationUrl}${path}`, {
      ...init,
      headers: {
        "Authorization": `Basic ${Buffer.from(`:${this.pat}`).toString("base64")}`,
        "Accept": "application/json",
        "Content-Type": "application/json",
        ...init?.headers,
      },
    });
    if (!response.ok) {
      const body = (await response.text()).slice(0, 2_000);
      throw new Error(`Azure DevOps ${response.status}: ${body || response.statusText}`);
    }
    if (response.status === 204) return undefined as T;
    return await response.json() as T;
  }

  async listRepositories(project = config.azureProject): Promise<AzureRepository[]> {
    const result = await this.request<AzureList<AzureRepository>>(`/${encodeURIComponent(project)}/_apis/git/repositories?api-version=7.1`);
    return result.value;
  }

  async listBranches(repositoryId: string, project = config.azureProject): Promise<AzureGitRef[]> {
    const result = await this.request<AzureList<AzureGitRef>>(`/${encodeURIComponent(project)}/_apis/git/repositories/${encodeURIComponent(repositoryId)}/refs?filter=heads%2F&api-version=7.1`);
    return result.value;
  }

  async listRepositorySnapshots(project = config.azureProject): Promise<AzureRepositorySnapshot[]> {
    const repositories = await this.listRepositories(project);
    return await Promise.all(repositories.map(async (repository) => {
      const branches = await this.listBranches(repository.id, project);
      const preferredRef = repository.defaultBranch
        ? branches.find((ref) => ref.name === repository.defaultBranch)
        : branches.find((ref) => ref.name === "refs/heads/main")
          ?? branches.find((ref) => ref.name === "refs/heads/master")
          ?? branches[0];
      return {
        ...repository,
        defaultBranch: preferredRef?.name.replace(/^refs\/heads\//, "") ?? repository.defaultBranch?.replace(/^refs\/heads\//, "") ?? null,
        headSha: preferredRef?.objectId ?? null,
        branchCount: branches.length,
        isEmpty: branches.length === 0,
      };
    }));
  }

  async listPullRequests(repositoryId: string, project = config.azureProject): Promise<AzurePullRequest[]> {
    const result = await this.request<AzureList<AzurePullRequest>>(`/${encodeURIComponent(project)}/_apis/git/repositories/${encodeURIComponent(repositoryId)}/pullrequests?searchCriteria.status=active&$top=100&api-version=7.1`);
    return result.value;
  }

  async getBranchCommit(repositoryId: string, branch = "main", project = config.azureProject): Promise<string | null> {
    const result = await this.request<AzureList<AzureGitRef>>(`/${encodeURIComponent(project)}/_apis/git/repositories/${encodeURIComponent(repositoryId)}/refs?filter=${encodeURIComponent(`heads/${branch}`)}&api-version=7.1`);
    return result.value.find((ref) => ref.name === `refs/heads/${branch}`)?.objectId ?? null;
  }

  async publishComment(run: ReviewRunRow, markdown: string): Promise<void> {
    if (!run.pull_request_id) return;
    const base = `/${encodeURIComponent(run.project)}/_apis/git/repositories/${encodeURIComponent(run.repository_id)}/pullRequests/${encodeURIComponent(run.pull_request_id)}`;
    const threads = await this.request<AzureList<AzureThread>>(`${base}/threads?api-version=7.1`);
    const existing = threads.value.flatMap((thread) => (thread.comments ?? []).map((comment) => ({ thread, comment }))).find(({ comment }) => {
      const content = comment.content ?? "";
      return !comment.isDeleted && content.includes("Gravity Cross Review") && content.includes(run.commit_sha);
    });
    if (existing) {
      await this.request(`${base}/threads/${existing.thread.id}/comments/${existing.comment.id}?api-version=7.1`, {
        method: "PATCH",
        body: JSON.stringify({ content: markdown }),
      });
      return;
    }
    await this.request(`${base}/threads?api-version=7.1`, {
      method: "POST",
      body: JSON.stringify({ comments: [{ parentCommentId: 0, content: markdown, commentType: 1 }], status: 1 }),
    });
  }

  async publishStatus(run: ReviewRunRow, result: ReviewResult, description: string): Promise<void> {
    if (!run.pull_request_id) return;
    await this.request(`/${encodeURIComponent(run.project)}/_apis/git/repositories/${encodeURIComponent(run.repository_id)}/pullRequests/${encodeURIComponent(run.pull_request_id)}/statuses?api-version=7.1`, {
      method: "POST",
      body: JSON.stringify({
        state: result === "BLOCK" ? "failed" : "succeeded",
        description: description.slice(0, 250),
        context: { name: "cross-review", genre: "gravity" },
      }),
    });
  }
}
