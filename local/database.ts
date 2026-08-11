import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { config } from "./config.ts";

export type JobState = "queued" | "running" | "completed" | "failed" | "superseded";
export type ReviewResult = "PASS" | "WARNING" | "BLOCK";

export type ReviewRunRow = {
  id: string;
  job_type: "review" | "graph_refresh";
  provider: "azure-devops";
  project: string;
  repository_id: string;
  repository_name: string;
  clone_url: string;
  pull_request_id: string | null;
  commit_sha: string;
  source_branch: string | null;
  target_branch: string;
  title: string;
  state: JobState;
  result: ReviewResult | null;
  trigger_name: string;
  is_current: number;
  error: string | null;
  summary: string | null;
  queued_at: string;
  started_at: string | null;
  completed_at: string | null;
  claimed_by: string | null;
  payload_json: string;
};

mkdirSync(dirname(config.databasePath), { recursive: true });
export const database = new DatabaseSync(config.databasePath);
// Set the lock wait before WAL/schema initialization because the API, poller,
// and worker open the same database during local startup.
database.exec("PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;");
database.exec(`
  CREATE TABLE IF NOT EXISTS review_runs (
    id TEXT PRIMARY KEY,
    job_type TEXT NOT NULL CHECK(job_type IN ('review', 'graph_refresh')),
    provider TEXT NOT NULL,
    project TEXT NOT NULL,
    repository_id TEXT NOT NULL,
    repository_name TEXT NOT NULL,
    clone_url TEXT NOT NULL,
    pull_request_id TEXT,
    commit_sha TEXT NOT NULL,
    source_branch TEXT,
    target_branch TEXT NOT NULL,
    title TEXT NOT NULL,
    state TEXT NOT NULL,
    result TEXT,
    trigger_name TEXT NOT NULL,
    is_current INTEGER NOT NULL DEFAULT 1,
    error TEXT,
    summary TEXT,
    queued_at TEXT NOT NULL,
    started_at TEXT,
    completed_at TEXT,
    claimed_by TEXT,
    payload_json TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS review_runs_queue_idx ON review_runs(state, queued_at);
  CREATE INDEX IF NOT EXISTS review_runs_pr_idx ON review_runs(provider, project, repository_id, pull_request_id, is_current);
  CREATE TABLE IF NOT EXISTS findings (
    id TEXT PRIMARY KEY,
    review_run_id TEXT NOT NULL REFERENCES review_runs(id) ON DELETE CASCADE,
    severity TEXT NOT NULL,
    title TEXT NOT NULL,
    detail TEXT NOT NULL,
    evidence TEXT,
    impact TEXT,
    recommendation TEXT,
    related_repositories_json TEXT,
    path TEXT,
    source TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS run_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    review_run_id TEXT NOT NULL REFERENCES review_runs(id) ON DELETE CASCADE,
    step TEXT NOT NULL,
    state TEXT NOT NULL,
    message TEXT NOT NULL,
    output TEXT,
    created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS runtime_heartbeats (
    process_name TEXT PRIMARY KEY,
    pid INTEGER NOT NULL,
    version TEXT,
    updated_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS runtime_settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS graph_nodes (
    repository_id TEXT PRIMARY KEY,
    project TEXT NOT NULL,
    repository_name TEXT NOT NULL,
    clone_url TEXT NOT NULL,
    branch TEXT NOT NULL,
    commit_sha TEXT NOT NULL,
    workspace_path TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS graph_edges (
    id TEXT PRIMARY KEY,
    project TEXT NOT NULL,
    source_repository_id TEXT NOT NULL,
    source_repository_name TEXT NOT NULL,
    target_repository_name TEXT NOT NULL,
    evidence_path TEXT NOT NULL,
    evidence_text TEXT NOT NULL,
    commit_sha TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS graph_edges_source_idx ON graph_edges(project, source_repository_name);
  CREATE INDEX IF NOT EXISTS graph_edges_target_idx ON graph_edges(project, target_repository_name);
  CREATE TABLE IF NOT EXISTS proposed_graph_edges (
    id TEXT PRIMARY KEY,
    project TEXT NOT NULL,
    source_repository_id TEXT NOT NULL,
    source_repository_name TEXT NOT NULL,
    target_repository_name TEXT NOT NULL,
    pull_request_id TEXT NOT NULL,
    evidence_path TEXT NOT NULL,
    evidence_text TEXT NOT NULL,
    commit_sha TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS proposed_graph_edges_source_idx ON proposed_graph_edges(project, source_repository_name);
  CREATE TABLE IF NOT EXISTS pr_contributions (
    id TEXT PRIMARY KEY,
    review_run_id TEXT NOT NULL REFERENCES review_runs(id) ON DELETE CASCADE,
    person_id TEXT NOT NULL,
    display_name TEXT NOT NULL,
    email TEXT,
    commits INTEGER NOT NULL,
    files_changed INTEGER NOT NULL,
    lines_added INTEGER NOT NULL,
    lines_deleted INTEGER NOT NULL,
    contribution_percent REAL NOT NULL,
    agent_contribution_percent REAL,
    contribution_type TEXT,
    significance TEXT,
    assessment TEXT,
    key_work_json TEXT,
    ownership_impact TEXT,
    changed_files_json TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS pr_contributions_run_idx ON pr_contributions(review_run_id);
  CREATE INDEX IF NOT EXISTS pr_contributions_person_idx ON pr_contributions(person_id);
  CREATE TABLE IF NOT EXISTS review_quality (
    review_run_id TEXT PRIMARY KEY REFERENCES review_runs(id) ON DELETE CASCADE,
    overall_score REAL NOT NULL,
    grade TEXT NOT NULL,
    technical_debt_level TEXT NOT NULL,
    summary TEXT NOT NULL,
    debt_items_json TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS review_dimensions (
    id TEXT PRIMARY KEY,
    review_run_id TEXT NOT NULL REFERENCES review_runs(id) ON DELETE CASCADE,
    dimension_key TEXT NOT NULL,
    label TEXT NOT NULL,
    score REAL NOT NULL,
    status TEXT NOT NULL,
    assessment TEXT NOT NULL,
    evidence_json TEXT NOT NULL,
    recommendations_json TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS review_dimensions_run_idx ON review_dimensions(review_run_id);
  CREATE TABLE IF NOT EXISTS repository_health (
    repository_id TEXT PRIMARY KEY,
    project TEXT NOT NULL,
    repository_name TEXT NOT NULL,
    branch TEXT NOT NULL,
    commit_sha TEXT NOT NULL,
    overall_score REAL NOT NULL,
    grade TEXT NOT NULL,
    technical_debt_level TEXT NOT NULL,
    summary TEXT NOT NULL,
    dimensions_json TEXT NOT NULL,
    debt_items_json TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS scm_repository_cache (
    repository_id TEXT PRIMARY KEY,
    project TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS scm_pull_request_cache (
    id TEXT PRIMARY KEY,
    project TEXT NOT NULL,
    repository_id TEXT NOT NULL,
    pull_request_id TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS scm_pr_cache_repo_idx ON scm_pull_request_cache(project, repository_id);
`);

function ensureColumn(table: string, column: string, definition: string): void {
  const columns = database.prepare(`PRAGMA table_info(${table})`).all() as unknown as Array<{ name: string }>;
  if (!columns.some((item) => item.name === column)) database.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
}

// Keep existing local databases forward-compatible without deleting review evidence.
ensureColumn("review_runs", "summary", "TEXT");
ensureColumn("graph_nodes", "language", "TEXT");
ensureColumn("graph_nodes", "framework", "TEXT");
ensureColumn("findings", "evidence", "TEXT");
ensureColumn("findings", "impact", "TEXT");
ensureColumn("findings", "recommendation", "TEXT");
ensureColumn("findings", "related_repositories_json", "TEXT");
ensureColumn("pr_contributions", "agent_contribution_percent", "REAL");
ensureColumn("pr_contributions", "contribution_type", "TEXT");
ensureColumn("pr_contributions", "significance", "TEXT");
ensureColumn("pr_contributions", "assessment", "TEXT");
ensureColumn("pr_contributions", "key_work_json", "TEXT");
ensureColumn("pr_contributions", "ownership_impact", "TEXT");

export function now(): string {
  return new Date().toISOString();
}

export function heartbeat(processName: string, version?: string): void {
  database.prepare(`
    INSERT INTO runtime_heartbeats(process_name, pid, version, updated_at)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(process_name) DO UPDATE SET pid = excluded.pid, version = excluded.version, updated_at = excluded.updated_at
  `).run(processName, process.pid, version ?? null, now());
}

export function getRuntimeSetting(key: string): string | null {
  const row = database.prepare("SELECT value FROM runtime_settings WHERE key = ?").get(key) as { value: string } | undefined;
  return row?.value ?? null;
}

export function setRuntimeSetting(key: string, value: string): void {
  database.prepare(`
    INSERT INTO runtime_settings(key, value, updated_at) VALUES (?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
  `).run(key, value, now());
}

export function isPollingEnabled(): boolean {
  return getRuntimeSetting("polling_enabled") !== "false";
}

export function addEvent(reviewRunId: string, step: string, state: string, message: string, output?: string): void {
  database.prepare(`
    INSERT INTO run_events(review_run_id, step, state, message, output, created_at)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(reviewRunId, step, state, message, output?.slice(0, 30_000) ?? null, now());
}

export function listReviewRuns(limit = 50): ReviewRunRow[] {
  return database.prepare("SELECT * FROM review_runs ORDER BY queued_at DESC LIMIT ?").all(limit) as unknown as ReviewRunRow[];
}

export function getReviewRun(id: string): ReviewRunRow | undefined {
  return database.prepare("SELECT * FROM review_runs WHERE id = ?").get(id) as unknown as ReviewRunRow | undefined;
}

export function getRunDetails(id: string) {
  const run = getReviewRun(id);
  if (!run) return undefined;
  const findings = database.prepare("SELECT * FROM findings WHERE review_run_id = ? ORDER BY created_at").all(id);
  const events = database.prepare("SELECT * FROM run_events WHERE review_run_id = ? ORDER BY id").all(id);
  const quality = database.prepare("SELECT * FROM review_quality WHERE review_run_id = ?").get(id) ?? null;
  const dimensions = database.prepare("SELECT * FROM review_dimensions WHERE review_run_id = ? ORDER BY score, label").all(id);
  return { ...run, findings, events, quality, dimensions };
}

export function claimNextRun(workerId: string): ReviewRunRow | undefined {
  database.exec("BEGIN IMMEDIATE");
  try {
    const run = database.prepare("SELECT * FROM review_runs WHERE state = 'queued' ORDER BY queued_at LIMIT 1").get() as unknown as ReviewRunRow | undefined;
    if (!run) {
      database.exec("COMMIT");
      return undefined;
    }
    database.prepare("UPDATE review_runs SET state = 'running', claimed_by = ?, started_at = ? WHERE id = ? AND state = 'queued'").run(workerId, now(), run.id);
    database.exec("COMMIT");
    return getReviewRun(run.id);
  } catch (error) {
    database.exec("ROLLBACK");
    throw error;
  }
}
