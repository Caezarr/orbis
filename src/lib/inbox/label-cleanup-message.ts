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
 * Rows left that this click has not tried. A failed row goes to the back of
 * the server's queue, so untried rows always come first and a failure is
 * counted again only once every row has been tried.
 */
const untried = (totals: CleanupTotals) => Math.max(0, totals.remaining - totals.failed);

/**
 * Another call helps while this one made progress and untried rows are left.
 * One row that cannot be cleaned (message deleted) never stops the others; a
 * call where nothing was removed (mailbox disconnected) does. Test mode never
 * writes to the mailbox, even to undo.
 */
export function shouldCallAgain(call: CleanupCall, totals: CleanupTotals) {
  return call.removed > 0 && call.skippedRealInTestMode === 0 && untried(totals) > 0;
}

export function cleanupMessage(totals: CleanupTotals) {
  if (!totals.remaining)
    return totals.removedFromMailbox
      ? "Libellés désactivés et retirés de votre messagerie."
      : "Libellés désactivés. Il ne reste aucun libellé Orbi dans votre messagerie.";
  if (totals.skippedRealInTestMode)
    return `Libellés désactivés. ${totals.remainingInMailbox} message(s) gardent un libellé Orbi dans votre messagerie : Orbis fonctionne en mode test et n’écrit rien dans votre messagerie, même pour retirer ses libellés. Vous pouvez les retirer vous-même dans Gmail ou Outlook.`;
  if (totals.failed) {
    const left = untried(totals);
    const rest = left ? ` ${left} autre(s) message(s) n’ont pas encore été traités.` : "";
    return `Libellés désactivés. ${totals.remaining - left} message(s) n’ont pas pu être nettoyés (message supprimé ou déplacé, ou connexion à la messagerie interrompue).${rest} Réessayez plus tard ; s’ils restent, retirez ces libellés vous-même dans Gmail ou Outlook.`;
  }
  return `Libellés désactivés. ${totals.remaining} message(s) restent à nettoyer : relancez le retrait.`;
}
