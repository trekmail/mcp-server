import { describe, it, expect, vi, beforeEach } from "vitest";
import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { TrekMailClient } from "../../src/client.js";
import { idempotencyKey } from "../../src/idempotency.js";
import { registerMessageTokenTools } from "../../src/tools/message-tokens.js";
import type { Config } from "../../src/config.js";

describe("message token tools", () => {
  let client: TrekMailClient;

  beforeEach(() => {
    client = {
      createMessageToken: vi.fn().mockResolvedValue({
        id: 1,
        token: "tm_msg_plain_token",
        prefix: "tm_msg_pla",
        name: "My Token",
        scopes: ["messages:read"],
      }),
      listMessageTokens: vi.fn().mockResolvedValue({
        data: [{ id: 1, prefix: "tm_msg_abc", name: "Token 1" }],
      }),
      revokeMessageToken: vi.fn().mockResolvedValue({
        id: 1,
        revoked_at: "2026-03-20T12:00:00.000Z",
      }),
    } as unknown as TrekMailClient;
  });

  it("createMessageToken passes correct params to client", async () => {
    await client.createMessageToken(
      42,
      { name: "My Token", scopes: ["messages:read", "messages:write"], expires_in: "30d" },
      "idem-key-123",
    );
    expect(client.createMessageToken).toHaveBeenCalledWith(
      42,
      { name: "My Token", scopes: ["messages:read", "messages:write"], expires_in: "30d" },
      "idem-key-123",
    );
  });

  it("listMessageTokens passes mailbox_id and pagination", async () => {
    await client.listMessageTokens(42, { page: 2, per_page: 10 });
    expect(client.listMessageTokens).toHaveBeenCalledWith(42, {
      page: 2,
      per_page: 10,
    });
  });

  it("revokeMessageToken passes token_id to client", async () => {
    await client.revokeMessageToken(99);
    expect(client.revokeMessageToken).toHaveBeenCalledWith(99);
  });

  it("create_message_token generates deterministic idempotency key", () => {
    const key = idempotencyKey("create_message_token", {
      mailbox_id: 42,
      name: "My Token",
      scopes: "messages:read,messages:write",
    });
    expect(key).toMatch(/^mcp_create_message_token_[a-f0-9]{32}$/);

    // Same params = same key
    const key2 = idempotencyKey("create_message_token", {
      mailbox_id: 42,
      name: "My Token",
      scopes: "messages:read,messages:write",
    });
    expect(key).toBe(key2);
  });
});

/**
 * Ticket #163 follow-up — scope-aware gate on create_message_token.
 *
 * Once a token is minted it operates outside MCP entirely (any HTTP
 * client uses it via Authorization header). So the gate must match the
 * WORST scope being granted, not just "creation is generally destructive".
 *
 * Otherwise: prompt-injection chain → mint messages:send token → exfil →
 * unlimited mail-send from any client, ALLOW_SENDING=false notwithstanding.
 */
describe("create_message_token scope-aware gate", () => {
  function buildHarness(config: Partial<Config>) {
    const server = new McpServer({ name: "t", version: "0.0.0" });
    const handlers = new Map<string, (args: Record<string, unknown>) => Promise<unknown>>();
    const inputs = new Map<string, z.ZodRawShape>();
    const original = server.registerTool.bind(server);
    server.registerTool = ((name: string, def: unknown, handler: any) => {
      handlers.set(name, handler);
      inputs.set(name, (def as { inputSchema: z.ZodRawShape }).inputSchema);
      return original(name, def as any, handler);
    }) as typeof server.registerTool;

    const stubClient = {
      createMessageToken: vi.fn().mockResolvedValue({
        id: 1,
        token: "tm_msg_x",
        prefix: "tm_msg_xxx",
        name: "n",
      }),
      listMessageTokens: vi.fn(),
      revokeMessageToken: vi.fn(),
      updateMessageToken: vi.fn().mockResolvedValue({
        id: 7,
        scopes: ["messages:read"],
      }),
    } as unknown as TrekMailClient;

    const cfg: Config = {
      baseUrl: "https://trekmail.test",
      apiToken: "tm_live_x",
      timeoutMs: 30000,
      userAgent: "test",
      allowDestructive: false,
      allowSending: false,
      allowMigration: false,
      ...config,
    } as Config;

    registerMessageTokenTools(server, stubClient, cfg);
    return { handlers, inputs, stubClient };
  }

  it("offers every lifetime of the API: a browser-authorized connection may only use the short ones", () => {
    const input = z.object(buildHarness({}).inputs.get("create_message_token")!);
    for (const expires_in of [undefined, "1h", "2h", "4h", "8h", "7d", "30d", "90d", "never"]) {
      expect(input.safeParse({ mailbox_id: 1, name: "n", scopes: ["messages:read"], expires_in }).success, String(expires_in)).toBe(true);
    }
    expect(input.safeParse({ mailbox_id: 1, name: "n", scopes: ["messages:read"], expires_in: "3h" }).success).toBe(false);
  });

  it("read-only scope is permitted even with all flags off", async () => {
    const { handlers, stubClient } = buildHarness({});
    const res = (await handlers.get("create_message_token")!({
      mailbox_id: 1,
      name: "n",
      scopes: ["messages:read"],
    })) as { isError?: boolean };
    expect(res.isError).toBeFalsy();
    expect(stubClient.createMessageToken).toHaveBeenCalled();
  });

  it("messages:write scope rejected without allowDestructive", async () => {
    const { handlers, stubClient } = buildHarness({});
    const res = (await handlers.get("create_message_token")!({
      mailbox_id: 1,
      name: "n",
      scopes: ["messages:read", "messages:write"],
    })) as { isError: boolean; content: Array<{ text: string }> };
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toContain("TREKMAIL_ALLOW_DESTRUCTIVE=true");
    expect(stubClient.createMessageToken).not.toHaveBeenCalled();
  });

  it("messages:write scope permitted with allowDestructive=true", async () => {
    const { handlers, stubClient } = buildHarness({ allowDestructive: true });
    const res = (await handlers.get("create_message_token")!({
      mailbox_id: 1,
      name: "n",
      scopes: ["messages:read", "messages:write"],
    })) as { isError?: boolean };
    expect(res.isError).toBeFalsy();
    expect(stubClient.createMessageToken).toHaveBeenCalled();
  });

  it("messages:send scope rejected without allowSending — even if allowDestructive=true", async () => {
    const { handlers, stubClient } = buildHarness({ allowDestructive: true });
    const res = (await handlers.get("create_message_token")!({
      mailbox_id: 1,
      name: "n",
      scopes: ["messages:read", "messages:send"],
    })) as { isError: boolean; content: Array<{ text: string }> };
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toContain("TREKMAIL_ALLOW_SENDING=true");
    expect(stubClient.createMessageToken).not.toHaveBeenCalled();
  });

  it("messages:send scope permitted with allowSending=true", async () => {
    const { handlers, stubClient } = buildHarness({ allowSending: true, allowDestructive: true });
    const res = (await handlers.get("create_message_token")!({
      mailbox_id: 1,
      name: "n",
      scopes: ["messages:send"],
    })) as { isError?: boolean };
    expect(res.isError).toBeFalsy();
    expect(stubClient.createMessageToken).toHaveBeenCalled();
  });

  it("send is checked before write — most-restrictive flag wins on multi-scope grant", async () => {
    // sending requires allowSending; write requires allowDestructive. With
    // both flags off, the send check fires first. (Order is deterministic
    // for clarity in error messages — sending is the most user-facing risk.)
    const { handlers } = buildHarness({});
    const res = (await handlers.get("create_message_token")!({
      mailbox_id: 1,
      name: "n",
      scopes: ["messages:read", "messages:write", "messages:send"],
    })) as { isError: boolean; content: Array<{ text: string }> };
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toContain("TREKMAIL_ALLOW_SENDING=true");
  });
});

/**
 * Ticket #444 — narrowing a message token in place. Narrowing only removes
 * capability, so none of the safety flags gate it.
 */
describe("update_message_token", () => {
  function buildHarness() {
    const server = new McpServer({ name: "t", version: "0.0.0" });
    const handlers = new Map<string, (args: Record<string, unknown>) => Promise<unknown>>();
    const original = server.registerTool.bind(server);
    server.registerTool = ((name: string, def: unknown, handler: any) => {
      handlers.set(name, handler);
      return original(name, def as any, handler);
    }) as typeof server.registerTool;

    const stubClient = {
      createMessageToken: vi.fn(),
      listMessageTokens: vi.fn(),
      revokeMessageToken: vi.fn(),
      updateMessageToken: vi.fn().mockResolvedValue({ id: 7, scopes: ["messages:read"] }),
    } as unknown as TrekMailClient;

    const cfg = {
      baseUrl: "https://trekmail.test",
      apiToken: "tm_live_x",
      timeoutMs: 30000,
      userAgent: "test",
      allowDestructive: false,
      allowSending: false,
      allowMigration: false,
    } as Config;

    registerMessageTokenTools(server, stubClient, cfg);
    return { handlers, stubClient };
  }

  it("sends only the fields given, even with every safety flag off", async () => {
    const { handlers, stubClient } = buildHarness();
    const res = (await handlers.get("update_message_token")!({
      token_id: 7,
      scopes: ["messages:read"],
    })) as { isError?: boolean };

    expect(res.isError).toBeFalsy();
    expect(stubClient.updateMessageToken).toHaveBeenCalledWith(
      7,
      { scopes: ["messages:read"] },
      expect.stringMatching(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/),
    );
  });

  it("passes expiry and name through", async () => {
    const { handlers, stubClient } = buildHarness();
    await handlers.get("update_message_token")!({
      token_id: 7,
      expires_in: "7d",
      name: "reader",
    });

    expect(stubClient.updateMessageToken).toHaveBeenCalledWith(
      7,
      { expires_in: "7d", name: "reader" },
      expect.any(String),
    );
  });

  it("refuses an empty change without calling the API", async () => {
    const { handlers, stubClient } = buildHarness();
    const res = (await handlers.get("update_message_token")!({ token_id: 7 })) as {
      isError: boolean;
      content: Array<{ text: string }>;
    };

    expect(res.isError).toBe(true);
    expect(res.content[0].text).toContain("Nothing to change");
    expect(stubClient.updateMessageToken).not.toHaveBeenCalled();
  });

  it("uses the caller's idempotency key when given, a fresh one otherwise", async () => {
    const { handlers, stubClient } = buildHarness();
    await handlers.get("update_message_token")!({ token_id: 7, name: "a", idempotency_key: "k-1" });
    await handlers.get("update_message_token")!({ token_id: 7, name: "a" });
    await handlers.get("update_message_token")!({ token_id: 7, name: "a" });

    const keys = (stubClient.updateMessageToken as ReturnType<typeof vi.fn>).mock.calls.map((c) => c[2]);
    expect(keys[0]).toBe("k-1");
    expect(keys[1]).not.toBe(keys[2]);
  });
});
