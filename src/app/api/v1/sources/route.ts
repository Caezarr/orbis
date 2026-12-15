import { z } from "zod";
import { withWorkspaceRequest } from "@/lib/platform/request";
import { fail, ok } from "@/lib/api/http";
import { getStore, mutateStore } from "@/lib/store/store";
import { id } from "@/lib/ids";
import { nowIso } from "@/lib/time";

export async function GET(request: Request) {
  return withWorkspaceRequest(request, async () => {
  return ok({ items: getStore().sources });
  });
}

/**
 * A pasted source is created "ready" and becomes trusted knowledge that inbox
 * drafts cite (src/lib/inbox/context.ts). So, like refresh/revoke on
 * /api/v1/sources/[id], only an owner or admin may add one, and the kind is
 * fixed server-side: a caller cannot label it "website" or "fixture".
 */
const sourceSchema = z
  .object({
    name: z.string().trim().min(1).max(200),
    excerpt: z.string().trim().min(1).max(20000),
  })
  .strict();

export async function POST(request: Request) {
  return withWorkspaceRequest(
    request,
    async () => {
      const parsed = sourceSchema.safeParse(
        await request.json().catch(() => null),
      );
      if (!parsed.success) return fail("name and excerpt required");
      const { name, excerpt } = parsed.data;
      const source = mutateStore((state) => {
        const item = {
          id: id("src"),
          tenantId: state.workspace.tenantId,
          name,
          kind: "upload" as const,
          status: "ready" as const,
          origin: `upload://${name}`,
          excerpt,
          version: id("sv"),
          required: false,
          createdAt: nowIso(),
        };
        state.sources.unshift(item);
        state.outbox.unshift({
          id: id("evt"),
          tenantId: state.workspace.tenantId,
          type: "source.ready",
          payload: { sourceId: item.id },
          createdAt: nowIso(),
        });
        return item;
      });
      return ok(source, 201);
    },
    { requireRole: ["owner", "admin"] },
  );
}
