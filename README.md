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
