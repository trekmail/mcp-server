import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { TrekMailClient } from "../client.js";
import type { Config } from "../config.js";
import { operationIdempotencyKey } from "../idempotency.js";
import { callApi, errorResult } from "./util.js";

/**
 * Dedicated sending IPs: which IP each domain sends from (smtp:read and
 * smtp:write, like the domain SMTP route) and the add-on's state and prices
 * (billing:read, read-only: adding, cancelling and reactivating stay in the
 * dashboard; an agent buys the first paid IP with agent_subscribe_dedicated_ip in
 * machine-payments.ts). Every route answers 404 not_found while the platform
 * hides the feature, whatever the token's scopes.
 */
export function registerSendingIpTools(
  server: McpServer,
  client: TrekMailClient,
  config: Config,
): void {
  const domainId = z.number().int().positive().describe("The domain ID");

  server.registerTool(
    "list_sending_ips",
    {
      title: "List Sending IPs",
      description:
        "List the account's dedicated sending IPs: address, state, selectable (a domain can choose it now), hostname (its reverse-DNS name), is_account_default, and the domains that send from it. source (paid_addon, included_white_label or complimentary) is filled only for a connection with billing:read. A connection limited to some domains sees only the IPs its domains send from. Requires scope: smtp:read. A not_found error means dedicated IPs are not available on this platform.",
      inputSchema: {},
    },
    async () => callApi(() => client.listSendingIps()),
  );

  server.registerTool(
    "get_domain_sending_ip",
    {
      title: "Get Domain Sending IP",
      description:
        "Get which IP a domain sends from: mode (inherit, shared or dedicated), origin (domain, account_default or shared), the dedicated IP in use, and selectable_ips, the IPs this domain can choose now. applies is false when the domain does not send with managed SMTP, and then no IP is shown. Requires scope: smtp:read. A not_found error 'Not found.' means dedicated IPs are not available on this platform; 'Domain not found.' means the domain is outside this connection's reach.",
      inputSchema: { domain_id: domainId },
    },
    async ({ domain_id }) => callApi(() => client.getDomainSendingIp(domain_id)),
  );

  server.registerTool(
    "set_domain_sending_ip",
    {
      title: "Set Domain Sending IP",
      description:
        "Choose which IP a domain sends from: 'dedicated' (pass ip_id, an IP from list_sending_ips whose selectable is true), 'shared' (the shared IPs), or 'inherit' (follow the account default). The domain must send with managed SMTP (set_domain_smtp with smtp_mode platform). Requires TREKMAIL_ALLOW_DESTRUCTIVE=true. A not_found error 'Not found.' means dedicated IPs are not available on this platform; 'Domain not found.' or 'Sending IP not found.' means the domain or ip_id is outside this connection's reach.",
      inputSchema: {
        domain_id: domainId,
        mode: z.enum(["inherit", "shared", "dedicated"]).describe("Which IP the domain sends from"),
        ip_id: z.number().int().positive().optional().describe("Dedicated IP id (required when mode=dedicated)"),
        idempotency_key: z.string().optional(),
      },
      annotations: { destructiveHint: true },
    },
    async ({ domain_id, mode, ip_id, idempotency_key }) => {
      if (!config?.allowDestructive) {
        return errorResult("Changing a domain's sending IP is disabled. Set TREKMAIL_ALLOW_DESTRUCTIVE=true to enable.");
      }
      const idemKey = operationIdempotencyKey("set_domain_sending_ip", idempotency_key);
      return callApi(() => client.setDomainSendingIp(domain_id, { mode, ip_id }, idemKey));
    },
  );

  server.registerTool(
    "set_account_sending_ip_default",
    {
      title: "Set Account Default Sending IP",
      description:
        "Set the dedicated IP that domains on 'inherit' send from: pass ip_id (an IP from list_sending_ips whose selectable is true), or ip_id=null to clear the default. A connection limited to some domains or mailboxes cannot change it. Requires TREKMAIL_ALLOW_DESTRUCTIVE=true. A not_found error 'Not found.' means dedicated IPs are not available on this platform; 'Sending IP not found.' means ip_id is not one of this account's IPs.",
      inputSchema: {
        ip_id: z.number().int().positive().nullable().describe("Dedicated IP id, or null to clear the account default"),
        idempotency_key: z.string().optional(),
      },
      annotations: { destructiveHint: true },
    },
    async ({ ip_id, idempotency_key }) => {
      if (!config?.allowDestructive) {
        return errorResult("Changing the account default sending IP is disabled. Set TREKMAIL_ALLOW_DESTRUCTIVE=true to enable.");
      }
      const idemKey = operationIdempotencyKey("set_account_sending_ip_default", idempotency_key);
      return callApi(() => client.setAccountSendingIpDefault({ ip_id }, idemKey));
    },
  );

  server.registerTool(
    "get_dedicated_ip_addon",
    {
      title: "Get Dedicated IP Add-on",
      description:
        "Get the dedicated IP add-on: the subscription (status, quantity, monthly amount, currency, period end, whether it ends at period end), the account's IPs counted by source (paid, included_white_label, complimentary), and purchases still waiting for their IP. Requires scope: billing:read. A not_found error means the add-on is not available on this platform.",
      inputSchema: {},
    },
    async () => callApi(() => client.getDedicatedIpAddon()),
  );

  server.registerTool(
    "get_dedicated_ip_pricing",
    {
      title: "Get Dedicated IP Pricing",
      description:
        "Get dedicated IP add-on prices: the price tiers, eligibility, the allowance, max_quantity (how many more IPs the account can add now), and a monthly quote for adding quantity IPs (default 1). Amounts are in minor units of currency. Requires scope: billing:read. A not_found error means the add-on is not available on this platform.",
      inputSchema: {
        quantity: z.number().int().min(1).max(20).optional().describe("IPs to add for the quote (1-20, default 1)"),
      },
    },
    async ({ quantity }) => callApi(() => client.getDedicatedIpPricing(quantity)),
  );
}
