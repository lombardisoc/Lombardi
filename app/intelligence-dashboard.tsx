"use client";

import { useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { declaredOrganization, type OrganizationCellDefinition } from "./organization-model";

type ReviewStatus = "PASS" | "WARNING" | "BLOCK";
type LocalStatus = {
  mode: "local";
  machine: string;
  api: { online: boolean; pid: number; port: number };
  worker: { online: boolean; pid?: number; updated_at?: string };
  poller: { online: boolean; pid?: number; updated_at?: string; details?: { state?: string } };
  versions: { git: string | null; copilot: string | null; node: string };
  configuration: { azureConfigured: boolean; azureProject: string; azurePollIntervalMs: number; projectCommandsEnabled: boolean; azurePublicationEnabled: boolean };
  settings: { pollingEnabled: boolean };
  queue: Record<string, number>;
};
type LocalRun = {
  id: string; project: string; repository_id: string; repository_name: string; pull_request_id: string | null;
  commit_sha: string; source_branch: string | null; target_branch: string; title: string;
  state: "queued" | "running" | "completed" | "failed" | "superseded"; result: ReviewStatus | null; summary: string | null; queued_at: string;
};
type RunFinding = { id: string; severity: "BLOCK" | "WARNING" | "INFO"; title: string; detail: string; evidence: string | null; impact: string | null; recommendation: string | null; related_repositories_json: string | null; path: string | null; source: string };
type RunEvent = { id: number; step: string; state: string; message: string; created_at: string };
type QualityDimension = { dimension_key: string; label: string; score: number; status: string; assessment: string; evidence_json: string; recommendations_json: string };
type QualitySummary = { overall_score: number; grade: string; technical_debt_level: string; summary: string; debt_items_json: string };
type LocalRunDetails = LocalRun & { findings: RunFinding[]; events: RunEvent[]; error: string | null; quality: QualitySummary | null; dimensions: QualityDimension[] };
type RepositorySnapshot = {
  id: string; name: string; remoteUrl: string; defaultBranch: string | null; headSha: string | null;
  branchCount: number; isEmpty: boolean; project: { id: string; name: string };
};
type AzurePullRequest = {
  pullRequestId: number; title: string; sourceRefName: string; targetRefName: string;
  lastMergeSourceCommit?: { commitId?: string }; createdBy?: { displayName?: string };
  _links?: { web?: { href?: string } };
};
type GraphNode = { repository_id: string; project: string; repository_name: string; branch: string; commit_sha: string; language?: string | null; framework?: string | null; updated_at: string };
type GraphEdge = { id: string; source_repository_name: string; target_repository_name: string; evidence_path: string; evidence_text: string; commit_sha: string; pull_request_id?: string };
type GraphSnapshot = { nodes: GraphNode[]; edges: GraphEdge[]; proposedEdges?: GraphEdge[]; generatedAt: string };
type PersonWork = { id: string; repository_name: string; pull_request_id: string; title: string; commit_sha: string; state: LocalRun["state"]; result: ReviewStatus | null; summary: string | null; queued_at: string; completed_at: string | null; role: "pull-request-author" | "commit-contributor"; contribution: { commits: number; files_changed: number; lines_added: number; lines_deleted: number; contribution_percent: number; agent_contribution_percent: number | null; contribution_type: string | null; significance: string | null; assessment: string | null; key_work_json: string | null; ownership_impact: string | null; changed_files_json: string } | null; quality: Omit<QualitySummary, "review_run_id"> | null; dimensions: QualityDimension[] };
type Person = { id: string; displayName: string; uniqueName: string | null; avatarUrl: string | null; repositories: string[]; totals: { pullRequests: number; blocked: number; warnings: number; passed: number; commits: number; linesAdded: number; linesDeleted: number }; work: PersonWork[] };
type PeopleSnapshot = { people: Person[]; generatedAt: string };
type RepositoryHealth = { repository_id: string; repository_name: string; branch: string; commit_sha: string; overall_score: number; grade: string; technical_debt_level: string; summary: string; dimensions: Array<{ key: string; label: string; score: number; status: string; assessment: string; evidence: string[]; recommendations: string[] }>; debtItems: Array<{ title: string; severity: string; evidence: string; remediation: string }>; updated_at: string };
type HealthSnapshot = { repositories: RepositoryHealth[]; generatedAt: string };

const stripBranch = (branch?: string | null) => branch?.replace(/^refs\/heads\//, "") ?? "—";

function runBadge(run?: LocalRun) {
  if (!run) return { label: "PENDING", className: "warning" };
  const label = run.result ?? run.state.toUpperCase();
  const className = label === "PASS" || label === "COMPLETED" ? "pass" : label === "WARNING" || label === "QUEUED" || label === "RUNNING" ? "warning" : "block";
  return { label, className };
}

export function IntelligenceDashboard() {
  const [view, setView] = useState<"work" | "graph" | "organization" | "people" | "health" | "agents">("work");
  const [localStatus, setLocalStatus] = useState<LocalStatus | null>(null);
  const [localRuns, setLocalRuns] = useState<LocalRun[]>([]);
  const [repositories, setRepositories] = useState<RepositorySnapshot[]>([]);
  const [pullRequests, setPullRequests] = useState<AzurePullRequest[]>([]);
  const [selectedRepositoryId, setSelectedRepositoryId] = useState("");
  const [selectedPullRequestId, setSelectedPullRequestId] = useState<number | null>(null);
  const [scmError, setScmError] = useState<string | null>(null);
  const [graph, setGraph] = useState<GraphSnapshot>({ nodes: [], edges: [], generatedAt: "" });
  const [people, setPeople] = useState<PeopleSnapshot>({ people: [], generatedAt: "" });
  const [health, setHealth] = useState<HealthSnapshot>({ repositories: [], generatedAt: "" });
  const [runDetails, setRunDetails] = useState<LocalRunDetails | null>(null);
  const [pollingChangePending, setPollingChangePending] = useState(false);

  const togglePolling = async () => {
    if (!localStatus || pollingChangePending) return;
    const enabled = !localStatus.settings.pollingEnabled;
    setPollingChangePending(true);
    try {
      const response = await fetch("/api/local/settings/polling", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ enabled }) });
      if (!response.ok) throw new Error("Polling setting could not be changed");
      const saved = await response.json() as { enabled: boolean };
      setLocalStatus((current) => current ? { ...current, settings: { pollingEnabled: saved.enabled } } : current);
    } finally {
      setPollingChangePending(false);
    }
  };

  useEffect(() => {
    let active = true;
    const refresh = async () => {
      try {
        const [statusResponse, runsResponse, graphResponse, peopleResponse, healthResponse] = await Promise.all([
          fetch("/api/local/status", { cache: "no-store" }),
          fetch("/api/local/review-runs", { cache: "no-store" }),
          fetch("/api/local/graph", { cache: "no-store" }),
          fetch("/api/local/people", { cache: "no-store" }),
          fetch("/api/local/repository-health", { cache: "no-store" }),
        ]);
        if (!statusResponse.ok || !runsResponse.ok) throw new Error("Local Gravity services are unavailable");
        const status = await statusResponse.json() as LocalStatus;
        const runs = await runsResponse.json() as { value: LocalRun[] };
        if (!active) return;
        setLocalStatus(status);
        setLocalRuns(runs.value);
        if (graphResponse.ok) setGraph(await graphResponse.json() as GraphSnapshot);
        if (peopleResponse.ok) setPeople(await peopleResponse.json() as PeopleSnapshot);
        if (healthResponse.ok) setHealth(await healthResponse.json() as HealthSnapshot);
        if (!status.configuration.azureConfigured) {
          setRepositories([]);
          setPullRequests([]);
          setScmError("Azure DevOps is not configured");
          return;
        }

        const repositoriesResponse = await fetch("/api/local/scm/repositories", { cache: "no-store" });
        if (!repositoriesResponse.ok) throw new Error("Azure repositories could not be loaded");
        const repositoryPayload = await repositoriesResponse.json() as { value: RepositorySnapshot[] };
        if (!active) return;
        setRepositories(repositoryPayload.value);
        const selectedRepository = repositoryPayload.value.find((item) => item.id === selectedRepositoryId)
          ?? repositoryPayload.value.find((item) => runs.value.some((run) => run.repository_id === item.id && run.pull_request_id))
          ?? repositoryPayload.value.find((item) => !item.isEmpty)
          ?? repositoryPayload.value[0];
        setSelectedRepositoryId(selectedRepository?.id ?? "");
        if (!selectedRepository) {
          setPullRequests([]);
          setSelectedPullRequestId(null);
          setScmError(null);
          return;
        }
        const pullRequestsResponse = await fetch(`/api/local/scm/pull-requests?repositoryId=${encodeURIComponent(selectedRepository.id)}`, { cache: "no-store" });
        if (!pullRequestsResponse.ok) throw new Error("Azure pull requests could not be loaded");
        const pullRequestPayload = await pullRequestsResponse.json() as { value: AzurePullRequest[] };
        if (!active) return;
        setPullRequests(pullRequestPayload.value);
        setSelectedPullRequestId((current) => pullRequestPayload.value.some((item) => item.pullRequestId === current) ? current : pullRequestPayload.value[0]?.pullRequestId ?? null);
        setScmError(null);
      } catch (error) {
        if (active) setScmError(error instanceof Error ? error.message : "Unable to load local state");
      }
    };
    void refresh();
    const timer = window.setInterval(refresh, 3_000);
    return () => { active = false; window.clearInterval(timer); };
  }, [selectedRepositoryId]);

  const selectedRepository = useMemo(() => repositories.find((item) => item.id === selectedRepositoryId) ?? repositories[0], [repositories, selectedRepositoryId]);
  const selectedPullRequest = useMemo(() => pullRequests.find((item) => item.pullRequestId === selectedPullRequestId) ?? pullRequests[0], [pullRequests, selectedPullRequestId]);
  const scopedRuns = useMemo(() => selectedRepository ? localRuns.filter((run) => run.repository_id === selectedRepository.id) : [], [localRuns, selectedRepository]);
  const selectedRun = useMemo(() => selectedPullRequest ? scopedRuns.find((item) => item.pull_request_id === String(selectedPullRequest.pullRequestId)) : scopedRuns[0], [scopedRuns, selectedPullRequest]);
  const selectedRunId = selectedRun?.id;
  const selectedRunDetails = runDetails?.id === selectedRunId ? runDetails : null;

  useEffect(() => {
    let active = true;
    if (!selectedRunId) return;
    const refreshDetails = async () => {
      const response = await fetch(`/api/local/review-runs/${encodeURIComponent(selectedRunId)}`, { cache: "no-store" });
      if (response.ok && active) setRunDetails(await response.json() as LocalRunDetails);
    };
    void refreshDetails();
    const timer = window.setInterval(refreshDetails, 3_000);
    return () => { active = false; window.clearInterval(timer); };
  }, [selectedRunId]);

  return <div className="app-shell">
    <aside className="sidebar">
      <div className="brand"><span className="brand-mark" /><span>gravity</span></div>
      <div className="workspace">Software Intelligence</div>
      <nav className="nav" aria-label="Main navigation">
        <button className={`nav-button ${view === "agents" ? "active" : ""}`} onClick={() => setView("agents")}><span className="nav-icon">✦</span><span>Agents</span></button>
        <button className={`nav-button ${view === "work" ? "active" : ""}`} onClick={() => setView("work")}><span className="nav-icon">▣</span><span>My Work</span></button>
        <button className={`nav-button ${view === "graph" ? "active" : ""}`} onClick={() => setView("graph")}><span className="nav-icon">⌘</span><span>Graph</span></button>
        <button className={`nav-button ${view === "organization" ? "active" : ""}`} onClick={() => setView("organization")}><span className="nav-icon">◇</span><span>Organization</span></button>
        <button className={`nav-button ${view === "people" ? "active" : ""}`} onClick={() => setView("people")}><span className="nav-icon">◎</span><span>People</span></button>
        <button className={`nav-button ${view === "health" ? "active" : ""}`} onClick={() => setView("health")}><span className="nav-icon">◆</span><span>Health</span></button>
      </nav>
      <div className="sidebar-bottom"><div className="profile"><div className="avatar">WY</div><div><strong>Washington Y.</strong><span>Engineering</span></div></div></div>
    </aside>
    <main className="main">
      <header className="topbar"><div className="crumb"><strong>Gravity</strong> <span>/</span> Software Intelligence</div><div className="top-meta"><button className={`polling-toggle ${localStatus?.settings.pollingEnabled ? "enabled" : "paused"}`} onClick={() => void togglePolling()} disabled={!localStatus || pollingChangePending} aria-label="Toggle Azure polling" aria-pressed={localStatus?.settings.pollingEnabled ?? false}><i /><span>{localStatus?.settings.pollingEnabled ? "Polling ON" : "Polling OFF"}</span></button><span><i className={`live-dot ${localStatus?.worker.online && localStatus?.poller.online ? "" : "offline"}`} />{localStatus?.worker.online && localStatus?.poller.online ? localStatus.settings.pollingEnabled ? `Polling from ${localStatus.machine}` : `Paused on ${localStatus.machine}` : "Local services offline"}</span><button className="help" aria-label="Help">?</button></div></header>
      {view === "work"
        ? <WorkView localStatus={localStatus} repositories={repositories} selectedRepository={selectedRepository} setSelectedRepositoryId={setSelectedRepositoryId} pullRequests={pullRequests} selectedPullRequest={selectedPullRequest} selectedPullRequestId={selectedPullRequestId} setSelectedPullRequestId={setSelectedPullRequestId} scopedRuns={scopedRuns} selectedRun={selectedRun} runDetails={selectedRunDetails} scmError={scmError} />
        : view === "graph" ? <GraphView graph={graph} /> : view === "organization" ? <OrganizationView graph={graph} people={people} health={health} /> : view === "people" ? <PeopleView snapshot={people} /> : view === "health" ? <HealthView snapshot={health} /> : <AgentsView localStatus={localStatus} localRuns={localRuns} repositories={repositories} />}
    </main>
  </div>;
}

function WorkView({ localStatus, repositories, selectedRepository, setSelectedRepositoryId, pullRequests, selectedPullRequest, selectedPullRequestId, setSelectedPullRequestId, scopedRuns, selectedRun, runDetails, scmError }: {
  localStatus: LocalStatus | null; repositories: RepositorySnapshot[]; selectedRepository?: RepositorySnapshot;
  setSelectedRepositoryId: (value: string) => void; pullRequests: AzurePullRequest[]; selectedPullRequest?: AzurePullRequest;
  selectedPullRequestId: number | null; setSelectedPullRequestId: (value: number) => void; scopedRuns: LocalRun[];
  selectedRun?: LocalRun; runDetails: LocalRunDetails | null; scmError: string | null;
}) {
  return <div className="content">
    <div className="page-heading"><div><p className="eyebrow">Local engineering workspace</p><h1>My Work</h1><p className="subhead">Live Azure DevOps state, reviewed by Git and Copilot on this machine.</p></div><div className="last-updated">{localStatus ? `API :${localStatus.api.port} · PID ${localStatus.api.pid}` : "Start with npm run dev:local"}</div></div>
    <div className="workspace-grid">
      <section className="panel" aria-label="Repository pull requests">
        <div className="panel-title"><h2>Scope</h2><span>{selectedRepository?.isEmpty ? "Repository empty" : localStatus?.configuration.azureConfigured ? "Azure connected" : "Azure not configured"}</span></div>
        <div className="selector-stack">
          <label className="field-label">Provider<div className="select-wrap"><select aria-label="Provider"><option>Azure DevOps</option></select></div></label>
          <label className="field-label">Project<div className="select-wrap"><select aria-label="Project" value={localStatus?.configuration.azureProject ?? ""} disabled><option>{localStatus?.configuration.azureProject || "Not configured"}</option></select></div></label>
          <label className="field-label">Repository<div className="select-wrap"><select value={selectedRepository?.id ?? ""} onChange={(event) => setSelectedRepositoryId(event.target.value)} aria-label="Repository">{repositories.length ? repositories.map((repository) => <option value={repository.id} key={repository.id}>{repository.name}</option>) : <option value="">No repositories</option>}</select></div></label>
        </div>
        <div className="section-label">Open pull requests <span>{pullRequests.length} active</span></div>
        <div className="pr-list">{pullRequests.map((pullRequest) => {
          const run = scopedRuns.find((item) => item.pull_request_id === String(pullRequest.pullRequestId));
          const badge = runBadge(run);
          return <button key={pullRequest.pullRequestId} onClick={() => setSelectedPullRequestId(pullRequest.pullRequestId)} className={`pr-row ${selectedPullRequestId === pullRequest.pullRequestId ? "selected" : ""}`}><div><div className="pr-num">#{pullRequest.pullRequestId}</div><div className="pr-name">{pullRequest.title}</div><div className="pr-author">{pullRequest.createdBy?.displayName ?? "Azure DevOps"}</div></div><span className={`status ${badge.className}`}>{badge.label}</span></button>;
        })}</div>
        {!pullRequests.length && <div className="scope-empty">{selectedRepository?.isEmpty ? "0 branches · 0 commits" : "No active pull requests"}</div>}
      </section>
      <RepositoryPanel repository={selectedRepository} pullRequest={selectedPullRequest} run={selectedRun} runDetails={runDetails} scmError={scmError} />
      <AgentPanel localStatus={localStatus} localRuns={scopedRuns} repositoryCount={repositories.length} pullRequestCount={pullRequests.length} />
    </div>
  </div>;
}

function RepositoryPanel({ repository, pullRequest, run, runDetails, scmError }: { repository?: RepositorySnapshot; pullRequest?: AzurePullRequest; run?: LocalRun; runDetails: LocalRunDetails | null; scmError: string | null }) {
  if (scmError && !repository) return <section className="panel empty-review"><div className="empty-icon">!</div><h2>Azure state unavailable</h2><p>{scmError}</p></section>;
  if (!repository) return <section className="panel empty-review"><div className="empty-icon">◇</div><h2>No repositories found</h2><p>The Azure DevOps project does not contain a repository yet.</p></section>;
  if (repository.isEmpty) return <section className="panel empty-review" aria-label="Empty repository"><div className="empty-icon">◇</div><span className="status warning">EMPTY</span><h2>{repository.name} has no code yet</h2><p>Azure DevOps returned zero branches and zero commits. Push an initial <code>main</code> branch and Gravity will detect it on the next poll.</p><div className="empty-facts"><span>Branches<strong>0</strong></span><span>Commits<strong>0</strong></span><span>Pull requests<strong>0</strong></span></div></section>;
  if (!pullRequest) return <section className="panel empty-review" aria-label="Repository ready"><div className="empty-icon ready">✓</div><span className="status pass">READY</span><h2>{repository.name} is connected</h2><p>Gravity detected <strong>{repository.branchCount}</strong> branch{repository.branchCount === 1 ? "" : "es"} at <code>{repository.headSha?.slice(0, 8)}</code>. There are no active pull requests.</p><div className="empty-facts"><span>Default branch<strong>{repository.defaultBranch ?? "—"}</strong></span><span>Branches<strong>{repository.branchCount}</strong></span><span>Open PRs<strong>0</strong></span></div></section>;

  const badge = runBadge(run);
  return <section className="panel" aria-label={`Review for pull request ${pullRequest.pullRequestId}`}>
    <div className="review-header"><div className="review-id"><span>PR #{pullRequest.pullRequestId} · {repository.name}</span><span className={`status ${badge.className}`}>{badge.label}</span></div><h2 className="review-title">{pullRequest.title}</h2><div className="review-meta"><span><strong>Branch:</strong>{stripBranch(pullRequest.sourceRefName)}</span><span><strong>Latest SHA:</strong><code>{pullRequest.lastMergeSourceCommit?.commitId?.slice(0, 8) ?? "—"}</code></span><span><strong>Target:</strong>{stripBranch(pullRequest.targetRefName)}</span>{pullRequest._links?.web?.href && <a className="azure-link" href={pullRequest._links.web.href} target="_blank" rel="noreferrer">Open in Azure DevOps ↗</a>}</div></div>
    <div className="signal-row"><Signal label="Azure" value="Connected" state="ok" /><Signal label="Queue" value={run?.state ?? "Pending poll"} state={run ? "ok" : "warn"} /><Signal label="Result" value={run?.result ?? "Not reviewed"} state={run?.result === "BLOCK" ? "bad" : run?.result === "WARNING" ? "warn" : "ok"} /><Signal label="SHA" value={run?.commit_sha.slice(0, 8) ?? pullRequest.lastMergeSourceCommit?.commitId?.slice(0, 8) ?? "—"} state="ok" /></div>
    {runDetails?.quality && <QualityPanel quality={runDetails.quality} dimensions={runDetails.dimensions} />}
    <div className="finding-area">{runDetails?.summary && <div className="review-summary"><span>Resumen de revisión</span><p>{runDetails.summary}</p></div>}<div className="finding-title"><h3>Hallazgos de Gravity</h3><span>{runDetails?.findings.length ?? 0} señales con evidencia</span></div><div className="finding-list">{runDetails?.findings.length ? runDetails.findings.map((finding) => <article className={`finding ${finding.severity === "INFO" ? "pass" : finding.severity.toLowerCase()}`} key={finding.id}><div className="finding-top"><span className={`status ${finding.severity === "INFO" ? "pass" : finding.severity.toLowerCase()}`}>{finding.severity}</span><span className="finding-label">{finding.source}</span>{finding.path && <code className="finding-path">{finding.path}</code>}</div><h4>{finding.title}</h4><p className="finding-synopsis">{finding.detail}</p><dl className="finding-details"><div><dt>Evidencia</dt><dd>{finding.evidence ?? finding.detail}</dd></div><div><dt>Impacto entre repositorios</dt><dd>{finding.impact ?? "Esta revisión anterior no incluyó el impacto."}</dd></div><div><dt>Cambio requerido</dt><dd>{finding.recommendation ?? "Reejecuta la revisión para generar una remediación precisa."}</dd></div></dl></article>) : <article className="finding pass"><h4>{run ? `Review is ${run.state}` : "Esperando el próximo ciclo de Azure"}</h4><p>{run ? "Los hallazgos aparecerán cuando el agente local termine de revisar el SHA exacto." : "El poller revisa cada tres minutos cuando está activo y encola la PR al detectar su SHA."}</p></article>}</div>{runDetails?.events.length ? <div className="review-footer"><span className="sha">{runDetails.events.length} pasos registrados · {runDetails.commit_sha.slice(0, 8)}</span><span className={`status ${runDetails.error ? "block" : "running"}`}>{runDetails.error ? "ERROR" : "EVIDENCE"}</span></div> : null}</div>
  </section>;
}

function Signal({ label, value, state }: { label: string; value: string; state: "ok" | "warn" | "bad" }) { return <div className="signal"><div className="signal-name">{label}</div><div className="signal-value"><i className={state}>{state === "ok" ? "✓" : state === "warn" ? "⚠" : "×"}</i>{value}</div></div>; }

function QualityPanel({ quality, dimensions }: { quality: QualitySummary; dimensions: QualityDimension[] }) {
  const debtItems = JSON.parse(quality.debt_items_json || "[]") as Array<{ title: string; severity: string; evidence: string; remediation: string }>;
  return <section className="quality-panel" aria-label="Quality assessment">
    <div className="quality-overview"><div className={`quality-grade grade-${quality.grade.toLowerCase()}`}><strong>{quality.grade}</strong><span>{quality.overall_score}/100</span></div><div><span className="quality-kicker">Evaluación multidimensional del agente</span><h3>{quality.summary}</h3><p>Deuda técnica: <strong>{quality.technical_debt_level}</strong></p></div></div>
    <div className="dimension-grid">{dimensions.map((dimension) => <article key={dimension.dimension_key}><div><strong>{dimension.label}</strong><span>{dimension.score}/100</span></div><progress value={dimension.score} max="100" /><p>{dimension.assessment}</p></article>)}</div>
    {debtItems.length ? <div className="debt-list"><h4>Deuda técnica detectada</h4>{debtItems.map((item) => <div key={item.title}><span className={`status ${item.severity === "CRITICAL" || item.severity === "HIGH" ? "block" : "warning"}`}>{item.severity}</span><p><strong>{item.title}</strong> — {item.evidence}</p><small>{item.remediation}</small></div>)}</div> : null}
  </section>;
}

function HealthView({ snapshot }: { snapshot: HealthSnapshot }) {
  const [selectedId, setSelectedId] = useState("");
  const selected = snapshot.repositories.find((repository) => repository.repository_id === selectedId) ?? snapshot.repositories[0];
  return <div className="content health-view"><div className="page-heading"><div><p className="eyebrow">Confirmed main-branch assessment</p><h1>Repository Health</h1><p className="subhead">Calificación del agente sobre calidad, resiliencia y deuda técnica de cada repositorio confirmado.</p></div><div className="last-updated">{snapshot.generatedAt ? `Updated ${new Date(snapshot.generatedAt).toLocaleTimeString()}` : "Waiting for repository reviews"}</div></div><div className="health-layout"><section className="panel health-list"><div className="panel-title"><h2>Repositories</h2><span>{snapshot.repositories.length} assessed</span></div>{snapshot.repositories.length ? snapshot.repositories.map((repository) => <button key={repository.repository_id} className={`health-row ${selected?.repository_id === repository.repository_id ? "selected" : ""}`} onClick={() => setSelectedId(repository.repository_id)}><span className={`health-badge grade-${repository.grade.toLowerCase()}`}>{repository.grade}</span><span><strong>{repository.repository_name}</strong><small>{repository.overall_score}/100 · debt {repository.technical_debt_level}</small></span></button>) : <div className="scope-empty">Repository health is being generated from confirmed main SHAs.</div>}</section><section className="panel health-detail">{selected ? <><div className="health-hero"><div className={`quality-grade grade-${selected.grade.toLowerCase()}`}><strong>{selected.grade}</strong><span>{selected.overall_score}/100</span></div><div><span className="status running">CONFIRMED MAIN</span><h2>{selected.repository_name}</h2><p>{selected.summary}</p><code>{selected.commit_sha.slice(0, 8)} · {selected.branch}</code></div></div><div className="health-dimensions">{selected.dimensions.map((dimension) => <article key={dimension.key}><div><strong>{dimension.label}</strong><span>{dimension.score}/100 · {dimension.status}</span></div><progress value={dimension.score} max="100" /><p>{dimension.assessment}</p>{dimension.recommendations.length ? <ul>{dimension.recommendations.map((item) => <li key={item}>{item}</li>)}</ul> : null}</article>)}</div><div className="health-debt"><h3>Technical debt · {selected.technical_debt_level}</h3>{selected.debtItems.length ? selected.debtItems.map((item) => <article key={item.title}><span className={`status ${item.severity === "HIGH" || item.severity === "CRITICAL" ? "block" : "warning"}`}>{item.severity}</span><div><strong>{item.title}</strong><p>{item.evidence}</p><small>{item.remediation}</small></div></article>) : <p>No concrete debt items were reported for this SHA.</p>}</div></> : <div className="empty-review"><div className="empty-icon">◆</div><h2>No repository grades yet</h2><p>The agent will grade confirmed main branches without requiring a pull request.</p></div>}</section></div></div>;
}

function PersonWorkQuality({ work }: { work: PersonWork }) {
  if (!work.quality) return <div className="metrics-pending">El agente está calificando funcionalidad, buenas prácticas, resiliencia y deuda técnica…</div>;
  return <div className="person-quality"><div className={`mini-grade grade-${work.quality.grade.toLowerCase()}`}><strong>{work.quality.grade}</strong><span>{work.quality.overall_score}/100</span></div><div><strong>Calidad del cambio</strong><span>Deuda {work.quality.technical_debt_level}</span></div><div className="person-dimensions">{work.dimensions.map((dimension) => <span key={dimension.dimension_key}>{dimension.label} <strong>{dimension.score}</strong></span>)}</div></div>;
}

function OrganizationView({ graph, people, health }: { graph: GraphSnapshot; people: PeopleSnapshot; health: HealthSnapshot }) {
  const cells = declaredOrganization.tribes.flatMap((tribe) => tribe.cells.map((cell) => ({ ...cell, tribeId: tribe.id, tribeName: tribe.name })));
  const cellByRepository = new Map(cells.flatMap((cell) => cell.repositories.map((repository) => [repository, cell] as const)));
  const graphNodeByName = new Map(graph.nodes.map((node) => [node.repository_name, node]));
  const healthByRepository = new Map(health.repositories.map((repository) => [repository.repository_name, repository]));
  const activeRepositories = new Set(graph.nodes.map((node) => node.repository_name));
  const mappedRepositories = new Set(cells.flatMap((cell) => cell.repositories).filter((repository) => activeRepositories.has(repository)));
  const proposedEdges = (graph.proposedEdges ?? []).map((edge) => ({ ...edge, proposed: true }));
  const organizationEdges = [...graph.edges.map((edge) => ({ ...edge, proposed: false })), ...proposedEdges].flatMap((edge) => {
    const sourceCell = cellByRepository.get(edge.source_repository_name);
    const targetCell = cellByRepository.get(edge.target_repository_name);
    if (!sourceCell || !targetCell || sourceCell.id === targetCell.id) return [];
    return [{ ...edge, sourceCell, targetCell }];
  });
  const crossTribeEdges = organizationEdges.filter((edge) => edge.sourceCell.tribeId !== edge.targetCell.tribeId);

  const cellMetrics = (cell: OrganizationCellDefinition) => {
    const repositorySet = new Set(cell.repositories);
    const cellPeople = people.people.filter((person) => person.repositories.some((repository) => repositorySet.has(repository)));
    const uniqueWork = new Map(cellPeople.flatMap((person) => person.work.filter((work) => repositorySet.has(work.repository_name))).map((work) => [work.id, work]));
    const assessedRepositories = cell.repositories.flatMap((repository) => {
      const assessment = healthByRepository.get(repository);
      return assessment ? [assessment] : [];
    });
    const averageHealth = assessedRepositories.length ? Math.round(assessedRepositories.reduce((sum, repository) => sum + repository.overall_score, 0) / assessedRepositories.length) : null;
    const blocked = [...uniqueWork.values()].filter((work) => work.result === "BLOCK").length;
    const debtRisk = assessedRepositories.filter((repository) => repository.technical_debt_level === "HIGH" || repository.technical_debt_level === "CRITICAL").length;
    const outgoing = organizationEdges.filter((edge) => edge.sourceCell.id === cell.id);
    return { cellPeople, uniqueWork: [...uniqueWork.values()], averageHealth, blocked, debtRisk, outgoing };
  };

  return <div className="content organization-view">
    <div className="page-heading"><div><p className="eyebrow">Operating model intelligence</p><h1>Tribus y células</h1><p className="subhead">Estructura organizacional declarada, conectada con repositorios, personas, revisiones y señales del agente.</p></div><div className="organization-source"><strong>FUENTE POC</strong><span>Mapeo local reemplazable por HR, Jira o Azure Teams</span></div></div>
    <div className="organization-stats"><article><span>Tribus</span><strong>{declaredOrganization.tribes.length}</strong></article><article><span>Células</span><strong>{cells.length}</strong></article><article><span>Repositorios mapeados</span><strong>{mappedRepositories.size}/{graph.nodes.length}</strong></article><article><span>Personas con trabajo observado</span><strong>{people.people.length}</strong></article><article><span>Dependencias entre tribus</span><strong>{crossTribeEdges.length}</strong></article></div>
    <div className="organization-map">{declaredOrganization.tribes.map((tribe) => {
      const tribeRepositories = new Set(tribe.cells.flatMap((cell) => cell.repositories));
      const tribePeople = people.people.filter((person) => person.repositories.some((repository) => tribeRepositories.has(repository)));
      const tribeHealth = [...tribeRepositories].flatMap((repository) => { const assessment = healthByRepository.get(repository); return assessment ? [assessment.overall_score] : []; });
      const averageHealth = tribeHealth.length ? Math.round(tribeHealth.reduce((sum, score) => sum + score, 0) / tribeHealth.length) : null;
      return <section className="tribe-panel" key={tribe.id}><header className="tribe-header"><div><span className="organization-kind">TRIBU</span><h2>{tribe.name}</h2><p>{tribe.purpose}</p></div><div className="tribe-metrics"><span><strong>{tribe.cells.length}</strong> células</span><span><strong>{tribeRepositories.size}</strong> repos</span><span><strong>{tribePeople.length}</strong> personas</span><span><strong>{averageHealth ?? "—"}</strong> salud</span></div></header><div className="cell-grid">{tribe.cells.map((cell) => {
        const metrics = cellMetrics(cell);
        const agentSignal = metrics.blocked ? `${metrics.blocked} cambio${metrics.blocked === 1 ? "" : "s"} bloqueado${metrics.blocked === 1 ? "" : "s"} requiere atención antes del merge.` : metrics.debtRisk ? `${metrics.debtRisk} repositorio${metrics.debtRisk === 1 ? "" : "s"} con deuda alta o crítica.` : "Sin señales bloqueantes vigentes en el trabajo observado.";
        return <article className="cell-card" key={cell.id}><div className="cell-heading"><div><span className="organization-kind">CÉLULA</span><h3>{cell.name}</h3></div><span className={`cell-health ${metrics.averageHealth !== null && metrics.averageHealth < 70 ? "risk" : ""}`}>{metrics.averageHealth ?? "—"}/100</span></div><p>{cell.mission}</p><div className="cell-section"><span>Repositorios</span><div className="cell-repositories">{cell.repositories.map((repository) => { const node = graphNodeByName.get(repository); const assessment = healthByRepository.get(repository); return <div className={`cell-repository ${node ? "indexed" : "missing"}`} key={repository}><i>{node?.language === "TypeScript" ? "TS" : node?.language === "Python" ? "PY" : node?.language === "Java" ? "JV" : node?.language === "C#" ? ".N" : node?.language === "Go" ? "GO" : "?"}</i><span><strong>{repository.replace(/^bp-/, "")}</strong><small>{node?.framework ?? "No indexado"}</small></span><em>{assessment?.grade ?? "—"}</em></div>; })}</div></div><div className="cell-section"><span>Personas y trabajo</span>{metrics.cellPeople.length ? <div className="cell-people">{metrics.cellPeople.map((person) => { const workCount = person.work.filter((work) => cell.repositories.includes(work.repository_name)).length; return <div key={person.id}><span className="person-avatar compact">{person.displayName.split(/\s+/).slice(0, 2).map((part) => part[0]).join("")}</span><span><strong>{person.displayName}</strong><small>{workCount} PR observada{workCount === 1 ? "" : "s"}</small></span></div>; })}</div> : <p className="cell-empty">Sin actividad de personas observada todavía.</p>}</div><div className="cell-agent-signal"><span>SEÑAL CONSOLIDADA DEL AGENTE</span><strong>{agentSignal}</strong><small>{metrics.outgoing.length} dependencia{metrics.outgoing.length === 1 ? "" : "s"} hacia otras células · {metrics.uniqueWork.length} PR evaluada{metrics.uniqueWork.length === 1 ? "" : "s"}</small></div></article>;
      })}</div></section>;
    })}</div>
    <section className="panel organization-relations"><div className="panel-title"><h2>Dependencias que cruzan la organización</h2><span>{organizationEdges.length} relaciones técnicas entre células</span></div>{organizationEdges.length ? <div className="organization-edge-list">{organizationEdges.map((edge) => <div key={`${edge.id}:${edge.proposed}`}><span>{edge.sourceCell.name}</span><strong>{edge.source_repository_name.replace(/^bp-/, "")}</strong><i>→</i><strong>{edge.target_repository_name.replace(/^bp-/, "")}</strong><span>{edge.targetCell.name}</span>{edge.proposed ? <em>PR PROPUESTA</em> : <em className="confirmed">MAIN</em>}</div>)}</div> : <p className="organization-empty">El agente aún no ha detectado dependencias entre células declaradas.</p>}</section>
  </div>;
}

function PeopleView({ snapshot }: { snapshot: PeopleSnapshot }) {
  const [selectedId, setSelectedId] = useState("");
  const selected = snapshot.people.find((person) => person.id === selectedId) ?? snapshot.people[0];
  return <div className="content people-view">
    <div className="page-heading"><div><p className="eyebrow">People-to-work intelligence</p><h1>People</h1><p className="subhead">Azure DevOps identities connected to their pull requests, repositories and Gravity review outcomes.</p></div><div className="last-updated">{snapshot.generatedAt ? `Updated ${new Date(snapshot.generatedAt).toLocaleTimeString()}` : "Waiting for work data"}</div></div>
    <div className="people-layout">
      <section className="panel people-list"><div className="panel-title"><h2>Contributors</h2><span>{snapshot.people.length} detected</span></div>{snapshot.people.length ? snapshot.people.map((person) => <button className={`person-row ${selected?.id === person.id ? "selected" : ""}`} onClick={() => setSelectedId(person.id)} key={person.id}><span className="person-avatar">{person.displayName.split(/\s+/).slice(0, 2).map((part) => part[0]).join("")}</span><span><strong>{person.displayName}</strong><small>{person.uniqueName ?? "Azure DevOps identity"}</small></span><span className="person-count">{person.totals.pullRequests} PR</span></button>) : <div className="scope-empty">No Azure DevOps authors stored yet</div>}</section>
      <section className="panel person-work">{selected ? <><div className="person-hero"><span className="person-avatar large">{selected.displayName.split(/\s+/).slice(0, 2).map((part) => part[0]).join("")}</span><div><span className="status running">AGENT-ASSESSED CONTRIBUTOR</span><h2>{selected.displayName}</h2><p>{selected.uniqueName}</p></div></div><div className="people-stats"><div><span>Pull requests</span><strong>{selected.totals.pullRequests}</strong></div><div><span>Git commits</span><strong>{selected.totals.commits}</strong></div><div><span>Lines added</span><strong className="added-text">+{selected.totals.linesAdded}</strong></div><div><span>Lines deleted</span><strong className="bad-text">−{selected.totals.linesDeleted}</strong></div></div><div className="person-relations"><div className="section-label">Work relationships <span>{selected.repositories.join(" · ")}</span></div>{selected.work.map((work) => { const files = work.contribution ? JSON.parse(work.contribution.changed_files_json) as string[] : []; const keyWork = work.contribution?.key_work_json ? JSON.parse(work.contribution.key_work_json) as string[] : []; return <article className="work-relation" key={`${work.id}:${work.role}`}><div className="relation-line"><span className="relation-person">{selected.displayName.split(" ")[0]}</span><i>{work.role === "pull-request-author" ? "opened" : "contributed to"}</i><strong>PR #{work.pull_request_id}</strong><i>in</i><code>{work.repository_name}</code><span className={`status ${work.result === "BLOCK" ? "block" : work.result === "WARNING" ? "warning" : "pass"}`}>{work.result ?? work.state}</span></div><h3>{work.title}</h3><PersonWorkQuality work={work} />{work.contribution?.assessment ? <div className="agent-assessment"><div className="assessment-head"><span>Agent-assessed contribution</span><strong>{work.contribution.agent_contribution_percent}%</strong><em>{work.contribution.significance} significance · {work.contribution.contribution_type}</em></div><div className="contribution-gauge"><span style={{ width: `${work.contribution.agent_contribution_percent ?? 0}%` }} /></div><p>{work.contribution.assessment}</p>{keyWork.length ? <ul>{keyWork.map((item) => <li key={item}>{item}</li>)}</ul> : null}{work.contribution.ownership_impact && <div className="ownership-impact"><strong>Ownership & risk</strong>{work.contribution.ownership_impact}</div>}</div> : <div className="metrics-pending">The agent is semantically assessing this contributor&apos;s work on the exact diff…</div>}<div className="contribution-evidence"><span>Supporting Git evidence</span><strong>{work.contribution?.commits ?? 0} commit{work.contribution?.commits === 1 ? "" : "s"}</strong><strong>{work.contribution?.files_changed ?? 0} file{work.contribution?.files_changed === 1 ? "" : "s"}</strong><em className="added-text">+{work.contribution?.lines_added ?? 0}</em><em className="bad-text">−{work.contribution?.lines_deleted ?? 0}</em></div><p>{work.summary ?? "Gravity is regenerating the descriptive review summary for this SHA."}</p>{files.length ? <div className="changed-files"><span>Files changed</span>{files.map((file) => <code key={file}>{file}</code>)}</div> : null}<small>SHA {work.commit_sha.slice(0, 8)} · observed {new Date(work.queued_at).toLocaleString()}</small></article>; })}</div></> : <div className="empty-review"><div className="empty-icon">◎</div><h2>No people relationships yet</h2><p>When Azure pull requests are observed, their authors and work will appear here.</p></div>}</section>
    </div>
  </div>;
}

function AgentPanel({ localStatus, localRuns, repositoryCount, pullRequestCount }: { localStatus: LocalStatus | null; localRuns: LocalRun[]; repositoryCount: number; pullRequestCount: number }) {
  const online = Boolean(localStatus?.worker.online && localStatus?.poller.online);
  return <aside className="panel agent-panel"><div className="agent-head"><div className="agent-head-top"><div className="agent-symbol">✦</div><span className={`status ${online ? "running" : "block"}`}>{online ? "LOCAL" : "OFFLINE"}</span></div><h2>Cross Review Agent</h2><p>Polls Azure, then runs Git and Copilot CLI directly on your Mac.</p><div className="agent-status"><i className={`live-dot ${online ? "" : "offline"}`} />{online ? "Azure connected · every 3 minutes" : "Run npm run dev:local"}</div></div><div className="run-summary"><small>Live Azure snapshot</small><strong>{repositoryCount} <span>repositories · {pullRequestCount} active PRs</span></strong></div><div className="panel-title"><h2>Repository executions</h2><span>SQLite local</span></div><div className="execution-list">{localRuns.length ? localRuns.slice(0, 3).map((run) => <Execution key={run.id} run={run} />) : <div className="execution"><div className="execution-top"><span>No executions for this repository</span></div><time>Waiting for a branch or pull request SHA</time></div>}</div></aside>;
}

function Execution({ run }: { run: LocalRun }) { const badge = runBadge(run); return <div className="execution"><div className="execution-top"><span>{run.pull_request_id ? `PR #${run.pull_request_id}` : run.repository_name}</span><span className={`status ${badge.className}`}>{badge.label}</span></div><time>{run.commit_sha.slice(0, 8)} · {new Date(run.queued_at).toLocaleTimeString()}</time></div>; }

type VisualGraphNode = GraphNode & { external?: boolean };
type VisualGraphEdge = GraphEdge & { proposed: boolean };
const technologyCode = (node: VisualGraphNode) => node.external ? "?" : node.language === "TypeScript" ? "TS" : node.language === "JavaScript" ? "JS" : node.language === "Python" ? "PY" : node.language === "Java" ? "JV" : node.language === "C#" ? ".N" : node.language === "Go" ? "GO" : node.language?.slice(0, 2).toUpperCase() ?? "?";
const technologyClass = (node: VisualGraphNode) => {
  if (node.external) return "tech-external";
  if (node.language === "C#") return "tech-dotnet";
  return `tech-${(node.language ?? "unknown").toLowerCase().replace(/[^a-z0-9]+/g, "-")}`;
};

function graphNameHash(name: string): number {
  let value = 0;
  for (const character of name) value = (value * 31 + character.charCodeAt(0)) >>> 0;
  return value;
}

function topologyLayout(nodes: VisualGraphNode[], edges: VisualGraphEdge[]): Record<string, { x: number; y: number }> {
  const ordered = [...nodes].sort((left, right) => left.repository_name.localeCompare(right.repository_name));
  const points = Object.fromEntries(ordered.map((node, index) => {
    const angle = (Math.PI * 2 * index / Math.max(ordered.length, 1)) + (graphNameHash(node.repository_name) % 17) / 50;
    const radius = 34 + (graphNameHash(node.repository_name) % 7);
    return [node.repository_name, { x: 50 + Math.cos(angle) * radius, y: 50 + Math.sin(angle) * radius }];
  })) as Record<string, { x: number; y: number }>;

  for (let iteration = 0; iteration < 320; iteration += 1) {
    const forces = Object.fromEntries(ordered.map((node) => [node.repository_name, { x: 0, y: 0 }])) as Record<string, { x: number; y: number }>;
    for (let leftIndex = 0; leftIndex < ordered.length; leftIndex += 1) for (let rightIndex = leftIndex + 1; rightIndex < ordered.length; rightIndex += 1) {
      const left = points[ordered[leftIndex].repository_name];
      const right = points[ordered[rightIndex].repository_name];
      let dx = left.x - right.x;
      let dy = left.y - right.y;
      let distance = Math.hypot(dx, dy);
      if (distance < .1) { dx = .1; dy = .1; distance = .15; }
      const repulsion = 190 / (distance * distance) + (distance < 22 ? (22 - distance) * .24 : 0);
      const forceX = dx / distance * repulsion;
      const forceY = dy / distance * repulsion;
      forces[ordered[leftIndex].repository_name].x += forceX;
      forces[ordered[leftIndex].repository_name].y += forceY;
      forces[ordered[rightIndex].repository_name].x -= forceX;
      forces[ordered[rightIndex].repository_name].y -= forceY;

      const overlapX = 19 - Math.abs(dx);
      const overlapY = 12 - Math.abs(dy);
      if (overlapX > 0 && overlapY > 0) {
        const horizontalDirection = dx >= 0 ? 1 : -1;
        const verticalDirection = dy >= 0 ? 1 : -1;
        if (overlapX / 19 < overlapY / 12) {
          forces[ordered[leftIndex].repository_name].x += horizontalDirection * overlapX * .18;
          forces[ordered[rightIndex].repository_name].x -= horizontalDirection * overlapX * .18;
        } else {
          forces[ordered[leftIndex].repository_name].y += verticalDirection * overlapY * .24;
          forces[ordered[rightIndex].repository_name].y -= verticalDirection * overlapY * .24;
        }
      }
    }
    for (const edge of edges) {
      const source = points[edge.source_repository_name];
      const target = points[edge.target_repository_name];
      if (!source || !target) continue;
      const dx = target.x - source.x;
      const dy = target.y - source.y;
      const distance = Math.max(Math.hypot(dx, dy), .1);
      const attraction = (distance - 32) * .024;
      const forceX = dx / distance * attraction;
      const forceY = dy / distance * attraction;
      forces[edge.source_repository_name].x += forceX;
      forces[edge.source_repository_name].y += forceY;
      forces[edge.target_repository_name].x -= forceX;
      forces[edge.target_repository_name].y -= forceY;
    }
    const temperature = .3 * (1 - iteration / 350) + .03;
    for (const node of ordered) {
      const point = points[node.repository_name];
      const force = forces[node.repository_name];
      force.x += (50 - point.x) * .0025;
      force.y += (50 - point.y) * .0025;
      point.x = Math.max(12, Math.min(88, point.x + force.x * temperature));
      point.y = Math.max(10, Math.min(90, point.y + force.y * temperature));
    }
  }
  return points;
}

function GraphView({ graph }: { graph: GraphSnapshot }) {
  const [selectedName, setSelectedName] = useState("");
  const [manualPositions, setManualPositions] = useState<Record<string, { x: number; y: number }>>({});
  const [layoutLoaded, setLayoutLoaded] = useState(false);
  const [draggingName, setDraggingName] = useState("");
  const canvasRef = useRef<HTMLDivElement>(null);
  const dragRef = useRef<{ name: string; pointerId: number; startX: number; startY: number; moved: boolean } | null>(null);
  const suppressClickRef = useRef(false);
  const layoutStorageKey = `gravity:graph-layout:${graph.nodes[0]?.project ?? "default"}`;

  useEffect(() => {
    const frame = window.requestAnimationFrame(() => {
      try {
        const stored = window.localStorage.getItem(layoutStorageKey);
        setManualPositions(stored ? JSON.parse(stored) as Record<string, { x: number; y: number }> : {});
      } catch {
        setManualPositions({});
      }
      setLayoutLoaded(true);
    });
    return () => window.cancelAnimationFrame(frame);
  }, [layoutStorageKey]);

  useEffect(() => {
    if (!layoutLoaded) return;
    window.localStorage.setItem(layoutStorageKey, JSON.stringify(manualPositions));
  }, [layoutLoaded, layoutStorageKey, manualPositions]);

  const proposedEdges = (graph.proposedEdges ?? []).filter((proposed) => !graph.edges.some((confirmed) => confirmed.source_repository_name === proposed.source_repository_name && confirmed.target_repository_name === proposed.target_repository_name));
  const edges: VisualGraphEdge[] = [...graph.edges.map((edge) => ({ ...edge, proposed: false })), ...proposedEdges.map((edge) => ({ ...edge, proposed: true }))];
  const externalNames = [...new Set(edges.flatMap((edge) => [edge.source_repository_name, edge.target_repository_name]).filter((name) => !graph.nodes.some((node) => node.repository_name === name)))];
  const visualNodes: VisualGraphNode[] = [...graph.nodes, ...externalNames.map((name) => ({ repository_id: `external:${name}`, project: "external", repository_name: name, branch: "unconfirmed", commit_sha: "", updated_at: graph.generatedAt, external: true }))];
  const automaticPositions = topologyLayout(visualNodes, edges);
  const positions = { ...automaticPositions, ...manualPositions };
  const selected = visualNodes.find((node) => node.repository_name === selectedName) ?? [...visualNodes].sort((left, right) => edges.filter((edge) => edge.source_repository_name === right.repository_name || edge.target_repository_name === right.repository_name).length - edges.filter((edge) => edge.source_repository_name === left.repository_name || edge.target_repository_name === left.repository_name).length)[0];
  const outbound = selected ? edges.filter((edge) => edge.source_repository_name === selected.repository_name) : [];
  const inbound = selected ? edges.filter((edge) => edge.target_repository_name === selected.repository_name) : [];
  const highlightedNames = new Set(selectedName ? [selectedName, ...outbound.map((edge) => edge.target_repository_name), ...inbound.map((edge) => edge.source_repository_name)] : []);

  const startDragging = (event: ReactPointerEvent<HTMLButtonElement>, name: string) => {
    if (event.pointerType === "mouse" && event.button !== 0) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    dragRef.current = { name, pointerId: event.pointerId, startX: event.clientX, startY: event.clientY, moved: false };
    setDraggingName(name);
  };
  const moveDraggingNode = (event: ReactPointerEvent<HTMLButtonElement>) => {
    const drag = dragRef.current;
    const canvas = canvasRef.current;
    if (!drag || drag.pointerId !== event.pointerId || !canvas) return;
    if (Math.hypot(event.clientX - drag.startX, event.clientY - drag.startY) > 3) drag.moved = true;
    if (!drag.moved) return;
    event.preventDefault();
    const bounds = canvas.getBoundingClientRect();
    const nodeBounds = event.currentTarget.getBoundingClientRect();
    const horizontalInset = Math.min(25, ((nodeBounds.width / 2 + 8) / bounds.width) * 100);
    const verticalInset = Math.min(18, ((nodeBounds.height / 2 + 8) / bounds.height) * 100);
    const x = Math.max(horizontalInset, Math.min(100 - horizontalInset, ((event.clientX - bounds.left) / bounds.width) * 100));
    const y = Math.max(verticalInset, Math.min(100 - verticalInset, ((event.clientY - bounds.top) / bounds.height) * 100));
    setManualPositions((current) => ({ ...current, [drag.name]: { x, y } }));
  };
  const stopDragging = (event: ReactPointerEvent<HTMLButtonElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    suppressClickRef.current = drag.moved;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
    dragRef.current = null;
    setDraggingName("");
  };
  const resetLayout = () => {
    setManualPositions({});
    window.localStorage.removeItem(layoutStorageKey);
  };

  return <div className="content graph-view">
    <div className="page-heading"><div><p className="eyebrow">Inteligencia confirmada desde main</p><h1>Grafo de repositorios</h1><p className="subhead">La posición se calcula exclusivamente desde las dependencias detectadas; no hay agrupaciones manuales.</p></div><div className="last-updated">{graph.generatedAt ? `Actualizado ${new Date(graph.generatedAt).toLocaleTimeString()}` : "Esperando indexación"}</div></div>
    <div className="graph-stats"><span><strong>{graph.nodes.length}</strong> repositorios</span><span><strong>{graph.edges.length}</strong> conexiones confirmadas</span><span className="proposed"><strong>{proposedEdges.length}</strong> propuestas en PR</span><span className="legend confirmed">Confirmada</span><span className="legend proposed">Propuesta</span></div>
    <div className="graph-layout">
      <section className="panel graph-panel" aria-label="Grafo de dependencias entre repositorios">
        <div className="panel-title"><h2>Lienzo interactivo</h2><div className="graph-panel-actions"><span>Arrastra cualquier repositorio para moverlo</span><button type="button" className="graph-reset" onClick={resetLayout} disabled={!Object.keys(manualPositions).length}>Restaurar distribución</button></div></div>
        {visualNodes.length ? <div className={`graph-canvas ${draggingName ? "is-dragging" : ""}`} ref={canvasRef}>
          <svg viewBox="0 0 100 100" aria-hidden="true"><defs><marker id="graph-arrow" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="4" markerHeight="4" orient="auto-start-reverse"><path d="M 0 0 L 8 4 L 0 8 z" /></marker></defs>{edges.map((edge) => {
            const source = positions[edge.source_repository_name];
            const target = positions[edge.target_repository_name];
            if (!source || !target) return null;
            const selectedEdge = selectedName && (edge.source_repository_name === selectedName || edge.target_repository_name === selectedName);
            const mutedEdge = selectedName && !selectedEdge;
            const bend = Math.abs(source.y - target.y) < 8 ? -7 : (source.y + target.y) / 2 < 50 ? -3 : 3;
            const controlX = (source.x + target.x) / 2;
            const controlY = (source.y + target.y) / 2 + bend;
            return <path key={`${edge.id}:${edge.proposed}`} className={`${edge.proposed ? "proposed" : "confirmed"} ${selectedEdge ? "selected" : ""} ${mutedEdge ? "muted" : ""}`} d={`M ${source.x} ${source.y} Q ${controlX} ${controlY} ${target.x} ${target.y}`} markerEnd="url(#graph-arrow)" />;
          })}</svg>
          {visualNodes.map((node) => { const point = positions[node.repository_name]; const degree = edges.filter((edge) => edge.source_repository_name === node.repository_name || edge.target_repository_name === node.repository_name).length; return <button aria-label={`Mover o seleccionar ${node.repository_name}`} className={`graph-node ${technologyClass(node)} ${node.external ? "external" : ""} ${selectedName === node.repository_name ? "selected" : ""} ${selectedName && !highlightedNames.has(node.repository_name) ? "dimmed" : ""} ${draggingName === node.repository_name ? "dragging" : ""}`} style={{ left: `${point.x}%`, top: `${point.y}%` }} onPointerDown={(event) => startDragging(event, node.repository_name)} onPointerMove={moveDraggingNode} onPointerUp={stopDragging} onPointerCancel={stopDragging} onClick={() => { if (suppressClickRef.current) { suppressClickRef.current = false; return; } setSelectedName((current) => current === node.repository_name ? "" : node.repository_name); }} key={node.repository_id}><i>{technologyCode(node)}</i><span>{node.repository_name.replace(/^bp-/, "")}</span><small>{node.external ? "Target no confirmado" : `${node.framework ?? node.language ?? "Tecnología pendiente"} · ${degree} conexión${degree === 1 ? "" : "es"}`}</small></button>; })}
        </div> : <div className="graph-empty"><div className="empty-icon">⌘</div><h2>Aún no hay grafo indexado</h2><p>El worker llenará esta vista al inspeccionar los SHA confirmados de main.</p></div>}
      </section>
      <aside className="panel graph-inspector">
        <div className="panel-title"><h2>Evidencia del repositorio</h2><span>{selected?.external ? "sin confirmar" : "main confirmado"}</span></div>
        {selected ? <div className="graph-inspector-body"><div className="graph-repository-summary"><div className="technology-heading"><span className={`technology-mark ${technologyClass(selected)}`}>{technologyCode(selected)}</span><div><span className="status running">{selected.external ? "TARGET EXTERNO" : selected.language ?? "TECNOLOGÍA PENDIENTE"}</span><h2>{selected.repository_name}</h2></div></div><p>{selected.external ? "Este target aparece en código, pero no existe como repositorio indexado." : <><strong>{selected.framework ?? selected.language}</strong> · <code>{selected.branch}</code> · <code>{selected.commit_sha.slice(0, 8)}</code></>}</p></div><div className="graph-direction"><h3>Consume</h3>{outbound.length ? outbound.map((edge) => <div className={`graph-edge-card ${edge.proposed ? "proposed" : ""}`} key={`${edge.id}:out`}><strong>→ {edge.target_repository_name}</strong>{edge.proposed && <span className="edge-state">PR #{edge.pull_request_id} · PROPUESTA</span>}<code>{edge.evidence_path}</code><p>{edge.evidence_text}</p></div>) : <span>No hay rutas Front Door salientes.</span>}</div><div className="graph-direction"><h3>Es consumido por</h3>{inbound.length ? inbound.map((edge) => <div className={`graph-edge-card inbound ${edge.proposed ? "proposed" : ""}`} key={`${edge.id}:in`}><strong>← {edge.source_repository_name}</strong>{edge.proposed && <span className="edge-state">PR #{edge.pull_request_id} · PROPUESTA</span>}<code>{edge.evidence_path}</code></div>) : <span>No hay rutas entrantes confirmadas.</span>}</div></div> : <div className="graph-inspector-body"><p>Esperando datos del grafo.</p></div>}
      </aside>
    </div>
  </div>;
}

function AgentsView({ localStatus, localRuns, repositories }: { localStatus: LocalStatus | null; localRuns: LocalRun[]; repositories: RepositorySnapshot[] }) {
  return <div className="content agents-view"><div className="page-heading"><div><p className="eyebrow">Local agent operations</p><h1>Agents</h1><p className="subhead">The Azure poller, worker and every command run on this computer.</p></div><div className="last-updated">{localStatus?.poller.online ? `Poller PID ${localStatus.poller.pid}` : "Poller offline"}</div></div><div className="agent-overview"><section className="panel agent-hero"><div className="agent-symbol">✦</div><h2>Cross Review Agent</h2><p>Queries Azure DevOps every three minutes, checks out exact SHAs, invokes Copilot CLI in read-only mode and stores evidence in local SQLite.</p><button className="run-button" disabled>{localStatus?.poller.online ? "Polling every 3 minutes" : "Start local runtime"}</button></section><section className="panel stat-panel"><h3>Local runtime</h3><div className="stat-grid"><div><span>Repositories</span><strong>{repositories.length}</strong></div><div><span>Poller</span><strong>{localStatus?.poller.online ? "ON" : "OFF"}</strong></div><div><span>Worker</span><strong>{localStatus?.worker.online ? "ON" : "OFF"}</strong></div><div><span>Copilot CLI</span><strong>{localStatus?.versions.copilot ? "READY" : "—"}</strong></div></div></section></div><section className="panel full-panel"><div className="panel-title"><h2>All local executions</h2><span>Every result is tied to its reviewed SHA</span></div><div className="table-row head"><span>Review run</span><span>Repository</span><span>Commit SHA</span><span>Result</span></div>{localRuns.length ? localRuns.map((run) => { const badge = runBadge(run); return <div className="table-row" key={run.id}><strong>{run.pull_request_id ? `PR #${run.pull_request_id} · ` : ""}{run.title}</strong><span>{run.repository_name}</span><code>{run.commit_sha.slice(0, 8)}</code><span className={`status ${badge.className}`}>{badge.label}</span></div>; }) : <div className="table-row"><strong>No local executions yet</strong><span>Waiting for Azure polling.</span><code>—</code><span className="status running">READY</span></div>}</section></div>;
}
