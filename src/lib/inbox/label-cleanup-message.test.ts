import { describe, expect, it } from "vitest";
import { addCleanupCall, cleanupMessage, shouldCallAgain, type CleanupCall } from "./label-cleanup-message";

const call = (patch: Partial<CleanupCall>): CleanupCall => ({
  removed: 0,
  failed: 0,
  removedFromMailbox: 0,
  skippedRealInTestMode: 0,
  remaining: 0,
  remainingInMailbox: 0,
  ...patch,
});

describe("label cleanup loop", () => {
  it("calls again only while a call makes progress on rows it can touch", () => {
    expect(shouldCallAgain(call({ removed: 10, remaining: 4 }))).toBe(true);
    expect(shouldCallAgain(call({ removed: 3, remaining: 0 }))).toBe(false);
    // Test mode never writes to the mailbox: retrying cannot remove these.
    expect(shouldCallAgain(call({ removed: 2, skippedRealInTestMode: 1, remaining: 1 }))).toBe(false);
    // A row that failed (message deleted, mailbox disconnected) fails again right away.
    expect(shouldCallAgain(call({ removed: 9, failed: 1, remaining: 1 }))).toBe(false);
    expect(shouldCallAgain(call({ remaining: 5 }))).toBe(false);
  });
  it("sums what was done and keeps the latest counts left", () => {
    const totals = addCleanupCall(
      addCleanupCall(null, call({ removed: 10, removedFromMailbox: 4, remaining: 3, remainingInMailbox: 3 })),
      call({ removed: 2, removedFromMailbox: 2, failed: 1, remaining: 1, remainingInMailbox: 1 }),
    );
    expect(totals).toEqual({
      removed: 12,
      failed: 1,
      removedFromMailbox: 6,
      skippedRealInTestMode: 0,
      remaining: 1,
      remainingInMailbox: 1,
    });
  });
});

describe("cleanupMessage", () => {
  it("only says labels were removed from the mailbox when some really were", () => {
    expect(cleanupMessage(call({ removed: 3, removedFromMailbox: 1 }))).toBe(
      "Libellés désactivés et retirés de votre messagerie.",
    );
    // Only simulated (test-mode) rows: nothing was ever written to the mailbox.
    expect(cleanupMessage(call({ removed: 3 }))).toBe(
      "Libellés désactivés. Il ne reste aucun libellé Orbi dans votre messagerie.",
    );
  });
  it("never asks to relaunch when test mode keeps real labels in place", () => {
    const text = cleanupMessage(call({ skippedRealInTestMode: 2, remaining: 5, remainingInMailbox: 5 }));
    expect(text).toContain("5 message(s) gardent un libellé Orbi");
    expect(text).toContain("mode test");
    expect(text).not.toContain("relancez");
  });
  it("says why failed rows are left instead of asking for an immediate relaunch", () => {
    const text = cleanupMessage(call({ removed: 2, failed: 1, remaining: 1, remainingInMailbox: 1 }));
    expect(text).toContain("1 message(s) n’ont pas pu être nettoyés");
    expect(text).not.toContain("relancez");
  });
  it("asks to relaunch only when the click stopped while still making progress", () => {
    expect(cleanupMessage(call({ removed: 100, remaining: 7, remainingInMailbox: 7 }))).toBe(
      "Libellés désactivés. 7 message(s) restent à nettoyer : relancez le retrait.",
    );
  });
});
