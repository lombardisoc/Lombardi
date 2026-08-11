import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { basename, join, resolve, sep } from "node:path";
import { hostname } from "node:os";
import { createHash } from "node:crypto";
import { AzureDevOpsClient } from "./azure-devops.ts";
import { runCommand, type CommandResult } from "./command.ts";
import { config } from "./config.ts";
import { addEvent, database, getReviewRun, now, type ReviewResult, type ReviewRunRow } from "./database.ts";
import { detectFrontDoorDependencies, graphReviewContext, indexConfirmedGraph, indexProposedGraph, relatedGraphNodes } from "./graph.ts";

type Finding = {
  severity: "BLOCK" | "WARNING" | "INFO";
  title: string;
  detail: string;
  evidence?: string;
  impact?: string;
  recommendation?: string;
  relatedRepositories?: string[];
  path?: string;
  source: string;
};
type ContributionAssessment = {
  email?: string;
  displayName?: string;
  estimatedContributionPercent?: number;
  contributionType?: string;
  significance?: "HIGH" | "MEDIUM" | "LOW";
  assessment?: string;
  keyWork?: string[];
  ownershipImpact?: string;
};
type QualityDimension = {
  key?: string;
  label?: string;
  score?: number;
  status?: "FUERTE" | "ACEPTABLE" | "DEBIL" | "CRITICO";
  assessment?: string;
  evidence?: string[];
  recommendations?: string[];
};
type DebtItem = { title?: string; severity?: "LOW" | "MEDIUM" | "HIGH" | "CRITICAL"; evidence?: string; remediation?: string };
type QualityAssessment = {
  overallScore?: number;
  grade?: string;
  technicalDebtLevel?: "LOW" | "MEDIUM" | "HIGH" | "CRITICAL";
  summary?: string;
  dimensions?: QualityDimension[];
  debtItems?: DebtItem[];
};
type CopilotReview = { result?: ReviewResult; summary?: string; findings?: Array<Partial<Finding>>; contributionAssessments?: ContributionAssessment[]; qualityAssessment?: QualityAssessment };

const azure = new AzureDevOpsClient();

function safeWorkspace(run: ReviewRunRow): string {
  const name = run.repository_name.replace(/[^a-zA-Z0-9._-]/g, "-");
  const workspace = resolve(config.workDir, `${name}-${run.id.slice(0, 12)}`);
  const root = resolve(config.workDir) + sep;
  if (!workspace.startsWith(root)) throw new Error("Resolved workspace escaped GRAVITY_WORK_DIR");
  return workspace;
}

function gitEnvironment(): NodeJS.ProcessEnv {
  const value = `Authorization: Basic ${Buffer.from(`:${config.azurePat}`).toString("base64")}`;
  return {
    NODE_ENV: process.env.NODE_ENV ?? "production",
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    TMPDIR: process.env.TMPDIR,
    LANG: process.env.LANG ?? "en_US.UTF-8",
    GIT_TERMINAL_PROMPT: "0",
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "http.extraHeader",
    GIT_CONFIG_VALUE_0: value,
  };
}

function projectEnvironment(): NodeJS.ProcessEnv {
  return {
    NODE_ENV: process.env.NODE_ENV ?? "production",
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    TMPDIR: process.env.TMPDIR,
    LANG: process.env.LANG ?? "en_US.UTF-8",
    CI: "true",
    NO_UPDATE_NOTIFIER: "1",
  };
}

function copilotEnvironment(): NodeJS.ProcessEnv {
  return {
    NODE_ENV: process.env.NODE_ENV ?? "production",
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    USER: process.env.USER,
    SHELL: process.env.SHELL,
    TMPDIR: process.env.TMPDIR,
    LANG: process.env.LANG ?? "en_US.UTF-8",
    COPILOT_HOME: process.env.COPILOT_HOME,
    COPILOT_GITHUB_TOKEN: process.env.COPILOT_GITHUB_TOKEN,
    COPILOT_CLI_DISABLE_TELEMETRY: process.env.COPILOT_CLI_DISABLE_TELEMETRY,
  };
}

function disabledMcpArguments(): string[] {
  const copilotRoot = process.env.COPILOT_HOME ?? (process.env.HOME ? join(process.env.HOME, ".copilot") : "");
  const mcpConfig = copilotRoot ? join(copilotRoot, "mcp-config.json") : "";
  if (!mcpConfig || !existsSync(mcpConfig)) return [];
  try {
    const parsed = JSON.parse(readFileSync(mcpConfig, "utf8")) as { mcpServers?: Record<string, unknown> };
    return Object.keys(parsed.mcpServers ?? {}).flatMap((name) => ["--disable-mcp-server", name]);
  } catch {
    return [];
  }
}

async function step(run: ReviewRunRow, name: string, command: string, args: string[], cwd: string, env?: NodeJS.ProcessEnv, timeoutMs = config.commandTimeoutMs): Promise<CommandResult> {
  addEvent(run.id, name, "running", `${name} started`);
  console.log("[worker:step] started", { runId: run.id, step: name, command });
  const result = await runCommand(command, args, { cwd, env, timeoutMs });
  const state = result.exitCode === 0 ? "passed" : "failed";
  addEvent(run.id, name, state, `${name} ${state} in ${Math.ceil(result.durationMs / 1000)}s`, result.output);
  console.log("[worker:step] completed", { runId: run.id, step: name, exitCode: result.exitCode, durationMs: result.durationMs });
  return result;
}

async function prepareRepository(run: ReviewRunRow, workspace: string): Promise<string> {
  mkdirSync(config.workDir, { recursive: true });
  rmSync(workspace, { recursive: true, force: true });
  const parent = resolve(workspace, "..");
  const clone = await step(run, "clone", "git", ["clone", "--no-checkout", "--filter=blob:none", run.clone_url, basename(workspace)], parent, gitEnvironment());
  if (clone.exitCode !== 0) throw new Error(`Repository clone failed: ${clone.output.slice(-1_000)}`);
  const fetch = await step(run, "fetch", "git", ["fetch", "--depth=80", "origin", `+refs/heads/${run.target_branch}:refs/remotes/origin/${run.target_branch}`, run.commit_sha], workspace, gitEnvironment());
  if (fetch.exitCode !== 0) throw new Error(`Repository fetch failed: ${fetch.output.slice(-1_000)}`);
  const checkout = await step(run, "checkout", "git", ["checkout", "--detach", run.commit_sha], workspace, gitEnvironment());
  if (checkout.exitCode !== 0) throw new Error(`Exact SHA checkout failed: ${checkout.output.slice(-1_000)}`);
  const actual = await step(run, "verify-sha", "git", ["rev-parse", "HEAD"], workspace, gitEnvironment());
  if (actual.output.trim() !== run.commit_sha) throw new Error(`Checked out ${actual.output.trim()} instead of ${run.commit_sha}`);
  return actual.output.trim();
}

async function projectChecks(run: ReviewRunRow, workspace: string): Promise<Finding[]> {
  const findings: Finding[] = [];
  if (!config.executeProjectCommands) {
    addEvent(run.id, "project-checks", "skipped", "Project commands are disabled. Set GRAVITY_EXECUTE_PROJECT_COMMANDS=true after reviewing the local execution risk.");
    return findings;
  }
  const plan: Array<{ label: string; command: string; args: string[]; severity: "BLOCK" | "WARNING" }> = [];
  const files = await step(run, "detect-stack", "git", ["ls-files"], workspace, gitEnvironment());
  const tracked = new Set(files.output.split("\n"));
  if (tracked.has("package.json")) {
    if (tracked.has("pnpm-lock.yaml")) plan.push({ label: "install", command: "corepack", args: ["pnpm", "install", "--frozen-lockfile"], severity: "BLOCK" });
    else if (tracked.has("yarn.lock")) plan.push({ label: "install", command: "corepack", args: ["yarn", "install", "--immutable"], severity: "BLOCK" });
    else plan.push({ label: "install", command: "npm", args: tracked.has("package-lock.json") ? ["ci", "--no-audit", "--no-fund"] : ["install", "--no-audit", "--no-fund"], severity: "BLOCK" });
    plan.push({ label: "build", command: "npm", args: ["run", "build", "--if-present"], severity: "BLOCK" });
    plan.push({ label: "tests", command: "npm", args: ["test", "--if-present"], severity: "BLOCK" });
    plan.push({ label: "static-checks", command: "npm", args: ["run", "lint", "--if-present"], severity: "WARNING" });
  } else if ([...tracked].some((file) => file.endsWith(".sln") || file.endsWith(".csproj"))) {
    plan.push({ label: "restore", command: "dotnet", args: ["restore"], severity: "BLOCK" }, { label: "build", command: "dotnet", args: ["build", "--no-restore"], severity: "BLOCK" }, { label: "tests", command: "dotnet", args: ["test", "--no-build"], severity: "BLOCK" });
  } else if (tracked.has("pom.xml")) {
    plan.push({ label: "tests", command: tracked.has("mvnw") ? "./mvnw" : "mvn", args: ["test"], severity: "BLOCK" });
  } else if (tracked.has("pyproject.toml") || tracked.has("requirements.txt")) {
    plan.push({ label: "tests", command: "python3", args: ["-m", "pytest"], severity: "BLOCK" });
  } else {
    addEvent(run.id, "detect-stack", "warning", "No supported project stack was detected; continuing with diff and Copilot review.");
  }
  for (const command of plan) {
    try {
      const result = await step(run, command.label, command.command, command.args, workspace, projectEnvironment());
      if (result.exitCode !== 0) findings.push({ severity: command.severity, title: `${command.label} failed`, detail: result.output.slice(-2_000) || `Exit code ${result.exitCode}`, source: "local-runner" });
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      addEvent(run.id, command.label, "failed", detail);
      findings.push({ severity: command.severity, title: `${command.label} could not run`, detail, source: "local-runner" });
    }
  }
  return findings;
}

async function diffForReview(run: ReviewRunRow, workspace: string): Promise<string> {
  if (run.job_type === "graph_refresh") return "Main branch graph refresh: inspect the confirmed code currently checked out.";
  const diff = await step(run, "compute-diff", "git", ["diff", "--no-ext-diff", "--unified=40", `origin/${run.target_branch}...${run.commit_sha}`], workspace, gitEnvironment());
  if (diff.exitCode !== 0) return "Diff could not be generated. Inspect the checked-out repository and report this limitation.";
  return diff.output.slice(0, 80_000);
}

type ContributionAccumulator = {
  personId: string;
  displayName: string;
  email: string;
  commits: number;
  linesAdded: number;
  linesDeleted: number;
  files: Set<string>;
};
type ContributionEvidence = {
  personId: string;
  displayName: string;
  email: string;
  commits: number;
  filesChanged: number;
  linesAdded: number;
  linesDeleted: number;
  changedFiles: string[];
};

function azureAuthor(run: ReviewRunRow): { id?: string; displayName?: string; uniqueName?: string } | null {
  try {
    const payload = JSON.parse(run.payload_json) as { pullRequest?: { createdBy?: { id?: string; displayName?: string; uniqueName?: string } } };
    return payload.pullRequest?.createdBy ?? null;
  } catch {
    return null;
  }
}

async function persistContributionMetrics(run: ReviewRunRow, workspace: string): Promise<ContributionEvidence[]> {
  if (run.job_type !== "review") return [];
  const result = await step(run, "contribution-metrics", "git", [
    "log",
    "--format=%x1e%H%x1f%an%x1f%ae",
    "--numstat",
    `origin/${run.target_branch}...${run.commit_sha}`,
  ], workspace, gitEnvironment());
  if (result.exitCode !== 0) {
    addEvent(run.id, "contribution-metrics", "warning", "Git contribution metrics could not be calculated for this PR range.", result.output);
    return [];
  }
  const author = azureAuthor(run);
  const people = new Map<string, ContributionAccumulator>();
  for (const block of result.output.split("\u001e").map((item) => item.trim()).filter(Boolean)) {
    const lines = block.split("\n");
    const [commitSha, displayName, email = ""] = lines[0].split("\u001f");
    if (!commitSha || !displayName) continue;
    const key = email.trim().toLowerCase() || displayName.trim().toLowerCase();
    const matchesAzure = Boolean(author?.uniqueName && email.trim().toLowerCase() === author.uniqueName.toLowerCase());
    const person = people.get(key) ?? {
      personId: matchesAzure && author?.id ? author.id : createHash("sha256").update(key).digest("hex"),
      displayName: matchesAzure && author?.displayName ? author.displayName : displayName.trim(),
      email: email.trim(),
      commits: 0,
      linesAdded: 0,
      linesDeleted: 0,
      files: new Set<string>(),
    };
    person.commits += 1;
    for (const line of lines.slice(1)) {
      const [addedText, deletedText, ...pathParts] = line.split("\t");
      const path = pathParts.join("\t").trim();
      if (!path) continue;
      person.files.add(path);
      if (/^\d+$/.test(addedText)) person.linesAdded += Number(addedText);
      if (/^\d+$/.test(deletedText)) person.linesDeleted += Number(deletedText);
    }
    people.set(key, person);
  }
  const contributors = [...people.values()];
  const totalChurn = contributors.reduce((sum, person) => sum + person.linesAdded + person.linesDeleted, 0);
  const totalCommits = contributors.reduce((sum, person) => sum + person.commits, 0);
  database.exec("BEGIN IMMEDIATE");
  try {
    database.prepare("DELETE FROM pr_contributions WHERE review_run_id = ?").run(run.id);
    const insert = database.prepare(`
      INSERT INTO pr_contributions(id, review_run_id, person_id, display_name, email, commits, files_changed, lines_added, lines_deleted, contribution_percent, changed_files_json, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    for (const person of contributors) {
      const numerator = totalChurn > 0 ? person.linesAdded + person.linesDeleted : person.commits;
      const denominator = totalChurn > 0 ? totalChurn : totalCommits;
      const contributionPercent = denominator > 0 ? Math.round((numerator / denominator) * 1_000) / 10 : 0;
      insert.run(
        createHash("sha256").update(`${run.id}:${person.personId}`).digest("hex"),
        run.id,
        person.personId,
        person.displayName,
        person.email || null,
        person.commits,
        person.files.size,
        person.linesAdded,
        person.linesDeleted,
        contributionPercent,
        JSON.stringify([...person.files].sort()),
        now(),
      );
    }
    database.exec("COMMIT");
    addEvent(run.id, "contribution-metrics", "passed", `Stored contribution metrics for ${contributors.length} Git author${contributors.length === 1 ? "" : "s"}.`);
  } catch (error) {
    database.exec("ROLLBACK");
    throw error;
  }
  return contributors.map((person) => ({
    personId: person.personId,
    displayName: person.displayName,
    email: person.email,
    commits: person.commits,
    filesChanged: person.files.size,
    linesAdded: person.linesAdded,
    linesDeleted: person.linesDeleted,
    changedFiles: [...person.files].sort(),
  }));
}

async function prepareRelatedRepositories(run: ReviewRunRow, workspace: string): Promise<string[]> {
  if (run.job_type !== "review") return [];
  const nodes = relatedGraphNodes(run.project, run.repository_name);
  const relatedRoot = join(workspace, ".gravity-related");
  mkdirSync(relatedRoot, { recursive: true });
  const prepared: string[] = [];
  for (const node of nodes) {
    const destination = join(relatedRoot, node.repository_name.replace(/[^a-zA-Z0-9._-]/g, "-"));
    try {
      rmSync(destination, { recursive: true, force: true });
      const clone = await step(run, `related-clone:${node.repository_name}`, "git", ["clone", "--no-checkout", "--filter=blob:none", node.clone_url, destination], workspace, gitEnvironment());
      if (clone.exitCode !== 0) throw new Error(clone.output.slice(-1_000));
      const fetch = await step(run, `related-fetch:${node.repository_name}`, "git", ["fetch", "--depth=20", "origin", node.commit_sha], destination, gitEnvironment());
      if (fetch.exitCode !== 0) throw new Error(fetch.output.slice(-1_000));
      const checkout = await step(run, `related-checkout:${node.repository_name}`, "git", ["checkout", "--detach", node.commit_sha], destination, gitEnvironment());
      if (checkout.exitCode !== 0) throw new Error(checkout.output.slice(-1_000));
      prepared.push(node.repository_name);
    } catch (error) {
      addEvent(run.id, `related:${node.repository_name}`, "warning", `Related repository could not be prepared: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return prepared;
}

function parseCopilotOutput(output: string): CopilotReview {
  const start = output.indexOf("{");
  const end = output.lastIndexOf("}");
  if (start < 0 || end <= start) throw new Error("Copilot did not return a JSON object");
  return JSON.parse(output.slice(start, end + 1)) as CopilotReview;
}

async function copilotReview(run: ReviewRunRow, workspace: string, diff: string, graphContext: string, relatedRepositories: string[], contributionEvidence: ContributionEvidence[]): Promise<{ findings: Finding[]; summary: string; suggestedResult?: ReviewResult; contributionAssessments: ContributionAssessment[]; qualityAssessment?: QualityAssessment }> {
  const task = run.job_type === "graph_refresh"
    ? "Analyze the confirmed main branch and identify components, contracts and repository dependencies that should be added to the official knowledge graph."
    : "Review this pull request locally and for cross-repository contract impact. Treat the checked-out SHA as the only valid proposed state.";
  const prompt = `${task}\n\nRepositorio: ${run.repository_name}\nRama objetivo: ${run.target_branch}\nSHA exacto: ${run.commit_sha}\nRepositorios relacionados inspeccionados: ${relatedRepositories.join(", ") || "ninguno"}\n\nGrafo confirmado y propuesto:\n${graphContext}\n\nEvidencia Git de contribución (úsala como respaldo, nunca como fórmula de calificación):\n${JSON.stringify(contributionEvidence, null, 2)}\n\nDiff relevante:\n${diff}\n\nResponde todo el contenido legible por humanos en español. Evalúa el cambio contra rutas confirmadas de main y el código de repositorios relacionados. Considera como hallazgos los targets /services/{repository}/ desconocidos, consumidores eliminados, incompatibilidades de rutas y contratos. El resumen debe explicar qué cambió, qué servicios se afectan y por qué se eligió el resultado. Cada hallazgo debe incluir evidencia concreta, impacto operativo y remediación precisa. Para cada contribuidor Git, evalúa semánticamente su aporte desde el diff: tipo de aporte, trabajo significativo, relevancia, ownership/riesgo y porcentaje estimado según importancia funcional, nunca por cantidad de líneas; los porcentajes deben sumar 100. Además califica de 0 a 100 estas nueve dimensiones: funcionalidad, compatibilidad entre repositorios, buenas prácticas, resiliencia, seguridad, mantenibilidad, testing, observabilidad y performance. Identifica deuda técnica concreta. Devuelve únicamente JSON con esta forma: {"result":"PASS|WARNING|BLOCK","summary":"2-4 oraciones descriptivas en español","findings":[{"severity":"BLOCK|WARNING|INFO","title":"incompatibilidad específica","detail":"sinopsis","evidence":"hecho exacto de código","impact":"qué se rompe y dónde","recommendation":"cambio preciso requerido","relatedRepositories":["repositorio"],"path":"archivo"}],"contributionAssessments":[{"email":"email Git","displayName":"autor Git","estimatedContributionPercent":50,"contributionType":"diseño de contrato|integración|implementación|tests|documentación|mixto","significance":"HIGH|MEDIUM|LOW","assessment":"evaluación descriptiva en español","keyWork":["cambio específico"],"ownershipImpact":"contratos y riesgos que ahora posee"}],"qualityAssessment":{"overallScore":75,"grade":"A|B|C|D|F","technicalDebtLevel":"LOW|MEDIUM|HIGH|CRITICAL","summary":"evaluación ejecutiva en español","dimensions":[{"key":"functionality|cross_repository|best_practices|resilience|security|maintainability|testing|observability|performance","label":"nombre en español","score":75,"status":"FUERTE|ACEPTABLE|DEBIL|CRITICO","assessment":"evaluación específica","evidence":["evidencia"],"recommendations":["acción"]}],"debtItems":[{"title":"deuda concreta","severity":"LOW|MEDIUM|HIGH|CRITICAL","evidence":"evidencia","remediation":"remediación"}]}}. No edites archivos ni ejecutes comandos. Fundamenta cada afirmación en código visible y evita recomendaciones genéricas.`;
  const copilotArgs = (attemptPrompt: string) => [
    "-p", attemptPrompt, "-s", "--no-ask-user", "--allow-all-tools",
    "--deny-tool=shell", "--deny-tool=write", "--deny-tool=url",
    "--disable-builtin-mcps", ...disabledMcpArguments(), "--disallow-temp-dir", "--no-custom-instructions",
    "--no-remote", "--no-remote-export", "--no-auto-update", "--no-color",
    "-C", workspace,
  ];
  let result = await step(run, "copilot-review", config.copilotBin, copilotArgs(prompt), workspace, copilotEnvironment(), config.copilotTimeoutMs);
  let parsed: CopilotReview;
  try {
    parsed = parseCopilotOutput(result.output);
    if (result.exitCode !== 0) addEvent(run.id, "copilot-recovery", "passed", "Recovered a complete JSON review from Copilot output after the process did not exit cleanly.");
  } catch (firstError) {
    const compactPrompt = `${prompt}\n\nREINTENTO DE FORMATO: la respuesta anterior no fue JSON válido. Responde otra vez con un único objeto JSON compacto, sin markdown, comentarios ni texto adicional. Conserva las nueve dimensiones y limita cada campo de texto a dos oraciones.`;
    result = await step(run, "copilot-review-retry", config.copilotBin, copilotArgs(compactPrompt), workspace, copilotEnvironment(), config.copilotTimeoutMs);
    try {
      parsed = parseCopilotOutput(result.output);
      addEvent(run.id, "copilot-recovery", "passed", "Recovered the review with one compact JSON retry.");
    } catch (secondError) {
      const first = firstError instanceof Error ? firstError.message : String(firstError);
      const second = secondError instanceof Error ? secondError.message : String(secondError);
      throw new Error(`Copilot did not produce valid JSON after one retry. First: ${first}. Retry: ${second}.`);
    }
  }
  const findings = (parsed.findings ?? []).flatMap((finding): Finding[] => {
    if (!finding.title || !finding.detail || !["BLOCK", "WARNING", "INFO"].includes(finding.severity ?? "")) return [];
    const evidence = typeof finding.evidence === "string" ? finding.evidence : finding.detail;
    const impact = typeof finding.impact === "string" ? finding.impact : "El contrato propuesto ya no coincide con la dependencia confirmada entre repositorios y puede interrumpir el flujo afectado en runtime.";
    const recommendation = typeof finding.recommendation === "string" ? finding.recommendation : "Alinear productor, consumidor y ruta de Front Door sobre un único contrato versionado antes del merge.";
    const relatedRepositories = Array.isArray(finding.relatedRepositories) ? finding.relatedRepositories.filter((item): item is string => typeof item === "string") : [];
    return [{ severity: finding.severity as Finding["severity"], title: finding.title, detail: finding.detail, evidence, impact, recommendation, relatedRepositories, path: finding.path, source: "copilot-cli" }];
  });
  const contributionAssessments = (parsed.contributionAssessments ?? []).filter((assessment) =>
    typeof assessment.assessment === "string"
    && typeof assessment.estimatedContributionPercent === "number"
    && ["HIGH", "MEDIUM", "LOW"].includes(assessment.significance ?? ""),
  );
  return { findings, summary: parsed.summary ?? "Revisión de Copilot completada", suggestedResult: parsed.result, contributionAssessments, qualityAssessment: parsed.qualityAssessment };
}

function persistContributionAssessments(runId: string, assessments: ContributionAssessment[]): void {
  const rows = database.prepare("SELECT id, display_name, email FROM pr_contributions WHERE review_run_id = ?").all(runId) as unknown as Array<{ id: string; display_name: string; email: string | null }>;
  const update = database.prepare("UPDATE pr_contributions SET agent_contribution_percent = ?, contribution_type = ?, significance = ?, assessment = ?, key_work_json = ?, ownership_impact = ?, updated_at = ? WHERE id = ?");
  for (const assessment of assessments) {
    const row = rows.find((item) => assessment.email && item.email?.toLowerCase() === assessment.email.toLowerCase())
      ?? rows.find((item) => assessment.displayName && item.display_name.toLowerCase() === assessment.displayName.toLowerCase());
    if (!row) continue;
    update.run(
      Math.max(0, Math.min(100, assessment.estimatedContributionPercent ?? 0)),
      assessment.contributionType ?? "mixed",
      assessment.significance ?? "MEDIUM",
      assessment.assessment ?? null,
      JSON.stringify(assessment.keyWork ?? []),
      assessment.ownershipImpact ?? null,
      now(),
      row.id,
    );
  }
}

type PersistedQuality = {
  overallScore: number;
  grade: string;
  technicalDebtLevel: string;
  summary: string;
  dimensions: Array<{ key: string; label: string; score: number; status: string; assessment: string; evidence: string[]; recommendations: string[] }>;
  debtItems: Array<{ title: string; severity: string; evidence: string; remediation: string }>;
};

function persistQualityAssessment(run: ReviewRunRow, assessment?: QualityAssessment): PersistedQuality | null {
  if (!assessment || typeof assessment.overallScore !== "number" || typeof assessment.summary !== "string") return null;
  const overallScore = Math.max(0, Math.min(100, assessment.overallScore));
  const grade = ["A", "B", "C", "D", "F"].includes(assessment.grade ?? "")
    ? assessment.grade as string
    : overallScore >= 90 ? "A" : overallScore >= 80 ? "B" : overallScore >= 70 ? "C" : overallScore >= 60 ? "D" : "F";
  const technicalDebtLevel = ["LOW", "MEDIUM", "HIGH", "CRITICAL"].includes(assessment.technicalDebtLevel ?? "") ? assessment.technicalDebtLevel as string : "MEDIUM";
  const dimensions = (assessment.dimensions ?? []).flatMap((dimension) => {
    if (!dimension.key || !dimension.label || typeof dimension.score !== "number" || !dimension.assessment) return [];
    return [{
      key: dimension.key,
      label: dimension.label,
      score: Math.max(0, Math.min(100, dimension.score)),
      status: dimension.status ?? "ACEPTABLE",
      assessment: dimension.assessment,
      evidence: (dimension.evidence ?? []).filter((item): item is string => typeof item === "string"),
      recommendations: (dimension.recommendations ?? []).filter((item): item is string => typeof item === "string"),
    }];
  });
  const debtItems = (assessment.debtItems ?? []).flatMap((item) => item.title && item.evidence && item.remediation ? [{ title: item.title, severity: item.severity ?? "MEDIUM", evidence: item.evidence, remediation: item.remediation }] : []);
  const quality: PersistedQuality = { overallScore, grade, technicalDebtLevel, summary: assessment.summary, dimensions, debtItems };
  database.exec("BEGIN IMMEDIATE");
  try {
    database.prepare("DELETE FROM review_dimensions WHERE review_run_id = ?").run(run.id);
    database.prepare("DELETE FROM review_quality WHERE review_run_id = ?").run(run.id);
    database.prepare("INSERT INTO review_quality(review_run_id, overall_score, grade, technical_debt_level, summary, debt_items_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(run.id, overallScore, grade, technicalDebtLevel, quality.summary, JSON.stringify(debtItems), now());
    const insertDimension = database.prepare("INSERT INTO review_dimensions(id, review_run_id, dimension_key, label, score, status, assessment, evidence_json, recommendations_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
    for (const dimension of dimensions) insertDimension.run(createHash("sha256").update(`${run.id}:${dimension.key}`).digest("hex"), run.id, dimension.key, dimension.label, dimension.score, dimension.status, dimension.assessment, JSON.stringify(dimension.evidence), JSON.stringify(dimension.recommendations), now());
    if (run.job_type === "graph_refresh") {
      database.prepare(`
        INSERT INTO repository_health(repository_id, project, repository_name, branch, commit_sha, overall_score, grade, technical_debt_level, summary, dimensions_json, debt_items_json, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(repository_id) DO UPDATE SET project = excluded.project, repository_name = excluded.repository_name, branch = excluded.branch, commit_sha = excluded.commit_sha, overall_score = excluded.overall_score, grade = excluded.grade, technical_debt_level = excluded.technical_debt_level, summary = excluded.summary, dimensions_json = excluded.dimensions_json, debt_items_json = excluded.debt_items_json, updated_at = excluded.updated_at
      `).run(run.repository_id, run.project, run.repository_name, run.target_branch, run.commit_sha, overallScore, grade, technicalDebtLevel, quality.summary, JSON.stringify(dimensions), JSON.stringify(debtItems), now());
    }
    database.exec("COMMIT");
  } catch (error) {
    database.exec("ROLLBACK");
    throw error;
  }
  return quality;
}

function computeResult(findings: Finding[], suggested?: ReviewResult): ReviewResult {
  if (findings.some((finding) => finding.severity === "BLOCK")) return "BLOCK";
  if (findings.some((finding) => finding.severity === "WARNING")) return "WARNING";
  return suggested && ["PASS", "WARNING", "BLOCK"].includes(suggested) ? suggested : "PASS";
}

function persistFindings(runId: string, findings: Finding[]): void {
  database.exec("BEGIN IMMEDIATE");
  try {
    database.prepare("DELETE FROM findings WHERE review_run_id = ?").run(runId);
    const insert = database.prepare("INSERT INTO findings(id, review_run_id, severity, title, detail, evidence, impact, recommendation, related_repositories_json, path, source, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
    findings.forEach((finding, index) => insert.run(`${runId}:${index}`, runId, finding.severity, finding.title, finding.detail, finding.evidence ?? finding.detail, finding.impact ?? null, finding.recommendation ?? null, JSON.stringify(finding.relatedRepositories ?? []), finding.path ?? null, finding.source, now()));
    database.exec("COMMIT");
  } catch (error) {
    database.exec("ROLLBACK");
    throw error;
  }
}

export function markdownReview(run: ReviewRunRow, result: ReviewResult, summary: string, findings: Finding[], relatedRepositories: string[], quality: PersistedQuality | null): string {
  const lines = [
    `## Gravity Cross Review — ${result}`,
    "",
    "### Resumen ejecutivo",
    "",
    summary,
    "",
    "### Alcance revisado",
    "",
    `- **Repositorio:** \`${run.repository_name}\``,
    `- **Pull request:** #${run.pull_request_id ?? "—"}`,
    `- **SHA exacto:** \`${run.commit_sha}\``,
    `- **Rama objetivo:** \`${run.target_branch}\``,
    `- **Repositorios relacionados inspeccionados:** ${relatedRepositories.length ? relatedRepositories.map((name) => `\`${name}\``).join(", ") : "ninguno"}`,
    "",
  ];
  if (quality) {
    lines.push(
      "### Calificación de calidad",
      "",
      `**${quality.overallScore}/100 · Grado ${quality.grade} · Deuda técnica ${quality.technicalDebtLevel}**`,
      "",
      quality.summary,
      "",
      "| Dimensión | Puntaje | Estado | Evaluación |",
      "|---|---:|---|---|",
      ...quality.dimensions.map((dimension) => `| ${dimension.label} | ${dimension.score}/100 | ${dimension.status} | ${dimension.assessment.replace(/\|/g, "\\|")} |`),
      "",
    );
    if (quality.debtItems.length) {
      lines.push("#### Deuda técnica identificada", "");
      quality.debtItems.forEach((item) => lines.push(`- **[${item.severity}] ${item.title}:** ${item.evidence} **Remediación:** ${item.remediation}`));
      lines.push("");
    }
  }
  lines.push(
    `### Hallazgos (${findings.length})`,
    "",
  );
  findings.forEach((finding, index) => {
    lines.push(
      `#### ${index + 1}. [${finding.severity}] ${finding.title}`,
      "",
      `- **Archivo:** ${finding.path ? `\`${finding.path}\`` : "evidencia transversal del repositorio"}`,
      `- **Evidencia:** ${finding.evidence ?? finding.detail}`,
      `- **Impacto:** ${finding.impact ?? finding.detail}`,
      `- **Cambio requerido:** ${finding.recommendation ?? "Resolver la incompatibilidad antes del merge."}`,
      `- **Repositorios involucrados:** ${finding.relatedRepositories?.length ? finding.relatedRepositories.map((name) => `\`${name}\``).join(", ") : `\`${run.repository_name}\``}`,
      "",
    );
  });
  if (!findings.length) lines.push("No se detectaron incompatibilidades bloqueantes ni advertencias para el SHA revisado.", "");
  lines.push(
    "### Recomendación de merge",
    "",
    result === "BLOCK" ? "**No hacer merge todavía.** Resolver los hallazgos bloqueantes y subir un nuevo commit; Gravity revisará el nuevo SHA cuando el polling esté activo." : result === "WARNING" ? "Revisar las advertencias antes del merge y confirmar que los responsables aceptan el riesgo." : "Los contratos revisados son consistentes con el grafo confirmado.",
    "",
    `> Ejecución: agente local sobre el SHA exacto. Los comandos de build/test del proyecto estuvieron ${config.executeProjectCommands ? "habilitados" : "deshabilitados por configuración"}.`,
    "",
    `<!-- gravity-review:${run.commit_sha} -->`,
  );
  return lines.join("\n");
}

export async function executeReviewRun(run: ReviewRunRow): Promise<void> {
  const workspace = safeWorkspace(run);
  const findings: Finding[] = [];
  let summary = "Revisión local completada";
  try {
    await prepareRepository(run, workspace);
    const contributionEvidence = await persistContributionMetrics(run, workspace);
    const proposedDependencies = detectFrontDoorDependencies(run.repository_name, workspace);
    if (run.job_type === "graph_refresh") {
      const indexed = indexConfirmedGraph(run, workspace);
      addEvent(run.id, "graph-index", "passed", `Indexed ${indexed.length} Front Door dependencies from confirmed ${run.target_branch}.`);
    } else indexProposedGraph(run, workspace);
    findings.push(...await projectChecks(run, workspace));
    const relatedRepositories = await prepareRelatedRepositories(run, workspace);
    const diff = await diffForReview(run, workspace);
    try {
      const copilot = await copilotReview(run, workspace, diff, graphReviewContext(run, proposedDependencies), relatedRepositories, contributionEvidence);
      findings.push(...copilot.findings);
      persistContributionAssessments(run.id, copilot.contributionAssessments);
      const quality = persistQualityAssessment(run, copilot.qualityAssessment);
      summary = copilot.summary;
      const current = getReviewRun(run.id);
      if (!current?.is_current) {
        database.prepare("UPDATE review_runs SET state = 'superseded', error = ?, completed_at = ? WHERE id = ?").run("A newer SHA arrived while this run was executing", now(), run.id);
        addEvent(run.id, "publish", "skipped", "Result was not published because a newer SHA is current.");
        return;
      }
      const result = computeResult(findings, copilot.suggestedResult);
      persistFindings(run.id, findings);
      if (config.publishToAzure && run.job_type === "review") {
        await azure.publishComment(run, markdownReview(run, result, summary, findings, relatedRepositories, quality));
        await azure.publishStatus(run, result, `Revisión Gravity ${result} para ${run.commit_sha.slice(0, 8)}`);
        addEvent(run.id, "publish", "passed", "Comment and status published to Azure DevOps.");
      } else addEvent(run.id, "publish", "skipped", "Azure DevOps publication is disabled.");
      database.prepare("UPDATE review_runs SET state = 'completed', result = ?, summary = ?, completed_at = ?, error = NULL WHERE id = ?").run(result, summary, now(), run.id);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      findings.push({ severity: "BLOCK", title: "Falló la revisión de Copilot", detail, source: "local-runner" });
      persistFindings(run.id, findings);
      database.prepare("UPDATE review_runs SET state = 'failed', result = 'BLOCK', error = ?, completed_at = ? WHERE id = ?").run(detail, now(), run.id);
      addEvent(run.id, "copilot-review", "failed", detail);
    }
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    findings.push({ severity: "BLOCK", title: "Falló el ejecutor local", detail, source: "local-runner" });
    persistFindings(run.id, findings);
    database.prepare("UPDATE review_runs SET state = 'failed', result = 'BLOCK', error = ?, completed_at = ? WHERE id = ?").run(detail, now(), run.id);
    addEvent(run.id, "runner", "failed", detail);
    console.error("[worker:run] failed", { runId: run.id, error: detail });
  } finally {
    if (!config.keepWorkspaces) rmSync(workspace, { recursive: true, force: true });
  }
}

export const workerIdentity = `${hostname()}:${process.pid}`;
