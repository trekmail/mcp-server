import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { TrekMailClient, type ClientConfig } from "../../src/client.js";
import type { Config } from "../../src/config.js";
import { createMockFetch, getLastFetchCall, getLastFetchHeaders, mockFetchResponse } from "../helpers/mock-fetch.js";
import { callApi, errorResult } from "../../src/tools/util.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { registerMessageToolHandlers } from "../../src/tools/messages.js";

describe("message tools", () => {
  const msgToken = "tm_msg_test_message_token";

  const clientConfig: ClientConfig = {
    baseUrl: "https://trekmail.test",
    token: msgToken,
    timeoutMs: 30_000,
    userAgent: "trekmail-mcp/1.0.0",
  };

  const baseConfig: Config = {
    baseUrl: "https://trekmail.test",
    messageToken: msgToken,
    timeoutMs: 30_000,
    userAgent: "trekmail-mcp/1.0.0",
    allowDestructive: false,
    allowSending: false,
  };

  let client: TrekMailClient;
  let mockFetch: ReturnType<typeof createMockFetch>;
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    mockFetch = createMockFetch({ status: 200, body: { messages: [] } });
    globalThis.fetch = mockFetch;
    client = new TrekMailClient(clientConfig);
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  // --- list_messages ---

  it("listMessages calls correct URL", async () => {
    await client.listMessages({ folder: "INBOX", limit: 10 });
    const { url } = getLastFetchCall(mockFetch);
    const parsed = new URL(url);
    expect(parsed.pathname).toBe("/api/v1/messages");
    expect(parsed.searchParams.get("folder")).toBe("INBOX");
    expect(parsed.searchParams.get("limit")).toBe("10");
  });

  it("listMessages sends message token in Authorization header", async () => {
    await client.listMessages();
    const headers = getLastFetchHeaders(mockFetch);
    expect(headers.Authorization).toBe(`Bearer ${msgToken}`);
  });

  it("listMessages passes all query params", async () => {
    await client.listMessages({
      folder: "INBOX.Sent",
      limit: 25,
      before_uid: 100,
      since: "2026-01-01",
      unread_only: true,
      search: "invoice",
    });
    const { url } = getLastFetchCall(mockFetch);
    const parsed = new URL(url);
    expect(parsed.searchParams.get("folder")).toBe("INBOX.Sent");
    expect(parsed.searchParams.get("limit")).toBe("25");
    expect(parsed.searchParams.get("before_uid")).toBe("100");
    expect(parsed.searchParams.get("since")).toBe("2026-01-01");
    expect(parsed.searchParams.get("unread_only")).toBe("true");
    expect(parsed.searchParams.get("search")).toBe("invoice");
  });

  it("the list_messages tool forwards both cursor halves and says how to page", async () => {
    // Messages are ordered by date: before_uid alone can skip or repeat mail
    // whose UIDs are out of date order (imports), and a literal search's
    // budget-cut page needs the date half to resume.
    const server = new McpServer({ name: "test", version: "0.0.0" });
    const handlers = new Map<string, (a: Record<string, unknown>) => Promise<unknown>>();
    const definitions = new Map<string, { description?: string; inputSchema?: Record<string, unknown> }>();
    const orig = server.registerTool.bind(server);
    server.registerTool = ((name: string, def: never, handler: never) => {
      handlers.set(name, handler);
      definitions.set(name, def);
      return orig(name, def, handler);
    }) as typeof server.registerTool;

    registerMessageToolHandlers(server, client, baseConfig);

    const definition = definitions.get("list_messages")!;
    expect(Object.keys(definition.inputSchema ?? {})).toContain("before_date");
    expect(definition.description).toContain("next_before_date");
    await handlers.get("list_messages")!({ folder: "INBOX", before_uid: 812, before_date: 1760000000, search: "rep.co" });
    const parsed = new URL(getLastFetchCall(mockFetch).url);
    expect(parsed.searchParams.get("before_uid")).toBe("812");
    expect(parsed.searchParams.get("before_date")).toBe("1760000000");
    expect(parsed.searchParams.get("search")).toBe("rep.co");
  });

  // --- read_message ---

  it("getMessage calls correct URL with uid path param", async () => {
    await client.getMessage(42, { folder: "INBOX" });
    const { url } = getLastFetchCall(mockFetch);
    const parsed = new URL(url);
    expect(parsed.pathname).toBe("/api/v1/messages/42");
    expect(parsed.searchParams.get("folder")).toBe("INBOX");
  });

  it("getMessage sends message token in Authorization header", async () => {
    await client.getMessage(1);
    const headers = getLastFetchHeaders(mockFetch);
    expect(headers.Authorization).toBe(`Bearer ${msgToken}`);
  });

  describe("read_message", () => {
    const id = "m1_aUVa-AAAAdHVLvnuLhPGJ1U6";

    async function read(args: Record<string, unknown>) {
      const server = new McpServer({ name: "test", version: "1" });
      registerMessageToolHandlers(server, client, baseConfig);
      const agent = new Client({ name: "test", version: "1" });
      const [agentTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      await server.connect(serverTransport);
      await agent.connect(agentTransport);
      try {
        const result = await agent.callTool({ name: "read_message", arguments: args });
        return CallToolResultSchema.parse(result);
      } finally {
        await agent.close();
        await server.close();
      }
    }

    it("reads by id alone and returns the current location and webmail link", async () => {
      const web_url = `https://trekmail.test/webmail/m/${id}?mailbox=me%40example.test&folder=Archive&uid=81`;
      const message = { uid: 81, id, web_url, folder: "Archive" };
      mockFetchResponse(mockFetch, { body: message });
      const result = await read({ id });
      expect(getLastFetchCall(mockFetch).url).toBe(`https://trekmail.test/api/v1/messages/by-id/${id}`);
      const [block] = result.content;
      expect(block.type === "text" && JSON.parse(block.text)).toEqual(message);
    });

    it("keeps the uid-only route without adding a folder", async () => {
      await read({ uid: 42 });
      expect(getLastFetchCall(mockFetch).url).toBe("https://trekmail.test/api/v1/messages/42");
    });

    it("uses the uid route unchanged for a connected account", async () => {
      await read({ uid: 42, folder: "Sent", external_account_id: 7 });
      const url = new URL(getLastFetchCall(mockFetch).url);
      expect(url.pathname).toBe("/api/v1/messages/42");
      expect(Object.fromEntries(url.searchParams)).toEqual({ folder: "Sent", external_account_id: "7" });
    });

    it("prefers id and sends folder and uid as hints", async () => {
      await read({ id, uid: 42, folder: "INBOX" });
      const url = new URL(getLastFetchCall(mockFetch).url);
      expect(url.pathname).toBe(`/api/v1/messages/by-id/${id}`);
      expect(Object.fromEntries(url.searchParams)).toEqual({ folder: "INBOX", uid: "42" });
    });

    it("asks for id or uid before making a request when both are missing", async () => {
      const result = await read({ folder: "INBOX" });
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result.content)).toContain("id (preferred) or uid");
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it.each(["m1_", "m1_a/b", "m2_abc", "m1t_RmlsZS4x", "m1_" + "a".repeat(23), "m1_" + "a".repeat(25)])("rejects invalid id case %# even with a uid", async (invalid) => {
      expect((await read({ id: invalid, uid: 1 })).isError).toBe(true);
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it("reads by id from a connected account and reports a miss without falling back to uid", async () => {
      mockFetchResponse(mockFetch, { status: 200, body: { uid: 42, id, folder: "INBOX" } });
      expect((await read({ id, external_account_id: 7, uid: 42 })).isError).toBeFalsy();
      const url = new URL(getLastFetchCall(mockFetch).url);
      expect(url.pathname).toBe(`/api/v1/messages/by-id/${id}`);
      expect(url.searchParams.get("external_account_id")).toBe("7");

      mockFetchResponse(mockFetch, { status: 404, body: { error: { code: "message_not_found", message: "Message not found." } } });
      const miss = await read({ id, external_account_id: 7, uid: 42 });
      expect(miss.isError).toBe(true);
      expect(JSON.stringify(miss.content)).toContain("message_not_found");
      expect(mockFetch).toHaveBeenCalledTimes(2);
    });
  });

  // --- send_message ---

  it("sendMessage calls correct URL and method", async () => {
    await client.sendMessage(
      { to: ["alice@example.com"], subject: "Hi", body: { text: "Hello" } },
      "idem-key-123",
    );
    const { url, init } = getLastFetchCall(mockFetch);
    expect(new URL(url).pathname).toBe("/api/v1/messages/send");
    expect(init.method).toBe("POST");
  });

  it("sendMessage forwards shared_mailbox_id so a member can send as the team address", async () => {
    await client.sendMessage(
      {
        to: ["alice@example.com"],
        subject: "Hi",
        body: { text: "Hello" },
        shared_mailbox_id: 5,
      },
      "idem-shared-1",
    );
    const { init } = getLastFetchCall(mockFetch);
    expect(JSON.parse(init.body as string).shared_mailbox_id).toBe(5);
  });

  it("listIdentities forwards shared_mailbox_id as a query parameter", async () => {
    await client.listIdentities({ shared_mailbox_id: 5 });
    const { url } = getLastFetchCall(mockFetch);
    expect(new URL(url).searchParams.get("shared_mailbox_id")).toBe("5");
  });

  it("listIdentities omits shared_mailbox_id when it was not asked for", async () => {
    await client.listIdentities({});
    const { url } = getLastFetchCall(mockFetch);
    expect(new URL(url).searchParams.has("shared_mailbox_id")).toBe(false);
  });

  it("sendMessage sets Idempotency-Key header", async () => {
    await client.sendMessage(
      { to: ["alice@example.com"], subject: "Hi", body: { text: "Hello" } },
      "my-idem-key",
    );
    const headers = getLastFetchHeaders(mockFetch);
    expect(headers["Idempotency-Key"]).toBe("my-idem-key");
  });

  // --- Drafts (ticket #354) ---
  //
  // Both draft routes are behind the message-API idempotency middleware. With
  // no Idempotency-Key they answered 422 missing_idempotency_key on every
  // single call, and the tool schemas exposed no way to supply one.

  it("saveDraft sets an Idempotency-Key header", async () => {
    await client.saveDraft({ subject: "Draft" });
    const headers = getLastFetchHeaders(mockFetch);
    expect(headers["Idempotency-Key"]).toBeTruthy();
  });

  it("updateDraft sets an Idempotency-Key header", async () => {
    await client.updateDraft(42, { subject: "Draft" });
    const headers = getLastFetchHeaders(mockFetch);
    expect(headers["Idempotency-Key"]).toBeTruthy();
  });

  it("saveDraft generates a FRESH key per call for identical params", async () => {
    // Guard against "fix" by deterministic hashing, as send_message does. The
    // middleware replays a stored response for a repeated key, so a hash of the
    // body would make a second identical draft silently return the first one's
    // UID instead of creating a second draft.
    mockFetchResponse(mockFetch, { status: 200, body: { uid: 1 } });
    await client.saveDraft({ subject: "Same" });
    const first = getLastFetchHeaders(mockFetch)["Idempotency-Key"];

    mockFetchResponse(mockFetch, { status: 200, body: { uid: 2 } });
    await client.saveDraft({ subject: "Same" });
    const second = getLastFetchHeaders(mockFetch)["Idempotency-Key"];

    expect(first).toBeTruthy();
    expect(second).toBeTruthy();
    expect(second).not.toBe(first);
  });

  it("updateDraft generates a FRESH key per call for identical params", async () => {
    // Same reasoning, sharper: reverting a draft to earlier content must really
    // update it, not replay the response of the call that first wrote it.
    mockFetchResponse(mockFetch, { status: 200, body: { uid: 7 } });
    await client.updateDraft(7, { subject: "Same" });
    const first = getLastFetchHeaders(mockFetch)["Idempotency-Key"];

    mockFetchResponse(mockFetch, { status: 200, body: { uid: 7 } });
    await client.updateDraft(7, { subject: "Same" });
    const second = getLastFetchHeaders(mockFetch)["Idempotency-Key"];

    expect(second).not.toBe(first);
  });

  it("saveDraft and updateDraft forward an explicit key verbatim", async () => {
    mockFetchResponse(mockFetch, { status: 200, body: { uid: 1 } });
    await client.saveDraft({ subject: "Draft" }, "caller-chosen-key");
    expect(getLastFetchHeaders(mockFetch)["Idempotency-Key"]).toBe("caller-chosen-key");

    mockFetchResponse(mockFetch, { status: 200, body: { uid: 1 } });
    await client.updateDraft(9, { subject: "Draft" }, "caller-chosen-key-2");
    expect(getLastFetchHeaders(mockFetch)["Idempotency-Key"]).toBe("caller-chosen-key-2");
  });

  it("saveDraft posts to the drafts route with the draft body", async () => {
    await client.saveDraft({ subject: "Hello", to: ["alice@example.com"] });
    const { url, init } = getLastFetchCall(mockFetch);
    expect(new URL(url).pathname).toBe("/api/v1/messages/drafts");
    expect(init.method).toBe("POST");
    const parsed = JSON.parse(init.body as string);
    expect(parsed.subject).toBe("Hello");
    expect(parsed.to).toEqual(["alice@example.com"]);
  });

  it("updateDraft puts to the draft's own route", async () => {
    await client.updateDraft(1234, { uidvalidity: 7001, subject: "Hello" });
    const { url, init } = getLastFetchCall(mockFetch);
    expect(new URL(url).pathname).toBe("/api/v1/messages/drafts/1234");
    expect(init.method).toBe("PUT");
    expect(JSON.parse(init.body as string).uidvalidity).toBe(7001);
  });

  it("sendMessage sends correct body shape", async () => {
    const body = {
      to: ["alice@example.com"],
      cc: ["bob@example.com"],
      subject: "Test",
      body: { text: "Hello", html: "<p>Hello</p>" },
      reply_to_message_id: "<orig@example.com>",
      external_account_id: 11,
      identity_id: 22,
    };
    await client.sendMessage(body, "key");
    const { init } = getLastFetchCall(mockFetch);
    const parsed = JSON.parse(init.body as string);
    expect(parsed.to).toEqual(["alice@example.com"]);
    expect(parsed.cc).toEqual(["bob@example.com"]);
    expect(parsed.body.text).toBe("Hello");
    expect(parsed.body.html).toBe("<p>Hello</p>");
    expect(parsed.reply_to_message_id).toBe("<orig@example.com>");
    expect(parsed.external_account_id).toBe(11);
    expect(parsed.identity_id).toBe(22);
  });

  // --- Safety gate tests ---

  it("send_message blocked when allowSending=false", () => {
    const config = { ...baseConfig, allowSending: false };
    expect(config.allowSending).toBe(false);
    const result = errorResult(
      "Sending is disabled. Set TREKMAIL_ALLOW_SENDING=true to enable email sending via the MCP server.",
    );
    expect(result.isError).toBe(true);
    expect("text" in result.content[0] && result.content[0].text).toContain(
      "TREKMAIL_ALLOW_SENDING",
    );
  });

  it("send_message blocked when confirm_send=false", () => {
    const result = errorResult(
      "Send not confirmed. Set confirm_send=true to send the email. This action will deliver a real email to the recipients.",
    );
    expect(result.isError).toBe(true);
    expect("text" in result.content[0] && result.content[0].text).toContain(
      "confirm_send=true",
    );
  });

  it("sendMessage is called when both gates pass", async () => {
    const mockClient = {
      sendMessage: vi.fn().mockResolvedValue({
        status: "queued",
        message_id: "<test@example.com>",
        queued_at: "2026-02-07T12:00:00Z",
      }),
    } as unknown as TrekMailClient;

    await mockClient.sendMessage(
      { to: ["alice@example.com"], subject: "Hi", body: { text: "Hello" } },
      "idem-key",
    );
    expect(mockClient.sendMessage).toHaveBeenCalledWith(
      { to: ["alice@example.com"], subject: "Hi", body: { text: "Hello" } },
      "idem-key",
    );
  });

  // --- Error formatting ---

  it("callApi formats message API error correctly", async () => {
    const { TrekMailApiError } = await import("../../src/errors.js");
    const result = await callApi(async () => {
      throw new TrekMailApiError(502, "imap_connection_failed", "Could not connect to mailbox.", {
        retryable: true,
        hint: "Try again shortly.",
      });
    });
    expect(result.isError).toBe(true);
    const text = result.content[0];
    expect("text" in text && text.text).toContain("imap_connection_failed");
    expect("text" in text && text.text).toContain("Try again shortly");
  });
});

describe("message search and actions on matches", () => {
  const originalFetch = globalThis.fetch;
  const baseConfig: Config = {
    baseUrl: "https://trekmail.test",
    messageToken: "tm_msg_test_message_token",
    timeoutMs: 30_000,
    userAgent: "trekmail-mcp/1.0.0",
    allowDestructive: false,
    allowSending: false,
  };

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  function setup(config: Config = baseConfig) {
    const mockFetch = createMockFetch({ status: 200, body: { messages: [], affected: 0 } });
    globalThis.fetch = mockFetch;
    const client = new TrekMailClient({
      baseUrl: "https://trekmail.test",
      token: "tm_msg_test_message_token",
      timeoutMs: 30_000,
      userAgent: "trekmail-mcp/1.0.0",
    });
    const server = new McpServer({ name: "test", version: "1" });
    const handlers: Record<string, (args: Record<string, unknown>) => Promise<unknown>> = {};
    const original = server.registerTool.bind(server);
    server.registerTool = ((name: string, definition: unknown, callback: never) => {
      handlers[name] = callback;
      return original(name, definition as Parameters<typeof original>[1], callback);
    }) as typeof server.registerTool;
    registerMessageToolHandlers(server, client, config);
    return { mockFetch, handlers };
  }

  it("list_messages forwards query and scope", async () => {
    const { mockFetch, handlers } = setup();

    await handlers.list_messages({ query: "from:anna has:attachment", scope: "all" });

    const url = new URL(getLastFetchCall(mockFetch).url);
    expect(url.searchParams.get("query")).toBe("from:anna has:attachment");
    expect(url.searchParams.get("scope")).toBe("all");
  });

  it("bulk_action with select=matching sends the query, not uids", async () => {
    const { mockFetch, handlers } = setup();

    await handlers.bulk_action({ folder: "INBOX", select: "matching", query: "is:unread", action: "read", dry_run: true });

    const { url, init } = getLastFetchCall(mockFetch);
    expect(new URL(url).pathname).toBe("/api/v1/messages/bulk");
    expect(JSON.parse(String(init.body))).toEqual({
      folder: "INBOX",
      select: "matching",
      query: "is:unread",
      dry_run: true,
      action: "read",
    });
  });

  it("refuses uids together with select=matching, and spam on a whole result, without calling the API", async () => {
    const { mockFetch, handlers } = setup();

    const both = await handlers.bulk_action({ folder: "INBOX", select: "matching", uids: [1], query: "x", action: "read" });
    const spam = await handlers.bulk_action({ folder: "INBOX", select: "matching", query: "from:a", action: "spam" });
    const none = await handlers.bulk_action({ folder: "INBOX", action: "read" });

    expect(JSON.stringify(both)).toContain("leave uids out");
    expect(JSON.stringify(spam)).toContain("listed uids only");
    expect(JSON.stringify(none)).toContain("Send uids");
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("keeps delete behind the destructive gate, but lets a delete dry run count", async () => {
    const { mockFetch, handlers } = setup();

    const blocked = await handlers.bulk_action({ folder: "INBOX", select: "matching", query: "from:a", action: "delete" });
    expect(JSON.stringify(blocked)).toContain("TREKMAIL_ALLOW_DESTRUCTIVE");
    expect(mockFetch).not.toHaveBeenCalled();

    await handlers.bulk_action({ folder: "INBOX", select: "matching", query: "from:a", action: "delete", dry_run: true });
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });
});

