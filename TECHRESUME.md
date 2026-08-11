# Security Remediation POC - Technical Readiness Report

**Repository:** `lombardisoc/Lombardi`

**Local branch:** `develop`

**Target branches:** `main` (manual entry point) and `develop` (automatic entry point and PR base)

**Audit date:** 2026-08-11

**Readiness verdict:** Conditionally ready to upload. The local implementation passes static and project validation. A real GitHub Actions run is still required after completing the repository configuration in this document.

## 1. Executive summary

The POC implements a GitHub Actions security-remediation pipeline with these properties:

- automatically starts on a push to `develop`;
- can be manually dispatched only from `main`;
- always analyzes and remediates the current `develop` branch;
- performs an initial dependency installation and build before any remediation;
- runs Trivy dependency and configuration/secret scans in parallel;
- sends compact, sanitized dependency/misconfiguration findings and repository context to Anthropic Messages API through a Python agent;
- keeps secret-scanner findings out of the Claude request and requires human revocation/rotation;
- uses constrained Claude tools for repository reads and writes; Git, GitHub APIs, shell execution, and network tools are not available to the model;
- always executes installation, build, tests, and both Trivy rescans after the agent, even when no change is proposed or the agent reports an error;
- reports remaining HIGH/CRITICAL findings and rejects PR publication while any possible secret remains;
- runs SonarQube Cloud or SonarQube Server when configured;
- removes temporary scanner/agent files and rejects changes to protected CI control files;
- creates a **draft** remediation PR to `develop` when all mandatory stages pass; when an agent-proposed remediation fails validation, creates a separate **do-not-merge draft** from `feature/{commit-sha}` containing human recommendations; never merges automatically. PR publication is intentionally non-blocking and its outcome is recorded in the workflow summary.

The implementation is suitable for a controlled POC. It is not yet evidence of a successful end-to-end integration: that requires one real Claude response, artifacts, a valid build/test/rescan, and a draft PR visible in GitHub. A remediation-agent error is recorded but does not suppress the later validation, rescan, Sonar-status, or cleanup stages; it does prevent PR creation and makes the final job fail.

## 2. Implemented files

| File | Responsibility |
|---|---|
| `.github/workflows/security-remediation.yml` | Complete GitHub Actions orchestration |
| `.github/scripts/detect-framework.sh` | Language, framework, package-manager, SDK, and manifest detection |
| `.github/scripts/run-project-command.sh` | Portable install/build/test execution |
| `.github/agent/agent.py` | Findings ingestion, skill loading, context selection, protected-file enforcement, and reporting |
| `.github/agent/anthropic_provider.py` | Anthropic Messages API client and constrained repository tools |
| `.github/agent/prompts.py` | Minimal-remediation instructions and guardrails |
| `.github/skills/generic/SKILL.md` | Local remediation policy and future Skills Registry contract |
| `.gitignore` | Excludes local security reports, temporary agent state, build output, and environment files |
| `README.md` | Concise operational description |
| `TECHRESUME.md` | Configuration, audit, evidence, risks, and runbook |

## 3. Exact execution flow

```text
push(develop) OR workflow_dispatch(main)
                  |
                  v
          Validate trigger policy
                  |
                  v
        Checkout develop without write credentials
                  |
                  v
     Detect language/framework/package manager
                  |
                  v
        Hash and load local SKILL.md files
                  |
                  v
         Setup SDK -> install -> initial build
                  |
        +---------+----------+
        |                    |
        v                    v
 Trivy dependencies   Trivy config + secrets
        |              redact secret matches
        +---------+----------+
                  |
                  v
   Python agent -> Anthropic Messages API + constrained client tools
                  |
          no changes? -> stop cleanly
                  |
                  v
       install -> build -> tests -> Trivy rescans
                  |
                  v
       report HIGH/CRITICAL; reject any secrets
                  |
                  v
       Sonar analysis when fully configured
                  |
                  v
       reject protected CI changes -> cleanup
                  |
                  v
  draft PR: agent/security-remediation-{run_id}
                  |
                  v
               develop
```

## 4. GitHub repository configuration required before upload

The remote is already configured as:

```text
https://github.com/lombardisoc/Lombardi.git
```

Do the following in the GitHub repository before pushing the pipeline commit.

### 4.1 Repository visibility and collaborators

For the POC, a private repository is recommended because scan artifacts and agent summaries describe repository weaknesses. Give `Write` or `Maintain` access only to the people who must review or operate the POC.

### 4.2 GitHub Actions settings

Open **Settings -> Actions -> General**:

1. Under **Actions permissions**, permit the actions used by this workflow. If the organization uses an allowlist, allow:
   - `actions/checkout`
   - `actions/setup-node`
   - `actions/setup-python`
   - `actions/setup-java`
   - `actions/setup-dotnet`
   - `actions/setup-go`
   - `actions/upload-artifact`
   - `actions/download-artifact`
   - `aquasecurity/trivy-action`
   - `SonarSource/sonarqube-scan-action`
   - `peter-evans/create-pull-request`
2. Under **Workflow permissions**, select **Read and write permissions** for the POC.
3. Enable **Allow GitHub Actions to create and approve pull requests**. The workflow creates PRs but does not approve or merge them.

The workflow still narrows permissions per job. Scan/build jobs have `contents: read`; only the final remediation job receives `contents: write` and `pull-requests: write`.

### 4.3 Anthropic authentication

Create a scoped Anthropic API key in an Anthropic Console project dedicated to this POC. Store it at **Settings -> Secrets and variables -> Actions -> Secrets**:

| Secret | Required | Purpose |
|---|---:|---|
| `ANTHROPIC_API_KEY` | Yes | Authenticates only Anthropic Messages API requests |

Store this non-secret optional model selector at **Settings -> Secrets and variables -> Actions -> Variables**:

| Variable | Required | Purpose |
|---|---:|---|
| `ANTHROPIC_MODEL` | No | Defaults to `claude-sonnet-5`; set this only to pin a model enabled for the Anthropic project |

The API key must have no GitHub permissions and must never be printed, committed, or provided to the model. Do not create a custom `GITHUB_TOKEN`; GitHub creates its short-lived token automatically for the final PR operation.

### 4.4 Sonar configuration

Sonar is optional at workflow syntax level so the Trivy/Claude POC can run before Sonar onboarding. It is required to demonstrate the complete requested flow.

#### Option A - SonarQube Cloud

1. Install/authorize the SonarQube Cloud GitHub integration.
2. Import `lombardisoc/Lombardi` as a Sonar project.
3. In **Project -> Administration -> Analysis Method**, disable **Automatic Analysis** because this POC uses CI-based analysis.
4. Generate a project analysis token.
5. Add these GitHub values:

| Type | Name | Value |
|---|---|---|
| Secret | `SONAR_TOKEN` | Project analysis token |
| Variable | `SONAR_PROJECT_KEY` | Key displayed by SonarQube Cloud |
| Variable | `SONAR_ORGANIZATION` | SonarQube Cloud organization key |

Leave `SONAR_HOST_URL` empty for SonarQube Cloud.

#### Option B - SonarQube Server

Ensure the GitHub-hosted runner can reach the server over the network. If the server is private or local-only, use a hardened self-hosted runner instead.

| Type | Name | Value |
|---|---|---|
| Secret | `SONAR_TOKEN` | Project analysis token |
| Variable | `SONAR_PROJECT_KEY` | Server project key |
| Variable | `SONAR_HOST_URL` | Reachable HTTPS server URL |

Leave `SONAR_ORGANIZATION` empty for SonarQube Server.

### 4.5 Optional external Skills Registry

No external registry is required for the POC. Local instructions in `.github/skills/` are always loaded.

Only enable an external registry after it is trusted and controlled:

| Type | Name | Required | Purpose |
|---|---|---:|---|
| Variable | `SKILLS_REGISTRY_URL` | No | HTTPS endpoint returning the skill JSON contract |
| Secret | `SKILLS_REGISTRY_TOKEN` | No | Optional bearer token for the registry |

Expected response:

```json
{
  "skills": [
    {
      "name": "dependency-policy",
      "content": "Markdown remediation instructions"
    }
  ]
}
```

For this POC, keep both values unset. External skills are agent instructions and therefore represent a prompt-injection/control-plane risk unless the registry implements authentication, authorization, version pinning, integrity signatures, review, and audit logging.

### 4.6 Branches and rulesets

Both branches must exist:

- `main`: default branch; contains the workflow so GitHub shows **Run workflow**;
- `develop`: automatic trigger and remediation PR target.

Recommended rules after the first bootstrap push:

**For `main`:**

- require a pull request;
- require at least one approval;
- dismiss stale approvals;
- require conversation resolution;
- block force pushes and deletion;
- restrict direct pushes.

**For `develop`:**

- require a pull request for human and agent changes;
- require at least one human approval;
- require build/test checks already used by the repository;
- require conversation resolution;
- block force pushes and deletion;
- never configure automatic merge for the agent PR.

Do not make the security-remediation workflow itself a required check on `develop` until its first successful run exists and the team has evaluated its execution time and Claude API cost.

## 5. Safe first upload sequence

The current local `main` and `develop` branches start from the same commit, while the POC files are currently uncommitted on `develop`. Configure secrets and Actions settings first, then publish through `develop`.

Review locally:

```bash
git status --short
git diff --check
git diff -- .gitignore README.md
git diff --no-index /dev/null TECHRESUME.md
```

Commit the complete POC on `develop`:

```bash
git switch develop
git add .github .gitignore README.md TECHRESUME.md
git commit -m "ci(security): add automated remediation POC"
git push -u origin develop
```

The push to `develop` starts the first automatic run immediately. After that run is inspected, open a normal PR from `develop` to `main`, review it, and merge it. This places the workflow on the default branch and enables manual dispatch from `main` without bypassing branch protection.

If rules prohibit the first `develop` push, create the branch on GitHub from `main`, push a temporary `codex/security-remediation-poc` branch, and open a PR to `develop` instead.

## 6. How to execute and prove the POC

### Automatic path

Push or merge a commit into `develop`. GitHub starts **Security remediation POC** automatically.

### Manual path

After the workflow exists on `main`:

1. Open **Actions -> Security remediation POC**.
2. Select **Run workflow**.
3. Select branch `main`.
4. Start the run.

Selecting any other branch for manual dispatch intentionally fails the `Validate trigger policy` job. A manual run from `main` still checks out and remediates `develop` so the generated PR has a clean and correct base.

### End-to-end acceptance evidence

Do not declare the integration complete until one real run proves all applicable items:

- `Validate trigger policy` succeeds;
- framework report detects the expected stack;
- initial dependency install and build succeed before scans;
- both Trivy jobs run in parallel and upload JSON artifacts;
- secret `Match` values are absent from uploaded code-scan artifacts;
- Claude authenticates through `ANTHROPIC_API_KEY` and the agent report is uploaded;
- if findings are remediable, changed files are limited and control files are untouched;
- install, build, tests, and both rescans succeed;
- remaining HIGH/CRITICAL findings are summarized in the run and PR, while zero possible secrets are required;
- Sonar produces `.scannerwork/report-task.txt` metadata when configured;
- a draft branch named `agent/security-remediation-<run_id>` is pushed;
- a draft PR targets `develop` with the exact remediation commit message;
- no automatic merge occurs.

If the PR causes other `pull_request` workflows to appear in an approval-required state, approve them manually. GitHub documents this behavior for PRs created with `GITHUB_TOKEN`. A GitHub App token is the recommended future option if those secondary workflows must start without manual approval.

## 7. Audit findings and remediations

| Severity | Finding | Resolution |
|---|---|---|
| High | The GitHub Copilot monthly quota blocked run `#4`, preventing a complete POC validation | Replaced Copilot and the interim OpenAI implementation with Anthropic Messages API using a dedicated `ANTHROPIC_API_KEY` secret |
| Medium | Run `#4` reached the former Copilot remediation agent but GitHub rejected the request because the token owner's monthly quota was exhausted | The active Claude agent writes a structured `anthropic_error` artifact with the failure and current changes, then exits non-zero so no validation or PR can run |
| Medium | Run `#3` completed Copilot remediation, install, build, six tests, and both rescans, but a POC-added zero-HIGH gate prevented the requested draft PR even when upstream findings had no fixed version | Aligned policy with the original requirement: build/tests and secret findings remain blocking; residual HIGH/CRITICAL findings are visible in the step summary, artifacts, and draft PR for human review |
| High | The initial POC commit accidentally tracked three local Python 3.14 `.pyc` files; the GitHub Python 3.12 runner then generated different bytecode under the protected `.github/agent/__pycache__` path | Removed all tracked bytecode, disabled bytecode in both the workflow environment and agent process, and ignored Python cache files; actual Copilot changes in run `#2` were limited to `package.json` and `package-lock.json` |
| High | The first live GitHub run reached both Trivy jobs, but each action failed because its job-local `reports/trivy` directory did not exist | Added explicit output-directory preparation inside both isolated scan jobs and before remediation rescans; enabled development-dependency scanning for dependency coverage |
| High | The former Copilot implementation could have been configured with the same `GITHUB_TOKEN` used for write operations | `ANTHROPIC_API_KEY` is isolated in the agent process and is never used for GitHub writes |
| High | Trivy secret reports could persist the exact detected secret in artifacts or expose its source file to the model | Added deterministic `jq` redaction of every `Match` field, excluded all secret findings/source paths from Claude remediation, and made any remaining secret block the run/PR; these findings require manual revocation/rotation |
| Medium | A model could request arbitrary local commands or Git operations | The active provider exposes only constrained list/read/write function tools; it has no shell, Git, GitHub API, URL, MCP, or network tool |
| Medium | Maven wrapper failures could fall back to system Maven and mask the original failure | Select wrapper or system Maven once, then fail on the real command result |
| Medium | SonarQube Server was always skipped because `SONAR_ORGANIZATION` was mandatory | Split Cloud and Server steps with mutually exclusive, correct configuration conditions |
| Medium | A manual `main` run and automatic `develop` run could execute concurrently against the same source | Unified the concurrency group around the `develop` remediation target |
| Low | Yarn/pnpm projects without build or test scripts could fail unnecessarily | Added package-script detection and clean no-op behavior for missing scripts |
| Low | `Pipfile`, Poetry, and uv projects were reported as generic pip projects | Added detection and install/build/test execution for pipenv, Poetry, and uv lockfiles |
| Informational | Third-party action tags are mutable | All 29 action references are pinned to full 40-character commit SHAs |

## 8. Security controls validated in code

- No workflow is triggered by untrusted fork pull requests.
- Initial build code is executed only from controlled `develop` or from a manual `main` dispatch that checks out `develop`.
- Job permissions default to `contents: read` and are elevated only in the final job.
- The Claude request receives only `ANTHROPIC_API_KEY` in the agent process; it is never used for GitHub writes.
- The model receives only three constrained function tools: list permitted tracked files, read one permitted tracked file, and replace one permitted tracked file.
- Tool validation rejects protected CI paths, temporary paths, path traversal, symlinks, untracked files, `.env*` files, and common private-key extensions.
- The model cannot invoke shell, Git, GitHub APIs, URLs, MCP servers, or arbitrary network tools.
- Raw secret matches are removed before scan data reaches Claude or artifacts.
- Agent input is bounded by finding count, file count, file size, and registry response size.
- Findings are compacted; secret findings and their source paths are never supplied to Claude.
- Path traversal is rejected when building code context.
- Modifications to workflow, agent, scripts, or skills fail the run before PR creation.
- Build/test failures and any possible secret finding prevent PR creation.
- Any possible secret finding prevents automatic PR creation and requires human revocation/rotation.
- Temporary reports, scanner state, and agent home are removed before diff/PR creation.
- PRs are draft-only and never auto-merged.

## 9. Local validation evidence

The following checks passed on 2026-08-11:

| Check | Result |
|---|---|
| Shell syntax for both scripts | Passed (`bash -n`) |
| Python compilation for all agent modules | Passed (`python3 -m py_compile`) |
| Workflow YAML parsing | Passed (Ruby/Psych parser) |
| GitHub Actions semantic lint | Passed (`actionlint` 1.7.12 official release, checksum verified) |
| Action supply-chain pin check | Passed, 29 of 29 `uses:` references use full SHAs |
| Trivy output-path ownership audit | Passed: every Trivy `output:` parent is created inside its writer job |
| Framework detection on Lombardi | Passed: TypeScript / React / Vite (vinext), npm, Node 22 |
| Agent no-findings path | Passed: deterministic `no_findings` report and exit 0 |
| Agent secret-isolation path | Passed: no model call, no secret/path context, `manual_secret_attention` report, and blocking exit |
| Agent bytecode-isolation path | Passed: agent execution creates no `__pycache__` or `.pyc` files |
| Claude repository-tool guardrails | Passed: protected paths are rejected; only tracked non-sensitive files can be read or written |
| Claude tool-use loop | Passed with a simulated protected-file write and no network request |
| ESLint | Passed |
| Project build through the generic runner | Passed |
| Project tests through the generic runner | Passed: 6 tests, 0 failures |
| Git whitespace/error check | Passed (`git diff --check`) |

The first live GitHub Actions execution proved trigger validation, preparation, Trivy installation, vulnerability-database download, and both parallel scan job launches, then exposed missing job-local output directories. Run `#2` proved both corrected Trivy jobs and artifacts, installed Copilot CLI, authenticated the remediation agent, and produced dependency remediation changes; it then exposed Python bytecode as a protected-path false positive. Run `#3` proved the bytecode fix, Copilot remediation, dependency installation, build, all six tests, both rescans, artifact publication, and the security-posture calculation. It stopped only at the POC-added zero-HIGH gate because 11 HIGH findings remained, including two `image-size` findings with no published fixed version. Run `#4` proved the relaxed gate commit reached `develop`, both Trivy jobs remained healthy, and the agent stopped before validation after GitHub rejected Copilot for exhausted monthly quota. The provider is now Claude; an API-key-backed run must prove the final Claude, Sonar, cleanup, and draft-PR path.

The successful tests cover polling deduplication, queued SHA supersession, graph refresh scheduling, polyglot Front Door dependency detection, repository language/framework detection, and server rendering.

Not fully proved end to end, because they require GitHub-hosted infrastructure or configured external credentials:

- the final GitHub Actions path after the remediation gate;
- real Sonar analysis;
- branch push and draft PR creation by `GITHUB_TOKEN`.

Those are mandatory first-run acceptance checks, not assumed successes.

## 10. Residual POC risks and limitations

### Model-driven file changes

Claude can only use the agent's constrained repository client tools. It cannot call package managers or shell commands; dependency installation, build, tests, rescans, and PR creation remain explicit GitHub Actions steps. Tool calls are capped and may only replace existing tracked, non-sensitive files. For production, split model modification, validation, and PR publication into isolated jobs with a signed patch artifact.

### External Skills Registry

An enabled registry controls part of the agent prompt. HTTPS alone does not make its instructions trustworthy. Production must add domain allowlisting, immutable versions, signed content/hash verification, approval workflow, and provenance in the agent report.

### Scanner scope

Trivy filesystem vulnerability scanning focuses on dependencies and supported artifacts. Its `misconfig` and `secret` scanners cover configuration and exposed credentials; they are not a complete source-code SAST engine. Sonar provides complementary static quality/security analysis, but this POC does not replace threat modeling, code review, DAST, container-image scanning, SBOM governance, or penetration testing.

### Sonar quality gate

The workflow submits analysis and stores task metadata, but it does not currently wait for or enforce the remote Sonar Quality Gate. Add a bounded quality-gate wait only after measuring server availability and acceptable CI duration.

### Remediation gate

The hard gates are successful install/build/tests and zero possible secrets. Residual HIGH/CRITICAL and lower-severity dependency or misconfiguration findings are reported in the Actions summary, rescan artifacts, and PR body for mandatory human review. This allows a useful partial remediation when an upstream package has no fixed release while preserving the no-auto-merge boundary. The agent is intentionally instructed not to fabricate a fix when Trivy supplies no safe fixed version.

### Action and tool versions

Full-SHA pinning prevents a tag from silently moving, but pinned code still requires periodic vulnerability review and controlled updates. This is especially important for Trivy's historical action supply-chain incident. Enable Dependabot for GitHub Actions or establish a monthly reviewed update process.

### Automated PR follow-on workflows

GitHub may place `pull_request` workflows caused by a `GITHUB_TOKEN`-created PR into an approval-required state. This avoids recursive/unintended workflows. If automatic secondary CI is mandatory, use a narrowly scoped GitHub App installation token in a future version instead of a long-lived broad PAT.

## 11. Operational troubleshooting

| Symptom | Likely cause | Action |
|---|---|---|
| Manual run fails immediately | A branch other than `main` was selected | Dispatch from `main` |
| Checkout of `develop` fails | Remote `develop` does not exist | Push/create `develop` before running |
| Claude authentication fails | `ANTHROPIC_API_KEY` is absent, invalid, revoked, or unavailable to the Actions run | Create/rotate the key in the dedicated Anthropic project and update the Actions secret |
| Claude API request is rejected | Project credits, model access, rate limits, or policy prevents the request | Inspect the Anthropic project usage and error in `remediation-agent-report`; the current default is `claude-sonnet-5`, and `ANTHROPIC_MODEL` can pin another enabled model. Keep the run blocked and do not create a PR |
| PR creation is denied | Actions PR setting or token permissions block it | Enable **Allow GitHub Actions to create and approve pull requests** and review org policy |
| Sonar is recorded as skipped | Required secret/variables are incomplete | Configure the complete Cloud or Server set, not a mixture |
| SonarQube Cloud fails with duplicate analysis | Automatic Analysis remains enabled | Disable it under Sonar project Analysis Method |
| SonarQube Server is unreachable | GitHub-hosted runner cannot access a private endpoint | Use a hardened self-hosted runner or expose a controlled HTTPS endpoint |
| No PR is created | No findings, no safe changes, failed install/build/tests, a possible secret, or protected-file modification | Inspect agent, rescan, and job logs/artifacts |
| PR checks need approval | PR was created with `GITHUB_TOKEN` | Approve the workflow runs manually or plan a GitHub App token architecture |

## 12. Disable and rollback

To stop automatic consumption without deleting evidence:

1. Disable **Security remediation POC** from the GitHub Actions workflow menu; or
2. remove/comment the `push: branches: [develop]` trigger in a reviewed PR while keeping `workflow_dispatch`.

To revoke agent access immediately, delete `ANTHROPIC_API_KEY` from Actions and revoke it in Anthropic Console. To disable optional integrations, delete the Sonar and Skills Registry secrets/variables. Existing open remediation PRs remain drafts and must be closed manually if no longer wanted.

## 13. Recommended production hardening backlog

1. Split agent modification, validation, and PR publication into isolated jobs with a signed patch artifact between trust zones.
2. Run package-manager commands in a network-restricted sandbox with an approved dependency proxy.
3. Replace the PR `GITHUB_TOKEN` with a narrowly scoped GitHub App only if automatic downstream PR checks are required.
4. Enforce the Sonar Quality Gate with a bounded timeout.
5. Sign and version Skills Registry content and record skill hashes in every agent report.
6. Add SARIF upload to GitHub code scanning where licensing and repository policy permit it.
7. Generate an SBOM and retain remediation provenance.
8. Add metrics for findings detected/fixed, remediation success rate, time to draft PR, false-positive rate, PR acceptance rate, and Anthropic/Actions cost.
9. Move production execution to hardened ephemeral or self-hosted runners if internal package/Sonar endpoints are required.
10. Add a recurring, reviewed update process for all pinned actions, Trivy, and supported Claude model versions.

## 14. Primary references

- [Anthropic: Messages API](https://docs.anthropic.com/en/api/messages)
- [Anthropic: Tool use](https://docs.anthropic.com/en/docs/agents-and-tools/tool-use/implement-tool-use)
- [Anthropic: Pricing](https://docs.anthropic.com/en/docs/about-claude/pricing)
- [GitHub: Managing Actions settings for a repository](https://docs.github.com/en/repositories/managing-your-repositorys-settings-and-features/enabling-features-for-your-repository/managing-github-actions-settings-for-a-repository)
- [GitHub: Triggering workflows and `GITHUB_TOKEN` behavior](https://docs.github.com/en/actions/how-tos/write-workflows/choose-when-workflows-run/trigger-a-workflow)
- [Trivy: Filesystem scanning](https://trivy.dev/docs/latest/target/filesystem/)
- [Trivy: Misconfiguration scanning](https://trivy.dev/docs/latest/scanner/misconfiguration/)
- [Trivy: JSON reporting](https://trivy.dev/docs/latest/configuration/reporting/)
- [Trivy security advisory GHSA-69fq-xp46-6x23](https://github.com/aquasecurity/trivy/security/advisories/GHSA-69fq-xp46-6x23)
- [SonarQube Cloud: GitHub Actions analysis](https://docs.sonarsource.com/sonarqube-cloud/advanced-setup/ci-based-analysis/github-actions-for-sonarcloud)
- [SonarQube Cloud: Automatic analysis conflict](https://docs.sonarsource.com/sonarqube-cloud/advanced-setup/automatic-analysis)
- [SonarSource official scan action](https://github.com/SonarSource/sonarqube-scan-action)
- [Peter Evans official create-pull-request action](https://github.com/peter-evans/create-pull-request)
