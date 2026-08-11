import { resolve } from "node:path";

function integer(name: string, fallback: number): number {
  const value = Number.parseInt(process.env[name] ?? "", 10);
  return Number.isFinite(value) ? value : fallback;
}

function bool(name: string, fallback = false): boolean {
  const value = process.env[name];
  if (value === undefined) return fallback;
  return value === "1" || value.toLowerCase() === "true";
}

export const config = {
  apiHost: process.env.GRAVITY_API_HOST ?? "127.0.0.1",
  apiPort: integer("GRAVITY_API_PORT", 4040),
  dataDir: resolve(process.env.GRAVITY_DATA_DIR ?? ".gravity"),
  workDir: resolve(process.env.GRAVITY_WORK_DIR ?? ".gravity/workspaces"),
  databasePath: resolve(process.env.GRAVITY_DATABASE_PATH ?? ".gravity/gravity.db"),
  azureOrganizationUrl: (process.env.GRAVITY_AZDO_ORG_URL ?? "").replace(/\/$/, ""),
  azureProject: process.env.GRAVITY_AZDO_PROJECT ?? "",
  azurePat: process.env.GRAVITY_AZDO_PAT ?? "",
  copilotBin: process.env.GRAVITY_COPILOT_BIN ?? "copilot",
  azurePollIntervalMs: integer("GRAVITY_AZDO_POLL_MS", 3 * 60 * 1000),
  pollIntervalMs: integer("GRAVITY_WORKER_POLL_MS", 1500),
  commandTimeoutMs: integer("GRAVITY_COMMAND_TIMEOUT_MS", 15 * 60 * 1000),
  copilotTimeoutMs: integer("GRAVITY_COPILOT_TIMEOUT_MS", 3 * 60 * 1000),
  executeProjectCommands: bool("GRAVITY_EXECUTE_PROJECT_COMMANDS", false),
  publishToAzure: bool("GRAVITY_PUBLISH_TO_AZURE", false),
  keepWorkspaces: bool("GRAVITY_KEEP_WORKSPACES", true),
};

export function configurationState() {
  return {
    azureConfigured: Boolean(config.azureOrganizationUrl && config.azureProject && config.azurePat),
    azureProject: config.azureProject,
    azurePollIntervalMs: config.azurePollIntervalMs,
    projectCommandsEnabled: config.executeProjectCommands,
    azurePublicationEnabled: config.publishToAzure,
  };
}
