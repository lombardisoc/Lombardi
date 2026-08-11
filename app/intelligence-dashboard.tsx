"use client";

import { useMemo, useState } from "react";

type ReviewStatus = "PASS" | "WARNING" | "BLOCK";
type PullRequest = {
  id: number; title: string; author: string; status: ReviewStatus; branch: string; sha: string;
  checks: { label: string; state: "ok" | "warn" | "bad"; text: string }[];
  findings: { kind: "BLOCK" | "WARNING" | "INFO"; title: string; detail: string; path: string }[];
};

const pullRequests: PullRequest[] = [
  { id: 142, title: "Add payment validation", author: "María Torres", status: "BLOCK", branch: "feature/BP-123-payment-validation", sha: "8ac821f", checks: [{ label: "Build", state: "ok", text: "Passed" }, { label: "Tests", state: "ok", text: "128 passed" }, { label: "Local Review", state: "warn", text: "2 findings" }, { label: "Cross Review", state: "bad", text: "1 blocker" }], findings: [{ kind: "BLOCK", title: "PaymentCreated contract is incompatible with fraud-service", detail: "The new required paymentMethod field is absent from the current consumer schema. Publish a versioned event or provide a safe default.", path: "events/payment-created.ts" }, { kind: "WARNING", title: "Missing integration test for rejected payment", detail: "The validation path is covered locally, but the downstream fraud decision is not asserted end-to-end.", path: "payment-validation.spec.ts" }, { kind: "INFO", title: "Related dependency found", detail: "fraud-service consumes this event from its main graph version 61.", path: "fraud-service / consumers" }] },
  { id: 139, title: "Update payment events", author: "Andrés Mena", status: "PASS", branch: "chore/payment-events-v2", sha: "2f91ac4", checks: [{ label: "Build", state: "ok", text: "Passed" }, { label: "Tests", state: "ok", text: "116 passed" }, { label: "Local Review", state: "ok", text: "Clean" }, { label: "Cross Review", state: "ok", text: "Compatible" }], findings: [{ kind: "INFO", title: "All impacted consumers are compatible", detail: "Three dependent repositories were evaluated against the proposed graph.", path: "cross-repository" }] },
  { id: 135, title: "Fraud integration", author: "Sofía Vega", status: "WARNING", branch: "feature/fraud-adapter", sha: "1d42b6e", checks: [{ label: "Build", state: "ok", text: "Passed" }, { label: "Tests", state: "warn", text: "1 skipped" }, { label: "Local Review", state: "warn", text: "1 finding" }, { label: "Cross Review", state: "ok", text: "Compatible" }], findings: [{ kind: "WARNING", title: "Retry policy is not covered", detail: "Add an integration test for the third-party timeout retry path before merge.", path: "fraud.adapter.spec.ts" }] },
];

const statusClass = (status: string) => status.toLowerCase();

export function IntelligenceDashboard() {
  const [view, setView] = useState<"work" | "agents">("work");
  const [selectedId, setSelectedId] = useState(142);
  const [repository, setRepository] = useState("payments-api");
  const selected = useMemo(() => pullRequests.find((pr) => pr.id === selectedId) ?? pullRequests[0], [selectedId]);

  return <div className="app-shell">
    <aside className="sidebar">
      <div className="brand"><span className="brand-mark" /><span>gravity</span></div>
      <div className="workspace">Software Intelligence</div>
      <nav className="nav" aria-label="Main navigation">
        <button className={`nav-button ${view === "agents" ? "active" : ""}`} onClick={() => setView("agents")}><span className="nav-icon">✦</span><span>Agents</span></button>
        <button className={`nav-button ${view === "work" ? "active" : ""}`} onClick={() => setView("work")}><span className="nav-icon">▣</span><span>My Work</span></button>
      </nav>
      <div className="sidebar-bottom"><div className="profile"><div className="avatar">WY</div><div><strong>Washington Y.</strong><span>Engineering</span></div></div></div>
    </aside>
    <main className="main">
      <header className="topbar"><div className="crumb"><strong>Gravity</strong> <span>/</span> Software Intelligence</div><div className="top-meta"><span><i className="live-dot" />All systems operational</span><button className="help" aria-label="Help">?</button></div></header>
      {view === "work" ? <WorkView repository={repository} setRepository={setRepository} selected={selected} selectedId={selectedId} setSelectedId={setSelectedId} /> : <AgentsView />}
    </main>
  </div>;
}

function WorkView({ repository, setRepository, selected, selectedId, setSelectedId }: { repository: string; setRepository: (value: string) => void; selected: PullRequest; selectedId: number; setSelectedId: (value: number) => void }) {
  return <div className="content">
    <div className="page-heading"><div><p className="eyebrow">Engineering workspace</p><h1>My Work</h1><p className="subhead">Review active pull requests with repository-aware intelligence.</p></div><div className="last-updated">Graph synced 2 minutes ago</div></div>
    <div className="workspace-grid">
      <section className="panel" aria-label="Repository pull requests">
        <div className="panel-title"><h2>Scope</h2><span>Connected</span></div>
        <div className="selector-stack">
          <label className="field-label">Provider<div className="select-wrap"><select aria-label="Provider"><option>Azure DevOps</option><option disabled>GitHub · coming soon</option></select></div></label>
          <label className="field-label">Project<div className="select-wrap"><select aria-label="Project"><option>lombardi-platform</option></select></div></label>
          <label className="field-label">Repository<div className="select-wrap"><select value={repository} onChange={(event) => setRepository(event.target.value)} aria-label="Repository"><option>payments-api</option><option>fraud-service</option><option>merchant-portal</option></select></div></label>
        </div>
        <div className="section-label">Open pull requests <span>3 active</span></div>
        <div className="pr-list">{pullRequests.map((pr) => <button key={pr.id} onClick={() => setSelectedId(pr.id)} className={`pr-row ${selectedId === pr.id ? "selected" : ""}`}><div><div className="pr-num">#{pr.id}</div><div className="pr-name">{pr.title}</div><div className="pr-author">{pr.author}</div></div><span className={`status ${statusClass(pr.status)}`}>{pr.status}</span></button>)}</div>
        <button className="all-prs">View all pull requests →</button>
      </section>
      <ReviewPanel pr={selected} repository={repository} />
      <AgentPanel />
    </div>
  </div>;
}

function ReviewPanel({ pr, repository }: { pr: PullRequest; repository: string }) {
  return <section className="panel" aria-label={`Review for pull request ${pr.id}`}>
    <div className="review-header"><div className="review-id"><span>PR #{pr.id} · {repository}</span><span className={`status ${statusClass(pr.status)}`}>{pr.status}</span></div><h2 className="review-title">{pr.title}</h2><div className="review-meta"><span><strong>Branch:</strong>{pr.branch}</span><span><strong>Latest SHA:</strong><code>{pr.sha}</code></span><span><strong>Review:</strong> just now</span></div></div>
    <div className="signal-row">{pr.checks.map((check) => <div className="signal" key={check.label}><div className="signal-name">{check.label}</div><div className="signal-value"><i className={check.state}>{check.state === "ok" ? "✓" : check.state === "warn" ? "⚠" : "×"}</i>{check.text}</div></div>)}</div>
    <div className="finding-area"><div className="finding-title"><h3>Gravity findings</h3><span>{pr.findings.length} evidence-backed signals</span></div><div className="finding-list">{pr.findings.map((finding) => <article className={`finding ${finding.kind.toLowerCase() === "info" ? "pass" : finding.kind.toLowerCase()}`} key={finding.title}><div className="finding-top"><span className={`status ${finding.kind.toLowerCase() === "info" ? "pass" : finding.kind.toLowerCase()}`}>{finding.kind}</span><span className="finding-label">Cross Review Agent</span><code className="finding-path">{finding.path}</code></div><h4>{finding.title}</h4><p>{finding.detail}</p></article>)}</div><div className="review-footer"><span className="sha">Reviewed at {pr.sha} · proposed graph only</span><button className="view-all">Open full review →</button></div></div>
  </section>;
}

function AgentPanel() { return <aside className="panel agent-panel"><div className="agent-head"><div className="agent-head-top"><div className="agent-symbol">✦</div><span className="status running">ACTIVE</span></div><h2>Cross Review Agent</h2><p>Finds contract breaks and hidden dependencies across your codebase.</p><div className="agent-status"><i className="live-dot" />Ready for the next PR event</div></div><div className="run-summary"><small>Review coverage</small><strong>92% <span>of active PRs</span></strong></div><div className="panel-title"><h2>Recent executions</h2><span>Last 24h</span></div><div className="execution-list"><Execution name="PR #142" status="BLOCK" time="just now · 2m 14s" /><Execution name="PR #139" status="PASS" time="18 min ago · 1m 46s" /><Execution name="PR #135" status="WARNING" time="1h ago · 2m 08s" /></div></aside>; }
function Execution({ name, status, time }: { name: string; status: ReviewStatus; time: string }) { return <div className="execution"><div className="execution-top"><span>{name}</span><span className={`status ${statusClass(status)}`}>{status}</span></div><time>{time}</time></div>; }

function AgentsView() { return <div className="content agents-view"><div className="page-heading"><div><p className="eyebrow">Agent operations</p><h1>Agents</h1><p className="subhead">Autonomous reviewers grounded in the confirmed code graph.</p></div><div className="last-updated">1 agent available</div></div><div className="agent-overview"><section className="panel agent-hero"><div className="agent-symbol">✦</div><h2>Cross Review Agent</h2><p>Evaluates each pull request at its exact commit SHA. It continues through failures to return local, cross-repository and policy findings in one review.</p><button className="run-button">Run demo review →</button></section><section className="panel stat-panel"><h3>Last 7 days</h3><div className="stat-grid"><div><span>Reviews completed</span><strong>47</strong></div><div><span>Blocking findings</span><strong>6</strong></div><div><span>Median review time</span><strong>2m 11s</strong></div><div><span>Graph versions</span><strong>18</strong></div></div></section></div><section className="panel full-panel"><div className="panel-title"><h2>Recent executions</h2><span>All results are tied to their reviewed SHA</span></div><div className="table-row head"><span>Review run</span><span>Repository</span><span>Commit SHA</span><span>Result</span></div><div className="table-row"><strong>PR #142 · Add payment validation</strong><span>payments-api</span><code>8ac821f</code><span className="status block">BLOCK</span></div><div className="table-row"><strong>PR #139 · Update payment events</strong><span>payments-api</span><code>2f91ac4</code><span className="status pass">PASS</span></div><div className="table-row"><strong>PR #135 · Fraud integration</strong><span>fraud-service</span><code>1d42b6e</code><span className="status warning">WARNING</span></div></section></div>; }
