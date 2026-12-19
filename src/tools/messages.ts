import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { TrekMailClient } from "../client.js";
import type { Config } from "../config.js";
import { idempotencyKey } from "../idempotency.js";
import { TrekMailApiError } from "../errors.js";
import { callApi, errorResult } from "./util.js";

export function registerMessageToolHandlers(
  server: McpServer,
  client: TrekMailClient,
  config: Config,
): void {
  server.registerTool(
    "list_messages",
    {
      title: "List Messages",
      description:
        "List messages in an authorized mailbox IMAP folder, newest first (by date), with cursor-based pagination: while pagination.has_more is true, call again with before_uid = pagination.next_before_uid and before_date = pagination.next_before_date. A search page can come back short or empty while has_more is true — the search continues on the next page, so keep paging before concluding nothing matched. Filter with query (webmail operators). scope=subtree|all searches more folders: needs a filter, returns at most 20 newest matches with their folder, no paging. Each message includes id and web_url (both may be null). By default reads the TrekMail mailbox; external_account_id reads a previously connected external provider's IMAP inbox belonging to that mailbox. Requires messages:read scope; does not accept arbitrary server addresses or credentials.",
      inputSchema: {
        folder: z
          .string()
          .max(255)
          .optional()
          .describe("IMAP folder path (default: INBOX)"),
        limit: z
          .number()
          .int()
          .min(1)
          .max(50)
          .optional()
          .describe("Max messages to return (1-50, default 20)"),
        before_uid: z
          .number()
          .int()
          .positive()
          .optional()
          .describe("Cursor from the previous page: pagination.next_before_uid. Messages are ordered by date, not UID, so send before_date with it"),
        before_date: z
          .number()
          .int()
          .min(0)
          .optional()
          .describe("Cursor from the previous page: pagination.next_before_date (Unix seconds). Send it together with before_uid"),
        since: z
          .string()
          .optional()
          .describe("Only return messages since this date (ISO 8601)"),
        unread_only: z
          .boolean()
          .optional()
          .describe("Only return unread messages"),
        search: z
          .string()
          .max(200)
          .optional()
          .describe("Text to find anywhere in the message, headers and body (max 200 chars). Do not combine with query"),
        query: z
          .string()
          .max(200)
          .optional()
          .describe("Webmail operators and words, e.g. \"from:anna has:attachment after:2026-10-01 contract\". Also to:, subject:, is:unread, is:starred, before:, larger:5M, smaller:"),
        scope: z
          .enum(["folder", "subtree", "all"])
          .optional()
          .describe("folder (default), subtree (with subfolders) or all"),
        external_account_id: z
          .number()
          .int()
          .positive()
          .optional()
          .describe("Read from a connected external account instead of the mailbox"),
      },
    },
    async ({ folder, limit, before_uid, before_date, since, unread_only, search, query, scope, external_account_id }) => {
      return callApi(() =>
        client.listMessages({ folder, limit, before_uid, before_date, since, unread_only, search, query, scope, external_account_id }),
      );
    },
  );

  server.registerTool(
    "read_message",
    {
      title: "Read Message",
      description:
        "Read one message by id or IMAP UID, including full body and attachment metadata, from the authorized TrekMail mailbox or, with external_account_id, its previously connected external provider's IMAP inbox. The id from list_messages stays the same when the message moves to another folder; web_url is a link a person can open in webmail. Only sources belonging to the authorized mailbox are accessible. Requires messages:read scope; does not accept arbitrary server addresses or credentials.",
      inputSchema: {
        id: z
          .string()
          .regex(/^m1_[A-Za-z0-9_-]{24}$/)
          .optional()
          .describe("Message id from list_messages (preferred)"),
        uid: z
          .number()
          .int()
          .positive()
          .optional()
          .describe("Message UID in the folder. Required without id; with id and folder, where it was last seen"),
        folder: z
          .string()
          .max(255)
          .optional()
          .describe("With id, the last known folder. With uid alone, the folder to read (default INBOX)"),
        external_account_id: z
          .number()
          .int()
          .positive()
          .optional()
          .describe("Read from a connected external account instead of the mailbox"),
      },
    },
    async ({ id, uid, folder, external_account_id }) => {
      if (id !== undefined) {
        return callApi(() => client.getMessageById(id, { folder, uid, external_account_id }));
      }
      if (uid === undefined) {
        // Hosted directory profiles discard unstructured error text.
        return errorResult(JSON.stringify({
          error: "missing_message_identifier",
          message: "Send id (preferred) or uid to read a message.",
        }));
      }
      return callApi(() => client.getMessage(uid, { folder, external_account_id }));
    },
  );

  server.registerTool(
    "send_message",
    {
      title: "Send Message",
      description:
        "Send an email from the mailbox. Requires a message token with messages:send scope. Both TREKMAIL_ALLOW_SENDING=true and confirm_send=true are required as safety gates. The message is queued for delivery and a message_id and request_id are returned immediately — accepted, not yet sent: sending allowances are checked again when it leaves the queue, so call get_message_delivery with the request_id to confirm it went out. If an allowance is already used up the call fails with sending_limit_exceeded, naming the allowance and when it renews; do not retry before resets_at. A message whose delivery failed can be sent again later with the same content: it is not answered with the earlier result.",
      inputSchema: {
        to: z
          .array(z.string().email())
          .min(1)
          .max(10)
          .describe("Recipient email addresses (max 10 total across to+cc+bcc)"),
        cc: z
          .array(z.string().email())
          .max(10)
          .optional()
          .describe("CC recipient email addresses"),
        bcc: z
          .array(z.string().email())
          .max(10)
          .optional()
          .describe("BCC recipient email addresses"),
        subject: z
          .string()
          .min(1)
          .max(998)
          .describe("Email subject line (max 998 chars)"),
        body_text: z
          .string()
          .max(204800)
          .optional()
          .describe("Plain text body (max 200 KB). At least one of body_text or body_html is required."),
        body_html: z
          .string()
          .max(512000)
          .optional()
          .describe("HTML body (max 500 KB). At least one of body_text or body_html is required."),
        attachments: z
          .array(
            z.object({
              filename: z.string().max(255),
              content_type: z.string().max(255),
              content_base64: z.string(),
            }),
          )
          .max(5)
          .optional()
          .describe("File attachments (max 5 files, 5 MB each, 10 MB total)"),
        reply_to_message_id: z
          .string()
          .max(500)
          .optional()
          .describe("Message-ID to reply to (sets In-Reply-To and References headers)"),
        headers: z
          .record(z.string(), z.string().max(998))
          .optional()
          .describe(
            "Optional whitelisted outbound headers. Allowed: 'List-Unsubscribe', 'List-Unsubscribe-Post' (RFC 8058), 'Reply-To', and any 'X-*' custom tracking header. Values must not contain CR/LF and are capped at 998 chars per RFC 2822. Managed headers (From, Subject, Date, Message-Id, Authentication-Results, DKIM-Signature, etc.) are rejected with 422.",
          ),
        confirm_send: z
          .boolean()
          .describe(
            "Must be true to send. This is a safety gate to prevent accidental email sends.",
          ),
        idempotency_key: z
          .string()
          .optional()
          .describe(
            "Optional idempotency key. If omitted, a deterministic key is generated from the params.",
          ),
        apply_default_recipients: z
          .boolean()
          .optional()
          .describe(
            "Set false to skip this mailbox's Default CC/BCC on this one message. They are applied by default, exactly as they are for mail written in the web app.",
          ),
        external_account_id: z
          .number()
          .int()
          .positive()
          .optional()
          .describe(
            "Send FROM a connected external account (Gmail/Outlook/IMAP) instead of the mailbox. The message goes out through that account's own SMTP and is saved to its Sent folder. An account whose address is on one of this account's own TrekMail domains goes out through that domain instead, and is refused (connected_account_own_domain) when this mailbox may not send as that address.",
          ),
        identity_id: z
          .number()
          .int()
          .positive()
          .optional()
          .describe(
            "Use one identity returned by list_identities. Delegated team identities are excluded and cannot be used here. For a connected-inbox Send As identity, external_account_id must identify the same source.",
          ),
        shared_mailbox_id: z
          .number()
          .int()
          .positive()
          .optional()
          .describe(
            "Send AS a shared (team) mailbox. The token stays the acting member; this names the shared mailbox the message goes out as. Requires both can_read and can_send. Send-only members must use webmail or a mail app; delegated identities are not supported by the Message API yet. A shared mailbox cannot send on its own.",
          ),
      },
      annotations: {
        destructiveHint: true,
      },
    },
    async ({
      to,
      cc,
      bcc,
      subject,
      body_text,
      body_html,
      attachments,
      reply_to_message_id,
      headers,
      confirm_send,
      idempotency_key,
      external_account_id,
      identity_id,
      shared_mailbox_id,
      apply_default_recipients,
    }) => {
      if (!config.allowSending) {
        return errorResult(
          "Sending is disabled. Set TREKMAIL_ALLOW_SENDING=true to enable email sending via the MCP server.",
        );
      }

      if (!confirm_send) {
        return errorResult(
          "Send not confirmed. Set confirm_send=true to send the email. This action will deliver a real email to the recipients.",
        );
      }

      // Validate at least one body is provided
      if (!body_text && !body_html) {
        return errorResult(
          "At least one of body_text or body_html is required.",
        );
      }

      // Validate total recipient count (API limit is 10)
      const totalRecipients =
        to.length + (cc?.length ?? 0) + (bcc?.length ?? 0);
      if (totalRecipients > 10) {
        return errorResult(
          `Total recipients (to + cc + bcc) must not exceed 10. Got ${totalRecipients}.`,
        );
      }

      // Build API request body
      const body: Record<string, unknown> = {
        to,
        subject,
        body: {
          text: body_text ?? null,
          html: body_html ?? null,
        },
      };

      if (cc && cc.length > 0) body.cc = cc;
      if (bcc && bcc.length > 0) body.bcc = bcc;
      if (attachments && attachments.length > 0) body.attachments = attachments;
      if (reply_to_message_id) body.reply_to_message_id = reply_to_message_id;
      if (headers && Object.keys(headers).length > 0) body.headers = headers;
      if (external_account_id) body.external_account_id = external_account_id;
      if (identity_id) body.identity_id = identity_id;
      if (shared_mailbox_id) body.shared_mailbox_id = shared_mailbox_id;
      if (apply_default_recipients === false) body.apply_default_recipients = false;

      // Generate idempotency key (exclude confirm_send from hash). The external
      // account is part of the identity — the same message from two accounts is
      // two distinct sends and must not dedupe to one.
      const idemKey = idempotencyKey(
        "send_message",
        { to, cc, bcc, subject, body_text, body_html, attachments, reply_to_message_id, headers, external_account_id, identity_id, shared_mailbox_id, apply_default_recipients },
        idempotency_key,
      );

      return callApi(() => client.sendMessage(body, idemKey));
    },
  );

  server.registerTool(
    "get_message_delivery",
    {
      title: "Get Message Delivery",
      description:
        "What happened to a message accepted by send_message: pending, sending, sent, failed or delivery_uncertain. Pass the request_id send_message returned; any message token for the same mailbox can check it. A message refused by a sending allowance has failure.code = sending_limit_exceeded with the allowance (dimension), its numbers and when it renews (resets_at).",
      inputSchema: {
        request_id: z
          .string()
          .min(1)
          .max(255)
          .describe("request_id returned by send_message"),
      },
    },
    async ({ request_id }) => {
      return callApi(() => client.getMessageDelivery(request_id));
    },
  );

  server.registerTool(
    "get_mailbox_sending_limits",
    {
      title: "Get Mailbox Sending Limits",
      description:
        "How many more recipients this token's mailbox can send to today (remaining_today — the lowest of its own, its domain's and the account's allowance; null while that lowest is the account-wide total and some of it is left, which only an account token sees through get_sending_limits), the most recipients one message may have, when the allowance renews, and the REST API's own caps for this token. Recipients are counted across To, Cc and Bcc.",
      inputSchema: {},
    },
    async () => {
      return callApi(() => client.getMailboxSendingLimits());
    },
  );

  server.registerTool(
    "delete_message",
    {
      title: "Delete Message",
      description:
        "Permanently delete a message by IMAP UID. This marks the message as \\Deleted and expunges it. Requires TREKMAIL_ALLOW_DESTRUCTIVE=true.",
      inputSchema: {
        uid: z
          .number()
          .int()
          .positive()
          .describe("IMAP UID of the message to delete"),
        folder: z
          .string()
          .max(255)
          .optional()
          .describe("IMAP folder path (default: INBOX)"),
        external_account_id: z
          .number()
          .int()
          .positive()
          .optional()
          .describe("Act on a connected external account instead of the mailbox"),
      },
      annotations: { destructiveHint: true },
    },
    async ({ uid, folder, external_account_id }) => {
      if (!config.allowDestructive) {
        return errorResult(
          "Message deletion is disabled. Set TREKMAIL_ALLOW_DESTRUCTIVE=true in environment to enable.",
        );
      }
      return callApi(() => client.deleteMessage(uid, { folder, external_account_id }));
    },
  );

  server.registerTool(
    "move_message",
    {
      title: "Move Message",
      description:
        "Move a message to a different IMAP folder. Copies the message to the destination and deletes it from the source.",
      inputSchema: {
        uid: z
          .number()
          .int()
          .positive()
          .describe("IMAP UID of the message to move"),
        folder: z
          .string()
          .max(255)
          .optional()
          .describe("Source IMAP folder (default: INBOX)"),
        destination: z
          .string()
          .max(255)
          .describe("Destination IMAP folder path"),
        external_account_id: z
          .number()
          .int()
          .positive()
          .optional()
          .describe("Act on a connected external account instead of the mailbox"),
      },
      annotations: { destructiveHint: true },
    },
    async ({ uid, folder, destination, external_account_id }) => {
      if (!config.allowDestructive) {
        return errorResult(
          "Destructive operations are disabled. Set TREKMAIL_ALLOW_DESTRUCTIVE=true to move messages.",
        );
      }
      return callApi(() =>
        client.moveMessage(uid, { folder, destination, external_account_id }),
      );
    },
  );

  server.registerTool(
    "list_folders",
    {
      title: "List Folders",
      description:
        "List all IMAP folders for the mailbox (or a connected external account). Returns each folder's name, raw path, delimiter, and hierarchy metadata (parent path, depth, has_children) so the folder tree can be reconstructed. Use the raw path with create_folder's `parent` to nest new folders.",
      inputSchema: {
        external_account_id: z
          .number()
          .int()
          .positive()
          .optional()
          .describe("List a connected external account's folders instead of the mailbox"),
      },
    },
    async ({ external_account_id }) => {
      return callApi(() => client.listFolders({ external_account_id }));
    },
  );

  server.registerTool(
    "update_message_flags",
    {
      title: "Update Message Flags",
      description:
        "Update flags (read/unread, starred/unstarred) on a message by IMAP UID. Requires a message token with messages:write scope.",
      inputSchema: {
        uid: z
          .number()
          .int()
          .positive()
          .describe("IMAP UID of the message"),
        folder: z
          .string()
          .max(255)
          .optional()
          .describe("IMAP folder path (default: INBOX)"),
        seen: z
          .boolean()
          .optional()
          .describe("Mark as read (true) or unread (false)"),
        flagged: z
          .boolean()
          .optional()
          .describe("Mark as starred (true) or unstarred (false)"),
        external_account_id: z
          .number()
          .int()
          .positive()
          .optional()
          .describe("Act on a connected external account instead of the mailbox"),
      },
      annotations: { destructiveHint: true },
    },
    async ({ uid, folder, seen, flagged, external_account_id }) => {
      if (!config.allowDestructive) {
        return errorResult(
          "Destructive operations are disabled. Set TREKMAIL_ALLOW_DESTRUCTIVE=true to update message flags.",
        );
      }
      if (seen === undefined && flagged === undefined) {
        return errorResult(
          "At least one flag (seen, flagged) must be specified.",
        );
      }

      const flags: Record<string, boolean> = {};
      if (seen !== undefined) flags.seen = seen;
      if (flagged !== undefined) flags.flagged = flagged;

      return callApi(() =>
        client.updateMessageFlags(uid, flags, { folder, external_account_id }),
      );
    },
  );

  // --- Attachments ---

  // Over 25 MB the base64 endpoints answer 413: hand back a download link instead,
  // the way drive_file_download_url does — any size, a plain HTTP GET, no auth header.
  const TOO_LARGE_NOTE =
    "Too large to return inline (over 25 MB). Download it from download_url with a plain HTTP GET (no Authorization header) before expires_at.";

  server.registerTool(
    "download_attachment",
    {
      title: "Download Attachment",
      description:
        "Download a single attachment from a message by its index. Returns base64-encoded content for files up to 25 MB. For a bigger file, or with link_only=true, returns instead a short-lived download_url (any size; fetch it with a plain HTTP GET, no auth header, before expires_at) with filename, content_type and size_bytes. Prefer link_only=true to save files without putting their bytes in the conversation.",
      inputSchema: {
        uid: z
          .number()
          .int()
          .positive()
          .describe("IMAP UID of the message"),
        index: z
          .number()
          .int()
          .min(0)
          .describe("Zero-based attachment index"),
        folder: z
          .string()
          .max(255)
          .optional()
          .describe("IMAP folder path (default: INBOX)"),
        external_account_id: z
          .number()
          .int()
          .positive()
          .optional()
          .describe("Download from a connected external account (Gmail/Outlook/IMAP) instead of the mailbox"),
        link_only: z
          .boolean()
          .optional()
          .describe("Return a short-lived download_url instead of the base64 content (any size)"),
      },
    },
    async ({ uid, index, folder, external_account_id, link_only }) => {
      return callApi(async () => {
        const params = { folder, external_account_id };
        if (link_only) {
          return client.getAttachmentDownloadUrl(uid, index, params);
        }
        try {
          return await client.downloadAttachment(uid, index, params);
        } catch (error) {
          if (error instanceof TrekMailApiError && error.statusCode === 413) {
            const link = (await client.getAttachmentDownloadUrl(uid, index, params)) as Record<string, unknown>;
            return { ...link, note: TOO_LARGE_NOTE };
          }
          throw error;
        }
      });
    },
  );

  server.registerTool(
    "download_all_attachments",
    {
      title: "Download All Attachments",
      description:
        "Download all attachments from a message as one ZIP. Returns the ZIP base64-encoded when it is up to 25 MB. For a bigger one, or with link_only=true, returns instead a short-lived download_url (any total size; fetch it with a plain HTTP GET, no auth header, before expires_at) with size_bytes and count.",
      inputSchema: {
        uid: z
          .number()
          .int()
          .positive()
          .describe("IMAP UID of the message"),
        folder: z
          .string()
          .max(255)
          .optional()
          .describe("IMAP folder path (default: INBOX)"),
        external_account_id: z
          .number()
          .int()
          .positive()
          .optional()
          .describe("Download from a connected external account (Gmail/Outlook/IMAP) instead of the mailbox"),
        link_only: z
          .boolean()
          .optional()
          .describe("Return a short-lived download_url for the ZIP instead of its base64 content (any size)"),
      },
    },
    async ({ uid, folder, external_account_id, link_only }) => {
      return callApi(async () => {
        const params = { folder, external_account_id };
        if (link_only) {
          return client.getAttachmentsDownloadUrl(uid, params);
        }
        try {
          return await client.downloadAllAttachments(uid, params);
        } catch (error) {
          if (error instanceof TrekMailApiError && error.statusCode === 413) {
            const link = (await client.getAttachmentsDownloadUrl(uid, params)) as Record<string, unknown>;
            return { ...link, note: TOO_LARGE_NOTE };
          }
          throw error;
        }
      });
    },
  );

  // --- Raw Message ---

  server.registerTool(
    "get_raw_message",
    {
      title: "Get Raw Message",
      description:
        "Get the full RFC822 raw source of a message, including all headers. Useful for debugging delivery issues, analyzing headers, or forwarding as .eml. The API transports the source base64-encoded (raw_base64); this tool decodes it into a `raw` text field (non-UTF-8 bytes become replacement characters).",
      inputSchema: {
        uid: z
          .number()
          .int()
          .positive()
          .describe("IMAP UID of the message"),
        folder: z
          .string()
          .max(255)
          .optional()
          .describe("IMAP folder path (default: INBOX)"),
        external_account_id: z
          .number()
          .int()
          .positive()
          .optional()
          .describe("Read from a connected external account (Gmail/Outlook/IMAP) instead of the mailbox"),
      },
    },
    async ({ uid, folder, external_account_id }) => {
      return callApi(async () => {
        const result = await client.getRawMessage(uid, { folder, external_account_id });
        if (
          result &&
          typeof result === "object" &&
          typeof (result as Record<string, unknown>).raw_base64 === "string"
        ) {
          const { raw_base64, ...rest } = result as Record<string, unknown>;
          return {
            ...rest,
            raw: Buffer.from(raw_base64 as string, "base64").toString("utf8"),
          };
        }
        return result;
      });
    },
  );

  // --- Drafts ---

  server.registerTool(
    "save_draft",
    {
      title: "Save Draft",
      description:
        "Save a new draft to the IMAP Drafts folder. Accepts structured JSON with to, cc, bcc, subject, body (text/html), and optional base64 attachments. Returns the new draft's uid and uidvalidity; keep both together for update_draft.",
      inputSchema: {
        to: z
          .array(z.string().email())
          .max(10)
          .optional()
          .describe("Recipient email addresses"),
        cc: z
          .array(z.string().email())
          .max(10)
          .optional()
          .describe("CC email addresses"),
        bcc: z
          .array(z.string().email())
          .max(10)
          .optional()
          .describe("BCC email addresses"),
        subject: z
          .string()
          .max(998)
          .optional()
          .describe("Email subject"),
        body_text: z
          .string()
          .max(204800)
          .optional()
          .describe("Plain text body"),
        body_html: z
          .string()
          .max(512000)
          .optional()
          .describe("HTML body"),
        attachments: z
          .array(
            z.object({
              filename: z.string().max(255),
              content_type: z.string().max(255),
              content_base64: z.string(),
            }),
          )
          .max(20)
          .optional()
          .describe("File attachments (base64-encoded, max 25 MB total)"),
        external_account_id: z
          .number()
          .int()
          .positive()
          .optional()
          .describe("Save into a connected external account's Drafts (Gmail/Outlook/IMAP) instead of the mailbox"),
        identity_id: z.number().int().positive().optional().describe("From identity returned by list_identities"),
        idempotency_key: z
          .string()
          .optional()
          .describe(
            "Optional idempotency key. If omitted, a fresh key is generated per call, so two identical calls save two drafts. Pass the same key to make a retry safe.",
          ),
      },
      annotations: { destructiveHint: true },
    },
    async ({ to, cc, bcc, subject, body_text, body_html, attachments, external_account_id, identity_id, idempotency_key }) => {
      if (!config.allowDestructive) {
        return errorResult(
          "Destructive operations are disabled. Set TREKMAIL_ALLOW_DESTRUCTIVE=true to save drafts (writes to the Drafts folder).",
        );
      }
      const body: Record<string, unknown> = {};
      if (to) body.to = to;
      if (cc) body.cc = cc;
      if (bcc) body.bcc = bcc;
      if (subject) body.subject = subject;
      if (body_text || body_html) {
        body.body = { text: body_text ?? null, html: body_html ?? null };
      }
      if (attachments) body.attachments = attachments;
      if (external_account_id) body.external_account_id = external_account_id;
      if (identity_id) body.identity_id = identity_id;
      return callApi(() => client.saveDraft(body, idempotency_key));
    },
  );

  server.registerTool(
    "update_draft",
    {
      title: "Update Draft",
      description:
        "Update an existing draft by its IMAP uid and uidvalidity. Deletes the old draft only within that exact folder epoch and appends a replacement, so the response returns a NEW uid and uidvalidity pair.",
      inputSchema: {
        uid: z
          .number()
          .int()
          .positive()
          .describe("IMAP UID of the existing draft to replace"),
        uidvalidity: z
          .number()
          .int()
          .positive()
          .describe("UIDVALIDITY returned with this draft by save_draft or read_message"),
        to: z.array(z.string().email()).max(10).optional(),
        cc: z.array(z.string().email()).max(10).optional(),
        bcc: z.array(z.string().email()).max(10).optional(),
        subject: z.string().max(998).optional(),
        body_text: z.string().max(204800).optional(),
        body_html: z.string().max(512000).optional(),
        attachments: z
          .array(
            z.object({
              filename: z.string().max(255),
              content_type: z.string().max(255),
              content_base64: z.string(),
            }),
          )
          .max(20)
          .optional(),
        external_account_id: z
          .number()
          .int()
          .positive()
          .optional()
          .describe("Update a draft in a connected external account's Drafts (Gmail/Outlook/IMAP) instead of the mailbox"),
        identity_id: z.number().int().positive().optional().describe("From identity returned by list_identities"),
        idempotency_key: z
          .string()
          .optional()
          .describe(
            "Optional idempotency key. If omitted, a fresh key is generated per call, so re-applying earlier content really updates the draft. Pass the same key to make a retry safe.",
          ),
      },
      annotations: { destructiveHint: true },
    },
    async ({ uid, uidvalidity, to, cc, bcc, subject, body_text, body_html, attachments, external_account_id, identity_id, idempotency_key }) => {
      if (!config.allowDestructive) {
        return errorResult(
          "Destructive operations are disabled. Set TREKMAIL_ALLOW_DESTRUCTIVE=true to update drafts (replaces the existing draft).",
        );
      }
      const body: Record<string, unknown> = { uidvalidity };
      if (to) body.to = to;
      if (cc) body.cc = cc;
      if (bcc) body.bcc = bcc;
      if (subject) body.subject = subject;
      if (body_text || body_html) {
        body.body = { text: body_text ?? null, html: body_html ?? null };
      }
      if (attachments) body.attachments = attachments;
      if (external_account_id) body.external_account_id = external_account_id;
      if (identity_id) body.identity_id = identity_id;
      return callApi(() => client.updateDraft(uid, body, idempotency_key));
    },
  );

  // --- Spam / Ham ---

  server.registerTool(
    "report_spam",
    {
      title: "Report Spam",
      description:
        "Report a message as spam. Trains the anti-spam filter (Rspamd) and moves the message to the Junk folder. Returns whether Rspamd training succeeded.",
      inputSchema: {
        uid: z
          .number()
          .int()
          .positive()
          .describe("IMAP UID of the message to report as spam"),
        folder: z
          .string()
          .max(255)
          .optional()
          .describe("Source IMAP folder (default: INBOX)"),
      },
      annotations: { destructiveHint: true },
    },
    async ({ uid, folder }) => {
      if (!config.allowDestructive) {
        return errorResult(
          "Destructive operations are disabled. Set TREKMAIL_ALLOW_DESTRUCTIVE=true to report spam (moves message and trains the anti-spam filter).",
        );
      }
      return callApi(() => client.reportSpam(uid, { folder }));
    },
  );

  server.registerTool(
    "report_ham",
    {
      title: "Report Not Spam",
      description:
        "Report a message as not spam (ham). Trains the anti-spam filter (Rspamd) and moves the message to INBOX. Returns whether Rspamd training succeeded.",
      inputSchema: {
        uid: z
          .number()
          .int()
          .positive()
          .describe("IMAP UID of the message to report as not-spam"),
        folder: z
          .string()
          .max(255)
          .optional()
          .describe("Source IMAP folder (default: Junk)"),
      },
      annotations: { destructiveHint: true },
    },
    async ({ uid, folder }) => {
      if (!config.allowDestructive) {
        return errorResult(
          "Destructive operations are disabled. Set TREKMAIL_ALLOW_DESTRUCTIVE=true to report ham (moves message and trains the anti-spam filter).",
        );
      }
      return callApi(() => client.reportHam(uid, { folder }));
    },
  );

  // --- Bulk Actions ---

  server.registerTool(
    "bulk_action",
    {
      title: "Bulk Message Action",
      description:
        "Perform an action on up to 50 messages at once, or on every message in the folder that a search matches. Actions: read, unread, star, unstar, delete, move, spam, notspam. delete moves the messages to Trash, as webmail does, and removes them for good only when the folder is Trash itself. The 'destination' parameter is required for 'move'. Or act on every match of a search in one folder: select='matching' with query instead of uids; dry_run=true first to count. Not spam/notspam; at most 2,000 per call (above that nothing changes, narrow by dates).",
      inputSchema: {
        folder: z
          .string()
          .max(255)
          .describe("IMAP folder containing the messages"),
        uids: z
          .array(z.number().int().positive())
          .min(1)
          .max(50)
          .optional()
          .describe("IMAP UIDs (max 50), unless select='matching'"),
        select: z
          .enum(["uids", "matching"])
          .optional()
          .describe("uids (default) or matching"),
        query: z
          .string()
          .max(200)
          .optional()
          .describe("With matching: webmail search operators"),
        all_in_folder: z
          .boolean()
          .optional()
          .describe("With matching and no query: the whole folder"),
        dry_run: z
          .boolean()
          .optional()
          .describe("With matching: count only, change nothing"),
        action: z
          .enum(["read", "unread", "star", "unstar", "delete", "move", "spam", "notspam"])
          .describe("Action to perform on all messages"),
        destination: z
          .string()
          .max(255)
          .optional()
          .describe("Destination folder (required for 'move' action)"),
        external_account_id: z
          .number()
          .int()
          .positive()
          .optional()
          .describe("Act on a connected external account (Gmail/Outlook/IMAP) instead of the mailbox. Native actions only — spam/notspam train THIS server's filter and are rejected for external accounts (move to the provider's Junk folder instead)."),
      },
      annotations: { destructiveHint: true },
    },
    async ({ folder, uids, select, query, all_in_folder, dry_run, action, destination, external_account_id }) => {
      if (action === "delete" && !dry_run && !config.allowDestructive) {
        return errorResult(
          "Bulk delete is disabled. Set TREKMAIL_ALLOW_DESTRUCTIVE=true to enable.",
        );
      }
      if (select === "matching") {
        if (uids !== undefined) {
          return errorResult("select='matching' acts on what query matches: leave uids out.");
        }
        if (action === "spam" || action === "notspam") {
          return errorResult(
            "spam and notspam train the filter on every message, so they work on listed uids only (up to 50), not on a whole search result.",
          );
        }
        return callApi(() =>
          client.bulkAction({ folder, select, query, all_in_folder, dry_run, action, destination, external_account_id }),
        );
      }
      if (uids === undefined) {
        return errorResult("Send uids (up to 50), or select='matching' with a query.");
      }
      return callApi(() =>
        client.bulkAction({ folder, uids, action, destination, external_account_id }),
      );
    },
  );
}
