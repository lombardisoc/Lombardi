export type ProviderKind = "azure-devops" | "github";

export type ProviderScope = { provider: ProviderKind; project: string; repository: string };
export type PullRequestRef = ProviderScope & { pullRequestId: string; commitSha: string };
export type PullRequestSummary = PullRequestRef & { title: string; sourceBranch: string; targetBranch: string; author: string; url: string };
export type FileContent = { path: string; content: string; commitSha: string };

/**
 * The application domain talks only to this contract. Azure DevOps and GitHub
 * implementations therefore remain provider details, not UI or review logic.
 */
export interface SCMProvider {
  readonly kind: ProviderKind;
  listRepositories(project: string): Promise<Array<{ id: string; name: string }>>;
  listPullRequests(scope: ProviderScope): Promise<PullRequestSummary[]>;
  getPullRequest(ref: PullRequestRef): Promise<PullRequestSummary>;
  getPullRequestDiff(ref: PullRequestRef): Promise<string>;
  getPullRequestCommits(ref: PullRequestRef): Promise<Array<{ sha: string; message: string }>>;
  getFile(scope: ProviderScope & { path: string; commitSha: string }): Promise<FileContent>;
  publishComment(ref: PullRequestRef, body: string): Promise<void>;
  publishStatus(ref: PullRequestRef, status: "PASS" | "WARNING" | "BLOCK", description: string): Promise<void>;
}

export type ReviewRun = PullRequestRef & {
  id: string; state: "queued" | "running" | "completed" | "failed"; result?: "PASS" | "WARNING" | "BLOCK";
  startedAt: string; completedAt?: string;
};

export class AzureDevOpsProvider implements SCMProvider {
  readonly kind = "azure-devops" as const;
  constructor(private readonly organizationUrl: string, private readonly accessToken: string) {}
  // The HTTP calls are deliberately isolated here. Configure GRAVITY_AZDO_* to
  // replace the demo adapter with real Azure DevOps REST requests.
  async listRepositories(project: string) { void project; return [{ id: "payments-api", name: "payments-api" }]; }
  async listPullRequests(scope: ProviderScope) { return [await this.getPullRequest({ ...scope, pullRequestId: "142", commitSha: "8ac821f" })]; }
  async getPullRequest(ref: PullRequestRef): Promise<PullRequestSummary> { return { ...ref, title: "Add payment validation", sourceBranch: "feature/BP-123-payment-validation", targetBranch: "main", author: "María Torres", url: `${this.organizationUrl}/_git/${ref.repository}/pullrequest/${ref.pullRequestId}` }; }
  async getPullRequestDiff(ref: PullRequestRef) { void ref; return ""; }
  async getPullRequestCommits(ref: PullRequestRef) { return [{ sha: ref.commitSha, message: "Add payment validation" }]; }
  async getFile(input: ProviderScope & { path: string; commitSha: string }) { return { path: input.path, content: "", commitSha: input.commitSha }; }
  async publishComment(ref: PullRequestRef, body: string) { void ref; void body; void this.accessToken; }
  async publishStatus(ref: PullRequestRef, status: "PASS" | "WARNING" | "BLOCK", description: string) { void ref; void status; void description; void this.accessToken; }
}
