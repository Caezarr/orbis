import { createHash } from "node:crypto";
import {
  draftRecipientMismatch,
  MailboxPolicyError,
  MailboxUncertainError,
  type DraftLedger,
  type DraftReceipt,
  type MailboxClient,
} from "@/lib/integrations/mailbox";
import type { MailMessage } from "@/lib/integrations/mailbox-normalize";
import {
  ACTIONABLE,
  classificationSchema,
  guardDraft,
  injectionSignals,
  replyRecipient,
  replyDraftSchema,
  replyToDiverges,
  skipReason,
  type Classification,
  type InboxModel,
  type ModelUsage,
} from "@/lib/runtime/inbox-replies";
import { draftQuestions } from "@/lib/brain/questions";
import {
  detectMeetingRequest,
  validateMeetingDraft,
  type MeetingKind,
  type MeetingPlan,
  type Slot,
} from "@/lib/calendar/slots";
import { runClaimCheck, type ClaimChecker } from "./claim-check";
import type { ReplyContext } from "./context";

export type InboxBatch = {
  id: string;
  tenantId: string;
  workspaceId: string;
  provider: "gmail" | "outlook";
  connectedAccountId: string;
  missionVersion: string;
  windowDays: number;
  maxMessages: number;
  maxDrafts: number;
  /** Incremental batches: list only messages received at or after this ISO instant. */
  since?: string;
};
export type MessageStatus =
  | "seen"
  | "skipped"
  | "classified"
  | "drafting"
  | "drafted"
  | "needs_review"
  | "uncertain"
  | "failed";
export type MessageRow = {
  rowId: string;
  status: MessageStatus;
  classification: Classification | null;
  /** What the last draft attempt stored (kept when an unconfirmed attempt is settled). */
  flags?: string[];
  draftPreview?: string | null;
  questions?: string[];
};
export type MessageUpdate = Partial<{
  status: MessageStatus;
  classification: Classification;
  skipReason: string;
  flags: string[];
  draftPreview: string;
  questions: string[];
  citations: { sourceId: string; sourceName: string; excerpt: string }[];
  /** Code-computed meeting slots offered in the draft (no event is created). */
  proposedSlots: Slot[];
}>;
/**
 * Calendar-aware drafting (src/lib/inbox/meetings.ts). Returns slots computed
 * by code from the owner's free/busy, or "ask the client". Should degrade to
 * ask_availability on calendar problems; a throw is treated the same way.
 */
export type MeetingPlanner = {
  plan(kind: MeetingKind): Promise<MeetingPlan>;
};
/** Durable per-message state. Implemented by ./store.ts on PostgreSQL. */
export type InboxStore = {
  upsertMessage(message: MailMessage, contentHash: string): Promise<MessageRow>;
  update(rowId: string, update: MessageUpdate): Promise<void>;
  /** Reserve estimated cost against the tenant's monthly cap before a model call. */
  reserveBudget(rowId: string, cents: number): Promise<boolean>;
  addUsage(rowId: string, usage: ModelUsage): Promise<void>;
  ledger(rowId: string): DraftLedger;
  /** Renew the batch lease; false means another worker owns it now. */
  heartbeat(): Promise<boolean>;
  /** Company brain: register this draft's open questions (deduplicated per workspace). */
  recordQuestions?(
    rowId: string,
    questions: { canonicalKey: string; label: string }[],
  ): Promise<unknown>;
};
export type BatchStats = {
  listed: number;
  skipped: number;
  classified: number;
  actionable: number;
  drafted: number;
  reused: number;
  needsReview: number;
  uncertain: number;
  failed: number;
  budgetExhausted: boolean;
  leaseLost: boolean;
  /** Stopped between messages because the caller's time budget ran out. */
  yielded?: boolean;
  /** Stopped before any further model call: the plan's draft quota is used up. */
  quotaReached?: boolean;
  /** Mailbox drafts created by this run (quota units), including recipient mismatches. */
  draftsCreated?: number;
  /** Follow-ups / pipeline pass run after an incremental batch (levels 6/7), counts only. */
  followups?: Record<string, number | boolean>;
  /** Visible triage pass (labels/categories), counts only. */
  labels?: Record<string, number | boolean>;
};
/** Model output failed schema validation (treated like a model failure). */
class InvalidModelOutput extends Error {}

const TERMINAL: ReadonlySet<MessageStatus> = new Set([
  "skipped",
  "drafted",
  "needs_review",
]);
const contentHash = (m: MailMessage) =>
  createHash("sha256")
    .update(
      JSON.stringify([
        m.provider,
        m.id,
        m.threadId,
        m.from?.address,
        m.subject,
        m.text,
      ]),
    )
    .digest("hex");
const draftIdempotencyKey = (batch: InboxBatch, messageId: string) =>
  createHash("sha256")
    .update(
      JSON.stringify([
        "inbox-draft",
        batch.tenantId,
        batch.workspaceId,
        batch.connectedAccountId,
        messageId,
        batch.missionVersion,
      ]),
    )
    .digest("hex");

/**
 * Processes one mailbox batch. Network/model calls happen outside DB
 * transactions; every state change is persisted per message so a crashed or
 * re-run batch resumes without duplicate drafts or repeated model spend.
 */
export async function processMailboxBatch(params: {
  batch: InboxBatch;
  mailbox: Pick<
    MailboxClient,
    "listInbound" | "listSent" | "readThread" | "createReplyDraft"
  > &
    Partial<Pick<MailboxClient, "settleUncertainDraft">>;
  model: InboxModel;
  store: InboxStore;
  context: ReplyContext;
  costs: { classifyCents: number; draftCents: number; claimCheckCents?: number };
  now?: Date;
  /** Checked before each message; true = stop cleanly, the batch is resumed later. */
  shouldYield?: () => boolean;
  /** Plan drafts remaining (entitlements). Undefined = no plan quota. */
  draftQuota?: number;
  /**
   * Request pipeline (level 7): called once per actionable message, before
   * drafting. Best effort: a failure never blocks the reply draft.
   */
  requests?: {
    track(input: {
      rowId: string;
      message: MailMessage;
      classification: Classification;
    }): Promise<unknown>;
  };
  /** Meeting requests: code-computed slots (calendar) or ask for availabilities. */
  meetings?: MeetingPlanner;
  /**
   * Model-assisted claim check (opt-in, ./claim-check.ts): adds reviewer flags
   * for paraphrased promises the pattern guard misses. Never rewrites the body;
   * any failure keeps the guard's result.
   */
  claimChecker?: ClaimChecker;
}): Promise<BatchStats> {
  const { batch, mailbox, model, store, context, costs } = params;
  const stats: BatchStats = {
    listed: 0,
    skipped: 0,
    classified: 0,
    actionable: 0,
    drafted: 0,
    reused: 0,
    needsReview: 0,
    uncertain: 0,
    failed: 0,
    budgetExhausted: false,
    leaseLost: false,
    draftsCreated: 0,
  };
  const quotaUsed = () =>
    params.draftQuota !== undefined &&
    (stats.draftsCreated ?? 0) >= params.draftQuota;
  const since = batch.since ? new Date(batch.since) : undefined;
  const messages = (
    await mailbox.listInbound({
      windowDays: batch.windowDays,
      maxMessages: batch.maxMessages,
      now: params.now,
      ...(since ? { since } : {}),
    })
  )
    // Defensive: providers filter by date, but never process older mail in an
    // incremental batch even if a provider ignores the bound.
    .filter((m) => !batch.since || !m.receivedAt || m.receivedAt >= batch.since)
    .sort((a, b) => b.receivedAt.localeCompare(a.receivedAt));
  stats.listed = messages.length;
  // One sent-mail read per batch, shared by tone samples and owner addresses.
  let sentSample: Promise<MailMessage[]> | undefined;
  const recentSent = () =>
    (sentSample ??= mailbox
      .listSent({ windowDays: 31, maxMessages: 3 })
      // Optional context: never block a draft on it.
      .catch((): MailMessage[] => []));
  const toneSamples = async () =>
    (await recentSent()).map((m) => m.text.slice(0, 1200)).filter(Boolean);
  /**
   * The owner's own addresses. Outlook inbox messages never carry
   * `fromOwner` (only the Sent Items copy does), so a note-to-self or a mail
   * sent from the owner's address would otherwise be drafted as a "reply" to
   * the owner. Read from sent mail (From = the mailbox owner).
   */
  let owners: Promise<Set<string>> | undefined;
  const ownerAddresses = () =>
    (owners ??= recentSent().then(
      (sent) =>
        new Set(
          sent
            .map((m) => m.from?.address.toLowerCase())
            .filter((a): a is string => !!a),
        ),
    ));
  const fromOwnAddress = (m: MailMessage, extra: Iterable<string> = []) => {
    const address = m.from?.address.toLowerCase();
    return !!address && new Set(extra).has(address);
  };
  /** Addresses of the thread's sent copies (Outlook: Sent Items). */
  const ownerAddressesIn = (thread: MailMessage[]) =>
    thread
      .filter((m) => m.fromOwner && !m.isDraft)
      .map((m) => m.from?.address.toLowerCase() ?? "");
  /**
   * One draft per conversation and sender. Messages are processed newest
   * first; once the newest message of a sender in a thread has a draft (its
   * prompt carries the earlier ones), older unanswered messages of the same
   * sender in that thread are not drafted again: a second draft would compete
   * with the first in the same conversation and cost a second quota unit.
   */
  const conversationKey = (m: MailMessage) =>
    m.from?.address ? `${m.threadId}\n${m.from.address.toLowerCase()}` : null;
  /** Conversation key → id of the message whose draft covers it. */
  const drafted = new Map<string, string>();
  /** Newer message whose draft may exist (uncertain): older ones wait. */
  const pending = new Map<string, string>();
  const markConversation = (m: MailMessage, map: Map<string, string>) => {
    const key = conversationKey(m);
    if (key && !map.has(key)) map.set(key, m.id);
  };
  /** Covered by another (newer) message of the same conversation. */
  const coveredBy = (m: MailMessage, map: Map<string, string>) => {
    const key = conversationKey(m);
    const owner = key ? map.get(key) : undefined;
    return owner !== undefined && owner !== m.id;
  };
  for (const message of messages) {
    if (quotaUsed()) {
      // Graceful stop: results so far are kept, nothing else costs a model call.
      stats.quotaReached = true;
      break;
    }
    if (params.shouldYield?.()) {
      stats.yielded = true;
      break;
    }
    if (!(await store.heartbeat())) {
      stats.leaseLost = true;
      break;
    }
    const row = await store.upsertMessage(message, contentHash(message));
    if (row.status === "drafted") markConversation(message, drafted);
    if (row.status === "uncertain") markConversation(message, pending);
    if (
      TERMINAL.has(row.status) ||
      (row.status === "classified" &&
        row.classification &&
        !ACTIONABLE.has(row.classification))
    ) {
      stats.reused++;
      continue;
    }
    const skip =
      skipReason(message) ??
      (fromOwnAddress(message, await ownerAddresses()) ? "own_message" : null);
    if (skip) {
      await store.update(row.rowId, { status: "skipped", skipReason: skip });
      stats.skipped++;
      continue;
    }
    if (coveredBy(message, drafted)) {
      // Covered by the draft of the sender's newer message in this thread.
      await store.update(row.rowId, {
        status: "skipped",
        skipReason: "superseded",
      });
      stats.skipped++;
      continue;
    }
    if (coveredBy(message, pending)) {
      // The newer message's draft may already exist: retried next batch.
      continue;
    }
    const flags = injectionSignals(`${message.subject}\n${message.text}`).map(
      (s) => `injection_suspected:${s}`,
    );
    /** A draft is in the mailbox (new, replayed or adopted): record it once. */
    const recordDraft = async (
      rowId: string,
      receipt: DraftReceipt,
      recipient: string,
      draftFlags: string[],
      draft: { body: string; questions: string[] },
    ) => {
      stats.draftsCreated = (stats.draftsCreated ?? 0) + 1;
      markConversation(message, drafted);
      const mismatch = draftRecipientMismatch(receipt, recipient);
      await store.update(rowId, {
        status: mismatch ? "needs_review" : "drafted",
        flags: mismatch ? [...draftFlags, "recipient_mismatch"] : draftFlags,
      });
      if (mismatch) stats.needsReview++;
      else stats.drafted++;
      if (store.recordQuestions) {
        const questions = draftQuestions(draft.body, draft.questions, {
          thirdParties: [
            recipient,
            ...(message.from?.name ? [message.from.name] : []),
          ],
        });
        // Best effort: a question bookkeeping failure never undoes a draft.
        if (questions.length)
          await store.recordQuestions(rowId, questions).catch(() => {});
      }
    };
    try {
      let classification = row.classification;
      if (!classification) {
        if (!(await store.reserveBudget(row.rowId, costs.classifyCents))) {
          stats.budgetExhausted = true;
          break;
        }
        const result = await model.classify(message);
        await store.addUsage(row.rowId, result.usage);
        // Model output is untrusted: an off-schema label never reaches storage.
        const parsedClass = classificationSchema.safeParse(result.output);
        if (!parsedClass.success) throw new InvalidModelOutput();
        classification = parsedClass.data.classification;
        await store.update(row.rowId, {
          status: "classified",
          classification,
          flags,
        });
        stats.classified++;
      }
      if (!ACTIONABLE.has(classification)) continue;
      stats.actionable++;
      let thread: MailMessage[] | undefined;
      if (params.requests) {
        // Before a request sheet (level 7) is created: a note-to-self whose
        // owner address was not in the recent sent sample (nothing sent for
        // 31 days, or an alias) must not become a "client request". A failed
        // read keeps the previous behaviour (tracked; the draft path below
        // reads the thread again and fails the row as before).
        thread = await mailbox.readThread(message.threadId).catch((error) => {
          if (error instanceof MailboxPolicyError) throw error;
          return undefined;
        });
        if (thread && fromOwnAddress(message, ownerAddressesIn(thread))) {
          await store.update(row.rowId, {
            status: "skipped",
            skipReason: "own_message",
          });
          stats.skipped++;
          continue;
        }
        await params.requests
          .track({ rowId: row.rowId, message, classification })
          .catch(() => {});
      }
      // Counts every draft written into the mailbox this run, including those
      // held on an unconfirmed recipient (needs_review): each is one more
      // draft in the client's mailbox.
      if ((stats.draftsCreated ?? 0) >= batch.maxDrafts) {
        // Stays non-terminal: a later batch with remaining quota drafts it.
        await store.update(row.rowId, {
          flags: [...flags, "awaiting_draft_quota"],
        });
        continue;
      }
      const recipient = replyRecipient(message);
      if (!recipient || replyToDiverges(message)) {
        await store.update(row.rowId, {
          status: "needs_review",
          flags: [...flags, "reply_to_diverges"],
        });
        stats.needsReview++;
        continue;
      }
      thread ??= await mailbox.readThread(message.threadId);
      if (
        thread.some(
          (m) => m.fromOwner && !m.isDraft && m.receivedAt > message.receivedAt,
        )
      ) {
        await store.update(row.rowId, {
          status: "skipped",
          skipReason: "already_replied",
        });
        stats.skipped++;
        continue;
      }
      // Same check against the thread's sent copies (Outlook marks them via
      // Sent Items): catches an owner address absent from the recent sample.
      if (
        fromOwnAddress(message, ownerAddressesIn(thread))
      ) {
        await store.update(row.rowId, {
          status: "skipped",
          skipReason: "own_message",
        });
        stats.skipped++;
        continue;
      }
      if (row.status === "uncertain" && mailbox.settleUncertainDraft) {
        // A previous attempt may have written its draft: settle it before any
        // model call. Adopted → that attempt's stored preview stays the one
        // shown; still unconfirmed → no new body is paid for (throws).
        if (!(await store.heartbeat())) {
          stats.leaseLost = true;
          break;
        }
        const settled = await mailbox.settleUncertainDraft(
          { idempotencyKey: draftIdempotencyKey(batch, message.id), threadId: message.threadId },
          store.ledger(row.rowId),
        );
        if (settled.kind === "receipt") {
          await recordDraft(row.rowId, settled.receipt, recipient, row.flags ?? [], {
            body: row.draftPreview ?? "",
            questions: row.questions ?? [],
          });
          continue;
        }
      }
      if (!(await store.reserveBudget(row.rowId, costs.draftCents))) {
        stats.budgetExhausted = true;
        break;
      }
      // Earlier messages of the same sender with no reply after them: this
      // draft answers them too (older rows are then skipped as superseded).
      const earlier = unansweredEarlier(message, thread);
      const sources = context.sourcesFor(
        [`${message.subject}\n${message.text}`, ...earlier.map((m) => m.text)]
          .join("\n")
          .slice(0, 2000),
      );
      // Meeting detection is deterministic; the plan (slots or "ask") is code.
      const meetingKind = params.meetings
        ? detectMeetingRequest(message.subject, message.text)
        : null;
      let meeting: MeetingPlan | undefined;
      if (meetingKind && params.meetings)
        meeting = await params.meetings.plan(meetingKind).catch(
          (): MeetingPlan => ({
            mode: "ask_availability",
            kind: meetingKind,
            reason: "calendar_unavailable",
          }),
        );
      const generated = await model.draft({
        message,
        thread,
        company: context.company,
        sources,
        toneSamples: await toneSamples(),
        ...(meeting ? { meeting } : {}),
        ...(earlier.length ? { earlierUnanswered: earlier.length } : {}),
      });
      await store.addUsage(row.rowId, generated.usage);
      // Strict schema check before the guard: wrong shape/oversized → failed,
      // no draft. Unknown keys (recipient, cc, send…) are stripped by zod and
      // never read anyway: the recipient is computed by code above.
      const parsedDraft = replyDraftSchema.safeParse(generated.output);
      if (!parsedDraft.success) throw new InvalidModelOutput();
      // Meeting drafts: dates are checked against the offered slots below.
      const guarded = guardDraft(parsedDraft.data, { sources, message }, { dates: !meeting });
      const allFlags = [...flags, ...guarded.issues.map((i) => `guard:${i}`)];
      if (meeting) {
        // Critique step for meetings: only code-computed slots may appear.
        const check = validateMeetingDraft(guarded.body, meeting);
        guarded.body = check.body;
        guarded.questions = [
          ...new Set([...guarded.questions, ...check.questions]),
        ].slice(0, 10);
        allFlags.push(
          meeting.mode === "slots"
            ? `meeting:slots${meeting.simulated ? ":simulated" : ""}`
            : `meeting:ask_availability:${meeting.reason}`,
          ...check.issues.map((i) => `meeting:${i}`),
        );
      }
      if (params.claimChecker)
        allFlags.push(
          ...(await runClaimCheck(guarded, sources, {
            checker: params.claimChecker,
            reserve: () => store.reserveBudget(row.rowId, costs.claimCheckCents ?? 1),
            addUsage: (usage) => store.addUsage(row.rowId, usage),
          })),
        );
      await store.update(row.rowId, {
        status: "drafting",
        flags: allFlags,
        draftPreview: guarded.body.slice(0, 1200),
        questions: guarded.questions,
        ...(meeting?.mode === "slots" ? { proposedSlots: meeting.slots } : {}),
        citations: guarded.citations.map((c) => ({
          sourceId: c.sourceId,
          sourceName: sources.find((s) => s.id === c.sourceId)?.name ?? "",
          excerpt: c.excerpt,
        })),
      });
      if (!(await store.heartbeat())) {
        stats.leaseLost = true;
        break;
      }
      const receipt = await mailbox.createReplyDraft(
        {
          idempotencyKey: draftIdempotencyKey(batch, message.id),
          threadId: message.threadId,
          messageId: message.id,
          recipient,
          body: guarded.body,
        },
        store.ledger(row.rowId),
      );
      await recordDraft(row.rowId, receipt, recipient, allFlags, guarded);
    } catch (error) {
      if (error instanceof MailboxPolicyError) throw error;
      if (error instanceof MailboxUncertainError) {
        markConversation(message, pending);
        await store.update(row.rowId, { status: "uncertain" });
        stats.uncertain++;
        continue;
      }
      // Model/provider failure: no draft, no content echoed into storage.
      await store.update(row.rowId, { status: "failed" });
      stats.failed++;
    }
  }
  return stats;
}

/**
 * Earlier messages of the same sender in the thread with no reply from the
 * owner after them, oldest first. Same sender = same From address.
 */
export function unansweredEarlier(
  message: MailMessage,
  thread: MailMessage[],
): MailMessage[] {
  const sender = message.from?.address.toLowerCase();
  if (!sender) return [];
  const lastOwnerReply = thread
    .filter((m) => m.fromOwner && !m.isDraft)
    .reduce((max, m) => (m.receivedAt > max ? m.receivedAt : max), "");
  return thread
    .filter(
      (m) =>
        m.id !== message.id &&
        !m.fromOwner &&
        !m.isDraft &&
        m.from?.address.toLowerCase() === sender &&
        m.receivedAt < message.receivedAt &&
        m.receivedAt > lastOwnerReply,
    )
    .sort((a, b) => a.receivedAt.localeCompare(b.receivedAt));
}
