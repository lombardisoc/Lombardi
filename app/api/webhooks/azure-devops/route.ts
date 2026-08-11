import { type NextRequest, NextResponse } from "next/server";

type AzureDevOpsEvent = {
  eventType?: "git.pullrequest.created" | "git.pullrequest.updated" | "git.push";
  resource?: { pullRequestId?: number; lastMergeSourceCommit?: { commitId?: string }; refUpdates?: Array<{ name?: string; newObjectId?: string }> };
};

/**
 * Webhook boundary: accepts PR creation/update and pushes to main. Production
 * wiring should validate the Azure DevOps shared secret before enqueuing.
 */
export async function POST(request: NextRequest) {
  const event = await request.json() as AzureDevOpsEvent;
  const isMainPush = event.eventType === "git.push" && event.resource?.refUpdates?.some((update) => update.name === "refs/heads/main");
  const isPullRequest = event.eventType === "git.pullrequest.created" || event.eventType === "git.pullrequest.updated";
  if (!isPullRequest && !isMainPush) return NextResponse.json({ accepted: false, reason: "Event is outside Gravity scope" }, { status: 202 });
  return NextResponse.json({ accepted: true, action: isMainPush ? "refresh-confirmed-graph" : "create-review-run", pullRequestId: event.resource?.pullRequestId, commitSha: event.resource?.lastMergeSourceCommit?.commitId });
}
