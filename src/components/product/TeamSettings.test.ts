import { describe, expect, it } from "vitest";
import { teamLayout } from "./TeamSettings";

describe("Réglages › Équipe layout", () => {
  it("hides the add-person form and the groups tab with accounts (V1)", () => {
    const layout = teamLayout({ full: false, canAddMembers: false });
    expect(layout.memberForm).toBe(false);
    expect(layout.tabs.map((t) => t.id)).toEqual(["people", "roles"]);
    expect(layout.directoryNote).toContain("n’est pas encore possible");
    expect(layout.directoryNote).not.toContain("organiser votre équipe");
  });

  it("defaults to the V1 layout when no option is given", () => {
    expect(teamLayout({})).toEqual(teamLayout({ full: false, canAddMembers: false }));
  });

  it("keeps the add-person form where the route accepts it (offline mode)", () => {
    const layout = teamLayout({ full: false, canAddMembers: true });
    expect(layout.memberForm).toBe(true);
    expect(layout.directoryNote).toContain("organiser votre équipe");
  });

  it("shows groups and mission usage only with the frozen surfaces", () => {
    expect(teamLayout({ full: true }).tabs.map((t) => t.id)).toEqual(["people", "groups", "roles", "usage"]);
  });
});

describe("plan copy without team invitations", () => {
  it("no plan promises sharing requests with colleagues", async () => {
    const { planCatalog } = await import("@/lib/billing/plans");
    for (const plan of Object.values(planCatalog({}))) {
      expect(plan.description).not.toMatch(/équipe|partag|collègue/i);
      for (const feature of plan.features) expect(feature).not.toMatch(/utilisateur|collègue|partag/i);
    }
  });
});
