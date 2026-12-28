import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { TrekMailClient } from "../../src/client.js";
import { TrekMailApiError } from "../../src/errors.js";
import { registerMailboxTools } from "../../src/tools/mailboxes.js";

type Definition = { inputSchema: z.ZodRawShape | z.AnyZodObject; description: string; _meta?: Record<string, string> };
type Handler = (args: Record<string, unknown>) => Promise<CallToolResult>;

function harness(allowDestructive = true) {
  const tools = new Map<string, { definition: Definition; handler: Handler }>();
  const server = {
    registerTool(name: string, definition: Definition, handler: Handler) {
      tools.set(name, { definition, handler });
    },
  } as unknown as McpServer;
  const updateMailbox = vi.fn();
  registerMailboxTools(server, { updateMailbox } as unknown as TrekMailClient, { allowDestructive });
  const edit = tools.get("update_mailbox")!;
  const schema = edit.definition.inputSchema;
  if (!(schema instanceof z.ZodObject)) throw new Error("update_mailbox must register its strict object schema");
  return {
    tools, updateMailbox, schema,
    change: (webmail_services: unknown) => edit.handler(schema.parse({ mailbox_id: 9, webmail_services })),
  };
}

const saved = { menu: true, chat: false, notes: true, verifier: false, invoices: false };

describe("mailbox service choices", () => {
  it("describes effective settings and the brand exception", () => {
    const { tools } = harness();
    for (const name of ["list_mailboxes", "get_mailbox"]) {
      expect(tools.get(name)!.definition.description).toContain("effective webmail_services");
    }
    expect(tools.get("get_mailbox")!.definition.description).toMatch(/app_password_only.*TrekMail webmail only/);
    expect(tools.get("update_mailbox")!.definition.description).toContain("White Label");
  });

  it("preserves false, leaves other switches alone and sends a fresh operation key", async () => {
    const { tools, change, updateMailbox } = harness();
    updateMailbox.mockResolvedValue({ data: { id: 9, webmail_services: saved } });
    const patch = { chat: false, verifier: false };
    expect((await change(patch)).isError).toBeFalsy();
    expect(updateMailbox).toHaveBeenCalledWith(9, { webmail_services: patch }, expect.stringMatching(/^mcp_update_mailbox_/));
    for (const name of ["get_mailbox", "list_mailboxes", "update_mailbox"]) {
      const { definition } = tools.get(name)!;
      expect(definition.description).toContain("webmail_services");
      expect(definition._meta?.["openai/toolInvocation/invoking"]).toBeTruthy();
    }
  });

  it("rejects typos, non-boolean switches and empty updates", () => {
    const { schema } = harness();
    for (const bad of [null, {}, { chat: 1 }, { notes: "true" }, { menu: false, typo: true }]) {
      expect(schema.safeParse({ mailbox_id: 9, webmail_services: bad }).success).toBe(false);
    }
  });

  it("does not bypass the destructive switch", async () => {
    const { change, updateMailbox } = harness(false);
    expect((await change({ menu: false })).isError).toBe(true);
    expect(updateMailbox).not.toHaveBeenCalled();
  });

  it("does not claim success against an old API or a mismatched response", async () => {
    const { change, updateMailbox } = harness();
    for (const data of [{ id: 9 }, { id: 9, webmail_services: saved }, { id: 10, webmail_services: saved }]) {
      updateMailbox.mockResolvedValue({ data });
      const result = await change({ menu: false });
      expect(result.isError).toBe(true);
      expect(result._meta?.["trekmail/error"]).toMatchObject({ code: "webmail_services_unconfirmed", retryable: false });
    }
  });

  it.each([[403, "scope_blocked_by_membership"], [404, "not_found"], [422, "webmail_services_empty"]] as const)(
    "preserves API error %s including the request ID", async (status, code) => {
      const { change, updateMailbox } = harness();
      updateMailbox.mockRejectedValue(new TrekMailApiError(status, code, "Refused", {
        requestId: "qa-1", retryable: false, hint: "Check the mailbox.",
      }));
      const result = await change({ chat: false });
      expect(result.isError).toBe(true);
      expect(result._meta?.["trekmail/error"]).toEqual({
        code, status, request_id: "qa-1", retryable: false, hint: "Check the mailbox.",
      });
    },
  );
});
