import { PRIVATE_NOTE_MAX_CIPHERTEXT_BYTES } from "./private-note-limits.js";

/**
 * Error thrown when the TrekMail API returns a structured error response.
 * Matches the API error envelope: { error: { code, message, hint, request_id, retryable } }
 */
export class TrekMailApiError extends Error {
  public readonly statusCode: number;
  public readonly code: string;
  public readonly hint?: string;
  public readonly requestId?: string;
  public readonly retryable: boolean | undefined;
  public readonly extra: Record<string, unknown>;

  constructor(
    statusCode: number,
    code: string,
    message: string,
    opts: {
      hint?: string;
      requestId?: string;
      retryable?: boolean;
      extra?: Record<string, unknown>;
    } = {},
  ) {
    super(message);
    this.name = "TrekMailApiError";
    this.statusCode = statusCode;
    this.code = code;
    this.hint = opts.hint;
    this.requestId = opts.requestId;
    this.retryable = opts.retryable;
    this.extra = opts.extra ?? {};
  }

  static fromResponse(
    statusCode: number,
    body: Record<string, unknown>,
  ): TrekMailApiError {
    // A bulk endpoint that refuses every row answers 422 with `counts` and
    // `results` and NO `error` envelope — each row carries its own reason. Read
    // by the generic path below, that produced "unknown_error / An unknown
    // error occurred" with the real answer buried in Details, so an agent was
    // told nothing it could act on while the API had said exactly why
    // (ticket #382).
    const rowFailure = TrekMailApiError.fromRowResults(statusCode, body);
    if (rowFailure) return rowFailure;

    const error = (body.error ?? body) as Record<string, unknown>;
    const { code, message, hint, request_id, retryable, ...rest } = error;

    // Anything the envelope carries ALONGSIDE `error` belongs to the agent too.
    // A 402 puts the whole machine-payment challenge there — amount, currency,
    // network id, expiry — as a sibling of `error`, not inside it. Reading only
    // `body.error` dropped it, so an agent was told "present a payment token"
    // and never told for how much: the two-call protocol these tools document
    // cannot be completed without it.
    const siblings = Object.fromEntries(
      Object.entries(body).filter(([key]) => key !== "error"),
    );
    const extra = { ...rest, ...siblings };

    return new TrekMailApiError(
      statusCode,
      String(code ?? "unknown_error"),
      String(message ?? "An unknown error occurred"),
      {
        hint: hint ? String(hint) : undefined,
        requestId: request_id ? String(request_id) : undefined,
        retryable: typeof retryable === "boolean" ? retryable : undefined,
        extra,
      },
    );
  }

  /**
   * Build the error from per-row results when the envelope has none.
   *
   * Every failed row states a machine `reason` and a human `error`. One shared
   * reason becomes the code, so an agent can branch on it exactly as it would
   * on any other refusal; a mixed batch says so and keeps the rows (they are
   * carried into `extra` by the caller either way).
   */
  private static fromRowResults(
    statusCode: number,
    body: Record<string, unknown>,
  ): TrekMailApiError | null {
    if (body.error !== undefined || !Array.isArray(body.results)) return null;

    // Two words are in use for a failed row: bulk invites and DNS rechecks say
    // "failed", bulk domain-add says "error". Matching only "failed" meant an
    // all-duplicate domains:bulk-add — every row carrying a perfectly good
    // reason and message — fell through to the generic branch and reached the
    // agent as "unknown_error / An unknown error occurred", the exact failure
    // this method exists to prevent. Accept both.
    const failed = (body.results as Array<Record<string, unknown>>).filter(
      (row) =>
        row &&
        typeof row === "object" &&
        (row.status === "failed" || row.status === "error"),
    );
    if (failed.length === 0) return null;

    const reasons = [
      ...new Set(
        failed
          .map((row) => (typeof row.reason === "string" ? row.reason : null))
          .filter((reason): reason is string => Boolean(reason)),
      ),
    ];
    const messages = [
      ...new Set(
        failed
          .map((row) => (typeof row.error === "string" ? row.error : null))
          .filter((message): message is string => Boolean(message)),
      ),
    ];

    const total = (body.results as unknown[]).length;
    const code = reasons.length === 1 ? reasons[0] : "bulk_all_failed";
    const message =
      messages.length === 1
        ? messages[0]
        : `${failed.length} of ${total} rows failed: ${messages.join(" ")}`;

    return new TrekMailApiError(statusCode, code, message, {
      extra: Object.fromEntries(
        Object.entries(body).filter(([key]) => key !== "error"),
      ),
    });
  }

  toMcpText(): string {
    let text = `API Error [${this.code}]: ${this.message}`;
    if (this.hint) text += `\nHint: ${this.hint}`;
    if (this.requestId) text += `\nRequest ID: ${this.requestId}`;

    const planGatedCodes = [
      "plan_api_disabled",
      "token_scope_blocked_by_plan",
      "feature_not_available",
      "plan_limit_reached",
    ];
    if (planGatedCodes.includes(this.code)) {
      text +=
        "\nAction: Check your TrekMail plan. API access requires a Pro or Agency subscription.";
    }

    // A sending allowance is used up. Retrying before it renews cannot work,
    // and the API deliberately sends no retry_after: say when instead.
    const dimension = this.extra["dimension"];
    if (typeof dimension === "string" && dimension !== "") {
      const resetsAt = this.extra["resets_at"];
      text +=
        dimension === "recipients_per_message"
          ? "\nAction: Do not retry as is. Split the message so each part has fewer recipients (To + Cc + Bcc)."
          : `\nAction: Do not retry before ${typeof resetsAt === "string" ? resetsAt : "the allowance renews"}. get_mailbox_sending_limits (message token) or get_sending_limits (account token) shows the allowance and when it renews.`;
    }

    const sharedMailboxAction = SHARED_MAILBOX_ACTIONS[this.code];
    if (sharedMailboxAction) text += `\nAction: ${sharedMailboxAction}`;
    const storageAction = STORAGE_ACTIONS[this.code];
    if (storageAction) text += `\nAction: ${storageAction}`;
    const privateNoteAction = PRIVATE_NOTE_ACTIONS[this.code];
    if (privateNoteAction) text += `\nAction: ${privateNoteAction}`;
    const inviteAction = INVITE_ACTIONS[this.code];
    if (inviteAction) text += `\nAction: ${inviteAction}`;
    const sendingIpAction = SENDING_IP_ACTIONS[this.code];
    if (sendingIpAction) text += `\nAction: ${sendingIpAction}`;
    const details = this.extra["details"];
    if (
      this.code === "validation_error" &&
      details !== null &&
      typeof details === "object" &&
      "shared_mailbox_id" in details
    ) {
      text +=
        "\nAction: Call save_draft or update_draft again without shared_mailbox_id, or send directly with send_message and shared_mailbox_id.";
    }

    if (Object.keys(this.extra).length > 0) {
      text += `\nDetails: ${JSON.stringify(this.extra)}`;
    }
    return text;
  }
}

/**
 * Shared mailbox refusals name the MCP tool that fixes each one, so an agent
 * acts on it instead of retrying or switching to another From address. The
 * API hint names the REST call; Details carries the ids for the next call.
 */
const SHARED_MAILBOX_ACTIONS: Readonly<Record<string, string>> = {
  no_access_left:
    "Keep can_read or can_send true. To take away all access, call remove_shared_mailbox_member.",
  send_only_disabled:
    "Do not retry. Keep can_read true, or set can_send false for read-only access; send-only access is not turned on for this service yet.",
  last_reader:
    "Give another member Read first (update_shared_mailbox_member with can_read=true, or add_shared_mailbox_member), then repeat this call.",
  already_member:
    "Call update_shared_mailbox_member with the member_id from Details instead of adding the member again.",
  shared_mailbox_send_denied:
    "Do not retry with another From address or identity. Tell the user that an administrator can grant Read and Send as (update_shared_mailbox_member), or that they can send from webmail or a mail app.",
  identity_unavailable:
    "Call list_identities and use an id from it, or leave identity_id out. Team addresses from send-only access cannot be used through MCP.",
  identity_delegated:
    "Leave this identity unchanged. Its access follows the shared mailbox (update_shared_mailbox_member or remove_shared_mailbox_member); its signature is edited in webmail.",
};

/**
 * A Private Notes refusal that consumed nothing. The server's own message speaks to people ("update your app"); an
 * agent on the hosted server usually only left out what its decrypting module can open.
 */
const PRIVATE_NOTE_ACTIONS: Readonly<Record<string, string>> = {
  private_note_client_outdated:
    `Nothing was consumed, so calling consume_private_note_encrypted again is safe. Pass max_ciphertext_bytes set to the MAX_CIPHERTEXT_BYTES export of the Private Notes module that will decrypt the note (${PRIVATE_NOTE_MAX_CIPHERTEXT_BYTES} in @trekmail/mcp-server/private-notes 1.15.0 and later). A module without that export cannot open this note: update it first.`,
};

/**
 * Mailbox setup invitation refusals (ticket #581) name the invite tool that
 * moves things on. The API hint names the REST call. The same codes come from
 * create_invite, create_invites_bulk (per row), resend_invite and cancel_invite.
 */
const INVITE_ACTIONS: Readonly<Record<string, string>> = {
  localpart_pending:
    "Do not create it again: a pending invitation already holds this mailbox name. Find it with list_invites, then resend_invite emails it again, or cancel_invite frees the name for a new invitation.",
  localpart_exists:
    "Do not invite this name again: the mailbox already exists. Choose another mailbox name, or manage the existing mailbox.",
  invite_already_used:
    "Do not retry: the recipient already set the mailbox up with this invitation. Manage the mailbox itself (list_mailboxes).",
  invite_canceled:
    "Do not retry: a canceled invitation cannot be resent. Send a new one with create_invite for the same mailbox name.",
  invite_expired:
    "Nothing to cancel: an expired invitation no longer holds the mailbox name. create_invite works for that name, or resend_invite revives this invitation with a new link.",
  mailbox_limit_reached:
    "Do not retry unchanged: this domain has no mailbox left on the plan, and pending invitations count. Free one first: cancel an invitation the user no longer needs (list_invites, then cancel_invite) or delete an unused mailbox (create_delete_intent).",
};

/**
 * Sending IP refusals (set_domain_sending_ip, set_account_sending_ip_default)
 * name the tool that moves things on. The API hint names the REST call.
 */
const SENDING_IP_ACTIONS: Readonly<Record<string, string>> = {
  sending_ip_not_ready:
    "Do not retry with this IP. Call list_sending_ips and choose an IP whose selectable is true.",
  domain_not_on_managed_smtp:
    "Put the domain on managed SMTP first (set_domain_smtp with smtp_mode platform), then repeat this call.",
  sending_ip_paused:
    "Do not retry. Tell the user to contact support to have the paused IP reviewed.",
  sending_ip_route_changed:
    "Read the routes again (list_sending_ips or get_domain_sending_ip), then repeat this call with an IP whose selectable is true.",
};

/**
 * Storage refusals, the account pool's and a White Label client storage
 * limit's (ticket #482), say which call frees room instead of leaving an agent
 * to retry the same size. The same code comes from several tools (create,
 * invite, restore, set_mailbox_storage, and per row from the bulk tools), so
 * every line holds for all of them. Details carries the numbers where the API
 * sends them.
 *
 * The same line reaches the reseller's agent and the client's, and MCP cannot
 * tell them apart, so none of it may say what only one of them should hear.
 * The client is told what the dashboard and the API tell it (plan D18): ask
 * the administrator. Never "upgrade the plan", never "the reseller", never
 * "White Label": a client's agent repeats these words to the client.
 *
 * Ticket #547 adds the client's mailbox caps: a maximum number of mailboxes
 * (pending invitations count) and a mailbox size, which also takes shared
 * storage away in those domains. The older lines say "shared storage" only
 * where the client has no mailbox size, since there it would be refused.
 */
const STORAGE_ACTIONS: Readonly<Record<string, string>> = {
  storage_pool_exceeded:
    "Do not retry unchanged. Where this call takes a size, use a smaller fixed size or, where the client has no mailbox size, shared storage; or free room first by moving another mailbox to shared storage or a smaller fixed size (set_mailbox_storage).",
  client_storage_limit_exceeded:
    "Do not retry with the same size. Choose at most available_mb from Details, or shared storage where the client has no mailbox size, or free room by reducing another fixed-size mailbox in these domains (set_mailbox_storage). Only a connection that reaches every domain can raise the limit (set_client_limit); any other connection asks the account administrator for more space.",
  client_storage_below_usage:
    "Choose a fixed size of at least used_mb from Details or, where the client has no mailbox size, move the mailbox to shared storage (set_mailbox_storage with storage_allocation_mb=null), which is never refused for its size.",
  client_storage_limit_too_low:
    "Choose a limit of at least minimum_mb from Details: a limit cannot go below the fixed sizes and open dedicated invites in its domains (allocated_mb), or what they already store (used_mb).",
  client_storage_domains_conflict:
    "Do not retry unchanged: these domains are under different limits (client_limit_ids in Details), and one call cannot merge them. Change each limit on its own domains, or first take a domain out of its limit with set_client_limit (that client_limit_id and the domain_ids it keeps) or remove_client_limit.",
  client_mailbox_limit_reached:
    "Do not retry unchanged: the client already has its most mailboxes, pending invitations included (max_mailboxes, mailboxes and pending_invites in Details when they are sent). Free one first: delete a mailbox in these domains (create_delete_intent). A pending invitation frees its place when it expires or is canceled: find one the user no longer needs with list_invites and, after the user agrees, cancel it with cancel_invite. Only a connection that reaches every domain can raise max_mailboxes (set_client_limit); any other connection asks the account administrator for more mailboxes.",
  client_mailbox_size_exceeded:
    "Do not retry with the same size. Choose at most max_mailbox_size_mb from Details; when creating or inviting, leaving the size out gives exactly that size. Only a connection that reaches every domain can raise mailbox_size_mb (set_client_limit); any other connection asks the account administrator for larger mailboxes.",
  client_mailbox_size_required:
    "Do not retry with shared storage: these domains have none. Choose a fixed size of at most max_mailbox_size_mb from Details (set_mailbox_storage). Only a connection that reaches every domain can remove mailbox_size_mb (set_client_limit with mailbox_size_mb=null); any other connection asks the account administrator.",
  client_mailbox_size_above_limit:
    "Do not retry unchanged: mailbox_size_mb may not be more than storage_limit_mb (both in Details). In the same set_client_limit call, choose a smaller mailbox_size_mb, a larger storage_limit_mb, or mailbox_size_mb=null.",
  shared_folder_client_storage_limit:
    "Do not retry. A mailbox in a domain under a client storage limit keeps its folders in its own Drive: create them without is_shared, and do not share them with the whole account.",
};

/**
 * Error thrown for client-side issues (network, timeout, config).
 */
export class TrekMailClientError extends Error {
  constructor(message: string, cause?: unknown) {
    super(message, { cause });
    this.name = "TrekMailClientError";
  }
}
