import { withWorkspaceRequest } from "@/lib/platform/request";
import { isOfflineMode } from "@/lib/platform/context";
import { fail, ok } from "@/lib/api/http";
import {
  getStore,
  resetStore,
  reconcileStaleRuns,
} from "@/lib/store/store";

/*
 * No PATCH on purpose. The workspace profile is a trusted reply source: every
 * inbox draft cites it (src/lib/inbox/context.ts). It is written only by the
 * /start flow, whose routes check the member's role and validate the profile.
 * The old unvalidated PATCH had no caller and let any member, an "Expert"
 * included, rewrite what drafts present as the company's own facts.
 */
export async function GET(request: Request) {
  return withWorkspaceRequest(request, async () => {
  if (isOfflineMode()) reconcileStaleRuns();
  const state = getStore();
  return ok({
    workspace: state.workspace,
    memberships: state.memberships,
    teamGroups: state.teamGroups ?? [],
    workflowBriefs: state.workflowBriefs ?? [],
    profile: state.profile,
    packages: state.packages,
    missions: state.missions,
    missionVersions: state.missionVersions,
    sources: state.sources,
    instructions: state.instructions,
    memory: state.memory,
    connections: state.connections,
    runs: state.runs,
    artifacts: state.artifacts,
    evaluations: state.evaluations,
    approvals: state.approvals,
    actions: state.actions,
    usage: state.usage,
    audit: state.audit,
    cases: state.cases,
    decisions: state.decisions,
    signals: state.signals,
    copilot: state.copilot,
    impact: state.impact,
  });
  });
}

export async function POST(request: Request) {
  return withWorkspaceRequest(request, async () => {
  const body = (await request.json().catch(() => ({}))) as { reset?: boolean };
  if (body.reset) {
    if (!isOfflineMode()) return fail("Reset is available only in offline mode.", 403);
    resetStore();
    return ok({ reset: true });
  }
  return fail("Unsupported");
  });
}
