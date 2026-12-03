/**
 * When Orbi decided a message's current status, for "since …" counters (Today,
 * daily digest). `inbox_messages.updated_at` is not that time: the 30-day
 * preview purge, "Effacer le contact" and token bookkeeping bump it on rows
 * decided long ago, and a month-old "à vérifier" came back as new. Every
 * status change goes through the pipeline, which stamps the row with its
 * batch: the batch's completion time is when that decision was made.
 * A batch still running counts once it completes. Needs the alias `m`.
 */
export const DECIDED_AT_SQL =
  "(SELECT b.completed_at FROM inbox_batches b WHERE b.id=m.batch_id AND b.workspace_id=m.workspace_id AND b.tenant_id=m.tenant_id)";

/**
 * A reply draft Orbi DID write into the mailbox, then held back because the
 * recipient the provider put on it is not the one the code computed (or could
 * not be confirmed): status `needs_review`, flag `recipient_mismatch`, draft
 * `created`. It sits in the Drafts folder, so it must never be described as
 * "Orbi n'a pas préparé de brouillon": the owner has to check the « À » field
 * before sending, or delete it. Simulated drafts (test mode) are not in the
 * mailbox and stay ordinary "à vérifier" messages. Needs the alias `m`.
 */
export const WRONG_RECIPIENT_DRAFT_SQL =
  "(m.status='needs_review' AND m.draft_state='created' AND m.flags ? 'recipient_mismatch')";
