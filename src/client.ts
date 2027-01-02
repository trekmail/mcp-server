import { randomUUID } from "node:crypto";
import { callDeadline, MIN_ATTEMPT_MS } from "./call-budget.js";
import type { Config } from "./config.js";
import { TrekMailApiError, TrekMailClientError } from "./errors.js";
import { isGatewayPage, isTimeout, isVerdict, leavesResultUnknown, withRetry } from "./retry.js";

export interface ClientConfig {
  baseUrl: string;
  token: string;
  timeoutMs: number;
  userAgent: string;
}

export type WebmailServices = Record<"menu" | "chat" | "notes" | "verifier" | "invoices", boolean>;

export type MailboxVerifierSettings = {
  enabled: boolean;
  monthly_limit: number;
  top_up: "none" | "request" | "purchase";
  allow_external: boolean;
};

export interface ListParams {
  page?: number;
  per_page?: number;
  search?: string;
}

export interface ListDomainsParams extends ListParams {
  status?: string;
}

export interface ListMailboxesParams extends ListParams {
  domain_id?: number;
  status?: string;
}

export type WhiteLabelAssignableRole =
  | "client"
  | "webmail_only"
  | "domain_admin"
  | "mailbox_operator"
  | "read_only"
  | "custom";

export type WhiteLabelMemberRole =
  | WhiteLabelAssignableRole
  | "owner"
  | "account_manager"
  | "support_agent"
  | "billing_manager";

export interface ListWhiteLabelMembersParams extends ListParams {
  role?: WhiteLabelMemberRole;
  status?: "pending" | "active" | "suspended" | "revoked";
  include_removed?: boolean;
}

export interface WhiteLabelMemberAccessParams {
  role?: WhiteLabelAssignableRole;
  all_domains?: boolean;
  domain_ids?: number[];
  permissions?: string[];
  note?: string | null;
}

export interface InviteWhiteLabelMemberParams extends WhiteLabelMemberAccessParams {
  email: string;
  role: WhiteLabelAssignableRole;
  all_domains: boolean;
}

/**
 * A White Label client storage limit: one budget in MB for these domains, and
 * optionally the client's mailbox caps (ticket #547). A cap left out keeps its
 * value (none on a new limit); null removes it.
 */
export interface ClientLimitBody {
  domain_ids: number[];
  storage_limit_mb: number;
  /** Most mailboxes, pending invitations included, the client may have. */
  max_mailboxes?: number | null;
  /** Size in MB every new mailbox gets and none may exceed; no shared storage then. */
  mailbox_size_mb?: number | null;
}

export interface CreateMailboxParams {
  domain_id: number;
  local_part: string;
  display_name?: string;
  /** Optional dedicated allocation in MB; omit for shared pool. */
  storage_allocation_mb?: number;
  /** Mail-app sign-in mode; omit for the account's default for new mailboxes. */
  client_auth_mode?: MailboxClientAuthMode;
  /** True: also issue the mailbox's first app password, returned once as app_password. */
  create_app_password?: boolean;
}

/** What mail apps (IMAP, SMTP, ManageSieve, CalDAV/CardDAV) may sign in with. */
export type MailboxClientAuthMode = "app_password_only" | "password_or_app_password";

export interface CreateInviteParams {
  domain_id: number;
  local_part: string;
  recipient_email: string;
  expires_in_hours?: number;
  /** Optional dedicated allocation in MB; omit for shared pool. */
  storage_allocation_mb?: number;
}

export interface ListInvitesParams {
  domain_id?: number;
  /** Omit for both pending and expired. */
  status?: "pending" | "expired";
  page?: number;
  per_page?: number;
}

export interface AppleMailProfileFile {
  file_name: string;
  media_type: string;
  encoding: "base64";
  content_base64: string;
  password_included: false;
}

export interface CreateInvitesBulkParams {
  domain_id: number;
  items: Array<{
    local_part: string;
    recipient_email: string;
    /** Optional target domain for this item, overriding the batch domain_id. */
    domain_id?: number;
    /** Optional dedicated allocation in MB; omit for shared pool. */
    storage_allocation_mb?: number;
  }>;
  expires_in_hours?: number;
}

export interface SetForwardingParams {
  enabled: boolean;
  targets?: string[];
  keep_copy?: boolean;
}

export interface ListMessagesParams {
  folder?: string;
  limit?: number;
  before_uid?: number;
  before_date?: number;
  since?: string;
  unread_only?: boolean;
  search?: string;
  query?: string;
  scope?: "folder" | "subtree" | "all";
  external_account_id?: number;
}

export interface StartMigrationParams {
  mailbox_id: number;
  provider: string;
  source_host: string;
  source_port: number;
  source_security: string;
  source_email: string;
  source_username?: string;
  source_password: string;
  // Audit finding #17: target_password removed. The API ignores it
  // (Dovecot uses a master-user; MigrationOrchestrationService hard-
  // codes target_password=null). Listing it here misled MCP agents
  // into thinking they needed to collect a credential they shouldn't.
  selected_folders?: string[];
  import_since?: string;
  skip_duplicates?: boolean;
}

export interface TestMigrationConnectionParams {
  source_host: string;
  source_port: number;
  source_security: string;
  source_email: string;
  source_username?: string;
  source_password: string;
}

export interface ListMigrationsParams extends ListParams {
  status?: string;
  mailbox_id?: number;
}

export interface BulkMigrationPreviewParams {
  data: string;
  provider?: string;
  source_host?: string;
  source_port?: number;
  source_security?: string;
  per_row_server?: boolean;
  folder_strategy?: string;
  import_since?: string;
  skip_duplicates?: boolean;
}

export interface StartBulkMigrationParams {
  data: string;
  provider?: string;
  source_host?: string;
  source_port?: number;
  source_security?: string;
  per_row_server?: boolean;
  folder_strategy?: string;
  import_since?: string;
  skip_duplicates?: boolean;
  name?: string;
}

export interface ListBulkMigrationsParams extends ListParams {
  status?: string;
}

export interface GetMessageParams {
  folder?: string;
  external_account_id?: number;
}

export interface GetMessageByIdParams extends GetMessageParams {
  uid?: number;
}

export interface ListTicketsParams extends ListParams {
  status?: string;
  category?: string;
}

export interface CreateTicketParams {
  subject: string;
  category: string;
  message: string;
  priority?: string;
}

/**
 * Create a ClientConfig from the shared Config + a specific token.
 */
export function makeClientConfig(config: Config, token: string): ClientConfig {
  return {
    baseUrl: config.baseUrl,
    token,
    timeoutMs: config.timeoutMs,
    userAgent: config.userAgent,
  };
}

export interface DriveSharingSetting {
  mode: "private" | "domains" | "account";
  domain_ids?: number[];
  revision?: number;
}

export class TrekMailClient {
  private readonly baseUrl: string;
  private token: string;
  private readonly timeoutMs: number;
  private readonly userAgent: string;

  constructor(config: ClientConfig) {
    this.baseUrl = config.baseUrl;
    this.token = config.token;
    this.timeoutMs = config.timeoutMs;
    this.userAgent = config.userAgent;
  }

  // --- Account ---

  async getMe(): Promise<unknown> {
    return this.request("GET", "me");
  }

  async getMessageMe(): Promise<unknown> {
    return this.request("GET", "messages/_me");
  }

  async getAccount(): Promise<unknown> {
    return this.request("GET", "account");
  }

  async updateAccount(
    body: { new_mailbox_client_auth_mode: MailboxClientAuthMode },
    idempotencyKey: string,
  ): Promise<unknown> {
    return this.request("PATCH", "account", { body, idempotencyKey });
  }

  async getBillingStatus(): Promise<unknown> {
    return this.request("GET", "billing/status");
  }

  get serviceOrigin(): string {
    return new URL(this.baseUrl).origin;
  }

  async preparePrivateChat(locale: string, minutes: number): Promise<unknown> {
    try {
      return await this.request("GET", "private-chat/setup", { query: { locale, minutes } });
    } catch (error) {
      if (error instanceof TrekMailApiError && error.statusCode === 404 && error.code !== "private_chat_unavailable") {
        throw new TrekMailApiError(404, "private_chat_unavailable", "This service does not offer Private Chat setup.",
          { hint: "Check the service version and feature availability. Do not retry automatically.", retryable: false, requestId: error.requestId });
      }
      throw error;
    }
  }

  async getSendingLimits(): Promise<unknown> {
    return this.request("GET", "sending-limits");
  }

  async listInvoices(): Promise<unknown> {
    return this.request("GET", "billing/invoices");
  }

  // --- White Label account and team access ---

  async getWhiteLabel(): Promise<unknown> {
    return this.request("GET", "white-label");
  }

  async getWhiteLabelAccessCatalog(): Promise<unknown> {
    return this.request("GET", "white-label/access-catalog");
  }

  async listWhiteLabelMembers(params?: ListWhiteLabelMembersParams): Promise<unknown> {
    return this.request("GET", "white-label/members", {
      query: params ? { ...params } : undefined,
    });
  }

  async getWhiteLabelMember(memberId: number): Promise<unknown> {
    return this.request("GET", `white-label/members/${memberId}`);
  }

  async inviteWhiteLabelMember(
    body: InviteWhiteLabelMemberParams,
    idempotencyKey: string,
  ): Promise<unknown> {
    return this.request("POST", "white-label/members", { body: { ...body }, idempotencyKey });
  }

  async updateWhiteLabelMember(
    memberId: number,
    body: WhiteLabelMemberAccessParams,
    idempotencyKey: string,
  ): Promise<unknown> {
    return this.request("PATCH", `white-label/members/${memberId}`, {
      body: { ...body },
      idempotencyKey,
    });
  }

  async suspendWhiteLabelMember(memberId: number, idempotencyKey: string): Promise<unknown> {
    return this.request("POST", `white-label/members/${memberId}:suspend`, { idempotencyKey });
  }

  async resumeWhiteLabelMember(memberId: number, idempotencyKey: string): Promise<unknown> {
    return this.request("POST", `white-label/members/${memberId}:resume`, { idempotencyKey });
  }

  async resendWhiteLabelInvitation(memberId: number, idempotencyKey: string): Promise<unknown> {
    return this.request("POST", `white-label/members/${memberId}:resend-invitation`, { idempotencyKey });
  }

  async removeWhiteLabelMember(memberId: number, idempotencyKey: string): Promise<unknown> {
    return this.request("DELETE", `white-label/members/${memberId}`, { idempotencyKey });
  }

  async restoreWhiteLabelMember(memberId: number, idempotencyKey: string): Promise<unknown> {
    return this.request("POST", `white-label/members/${memberId}:restore`, { idempotencyKey });
  }

  async listWhiteLabelActivity(params?: {
    action?: string;
    member_id?: number;
    page?: number;
    per_page?: number;
  }): Promise<unknown> {
    return this.request("GET", "white-label/activity", {
      query: params ? { ...params } : undefined,
    });
  }

  async getWhiteLabelMemberActivity(memberId: number, limit?: number): Promise<unknown> {
    return this.request("GET", `white-label/members/${memberId}/activity`, {
      query: limit ? { limit } : undefined,
    });
  }

  // --- White Label client storage limits (ticket #482) ---

  async listClientLimits(params?: { page?: number; per_page?: number }): Promise<unknown> {
    return this.request("GET", "white-label/client-limits", {
      query: params ? { ...params } : undefined,
    });
  }

  /** New limit for domains without one, or a change to the one they already share. */
  async setClientLimit(body: ClientLimitBody, idempotencyKey: string): Promise<unknown> {
    return this.request("POST", "white-label/client-limits", { body: { ...body }, idempotencyKey });
  }

  /** domain_ids, when given, replaces the limit's whole domain set. */
  async updateClientLimit(
    clientLimitId: number,
    body: Partial<ClientLimitBody>,
    idempotencyKey: string,
  ): Promise<unknown> {
    return this.request("PATCH", `white-label/client-limits/${clientLimitId}`, {
      body: { ...body },
      idempotencyKey,
    });
  }

  async removeClientLimit(clientLimitId: number, idempotencyKey: string): Promise<unknown> {
    return this.request("DELETE", `white-label/client-limits/${clientLimitId}`, { idempotencyKey });
  }

  // --- Machine payments (MPP) ---
  //
  // Each of these answers 402 with a payment challenge on the first call and
  // completes on a second call carrying a credential. The credential rides in
  // the Payment-Authorization header, NOT in Authorization, which is already
  // holding the bearer token that says which account is buying.
  //
  // Two credential types, not interchangeable: a shared payment token (spt_)
  // for one-off charges, a Stripe PaymentMethod (pm_) for subscriptions. A
  // shared payment token is consumed by its first charge and cannot back
  // recurring billing.

  async agentTopUpCredits(
    quantity: number,
    credential?: string,
    currency?: string,
  ): Promise<unknown> {
    return this.request("POST", "agent/verifier-credits/topup", {
      body: { quantity, ...(currency ? { currency } : {}) },
      headers: credential ? { "Payment-Authorization": credential } : undefined,
    });
  }

  async agentSubscribePlan(
    plan: string,
    period: string,
    credential?: string,
  ): Promise<unknown> {
    return this.request("POST", "agent/subscription", {
      body: { plan, period },
      headers: credential ? { "Payment-Authorization": credential } : undefined,
    });
  }

  async agentSubscribeDriveAddon(
    sizeGb: number,
    period: string,
    credential?: string,
  ): Promise<unknown> {
    return this.request("POST", "agent/drive-addon", {
      body: { size_gb: sizeGb, period },
      headers: credential ? { "Payment-Authorization": credential } : undefined,
    });
  }

  async agentSubscribeWhiteLabel(
    period: string,
    credential?: string,
  ): Promise<unknown> {
    return this.request("POST", "agent/white-label", {
      body: { period },
      headers: credential ? { "Payment-Authorization": credential } : undefined,
    });
  }

  async agentSubscribeDedicatedIp(credential?: string): Promise<unknown> {
    return this.request("POST", "agent/dedicated-ip", {
      body: {},
      headers: credential ? { "Payment-Authorization": credential } : undefined,
    });
  }

  async agentReissueKey(): Promise<unknown> {
    const response = await this.request("POST", "agent/key/reissue", { body: {} });
    if (response !== null && typeof response === "object"
      && "status" in response && response.status === "reissued"
      && "api_token" in response && typeof response.api_token === "string"
      && response.api_token.length > 0) {
      // Every infrastructure tool shares this client. Adopt the replacement
      // before returning, because the server has already revoked the old key.
      this.token = response.api_token;
    }
    return response;
  }

  // --- Domains ---

  async listDomains(params?: ListDomainsParams): Promise<unknown> {
    return this.request("GET", "domains", { query: params ? { ...params } : undefined });
  }

  async getDomain(id: number): Promise<unknown> {
    return this.request("GET", `domains/${id}`);
  }

  async getDomainConnectSetup(id: number): Promise<unknown> {
    return this.request("GET", `domains/${id}/domain-connect/setup`);
  }

  async getDomainAlias(domainId: number): Promise<unknown> {
    return this.request("GET", `domains/${domainId}/matching-addresses`);
  }

  async setDomainAlias(
    domainId: number,
    primaryDomainId: number,
    idempotencyKey: string,
  ): Promise<unknown> {
    return this.request("PUT", `domains/${domainId}/matching-addresses`, {
      body: { primary_domain_id: primaryDomainId },
      idempotencyKey,
    });
  }

  async removeDomainAlias(
    domainId: number,
    idempotencyKey: string,
  ): Promise<unknown> {
    return this.request("DELETE", `domains/${domainId}/matching-addresses`, {
      idempotencyKey,
    });
  }

  async createDomain(
    name: string,
    idempotencyKey: string,
    mailHosting?: "trekmail" | "external",
  ): Promise<unknown> {
    return this.request("POST", "domains", {
      body: mailHosting ? { name, mail_hosting: mailHosting } : { name },
      idempotencyKey,
    });
  }

  async deleteDomain(
    id: number,
    idempotencyKey: string,
  ): Promise<unknown> {
    return this.request("DELETE", `domains/${id}`, { idempotencyKey });
  }

  async updateDomainCatchAll(
    domainId: number,
    enabled: boolean,
    destination?: string | null,
  ): Promise<unknown> {
    return this.request("PATCH", `domains/${domainId}/catch-all`, {
      body: { enabled, destination },
    });
  }

  async listForwardingAddresses(domainId: number): Promise<unknown> {
    return this.request("GET", `domains/${domainId}/forwarding-addresses`);
  }

  async getForwardingAddressLog(
    domainId: number,
    forwardingAddressId: number,
    limit?: number,
  ): Promise<unknown> {
    const query = limit === undefined ? "" : `?limit=${limit}`;
    return this.request(
      "GET",
      `domains/${domainId}/forwarding-addresses/${forwardingAddressId}/log${query}`,
    );
  }

  async createForwardingAddress(
    domainId: number,
    localPart: string,
    recipients: string[],
    isActive: boolean,
    idempotencyKey: string,
  ): Promise<unknown> {
    return this.request("POST", `domains/${domainId}/forwarding-addresses`, {
      body: { local_part: localPart, recipients, is_active: isActive },
      idempotencyKey,
    });
  }

  async updateForwardingAddress(
    domainId: number,
    addressId: number,
    body: { recipients?: string[]; is_active?: boolean },
  ): Promise<unknown> {
    return this.request(
      "PATCH",
      `domains/${domainId}/forwarding-addresses/${addressId}`,
      { body },
    );
  }

  async deleteForwardingAddress(
    domainId: number,
    addressId: number,
    idempotencyKey: string,
  ): Promise<unknown> {
    return this.request(
      "DELETE",
      `domains/${domainId}/forwarding-addresses/${addressId}`,
      { idempotencyKey },
    );
  }

  async updateDomainMailHosting(
    domainId: number,
    mailHosting: "trekmail" | "external",
    confirmMailboxesStopReceiving?: boolean,
  ): Promise<unknown> {
    return this.request("PATCH", `domains/${domainId}/mail-hosting`, {
      body: {
        mail_hosting: mailHosting,
        ...(confirmMailboxesStopReceiving
          ? { confirm_mailboxes_stop_receiving: true }
          : {}),
      },
    });
  }

  async retryDomainDkim(
    domainId: number,
    idempotencyKey: string,
  ): Promise<unknown> {
    return this.request("POST", `domains/${domainId}/dkim:retry`, {
      idempotencyKey,
    });
  }

  async updateDomainNote(
    domainId: number,
    note: string | null,
  ): Promise<unknown> {
    return this.request("PATCH", `domains/${domainId}/note`, {
      body: { note },
    });
  }

  async bulkAddDomains(
    domains: string[],
    idempotencyKey: string,
  ): Promise<unknown> {
    return this.request("POST", "domains:bulk-add", {
      body: { domains },
      idempotencyKey,
    });
  }

  async getDomainSignature(domainId: number): Promise<unknown> {
    return this.request("GET", `domains/${domainId}/signature`);
  }

  async updateDomainSignature(
    domainId: number,
    body: {
      signature_mode: "off" | "default" | "enforced";
      signature_position?: "before_reply" | "after_reply";
      signature_html?: string | null;
    },
  ): Promise<unknown> {
    return this.request("PATCH", `domains/${domainId}/signature`, { body });
  }

  // --- Per-domain Branding / White Label Lite ---

  async getDomainBranding(domainId: number): Promise<unknown> {
    return this.request("GET", `domains/${domainId}/branding`);
  }

  async setDomainBranding(
    domainId: number,
    body: Record<string, unknown>,
    idempotencyKey: string,
  ): Promise<unknown> {
    return this.request("PATCH", `domains/${domainId}/branding`, { body, idempotencyKey });
  }

  async verifyDomainBrandingDns(domainId: number, idempotencyKey: string): Promise<unknown> {
    return this.request("POST", `domains/${domainId}/branding/verify-dns`, { idempotencyKey });
  }

  async createBrandingPreview(domainId: number, idempotencyKey: string): Promise<unknown> {
    return this.request("POST", `domains/${domainId}/branding/preview`, { idempotencyKey });
  }

  async removeDomainBranding(
    domainId: number,
    scope?: "domain" | "all",
    idempotencyKey?: string,
  ): Promise<unknown> {
    return this.request("DELETE", `domains/${domainId}/branding`, {
      query: scope ? { scope } : undefined,
      idempotencyKey,
    });
  }

  async setDomainBrandLogo(
    domainId: number,
    slot: "light" | "dark" | "favicon",
    contentBase64: string,
    idempotencyKey: string,
  ): Promise<unknown> {
    return this.request("PUT", `domains/${domainId}/branding/logo/${slot}`, {
      body: { content_base64: contentBase64 },
      idempotencyKey,
    });
  }

  async removeDomainBrandLogo(
    domainId: number,
    slot: "light" | "dark" | "favicon",
    idempotencyKey: string,
  ): Promise<unknown> {
    return this.request("DELETE", `domains/${domainId}/branding/logo/${slot}`, { idempotencyKey });
  }

  // --- DNS ---

  async getDnsRequirements(domainId: number): Promise<unknown> {
    return this.request("GET", `domains/${domainId}/dns-requirements`);
  }

  async dnsRecheck(
    domainId: number,
    idempotencyKey: string,
  ): Promise<unknown> {
    return this.request("POST", `domains/${domainId}/dns-recheck`, {
      idempotencyKey,
    });
  }

  async getDnsCheck(checkId: number): Promise<unknown> {
    return this.request("GET", `dns-checks/${checkId}`);
  }

  // --- Mailboxes ---

  async listMailboxes(params?: ListMailboxesParams): Promise<unknown> {
    return this.request("GET", "mailboxes", { query: params ? { ...params } : undefined });
  }

  async getMailbox(id: number): Promise<unknown> {
    return this.request("GET", `mailboxes/${id}`);
  }

  async getMailboxVerifierSettings(id: number): Promise<unknown> {
    return this.request("GET", `mailboxes/${id}/verifier-settings`);
  }

  async putMailboxVerifierSettings(
    id: number,
    settings: MailboxVerifierSettings,
    idempotencyKey: string,
  ): Promise<unknown> {
    return this.request("PUT", `mailboxes/${id}/verifier-settings`, {
      body: settings,
      idempotencyKey,
    });
  }

  async getMailClientSetup(id: number, locale?: string): Promise<unknown> {
    return this.request("GET", `mailboxes/${id}/client-setup`, {
      query: locale ? { lang: locale } : undefined,
    });
  }

  async getAppleMailProfile(
    id: number,
    locale?: string,
  ): Promise<AppleMailProfileFile> {
    return this.requestBinary(
      `mailboxes/${id}/apple-mail-profile`,
      locale ? { lang: locale } : undefined,
    );
  }

  async changeMailboxPassword(
    mailboxId: number,
    password: string,
    idempotencyKey: string,
  ): Promise<unknown> {
    return this.request("POST", `mailboxes/${mailboxId}/password`, {
      body: { password },
      idempotencyKey,
    });
  }

  // --- Mailbox app passwords (mail-app sign-in) ---

  async listMailboxAppPasswords(mailboxId: number): Promise<unknown> {
    return this.request("GET", `mailboxes/${mailboxId}/app-passwords`);
  }

  async createMailboxAppPassword(
    mailboxId: number,
    name: string,
    idempotencyKey: string,
  ): Promise<unknown> {
    return this.request("POST", `mailboxes/${mailboxId}/app-passwords`, {
      body: { name },
      idempotencyKey,
    });
  }

  async rotateMailboxAppPassword(
    mailboxId: number,
    appPasswordId: number,
    idempotencyKey: string,
  ): Promise<unknown> {
    return this.request(
      "POST",
      `mailboxes/${mailboxId}/app-passwords/${appPasswordId}:rotate`,
      { idempotencyKey },
    );
  }

  async revokeMailboxAppPassword(
    mailboxId: number,
    appPasswordId: number,
    idempotencyKey: string,
  ): Promise<unknown> {
    return this.request(
      "DELETE",
      `mailboxes/${mailboxId}/app-passwords/${appPasswordId}`,
      { idempotencyKey },
    );
  }

  async setMailboxClientAuthMode(
    mailboxId: number,
    mode: MailboxClientAuthMode,
    idempotencyKey: string,
  ): Promise<unknown> {
    return this.request("POST", `mailboxes/${mailboxId}:client-auth-mode`, {
      body: { mode },
      idempotencyKey,
    });
  }

  async setMailboxesClientAuthMode(
    body: {
      mode: MailboxClientAuthMode;
      mailbox_ids?: number[];
      domain_id?: number;
      all?: boolean;
    },
    idempotencyKey: string,
  ): Promise<unknown> {
    return this.request("POST", "mailboxes:client-auth-mode", { body, idempotencyKey });
  }

  async updateMailboxNote(
    mailboxId: number,
    note: string | null,
  ): Promise<unknown> {
    return this.request("PATCH", `mailboxes/${mailboxId}/note`, {
      body: { note },
    });
  }

  async updateMailbox(
    mailboxId: number,
    fields: {
      display_name?: string | null;
      conversation_view?: boolean;
      drive_access?: "full" | "attachments_only" | "disabled";
      drive_folder_sharing?: DriveSharingSetting;
      webmail_services?: Partial<WebmailServices>;
    },
    idempotencyKey: string,
  ): Promise<unknown> {
    return this.request("PATCH", `mailboxes/${mailboxId}`, {
      body: fields,
      idempotencyKey,
    });
  }

  /** A fixed size in MB, or null for shared storage (sent as an explicit null). */
  async setMailboxStorage(
    mailboxId: number,
    storageAllocationMb: number | null,
    idempotencyKey: string,
  ): Promise<unknown> {
    return this.request("PATCH", `mailboxes/${mailboxId}/storage`, {
      body: { storage_allocation_mb: storageAllocationMb },
      idempotencyKey,
    });
  }

  async setMailboxesDriveAccess(
    body: {
      drive_access?: "full" | "attachments_only" | "disabled";
      drive_folder_sharing?: DriveSharingSetting;
      mailbox_ids?: number[];
      domain_id?: number;
      all?: boolean;
    },
    idempotencyKey: string,
  ): Promise<unknown> {
    return this.request("POST", "mailboxes:drive-access", {
      body,
      idempotencyKey,
    });
  }

  async suspendMailboxLogin(
    mailboxId: number,
    reason: string | undefined,
    idempotencyKey: string,
  ): Promise<unknown> {
    return this.request("POST", `mailboxes/${mailboxId}:suspend-login`, {
      body: reason === undefined ? {} : { reason },
      idempotencyKey,
    });
  }

  async resumeMailboxLogin(
    mailboxId: number,
    idempotencyKey: string,
  ): Promise<unknown> {
    return this.request("POST", `mailboxes/${mailboxId}:resume-login`, {
      idempotencyKey,
    });
  }

  async setMailboxesLoginAccess(
    body: {
      login_suspended: boolean;
      reason?: string;
      mailbox_ids?: number[];
      domain_id?: number;
      all?: boolean;
    },
    idempotencyKey: string,
  ): Promise<unknown> {
    return this.request("POST", "mailboxes:login-access", {
      body,
      idempotencyKey,
    });
  }

  async pauseMailbox(
    mailboxId: number,
    idempotencyKey: string,
  ): Promise<unknown> {
    return this.request("POST", `mailboxes/${mailboxId}:pause`, {
      idempotencyKey,
    });
  }

  async resumeMailbox(
    mailboxId: number,
    idempotencyKey: string,
  ): Promise<unknown> {
    return this.request("POST", `mailboxes/${mailboxId}:resume`, {
      idempotencyKey,
    });
  }

  async enableImap(
    mailboxId: number,
    password: string,
    idempotencyKey: string,
  ): Promise<unknown> {
    return this.request("POST", `mailboxes/${mailboxId}/enable-imap`, {
      body: { password },
      idempotencyKey,
    });
  }

  async bulkCreateMailboxes(
    items: Array<{
      domain_id: number;
      local_part: string;
      password?: string;
      /** Optional dedicated allocation in MB; omit for shared pool. */
      storage_allocation_mb?: number;
    }>,
    idempotencyKey: string,
    passwordMode?: "user_supplied" | "generated_one_time",
    createAppPassword?: boolean,
  ): Promise<unknown> {
    return this.request("POST", "mailboxes:bulk", {
      body: {
        items,
        ...(passwordMode ? { password_mode: passwordMode } : {}),
        ...(createAppPassword !== undefined ? { create_app_password: createAppPassword } : {}),
      },
      idempotencyKey,
    });
  }

  async createMailboxGeneratedPassword(
    params: CreateMailboxParams,
    idempotencyKey: string,
  ): Promise<unknown> {
    return this.request("POST", "mailboxes", {
      body: { ...params, password_mode: "generated_one_time" },
      idempotencyKey,
    });
  }

  // --- Invites ---

  async createInvite(
    params: CreateInviteParams,
    idempotencyKey: string,
  ): Promise<unknown> {
    return this.request("POST", "mailboxes/invites", {
      body: { ...params },
      idempotencyKey,
    });
  }

  async createInvitesBulk(
    params: CreateInvitesBulkParams,
    idempotencyKey: string,
  ): Promise<unknown> {
    return this.request("POST", "mailboxes/invites:bulk", {
      body: { ...params },
      idempotencyKey,
    });
  }

  async listInvites(params?: ListInvitesParams): Promise<unknown> {
    return this.request("GET", "mailboxes/invites", {
      query: params ? { ...params } : undefined,
    });
  }

  async getInvite(inviteId: number): Promise<unknown> {
    return this.request("GET", `mailboxes/invites/${inviteId}`);
  }

  async resendInvite(inviteId: number, idempotencyKey: string): Promise<unknown> {
    return this.request("POST", `mailboxes/invites/${inviteId}:resend`, { idempotencyKey });
  }

  async cancelInvite(inviteId: number, idempotencyKey: string): Promise<unknown> {
    return this.request("DELETE", `mailboxes/invites/${inviteId}`, { idempotencyKey });
  }

  // --- Forwarding ---

  async getForwarding(mailboxId: number): Promise<unknown> {
    return this.request("GET", `mailboxes/${mailboxId}/forwarding`);
  }

  async setForwarding(
    mailboxId: number,
    params: SetForwardingParams,
    idempotencyKey: string,
  ): Promise<unknown> {
    return this.request("PUT", `mailboxes/${mailboxId}/forwarding`, {
      body: { ...params },
      idempotencyKey,
    });
  }

  // --- Mail Rules (Filters) ---

  async listMailRules(mailboxId: number): Promise<unknown> {
    return this.request("GET", `mailboxes/${mailboxId}/rules`);
  }

  async getMailRule(mailboxId: number, ruleId: number): Promise<unknown> {
    return this.request("GET", `mailboxes/${mailboxId}/rules/${ruleId}`);
  }

  async createMailRule(
    mailboxId: number,
    params: Record<string, unknown>,
    idempotencyKey: string,
  ): Promise<unknown> {
    return this.request("POST", `mailboxes/${mailboxId}/rules`, {
      body: params,
      idempotencyKey,
    });
  }

  async updateMailRule(
    mailboxId: number,
    ruleId: number,
    params: Record<string, unknown>,
    idempotencyKey: string,
  ): Promise<unknown> {
    return this.request("PUT", `mailboxes/${mailboxId}/rules/${ruleId}`, {
      body: params,
      idempotencyKey,
    });
  }

  async deleteMailRule(mailboxId: number, ruleId: number): Promise<unknown> {
    return this.request("DELETE", `mailboxes/${mailboxId}/rules/${ruleId}`, {
      idempotencyKey: randomUUID(),
    });
  }

  async reorderMailRules(
    mailboxId: number,
    order: number[],
  ): Promise<unknown> {
    return this.request("PATCH", `mailboxes/${mailboxId}/rules/reorder`, {
      body: { order },
    });
  }

  // --- Auto-Reply ---

  async getAutoReply(mailboxId: number): Promise<unknown> {
    return this.request("GET", `mailboxes/${mailboxId}/auto-reply`);
  }

  async setAutoReply(
    mailboxId: number,
    params: Record<string, unknown>,
    idempotencyKey: string,
  ): Promise<unknown> {
    return this.request("PUT", `mailboxes/${mailboxId}/auto-reply`, {
      body: params,
      idempotencyKey,
    });
  }

  // --- Aliases ---

  async listAliases(mailboxId: number): Promise<unknown> {
    return this.request("GET", `mailboxes/${mailboxId}/aliases`);
  }

  async createAlias(
    mailboxId: number,
    params: { local_part: string; domain_id: number; can_receive?: boolean; can_send?: boolean },
    idempotencyKey: string,
  ): Promise<unknown> {
    return this.request("POST", `mailboxes/${mailboxId}/aliases`, {
      body: { ...params },
      idempotencyKey,
    });
  }

  async updateAlias(
    mailboxId: number,
    aliasId: number,
    params: { can_receive?: boolean; can_send?: boolean; is_active?: boolean },
  ): Promise<unknown> {
    return this.request("PATCH", `mailboxes/${mailboxId}/aliases/${aliasId}`, {
      body: { ...params },
    });
  }

  async deleteAlias(
    mailboxId: number,
    aliasId: number,
    idempotencyKey: string,
  ): Promise<unknown> {
    return this.request("DELETE", `mailboxes/${mailboxId}/aliases/${aliasId}`, {
      idempotencyKey,
    });
  }

  // --- Shared mailbox members ---

  async listSharedMailboxMembers(mailboxId: number): Promise<unknown> {
    return this.request("GET", `mailboxes/${mailboxId}/members`);
  }

  async addSharedMailboxMember(
    mailboxId: number,
    params: { member_mailbox_id: number; can_read?: boolean; can_send?: boolean },
    idempotencyKey: string,
  ): Promise<unknown> {
    return this.request("POST", `mailboxes/${mailboxId}/members`, {
      body: { ...params },
      idempotencyKey,
    });
  }

  async updateSharedMailboxMember(
    mailboxId: number,
    memberId: number,
    params: { can_read?: boolean; can_send?: boolean; custom_label?: string },
  ): Promise<unknown> {
    return this.request("PATCH", `mailboxes/${mailboxId}/members/${memberId}`, {
      body: { ...params },
    });
  }

  async removeSharedMailboxMember(
    mailboxId: number,
    memberId: number,
    idempotencyKey: string,
  ): Promise<unknown> {
    return this.request("DELETE", `mailboxes/${mailboxId}/members/${memberId}`, {
      idempotencyKey,
    });
  }

  // --- Shared mailbox lifecycle ---

  async createSharedMailbox(
    params: {
      domain_id: number;
      local_part: string;
      display_name: string;
      member_mailbox_ids: number[];
      storage_shared?: boolean;
      storage_mb?: number;
    },
    idempotencyKey: string,
  ): Promise<unknown> {
    return this.request("POST", "shared-mailboxes", {
      body: { ...params },
      idempotencyKey,
    });
  }

  async convertMailboxToShared(
    mailboxId: number,
    params: { member_mailbox_ids: number[] },
    idempotencyKey: string,
  ): Promise<unknown> {
    return this.request("POST", `mailboxes/${mailboxId}/convert-to-shared`, {
      body: { ...params },
      idempotencyKey,
    });
  }

  async convertSharedMailboxToRegular(
    mailboxId: number,
    params: { password: string },
    idempotencyKey: string,
  ): Promise<unknown> {
    return this.request("POST", `mailboxes/${mailboxId}/convert-to-regular`, {
      body: { ...params },
      idempotencyKey,
    });
  }

  // --- Raw Sieve ---

  async getSieveScript(mailboxId: number): Promise<unknown> {
    return this.request("GET", `mailboxes/${mailboxId}/sieve`);
  }

  async uploadSieveScript(
    mailboxId: number,
    script: string,
    idempotencyKey: string,
  ): Promise<unknown> {
    return this.request("PUT", `mailboxes/${mailboxId}/sieve`, {
      body: { script },
      idempotencyKey,
    });
  }

  // --- Delete Intents ---

  async createDeleteIntent(
    mailboxId: number,
    idempotencyKey: string,
  ): Promise<unknown> {
    return this.request("POST", `mailboxes/${mailboxId}:delete-intent`, {
      idempotencyKey,
    });
  }

  async confirmDeleteIntent(
    intentId: number,
    idempotencyKey: string,
  ): Promise<unknown> {
    return this.request("POST", `delete-intents/${intentId}:confirm`, {
      idempotencyKey,
      headers: { "X-Confirm-Delete": "true" },
    });
  }

  async restoreMailbox(
    mailboxId: number,
    idempotencyKey: string,
  ): Promise<unknown> {
    return this.request("POST", `mailboxes/${mailboxId}:restore`, {
      idempotencyKey,
    });
  }

  // --- Migrations ---

  async testMigrationConnection(params: TestMigrationConnectionParams, idempotencyKey: string): Promise<unknown> {
    return this.request("POST", "migrations/test-connection", {
      body: { ...params },
      idempotencyKey,
    });
  }

  async listMigrations(params?: ListMigrationsParams): Promise<unknown> {
    return this.request("GET", "migrations", { query: params ? { ...params } : undefined });
  }

  async getMigration(id: number): Promise<unknown> {
    return this.request("GET", `migrations/${id}`);
  }

  async startMigration(params: StartMigrationParams, idempotencyKey: string): Promise<unknown> {
    return this.request("POST", "migrations", {
      body: { ...params },
      idempotencyKey,
    });
  }

  async cancelMigration(id: number, idempotencyKey: string): Promise<unknown> {
    return this.request("POST", `migrations/${id}:cancel`, { idempotencyKey });
  }

  async retryMigration(id: number, idempotencyKey: string): Promise<unknown> {
    return this.request("POST", `migrations/${id}:retry`, { idempotencyKey });
  }

  async deleteMigration(id: number, idempotencyKey: string): Promise<unknown> {
    return this.request("DELETE", `migrations/${id}`, { idempotencyKey });
  }

  // --- Bulk Migrations ---

  async previewBulkMigration(params: BulkMigrationPreviewParams, idempotencyKey: string): Promise<unknown> {
    return this.request("POST", "migrations/bulk/preview", {
      body: { ...params },
      idempotencyKey,
    });
  }

  async startBulkMigration(params: StartBulkMigrationParams, idempotencyKey: string): Promise<unknown> {
    return this.request("POST", "migrations/bulk", {
      body: { ...params },
      idempotencyKey,
    });
  }

  async listBulkMigrations(params?: ListBulkMigrationsParams): Promise<unknown> {
    return this.request("GET", "migrations/bulk", { query: params ? { ...params } : undefined });
  }

  async getBulkMigration(id: number): Promise<unknown> {
    return this.request("GET", `migrations/bulk/${id}`);
  }

  async cancelBulkMigration(id: number): Promise<unknown> {
    return this.request("POST", `migrations/bulk/${id}:cancel`);
  }

  async retryBulkMigration(id: number): Promise<unknown> {
    return this.request("POST", `migrations/bulk/${id}:retry`);
  }

  async resumeBulkMigration(id: number): Promise<unknown> {
    return this.request("POST", `migrations/bulk/${id}:resume`);
  }

  async deleteBulkMigration(id: number): Promise<unknown> {
    return this.request("DELETE", `migrations/bulk/${id}`, {
      idempotencyKey: randomUUID(),
    });
  }

  async updateBulkMigrationJobPassword(
    batchId: number,
    jobId: number,
    sourcePassword: string,
  ): Promise<unknown> {
    return this.request("PATCH", `migrations/bulk/${batchId}/jobs/${jobId}/password`, {
      body: { source_password: sourcePassword },
    });
  }

  // --- Tickets ---

  async listTickets(params?: ListTicketsParams): Promise<unknown> {
    return this.request("GET", "tickets", { query: params ? { ...params } : undefined });
  }

  async getTicket(id: number): Promise<unknown> {
    return this.request("GET", `tickets/${id}`);
  }

  async getTicketMessages(ticketId: number): Promise<unknown> {
    return this.request("GET", `tickets/${ticketId}/messages`);
  }

  async createTicket(params: CreateTicketParams, idempotencyKey: string): Promise<unknown> {
    return this.request("POST", "tickets", {
      body: { ...params },
      idempotencyKey,
    });
  }

  async replyToTicket(ticketId: number, message: string, idempotencyKey: string): Promise<unknown> {
    return this.request("POST", `tickets/${ticketId}/reply`, {
      body: { message },
      idempotencyKey,
    });
  }

  async closeTicket(ticketId: number, idempotencyKey: string): Promise<unknown> {
    return this.request("POST", `tickets/${ticketId}:close`, { idempotencyKey });
  }

  // --- SMTP ---

  async getSmtpConfig(): Promise<unknown> {
    return this.request("GET", "smtp");
  }

  // Account-wide default outbound route (Domain-SMTP).
  async getAccountSmtpDefault(): Promise<unknown> {
    return this.request("GET", "smtp/default");
  }

  async setAccountSmtpDefault(
    params: {
      smtp_mode: string;
      smtp_connection_id?: number;
      apply_to_all?: boolean;
    },
    idempotencyKey: string,
  ): Promise<unknown> {
    return this.request("PUT", "smtp/default", {
      body: { ...params },
      idempotencyKey,
    });
  }

  async updateSmtpConfig(
    params: {
      mode: string;
      host?: string;
      port?: number;
      encryption?: string;
      username?: string;
      password?: string;
    },
    idempotencyKey: string,
  ): Promise<unknown> {
    return this.request("PUT", "smtp", {
      body: { ...params },
      idempotencyKey,
    });
  }

  async deleteSmtpConnection(id: number, idempotencyKey?: string): Promise<unknown> {
    return this.request("DELETE", `smtp/${id}`, { idempotencyKey });
  }

  async testSmtp(
    params: {
      host: string;
      port: number;
      encryption: string;
      username: string;
      password: string;
    },
    idempotencyKey: string,
  ): Promise<unknown> {
    return this.request("POST", "smtp:test", {
      body: { ...params },
      idempotencyKey,
    });
  }

  async getSmtpTestStatus(jobId: string): Promise<unknown> {
    return this.request("GET", `smtp:test-status/${jobId}`);
  }

  // --- Per-domain SMTP (Domain-SMTP feature) ---

  async getDomainSmtp(domainId: number): Promise<unknown> {
    return this.request("GET", `domains/${domainId}/smtp`);
  }

  async setDomainSmtp(
    domainId: number,
    body: { smtp_mode: string; smtp_connection_id?: number | null },
    idempotencyKey: string,
  ): Promise<unknown> {
    return this.request("PUT", `domains/${domainId}/smtp`, { body, idempotencyKey });
  }

  async listDomainSmtpProfiles(domainId: number): Promise<unknown> {
    return this.request("GET", `domains/${domainId}/smtp/profiles`);
  }

  async getDomainSmtpProfileUsage(domainId: number, profileId: number): Promise<unknown> {
    return this.request("GET", `domains/${domainId}/smtp/profiles/${profileId}/usage`);
  }

  async createDomainSmtpProfile(
    domainId: number,
    body: { name: string; host: string; port: number; encryption: string; username: string; password: string },
    idempotencyKey: string,
  ): Promise<unknown> {
    return this.request("POST", `domains/${domainId}/smtp/profiles`, { body, idempotencyKey });
  }

  async updateDomainSmtpProfile(
    domainId: number,
    profileId: number,
    body: { name: string; host: string; port: number; encryption: string; username: string; password?: string },
    idempotencyKey: string,
  ): Promise<unknown> {
    return this.request("PUT", `domains/${domainId}/smtp/profiles/${profileId}`, { body, idempotencyKey });
  }

  async deleteDomainSmtpProfile(domainId: number, profileId: number, idempotencyKey: string): Promise<unknown> {
    return this.request("DELETE", `domains/${domainId}/smtp/profiles/${profileId}`, { idempotencyKey });
  }

  async testDomainSmtp(
    domainId: number,
    body: Record<string, unknown>,
    idempotencyKey: string,
  ): Promise<unknown> {
    return this.request("POST", `domains/${domainId}/smtp:test`, { body, idempotencyKey });
  }

  async getDomainSmtpTestStatus(domainId: number, jobId: string): Promise<unknown> {
    return this.request("GET", `domains/${domainId}/smtp:test-status/${jobId}`);
  }

  // --- Dedicated sending IPs ---

  async listSendingIps(): Promise<unknown> {
    return this.request("GET", "sending-ips");
  }

  async setAccountSendingIpDefault(
    body: { ip_id: number | null },
    idempotencyKey: string,
  ): Promise<unknown> {
    return this.request("PUT", "sending-ips/default", { body, idempotencyKey });
  }

  async getDomainSendingIp(domainId: number): Promise<unknown> {
    return this.request("GET", `domains/${domainId}/sending-ip`);
  }

  async setDomainSendingIp(
    domainId: number,
    body: { mode: string; ip_id?: number },
    idempotencyKey: string,
  ): Promise<unknown> {
    return this.request("PUT", `domains/${domainId}/sending-ip`, { body, idempotencyKey });
  }

  async getDedicatedIpAddon(): Promise<unknown> {
    return this.request("GET", "dedicated-ip/addon");
  }

  async getDedicatedIpPricing(quantity?: number): Promise<unknown> {
    return this.request("GET", "dedicated-ip/addon/pricing", { query: { quantity } });
  }

  // --- Messages ---

  async listMessages(params?: ListMessagesParams): Promise<unknown> {
    return this.request("GET", "messages", {
      query: params ? { ...params } : undefined,
    });
  }

  async getMessage(uid: number, params?: GetMessageParams): Promise<unknown> {
    return this.request("GET", `messages/${uid}`, {
      query: params ? { ...params } : undefined,
    });
  }

  async getMessageById(id: string, params?: GetMessageByIdParams): Promise<unknown> {
    return this.request("GET", `messages/by-id/${encodeURIComponent(id)}`, {
      query: params ? { ...params } : undefined,
    });
  }

  async sendMessage(
    body: Record<string, unknown>,
    idempotencyKey: string,
  ): Promise<unknown> {
    return this.request("POST", "messages/send", {
      body,
      idempotencyKey,
    });
  }

  async getMessageDelivery(requestId: string): Promise<unknown> {
    return this.request("GET", `messages/deliveries/${encodeURIComponent(requestId)}`);
  }

  async getMailboxSendingLimits(): Promise<unknown> {
    return this.request("GET", "messages/sending-limits");
  }

  async updateMessageFlags(
    uid: number,
    flags: { seen?: boolean; flagged?: boolean },
    params?: { folder?: string; external_account_id?: number },
  ): Promise<unknown> {
    return this.request("PATCH", `messages/${uid}`, {
      body: { flags, folder: params?.folder, external_account_id: params?.external_account_id },
    });
  }

  async deleteMessage(uid: number, params?: { folder?: string; external_account_id?: number }): Promise<unknown> {
    return this.request("DELETE", `messages/${uid}`, {
      query: params ? { ...params } : undefined,
      idempotencyKey: randomUUID(),
    });
  }

  async moveMessage(
    uid: number,
    params: { folder?: string; destination: string; external_account_id?: number },
  ): Promise<unknown> {
    return this.request("POST", `messages/${uid}:move`, {
      body: {
        folder: params.folder,
        destination: params.destination,
        external_account_id: params.external_account_id,
      },
    });
  }

  async listFolders(params?: { external_account_id?: number }): Promise<unknown> {
    return this.request("GET", "messages/folders", {
      query: params ? { ...params } : undefined,
    });
  }

  async downloadAttachment(
    uid: number,
    index: number,
    params?: { folder?: string; external_account_id?: number },
  ): Promise<unknown> {
    return this.request("GET", `messages/${uid}/attachments/${index}`, {
      query: params ? { ...params } : undefined,
    });
  }

  async downloadAllAttachments(
    uid: number,
    params?: { folder?: string; external_account_id?: number },
  ): Promise<unknown> {
    return this.request("GET", `messages/${uid}/attachments`, {
      query: params ? { ...params } : undefined,
    });
  }

  /** A short-lived link to one attachment, any size: GET it with no auth header. */
  async getAttachmentDownloadUrl(
    uid: number,
    index: number,
    params?: { folder?: string; external_account_id?: number },
  ): Promise<unknown> {
    return this.request("GET", `messages/${uid}/attachments/${index}/download-url`, {
      query: params ? { ...params } : undefined,
    });
  }

  /** A short-lived link to all attachments as one ZIP, any total size. */
  async getAttachmentsDownloadUrl(
    uid: number,
    params?: { folder?: string; external_account_id?: number },
  ): Promise<unknown> {
    return this.request("GET", `messages/${uid}/attachments/download-url`, {
      query: params ? { ...params } : undefined,
    });
  }

  async getRawMessage(
    uid: number,
    params?: { folder?: string; external_account_id?: number },
  ): Promise<unknown> {
    return this.request("GET", `messages/${uid}/raw`, {
      query: params ? { ...params } : undefined,
    });
  }

  async createFolder(name: string, parent?: string): Promise<unknown> {
    return this.request("POST", "messages/folders", {
      body: parent ? { name, parent } : { name },
    });
  }

  async renameFolder(path: string, name: string): Promise<unknown> {
    return this.request("PATCH", `messages/folders/${encodeURIComponent(path)}`, {
      body: { name },
      // The address is the old name: a repeat would report a renamed folder as not found.
      idempotent: false,
    });
  }

  async deleteFolder(path: string): Promise<unknown> {
    return this.request("DELETE", `messages/folders/${encodeURIComponent(path)}`, {
      idempotencyKey: randomUUID(),
    });
  }

  // Both draft routes sit behind the message-API idempotency middleware, which
  // refuses any write with no Idempotency-Key — so omitting it here made both
  // tools fail 100% of the time with missing_idempotency_key, and no caller
  // could work around it (ticket #354).
  //
  // The default is random, NOT the deterministic idempotencyKey() hash used by
  // send_message. Deterministic is right there because a repeated identical
  // send is almost always an accident. Drafts are the opposite: the middleware
  // replays the stored response for a repeated key, so a hash of the body would
  // make a second identical draft silently return the first one's UID, and
  // updating a draft BACK to earlier content would return the old response
  // without performing the update at all. Callers that genuinely want
  // retry-dedup pass their own key.
  async saveDraft(
    body: Record<string, unknown>,
    idempotencyKey: string = randomUUID(),
  ): Promise<unknown> {
    return this.request("POST", "messages/drafts", { body, idempotencyKey });
  }

  async updateDraft(
    uid: number,
    body: Record<string, unknown>,
    idempotencyKey: string = randomUUID(),
  ): Promise<unknown> {
    return this.request("PUT", `messages/drafts/${uid}`, {
      body,
      idempotencyKey,
    });
  }

  async reportSpam(
    uid: number,
    params?: { folder?: string },
  ): Promise<unknown> {
    return this.request("POST", `messages/${uid}:spam`, {
      body: { folder: params?.folder },
    });
  }

  async reportHam(
    uid: number,
    params?: { folder?: string },
  ): Promise<unknown> {
    return this.request("POST", `messages/${uid}:ham`, {
      body: { folder: params?.folder },
    });
  }

  async bulkAction(params: {
    folder: string;
    uids?: number[];
    select?: "uids" | "matching";
    query?: string;
    all_in_folder?: boolean;
    dry_run?: boolean;
    action: string;
    destination?: string;
    external_account_id?: number;
  }): Promise<unknown> {
    return this.request("POST", "messages/bulk", { body: params });
  }

  async emptyFolder(folder: string): Promise<unknown> {
    return this.request("POST", "messages/folders:empty", {
      body: { folder },
    });
  }

  // --- Reply / Forward ---

  async getReply(uid: number, params?: { folder?: string; external_account_id?: number }): Promise<unknown> {
    return this.request("GET", `messages/${uid}/reply`, {
      query: params ? { ...params } : undefined,
    });
  }

  async getReplyAll(uid: number, params?: { folder?: string; external_account_id?: number }): Promise<unknown> {
    return this.request("GET", `messages/${uid}/reply-all`, {
      query: params ? { ...params } : undefined,
    });
  }

  async getForward(uid: number, params?: { folder?: string; external_account_id?: number }): Promise<unknown> {
    return this.request("GET", `messages/${uid}/forward`, {
      query: params ? { ...params } : undefined,
    });
  }

  // --- Contact Groups ---

  async listContactGroups(): Promise<unknown> {
    return this.request("GET", "messages/contact-groups");
  }

  async listContactGroupMembers(
    id: number,
    params?: { per_page?: number; page?: number },
  ): Promise<unknown> {
    return this.request("GET", `messages/contact-groups/${id}/members`, {
      query: params ? { ...params } : undefined,
    });
  }

  async createContactGroup(body: Record<string, unknown>): Promise<unknown> {
    return this.request("POST", "messages/contact-groups", { body });
  }

  async updateContactGroup(id: number, body: Record<string, unknown>): Promise<unknown> {
    return this.request("PATCH", `messages/contact-groups/${id}`, { body });
  }

  async deleteContactGroup(id: number): Promise<unknown> {
    return this.request("DELETE", `messages/contact-groups/${id}`, {
      idempotencyKey: randomUUID(),
    });
  }

  async addContactGroupMembers(id: number, body: Record<string, unknown>): Promise<unknown> {
    return this.request("POST", `messages/contact-groups/${id}/members`, { body });
  }

  async removeContactGroupMembers(id: number, body: Record<string, unknown>): Promise<unknown> {
    return this.request("DELETE", `messages/contact-groups/${id}/members`, {
      body,
      idempotencyKey: randomUUID(),
    });
  }

  // --- Identities ---

  async listIdentities(params?: { external_account_id?: number; shared_mailbox_id?: number }): Promise<unknown> {
    return this.request("GET", "messages/identities", {
      query: params ? { ...params } : undefined,
    });
  }

  async createIdentity(body: Record<string, unknown>, idempotencyKey?: string): Promise<unknown> {
    return this.request("POST", "messages/identities", { body, idempotencyKey });
  }

  async updateIdentity(id: number, body: Record<string, unknown>, idempotencyKey?: string): Promise<unknown> {
    return this.request("PATCH", `messages/identities/${id}`, { body, idempotencyKey });
  }

  async deleteIdentity(id: number, externalAccountId?: number): Promise<unknown> {
    return this.request("DELETE", `messages/identities/${id}`, {
      body: externalAccountId ? { external_account_id: externalAccountId } : undefined,
      idempotencyKey: randomUUID(),
    });
  }

  async setReplyFromPolicy(
    replyFromPolicy: "recipient" | "default",
    idempotencyKey?: string,
  ): Promise<unknown> {
    return this.request("PATCH", "messages/identities/reply-policy", {
      body: { reply_from_policy: replyFromPolicy },
      idempotencyKey,
    });
  }

  // --- Connected external accounts (Gmail/Yahoo/iCloud/custom IMAP) ---

  async listExternalAccounts(): Promise<unknown> {
    return this.request("GET", "messages/external-accounts");
  }

  async detectExternalAccount(email: string): Promise<unknown> {
    return this.request("POST", "messages/external-accounts/detect", { body: { email } });
  }

  async testExternalAccount(body: Record<string, unknown>): Promise<unknown> {
    return this.request("POST", "messages/external-accounts/test", { body });
  }

  async createExternalAccount(body: Record<string, unknown>): Promise<unknown> {
    return this.request("POST", "messages/external-accounts", {
      body,
      idempotencyKey: randomUUID(),
    });
  }

  async updateExternalAccount(id: number, body: Record<string, unknown>): Promise<unknown> {
    return this.request("PATCH", `messages/external-accounts/${id}`, {
      body,
      idempotencyKey: randomUUID(),
    });
  }

  async testSavedExternalAccount(id: number): Promise<unknown> {
    return this.request("POST", `messages/external-accounts/${id}/test`, { body: {} });
  }

  async deleteExternalAccount(id: number): Promise<unknown> {
    return this.request("DELETE", `messages/external-accounts/${id}`, {
      idempotencyKey: randomUUID(),
    });
  }

  // --- Templates ---

  async listTemplates(): Promise<unknown> {
    return this.request("GET", "messages/templates");
  }

  async createTemplate(body: Record<string, unknown>): Promise<unknown> {
    return this.request("POST", "messages/templates", { body });
  }

  async updateTemplate(id: number, body: Record<string, unknown>): Promise<unknown> {
    return this.request("PATCH", `messages/templates/${id}`, { body });
  }

  async deleteTemplate(id: number): Promise<unknown> {
    return this.request("DELETE", `messages/templates/${id}`, {
      idempotencyKey: randomUUID(),
    });
  }

  // --- Blocked Senders ---

  async listBlockedSenders(): Promise<unknown> {
    return this.request("GET", "messages/blocked-senders");
  }

  async blockSender(body: Record<string, unknown>): Promise<unknown> {
    return this.request("POST", "messages/blocked-senders", { body });
  }

  async unblockSender(id: number): Promise<unknown> {
    return this.request("DELETE", `messages/blocked-senders/${id}`, {
      idempotencyKey: randomUUID(),
    });
  }

  // --- Scheduled Send ---

  async scheduleMessage(
    body: Record<string, unknown>,
    idempotencyKey: string,
  ): Promise<unknown> {
    return this.request("POST", "messages/scheduled", {
      body,
      idempotencyKey,
    });
  }

  async listScheduled(params?: { cursor?: string; per_page?: number; shared_mailbox_id?: number; status?: "pending" | "limit_reached" | "all" }): Promise<unknown> {
    return this.request("GET", "messages/scheduled", {
      query: params ? { ...params } : undefined,
    });
  }

  async cancelScheduled(id: number, sharedMailboxId?: number): Promise<unknown> {
    return this.request("DELETE", `messages/scheduled/${id}`, {
      idempotencyKey: randomUUID(),
      query: sharedMailboxId ? { shared_mailbox_id: sharedMailboxId } : undefined,
    });
  }

  async rescheduleMessage(id: number, body: Record<string, unknown>): Promise<unknown> {
    return this.request("PATCH", `messages/scheduled/${id}`, {
      body,
    });
  }

  // --- Contacts ---

  async listContacts(params?: { q?: string; per_page?: number; page?: number }): Promise<unknown> {
    return this.request("GET", "messages/contacts", {
      query: params ? { ...params } : undefined,
    });
  }

  async createContact(body: Record<string, unknown>): Promise<unknown> {
    return this.request("POST", "messages/contacts", { body });
  }

  async updateContact(id: number, body: Record<string, unknown>): Promise<unknown> {
    return this.request("PATCH", `messages/contacts/${id}`, { body });
  }

  async deleteContact(id: number): Promise<unknown> {
    return this.request("DELETE", `messages/contacts/${id}`, {
      idempotencyKey: randomUUID(),
    });
  }

  async importContacts(body: Record<string, unknown>): Promise<unknown> {
    return this.request("POST", "messages/contacts/import", { body });
  }

  async exportContacts(params?: { format?: string }): Promise<unknown> {
    return this.request("GET", "messages/contacts/export", {
      query: params ? { ...params } : undefined,
    });
  }

  // --- Calendar ---

  async listCalendarEvents(params: { start: string; end: string; per_page?: number; cursor?: string }): Promise<unknown> {
    return this.request("GET", "messages/calendar/events", {
      query: { ...params },
    });
  }

  async respondToInvitation(
    uid: number,
    body: { folder?: string; attachment_index: number; response: "accepted" | "tentative" | "declined" },
    idempotencyKey: string,
  ): Promise<unknown> {
    return this.request("POST", `messages/${uid}:respond`, { body, idempotencyKey });
  }

  async createCalendarEvent(body: Record<string, unknown>): Promise<unknown> {
    return this.request("POST", "messages/calendar/events", { body });
  }

  async updateCalendarEvent(id: number, body: Record<string, unknown>): Promise<unknown> {
    return this.request("PATCH", `messages/calendar/events/${id}`, { body });
  }

  async deleteCalendarEvent(id: number): Promise<unknown> {
    return this.request("DELETE", `messages/calendar/events/${id}`, {
      idempotencyKey: randomUUID(),
    });
  }

  // --- Message Tokens ---

  async createMessageToken(
    mailboxId: number,
    params: { name: string; scopes: string[]; expires_in?: string },
    idempotencyKey: string,
  ): Promise<unknown> {
    return this.request("POST", `mailboxes/${mailboxId}/message-tokens`, {
      body: params,
      idempotencyKey,
    });
  }

  async listMessageTokens(
    mailboxId: number,
    params?: { page?: number; per_page?: number },
  ): Promise<unknown> {
    return this.request("GET", `mailboxes/${mailboxId}/message-tokens`, {
      query: params ? { ...params } : undefined,
    });
  }

  async revokeMessageToken(tokenId: number): Promise<unknown> {
    return this.request("DELETE", `message-tokens/${tokenId}`, {
      idempotencyKey: randomUUID(),
    });
  }

  async updateMessageToken(
    tokenId: number,
    params: { name?: string; scopes?: string[]; expires_in?: string },
    idempotencyKey: string,
  ): Promise<unknown> {
    return this.request("PATCH", `message-tokens/${tokenId}`, {
      body: params,
      idempotencyKey,
    });
  }

  // --- Spam Metrics ---

  async getSpamMetrics(
    domainId: number,
    days?: number,
  ): Promise<unknown> {
    return this.request("GET", `domains/${domainId}/spam-metrics`, {
      query: { days: days ?? 30 },
    });
  }

  async getSpamSummary(
    domainId: number,
    days?: number,
  ): Promise<unknown> {
    return this.request("GET", `domains/${domainId}/spam-metrics/summary`, {
      query: { days: days ?? 30 },
    });
  }

  // --- Outbound Deliverability & Bounces ---

  async getDomainDeliverability(
    domainId: number,
    days?: number,
  ): Promise<unknown> {
    return this.request("GET", `domains/${domainId}/deliverability`, {
      query: { days: days ?? 30 },
    });
  }

  async listDomainBounces(
    domainId: number,
    opts: {
      days?: number;
      type?: "hard" | "soft" | "all";
      recipient?: string;
      limit?: number;
      offset?: number;
    } = {},
  ): Promise<unknown> {
    return this.request("GET", `domains/${domainId}/bounces`, {
      query: {
        days: opts.days ?? 30,
        ...(opts.type ? { type: opts.type } : {}),
        ...(opts.recipient ? { recipient: opts.recipient } : {}),
        limit: opts.limit ?? 50,
        offset: opts.offset ?? 0,
      },
    });
  }

  async listMailboxBounces(
    mailboxId: number,
    opts: {
      days?: number;
      type?: "hard" | "soft" | "all";
      recipient?: string;
      limit?: number;
      offset?: number;
    } = {},
  ): Promise<unknown> {
    return this.request("GET", `mailboxes/${mailboxId}/bounces`, {
      query: {
        days: opts.days ?? 30,
        ...(opts.type ? { type: opts.type } : {}),
        ...(opts.recipient ? { recipient: opts.recipient } : {}),
        limit: opts.limit ?? 50,
        offset: opts.offset ?? 0,
      },
    });
  }

  // --- Email Verifier ---

  async verifySingleEmail(email: string, mode?: string): Promise<unknown> {
    return this.request("POST", "verify", {
      body: { email, ...(mode && { mode }) },
    });
  }

  async verifyBulkEmails(
    emails: string[],
    name?: string,
    mode?: string,
  ): Promise<unknown> {
    return this.request("POST", "verify/bulk", {
      body: { emails, ...(name && { name }), ...(mode && { mode }) },
      idempotencyKey: randomUUID(),
    });
  }

  async getVerifyJobStatus(
    jobId: number,
    params?: { page?: number; per_page?: number; status?: string; search?: string },
  ): Promise<unknown> {
    return this.request("GET", `verify/bulk/${jobId}`, {
      query: params as Record<string, unknown>,
    });
  }

  async getVerifyCredits(): Promise<unknown> {
    return this.request("GET", "verify/credits");
  }

  async getVerifyJobs(
    params?: { page?: number; per_page?: number; status?: string },
  ): Promise<unknown> {
    return this.request("GET", "verify/bulk", {
      query: params as Record<string, unknown>,
    });
  }

  async cancelVerifyJob(jobId: number): Promise<unknown> {
    return this.request("POST", `verify/bulk/${jobId}/cancel`);
  }

  async deleteVerifyJob(jobId: number): Promise<unknown> {
    return this.request("DELETE", `verify/bulk/${jobId}`, {
      idempotencyKey: randomUUID(),
    });
  }

  async getVerifyJobDownload(
    jobId: number,
    filter?: string,
  ): Promise<unknown> {
    return this.request("GET", `verify/bulk/${jobId}/download`, {
      query: { filter: filter ?? "all" },
      headers: { Accept: "text/csv, application/json" },
      responseType: "text",
    });
  }

  // --- Cloudflare ---

  async validateCloudflareToken(apiToken: string): Promise<unknown> {
    return this.request("POST", "cloudflare/validate-token", {
      body: { api_token: apiToken },
    });
  }

  async listCloudflareZones(apiToken: string): Promise<unknown> {
    return this.request("POST", "cloudflare/zones", {
      body: { api_token: apiToken },
    });
  }

  async connectCloudflareDomains(
    apiToken: string,
    selected: Array<{ zone_id: string; zone_name: string; trekmail_domain_id?: number | null }>,
    idempotencyKey: string,
  ): Promise<unknown> {
    return this.request("POST", "cloudflare/connect", {
      body: { api_token: apiToken, selected },
      idempotencyKey,
    });
  }

  async previewCloudflareDns(
    domainIds: number[],
    includedRecords?: Record<string, string[]>,
  ): Promise<unknown> {
    return this.request("POST", "cloudflare/preview", {
      body: {
        domain_ids: domainIds,
        ...(includedRecords ? { included_records: includedRecords } : {}),
      },
    });
  }

  async applyCloudflareDns(
    domainIds: number[],
    confirmedConflicts?: Record<string, string[]>,
    idempotencyKey?: string,
    includedRecords?: Record<string, string[]>,
  ): Promise<unknown> {
    return this.request("POST", "cloudflare/apply", {
      body: {
        domain_ids: domainIds,
        ...(confirmedConflicts ? { confirmed_conflicts: confirmedConflicts } : {}),
        ...(includedRecords ? { included_records: includedRecords } : {}),
      },
      idempotencyKey,
    });
  }

  async listCloudflareTokens(): Promise<unknown> {
    return this.request("GET", "cloudflare/tokens");
  }

  async deleteCloudflareToken(tokenId: number): Promise<unknown> {
    return this.request("DELETE", `cloudflare/tokens/${tokenId}`, {
      idempotencyKey: randomUUID(),
    });
  }

  // --- Drive (PR #8) ---
  //
  // {space} URL segment accepts "account" | "mailbox:N" | "<spaceId>" —
  // see EnforceDriveSpaceAccess middleware. Methods accept it as a
  // free-form string so callers don't have to think about the encoding.

  async listDriveSpaces(): Promise<unknown> {
    return this.request("GET", "drive/spaces");
  }

  async getDriveStorage(): Promise<unknown> {
    return this.request("GET", "drive/storage");
  }

  async getDriveSpaceUsage(space: string): Promise<unknown> {
    return this.request("GET", `drive/spaces/${encodeURIComponent(space)}/usage`);
  }

  async listDriveFolder(
    space: string,
    folderId?: number | null,
    params?: { sort?: string; dir?: string; per_page?: number; cursor?: string; q?: string; limit?: number },
  ): Promise<unknown> {
    const path = folderId
      ? `drive/spaces/${encodeURIComponent(space)}/folders/${folderId}`
      : `drive/spaces/${encodeURIComponent(space)}/folders`;
    return this.request("GET", path, { query: params ? { ...params } : undefined });
  }

  async getDriveFolderTree(space: string): Promise<unknown> {
    return this.request("GET", `drive/spaces/${encodeURIComponent(space)}/folder-tree`);
  }

  async getDriveAllIds(space: string, folderId?: number | null): Promise<unknown> {
    const path = folderId
      ? `drive/spaces/${encodeURIComponent(space)}/folders/${folderId}/all-ids`
      : `drive/spaces/${encodeURIComponent(space)}/all-ids`;
    return this.request("GET", path);
  }

  async listDriveTrash(
    space: string,
    params?: { per_page?: number; cursor?: string },
  ): Promise<unknown> {
    return this.request("GET", `drive/spaces/${encodeURIComponent(space)}/trash`, {
      query: params ? { ...params } : undefined,
    });
  }

  async getDriveFile(fileId: number): Promise<unknown> {
    return this.request("GET", `drive/files/${fileId}`);
  }

  async getDriveFileDownload(fileId: number): Promise<unknown> {
    return this.request("GET", `drive/files/${fileId}/download`);
  }

  async createDriveFolder(
    space: string,
    name: string,
    parentId?: number | null,
    color?: string,
    isShared?: boolean,
    idempotencyKey?: string,
  ): Promise<unknown> {
    return this.request("POST", `drive/spaces/${encodeURIComponent(space)}/folders`, {
      body: {
        name,
        ...(parentId !== undefined ? { parent_id: parentId } : {}),
        ...(color ? { color } : {}),
        ...(isShared !== undefined ? { is_shared: isShared } : {}),
      },
      idempotencyKey,
    });
  }

  async updateDriveFolder(
    folderId: number,
    changes: { name?: string; color?: string | null },
  ): Promise<unknown> {
    return this.request("PATCH", `drive/folders/${folderId}`, { body: changes });
  }

  async moveDriveFolder(
    folderId: number,
    parentId: number | null,
    idempotencyKey?: string,
  ): Promise<unknown> {
    return this.request("POST", `drive/folders/${folderId}:move`, {
      body: { parent_id: parentId },
      idempotencyKey,
    });
  }

  async trashDriveFolder(folderId: number): Promise<unknown> {
    return this.request("DELETE", `drive/folders/${folderId}`, {
      idempotencyKey: randomUUID(),
    });
  }

  async restoreDriveFolder(folderId: number, idempotencyKey?: string): Promise<unknown> {
    return this.request("POST", `drive/folders/${folderId}:restore`, { idempotencyKey });
  }

  async purgeDriveFolder(folderId: number): Promise<unknown> {
    return this.request("DELETE", `drive/folders/${folderId}:purge`, {
      idempotencyKey: randomUUID(),
    });
  }

  async mailboxDrive(
    mailboxId: number,
    method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE",
    path: string,
    fields: Record<string, unknown> = {},
    idempotencyKey?: string,
  ): Promise<unknown> {
    return this.request(method, `drive/spaces/mailbox:${mailboxId}/mailbox-view/${path}`,
      method === "GET" ? { query: fields } : { body: fields, idempotencyKey: idempotencyKey ?? randomUUID() });
  }

  async shareDriveFolderWithAccount(folderId: number, idempotencyKey?: string): Promise<unknown> {
    return this.request("POST", `drive/folders/${folderId}:share-with-account`, { idempotencyKey });
  }

  async stopSharingDriveFolder(folderId: number, idempotencyKey?: string): Promise<unknown> {
    return this.request("POST", `drive/folders/${folderId}:stop-sharing`, { idempotencyKey });
  }

  async renameDriveFile(fileId: number, name: string): Promise<unknown> {
    return this.request("PATCH", `drive/files/${fileId}`, { body: { name } });
  }

  async moveDriveFile(
    fileId: number,
    folderId: number | null,
    idempotencyKey?: string,
  ): Promise<unknown> {
    return this.request("POST", `drive/files/${fileId}:move`, {
      body: { folder_id: folderId },
      idempotencyKey,
    });
  }

  async trashDriveFile(fileId: number): Promise<unknown> {
    return this.request("DELETE", `drive/files/${fileId}`, {
      idempotencyKey: randomUUID(),
    });
  }

  async restoreDriveFile(fileId: number, idempotencyKey?: string): Promise<unknown> {
    return this.request("POST", `drive/files/${fileId}:restore`, { idempotencyKey });
  }

  async purgeDriveFile(fileId: number): Promise<unknown> {
    return this.request("DELETE", `drive/files/${fileId}:purge`, {
      idempotencyKey: randomUUID(),
    });
  }

  async emptyDriveTrash(space: string): Promise<unknown> {
    return this.request("DELETE", `drive/spaces/${encodeURIComponent(space)}/trash`, {
      idempotencyKey: randomUUID(),
    });
  }

  async bulkDriveTrash(
    space: string,
    fileIds: number[],
    folderIds: number[],
    idempotencyKey?: string,
  ): Promise<unknown> {
    return this.request("POST", `drive/spaces/${encodeURIComponent(space)}/bulk:trash`, {
      body: { file_ids: fileIds, folder_ids: folderIds },
      idempotencyKey,
    });
  }

  async bulkDriveRestore(
    space: string,
    fileIds: number[],
    folderIds: number[],
    idempotencyKey?: string,
  ): Promise<unknown> {
    return this.request("POST", `drive/spaces/${encodeURIComponent(space)}/bulk:restore`, {
      body: { file_ids: fileIds, folder_ids: folderIds },
      idempotencyKey,
    });
  }

  async bulkDriveMove(
    space: string,
    fileIds: number[],
    folderIds: number[],
    targetFolderId: number | null,
    idempotencyKey?: string,
  ): Promise<unknown> {
    return this.request("POST", `drive/spaces/${encodeURIComponent(space)}/bulk:move`, {
      body: { file_ids: fileIds, folder_ids: folderIds, target_folder_id: targetFolderId },
      idempotencyKey,
    });
  }

  async bulkDrivePurge(
    space: string,
    fileIds: number[],
    folderIds: number[],
    idempotencyKey?: string,
  ): Promise<unknown> {
    return this.request("POST", `drive/spaces/${encodeURIComponent(space)}/bulk:purge`, {
      body: { file_ids: fileIds, folder_ids: folderIds },
      idempotencyKey,
    });
  }

  async createDriveShareLink(
    fileId: number,
    options: { expires_at?: string; max_downloads?: number },
    idempotencyKey?: string,
  ): Promise<unknown> {
    return this.request("POST", `drive/files/${fileId}/share-links`, {
      body: options,
      idempotencyKey,
    });
  }

  async listDriveShareLinks(fileId: number): Promise<unknown> {
    return this.request("GET", `drive/files/${fileId}/share-links`);
  }

  async revokeDriveShareLink(linkId: number): Promise<unknown> {
    return this.request("DELETE", `drive/share-links/${linkId}`, {
      idempotencyKey: randomUUID(),
    });
  }

  async initiateDriveUpload(
    space: string,
    name: string,
    sizeBytes: number,
    folderId?: number | null,
    clientMime?: string,
    idempotencyKey?: string,
  ): Promise<unknown> {
    return this.request("POST", `drive/spaces/${encodeURIComponent(space)}/uploads:initiate`, {
      body: {
        name,
        size_bytes: sizeBytes,
        ...(folderId !== undefined ? { folder_id: folderId } : {}),
        ...(clientMime ? { client_mime: clientMime } : {}),
      },
      idempotencyKey,
    });
  }

  async completeDriveUpload(
    fileId: number,
    parts?: Array<{ part_number: number; etag: string }>,
  ): Promise<unknown> {
    return this.request("POST", `drive/uploads/${fileId}:complete`, {
      body: parts ? { parts } : {},
    });
  }

  async refreshDriveUploadParts(fileId: number, partNumbers: number[]): Promise<unknown> {
    return this.request("POST", `drive/uploads/${fileId}:refresh-parts`, {
      body: { part_numbers: partNumbers },
    });
  }

  async abortDriveUpload(fileId: number): Promise<unknown> {
    return this.request("POST", `drive/uploads/${fileId}:abort`);
  }

  async getDriveAddon(): Promise<unknown> {
    return this.request("GET", "drive/addon");
  }

  async getDriveAddonPricing(currency?: string): Promise<unknown> {
    return this.request("GET", "drive/addon/pricing", {
      query: currency ? { currency } : undefined,
    });
  }

  async getDriveAddonCancellationPreview(): Promise<unknown> {
    return this.request("GET", "drive/addon/cancellation-preview");
  }

  // ─── Drive Sync Devices (drive:devices:read / drive:devices:write) ───

  async listDriveDevices(): Promise<unknown> {
    return this.request("GET", "drive/devices");
  }

  async createDriveDevice(
    body: {
      label: string;
      scopes: string[];
      mailbox_id?: number | null;
      expires_in_days?: number | null;
    },
    idempotencyKey: string,
  ): Promise<unknown> {
    return this.request("POST", "drive/devices", { body, idempotencyKey });
  }

  async revokeDriveDevice(deviceId: number, idempotencyKey: string): Promise<unknown> {
    return this.request("DELETE", `drive/devices/${deviceId}`, { idempotencyKey });
  }

  async rotateDriveDevice(
    deviceId: number,
    body: { expires_in_days?: number | null },
    idempotencyKey: string,
  ): Promise<unknown> {
    return this.request("POST", `drive/devices/${deviceId}:rotate`, { body, idempotencyKey });
  }

  // --- Core Request ---

  async createPrivateNote(body: Record<string, unknown>): Promise<unknown> {
    return this.request("POST", "private-notes", {body, idempotencyKey: typeof body.idempotency_key === "string" ? body.idempotency_key : randomUUID()});
  }
  async listPrivateNotes(query: Record<string, unknown> = {}): Promise<unknown> {
    return this.request("GET", "private-notes", {query});
  }
  async getPrivateNote(id: string, query: Record<string, unknown> = {}): Promise<unknown> {
    return this.request("GET", `private-notes/${encodeURIComponent(id)}`, {query});
  }
  async updatePrivateNote(id: string, body: Record<string, unknown>): Promise<unknown> {
    return this.request("PATCH", `private-notes/${encodeURIComponent(id)}`, {body});
  }
  async revokePrivateNote(id: string, body: Record<string, unknown> = {}): Promise<unknown> {
    return this.request("POST", `private-notes/${encodeURIComponent(id)}/revoke`, {body});
  }
  async consumePrivateNote(id: string, body: Record<string, unknown>): Promise<unknown> {
    // No idempotency key: consumption must never retry or replay ciphertext. The caller decides max_ciphertext_bytes
    // (what the decrypting module opens); without it the server assumes a pre-1.15.0 module.
    return this.request("POST", `private-notes/${encodeURIComponent(id)}/consume`, {body});
  }
  async getPrivateNoteSettings(query: Record<string, unknown> = {}): Promise<unknown> {
    return this.request("GET", "private-notes/settings", {query});
  }
  async updatePrivateNoteSettings(body: Record<string, unknown>): Promise<unknown> {
    return this.request("PATCH", "private-notes/settings", {body});
  }

  private async request(
    method: string,
    path: string,
    opts: {
      query?: Record<string, unknown>;
      body?: Record<string, unknown>;
      idempotencyKey?: string;
      headers?: Record<string, string>;
      responseType?: "text";
      idempotent?: boolean;
    } = {},
  ): Promise<unknown> {
    const url = new URL(`/api/v1/${path}`, this.baseUrl);
    const safePath = path.replace(/(private-notes\/)[A-Za-z0-9_-]{43}/g, "$1[note]");

    if (opts.query) {
      for (const [key, value] of Object.entries(opts.query)) {
        if (value !== undefined && value !== null) {
          url.searchParams.set(key, String(value));
        }
      }
    }

    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.token}`,
      Accept: "application/json",
      "User-Agent": this.userAgent,
      "X-Request-Id": randomUUID(),
      ...opts.headers,
    };

    if (opts.body) {
      headers["Content-Type"] = "application/json";
    }

    if (opts.idempotencyKey && (method === "POST" || method === "PUT" || method === "PATCH" || method === "DELETE")) {
      headers["Idempotency-Key"] = opts.idempotencyKey;
    }

    // A PUT, PATCH or DELETE sets or removes a named thing unless its method
    // here says otherwise; a POST without a key creates or starts something,
    // and a repeat does it again.
    const idempotent = opts.idempotent ?? (method !== "POST" || !!opts.idempotencyKey);
    // After a timeout the first request may still be running. The message API
    // holds its key longer than any request runs (130 s); the account API lets
    // go after 30 s, our default timeout, and a repeat would run the change twice.
    const isRead = method === "GET" || method === "HEAD";
    const repeatAfterTimeout = isRead || (!!opts.idempotencyKey && path.startsWith("messages/"));
    const deadline = this.deadlineFor(`${method} ${safePath}`);
    let timedOutAfterMs = 0;
    // The first try that may have made the change.
    let unsure: unknown;

    return withRetry(async () => {
      const controller = new AbortController();
      const limitMs = Math.min(this.timeoutMs, deadline - performance.now());
      const timeout = setTimeout(() => controller.abort(), limitMs);

      try {
        const response = await fetch(url.toString(), {
          method,
          headers,
          body: opts.body ? JSON.stringify(opts.body) : undefined,
          signal: controller.signal,
        });

        const text = await response.text();
        let data: unknown;
        if (response.ok && opts.responseType === "text") {
          data = text;
        } else if (response.ok && text.trim() === "") {
          // DELETE endpoints commonly signal success with 204 No Content.
          // Returning an explicit object keeps the MCP tool result useful and
          // avoids misreporting a completed mutation as non_json_response.
          data = { success: true };
        } else {
          try {
            data = JSON.parse(text);
          } catch {
            const snippet = text.slice(0, 200);
            data = {
              error: {
                code: "non_json_response",
                message: `API returned a non-JSON response with HTTP ${response.status}.`,
                hint: snippet ? `First 200 chars: ${snippet}` : "Response body was empty.",
              },
            };
            if (response.ok) {
              throw TrekMailApiError.fromResponse(response.status, data as Record<string, unknown>);
            }
          }
        }

        if (!response.ok) {
          throw TrekMailApiError.fromResponse(
            response.status,
            (data as Record<string, unknown>) ?? {},
          );
        }

        return data;
      } catch (error) {
        if (!isRead && leavesResultUnknown(error)) unsure ??= error;
        if (error instanceof TrekMailApiError) throw error;

        if (isTimeout(error)) {
          timedOutAfterMs ||= Math.round(limitMs);
          throw error; // Let retry decide, then reported below
        }

        if (error instanceof TypeError) {
          if (path.startsWith("private-notes/")) throw new TrekMailClientError(`Request failed: ${method} ${safePath}`);
          throw error; // Let retry handle network TypeErrors
        }

        throw new TrekMailClientError(
          `Request failed: ${method} ${safePath}`,
          error,
        );
      } finally {
        clearTimeout(timeout);
      }
    }, { idempotent, repeatAfterTimeout, deadline }).catch((error: unknown) => {
      // Our own repeat may meet the first try still at work ("retry in a
      // moment"). An agent that did so would make the change twice: what it
      // needs to know is that the first try may have made it.
      const failure = unsure !== undefined && !isVerdict(error) ? unsure : error;
      const check = "TrekMail may already have completed it; check before repeating this call.";
      if (isTimeout(failure)) {
        throw new TrekMailClientError(
          `Request timed out after ${timedOutAfterMs}ms: ${method} ${safePath}${isRead ? "" : `. ${check}`}`,
          failure,
        );
      }
      if (failure !== unsure) throw failure;
      if (isGatewayPage(failure)) {
        throw new TrekMailApiError(failure.statusCode, failure.code, `${failure.message.replace(/\.$/, "")}. ${check}`, failure);
      }
      throw new TrekMailClientError(
        `Connection lost before an answer: ${method} ${safePath}. ${check}`,
        // Not for a note: a cause may quote the address, which opens it.
        path.startsWith("private-notes/") ? undefined : failure,
      );
    });
  }

  /**
   * When a request that starts now must be over. A change is not sent into the
   * last seconds of a call: it would be cut off with its result unknown.
   */
  private deadlineFor(request: string): number {
    const deadline = callDeadline(this.timeoutMs);
    if (deadline - performance.now() < Math.min(MIN_ATTEMPT_MS, this.timeoutMs)) {
      throw new TrekMailClientError(`Not sent: ${request}. The earlier steps of this call took too long; try again later.`);
    }
    return deadline;
  }

  /**
   * Download a small API file and make it MCP-safe. Both stdio and hosted
   * Streamable HTTP tools return structured JSON/text, so a raw HTTP download
   * is represented as Base64 with its original filename and media type.
   */
  private async requestBinary(
    path: string,
    query?: Record<string, unknown>,
  ): Promise<AppleMailProfileFile> {
    const url = new URL(`/api/v1/${path}`, this.baseUrl);
    for (const [key, value] of Object.entries(query ?? {})) {
      if (value !== undefined && value !== null) {
        url.searchParams.set(key, String(value));
      }
    }

    const deadline = this.deadlineFor(`GET ${path}`);
    let timedOutAfterMs = 0;

    return withRetry<AppleMailProfileFile>(async () => {
      const controller = new AbortController();
      const limitMs = Math.min(this.timeoutMs, deadline - performance.now());
      const timeout = setTimeout(() => controller.abort(), limitMs);

      try {
        const response = await fetch(url.toString(), {
          method: "GET",
          headers: {
            Authorization: `Bearer ${this.token}`,
            Accept: "application/x-apple-aspen-config, application/json",
            "User-Agent": this.userAgent,
            "X-Request-Id": randomUUID(),
          },
          signal: controller.signal,
        });

        if (!response.ok) {
          const text = await response.text();
          let body: Record<string, unknown>;
          try {
            body = JSON.parse(text) as Record<string, unknown>;
          } catch {
            body = {
              error: {
                code: "non_json_response",
                message: `API returned a non-JSON response with HTTP ${response.status}.`,
                hint: text
                  ? `First 200 chars: ${text.slice(0, 200)}`
                  : "Response body was empty.",
              },
            };
          }
          throw TrekMailApiError.fromResponse(response.status, body);
        }

        const disposition = response.headers.get("content-disposition") ?? "";
        const filenameMatch = disposition.match(/filename="([^"]+)"/i);
        const mediaType = (response.headers.get("content-type") ?? "application/octet-stream")
          .split(";", 1)[0]!
          .trim();
        const bytes = Buffer.from(await response.arrayBuffer());

        return {
          file_name: filenameMatch?.[1] ?? `apple-mail-${path.split("/")[1] ?? "profile"}.mobileconfig`,
          media_type: mediaType,
          encoding: "base64",
          content_base64: bytes.toString("base64"),
          password_included: false,
        };
      } catch (error) {
        if (error instanceof TrekMailApiError) throw error;

        if (isTimeout(error)) timedOutAfterMs ||= Math.round(limitMs);
        if (isTimeout(error) || error instanceof TypeError) throw error; // Let retry decide

        throw new TrekMailClientError(`Request failed: GET ${path}`, error);
      } finally {
        clearTimeout(timeout);
      }
    }, { idempotent: true, repeatAfterTimeout: true, deadline }).catch((error: unknown) => {
      if (!isTimeout(error)) throw error;
      throw new TrekMailClientError(`Request timed out after ${timedOutAfterMs}ms: GET ${path}`, error);
    });
  }
}
