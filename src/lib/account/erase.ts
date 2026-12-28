import type { PoolClient } from "pg";

/*
 * Account / workspace deletion (GDPR erasure). Order, all-or-nothing on data:
 *
 *  1. Revoke every Composio connected account of the workspace (broker). A
 *     failure stops here: no data is erased, the owner can retry (accounts
 *     deleted before the failure stay deleted).
 *  2. Ask Stripe, per customer of this tenant: expire open Checkout Sessions,
 *     then cancel every subscription that has not ended IMMEDIATELY (not at
 *     period end): the workspace and its data no longer exist, so the service
 *     cannot continue.
 *     No automatic pro-rata refund (owner decision, see launch checklist).
 *     Invoices and the Stripe customer stay at Stripe (its own legal
 *     retention). A failure stops here: no data is erased, but the
 *     connections revoked in step 1 stay revoked (the error says so).
 *  3. Hard-delete every row of this tenant in one transaction through the
 *     SECURITY DEFINER `orbis_erase_tenant` (migration 012): owner check in SQL,
 *     deletion scoped to this tenant only, minimal audit row (hashed tenant id,
 *     date, per-table counts).
 *  4. After commit (caller): delete the Supabase Auth user when the service
 *     role key is configured and the user belongs to no other workspace; then
 *     sign out.
 *
 * The API also requires: owner role, a sign-in less than RECENT_AUTH_MS old,
 * and the typed confirmation CONFIRMATION_WORD.
 */

export const CONFIRMATION_WORD = "SUPPRIMER";
const RECENT_AUTH_MS = 15 * 60_000;

export type EraseIdentity = { userId: string; workspaceId: string; tenantId: string };
export type EraseDeps = {
  revokeConnections(tenantId: string, workspaceId: string): Promise<{ status: "revoked" | "not_configured"; revoked: number }>;
  cancelSubscription(tenantId: string): Promise<"canceled" | "none" | "not_configured">;
  eraseRows(identity: EraseIdentity): Promise<Record<string, number>>;
};
export type EraseResult = {
  connections: { status: "revoked" | "not_configured"; revoked: number };
  subscription: "canceled" | "none" | "not_configured";
  rows: Record<string, number>;
};
export class EraseError extends Error {
  constructor(
    public step: "connections" | "subscription" | "rows",
    message: string,
  ) {
    super(message);
  }
}

/** Pure checks before anything irreversible. Returns an error message or null. */
export function erasurePreconditions(input: {
  role: string;
  confirm: unknown;
  lastSignInAt: string | null | undefined;
  now?: number;
}): { status: number; error: string } | null {
  if (input.role !== "owner") return { status: 403, error: "Seul le propriétaire de l’espace peut le supprimer." };
  if (input.confirm !== CONFIRMATION_WORD)
    return { status: 400, error: `Tapez ${CONFIRMATION_WORD} pour confirmer la suppression.` };
  const at = input.lastSignInAt ? Date.parse(input.lastSignInAt) : NaN;
  if (!Number.isFinite(at) || (input.now ?? Date.now()) - at > RECENT_AUTH_MS)
    return {
      status: 401,
      error: "Pour supprimer l’espace, reconnectez-vous d’abord (connexion de moins de 15 minutes).",
    };
  return null;
}

/**
 * What already happened when a later step fails. Steps 1 and 2 act on Composio
 * and Stripe and cannot be rolled back with the database transaction, so the
 * error must never claim that nothing changed once one of them has acted.
 */
export function eraseFailureMessage(
  step: EraseError["step"],
  done: { revoked?: number; subscription?: EraseResult["subscription"] } = {},
): string {
  const retry = "Vos données sont intactes ; réessayez pour terminer la suppression.";
  if (step === "connections")
    // Accounts are deleted one by one: some may be gone before the failure.
    return `Révocation des connexions interrompue : certaines connexions de messagerie ou d’agenda ont peut-être déjà été retirées. ${retry}`;
  const revoked = done.revoked
    ? `Vos connexions de messagerie et d’agenda ont été retirées (${done.revoked}) : Orbi ne lit plus vos boîtes.`
    : "Aucune connexion de messagerie ou d’agenda n’a été retirée lors de cet essai.";
  if (step === "subscription")
    // Subscriptions are cancelled one by one, and a call that timed out may have
    // gone through: never say nothing changed.
    return `${revoked} La résiliation de l’abonnement a été interrompue : il a peut-être déjà été résilié, en tout ou en partie. ${retry}`;
  const subscription = done.subscription === "canceled" ? " L’abonnement a été résilié." : "";
  return `${revoked}${subscription} La suppression des données a échoué. ${retry} Si l’erreur persiste, contactez le support.`;
}

export async function eraseWorkspace(identity: EraseIdentity, deps: EraseDeps): Promise<EraseResult> {
  let connections: EraseResult["connections"];
  try {
    connections = await deps.revokeConnections(identity.tenantId, identity.workspaceId);
  } catch {
    throw new EraseError("connections", eraseFailureMessage("connections"));
  }
  let subscription: EraseResult["subscription"];
  try {
    subscription = await deps.cancelSubscription(identity.tenantId);
  } catch {
    throw new EraseError("subscription", eraseFailureMessage("subscription", { revoked: connections.revoked }));
  }
  let rows: Record<string, number>;
  try {
    rows = await deps.eraseRows(identity);
  } catch {
    throw new EraseError("rows", eraseFailureMessage("rows", { revoked: connections.revoked, subscription }));
  }
  return { connections, subscription, rows };
}

/** Step 3 inside the request transaction (RLS context = the owner's session). */
export async function eraseTenantRows(db: Pick<PoolClient, "query">, identity: EraseIdentity) {
  const { rows } = await db.query<{ counts: Record<string, number> }>(
    "SELECT orbis_erase_tenant($1,$2,$3) AS counts",
    [identity.workspaceId, identity.tenantId, `erase:${identity.workspaceId}`],
  );
  return rows[0]?.counts ?? {};
}

/** Minimal Stripe surface (mockable). */
type Page<T> = { data: T[]; has_more: boolean };
type StripeCancelSurface = {
  checkout: {
    sessions: {
      list(params: { customer: string; status: "open"; limit: number }): Promise<Page<{ id: string }>>;
      expire(id: string): Promise<unknown>;
    };
  };
  subscriptions: {
    list(params: { customer: string; status: "all"; limit: number }): Promise<Page<{ id: string; status: string }>>;
    cancel(
      id: string,
      params: { invoice_now: boolean; prorate: boolean },
      options: { idempotencyKey: string },
    ): Promise<{ status: string }>;
  };
};
const ENDED = new Set(["canceled", "incomplete_expired"]);
const PAGE = 100;
/**
 * Step 2 through the existing Stripe client. Stripe is asked directly, per
 * customer of this tenant, instead of trusting our own subscription row:
 *  - open Checkout Sessions (subscription or task payment) are expired first,
 *    so nobody can pay for the workspace after it is gone;
 *  - then every subscription that has not ended is cancelled, including one
 *    whose webhook has not been processed yet (no row, or an older row).
 * Any Stripe error, or more than one page of results, aborts the erasure
 * (fail closed: nothing is erased, retry is safe).
 */
export async function cancelTenantSubscription(
  db: Pick<PoolClient, "query">,
  tenantId: string,
  stripe: (() => StripeCancelSurface) | null,
): Promise<"canceled" | "none" | "not_configured"> {
  const customer = (
    await db.query<{ stripe_customer_id: string }>("SELECT stripe_customer_id FROM stripe_customers WHERE tenant_id=$1", [tenantId])
  ).rows[0]?.stripe_customer_id;
  const row = (
    await db.query<{ stripe_customer_id: string; status: string }>(
      "SELECT stripe_customer_id, status FROM stripe_subscriptions WHERE tenant_id=$1",
      [tenantId],
    )
  ).rows[0];
  const customers = [...new Set([customer, row?.stripe_customer_id].filter((id): id is string => !!id))];
  if (!customers.length) return "none";
  if (!stripe) {
    // A live subscription that cannot be cancelled blocks the erasure (it would keep billing).
    if (row && !ENDED.has(row.status)) throw new Error("STRIPE_NOT_CONFIGURED");
    return "not_configured";
  }
  const client = stripe();
  let canceled = 0;
  for (const id of customers) {
    const open = await client.checkout.sessions.list({ customer: id, status: "open", limit: PAGE });
    if (open.has_more) throw new Error("TOO_MANY_OPEN_SESSIONS");
    for (const session of open.data) await client.checkout.sessions.expire(session.id);
    const subscriptions = await client.subscriptions.list({ customer: id, status: "all", limit: PAGE });
    if (subscriptions.has_more) throw new Error("TOO_MANY_SUBSCRIPTIONS");
    for (const subscription of subscriptions.data) {
      if (ENDED.has(subscription.status)) continue;
      await client.subscriptions.cancel(
        subscription.id,
        { invoice_now: false, prorate: false },
        { idempotencyKey: `orbis-erase:${tenantId}:${subscription.id}` },
      );
      canceled++;
    }
  }
  return canceled ? "canceled" : "none";
}
