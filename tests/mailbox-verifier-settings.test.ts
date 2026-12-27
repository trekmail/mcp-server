import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TrekMailClient } from "../src/client.js";
import { registerMailboxTools } from "../src/tools/mailboxes.js";

const settings = { enabled: false, monthly_limit: 1, top_up: "request", allow_external: false };
const read = { mailbox_id: 42, verifier_settings_only: true };
const write = { mailbox_id: 42, verifier_settings: settings };
const response = { data: { mailbox_id: 42, ...settings }, meta: { preview: false, purchase_available: true, request_id: "req-policy" } };
const url = "http://127.0.0.1/api/v1/mailboxes/42";
const http = vi.fn<typeof fetch>();
let client: Client;
let server: McpServer;
let config: { allowDestructive: boolean };

beforeEach(async () => {
  vi.stubGlobal("fetch", http.mockReset());
  config = { allowDestructive: true };
  server = new McpServer({ name: "test", version: "1" });
  registerMailboxTools(server, new TrekMailClient({
    baseUrl: "http://127.0.0.1", token: "test", timeoutMs: 5000, userAgent: "test",
  }), config);
  client = new Client({ name: "test", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  await client.connect(b);
});

afterEach(async () => {
  vi.unstubAllGlobals();
  await client.close();
  await server.close();
});

function call(args: Record<string, unknown>, name = "update_mailbox") {
  return client.callTool({ name, arguments: args });
}

describe("mailbox verifier policy", () => {
  it("reads only the policy and preserves metadata", async () => {
    http.mockResolvedValueOnce(Response.json(response));
    const result = await call(read, "get_mailbox");
    expect(result.isError).toBeFalsy();
    const [content] = result.content as { text: string }[];
    expect(JSON.parse(content.text)).toEqual(response);
    expect(result.structuredContent).toEqual(response);
    expect(result._meta).toEqual({ "trekmail/requestId": "req-policy" });
    expect(http).toHaveBeenCalledExactlyOnceWith(url + "/verifier-settings", expect.objectContaining({
      method: "GET", body: undefined,
    }));
  });

  it.each(["none", "request", "purchase"])("PUT sends only the complete policy (%s)", async top_up => {
    const policy = { ...settings, top_up, monthly_limit: 100000 };
    http.mockResolvedValueOnce(Response.json({ data: { mailbox_id: 42, ...policy }, meta: response.meta }));
    expect((await call({ ...write, verifier_settings: policy, idempotency_key: "same" })).isError).toBeFalsy();
    expect(http).toHaveBeenCalledExactlyOnceWith(url + "/verifier-settings", expect.objectContaining({
      method: "PUT", headers: expect.objectContaining({ "Idempotency-Key": "same" }),
      body: JSON.stringify(policy),
    }));
  });

  it("accepts a replayed PUT only when it confirms the same policy", async () => {
    const replay = { ...response, _idempotency_replay_warning: "Returned from the idempotency cache." };
    http.mockResolvedValueOnce(Response.json(response)).mockResolvedValueOnce(Response.json(replay));
    const args = { ...write, idempotency_key: "same" };
    expect((await call(args)).structuredContent).toEqual(response);
    expect((await call(args)).structuredContent).toEqual(replay);
    http.mockResolvedValueOnce(Response.json({ ...replay, data: { ...replay.data, monthly_limit: 2 } }));
    expect((await call(args)).isError).toBe(true);
    http.mockResolvedValueOnce(Response.json(replay));
    expect((await call(read, "get_mailbox")).isError).toBe(true);
  });

  it("uses fresh keys for independent changes", async () => {
    http.mockImplementation(async () => Response.json(response));
    await call(write);
    await call(write);
    const keys = http.mock.calls.map(([, init]) => new Headers(init?.headers).get("Idempotency-Key"));
    expect(keys.every(Boolean)).toBe(true);
    expect(new Set(keys).size).toBe(2);
  });

  it("rejects even false and null mixed fields before transport", async () => {
    for (const field of [{ display_name: null }, { conversation_view: false },
      { drive_access: "disabled" }, { webmail_services: { verifier: true } }]) {
      expect(await call({ ...write, ...field })).toMatchObject({
        isError: true, _meta: { "trekmail/error": {
          code: "verifier_settings_mixed", hint: expect.any(String), retryable: false,
        } },
      });
    }
    expect(http).not.toHaveBeenCalled();
  });

  it("rejects incomplete policies, wrong types, extra fields and invalid limits locally", async () => {
    for (const field of Object.keys(settings)) {
      expect((await call({ ...write, verifier_settings: { ...settings, [field]: undefined } })).isError).toBe(true);
    }
    for (const invalid of [{ enabled: 0 }, { allow_external: "false" }, { top_up: "auto" },
      { monthly_limit: 0 }, { monthly_limit: 100001 }, { monthly_limit: 1.5 }, { extra: true }]) {
      expect((await call({ ...write, verifier_settings: { ...settings, ...invalid } })).isError).toBe(true);
    }
    expect((await call({ ...write, extra: true })).isError).toBe(true);
    expect((await call({ ...read, verifier_settings_only: 1 }, "get_mailbox")).isError).toBe(true);
    expect((await call({ ...read, verifier_settings: settings }, "get_mailbox")).isError).toBe(true);
    expect(await call({ mailbox_id: 42 })).toMatchObject({
      isError: true, _meta: { "trekmail/error": { code: "empty_mailbox_update", status: 422 } },
    });
    config.allowDestructive = false;
    expect(await call(write)).toMatchObject({
      isError: true, _meta: { "trekmail/error": { code: "mailbox_writes_disabled", status: 403 } },
    });
    expect(http).not.toHaveBeenCalled();
  });

  it.each(["get_mailbox", "update_mailbox"])("fails closed on malformed %s responses", async name => {
    for (const broken of [{}, { data: response.data }, { ...response, meta: [] },
      { ...response, meta: {} }, { ...response, meta: { ...response.meta, preview: true } },
      { data: { ...response.data, top_up: "purchase" }, meta: { ...response.meta, purchase_available: false } },
      ...[{ mailbox_id: 43 }, { enabled: 1 }, { monthly_limit: 0 }, { top_up: "auto" },
        { allow_external: undefined }, { extra: true }].map(patch =>
          ({ ...response, data: { ...response.data, ...patch } }))]) {
      http.mockResolvedValueOnce(Response.json(broken));
      expect(await call(name === "get_mailbox" ? read : write, name)).toMatchObject({
        isError: true, _meta: { "trekmail/error": {
          code: "verifier_settings_unconfirmed", status: 502, retryable: false, hint: expect.any(String),
        } },
      });
    }
  });

  it("checks every saved value even when the response is well formed", async () => {
    for (const change of [{ enabled: true }, { monthly_limit: 2 }, { top_up: "none" }, { allow_external: true }]) {
      http.mockResolvedValueOnce(Response.json({ ...response, data: { ...response.data, ...change } }));
      expect(await call(write)).toMatchObject({
        isError: true, _meta: { "trekmail/error": { code: "verifier_settings_unconfirmed" } },
      });
    }
  });

  it.each(["owner_required", "verifier_purchase_unavailable"])("preserves API permission errors (%s)", async code => {
    const error = { code, message: "Not allowed", hint: "Ask the owner." };
    http.mockResolvedValueOnce(Response.json({ error }, { status: 403 }));
    expect(await call(write)).toMatchObject({
      isError: true, _meta: { "trekmail/error": { code: error.code, status: 403, hint: error.hint } },
    });
  });

  it("keeps ordinary mailbox GET and PATCH separate", async () => {
    http.mockImplementation(async () => Response.json({ data: { id: 42 } }));
    await call({ ...read, verifier_settings_only: false }, "get_mailbox");
    await call({ mailbox_id: 42, conversation_view: false });
    expect(http.mock.calls.map(([path, init]) => [path, init?.method, init?.body])).toEqual([
      [url, "GET", undefined], [url, "PATCH", '{"conversation_view":false}'],
    ]);
  });
});
