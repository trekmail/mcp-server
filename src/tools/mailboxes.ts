import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { TrekMailClient } from "../client.js";
import { TrekMailApiError } from "../errors.js";
import { idempotencyKey } from "../idempotency.js";
import { callApi, errorResult, LOCAL_PART_PATTERN, LOCAL_PART_RULE } from "./util.js";

const sharingPolicy = z.object({
  mode: z.enum(["private", "domains", "account"]).describe(
    "private disables shared folders only. domains allows the specified domains. When both mailboxes use domains, each list must include the other's domain. account allows account-wide folders, including other clients, and incoming folders shared with this domain."),
  domain_ids: z.array(z.number().int().positive()).max(1000).optional()
    .describe("Required only for domains. Use list_domains to find IDs. This replaces the previous list."),
  revision: z.number().int().nonnegative().optional().describe("Current revision from get_mailbox, for single-mailbox changes only."),
}).strict();

function sharingError(policy: z.infer<typeof sharingPolicy>, bulk: boolean) {
  const ids = policy.domain_ids ?? [];
  if ((policy.mode === "domains") !== (ids.length > 0) || new Set(ids).size !== ids.length) {
    return errorResult("API Error [invalid_sharing]: Supply distinct domain_ids for domains. Omit domain_ids for private or account.");
  }
  if (bulk && policy.revision !== undefined) return errorResult("API Error [invalid_sharing]: Omit revision for a bulk change.");
  return null;
}

function confirmSharing(response: unknown, expected: z.infer<typeof sharingPolicy>) {
  const data = z.object({ data: z.object({ drive_folder_sharing: z.object({
    mode: z.string(), domain_ids: z.array(z.number()).optional(),
  }) }) }).safeParse(response);
  const ids = expected.domain_ids ?? [];
  const actual = data.success ? data.data.data.drive_folder_sharing : null;
  if (!actual || actual.mode !== expected.mode || (actual.domain_ids?.length ?? 0) !== ids.length ||
      ids.some(id => !actual.domain_ids?.includes(id))) {
    throw new TrekMailApiError(502, "drive_sharing_unconfirmed", "The API did not confirm this folder sharing setting.",
      { hint: "Read get_mailbox before retrying. Other fields may already have changed.", retryable: false });
  }
}

const services = z.object({
  menu: z.boolean().describe("Hide or show the menu without resetting tool choices."),
  chat: z.boolean().describe("Private Chat"),
  notes: z.boolean().describe("Private Notes, including the composer"),
  verifier: z.boolean().describe("Email Verifier. Does not grant credits. Branded hosts still check access."),
  invoices: z.boolean().describe("Save a future preference. Invoicing is not available yet."),
});

const verifierSettings = z.object({
  enabled: z.boolean(),
  monthly_limit: z.number().int().min(1).max(100000),
  top_up: z.enum(["none", "request", "purchase"])
    .describe("Wait, ask an administrator or allow purchased credits and owner checkout. Only request allows asking with spending disabled. Use purchase only when meta.purchase_available is true. Unavailable on White Label."),
  allow_external: z.boolean()
    .describe("Allow recipient checks in linked external accounts using this mailbox's limit. Does not affect shared mailboxes."),
}).strict();

function confirmedVerifierSettings(
  response: unknown,
  mailboxId: number,
  expected?: z.infer<typeof verifierSettings>,
) {
  const parsed = z.object({
    data: verifierSettings.extend({ mailbox_id: z.literal(mailboxId) }),
    // Both handlers add this warning to successful idempotent PUT replays.
    _idempotency_replay_warning: expected ? z.string().min(1).optional() : z.never().optional(),
    meta: z.object({
      preview: z.literal(false),
      purchase_available: z.boolean(),
      request_id: z.string().min(1).nullable(),
    }),
  }).strict().safeParse(response);
  if (!parsed.success || (parsed.data.data.top_up === "purchase" && !parsed.data.meta.purchase_available)
    || (expected && verifierSettings.keyof().options.some(
    key => parsed.data.data[key] !== expected[key],
  ))) {
    throw new TrekMailApiError(502, "verifier_settings_unconfirmed",
      "The API did not confirm the mailbox verifier policy.", {
        hint: expected
          ? "Read the policy with get_mailbox and verifier_settings_only=true before retrying."
          : "Check the mailbox ID and whether the API supports verifier settings.",
        retryable: false,
      });
  }
  return parsed.data;
}

async function verifierResult(request: () => Promise<ReturnType<typeof confirmedVerifierSettings>>) {
  let policy: ReturnType<typeof confirmedVerifierSettings> | undefined;
  const answer = await mailboxResult(async () => {
    policy = await request();
    return policy;
  });
  if (!policy || answer.isError) return answer;
  const id = policy.meta.request_id;
  return { ...answer, structuredContent: policy, ...(id ? { _meta: { "trekmail/requestId": id } } : {}) };
}

async function mailboxResult(request: () => Promise<unknown>) {
  let failure: TrekMailApiError | undefined;
  const result = await callApi(async () => {
    try {
      return await request();
    } catch (error) {
      if (error instanceof TrekMailApiError) failure = error;
      throw error;
    }
  });
  if (!failure) return result;
  return { ...result, _meta: {
    "trekmail/error": { code: failure.code, status: failure.statusCode, hint: failure.hint,
      request_id: failure.requestId, retryable: failure.retryable },
  } };
}

export function registerMailboxTools(
  server: McpServer,
  client: TrekMailClient,
  config?: { allowDestructive?: boolean },
): void {
  server.registerTool(
    "list_mailboxes",
    {
      title: "List Mailboxes",
      description:
        "List accessible mailboxes by domain or address. Includes drive_access, drive_folder_sharing and effective webmail_services, plus app_passwords_count and client_auth_mode where supported.",
      _meta: {
        "openai/toolInvocation/invoking": "Listing mailboxes",
        "openai/toolInvocation/invoked": "Mailboxes listed",
      },
      inputSchema: {
        domain_id: z
          .number()
          .int()
          .positive()
          .optional()
          .describe("Filter mailboxes by domain ID"),
        search: z
          .string()
          .max(255)
          .optional()
          .describe("Search mailboxes by address"),
        page: z.number().int().positive().optional().describe("Page number"),
        per_page: z
          .number()
          .int()
          .min(1)
          .max(100)
          .optional()
          .describe("Results per page (1-100)"),
      },
    },
    async ({ domain_id, search, page, per_page }) => {
      return mailboxResult(() =>
        client.listMailboxes({ domain_id, search, page, per_page }),
      );
    },
  );

  server.registerTool(
    "get_mailbox",
    {
      title: "Get Mailbox",
      description:
        "Read mailbox details, drive_access, drive_folder_sharing (mode, domain_ids, revision) and effective webmail_services, plus client_auth_mode and app_passwords_count where supported. With app_password_only the mailbox password signs in to TrekMail webmail only. Owners can request the verifier policy alone with mailboxes:read and verify:read.",
      _meta: {
        "openai/toolInvocation/invoking": "Reading mailbox settings",
        "openai/toolInvocation/invoked": "Mailbox settings received",
      },
      inputSchema: z.object({
        mailbox_id: z
          .number()
          .int()
          .positive()
          .describe("The mailbox ID to retrieve"),
        verifier_settings_only: z.boolean().optional()
          .describe("Return the effective verifier policy. By default the mailbox can ask for credits but cannot spend them. No addresses are checked or credits spent."),
      }).strict(),
    },
    async ({ mailbox_id, verifier_settings_only }) => {
      if (verifier_settings_only) {
        return verifierResult(async () => confirmedVerifierSettings(
          await client.getMailboxVerifierSettings(mailbox_id), mailbox_id,
        ));
      }
      return mailboxResult(() => client.getMailbox(mailbox_id));
    },
  );

  server.registerTool(
    "create_mailbox_generated_password",
    {
      title: "Create Mailbox",
      description:
        "Create a new mailbox with an auto-generated one-time password. The password is returned once and must be saved immediately — it cannot be retrieved later. Storage defaults to the shared account pool, or the client's mailbox size where one is set; pass storage_allocation_mb to carve out a dedicated allocation. In a domain under a White Label client storage limit (list_client_limits), that allocation must also fit in what the limit has left, or the call fails with client_storage_limit_exceeded. Where app passwords are available the response carries client_auth_mode, which is authoritative: the mode you pass, otherwise the platform default for new mailboxes (password_or_app_password until the account-level default is switched on). When it is 'app_password_only', the generated password signs in to TrekMail webmail only: mail apps (Outlook, Apple Mail, phones, IMAP/SMTP, calendars and contacts) need an app password, so pass create_app_password: true to get the first app password in this same response, or call create_mailbox_app_password for each app the user sets up. To reset an existing mailbox password, use change_mailbox_password: while app passwords are enabled on the platform, that reset automatically revokes all its app passwords (reason mailbox_password_reset).",
      inputSchema: {
        domain_id: z
          .number()
          .int()
          .positive()
          .describe("The domain ID to create the mailbox on"),
        local_part: z
          .string()
          .max(64)
          .regex(LOCAL_PART_PATTERN)
          .describe(
            `The local part of the email address (before the @). E.g. 'alice' for alice@example.com. ${LOCAL_PART_RULE}`,
          ),
        display_name: z
          .string()
          .max(255)
          .optional()
          .describe("Optional display name for the mailbox"),
        storage_allocation_mb: z
          .number()
          .int()
          .positive()
          .optional()
          .describe(
            "Optional dedicated storage allocation in megabytes (e.g. 5120 for 5 GB). Omit for shared pool (default). Validated against the live account pool minus other dedicated allocations and pending dedicated invites. In a client's domains with a mailbox size, omitting it gives that size, and a larger one is refused (client_mailbox_size_exceeded); the client's max_mailboxes can refuse (client_mailbox_limit_reached).",
          ),
        client_auth_mode: z
          .enum(["app_password_only", "password_or_app_password"])
          .optional()
          .describe(
            "Optional mail-app sign-in mode for this mailbox. Omit for the default for new mailboxes (password_or_app_password until the account-level default is switched on; the response's client_auth_mode is authoritative). 'app_password_only' makes mail apps use app passwords from the start. 'password_or_app_password' keeps the mailbox password working in mail apps, for an integration that signs in to IMAP or SMTP with the generated password. Ignored where app passwords are not available.",
          ),
        create_app_password: z
          .boolean()
          .optional()
          .describe(
            "Optional. true also issues the mailbox's first app password and returns it once as app_password (with its secret in app_password.password, shown only in this response), so a mail app can be set up without a second call. No 'new app password' email is sent for it. Omit (default) to keep the response unchanged. Ignored where app passwords are not available.",
          ),
        idempotency_key: z
          .string()
          .optional()
          .describe(
            "Optional idempotency key. If omitted, a deterministic key is generated from the params to prevent duplicates on retries.",
          ),
      },
      annotations: { destructiveHint: true },
    },
    async ({
      domain_id,
      local_part,
      display_name,
      storage_allocation_mb,
      client_auth_mode,
      create_app_password,
      idempotency_key,
    }) => {
      if (!config?.allowDestructive) {
        return errorResult(
          "Destructive operations are disabled. Set TREKMAIL_ALLOW_DESTRUCTIVE=true to create mailboxes.",
        );
      }
      // Omitted optionals are dropped from both the JSON body and the derived
      // key, so calls without client_auth_mode or create_app_password keep
      // their exact key and body.
      const params = {
        domain_id,
        local_part,
        display_name,
        storage_allocation_mb,
        client_auth_mode,
        create_app_password,
      };
      const idemKey = idempotencyKey(
        "create_mailbox_generated_password",
        params,
        idempotency_key,
      );
      return callApi(() => client.createMailboxGeneratedPassword(params, idemKey));
    },
  );

  server.registerTool(
    "change_mailbox_password",
    {
      title: "Change Mailbox Password",
      description:
        "Change the password of a mailbox. Requires TREKMAIL_ALLOW_DESTRUCTIVE=true because password changes are irreversible. While app passwords are enabled on the platform, this reset automatically revokes every app password of the mailbox (reason mailbox_password_reset), and the response includes app_passwords_revoked. Mail apps need new app passwords afterwards.",
      inputSchema: {
        mailbox_id: z
          .number()
          .int()
          .positive()
          .describe("The mailbox ID"),
        password: z
          .string()
          .min(12)
          .describe(
            "New password (min 12 chars, must contain uppercase, lowercase, and numeric)",
          ),
        idempotency_key: z
          .string()
          .optional()
          .describe("Optional idempotency key"),
      },
      annotations: { destructiveHint: true },
    },
    async ({ mailbox_id, password, idempotency_key }) => {
      if (!config?.allowDestructive) {
        return errorResult(
          "Password change is disabled. Set TREKMAIL_ALLOW_DESTRUCTIVE=true in environment to enable.",
        );
      }
      const timeBucket = Math.floor(Date.now() / (5 * 60 * 1000));
      const idemKey = idempotencyKey(
        "change_mailbox_password",
        { mailbox_id, _t: timeBucket },
        idempotency_key,
      );
      return callApi(() =>
        client.changeMailboxPassword(mailbox_id, password, idemKey),
      );
    },
  );

  server.registerTool(
    "update_mailbox",
    {
      title: "Update Mailbox",
      description:
        "Edit a mailbox, drive_folder_sharing or webmail_services with mailboxes:write. Sharing does not change file links or email attachments. White Label starts with the menu off. Owners need verify:write too for separate verifier_settings.",
      _meta: {
        "openai/toolInvocation/invoking": "Updating mailbox settings",
        "openai/toolInvocation/invoked": "Mailbox settings updated",
      },
      inputSchema: z.object({
        mailbox_id: z
          .number()
          .int()
          .positive()
          .describe("The mailbox ID"),
        display_name: z
          .string()
          .max(255)
          .nullable()
          .optional()
          .describe(
            "The mailbox display name shown in the From header (e.g. 'Alex Murray'). Pass null to clear. Leave undefined to leave unchanged.",
          ),
        conversation_view: z
          .boolean()
          .optional()
          .describe(
            "Whether webmail should group related messages into conversations for this regular mailbox. Set false to show every message separately. Takes effect after webmail reload. Leave undefined to keep the current preference.",
          ),
        verifier_settings: verifierSettings.optional()
          .describe("Replace the webmail policy. Saving it runs no checks and spends no credits. Set webmail_services.verifier separately for menu visibility."),
        webmail_services: services.partial().strict()
          .refine((patch) => Object.keys(patch).length > 0, "Choose at least one service setting.")
          .optional()
          .describe("Change only the supplied switches. Chat, notes and verification appear by default. Live White Label starts with menu and verifier off. Enable chat, notes or verifier when menu is on. Reload webmail to apply."),
        drive_folder_sharing: sharingPolicy.optional().describe("Change who may exchange Drive folders. Omit to preserve the current audience."),
        drive_access: z
          .enum(["full", "attachments_only", "disabled"])
          .optional()
          .describe(
            "How much of Drive this mailbox's user reaches. 'full' is everything: browse, upload, share, and sync to a computer. 'attachments_only' removes Drive from webmail but still lets the user send files over 18MB as a link (those uploads are deleted after 30 days). 'disabled' also refuses to attach files over 18MB. Storage is pooled across the account, so this bounds how much of it one person can fill with files. Rejected for shared mailboxes — set it on the regular mailboxes whose users open them. Leave undefined to keep the current setting.",
          ),
        idempotency_key: z
          .string()
          .optional()
          .describe("Optional idempotency key"),
      }).strict(),
      annotations: { destructiveHint: true },
    },
    async ({
      mailbox_id,
      display_name,
      conversation_view,
      drive_access,
      drive_folder_sharing,
      webmail_services,
      verifier_settings,
      idempotency_key,
    }) => {
      if (!config?.allowDestructive) {
        return mailboxResult(async () => {
          throw new TrekMailApiError(403, "mailbox_writes_disabled", "Destructive operations are disabled.",
            { hint: "Set TREKMAIL_ALLOW_DESTRUCTIVE=true to update mailbox fields.", retryable: false });
        });
      }
      const fields: Parameters<TrekMailClient["updateMailbox"]>[1] = {};
      if (display_name !== undefined) {
        fields.display_name = display_name;
      }
      // Preserve false: it is the intended value when disabling conversation
      // grouping and must not be dropped as an omitted optional parameter.
      if (conversation_view !== undefined) {
        fields.conversation_view = conversation_view;
      }
      if (drive_folder_sharing) {
        const error = sharingError(drive_folder_sharing, false);
        if (error) return error;
        fields.drive_folder_sharing = drive_folder_sharing;
      }
      if (drive_access !== undefined) {
        fields.drive_access = drive_access;
      }
      if (webmail_services !== undefined) {
        fields.webmail_services = webmail_services;
      }
      if (verifier_settings !== undefined) {
        return verifierResult(async () => {
          if (Object.keys(fields).length) {
            throw new TrekMailApiError(422, "verifier_settings_mixed",
              "Verifier settings must be saved separately.", {
                hint: "Send only mailbox_id, verifier_settings and an optional idempotency_key.",
                retryable: false,
              });
          }
          const key = idempotencyKey("update_mailbox", { mailbox_id, verifier_settings }, idempotency_key);
          const response = await client.putMailboxVerifierSettings(mailbox_id, verifier_settings, key);
          return confirmedVerifierSettings(response, mailbox_id, verifier_settings);
        });
      }
      if (!Object.keys(fields).length) {
        return mailboxResult(async () => {
          throw new TrekMailApiError(422, "empty_mailbox_update", "No changes supplied.",
            { hint: "Provide a mailbox field or a complete verifier_settings policy.", retryable: false });
        });
      }
      const idemKey = idempotencyKey(
        "update_mailbox",
        { mailbox_id, ...fields },
        idempotency_key,
      );
      return mailboxResult(async () => {
        const response = await client.updateMailbox(mailbox_id, fields, idemKey);
        if (drive_folder_sharing) confirmSharing(response, drive_folder_sharing);
        if (webmail_services) {
          // Older servers ignore unknown PATCH fields and still return HTTP 200.
          const parsed = z.object({ data: z.object({
            id: z.literal(mailbox_id), webmail_services: services,
          }) }).safeParse(response);
          if (!parsed.success || Object.entries(webmail_services).some(
            ([key, value]) => parsed.data.data.webmail_services[key as keyof typeof webmail_services] !== value,
          )) {
            throw new TrekMailApiError(502, "webmail_services_unconfirmed",
              "The API did not confirm the requested webmail settings.", {
                hint: "Check get_mailbox before retrying. Other fields may already have changed.",
                retryable: false,
              });
          }
        }
        return response;
      });
    },
  );

  server.registerTool(
    "set_mailbox_storage",
    {
      title: "Set Mailbox Storage",
      description:
        "Set an active or paused mailbox's storage to a fixed size in MB or to shared storage (null), with the dashboard's Edit storage checks. A fixed size must fit in the account's free storage, its current fixed size counting as free; in a domain under a client storage limit, also in what the limit has left, and never below what the mailbox already stores. Where the client has a mailbox size, a fixed size is at most that size unless it makes a larger mailbox smaller (client_mailbox_size_exceeded), and null (shared storage) is refused (client_mailbox_size_required); elsewhere shared storage is never refused for its size. Returns the updated mailbox.",
      inputSchema: {
        mailbox_id: z
          .number()
          .int()
          .positive()
          .describe("The mailbox ID"),
        storage_allocation_mb: z
          .number()
          .int()
          .positive()
          .nullable()
          .describe(
            "A fixed size in MB (e.g. 5120 for 5 GB), or null for shared storage. Required: pass null explicitly to move the mailbox to shared storage.",
          ),
        // The API refuses a longer Idempotency-Key (ApiIdempotency).
        idempotency_key: z
          .string()
          .max(255)
          .optional()
          .describe("Optional idempotency key"),
      },
      annotations: { destructiveHint: true },
    },
    async ({ mailbox_id, storage_allocation_mb, idempotency_key }) => {
      if (!config?.allowDestructive) {
        return errorResult(
          "Destructive operations are disabled. Set TREKMAIL_ALLOW_DESTRUCTIVE=true to change mailbox storage.",
        );
      }
      const idemKey = idempotencyKey(
        "set_mailbox_storage",
        { mailbox_id, storage_allocation_mb },
        idempotency_key,
      );
      return callApi(() =>
        client.setMailboxStorage(mailbox_id, storage_allocation_mb, idemKey),
      );
    },
  );

  server.registerTool(
    "set_mailboxes_drive_access",
    {
      title: "Set Drive Access and Folder Sharing for Mailboxes",
      _meta: {
        "openai/toolInvocation/invoking": "Applying mailbox Drive settings",
        "openai/toolInvocation/invoked": "Mailbox Drive settings applied",
      },
      description:
        "Set drive_access, drive_folder_sharing or both with mailboxes:write. Omitted settings are preserved. Folder-only changes skip mailboxes without full Drive. Choose the mailboxes with exactly ONE of: mailbox_ids (an explicit list), domain_id (every mailbox on that domain — the usual choice for a reseller applying a rule to one client), or all (every mailbox on the account). Shared mailboxes in the selection are skipped, since they have no Drive of their own. Nothing is deleted: files already stored stay until they are removed. Returns how many mailboxes matched, how many changed, and how many were skipped; mailboxes already on the requested level count as matched but not updated, so the call is safe to repeat.",
      inputSchema: {
        drive_folder_sharing: sharingPolicy.optional().describe("Change who may exchange Drive folders. Omit to preserve the current audience."),
        drive_access: z
          .enum(["full", "attachments_only", "disabled"])
          .optional()
          .describe(
            "'full' is everything: browse, upload, share, sync. 'attachments_only' removes Drive from webmail but keeps sending files over 18MB as a link (those uploads are deleted after 30 days). 'disabled' also refuses to attach files over 18MB.",
          ),
        mailbox_ids: z
          .array(z.number().int().positive())
          .min(1)
          .max(1000)
          .optional()
          .describe("Explicit list of mailbox IDs to update."),
        domain_id: z
          .number()
          .int()
          .positive()
          .optional()
          .describe("Update every mailbox on this domain."),
        all: z
          .boolean()
          .optional()
          .describe("Update every mailbox on the account."),
        idempotency_key: z
          .string()
          .optional()
          .describe("Optional idempotency key"),
      },
      annotations: { destructiveHint: true },
    },
    async ({ drive_access, drive_folder_sharing, mailbox_ids, domain_id, all, idempotency_key }) => {
      if (!config?.allowDestructive) {
        return errorResult(
          "Destructive operations are disabled. Set TREKMAIL_ALLOW_DESTRUCTIVE=true to change Drive access.",
        );
      }

      // Caught here as well as server-side so the model gets a usable message
      // instead of a 422 it has to interpret.
      const selectors = [
        mailbox_ids !== undefined,
        domain_id !== undefined,
        all === true,
      ].filter(Boolean).length;
      if (selectors !== 1) {
        return errorResult(
          "Choose exactly one of mailbox_ids, domain_id or all.",
        );
      }

      if (!drive_access && !drive_folder_sharing) return errorResult("Provide drive_access, drive_folder_sharing or both.");
      const body: Parameters<TrekMailClient["setMailboxesDriveAccess"]>[0] = {};
      if (drive_access) body.drive_access = drive_access;
      if (drive_folder_sharing) {
        const error = sharingError(drive_folder_sharing, true);
        if (error) return error;
        body.drive_folder_sharing = drive_folder_sharing;
      }
      if (mailbox_ids !== undefined) {
        body.mailbox_ids = mailbox_ids;
      }
      if (domain_id !== undefined) {
        body.domain_id = domain_id;
      }
      if (all === true) {
        body.all = true;
      }

      const idemKey = idempotencyKey(
        "set_mailboxes_drive_access",
        body,
        idempotency_key,
      );

      return mailboxResult(async () => {
        const response = await client.setMailboxesDriveAccess(body, idemKey);
        if (drive_folder_sharing) confirmSharing(response, drive_folder_sharing);
        return response;
      });
    },
  );

  server.registerTool(
    "suspend_mailbox_login",
    {
      title: "Suspend Mailbox Sign-In",
      description:
        "Stop someone signing in while their mail keeps arriving: webmail, IMAP, SMTP, app passwords, Drive device passwords and reset links are all refused and open sessions end, but delivery is untouched and nothing bounces. Every app password and Drive device password of the mailbox is revoked, not just paused. Use for a client who has not paid; pause_mailbox is harsher and stops delivery too. Shared mailboxes are refused — suspend their members instead. Lift with resume_mailbox_login.",
      inputSchema: {
        mailbox_id: z
          .number()
          .int()
          .positive()
          .describe("The mailbox ID to suspend sign-in for"),
        reason: z
          .string()
          .max(255)
          .optional()
          .describe(
            "Why it was suspended, e.g. 'unpaid invoice 42'. Shown to the account holder in the dashboard, never to the suspended user.",
          ),
        idempotency_key: z
          .string()
          .optional()
          .describe("Optional idempotency key"),
      },
      annotations: { destructiveHint: true },
    },
    async ({ mailbox_id, reason, idempotency_key }) => {
      if (!config?.allowDestructive) {
        return errorResult(
          "Destructive operations are disabled. Set TREKMAIL_ALLOW_DESTRUCTIVE=true to suspend mailbox sign-in.",
        );
      }
      const timeBucket = Math.floor(Date.now() / (5 * 60 * 1000));
      const idemKey = idempotencyKey(
        "suspend_mailbox_login",
        { mailbox_id, reason, _t: timeBucket },
        idempotency_key,
      );
      return callApi(() =>
        client.suspendMailboxLogin(mailbox_id, reason, idemKey),
      );
    },
  );

  server.registerTool(
    "resume_mailbox_login",
    {
      title: "Resume Mailbox Sign-In",
      description:
        "Lift a sign-in suspension so the user can sign in again. App passwords and Drive device passwords that the suspension revoked are not restored: every mail app needs a new app password (create_mailbox_app_password, or the user makes one in webmail under Settings > App passwords), and Drive sync needs a new device password.",
      inputSchema: {
        mailbox_id: z
          .number()
          .int()
          .positive()
          .describe("The mailbox ID to restore sign-in for"),
        idempotency_key: z
          .string()
          .optional()
          .describe("Optional idempotency key"),
      },
      annotations: { destructiveHint: true },
    },
    async ({ mailbox_id, idempotency_key }) => {
      if (!config?.allowDestructive) {
        return errorResult(
          "Destructive operations are disabled. Set TREKMAIL_ALLOW_DESTRUCTIVE=true to resume mailbox sign-in.",
        );
      }
      const timeBucket = Math.floor(Date.now() / (5 * 60 * 1000));
      const idemKey = idempotencyKey(
        "resume_mailbox_login",
        { mailbox_id, _t: timeBucket },
        idempotency_key,
      );
      return callApi(() => client.resumeMailboxLogin(mailbox_id, idemKey));
    },
  );

  server.registerTool(
    "set_mailboxes_login_access",
    {
      title: "Suspend Or Resume Sign-In On Many Mailboxes",
      description:
        "Suspend or restore sign-in across many mailboxes; delivery is unaffected either way. Choose exactly ONE of: mailbox_ids, domain_id (every mailbox on that domain — the usual choice for one client), or all. Shared, paused and trashed mailboxes are skipped and counted. Mailboxes already in the requested state count as matched but not updated, so the call is safe to repeat. Suspending revokes each mailbox's app passwords and Drive device passwords; restoring does not bring them back, so mail apps need new app passwords afterwards.",
      inputSchema: {
        login_suspended: z
          .boolean()
          .describe(
            "true suspends sign-in, false restores it. Mail is delivered either way.",
          ),
        reason: z
          .string()
          .max(255)
          .optional()
          .describe(
            "Why they were suspended. Recorded on each mailbox for the account holder; ignored when restoring.",
          ),
        mailbox_ids: z
          .array(z.number().int().positive())
          .min(1)
          .max(1000)
          .optional()
          .describe("Explicit list of mailbox IDs to update."),
        domain_id: z
          .number()
          .int()
          .positive()
          .optional()
          .describe("Update every mailbox on this domain."),
        all: z
          .boolean()
          .optional()
          .describe("Update every mailbox on the account."),
        idempotency_key: z
          .string()
          .optional()
          .describe("Optional idempotency key"),
      },
      annotations: { destructiveHint: true },
    },
    async ({
      login_suspended,
      reason,
      mailbox_ids,
      domain_id,
      all,
      idempotency_key,
    }) => {
      if (!config?.allowDestructive) {
        return errorResult(
          "Destructive operations are disabled. Set TREKMAIL_ALLOW_DESTRUCTIVE=true to change mailbox sign-in access.",
        );
      }

      // Caught here as well as server-side so the model gets a usable message
      // instead of a 422 it has to interpret.
      const selectors = [
        mailbox_ids !== undefined,
        domain_id !== undefined,
        all === true,
      ].filter(Boolean).length;
      if (selectors !== 1) {
        return errorResult(
          "Choose exactly one of mailbox_ids, domain_id or all.",
        );
      }

      const body: {
        login_suspended: boolean;
        reason?: string;
        mailbox_ids?: number[];
        domain_id?: number;
        all?: boolean;
      } = { login_suspended };
      if (reason !== undefined) {
        body.reason = reason;
      }
      if (mailbox_ids !== undefined) {
        body.mailbox_ids = mailbox_ids;
      }
      if (domain_id !== undefined) {
        body.domain_id = domain_id;
      }
      if (all === true) {
        body.all = true;
      }

      // Same 5-minute bucket the single-mailbox tools use. Without it an
      // identical body — which is the documented, expected shape for a nightly
      // billing job — replays the first response for the whole idempotency TTL,
      // so mailboxes added to the domain since then are never suspended while
      // the agent is told the batch succeeded.
      const timeBucket = Math.floor(Date.now() / (5 * 60 * 1000));
      const idemKey = idempotencyKey(
        "set_mailboxes_login_access",
        { ...body, _t: timeBucket },
        idempotency_key,
      );

      return callApi(() => client.setMailboxesLoginAccess(body, idemKey));
    },
  );

  server.registerTool(
    "update_mailbox_note",
    {
      title: "Update Mailbox Note",
      description:
        "Update the note/description on a mailbox (max 120 characters). Pass null to clear.",
      inputSchema: {
        mailbox_id: z
          .number()
          .int()
          .positive()
          .describe("The mailbox ID"),
        note: z
          .string()
          .max(120)
          .nullable()
          .describe("The note text (max 120 chars) or null to clear"),
      },
      annotations: { destructiveHint: true },
    },
    async ({ mailbox_id, note }) => {
      if (!config?.allowDestructive) {
        return errorResult(
          "Destructive operations are disabled. Set TREKMAIL_ALLOW_DESTRUCTIVE=true to update mailbox notes.",
        );
      }
      return callApi(() => client.updateMailboxNote(mailbox_id, note));
    },
  );

  server.registerTool(
    "pause_mailbox",
    {
      title: "Pause Mailbox",
      description:
        "Pause (disable) a mailbox. The mailbox will stop receiving and sending email until resumed.",
      inputSchema: {
        mailbox_id: z
          .number()
          .int()
          .positive()
          .describe("The mailbox ID to pause"),
        idempotency_key: z
          .string()
          .optional()
          .describe("Optional idempotency key"),
      },
      annotations: { destructiveHint: true },
    },
    async ({ mailbox_id, idempotency_key }) => {
      if (!config?.allowDestructive) {
        return errorResult(
          "Pausing mailboxes is disabled. Set TREKMAIL_ALLOW_DESTRUCTIVE=true to enable (pausing stops all email delivery).",
        );
      }
      const timeBucket = Math.floor(Date.now() / (5 * 60 * 1000));
      const idemKey = idempotencyKey(
        "pause_mailbox",
        { mailbox_id, _t: timeBucket },
        idempotency_key,
      );
      return callApi(() => client.pauseMailbox(mailbox_id, idemKey));
    },
  );

  server.registerTool(
    "resume_mailbox",
    {
      title: "Resume Mailbox",
      description:
        "Resume a paused (disabled) mailbox. The mailbox will start receiving and sending email again.",
      inputSchema: {
        mailbox_id: z
          .number()
          .int()
          .positive()
          .describe("The mailbox ID to resume"),
        idempotency_key: z
          .string()
          .optional()
          .describe("Optional idempotency key"),
      },
      annotations: { destructiveHint: true },
    },
    async ({ mailbox_id, idempotency_key }) => {
      if (!config?.allowDestructive) {
        return errorResult(
          "Destructive operations are disabled. Set TREKMAIL_ALLOW_DESTRUCTIVE=true to resume mailboxes.",
        );
      }
      const timeBucket = Math.floor(Date.now() / (5 * 60 * 1000));
      const idemKey = idempotencyKey(
        "resume_mailbox",
        { mailbox_id, _t: timeBucket },
        idempotency_key,
      );
      return callApi(() => client.resumeMailbox(mailbox_id, idemKey));
    },
  );

  server.registerTool(
    "bulk_create_mailboxes",
    {
      title: "Bulk Create Mailboxes",
      description:
        "Create multiple mailboxes at once (1-100). Each item specifies a domain and local part. password_mode='generated_one_time' lets the server generate one-time passwords (returned in each result row); 'user_supplied' requires items.*.password (default if omitted, for backward compat). Per-item storage_allocation_mb is optional — items without it use the shared account pool, or the client's mailbox size where one is set. Each dedicated allocation is checked as its row is created, against what the earlier rows left: a row that does not fit fails with storage_pool_exceeded, or with client_storage_limit_exceeded in a domain under a White Label client storage limit, and the other rows are still created. Returns per-item results with status codes (200 created, 207 partial success, 422 all failed). Pass create_app_password: true to also get each created mailbox's first app password in its result row (app_password, shown once).",
      inputSchema: {
        password_mode: z
          .enum(["user_supplied", "generated_one_time"])
          .optional()
          .describe(
            "How passwords are sourced. 'generated_one_time' returns one_time_password per created row (store immediately, the server doesn't keep them). Default: 'user_supplied'.",
          ),
        items: z
          .array(
            z.object({
              domain_id: z
                .number()
                .int()
                .positive()
                .describe("The domain ID to create the mailbox on"),
              local_part: z
                .string()
                .max(64)
                .regex(LOCAL_PART_PATTERN)
                .describe(`Local part of the email address (before the @). ${LOCAL_PART_RULE}`),
              // Optional now — required only when password_mode is
              // 'user_supplied' (or omitted). Server enforces via
              // 'required_unless:password_mode,generated_one_time'.
              password: z
                .string()
                .min(12)
                .optional()
                .describe(
                  "Required when password_mode='user_supplied' (default). Min 12 chars, must contain upper/lower/digit. Omit if password_mode='generated_one_time'.",
                ),
              storage_allocation_mb: z
                .number()
                .int()
                .positive()
                .optional()
                .describe(
                  "Optional dedicated storage allocation in MB (e.g. 5120 for 5 GB). Omit for shared pool. Checked per row against what the earlier rows left. In a client's domains with a mailbox size, a row without it gets that size, and a larger one fails (client_mailbox_size_exceeded); rows past the client's max_mailboxes fail (client_mailbox_limit_reached).",
                ),
            }),
          )
          .min(1)
          .max(100)
          .describe("Array of mailboxes to create (1-100 items)"),
        create_app_password: z
          .boolean()
          .optional()
          .describe(
            "Optional. true also issues each created mailbox's first app password, returned once in that row's app_password (null where it could not be issued). Omit (default) to keep the response unchanged.",
          ),
        idempotency_key: z
          .string()
          .optional()
          .describe(
            "Optional idempotency key. If omitted, a deterministic key is generated.",
          ),
      },
      annotations: { destructiveHint: true },
    },
    async ({ password_mode, items, create_app_password, idempotency_key }) => {
      // #163 followup CLAIM 2 — runtime gate matches the destructiveHint
      // annotation. Without this, prompt injection could spawn 100 mailboxes
      // (billing grows), and the delete path IS gated → stuck-in-paid-loop.
      if (!config?.allowDestructive) {
        return errorResult(
          "Destructive operations are disabled. Set TREKMAIL_ALLOW_DESTRUCTIVE=true to bulk-create mailboxes (creates entries that will be billed and cannot be auto-deleted while this flag remains off).",
        );
      }
      // create_app_password joins the derived key only when given, so calls
      // without it keep their exact key.
      const idemKey = idempotencyKey(
        "bulk_create_mailboxes",
        {
          mode: password_mode ?? "user_supplied",
          count: items.length,
          first: items[0]?.local_part,
          ...(create_app_password !== undefined ? { create_app_password } : {}),
        },
        idempotency_key,
      );
      return callApi(() => client.bulkCreateMailboxes(items, idemKey, password_mode, create_app_password));
    },
  );

  server.registerTool(
    "enable_imap",
    {
      title: "Enable IMAP Access",
      description:
        "Enable IMAP access for a mailbox so message tokens can be created. Requires the current mailbox password.",
      inputSchema: {
        mailbox_id: z
          .number()
          .int()
          .positive()
          .describe("The mailbox ID"),
        password: z
          .string()
          .describe("The current mailbox password"),
        idempotency_key: z
          .string()
          .optional()
          .describe("Optional idempotency key"),
      },
      annotations: { destructiveHint: true },
    },
    async ({ mailbox_id, password, idempotency_key }) => {
      if (!config?.allowDestructive) {
        return errorResult(
          "Destructive operations are disabled. Set TREKMAIL_ALLOW_DESTRUCTIVE=true to enable IMAP (opens an external SMTP/IMAP attack surface on the mailbox).",
        );
      }
      const idemKey = idempotencyKey(
        "enable_imap",
        { mailbox_id },
        idempotency_key,
      );
      return callApi(() =>
        client.enableImap(mailbox_id, password, idemKey),
      );
    },
  );
}
