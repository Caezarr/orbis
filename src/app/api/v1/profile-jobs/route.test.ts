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
  return new Request("http://localhost:3002/api/v1/profile-jobs", {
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
describe("POST /api/v1/profile-jobs", () => {
  it("is limited to owners and admins: it rewrites the profile every draft cites", async () => {
    await POST(request({ input: "Plombier à Lyon, dépannage et rénovation de salles de bain." }));
    expect(state.options).toEqual([{ requireRole: ["owner", "admin"] }]);
  });
  it("still rejects an empty input", async () => {
    expect((await POST(request({ input: " " }))).status).toBe(400);
  });
});
