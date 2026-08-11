# Gravity Local Cross Review

Gravity is a local-first software-intelligence POC for Azure DevOps. The browser is only the control plane. Repository access, exact-SHA checkout, dependency installation, build, tests, static checks, Copilot CLI review, SQLite persistence, and optional Azure DevOps publication all run on the developer's machine.

## Local topology

```text
Azure DevOps REST API
        ^
        | poll every 3 minutes
        |
Local Poller --------------------> SQLite .gravity/gravity.db
                                      ^              |
                                      | results      | queue
                                      |              v
                                  Local Worker <-----+
  |-- git clone / fetch / checkout exact SHA
  |-- install / build / tests / static checks (opt-in)
  `-- GitHub Copilot CLI read-only review

Local Web :3000 ----> same-origin proxy ----> Local API :4040 ----> SQLite
```

## Requirements

- macOS or Linux
- Node.js 22.13 or newer (Node 24 recommended)
- Git
- GitHub Copilot CLI authenticated with `copilot login`

## Start

```bash
cp .env.example .env
npm install
npm run dev:local
```

Open `http://localhost:3000`. On the first run, the command builds the web when needed and then starts the stable local web server, API, poller, and worker together. Runtime data and checked-out repositories are stored under `.gravity/` and are not committed. Run `npm run build` after changing web source, or use `npm run dev:web` separately when actively editing the UI with hot reload.

## Azure DevOps configuration

Set these values in `.env`:

```dotenv
GRAVITY_AZDO_ORG_URL=https://dev.azure.com/YOUR_ORGANIZATION
GRAVITY_AZDO_PROJECT=YOUR_PROJECT
GRAVITY_AZDO_PAT=YOUR_PAT
GRAVITY_AZDO_POLL_MS=180000
```

The PAT requires code read access for repositories and pull requests. Add code/status and pull-request thread write permissions only when `GRAVITY_PUBLISH_TO_AZURE=true`.

No public URL, inbound port, tunnel, or Azure DevOps service-hook configuration is required. The poller runs immediately at startup and then every `GRAVITY_AZDO_POLL_MS` milliseconds. It reads active pull requests and the current `main` commit through the Azure DevOps REST API.

Review jobs are deduplicated by project, repository, pull request, and source SHA. When a newer SHA is detected, an older queued run for the same pull request is superseded. Main-branch graph refreshes are deduplicated by repository and SHA.

## Local command execution

Repository cloning, exact SHA verification, diff computation, and Copilot review are part of the default flow. Project-owned install/build/test/lint commands are deliberately gated because PR code can execute arbitrary code with the permissions of the local user.

After accepting that risk for trusted repositories, enable:

```dotenv
GRAVITY_EXECUTE_PROJECT_COMMANDS=true
```

The worker supports Node/npm/pnpm/yarn, .NET, Maven, and Python/pytest detection. Steps are fail-soft: a failed build becomes a blocking finding, but diff and Copilot analysis continue.

Copilot is launched noninteractively with shell, write, URL, temporary-directory, remote-control, custom-instruction, and built-in MCP access disabled. Azure credentials are not passed to the Copilot process.

## Publication safety

Keep `GRAVITY_PUBLISH_TO_AZURE=false` until local results are correct. When enabled, Gravity creates a PR thread and status using Azure DevOps REST API 7.1. A run is published only if its SHA is still the current SHA for that PR; queued older runs are superseded automatically.

## Verification

```bash
npm run lint
npm test
curl http://127.0.0.1:4040/health
```

## GitHub Actions security remediation POC

The workflow at `.github/workflows/security-remediation.yml` runs automatically for
pushes to `develop`. It may also be started with `workflow_dispatch`, but that manual
execution is accepted only when the selected workflow ref is `main`. In both cases the
remediation checkout is based on `develop`, preventing unrelated `main` differences from
leaking into a pull request whose target is `develop`.

The pipeline performs an initial build, runs dependency and code/configuration Trivy scans
in parallel, invokes OpenAI Responses API through the Python remediation agent with constrained
repository tools, validates the result, rescans it, runs Sonar when configured, and opens a
draft pull request targeting `develop`. It never merges the pull request.

Repository configuration:

- Enable **Settings → Actions → General → Allow GitHub Actions to create and approve pull requests**.
- Configure OpenAI Workload Identity Federation and add `OPENAI_WIF_AUDIENCE`,
  `OPENAI_IDENTITY_PROVIDER_ID`, and `OPENAI_SERVICE_ACCOUNT_ID` as repository variables.
  This uses a short-lived GitHub OIDC credential instead of a stored OpenAI key. For a temporary
  first run only, `OPENAI_API_KEY` may be stored as an Actions secret and removed after WIF works.
- For SonarQube Cloud, add the `SONAR_TOKEN` secret and the
  `SONAR_PROJECT_KEY` and `SONAR_ORGANIZATION` repository variables.
- For SonarQube Server, also set the `SONAR_HOST_URL` repository variable.

The optional external Skills Registry is disabled by default. To enable the prepared POC
contract, configure `SKILLS_REGISTRY_URL` with an HTTPS endpoint and, when required,
`SKILLS_REGISTRY_TOKEN`. The endpoint must return:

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

Trivy JSON, the agent report, rescans, and Sonar task metadata are retained as workflow
artifacts for 14 days. Generated reports and temporary agent context are excluded from Git.
