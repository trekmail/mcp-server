import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { TrekMailClient } from "../../src/client.js";
import { registerPrivateChatTools } from "../../src/tools/private-chat.js";
import { createMockFetch } from "../helpers/mock-fetch.js";
import { catalogEntryForTool } from "../../src/tool-catalog.js";

const name = "prepare_private_chat";
const data = {
  setup_url: "https://trekmail.test/ru/tools/private-chat?minutes=15",
  guide_url: "https://trekmail.test/ru/docs/webmail-clients/private-chat",
  locale: "ru", minutes: 15, room_created: false, requires_user_action: true,
  limits: { participants: 2, name_max: 32, message_min: 1, message_max: 2000, unit: "UTF-16" },
};
const meta = { request_id: "req-example" };

describe("Private Chat browser handoff", () => {
  let client: Client;
  let server: McpServer;
  const call = (args: Record<string, unknown>) => client.callTool({ name, arguments: args });

  beforeEach(async () => {
    server = new McpServer({ name: "chat-test", version: "1" });
    registerPrivateChatTools(server, new TrekMailClient({
      baseUrl: "https://trekmail.test", token: "tm_live_chat_fixture", userAgent: "chat-test", timeoutMs: 5000,
    }));
    client = new Client({ name: "chat-test-client", version: "1" });
    const [local, remote] = InMemoryTransport.createLinkedPair();
    await server.connect(remote);
    await client.connect(local);
  });
  afterEach(async () => {
    await client.close();
    await server.close();
    vi.unstubAllGlobals();
  });

  it("is read-only for account:read, with two typed inputs and no send or destructive gate", async () => {
    expect(catalogEntryForTool(name)).toMatchObject({
      access: "read", anyOfCapabilities: ["account:read"], transports: ["stdio", "http"],
    });
    const [tool] = (await client.listTools()).tools;
    expect(tool.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false });
    expect(tool.outputSchema?.properties).toHaveProperty("meta");
    expect(Object.keys(tool.inputSchema.properties!)).toEqual(["locale", "minutes"]);
    expect(tool._meta).toHaveProperty("openai/toolInvocation/invoked");
  });

  it("returns the setup page with request metadata and makes one GET", async () => {
    const fetch = createMockFetch({ body: { data, meta } });
    vi.stubGlobal("fetch", fetch);
    const answer = await call({ locale: "ru", minutes: 15 });
    expect(answer.structuredContent).toEqual({ data, meta });
    expect(answer._meta).toEqual({ "trekmail/requestId": meta.request_id });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(String(fetch.mock.calls[0][0])).toEqual("https://trekmail.test/api/v1/private-chat/setup?locale=ru&minutes=15");
    expect(fetch.mock.calls[0][1]?.method).toEqual("GET");
  });

  it("rejects unknown inputs and values before contacting the API", async () => {
    const fetch = createMockFetch();
    vi.stubGlobal("fetch", fetch);
    for (const args of [{ locale: "xx" }, { minutes: 29 }, { invitation: "unrelated" }]) {
      expect((await call(args)).isError).toBe(true);
    }
    expect(fetch).not.toHaveBeenCalled();
  });

  it("keeps the service refusal, recovery hint and request id", async () => {
    const fetch = createMockFetch({ status: 404, body: { error: { code: "private_chat_unavailable",
      message: "Unavailable", hint: "Ask the operator.", request_id: meta.request_id, retryable: false } } });
    vi.stubGlobal("fetch", fetch);
    const answer = await call({});
    expect(answer.isError).toBe(true);
    const text = JSON.stringify(answer.content);
    for (const expected of ["private_chat_unavailable", "Ask the operator.", meta.request_id]) expect(text).toContain(expected);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(String(fetch.mock.calls[0][0])).toContain("?locale=en&minutes=30");
  });

  it("reports older API versions as unavailable without retrying", async () => {
    const fetch = createMockFetch({ status: 404, body: { message: "Not Found" } });
    vi.stubGlobal("fetch", fetch);
    const answer = await call({});
    expect(answer.isError).toBe(true);
    expect(answer._meta).toMatchObject({ "trekmail/error": {
      code: "private_chat_unavailable", retryable: false, status: 404,
    } });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("rejects unexpected chat limits", async () => {
    for (const invalid of [{ name_max: 33 }, { message_max: 4000 }]) {
      vi.stubGlobal("fetch", createMockFetch({ body: { data: { ...data, limits: { ...data.limits, ...invalid } }, meta } }));
      const answer = await call({ locale: "ru", minutes: 15 });
      expect(answer._meta).toMatchObject({ "trekmail/error": { code: "invalid_chat_setup", status: 502 } });
    }
  });

  it("does not direct callers to an unrelated service", async () => {
    const other = { ...data, setup_url: data.setup_url.replace("trekmail.test", "external.test"),
      guide_url: data.guide_url.replace("trekmail.test", "external.test") };
    vi.stubGlobal("fetch", createMockFetch({ body: { data: other, meta } }));
    const answer = await call({ locale: "ru", minutes: 15 });
    expect(answer.isError).toBe(true);
    expect(JSON.stringify(answer)).not.toContain("external.test");
  });

  it("never echoes invitation fragments returned by a mismatched service", async () => {
    vi.stubGlobal("fetch", createMockFetch({ body: { data: { ...data, setup_url: data.setup_url + "#secret" }, meta } }));
    const answer = await call({ locale: "ru", minutes: 15 });
    expect(answer.isError).toBe(true);
    expect(JSON.stringify(answer.content)).toContain("invalid_chat_setup");
    expect(JSON.stringify(answer)).not.toContain("#secret");
  });
});
