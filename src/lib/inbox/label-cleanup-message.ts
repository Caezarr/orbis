/**
 * « Retirer les libellés Orbi » (Réglages): when to call the cleanup route
 * again, and what to tell the owner afterwards. Pure, so the wording is
 * tested: « relancez » is said only when another call can make progress.
 */
export type CleanupCall = {
  removed: number;
  failed: number;
  removedFromMailbox: number;
  skippedRealInTestMode: number;
  remaining: number;
  remainingInMailbox: number;
};
export type CleanupTotals = CleanupCall;

/** Calls made per click at most; each call is bounded server-side (10 rows, 25 s). */
export const CLEANUP_CALLS_PER_CLICK = 10;

export function addCleanupCall(totals: CleanupTotals | null, call: CleanupCall): CleanupTotals {
  return {
    removed: (totals?.removed ?? 0) + call.removed,
    failed: (totals?.failed ?? 0) + call.failed,
    removedFromMailbox: (totals?.removedFromMailbox ?? 0) + call.removedFromMailbox,
    skippedRealInTestMode: (totals?.skippedRealInTestMode ?? 0) + call.skippedRealInTestMode,
    // Counts left are the latest call's, not a sum.
    remaining: call.remaining,
    remainingInMailbox: call.remainingInMailbox,
  };
}

/**
 * Another call helps only when rows are left and this one made progress
 * without hitting a row it cannot touch: test mode never writes to the mailbox
 * (even to undo), and a failed row (message deleted, mailbox disconnected)
 * fails again on an immediate retry.
 */
export function shouldCallAgain(call: CleanupCall) {
  return call.remaining > 0 && call.removed > 0 && call.failed === 0 && call.skippedRealInTestMode === 0;
}

export function cleanupMessage(totals: CleanupTotals) {
  if (!totals.remaining)
    return totals.removedFromMailbox
      ? "Libellés désactivés et retirés de votre messagerie."
      : "Libellés désactivés. Il ne reste aucun libellé Orbi dans votre messagerie.";
  if (totals.skippedRealInTestMode)
    return `Libellés désactivés. ${totals.remainingInMailbox} message(s) gardent un libellé Orbi dans votre messagerie : Orbis fonctionne en mode test et n’écrit rien dans votre messagerie, même pour retirer ses libellés. Vous pouvez les retirer vous-même dans Gmail ou Outlook.`;
  if (totals.failed)
    return `Libellés désactivés. ${totals.remaining} message(s) n’ont pas pu être nettoyés (message supprimé ou déplacé, ou connexion à la messagerie interrompue). Réessayez plus tard ; s’ils restent, retirez ces libellés vous-même dans Gmail ou Outlook.`;
  return `Libellés désactivés. ${totals.remaining} message(s) restent à nettoyer : relancez le retrait.`;
}
