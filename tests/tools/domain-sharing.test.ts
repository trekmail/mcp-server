import { afterEach, describe, expect, it, vi } from "vitest";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { TrekMailClient } from "../../src/client.js";
import { registerMailboxTools } from "../../src/tools/mailboxes.js";
import { registerDriveTools } from "../../src/tools/drive.js";
import { hasCapabilityForTool } from "../../src/tool-catalog.js";
import { createMockFetch, getLastFetchCall, mockFetchResponse } from "../helpers/mock-fetch.js";

const publish = "drive_folder_share_with_domains";
const revoke = "drive_folder_stop_domain_sharing";
const policy = { mode: "domains", domain_ids: [7, 9] };

async function setup(allowDestructive = true) {
  const server = new McpServer({ name: "trekmail", version: "1" });
  const sdk = new Client({ name: "test", version: "1" });
  const http = createMockFetch();
  vi.stubGlobal("fetch", http);
  const client = new TrekMailClient({
    baseUrl: "https://trekmail.test", token: "tm_live_test", timeoutMs: 3000, userAgent: "test",
  });
  registerDriveTools(server, client, { allowDestructive });
  registerMailboxTools(server, client, { allowDestructive });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), sdk.connect(b)]);
  return { http, sdk, call: (name: string, args: Record<string,unknown>) => sdk.callTool({ name, arguments: args }) };
}

describe("mailbox domain sharing", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("requires both mailbox permissions and names both confirmed actions", async () => {
    const { sdk } = await setup();
    const { tools } = await sdk.listTools();
    for (const name of [publish, revoke]) {
      expect(hasCapabilityForTool(name, ["drive:mailbox:write"])).toBe(false);
      expect(hasCapabilityForTool(name, ["drive:mailbox:share"])).toBe(false);
      expect(hasCapabilityForTool(name, ["drive:mailbox:write", "drive:mailbox:share"])).toBe(true);
      const tool = tools.find(t => t.name === name)!;
      expect(tool._meta?.["openai/toolInvocation/invoking"]).toBeTruthy();
      expect(tool.annotations?.destructiveHint).toBe(true);
      expect(tool.inputSchema.required).toContain(name === publish ? "sharing_revision" : "publication_id");
    }
  });

  it("reads mailbox view and sends the revision or publication to the same mailbox URL", async () => {
    const { call, http } = await setup();
    const base = "/drive/spaces/mailbox:12/mailbox-view/folders";
    mockFetchResponse(http, { body: { data: { sharing_revision: 2 } } });
    await call("drive_browse_folder", { space: "mailbox:12", mailbox_view: true });
    expect(getLastFetchCall(http).url).toContain(base);
    for (const [tool, method, field] of [[publish,"PUT","sharing_revision"],[revoke,"DELETE","publication_id"]]) {
      mockFetchResponse(http, { body: { data: { folder_id: 5 } } });
      const answer = await call(tool, { mailbox_id: 12, folder_id: 5, [field]: 2 });
      expect(answer.isError).not.toBe(true);
      const { url, init } = getLastFetchCall(http);
      expect(url).toContain(base + "/5/domain-share");
      expect(init.method).toBe(method);
      expect(JSON.parse(String(init.body))).toEqual({ [field]: 2 });
    }
  });

  it("keeps the existing Drive level and fails if an older server ignores sharing", async () => {
    const { call, http } = await setup();
    const args = { mailbox_id: 12, drive_folder_sharing: policy };
    mockFetchResponse(http, { body: { data: { drive_access: "full" } } });
    const missing = await call("update_mailbox", args);
    expect(missing.isError).toBe(true);
    expect(JSON.stringify(missing)).toContain("drive_sharing_unconfirmed");
    mockFetchResponse(http, { body: { data: { drive_folder_sharing: policy, updated: 1 } } });
    const saved = await call("set_mailboxes_drive_access", { mailbox_ids: [12], drive_folder_sharing: policy });
    expect(saved.isError).not.toBe(true);
    expect(JSON.parse(String(getLastFetchCall(http).init.body))).toEqual({ mailbox_ids: [12], drive_folder_sharing: policy });
  });

  it("rejects invalid policies and missing publication IDs before a write", async () => {
    const { call, http } = await setup();
    for (const domain_ids of [[], [1,1], [-1]]) {
      expect((await call("update_mailbox", { mailbox_id: 12, drive_folder_sharing: { mode: "domains", domain_ids } })).isError).toBe(true);
    }
    expect((await call(revoke, { mailbox_id: 12, folder_id: 3 })).isError).toBe(true);
    expect(http).not.toHaveBeenCalled();
    const locked = await setup(false);
    expect((await locked.call(publish, { mailbox_id: 1, folder_id: 5, sharing_revision: 2 })).isError).toBe(true);
    expect(locked.http).not.toHaveBeenCalled();
  });
});
