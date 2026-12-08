import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { TrekMailClient } from "../../src/client.js";
import { TrekMailApiError } from "../../src/errors.js";
import { registerSendingIpTools } from "../../src/tools/sending-ips.js";
import type { Config } from "../../src/config.js";

const cfg = (allowDestructive: boolean): Config => ({
  baseUrl: "x",
  apiToken: "x",
  timeoutMs: 30_000,
  userAgent: "test",
  allowDestructive,
  allowSending: false,
  allowMigration: false,
});

type Handler = (a: Record<string, unknown>) => Promise<{ isError?: boolean; content: Array<{ text: string }> }>;
type Registered = Record<string, { annotations?: { destructiveHint?: boolean } }>;

function harness(config: Config) {
  const server = new McpServer({ name: "test", version: "0.0.0" });
  const client = {
    listSendingIps: vi.fn().mockResolvedValue({ data: { account_default_ip_id: null, ips: [] } }),
    getDomainSendingIp: vi.fn().mockResolvedValue({ data: { mode: "inherit" } }),
    setDomainSendingIp: vi.fn().mockResolvedValue({ data: { mode: "dedicated" } }),
    setAccountSendingIpDefault: vi.fn().mockResolvedValue({ data: { account_default_ip_id: 3 } }),
    getDedicatedIpAddon: vi.fn().mockResolvedValue({ data: { subscription: null } }),
    getDedicatedIpPricing: vi.fn().mockResolvedValue({ data: { tiers: [] } }),
  } as unknown as TrekMailClient;

  const handlers = new Map<string, Handler>();
  const orig = server.registerTool.bind(server);
  server.registerTool = ((name: string, def: unknown, h: never) => {
    handlers.set(name, h);
    return orig(name, def as Parameters<typeof orig>[1], h);
  }) as typeof server.registerTool;

  registerSendingIpTools(server, client, config);
  return { server, client, handlers };
}

describe("sending IP tools", () => {
  let h: ReturnType<typeof harness>;

  beforeEach(() => {
    h = harness(cfg(true));
  });

  it("registers the six tools; only the two route changes are destructive", () => {
    const tools = (h.server as unknown as { _registeredTools: Registered })._registeredTools;
    expect(Object.keys(tools).sort()).toEqual([
      "get_dedicated_ip_addon", "get_dedicated_ip_pricing", "get_domain_sending_ip",
      "list_sending_ips", "set_account_sending_ip_default", "set_domain_sending_ip",
    ]);
    for (const name of ["list_sending_ips", "get_domain_sending_ip", "get_dedicated_ip_addon", "get_dedicated_ip_pricing"]) {
      expect(tools[name].annotations?.destructiveHint, name).toBeFalsy();
    }
    for (const name of ["set_domain_sending_ip", "set_account_sending_ip_default"]) {
      expect(tools[name].annotations?.destructiveHint, name).toBe(true);
    }
  });

  it("the reads call the client", async () => {
    await h.handlers.get("list_sending_ips")!({});
    expect(h.client.listSendingIps).toHaveBeenCalled();
    await h.handlers.get("get_domain_sending_ip")!({ domain_id: 7 });
    expect(h.client.getDomainSendingIp).toHaveBeenCalledWith(7);
    await h.handlers.get("get_dedicated_ip_addon")!({});
    expect(h.client.getDedicatedIpAddon).toHaveBeenCalled();
    await h.handlers.get("get_dedicated_ip_pricing")!({ quantity: 3 });
    expect(h.client.getDedicatedIpPricing).toHaveBeenCalledWith(3);
  });

  it("set_domain_sending_ip forwards mode + ip id when allowed", async () => {
    await h.handlers.get("set_domain_sending_ip")!({ domain_id: 7, mode: "dedicated", ip_id: 3 });
    expect(h.client.setDomainSendingIp).toHaveBeenCalledWith(7, { mode: "dedicated", ip_id: 3 }, expect.any(String));
  });

  it("set_account_sending_ip_default forwards an id, or null to clear", async () => {
    await h.handlers.get("set_account_sending_ip_default")!({ ip_id: 3 });
    expect(h.client.setAccountSendingIpDefault).toHaveBeenCalledWith({ ip_id: 3 }, expect.any(String));
    await h.handlers.get("set_account_sending_ip_default")!({ ip_id: null });
    expect(h.client.setAccountSendingIpDefault).toHaveBeenLastCalledWith({ ip_id: null }, expect.any(String));
  });

  it("both route changes are blocked when allowDestructive=false", async () => {
    const gated = harness(cfg(false));
    const domain = await gated.handlers.get("set_domain_sending_ip")!({ domain_id: 7, mode: "shared" });
    const account = await gated.handlers.get("set_account_sending_ip_default")!({ ip_id: null });
    expect(domain.isError).toBe(true);
    expect(account.isError).toBe(true);
    expect(gated.client.setDomainSendingIp).not.toHaveBeenCalled();
    expect(gated.client.setAccountSendingIpDefault).not.toHaveBeenCalled();
  });
});

describe("sending IP client routes", () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("each method reaches its REST route with the body the API reads", async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ data: {} }), {
      status: 200, headers: { "Content-Type": "application/json" },
    }));
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    const client = new TrekMailClient({
      baseUrl: "https://trekmail.test", token: "tm_live_testtoken", timeoutMs: 30_000, userAgent: "test",
    });

    await client.listSendingIps();
    await client.getDomainSendingIp(7);
    await client.setDomainSendingIp(7, { mode: "shared" }, "k1");
    await client.setAccountSendingIpDefault({ ip_id: null }, "k2");
    await client.getDedicatedIpAddon();
    await client.getDedicatedIpPricing();
    await client.getDedicatedIpPricing(4);

    const calls = fetchMock.mock.calls.map((call) => {
      const [input, init] = call as unknown as [string, RequestInit | undefined];
      const url = new URL(input);
      const headers = (init?.headers ?? {}) as Record<string, string>;
      return {
        route: `${init?.method ?? "GET"} ${url.pathname}${url.search}`,
        body: init?.body ? JSON.parse(String(init.body)) : undefined,
        idem: headers["Idempotency-Key"],
      };
    });
    expect(calls.map((call) => call.route)).toEqual([
      "GET /api/v1/sending-ips",
      "GET /api/v1/domains/7/sending-ip",
      "PUT /api/v1/domains/7/sending-ip",
      "PUT /api/v1/sending-ips/default",
      "GET /api/v1/dedicated-ip/addon",
      "GET /api/v1/dedicated-ip/addon/pricing",
      "GET /api/v1/dedicated-ip/addon/pricing?quantity=4",
    ]);
    expect(calls[2]).toMatchObject({ body: { mode: "shared" }, idem: "k1" });
    // Clearing the default sends an explicit null: the API requires ip_id to be present.
    expect(calls[3]).toMatchObject({ body: { ip_id: null }, idem: "k2" });
  });
});

describe("sending IP refusals", () => {
  it.each([
    ["sending_ip_not_ready", "list_sending_ips"],
    ["domain_not_on_managed_smtp", "set_domain_smtp"],
    ["sending_ip_paused", "contact support"],
    ["sending_ip_route_changed", "get_domain_sending_ip"],
  ])("%s names what to do next", (code, expected) => {
    const text = new TrekMailApiError(409, code, "Refused.").toMcpText();
    expect(text).toContain(`API Error [${code}]`);
    expect(text).toMatch(new RegExp(`\\nAction: .*${expected}`));
  });
});
