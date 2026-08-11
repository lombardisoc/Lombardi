import { database, now } from "./database.ts";

type HealthRow = {
  repository_id: string;
  project: string;
  repository_name: string;
  branch: string;
  commit_sha: string;
  overall_score: number;
  grade: string;
  technical_debt_level: string;
  summary: string;
  dimensions_json: string;
  debt_items_json: string;
  updated_at: string;
};

function parseJsonArray(value: string): unknown[] {
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function repositoryHealthSnapshot(project?: string) {
  const rows = (project
    ? database.prepare("SELECT * FROM repository_health WHERE project = ? ORDER BY overall_score, repository_name").all(project)
    : database.prepare("SELECT * FROM repository_health ORDER BY project, overall_score, repository_name").all()) as unknown as HealthRow[];
  return {
    repositories: rows.map((row) => ({
      ...row,
      dimensions: parseJsonArray(row.dimensions_json),
      debtItems: parseJsonArray(row.debt_items_json),
    })),
    generatedAt: now(),
  };
}
