import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

/**
 * The stdio server as a user runs it: src/index.ts reads the key's effective
 * capabilities and constraints from GET /api/v1/me and registers only the
 * tools they allow. The tool-filter tests prove the filter; this proves
 * index.ts feeds it what the API says, so a member key capped by its role, a
 * key without the scope, or a key confined to some domains never sees a tool
 * it cannot use (ticket #482).
 *
 * effective_scopes is what Laravel publishes after intersecting the key with
 * the plan and, for a member's key, the member's role (ApiCapabilityResolver);
 * constraints are the key's domain and mailbox confinement.
 */
const WRITER = ["members:read", "members:write", "mailboxes:read", "mailboxes:write"];
const ALL = { domain_ids: null, mailbox_ids: null };

const KEYS: Record<string, { scopes: string[]; constraints: Record<string, unknown> }> = {
  // A Custom role that may read the team but not change it.
  tm_live_members_read_only: { scopes: ["members:read", "mailboxes:read"], constraints: ALL },
  // The owner, or a member who may manage people and mailboxes.
  tm_live_members_and_mailbox_writer: { scopes: WRITER, constraints: ALL },
  // A Client's key: its role carries no members:* scope at all, whatever the key asked for.
  tm_live_client_role: { scopes: ["domains:read", "mailboxes:read", "mailboxes:write"], constraints: { domain_ids: [7], mailbox_ids: null } },
  // The same scopes as the writer, confined to some domains: the API refuses
  // it the account-wide writes (plan D12), so they are not loaded.
  tm_live_writer_confined_to_domains: { scopes: WRITER, constraints: { domain_ids: [7], mailbox_ids: null } },
  // Confined to some mailboxes only: still allowed a client limit, not the
  // account-wide default for new mailboxes.
  tm_live_writer_confined_to_mailboxes: { scopes: WRITER, constraints: { domain_ids: null, mailbox_ids: [9] } },
  // A malformed answer counts as confined: account-wide writes stay hidden.
  tm_live_writer_malformed_constraint: { scopes: WRITER, constraints: { domain_ids: "7", mailbox_ids: null } },
};

const STORAGE_TOOLS = [
  "update_account", "list_client_limits", "set_client_limit", "remove_client_limit", "set_mailbox_storage",
];

/** GET /api/v1/messages/_me by token: what the API answers a message key. */
const MESSAGE_KEYS: Record<string, [number, unknown]> = {
  tm_msg_working: [200, { capabilities: { effective_scopes: ["messages:read"] } }],
  tm_msg_expired: [401, { error: { code: "unauthenticated", message: "Invalid or expired message token." } }],
  tm_msg_plan_too_low: [403, { error: { code: "plan_api_disabled", message: "Your plan does not include the message API." } }],
};
/** Asked to wait: ten failed sign-ins from one address in five minutes are enough. */
const BUSY = [429, { error: { code: "rate_limited", message: "Too many failed authentication attempts.", hint: "Try again in 240 seconds.", retry_after: 240, retryable: true } }] as const;
/** Not a refusal by TrekMail: a gateway page in front of it. */
const GATEWAY_FAILURES: Record<string, number> = { tm_msg_gateway_502: 502, tm_msg_gateway_403: 403 };

/** A slow answer, later than a check may take once the other key works. */
const SLOW_MS = 8_000;

let api: Server;
let baseUrl: string;
/** Checks received per token. */
let checks: Record<string, number> = {};

beforeAll(async () => {
  api = createServer((request, response) => {
    const token = (request.headers.authorization ?? "").replace(/^Bearer /, "");
    checks[token] = (checks[token] ?? 0) + 1;
    if (token.endsWith("_silent")) return;
    if (token.endsWith("_slow")) {
      const scopes = token.startsWith("tm_msg_") ? ["messages:read"] : ["mailboxes:read"];
      setTimeout(() => {
        response.writeHead(200, { "Content-Type": "application/json" });
        response.end(JSON.stringify({ capabilities: { effective_scopes: scopes } }));
      }, SLOW_MS);
      return;
    }
    if (token.endsWith("_busy")) {
      response.writeHead(BUSY[0], { "Content-Type": "application/json" });
      response.end(JSON.stringify(BUSY[1]));
      return;
    }
    if (request.url === "/api/v1/messages/_me") {
      const [status, body] = MESSAGE_KEYS[token] ?? [GATEWAY_FAILURES[token] ?? 404, "<html>gateway</html>"];
      response.writeHead(status, { "Content-Type": "application/json" });
      response.end(typeof body === "string" ? body : JSON.stringify(body));
      return;
    }
    if (request.url === "/api/v1/me" && token === "tm_live_revoked") {
      response.writeHead(401, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ error: { code: "unauthenticated", message: "Invalid or expired API token." } }));
      return;
    }
    const key = KEYS[token];
    if (request.url !== "/api/v1/me" || key === undefined) {
      response.writeHead(404, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ error: { code: "not_found", message: "Not found." } }));
      return;
    }
    response.writeHead(200, { "Content-Type": "application/json" });
    response.end(JSON.stringify({
      ok: true,
      capabilities: { effective_scopes: key.scopes, constraints: key.constraints },
    }));
  });
  await new Promise<void>((resolve) => api.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${(api.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => api.close(() => resolve()));
});

async function storageToolsFor(token: string, allowDestructive = "true"): Promise<string[]> {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [
      fileURLToPath(new URL("../node_modules/tsx/dist/cli.mjs", import.meta.url)),
      fileURLToPath(new URL("../src/index.ts", import.meta.url)),
    ],
    env: {
      TREKMAIL_BASE_URL: baseUrl,
      TREKMAIL_API_TOKEN: token,
      TREKMAIL_SCOPE_AWARE_REGISTRATION: "true",
      TREKMAIL_ALLOW_DESTRUCTIVE: allowDestructive,
      TREKMAIL_TIMEOUT_MS: "5000",
    },
    stderr: "pipe",
  });
  const client = new Client({ name: "scope-discovery-test", version: "1.0.0" });
  try {
    await client.connect(transport);
    const names = (await client.listTools()).tools.map((tool) => tool.name);
    return STORAGE_TOOLS.filter((name) => names.includes(name));
  } finally {
    await client.close();
  }
}

describe("stdio registration follows the key's discovered capabilities", () => {
  it("shows each storage tool only to a key that can use it", async () => {
    const [readOnly, writer, clientRole, writerWithoutGate, domainConfined, mailboxConfined, malformed] = await Promise.all([
      storageToolsFor("tm_live_members_read_only"),
      storageToolsFor("tm_live_members_and_mailbox_writer"),
      storageToolsFor("tm_live_client_role"),
      storageToolsFor("tm_live_members_and_mailbox_writer", "false"),
      storageToolsFor("tm_live_writer_confined_to_domains"),
      storageToolsFor("tm_live_writer_confined_to_mailboxes"),
      storageToolsFor("tm_live_writer_malformed_constraint"),
    ]);

    // members:read without members:write: the list, never a change.
    expect(readOnly).toEqual(["list_client_limits"]);
    expect(writer).toEqual(STORAGE_TOOLS);
    // The role ceiling the API applied: no client-limit tool, mailbox storage stays.
    expect(clientRole).toEqual(["set_mailbox_storage"]);
    // The destructive gate hides every write, whatever the scopes.
    expect(writerWithoutGate).toEqual(["list_client_limits"]);
    // Same scopes, confined to some domains: no account-wide write is loaded;
    // the list (its own limits) and per-mailbox storage stay.
    expect(domainConfined).toEqual(["list_client_limits", "set_mailbox_storage"]);
    expect(mailboxConfined).toEqual(["list_client_limits", "set_client_limit", "remove_client_limit", "set_mailbox_storage"]);
    expect(malformed).toEqual(["list_client_limits", "set_mailbox_storage"]);
  }, 30000);
});

/** The server as started with these keys, or the reason it did not start. */
async function start(apiToken: string | undefined, messageToken: string | undefined, timeoutMs: string | undefined = "5000") {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [
      fileURLToPath(new URL("../node_modules/tsx/dist/cli.mjs", import.meta.url)),
      fileURLToPath(new URL("../src/index.ts", import.meta.url)),
    ],
    env: {
      TREKMAIL_BASE_URL: baseUrl,
      ...(apiToken ? { TREKMAIL_API_TOKEN: apiToken } : {}),
      ...(messageToken ? { TREKMAIL_MESSAGE_TOKEN: messageToken } : {}),
      ...(timeoutMs ? { TREKMAIL_TIMEOUT_MS: timeoutMs } : {}),
    },
    stderr: "pipe",
  });
  let stderr = "";
  transport.stderr!.on("data", (chunk) => { stderr += String(chunk); });
  const client = new Client({ name: "two-keys-test", version: "1.0.0" });
  try {
    await client.connect(transport);
    const names = (await client.listTools()).tools.map((tool) => tool.name);
    return {
      account: names.includes("list_mailboxes"),
      messages: names.includes("list_messages"),
      told: client.getInstructions(),
      stderr,
    };
  } catch {
    return { failed: true, stderr };
  } finally {
    await client.close();
  }
}

describe("stdio with two keys starts on the one that works", () => {
  const ACCOUNT = "tm_live_members_read_only";

  it("loads the account tools and says a refused message key must be replaced", async () => {
    const [expired, planTooLow] = await Promise.all([start(ACCOUNT, "tm_msg_expired"), start(ACCOUNT, "tm_msg_plan_too_low")]);

    for (const [run, reason] of [[expired, "Invalid or expired message token"], [planTooLow, "Your plan does not include the message API"]] as const) {
      expect(run).toMatchObject({ account: true, messages: false });
      // To the agent as well as the log: the agent is who gets asked why the tools are gone.
      for (const text of [run.told, run.stderr]) {
        expect(text).toContain(`TREKMAIL_MESSAGE_TOKEN was refused: ${reason}.`);
        expect(text).toContain("message tools are not loaded");
        expect(text).not.toContain("tm_msg_");
      }
    }
  }, 30_000);

  it("does not call a key refused when it could not be checked", async () => {
    const runs = await Promise.all([start(ACCOUNT, "tm_msg_gateway_502"), start(ACCOUNT, "tm_msg_gateway_403")]);

    for (const run of runs) {
      expect(run).toMatchObject({ account: true, messages: false });
      expect(run.told).toContain("TREKMAIL_MESSAGE_TOKEN could not be checked");
      expect(run.told).toContain("restart the TrekMail MCP server to try again");
      expect(run.told).not.toContain("refused");
    }
  }, 30_000);

  it("does not wait long for a check that is silent or told to wait", async () => {
    checks = {};
    const startedAt = Date.now();
    // The default request timeout, as a user has it.
    const [silent, busy, otherWay] = await Promise.all([
      start(ACCOUNT, "tm_msg_silent", ""),
      start(ACCOUNT, "tm_msg_busy", ""),
      start("tm_live_silent", "tm_msg_working", ""),
    ]);

    expect(silent).toMatchObject({ account: true, messages: false });
    expect(silent.told).toMatch(/TREKMAIL_MESSAGE_TOKEN could not be checked: The check was not over after \d{4,5}ms, and the other token works\./);
    expect(busy).toMatchObject({ account: true, messages: false });
    expect(busy.told).toContain("TREKMAIL_MESSAGE_TOKEN could not be checked: Too many failed authentication attempts. Try again in 240 seconds.");
    expect(otherWay).toMatchObject({ account: false, messages: true });
    // 7 s for the checks; the rest is room for a busy machine to start Node.
    expect(Date.now() - startedAt).toBeLessThan(25_000);
    expect(checks).toMatchObject({ tm_msg_silent: 1, tm_msg_busy: 1, tm_live_silent: 1 });
  }, 90_000);

  it("waits for a slow TrekMail as long as no other key works", async () => {
    const [bothSlow, otherRefused] = await Promise.all([
      start("tm_live_slow", "tm_msg_slow", ""),
      start("tm_live_slow", "tm_msg_expired", ""),
    ]);

    expect(bothSlow).toMatchObject({ account: true, messages: true, told: undefined });
    expect(otherRefused).toMatchObject({ account: true, messages: false });
    expect(otherRefused.told).toContain("TREKMAIL_MESSAGE_TOKEN was refused");
  }, 90_000);

  it("works the other way round, and says nothing when both keys work", async () => {
    const [accountRevoked, both] = await Promise.all([start("tm_live_revoked", "tm_msg_working"), start(ACCOUNT, "tm_msg_working")]);

    expect(accountRevoked).toMatchObject({ account: false, messages: true });
    expect(accountRevoked.told).toContain("TREKMAIL_API_TOKEN was refused: Invalid or expired API token.");
    expect(both).toMatchObject({ account: true, messages: true, told: undefined });
  }, 30_000);

  it("still refuses to start without a single working key, naming each", async () => {
    const [onlyKey, bothKeys] = await Promise.all([start(undefined, "tm_msg_expired"), start("tm_live_revoked", "tm_msg_expired")]);

    expect(onlyKey.failed).toBe(true);
    expect(onlyKey.stderr).toContain("Cannot discover message token capabilities while TREKMAIL_SCOPE_AWARE_REGISTRATION=true: Invalid or expired message token.");
    expect(bothKeys.failed).toBe(true);
    expect(bothKeys.stderr).toContain("Invalid or expired API token.");
    expect(bothKeys.stderr).toContain("Invalid or expired message token.");
  }, 30_000);
});
