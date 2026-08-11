import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const temporary = await mkdtemp(join(tmpdir(), "gravity-local-test-"));
process.env.GRAVITY_DATABASE_PATH = join(temporary, "gravity.db");
process.env.GRAVITY_DATA_DIR = temporary;
const queue = await import(`../local/queue.ts?test=${Date.now()}`);
const { database } = await import("../local/database.ts");
const { detectFrontDoorDependencies, detectRepositoryTechnology } = await import("../local/graph.ts");

function pullRequest(commitSha) {
  return {
    project: "platform",
    repositoryId: "repo-1",
    repositoryName: "payments-api",
    cloneUrl: "https://dev.azure.com/acme/payments-api",
    pullRequestId: "142",
    commitSha,
    sourceBranch: "feature/payment",
    targetBranch: "main",
    title: "Add payment validation",
  };
}

test("deduplicates an unchanged PR SHA across polling cycles", () => {
  const first = queue.enqueuePullRequest(pullRequest("a".repeat(40)));
  assert.equal(first.accepted, true);
  const duplicate = queue.enqueuePullRequest(pullRequest("a".repeat(40)));
  assert.equal(duplicate.duplicate, true);
  assert.equal(duplicate.reviewRunId, first.reviewRunId);
});

test("supersedes an older queued SHA when polling detects a PR update", () => {
  const first = queue.enqueuePullRequest(pullRequest("b".repeat(40)));
  const second = queue.enqueuePullRequest(pullRequest("c".repeat(40)));
  const older = database.prepare("SELECT state, is_current FROM review_runs WHERE id = ?").get(first.reviewRunId);
  const current = database.prepare("SELECT state, is_current FROM review_runs WHERE id = ?").get(second.reviewRunId);
  assert.equal(older.state, "superseded");
  assert.equal(older.is_current, 0);
  assert.equal(current.state, "queued");
  assert.equal(current.is_current, 1);
});

test("queues one graph refresh for each new main SHA", () => {
  const input = { project: "platform", repositoryId: "repo-1", repositoryName: "payments-api", cloneUrl: "https://dev.azure.com/acme/payments-api", commitSha: "d".repeat(40) };
  const first = queue.enqueueGraphRefresh(input);
  const duplicate = queue.enqueueGraphRefresh(input);
  assert.equal(first.action, "graph_refresh");
  assert.equal(duplicate.duplicate, true);
});

test("detects Front Door dependencies across polyglot source files", async () => {
  const repository = await mkdtemp(join(tmpdir(), "gravity-polyglot-test-"));
  execFileSync("git", ["init", "-q"], { cwd: repository });
  await writeFile(join(repository, "client.py"), 'CATALOG_URL = "https://bprain-platform.azurefd.net/services/bp-catalog-service/api/catalog"\n');
  await writeFile(join(repository, "client.go"), 'const loyaltyURL = "https://bprain-platform.azurefd.net/services/bp-loyalty-service/api/loyalty"\n');
  await writeFile(join(repository, "client.ts"), 'export const profileUrl = "https://bprain-platform.azurefd.net/services/bp-customer-profile/api/profiles";\n');
  execFileSync("git", ["add", "."], { cwd: repository });

  const dependencies = detectFrontDoorDependencies("bp-experience-service", repository);
  assert.deepEqual(dependencies.map((item) => item.targetRepositoryName).sort(), ["bp-catalog-service", "bp-customer-profile", "bp-loyalty-service"]);
});

test("detects repository language and framework from tracked code", async () => {
  const repository = await mkdtemp(join(tmpdir(), "gravity-technology-test-"));
  execFileSync("git", ["init", "-q"], { cwd: repository });
  await writeFile(join(repository, "Service.csproj"), '<Project Sdk="Microsoft.NET.Sdk.Web"></Project>\n');
  await writeFile(join(repository, "Program.cs"), "var builder = WebApplication.CreateBuilder(args);\n");
  execFileSync("git", ["add", "."], { cwd: repository });

  assert.deepEqual(detectRepositoryTechnology(repository), { language: "C#", framework: "ASP.NET Core" });
});
