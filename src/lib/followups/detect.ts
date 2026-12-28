import type { MailMessage } from "@/lib/integrations/mailbox-normalize";
import { stripQuoted } from "@/lib/brain/text";
import { followupDueAt } from "./calendar";

/*
 * Level 6/7 decisions in code (pure, testable). The model is only asked when
 * the owner's last message is ambiguous; everything else is decided here:
 * who the customer is, whether the owner is waiting, when a follow-up is due,
 * which stage, and the pipeline status.
 */
export type PipelineStatus = "nouveau" | "repondu" | "relance" | "gagne" | "perdu";
export const PIPELINE_STATUSES: readonly PipelineStatus[] = ["nouveau", "repondu", "relance", "gagne", "perdu"];
export const STATUS_LABELS: Record<PipelineStatus, string> = {
  nouveau: "Nouveau",
  repondu: "Répondu",
  relance: "Relancé",
  gagne: "Gagné",
  perdu: "Perdu",
};
const MAX_STAGES = 2;

type ThreadObservation = {
  /** First owner message after the customer's first request (response time). */
  firstRepliedAt: string | null;
  lastOwnerAt: string | null;
  lastCustomerAt: string | null;
  /** Owner's latest sent message (for classification) and the customer's latest message (reply target). */
  lastOwner: MailMessage | null;
  lastCustomer: MailMessage | null;
  /** The owner wrote last: the ball is in the customer's court. */
  awaitingCustomer: boolean;
};

const norm = (a?: string | null) => (a ?? "").trim().toLowerCase();
/**
 * Reads one thread from the customer's point of view. Only messages from the
 * pipeline contact count as customer messages (cc'd colleagues, suppliers and
 * forwarded notifications are ignored); drafts never count.
 */
export function observeThread(
  thread: readonly MailMessage[],
  contactEmail: string,
  firstCustomerAt: string | null,
): ThreadObservation {
  const contact = norm(contactEmail);
  const real = thread.filter((m) => !m.isDraft && m.receivedAt);
  const owner = real.filter((m) => m.fromOwner).sort((a, b) => a.receivedAt.localeCompare(b.receivedAt));
  const customer = real
    .filter((m) => !m.fromOwner && norm(m.from?.address) === contact)
    .sort((a, b) => a.receivedAt.localeCompare(b.receivedAt));
  const start = firstCustomerAt ?? customer[0]?.receivedAt ?? null;
  const firstReply = start ? owner.find((m) => m.receivedAt > start) : undefined;
  const lastOwner = owner.at(-1) ?? null;
  const lastCustomer = customer.at(-1) ?? null;
  return {
    firstRepliedAt: firstReply?.receivedAt ?? null,
    lastOwnerAt: lastOwner?.receivedAt ?? null,
    lastCustomerAt: lastCustomer?.receivedAt ?? null,
    lastOwner,
    lastCustomer,
    awaitingCustomer: !!lastOwner && (!lastCustomer || lastOwner.receivedAt > lastCustomer.receivedAt),
  };
}

/** Automatic status (manual gagné/perdu always wins until reopened). */
function autoStatus(item: { firstRepliedAt: string | null; relanceAt: string | null }): PipelineStatus {
  if (item.relanceAt) return "relance";
  if (item.firstRepliedAt) return "repondu";
  return "nouveau";
}
export function nextStatus(
  current: PipelineStatus,
  item: { firstRepliedAt: string | null; relanceAt: string | null },
): PipelineStatus {
  if (current === "gagne" || current === "perdu") return current;
  const auto = autoStatus(item);
  // Monotonic: nouveau → répondu → relancé (a later customer reply never regresses it).
  const rank: Record<PipelineStatus, number> = { nouveau: 0, repondu: 1, relance: 2, gagne: 3, perdu: 3 };
  return rank[auto] >= rank[current] ? auto : current;
}

type OwnerMessageKind = "quote" | "question" | "closing" | "ambiguous";
/*
 * Wording that asks the customer to act or answer, with or without a "?"
 * ("Merci de me confirmer la date.", "Dans l'attente de votre retour, bonne
 * journée."). French mail almost always carries a polite "merci" / "bonne
 * journée", so such a message must never be read as a closing by code: the
 * classifier decides. Code still never decides "waiting" on its own.
 */
const ASKS_CUSTOMER = new RegExp(
  [
    String.raw`\bmerci\s+(?:de|d['’])\s*(?:bien vouloir|avance|(?:me\s+|m['’]|nous\s+|n['’])?(?:confirmer|valider|retourner|renvoyer|envoyer|transmettre|indiquer|préciser|signer|rappeler|communiquer|faire|dire|tenir)\b)`,
    String.raw`\b(?:pourriez|pouvez|pourrais|peux|voudriez|auriez)[- ](?:vous|tu)\b`,
    String.raw`\b(?:dites|tenez|faites|indiquez|confirmez|envoyez|transmettez|renvoyez|retournez)[- ]moi\b`,
    String.raw`\b(?:dans l['’]attente|en attendant votre|en attente de votre|j['’]attends|nous attendons)\b`,
    String.raw`\b(?:please|let me know|looking forward)\b`,
  ].join("|"),
  "i",
);
const MONEY = /(?:[€$£]\s?\d|\d[\d\s.,]*\s?(?:€|\$|£|(?:eur|euros?|ht|ttc)\b))/i;
const QUOTE_WORDS = /\b(devis|offre|proposition|estimation|chiffrage|tarifs?|bon de commande|quote|quotation|estimate|proposal)\b/i;
const CLOSING = /\b(merci|bonne (journée|soirée|fin de journée|continuation)|à bientôt|c'est noté|c’est noté|bien reçu|parfait|entendu|avec plaisir|thanks|thank you|noted)\b/i;
/*
 * The owner announces something THEY still owe ("je vous envoie le devis
 * vendredi", "je reviens vers vous", "I'll send the quote"): the ball is in
 * the company's court, not the customer's. Such a message mentions a quote or
 * an amount without having sent it, so the quote/money words alone must not
 * decide it; the classifier reads it (prompt: a promise is not a wait).
 */
const PRONOUN = String.raw`\b(?:(?:je|nous|on)\s+|j['’])(?:vous\s+|te\s+|t['’])?`;
const DELIVERABLE = String.raw`\b(?:devis|offre|proposition|estimation|chiffrage|tarifs?|prix)\b`;
const LATER = String.raw`\b(?:demain|d['’]ici|dès que|la semaine prochaine|lundi|mardi|mercredi|jeudi|vendredi|samedi|dans la journée|ce soir|cet après-midi|rapidement|au plus vite|prochainement|sous \d|dans \d)`;
// Rest of the sentence, bounded so a hostile mail cannot make matching slow.
const SENTENCE = String.raw`[^.!?\n]{0,200}`;
const ATTACHED = String.raw`\b(?:ci-joint|en pièce jointe|en pj\b)`;
const OWES_QUOTE = new RegExp(
  [
    // Future (or "aller" + infinitive) send/prepare with the owner as subject.
    String.raw`${PRONOUN}(?:(?:vais|allons|va)\s+(?:vous\s+|te\s+)?(?:envoyer|transmettre|faire|préparer|établir|chiffrer)|enverrai|enverrons|enverra|transmettrai|transmettrons|transmettra|ferai|ferons|fera|préparerai|préparerons|préparera|établirai|établirons|chiffrerai|chiffrerons|adresserai|adresserons|adressera)\b(?=${SENTENCE}${DELIVERABLE})`,
    // Present tense used for the future: only with a time marker in the same
    // sentence ("je vous envoie le devis demain"); "je vous envoie ci-joint
    // le devis" is a sent quote, even "valable jusqu'à vendredi".
    String.raw`${PRONOUN}(?:envoie|envoyons|transmets|transmet|transmettons|adresse|adressons|fais|fait|faisons|prépare|préparons|établis|établit|établissons|chiffre|chiffrons)\b(?!${SENTENCE}${ATTACHED})(?=${SENTENCE}${DELIVERABLE})(?=${SENTENCE}${LATER})`,
    // The quote as subject, or received later by the customer: "vous recevrez
    // le devis vendredi", "le devis vous sera envoyé", "le devis arrive demain".
    String.raw`\bvous\s+(?:recevrez|aurez)\b(?=${SENTENCE}${DELIVERABLE})`,
    String.raw`${DELIVERABLE}${SENTENCE}\b(?:sera|seront|va être|vont être)\s+(?:envoyé|transmis|adressé|préparé|établi|finalisé|chiffré|prêt)`,
    String.raw`${DELIVERABLE}${SENTENCE}\ben cours\b`,
    String.raw`${DELIVERABLE}\s+(?:vous\s+)?(?:arrive|arrivera|suit|suivra|part|partira)\b(?=${SENTENCE}${LATER})`,
    String.raw`\b(?:I|we)(?:['’]ll|\s+will|\s+am going to|\s+are going to)\s+(?:send|prepare)\b`,
  ].join("|"),
  "i",
);
/** The owner will call or get back to the customer, maybe about a quote already sent. */
const OWNER_CALLS_BACK = new RegExp(
  [
    String.raw`${PRONOUN}(?:reviens|revenons|revient|reviendrai|reviendrons|recontacte|recontactons|recontacterai|recontacterons|rappelle(?!\s+qu)|rappelons(?!\s+qu)|rappellerai|rappellerons|tiens au courant|tenons au courant|tiendrai au courant|tiendrons au courant)\b`,
    String.raw`\b(?:I|we)(?:['’]ll|\s+will|\s+am going to|\s+are going to)\s+(?:get back|follow up|call)\b`,
  ].join("|"),
  "i",
);
/** "je reviens vers vous avec un chiffrage": the call back is about a quote still to come. */
const WITH_QUOTE = new RegExp(String.raw`^${SENTENCE}\bavec\b${SENTENCE}${DELIVERABLE}`, "i");
const callsBackWithQuote = (own: string) =>
  [...own.matchAll(new RegExp(OWNER_CALLS_BACK, "gi"))].some((m) => {
    const after = m.index + m[0].length;
    return WITH_QUOTE.test(own.slice(after, after + 200));
  });
/** The quote is in this message: "voici le devis", "ci-joint notre offre". */
const GIVES_QUOTE = new RegExp(
  String.raw`(?:\bvoici|\bveuillez trouver|${ATTACHED})${SENTENCE}${DELIVERABLE}|${DELIVERABLE}${SENTENCE}${ATTACHED}`,
  "i",
);
/**
 * Does the owner's last message wait for a customer answer? Decided by code
 * when clear; "ambiguous" goes to the cheap classifier. A message where the
 * owner promises something still to come is never decided by code: a promised
 * quote is not a sent quote, and a follow-up chasing the customer would be
 * wrong (they are the one waiting). Only calling back about a quote given in
 * the same message ("Voici le devis. Je reviens vers vous vendredi.") is still
 * a sent quote.
 */
export function classifyOwnerMessage(text: string): OwnerMessageKind {
  const own = stripQuoted(text);
  if (!own.trim()) return "ambiguous";
  if (OWES_QUOTE.test(own) || callsBackWithQuote(own)) return "ambiguous";
  if (OWNER_CALLS_BACK.test(own)) return GIVES_QUOTE.test(own) ? "quote" : "ambiguous";
  if (MONEY.test(own) || QUOTE_WORDS.test(own)) return "quote";
  if (/\?/.test(own)) return "question";
  if (ASKS_CUSTOMER.test(own)) return "ambiguous";
  if (own.length <= 220 && CLOSING.test(own)) return "closing";
  return "ambiguous";
}

export type FollowupState = {
  stage: number;
  status: string;
  draftedAt: string | null;
  ownerMessageAt: string;
  draftState?: string;
  /**
   * Paid model calls (classification, draft, claim check) charged to this row
   * since its owner message (`pipeline_usage.ref_id`). Bounds the retries of a
   * failed stage.
   */
  paidCalls?: number;
};
/**
 * Paid model calls a failed stage may spend on the same owner message. A
 * failure that repeats (model output rejected on this thread, provider error on
 * draft creation) would otherwise be retried, and paid again, at every check
 * for up to 60 days. Same SQL bound in `beginFollowup`.
 */
export const FAILED_FOLLOWUP_MAX_PAID_CALLS = 4;
/**
 * A stage row that produced no draft can be reconsidered (same row, same
 * stage): "not_needed" once the owner wrote a newer message, "failed" (model or
 * provider error) on the next check while it has spent fewer than
 * FAILED_FOLLOWUP_MAX_PAID_CALLS paid calls, then only after a newer owner
 * message.
 */
export function reconsiderable(f: FollowupState, lastOwnerAt: string | null) {
  if (f.draftedAt || (f.draftState && f.draftState !== "none")) return false;
  const newerOwnerMessage = !!lastOwnerAt && lastOwnerAt > f.ownerMessageAt;
  if (f.status === "failed") return newerOwnerMessage || (f.paidCalls ?? 0) < FAILED_FOLLOWUP_MAX_PAID_CALLS;
  // "needs_review" without a draft = stopped at the recipient check, before any
  // write: like "not_needed", reconsidered once the owner wrote a newer message
  // (the check runs again on the latest customer message), never on its own.
  return (f.status === "not_needed" || f.status === "needs_review") && newerOwnerMessage;
}

/**
 * SQL predicate (aliases `f` = followups, `i` = pipeline_items) for "a follow-up
 * draft is waiting in the mailbox": one was actually written (`drafted_at` set,
 * simulated included — callers split test mode on `draft_state`), the request is
 * still open, follow-ups were not dismissed, the contact was not erased, and the
 * owner has sent nothing since. A row held at the recipient check has no draft:
 * it is shown on its request as « À vérifier (destinataire) », never counted as
 * a prepared follow-up (Today, the « relances prêtes » filter, the digest).
 */
export const FOLLOWUP_READY_SQL =
  "f.status IN ('drafted','needs_review') AND f.drafted_at IS NOT NULL AND i.status NOT IN ('gagne','perdu') AND NOT i.followups_dismissed AND i.contact_erased_at IS NULL AND (i.last_owner_at IS NULL OR i.last_owner_at<f.drafted_at)";
export type FollowupContext = {
  status: PipelineStatus;
  followupsDismissed: boolean;
  snoozedUntil: string | null;
  contactEmail: string | null;
  businessDays: number;
  /** Workspace timezone: picks the holiday calendar (Europe/Brussels → Belgium; default France). */
  timezone?: string;
  maxStages: number;
  enabled: boolean;
  existing: readonly FollowupState[];
};
type FollowupDecision =
  | { action: "propose"; stage: number; dueAt: string }
  | { action: "wait"; dueAt: string }
  | { action: "none"; reason: string };
/**
 * Stage logic. Stage 1: owner wrote last and no customer reply for N business
 * days. Stage 2: only after the owner actually SENT something after the stage-1
 * draft (otherwise the first follow-up is still waiting in the mailbox), then
 * again N business days without a reply. Never more than `maxStages` (≤ 2),
 * one row per (thread, stage).
 */
export function decideFollowup(
  obs: Pick<ThreadObservation, "awaitingCustomer" | "lastOwnerAt">,
  ctx: FollowupContext,
  now: Date,
): FollowupDecision {
  if (!ctx.enabled) return { action: "none", reason: "disabled" };
  if (ctx.status === "gagne" || ctx.status === "perdu") return { action: "none", reason: "closed" };
  if (ctx.followupsDismissed) return { action: "none", reason: "dismissed" };
  if (!ctx.contactEmail) return { action: "none", reason: "no_contact" };
  if (!obs.awaitingCustomer || !obs.lastOwnerAt) return { action: "none", reason: "not_awaiting" };
  const maxStages = Math.min(MAX_STAGES, Math.max(1, ctx.maxStages));
  const done = ctx.existing
    .filter((f) => !reconsiderable(f, obs.lastOwnerAt))
    .sort((a, b) => a.stage - b.stage);
  const last = done.at(-1);
  if (last) {
    if (last.stage >= maxStages) return { action: "none", reason: "max_stages" };
    // Previous follow-up not sent yet by the owner (or never drafted): no new stage.
    if (!last.draftedAt || obs.lastOwnerAt <= last.draftedAt) return { action: "none", reason: "previous_pending" };
  }
  const stage = (last?.stage ?? 0) + 1;
  const dueAt = followupDueAt(new Date(obs.lastOwnerAt), ctx.businessDays, ctx.timezone).toISOString();
  if (now.toISOString() < dueAt) return { action: "wait", dueAt };
  if (ctx.snoozedUntil && now.toISOString() < ctx.snoozedUntil) return { action: "wait", dueAt: ctx.snoozedUntil };
  return { action: "propose", stage, dueAt };
}

/** When to read the thread again (null = stop tracking). */
export function nextCheckAt(
  item: { status: PipelineStatus; createdAt: string; firstRepliedAt: string | null },
  decision: FollowupDecision,
  now: Date,
): string | null {
  if (item.status === "gagne" || item.status === "perdu") return null;
  if (now.getTime() - new Date(item.createdAt).getTime() > 60 * 86_400_000) return null;
  const hours = item.firstRepliedAt ? 24 : 6;
  const regular = new Date(now.getTime() + hours * 3_600_000).toISOString();
  if (decision.action === "wait" && decision.dueAt < regular) return decision.dueAt;
  return regular;
}

/** Contact data kept for the owner's own pipeline (minimal: name ≤120, address, domain). */
export function contactOf(message: Pick<MailMessage, "from">) {
  const email = norm(message.from?.address);
  if (!email || !email.includes("@")) return { name: null, email: null, domain: null };
  const name = (message.from?.name ?? "").replace(/[\r\n<>"]/g, " ").replace(/\s+/g, " ").trim().slice(0, 120) || null;
  return { name, email: email.slice(0, 254), domain: email.split("@")[1]!.slice(0, 253) };
}
/** For logs/errors: never the full address. */
export function maskEmail(email: string | null | undefined) {
  if (!email) return "";
  const [local, domain] = email.split("@");
  return `${(local ?? "").slice(0, 1)}***@${domain ?? ""}`;
}
