import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { database, now, type ReviewRunRow } from "./database.ts";

export type DetectedDependency = {
  targetRepositoryName: string;
  evidencePath: string;
  evidenceText: string;
};

export type GraphNodeRow = {
  repository_id: string;
  project: string;
  repository_name: string;
  clone_url: string;
  branch: string;
  commit_sha: string;
  workspace_path: string;
  language: string | null;
  framework: string | null;
  updated_at: string;
};

export type GraphEdgeRow = {
  id: string;
  project: string;
  source_repository_id: string;
  source_repository_name: string;
  target_repository_name: string;
  evidence_path: string;
  evidence_text: string;
  commit_sha: string;
  updated_at: string;
};

export type ProposedGraphEdgeRow = GraphEdgeRow & { pull_request_id: string };

export type RepositoryTechnology = { language: string; framework: string };

const textExtensions = new Set([
  ".java", ".kt", ".go", ".py", ".ts", ".tsx", ".js", ".jsx", ".cs", ".rb", ".rs",
  ".properties", ".xml", ".json", ".yaml", ".yml", ".toml", ".env", ".md",
]);

function extension(path: string): string {
  const index = path.lastIndexOf(".");
  return index < 0 ? "" : path.slice(index).toLowerCase();
}

function edgeId(sourceRepositoryId: string, targetRepositoryName: string, evidencePath: string): string {
  return createHash("sha256").update(`${sourceRepositoryId}:${targetRepositoryName}:${evidencePath}`).digest("hex");
}

function proposedEdgeId(sourceRepositoryId: string, pullRequestId: string, targetRepositoryName: string, evidencePath: string): string {
  return createHash("sha256").update(`${sourceRepositoryId}:${pullRequestId}:${targetRepositoryName}:${evidencePath}`).digest("hex");
}

export function detectRepositoryTechnology(workspace: string): RepositoryTechnology {
  const files = execFileSync("git", ["ls-files"], { cwd: workspace, encoding: "utf8" }).split("\n").filter(Boolean);
  const counts = new Map<string, number>();
  for (const path of files) {
    const ext = extension(path);
    const language = ext === ".java" || ext === ".kt" ? "Java"
      : ext === ".py" ? "Python"
        : ext === ".go" ? "Go"
          : ext === ".ts" || ext === ".tsx" ? "TypeScript"
            : ext === ".js" || ext === ".jsx" ? "JavaScript"
              : ext === ".cs" ? "C#"
                : ext === ".rs" ? "Rust"
                  : ext === ".rb" ? "Ruby"
                    : null;
    if (language) counts.set(language, (counts.get(language) ?? 0) + 1);
  }
  const language = [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? "Unknown";
  const source = files.flatMap((path) => {
    const ext = extension(path);
    if (![".java", ".kt", ".py", ".go", ".ts", ".tsx", ".js", ".jsx", ".cs", ".json", ".xml"].includes(ext)) return [];
    const absolute = join(workspace, path);
    if (statSync(absolute).size > 256_000) return [];
    return [readFileSync(absolute, "utf8")];
  }).join("\n");
  const framework = language === "Java" ? (/org\.springframework|spring-boot/i.test(source) ? "Spring Boot" : /com\.sun\.net\.httpserver/.test(source) ? "JDK HttpServer" : "Java")
    : language === "Python" ? (/\bfastapi\b/i.test(source) ? "FastAPI" : /\bflask\b/i.test(source) ? "Flask" : /\bdjango\b/i.test(source) ? "Django" : "Python Standard Library")
      : language === "Go" ? (/\bgin-gonic\b|github\.com\/gin-gonic/.test(source) ? "Gin" : /\bnet\/http\b/.test(source) ? "Go net/http" : "Go")
        : language === "TypeScript" || language === "JavaScript" ? (/\bnext\b/i.test(source) ? "Next.js" : /@nestjs\//i.test(source) ? "NestJS" : /\bexpress\b/i.test(source) ? "Express" : /node:http/.test(source) ? "Node.js HTTP" : "Node.js")
          : language === "C#" ? (/Microsoft\.NET\.Sdk\.Web|WebApplication\.CreateBuilder/.test(source) ? "ASP.NET Core" : ".NET")
            : language;
  return { language, framework };
}

export function detectFrontDoorDependencies(repositoryName: string, workspace: string): DetectedDependency[] {
  const files = execFileSync("git", ["ls-files"], { cwd: workspace, encoding: "utf8" }).split("\n").filter(Boolean);
  const detected = new Map<string, DetectedDependency>();
  for (const path of files) {
    if (!textExtensions.has(extension(path))) continue;
    const absolute = join(workspace, path);
    if (statSync(absolute).size > 512_000) continue;
    const content = readFileSync(absolute, "utf8");
    const pattern = /\/services\/([a-zA-Z0-9._-]+)(?:\/|["'`\s])/g;
    for (const match of content.matchAll(pattern)) {
      const targetRepositoryName = match[1];
      if (!targetRepositoryName || targetRepositoryName === repositoryName) continue;
      const line = content.slice(0, match.index).split("\n").length;
      const evidenceText = content.split("\n")[line - 1]?.trim().slice(0, 500) ?? match[0];
      const key = `${targetRepositoryName}:${path}`;
      if (!detected.has(key)) detected.set(key, { targetRepositoryName, evidencePath: `${path}:${line}`, evidenceText });
    }
  }
  return [...detected.values()];
}

export function indexConfirmedGraph(run: ReviewRunRow, workspace: string): DetectedDependency[] {
  const dependencies = detectFrontDoorDependencies(run.repository_name, workspace);
  const technology = detectRepositoryTechnology(workspace);
  database.exec("BEGIN IMMEDIATE");
  try {
    database.prepare(`
      INSERT INTO graph_nodes(repository_id, project, repository_name, clone_url, branch, commit_sha, workspace_path, language, framework, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(repository_id) DO UPDATE SET
        project = excluded.project,
        repository_name = excluded.repository_name,
        clone_url = excluded.clone_url,
        branch = excluded.branch,
        commit_sha = excluded.commit_sha,
        workspace_path = excluded.workspace_path,
        language = excluded.language,
        framework = excluded.framework,
        updated_at = excluded.updated_at
    `).run(run.repository_id, run.project, run.repository_name, run.clone_url, run.target_branch, run.commit_sha, workspace, technology.language, technology.framework, now());
    database.prepare("DELETE FROM graph_edges WHERE project = ? AND source_repository_id = ?").run(run.project, run.repository_id);
    const insert = database.prepare(`
      INSERT INTO graph_edges(id, project, source_repository_id, source_repository_name, target_repository_name, evidence_path, evidence_text, commit_sha, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    for (const dependency of dependencies) {
      insert.run(
        edgeId(run.repository_id, dependency.targetRepositoryName, dependency.evidencePath),
        run.project,
        run.repository_id,
        run.repository_name,
        dependency.targetRepositoryName,
        dependency.evidencePath,
        dependency.evidenceText,
        run.commit_sha,
        now(),
      );
    }
    database.exec("COMMIT");
  } catch (error) {
    database.exec("ROLLBACK");
    throw error;
  }
  return dependencies;
}

export function indexProposedGraph(run: ReviewRunRow, workspace: string): DetectedDependency[] {
  if (!run.pull_request_id) return [];
  const dependencies = detectFrontDoorDependencies(run.repository_name, workspace);
  database.exec("BEGIN IMMEDIATE");
  try {
    database.prepare("DELETE FROM proposed_graph_edges WHERE project = ? AND source_repository_id = ? AND pull_request_id = ?").run(run.project, run.repository_id, run.pull_request_id);
    const insert = database.prepare(`
      INSERT INTO proposed_graph_edges(id, project, source_repository_id, source_repository_name, target_repository_name, pull_request_id, evidence_path, evidence_text, commit_sha, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    for (const dependency of dependencies) insert.run(
      proposedEdgeId(run.repository_id, run.pull_request_id, dependency.targetRepositoryName, dependency.evidencePath),
      run.project, run.repository_id, run.repository_name, dependency.targetRepositoryName, run.pull_request_id,
      dependency.evidencePath, dependency.evidenceText, run.commit_sha, now(),
    );
    database.exec("COMMIT");
  } catch (error) {
    database.exec("ROLLBACK");
    throw error;
  }
  return dependencies;
}

export function graphSnapshot(project?: string) {
  const nodes = (project
    ? database.prepare("SELECT * FROM graph_nodes WHERE project = ? ORDER BY repository_name").all(project)
    : database.prepare("SELECT * FROM graph_nodes ORDER BY project, repository_name").all()) as unknown as GraphNodeRow[];
  const edges = (project
    ? database.prepare("SELECT * FROM graph_edges WHERE project = ? ORDER BY source_repository_name, target_repository_name").all(project)
    : database.prepare("SELECT * FROM graph_edges ORDER BY project, source_repository_name, target_repository_name").all()) as unknown as GraphEdgeRow[];
  const proposedEdges = (project
    ? database.prepare(`SELECT proposed.* FROM proposed_graph_edges proposed WHERE proposed.project = ? AND EXISTS (
        SELECT 1 FROM scm_pull_request_cache cache WHERE cache.project = proposed.project AND cache.repository_id = proposed.source_repository_id AND cache.pull_request_id = proposed.pull_request_id
      ) ORDER BY proposed.source_repository_name, proposed.target_repository_name`).all(project)
    : database.prepare(`SELECT proposed.* FROM proposed_graph_edges proposed WHERE EXISTS (
        SELECT 1 FROM scm_pull_request_cache cache WHERE cache.project = proposed.project AND cache.repository_id = proposed.source_repository_id AND cache.pull_request_id = proposed.pull_request_id
      ) ORDER BY proposed.project, proposed.source_repository_name, proposed.target_repository_name`).all()) as unknown as ProposedGraphEdgeRow[];
  return { nodes, edges, proposedEdges, generatedAt: now() };
}

export function relatedGraphNodes(project: string, repositoryName: string): GraphNodeRow[] {
  return database.prepare(`
    SELECT DISTINCT node.* FROM graph_nodes node
    WHERE node.project = ? AND node.repository_name IN (
      SELECT target_repository_name FROM graph_edges WHERE project = ? AND source_repository_name = ?
      UNION
      SELECT source_repository_name FROM graph_edges WHERE project = ? AND target_repository_name = ?
    )
    ORDER BY node.repository_name
  `).all(project, project, repositoryName, project, repositoryName) as unknown as GraphNodeRow[];
}

export function graphReviewContext(run: ReviewRunRow, proposed: DetectedDependency[]): string {
  const confirmedOutbound = database.prepare("SELECT * FROM graph_edges WHERE project = ? AND source_repository_name = ? ORDER BY target_repository_name").all(run.project, run.repository_name) as unknown as GraphEdgeRow[];
  const confirmedInbound = database.prepare("SELECT * FROM graph_edges WHERE project = ? AND target_repository_name = ? ORDER BY source_repository_name").all(run.project, run.repository_name) as unknown as GraphEdgeRow[];
  const knownRepositories = database.prepare("SELECT repository_name FROM graph_nodes WHERE project = ? ORDER BY repository_name").all(run.project) as unknown as Array<{ repository_name: string }>;
  return JSON.stringify({
    knownRepositories: knownRepositories.map((row) => row.repository_name),
    confirmedMainGraph: {
      outbound: confirmedOutbound.map((edge) => ({ target: edge.target_repository_name, evidence: edge.evidence_path })),
      inbound: confirmedInbound.map((edge) => ({ source: edge.source_repository_name, evidence: edge.evidence_path })),
    },
    proposedPullRequestGraph: proposed.map((edge) => ({ target: edge.targetRepositoryName, evidence: edge.evidencePath, code: edge.evidenceText })),
  }, null, 2);
}
