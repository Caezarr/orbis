import { NextResponse } from "next/server";
import { cookies } from "next/headers";
import { authClient, safeReturnTo, TERMS_VERSION } from "@/lib/platform/auth";

export const runtime = "nodejs";

/**
 * Supabase redirect target for email confirmation, magic links and OAuth.
 * PKCE `code` only: the exchange needs the verifier cookie set in the browser
 * that asked for the link. A `token_hash` URL is refused on purpose: it
 * verifies in any browser, so a link built from someone else's token would
 * sign the visitor into that person's account (login CSRF), and a mailbox
 * connected next would land in the wrong workspace. Our templates use
 * `{{ .ConfirmationURL }}`, which comes back here with `?code=`.
 * The destination comes only from the httpOnly return-to cookie, through the
 * safeReturnTo allowlist.
 *
 * Supabase opens an account on the first Google/Microsoft sign-in whatever
 * button was pressed, so a « Se connecter » click with an unknown identity
 * creates an account that never saw the CGU checkbox. Such an account (opened
 * through OAuth, no recorded CGU acceptance, no pending acceptance from a
 * sign-up click) is signed out at once and sent to /start to sign up.
 */
export async function GET(request: Request) {
  const url = new URL(request.url);
  const origin = process.env.APP_ORIGIN ?? url.origin;
  const code = url.searchParams.get("code");
  if (code) {
    try {
      const client = await authClient();
      const { data, error } = await client.auth.exchangeCodeForSession(code);
      if (!error) {
        const jar = await cookies();
        const returnTo = safeReturnTo(jar.get("orbis_auth_return_to")?.value);
        jar.delete("orbis_auth_return_to");
        const termsPending = jar.get("orbis_terms_pending")?.value === TERMS_VERSION;
        jar.delete("orbis_terms_pending");
        const user = data?.user ?? data?.session?.user;
        if (!termsPending && openedWithoutTerms(user)) {
          await client.auth.signOut().catch(() => undefined);
          jar.delete("orbis_workspace");
          return NextResponse.redirect(new URL("/login?error=terms", origin));
        }
        // Sign-up click (OAuth, or a magic link reaching an account an OAuth
        // sign-in opened): record the CGU acceptance given before the redirect.
        // An acceptance already on record (set at creation) is kept as is.
        if (termsPending && !hasTerms(user)) {
          await client.auth
            .updateUser({ data: { terms_version: TERMS_VERSION, terms_accepted_at: new Date().toISOString() } })
            .catch(() => undefined);
        }
        return NextResponse.redirect(new URL(returnTo, origin));
      }
    } catch {}
  }
  return NextResponse.redirect(new URL("/login?error=confirmation", origin));
}

type CallbackUser = {
  app_metadata?: { provider?: unknown } | null;
  user_metadata?: { terms_version?: unknown } | null;
} | null | undefined;
/**
 * Account first opened through Google/Microsoft with no CGU acceptance on
 * record. Password and magic-link accounts are created only by a sign-up that
 * records it, so they are never caught here (nor older accounts made by hand).
 */
function openedWithoutTerms(user: CallbackUser) {
  if (!user) return false;
  const provider = user.app_metadata?.provider;
  if (provider !== "google" && provider !== "azure") return false;
  return !hasTerms(user);
}
function hasTerms(user: CallbackUser) {
  const terms = user?.user_metadata?.terms_version;
  return typeof terms === "string" && terms.length > 0;
}
