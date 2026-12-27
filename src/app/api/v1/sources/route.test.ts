import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildSeed } from "@/lib/store/seed";
import type { StoreState } from "@/lib/domain/types";
const state = vi.hoisted(() => ({
  current: null as StoreState | null,
  options: [] as unknown[],
}));
vi.mock("@/lib/store/store", () => ({
  getStore: () => state.current,
  mutateStore: (fn: (s: StoreState) => unknown) => fn(state.current!),
}));
vi.mock("@/lib/platform/request", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/platform/request")>();
  return {
    ...actual,
    withWorkspaceRequest: (req: Request, cb: () => Promise<Response>, options?: unknown) => {
      state.options.push(options);
      return actual.withWorkspaceRequest(req, cb, options as never);
    },
  };
});
import { POST } from "./route";
function request(body: unknown) {
  return new Request("http://localhost:3002/api/v1/sources", {
    method: "POST",
    headers: { origin: "http://localhost:3002", "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}
beforeEach(() => {
  vi.stubEnv("ORBIS_OFFLINE_MODE", "true");
  vi.stubEnv("DATABASE_URL", "");
  vi.stubEnv("VERCEL", "");
  state.current = buildSeed();
  state.options = [];
});
afterEach(() => vi.unstubAllEnvs());
describe("POST /api/v1/sources", () => {
  it("is limited to owners and admins, like refresh/revoke", async () => {
    await POST(request({ name: "Tarifs", excerpt: "Déplacement : 45 €" }));
    expect(state.options).toEqual([{ requireRole: ["owner", "admin"] }]);
  });
  it("always stores a ready upload, whatever kind the caller sends", async () => {
    expect(
      (await POST(request({ name: "Site", excerpt: "x", kind: "website" }))).status,
    ).toBe(400);
    const before = state.current!.sources.length;
    const res = await POST(request({ name: "  Tarifs ", excerpt: " Déplacement : 45 € " }));
    expect(res.status).toBe(201);
    const [item] = state.current!.sources;
    expect(state.current!.sources).toHaveLength(before + 1);
    expect(item).toMatchObject({ name: "Tarifs", excerpt: "Déplacement : 45 €", kind: "upload", status: "ready" });
  });
  it("rejects empty or oversized fields", async () => {
    expect((await POST(request({ name: " ", excerpt: "x" }))).status).toBe(400);
    expect((await POST(request({ name: "a", excerpt: "x".repeat(20001) }))).status).toBe(400);
    expect((await POST(request(null))).status).toBe(400);
  });
});
