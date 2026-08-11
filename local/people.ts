import { database, now, type JobState, type ReviewResult } from "./database.ts";

type StoredRun = {
  id: string;
  repository_name: string;
  pull_request_id: string;
  title: string;
  commit_sha: string;
  state: JobState;
  result: ReviewResult | null;
  summary: string | null;
  queued_at: string;
  completed_at: string | null;
  payload_json: string;
};

type AzureIdentity = {
  id?: string;
  displayName?: string;
  uniqueName?: string;
  imageUrl?: string;
};

type StoredContribution = {
  review_run_id: string;
  person_id: string;
  display_name: string;
  email: string | null;
  commits: number;
  files_changed: number;
  lines_added: number;
  lines_deleted: number;
  contribution_percent: number;
  agent_contribution_percent: number | null;
  contribution_type: string | null;
  significance: string | null;
  assessment: string | null;
  key_work_json: string | null;
  ownership_impact: string | null;
  changed_files_json: string;
};
type StoredQuality = { review_run_id: string; overall_score: number; grade: string; technical_debt_level: string; summary: string; debt_items_json: string };
type StoredDimension = { review_run_id: string; dimension_key: string; label: string; score: number; status: string; assessment: string; evidence_json: string; recommendations_json: string };

export type PersonWorkItem = Omit<StoredRun, "payload_json"> & {
  role: "pull-request-author" | "commit-contributor";
  contribution: Omit<StoredContribution, "review_run_id" | "person_id" | "display_name" | "email"> | null;
  quality: Omit<StoredQuality, "review_run_id"> | null;
  dimensions: Array<Omit<StoredDimension, "review_run_id">>;
};
export type PersonSnapshot = {
  id: string;
  displayName: string;
  uniqueName: string | null;
  avatarUrl: string | null;
  repositories: string[];
  totals: { pullRequests: number; blocked: number; warnings: number; passed: number; commits: number; linesAdded: number; linesDeleted: number };
  work: PersonWorkItem[];
};

function authorFromPayload(payloadJson: string): AzureIdentity | null {
  try {
    const payload = JSON.parse(payloadJson) as { pullRequest?: { createdBy?: AzureIdentity }; createdBy?: AzureIdentity };
    return payload.pullRequest?.createdBy ?? payload.createdBy ?? null;
  } catch {
    return null;
  }
}

function normalizedNameTokens(value?: string): string[] {
  return (value ?? "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((token) => token.length > 1);
}

function matchesAzureIdentity(identity: AzureIdentity, contribution: StoredContribution): boolean {
  if (identity.id && identity.id === contribution.person_id) return true;
  if (identity.uniqueName && contribution.email && identity.uniqueName.toLowerCase() === contribution.email.toLowerCase()) return true;
  const azureTokens = new Set(normalizedNameTokens(identity.displayName));
  const gitTokens = normalizedNameTokens(contribution.display_name);
  return gitTokens.length >= 2 && gitTokens.every((token) => azureTokens.has(token));
}

export function peopleSnapshot(project?: string) {
  const rows = (project
    ? database.prepare("SELECT id, repository_name, pull_request_id, title, commit_sha, state, result, summary, queued_at, completed_at, payload_json FROM review_runs WHERE project = ? AND job_type = 'review' AND is_current = 1 ORDER BY queued_at DESC").all(project)
    : database.prepare("SELECT id, repository_name, pull_request_id, title, commit_sha, state, result, summary, queued_at, completed_at, payload_json FROM review_runs WHERE job_type = 'review' AND is_current = 1 ORDER BY queued_at DESC").all()) as unknown as StoredRun[];
  const contributions = database.prepare(`
    SELECT contribution.* FROM pr_contributions contribution
    JOIN review_runs run ON run.id = contribution.review_run_id
    WHERE run.job_type = 'review' AND run.is_current = 1
    ${project ? "AND run.project = ?" : ""}
  `).all(...(project ? [project] : [])) as unknown as StoredContribution[];
  const byRun = new Map<string, StoredContribution[]>();
  for (const contribution of contributions) byRun.set(contribution.review_run_id, [...(byRun.get(contribution.review_run_id) ?? []), contribution]);
  const qualityRows = database.prepare(`SELECT quality.* FROM review_quality quality JOIN review_runs run ON run.id = quality.review_run_id WHERE run.job_type = 'review' AND run.is_current = 1 ${project ? "AND run.project = ?" : ""}`).all(...(project ? [project] : [])) as unknown as StoredQuality[];
  const qualityByRun = new Map(qualityRows.map((quality) => [quality.review_run_id, quality]));
  const dimensionRows = database.prepare(`SELECT dimension.* FROM review_dimensions dimension JOIN review_runs run ON run.id = dimension.review_run_id WHERE run.job_type = 'review' AND run.is_current = 1 ${project ? "AND run.project = ?" : ""} ORDER BY dimension.score, dimension.label`).all(...(project ? [project] : [])) as unknown as StoredDimension[];
  const dimensionsByRun = new Map<string, Array<Omit<StoredDimension, "review_run_id">>>();
  for (const { review_run_id, ...dimension } of dimensionRows) dimensionsByRun.set(review_run_id, [...(dimensionsByRun.get(review_run_id) ?? []), dimension]);
  const grouped = new Map<string, { identity: AzureIdentity; work: PersonWorkItem[] }>();
  for (const row of rows) {
    const identity = authorFromPayload(row.payload_json);
    const { payload_json: _payload, ...workItem } = row;
    void _payload;
    const runContributions = byRun.get(row.id) ?? [];
    const storedQuality = qualityByRun.get(row.id);
    const quality = storedQuality ? (({ review_run_id: _runId, ...value }) => { void _runId; return value; })(storedQuality) : null;
    const dimensions = dimensionsByRun.get(row.id) ?? [];
    const authorContribution = identity ? runContributions.find((item) => matchesAzureIdentity(identity, item)) : undefined;
    if (identity?.displayName) {
      const id = identity.id ?? identity.uniqueName ?? identity.displayName;
      const entry: { identity: AzureIdentity; work: PersonWorkItem[] } = grouped.get(id) ?? { identity, work: [] };
      entry.work.push({ ...workItem, role: "pull-request-author", contribution: authorContribution ? contributionPayload(authorContribution) : null, quality, dimensions });
      grouped.set(id, entry);
    }
    for (const contribution of runContributions) {
      if (authorContribution?.person_id === contribution.person_id) continue;
      const contributionIdentity = { id: contribution.person_id, displayName: contribution.display_name, uniqueName: contribution.email ?? undefined };
      const entry: { identity: AzureIdentity; work: PersonWorkItem[] } = grouped.get(contribution.person_id) ?? { identity: contributionIdentity, work: [] };
      entry.work.push({ ...workItem, role: "commit-contributor", contribution: contributionPayload(contribution), quality, dimensions });
      grouped.set(contribution.person_id, entry);
    }
  }
  const people: PersonSnapshot[] = [...grouped.entries()].map(([id, entry]) => ({
    id,
    displayName: entry.identity.displayName ?? "Unknown Azure DevOps user",
    uniqueName: entry.identity.uniqueName ?? null,
    avatarUrl: entry.identity.imageUrl ?? null,
    repositories: [...new Set(entry.work.map((item) => item.repository_name))].sort(),
    totals: {
      pullRequests: entry.work.length,
      blocked: entry.work.filter((item) => item.result === "BLOCK").length,
      warnings: entry.work.filter((item) => item.result === "WARNING").length,
      passed: entry.work.filter((item) => item.result === "PASS").length,
      commits: entry.work.reduce((sum, item) => sum + (item.contribution?.commits ?? 0), 0),
      linesAdded: entry.work.reduce((sum, item) => sum + (item.contribution?.lines_added ?? 0), 0),
      linesDeleted: entry.work.reduce((sum, item) => sum + (item.contribution?.lines_deleted ?? 0), 0),
    },
    work: entry.work,
  })).sort((a, b) => b.totals.pullRequests - a.totals.pullRequests || a.displayName.localeCompare(b.displayName));
  return { people, generatedAt: now() };
}

function contributionPayload(contribution: StoredContribution): PersonWorkItem["contribution"] {
  return {
    commits: contribution.commits,
    files_changed: contribution.files_changed,
    lines_added: contribution.lines_added,
    lines_deleted: contribution.lines_deleted,
    contribution_percent: contribution.contribution_percent,
    agent_contribution_percent: contribution.agent_contribution_percent,
    contribution_type: contribution.contribution_type,
    significance: contribution.significance,
    assessment: contribution.assessment,
    key_work_json: contribution.key_work_json,
    ownership_impact: contribution.ownership_impact,
    changed_files_json: contribution.changed_files_json,
  };
}
