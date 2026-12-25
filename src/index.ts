#!/usr/bin/env node

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { withCallBudget } from "./call-budget.js";
import { loadConfig, PACKAGE_VERSION } from "./config.js";
import { TrekMailClient, makeClientConfig } from "./client.js";
import { TrekMailApiError } from "./errors.js";
import { registerInfraTools, registerMessageTools } from "./tools/index.js";
import { withToolFilter } from "./tool-filter.js";
import { ensureToolListCapability } from "./tool-list-capability.js";
import type { ToolResourceConstraints } from "./tool-catalog.js";

const config = loadConfig();

// Create clients conditionally based on available tokens
const opsClient = config.apiToken
  ? new TrekMailClient(makeClientConfig(config, config.apiToken))
  : null;

const msgClient = config.messageToken
  ? new TrekMailClient(makeClientConfig(config, config.messageToken))
  : null;

interface DiscoveredCapabilities {
  scopes: string[];
  /** Undefined when the endpoint does not report constraints. */
  constraints?: ToolResourceConstraints;
}

function capabilitiesFrom(response: unknown): DiscoveredCapabilities {
  if (typeof response !== "object" || response === null) {
    throw new Error("Capability endpoint returned a non-object response");
  }
  const capabilities = (response as { capabilities?: unknown }).capabilities;
  if (typeof capabilities !== "object" || capabilities === null) {
    throw new Error("Capability endpoint omitted capabilities");
  }
  const scopes = (capabilities as { effective_scopes?: unknown }).effective_scopes;
  if (!Array.isArray(scopes) || !scopes.every((scope) => typeof scope === "string")) {
    throw new Error("Capability endpoint omitted effective_scopes");
  }
  return { scopes, constraints: constraintsFrom((capabilities as { constraints?: unknown }).constraints) };
}

/**
 * GET /me reports `constraints: {domain_ids, mailbox_ids}`, each null for
 * "all" or a list of ids. Null or absent means all; a list, or any malformed
 * value, counts as confined, so a bad answer hides the account-wide tools
 * rather than offering them. No constraints object at all hides nothing.
 */
function constraintsFrom(value: unknown): ToolResourceConstraints | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const ids = (candidate: unknown): readonly number[] | null => {
    if (candidate === null || candidate === undefined) return null;
    return Array.isArray(candidate)
      ? candidate.filter((id): id is number => typeof id === "number")
      : [];
  };
  const raw = value as { domain_ids?: unknown; mailbox_ids?: unknown };
  return { domainIds: ids(raw.domain_ids), mailboxIds: ids(raw.mailbox_ids) };
}

async function discoverCapabilities(
  client: TrekMailClient,
  credential: "API" | "message",
): Promise<DiscoveredCapabilities | undefined> {
  if (!config.scopeAwareRegistration) return undefined;

  try {
    const response = credential === "API"
      ? await client.getMe()
      : await client.getMessageMe();
    return capabilitiesFrom(response);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(
      `Cannot discover ${credential} token capabilities while ` +
      `TREKMAIL_SCOPE_AWARE_REGISTRATION=true: ${detail}`,
      { cause: error },
    );
  }
}

/** What is missing, why, and what to do: a refused token needs its owner, a failed check only another try. */
function missingToolsNotice(variable: string, tools: string, failure: unknown): string {
  const cause = failure instanceof Error ? failure.cause : undefined;
  // A 403 page of a proxy or firewall says nothing about the token.
  const answered = cause instanceof TrekMailApiError && cause.code !== "non_json_response";
  const refused = answered && (cause.statusCode === 401 || cause.statusCode === 403);
  const sentences = [cause instanceof Error ? cause.message : String(failure), answered ? cause.hint : undefined]
    .filter((text): text is string => Boolean(text))
    .map((text) => `${text.replace(/\.$/, "")}.`)
    .join(" ");

  return refused
    ? `${variable} was refused: ${sentences} The ${tools} tools are not loaded. Fix this or replace the token, then restart the TrekMail MCP server.`
    : `${variable} could not be checked: ${sentences} The ${tools} tools are not loaded. The token itself may be fine: restart the TrekMail MCP server to try again.`;
}

/**
 * The MCP host gets no answer from us until both checks are over, and some
 * wait only 10 s. So once one token works, the other's check, silent or told
 * to wait, may not hold back its tools: it gets until this long after the
 * start, and in any case a moment after the first. While no token works there
 * is nothing to start with, and both checks go on.
 */
const SECOND_TOKEN_MS = 7_000;
const AFTER_FIRST_TOKEN_MS = 2_000;

async function secondTokenLate(checks: Promise<unknown>[]): Promise<never> {
  const startedAt = performance.now();
  await Promise.any(checks);
  const waitMs = Math.max(AFTER_FIRST_TOKEN_MS, startedAt + SECOND_TOKEN_MS - performance.now());
  await new Promise((resolve) => setTimeout(resolve, waitMs).unref());
  const waited = Math.round(performance.now() - startedAt);
  throw new Error("The second token's check took too long", {
    cause: new Error(`The check was not over after ${waited}ms, and the other token works`),
  });
}

const [opsDiscovery, messageDiscovery] = await withCallBudget(() => {
  const ops = opsClient ? discoverCapabilities(opsClient, "API") : undefined;
  const messages = msgClient ? discoverCapabilities(msgClient, "message") : undefined;
  if (!ops || !messages) return Promise.allSettled([ops, messages]);
  const late = secondTokenLate([ops, messages]);
  return Promise.allSettled([Promise.race([ops, late]), Promise.race([messages, late])]);
});

// One token that does not work must not take away the other one's tools.
const loadOps = opsClient !== null && opsDiscovery.status === "fulfilled";
const loadMessages = msgClient !== null && messageDiscovery.status === "fulfilled";
if (!loadOps && !loadMessages) {
  const failures = [opsDiscovery, messageDiscovery].flatMap((result) => result.status === "rejected" ? [result.reason as Error] : []);
  throw failures.length === 1 ? failures[0] : new Error(failures.map((failure) => failure.message).join("\n"));
}
const notices = [
  ...(opsDiscovery.status === "rejected" ? [missingToolsNotice("TREKMAIL_API_TOKEN", "account", opsDiscovery.reason)] : []),
  ...(messageDiscovery.status === "rejected" ? [missingToolsNotice("TREKMAIL_MESSAGE_TOKEN", "message", messageDiscovery.reason)] : []),
];
for (const notice of notices) console.error(`WARNING: ${notice}`);

// The host shows the agent the instructions, not our log.
const server = new McpServer(
  { name: "TrekMail", version: PACKAGE_VERSION },
  notices.length > 0 ? { instructions: notices.join("\n") } : undefined,
);
ensureToolListCapability(server);

// Register tools based on which tokens work
if (loadOps) {
  registerInfraTools(withToolFilter(server, {
    transport: "stdio",
    toolsets: config.toolsets,
    capabilities: opsDiscovery.value?.scopes,
    constraints: opsDiscovery.value?.constraints,
    readOnly: config.readOnly,
    safety: {
      destructive: config.allowDestructive,
      sending: config.allowSending,
      migration: config.allowMigration,
    },
  }), opsClient, config);
}
if (loadMessages) {
  registerMessageTools(withToolFilter(server, {
    transport: "stdio",
    toolsets: config.toolsets,
    capabilities: messageDiscovery.value?.scopes,
    constraints: messageDiscovery.value?.constraints,
    readOnly: config.readOnly,
    safety: {
      destructive: config.allowDestructive,
      sending: config.allowSending,
      migration: config.allowMigration,
    },
  }), msgClient, config);
}

const transport = new StdioServerTransport();
await server.connect(transport);

const toolSets = [
  loadOps && "infra",
  loadMessages && "messages",
].filter(Boolean);
console.error(`TrekMail MCP Server running on stdio (tools: ${toolSets.join(", ")})`);
