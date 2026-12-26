import { beforeEach, describe, expect, it, vi } from "vitest";

const exchangeCodeForSession = vi.fn();
const verifyOtp = vi.fn();
const updateUser = vi.fn();
const signOut = vi.fn();
const jar = new Map<string, string>();

vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: (name: string) => (jar.has(name) ? { value: jar.get(name) } : undefined),
    delete: (name: string) => jar.delete(name),
  }),
}));
vi.mock("@/lib/platform/auth", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/platform/auth")>()),
  authClient: async () => ({ auth: { exchangeCodeForSession, verifyOtp, updateUser, signOut } }),
}));

const { GET } = await import("./route");
const call = (query: string) => GET(new Request(`https://app.test/api/auth/callback${query}`));

describe("auth callback", () => {
  beforeEach(() => {
    vi.stubEnv("APP_ORIGIN", "https://app.test");
    jar.clear();
    exchangeCodeForSession.mockReset().mockResolvedValue({ error: null });
    verifyOtp.mockReset().mockResolvedValue({ error: null });
    updateUser.mockReset().mockResolvedValue({ error: null });
    signOut.mockReset().mockResolvedValue({ error: null });
  });

  const oauthUser = (provider: string, terms?: string) => ({
    data: {
      user: { app_metadata: { provider }, user_metadata: terms ? { terms_version: terms } : {} },
      session: {},
    },
    error: null,
  });

  it("signs out an account a Google « Se connecter » just opened without the CGU", async () => {
    exchangeCodeForSession.mockResolvedValue(oauthUser("google"));
    jar.set("orbis_auth_return_to", "/start");
    jar.set("orbis_workspace", "ws");
    const res = await call("?code=abc");
    expect(signOut).toHaveBeenCalled();
    expect(updateUser).not.toHaveBeenCalled();
    expect(jar.has("orbis_workspace")).toBe(false);
    expect(res.headers.get("location")).toBe("https://app.test/login?error=terms");
  });

  it("same for Microsoft (Supabase provider « azure »)", async () => {
    exchangeCodeForSession.mockResolvedValue(oauthUser("azure"));
    const res = await call("?code=abc");
    expect(signOut).toHaveBeenCalled();
    expect(res.headers.get("location")).toBe("https://app.test/login?error=terms");
  });

  it("records the CGU of an OAuth sign-up click and lets it in", async () => {
    exchangeCodeForSession.mockResolvedValue(oauthUser("google"));
    const { TERMS_VERSION } = await import("@/lib/platform/auth");
    jar.set("orbis_terms_pending", TERMS_VERSION);
    jar.set("orbis_auth_return_to", "/start");
    const res = await call("?code=abc");
    expect(signOut).not.toHaveBeenCalled();
    expect(updateUser).toHaveBeenCalledWith({
      data: expect.objectContaining({ terms_version: TERMS_VERSION }),
    });
    expect(res.headers.get("location")).toBe("https://app.test/start");
  });

  it("lets in an OAuth account whose CGU acceptance is on record", async () => {
    exchangeCodeForSession.mockResolvedValue(oauthUser("google", "cgu-2026-10-draft"));
    const res = await call("?code=abc");
    expect(signOut).not.toHaveBeenCalled();
    expect(res.headers.get("location")).toBe("https://app.test/today");
  });

  it("keeps the CGU acceptance recorded at creation (magic-link sign-up)", async () => {
    exchangeCodeForSession.mockResolvedValue(oauthUser("email", "cgu-2026-10-draft"));
    const { TERMS_VERSION } = await import("@/lib/platform/auth");
    jar.set("orbis_terms_pending", TERMS_VERSION);
    const res = await call("?code=abc");
    expect(updateUser).not.toHaveBeenCalled();
    expect(jar.has("orbis_terms_pending")).toBe(false);
    expect(res.headers.get("location")).toBe("https://app.test/today");
  });

  it("never signs out a password or magic-link account", async () => {
    exchangeCodeForSession.mockResolvedValue(oauthUser("email"));
    const res = await call("?code=abc");
    expect(signOut).not.toHaveBeenCalled();
    expect(res.headers.get("location")).toBe("https://app.test/today");
  });

  it("exchanges a PKCE code and goes to the return-to cookie", async () => {
    jar.set("orbis_auth_return_to", "/start");
    const res = await call("?code=abc");
    expect(exchangeCodeForSession).toHaveBeenCalledWith("abc");
    expect(res.headers.get("location")).toBe("https://app.test/start");
    expect(jar.has("orbis_auth_return_to")).toBe(false);
  });

  it("refuses a token_hash link: it would verify in any browser (login CSRF)", async () => {
    for (const type of ["magiclink", "email", "signup"]) {
      const res = await call(`?token_hash=attacker-token&type=${type}`);
      expect(res.headers.get("location")).toBe("https://app.test/login?error=confirmation");
    }
    expect(verifyOtp).not.toHaveBeenCalled();
    expect(exchangeCodeForSession).not.toHaveBeenCalled();
  });

  it("sends a failed exchange back to the login page", async () => {
    exchangeCodeForSession.mockResolvedValue({ error: new Error("no verifier") });
    const res = await call("?code=abc");
    expect(res.headers.get("location")).toBe("https://app.test/login?error=confirmation");
  });
});
