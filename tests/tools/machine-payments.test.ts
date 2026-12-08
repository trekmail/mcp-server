import { describe, it, expect, vi } from "vitest";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { TrekMailClient } from "../../src/client.js";
import { registerMachinePaymentTools } from "../../src/tools/machine-payments.js";
import { catalogEntryForTool } from "../../src/tool-catalog.js";
import { toolAnnotations } from "../../src/tool-annotations.js";

type Handler = (a: Record<string, unknown>) => Promise<{ isError?: boolean; content: Array<{ text: string }> }>;
type Registered = Record<string, { inputSchema?: { shape?: Record<string, unknown> } }>;

function harness() {
  const server = new McpServer({ name: "test", version: "0.0.0" });
  const client = {
    agentSubscribeDedicatedIp: vi.fn().mockResolvedValue({ status: "subscribed", product: "dedicated_ip", quantity: 1 }),
  } as unknown as TrekMailClient;

  const handlers = new Map<string, Handler>();
  const orig = server.registerTool.bind(server);
  server.registerTool = ((name: string, def: unknown, h: never) => {
    handlers.set(name, h);
    return orig(name, def as Parameters<typeof orig>[1], h);
  }) as typeof server.registerTool;

  registerMachinePaymentTools(server, client);
  return { server, client, handlers };
}

describe("agent_subscribe_dedicated_ip", () => {
  it("takes only the credential: one IP, no quantity to ask for", () => {
    const { server } = harness();
    const tools = (server as unknown as { _registeredTools: Registered })._registeredTools;
    expect(tools).toHaveProperty("agent_subscribe_dedicated_ip");
    expect(Object.keys(tools.agent_subscribe_dedicated_ip.inputSchema?.shape ?? {})).toEqual(["credential"]);
  });

  it("passes the credential through, and none on the first call", async () => {
    const { client, handlers } = harness();
    await handlers.get("agent_subscribe_dedicated_ip")!({ credential: 'Payment credential="abc"' });
    expect(client.agentSubscribeDedicatedIp).toHaveBeenLastCalledWith('Payment credential="abc"');
    await handlers.get("agent_subscribe_dedicated_ip")!({});
    expect(client.agentSubscribeDedicatedIp).toHaveBeenLastCalledWith(undefined);
  });

  it("is catalogued and annotated like the other purchases", () => {
    const hints = (name: string) => {
      const { title: _title, ...rest } = toolAnnotations(catalogEntryForTool(name)!);
      return rest;
    };
    // Same toolset, transports, billing:autopay capability and access as White Label.
    const { name: _a, ...dedicatedIp } = catalogEntryForTool("agent_subscribe_dedicated_ip")!;
    const { name: _b, ...whiteLabel } = catalogEntryForTool("agent_subscribe_white_label")!;
    expect(dedicatedIp).toEqual(whiteLabel);
    expect(dedicatedIp).toMatchObject({ access: "write", toolset: "core", anyOfCapabilities: ["billing:autopay"] });
    expect(hints("agent_subscribe_dedicated_ip")).toEqual(hints("agent_subscribe_white_label"));
    expect(hints("agent_subscribe_dedicated_ip").openWorldHint).toBe(true);
  });
});
