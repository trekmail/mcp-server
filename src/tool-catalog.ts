/**
 * Canonical MCP exposure catalog.
 *
 * Tool implementations remain in src/tools/*.ts. This file owns the stable
 * product grouping used to build a small tools/list without cloning handlers
 * for Dashboard, Webmail, Account Drive, or Mailbox Drive.
 *
 * This catalog is also the single source of truth for registration-time
 * authorization. Dashboard and Webmail are product surfaces, not separate
 * MCP namespaces: their tools point at the same REST/message capabilities.
 */

export const TOOLSETS = [
  "core",
  "email",
  "email_settings",
  "contacts",
  "calendar",
  "drive",
  "domains",
  "white_label",
  "mail_admin",
  "delivery",
  "migrations",
  "support",
  "verifier",
  "credentials",
] as const;

export type Toolset = (typeof TOOLSETS)[number];
export type ToolTransport = "stdio" | "http";
export type ToolAccess = "read" | "write" | "destructive";
export type ToolSafetyGate = "destructive" | "sending" | "migration";

export interface ToolCatalogEntry {
  name: string;
  toolset: Toolset;
  transports: readonly ToolTransport[];
  /** At least one capability is required. The upstream API remains authoritative. */
  anyOfCapabilities: readonly string[];
  /** Every capability in this list is also required. */
  allOfCapabilities: readonly string[];
  access: ToolAccess;
  safetyGate?: ToolSafetyGate;
  /** The API refuses it to every caller confined to some domains. */
  requiresAllDomains: boolean;
  /** The API refuses it to every caller confined to some mailboxes. */
  requiresAllMailboxes: boolean;
}

/**
 * A connection's resource confinement as Laravel reports it (GET /me for a
 * key, introspection for OAuth): null means every domain or mailbox.
 */
export interface ToolResourceConstraints {
  domainIds: readonly number[] | null;
  mailboxIds: readonly number[] | null;
}

const BOTH_TRANSPORTS = ["stdio", "http"] as const;
const STDIO_ONLY = ["stdio"] as const;

const NAMES_BY_TOOLSET: Readonly<Record<Toolset, readonly string[]>> = {
  core: [
    "whoami",
    "get_account",
    "get_sending_limits",
    "get_billing_status",
    "list_invoices",
    "get_dedicated_ip_addon",
    "get_dedicated_ip_pricing",
    "agent_buy_verifier_credits",
    "agent_subscribe_mail_plan",
    "agent_subscribe_drive_addon",
    "agent_subscribe_white_label",
    "agent_subscribe_dedicated_ip",
    "agent_reissue_key",
  ],

  email: [
    "list_messages",
    "read_message",
    "send_message",
    "get_message_delivery",
    "get_mailbox_sending_limits",
    "delete_message",
    "move_message",
    "list_folders",
    "update_message_flags",
    "download_attachment",
    "download_all_attachments",
    "get_raw_message",
    "save_draft",
    "update_draft",
    "report_spam",
    "report_ham",
    "bulk_action",
    "prepare_reply",
    "prepare_reply_all",
    "prepare_forward",
  ],

  email_settings: [
    "prepare_private_chat",
    "create_private_note_encrypted",
    "list_private_notes",
    "get_private_note_status",
    "update_private_note",
    "revoke_private_note",
    "consume_private_note_encrypted",
    "get_private_note_settings",
    "update_private_note_settings",

    "create_folder",
    "rename_folder",
    "delete_folder",
    "empty_folder",
    "schedule_message",
    "list_scheduled",
    "reschedule_message",
    "cancel_scheduled",
    "list_identities",
    "create_identity",
    "update_identity",
    "delete_identity",
    "set_reply_from_policy",
    "list_templates",
    "create_template",
    "update_template",
    "delete_template",
    "list_blocked_senders",
    "block_sender",
    "unblock_sender",
    "list_external_accounts",
    "detect_external_account",
    "test_external_account",
    "create_external_account",
    "update_external_account",
    "test_saved_external_account",
    "delete_external_account",
  ],

  contacts: [
    "list_contacts",
    "create_contact",
    "update_contact",
    "delete_contact",
    "import_contacts",
    "export_contacts",
    "list_contact_groups",
    "list_contact_group_members",
    "create_contact_group",
    "update_contact_group",
    "delete_contact_group",
    "add_contact_group_members",
    "remove_contact_group_members",
  ],

  calendar: [
    "list_calendar_events",
    "create_calendar_event",
    "update_calendar_event",
    "delete_calendar_event",
    "respond_to_invitation",
  ],

  drive: [
    "drive_spaces_list",
    "drive_storage_summary",
    "drive_space_usage",
    "drive_browse_folder",
    "drive_folder_tree",
    "drive_select_all_ids",
    "drive_file_get",
    "drive_file_download_url",
    "drive_file_rename",
    "drive_file_move",
    "drive_file_trash",
    "drive_file_restore",
    "drive_file_purge",
    "drive_folder_create",
    "drive_folder_update",
    "drive_folder_move",
    "drive_folder_trash",
    "drive_folder_restore",
    "drive_folder_purge",
    "drive_folder_share_with_domains",
    "drive_folder_stop_domain_sharing",
    "drive_folder_share_with_account",
    "drive_folder_stop_sharing",
    "drive_trash_list",
    "drive_trash_empty",
    "drive_bulk_trash",
    "drive_bulk_restore",
    "drive_bulk_move",
    "drive_bulk_purge",
    "drive_share_create",
    "drive_share_list",
    "drive_share_revoke",
    "drive_upload_initiate",
    "drive_upload_complete",
    "drive_upload_refresh_parts",
    "drive_upload_abort",
    "drive_addon_get",
    "drive_addon_pricing",
    "drive_addon_cancellation_preview",
    "drive_file_upload",
  ],

  domains: [
    "list_domains",
    "get_domain",
    "get_domain_alias",
    "set_domain_alias",
    "remove_domain_alias",
    "create_domain",
    "delete_domain",
    "update_domain_catch_all",
    "set_domain_mail_hosting",
    "list_forwarding_addresses",
    "get_forwarding_address_log",
    "create_forwarding_address",
    "update_forwarding_address",
    "delete_forwarding_address",
    "retry_domain_dkim",
    "update_domain_note",
    "get_domain_signature",
    "update_domain_signature",
    "bulk_add_domains",
    "get_dns_requirements",
    "get_domain_connect_setup",
    "dns_recheck",
    "get_dns_check",
    "validate_cloudflare_token",
    "list_cloudflare_zones",
    "connect_cloudflare_domains",
    "preview_cloudflare_dns",
    "apply_cloudflare_dns",
    "list_cloudflare_tokens",
    "delete_cloudflare_token",
  ],

  white_label: [
    "get_domain_branding",
    "set_domain_branding",
    "set_domain_brand_logo",
    "verify_domain_branding_dns",
    "create_branding_preview",
    "remove_domain_brand_logo",
    "remove_domain_branding",
    "get_white_label",
    "get_white_label_access_catalog",
    "list_white_label_members",
    "get_white_label_member",
    "invite_white_label_member",
    "update_white_label_member",
    "suspend_white_label_member",
    "resume_white_label_member",
    "resend_white_label_invitation",
    "remove_white_label_member",
    "restore_white_label_member",
    "list_white_label_activity",
    "get_white_label_member_activity",
    "list_client_limits",
    "set_client_limit",
    "remove_client_limit",
  ],

  mail_admin: [
    "update_account",
    "list_mailboxes",
    "get_mailbox",
    "create_mailbox_generated_password",
    "change_mailbox_password",
    "update_mailbox",
    "set_mailbox_storage",
    "set_mailboxes_drive_access",
    "suspend_mailbox_login",
    "resume_mailbox_login",
    "set_mailboxes_login_access",
    "list_mailbox_app_passwords",
    "create_mailbox_app_password",
    "rotate_mailbox_app_password",
    "revoke_mailbox_app_password",
    "set_mailbox_client_auth_mode",
    "update_mailbox_note",
    "pause_mailbox",
    "resume_mailbox",
    "bulk_create_mailboxes",
    "enable_imap",
    "get_mail_client_setup",
    "get_apple_mail_profile",
    "create_invite",
    "create_invites_bulk",
    "list_invites",
    "get_invite",
    "resend_invite",
    "cancel_invite",
    "list_aliases",
    "create_alias",
    "update_alias",
    "delete_alias",
    "list_shared_mailbox_members",
    "add_shared_mailbox_member",
    "update_shared_mailbox_member",
    "remove_shared_mailbox_member",
    "create_shared_mailbox",
    "convert_mailbox_to_shared",
    "convert_shared_mailbox_to_regular",
    "get_forwarding",
    "set_forwarding",
    "list_mail_rules",
    "get_mail_rule",
    "create_mail_rule",
    "update_mail_rule",
    "delete_mail_rule",
    "reorder_mail_rules",
    "get_auto_reply",
    "set_auto_reply",
    "get_sieve_script",
    "upload_sieve_script",
    "create_delete_intent",
    "confirm_delete_intent",
    "restore_mailbox",
    "list_trashed_mailboxes",
  ],

  delivery: [
    "get_smtp_config",
    "update_smtp_config",
    "delete_smtp_connection",
    "test_smtp",
    "get_smtp_test_status",
    "get_domain_smtp",
    "set_domain_smtp",
    "get_account_smtp_default",
    "set_account_smtp_default",
    "list_domain_smtp_profiles",
    "get_domain_smtp_profile_usage",
    "create_domain_smtp_profile",
    "update_domain_smtp_profile",
    "delete_domain_smtp_profile",
    "test_domain_smtp",
    "get_domain_smtp_test_status",
    "list_sending_ips",
    "get_domain_sending_ip",
    "set_domain_sending_ip",
    "set_account_sending_ip_default",
    "get_spam_metrics",
    "get_spam_summary",
    "get_domain_deliverability",
    "list_domain_bounces",
    "list_mailbox_bounces",
  ],

  migrations: [
    "test_migration_connection",
    "list_migrations",
    "get_migration",
    "start_migration",
    "cancel_migration",
    "retry_migration",
    "delete_migration",
    "preview_bulk_migration",
    "start_bulk_migration",
    "list_bulk_migrations",
    "get_bulk_migration",
    "cancel_bulk_migration",
    "retry_bulk_migration",
    "delete_bulk_migration",
    "update_bulk_migration_job_password",
    "resume_bulk_migration",
  ],

  support: [
    "list_tickets",
    "get_ticket",
    "get_ticket_messages",
    "create_ticket",
    "reply_to_ticket",
    "close_ticket",
  ],

  verifier: [
    "verify_email",
    "verify_email_bulk",
    "verify_job_status",
    "verify_credits",
    "verify_list_jobs",
    "verify_cancel_job",
    "verify_delete_job",
    "verify_job_download",
  ],

  credentials: [
    "create_message_token",
    "list_message_tokens",
    "update_message_token",
    "revoke_message_token",
    "drive_device_list",
    "drive_device_create",
    "drive_device_revoke",
    "drive_device_rotate",
  ],
};

interface PolicyRule {
  names: readonly string[];
  anyOfCapabilities: readonly string[];
  allOfCapabilities: readonly string[];
  access: ToolAccess;
}

const rule = (
  capability: string | readonly string[],
  access: ToolAccess,
  names: readonly string[],
  allOfCapabilities: readonly string[] = [],
): PolicyRule => ({
  names,
  anyOfCapabilities: typeof capability === "string" ? [capability] : capability,
  allOfCapabilities,
  access,
});

const DRIVE_READ = ["drive:account:read", "drive:mailbox:read"] as const;
const DRIVE_WRITE = ["drive:account:write", "drive:mailbox:write"] as const;
const DRIVE_SHARE = ["drive:account:share", "drive:mailbox:share"] as const;
const DRIVE_PURGE = ["drive:account:purge", "drive:mailbox:purge"] as const;

/**
 * Exact capability contract for every registered tool. Arrays mean any-of,
 * which is necessary for generic Drive tools whose concrete account/mailbox
 * space is authorised again by Laravel after the call is made.
 */
const POLICY_RULES: readonly PolicyRule[] = [
  rule("private-notes:read", "read", ["list_private_notes", "get_private_note_status"]),
  rule("private-notes:create", "write", ["create_private_note_encrypted"]),
  rule("private-notes:write", "write", ["update_private_note"]),
  rule("private-notes:revoke", "destructive", ["revoke_private_note"]),
  rule("private-notes:consume", "destructive", ["consume_private_note_encrypted"]),
  rule("private-notes:settings:read", "read", ["get_private_note_settings"]),
  rule("private-notes:settings:write", "write", ["update_private_note_settings"]),
  rule("account:read", "read", ["whoami", "get_account", "get_sending_limits", "prepare_private_chat"]),
  rule("billing:read", "read", [
    "get_billing_status", "list_invoices", "get_dedicated_ip_addon", "get_dedicated_ip_pricing",
  ]),

  // Spending is its own capability, deliberately not billing:read. A connector
  // allowed to SEE the bill must not be able to add to it, and an owner who
  // granted read-only billing did not consent to purchases.
  //
  // "write" rather than "destructive": these commit money but take nothing
  // away, and none of them can cancel or downgrade — no such endpoint exists.
  rule("billing:autopay", "write", [
    "agent_buy_verifier_credits",
    "agent_subscribe_mail_plan",
    "agent_subscribe_drive_addon",
    "agent_subscribe_white_label",
    "agent_subscribe_dedicated_ip",
    "agent_reissue_key",
  ]),

  rule("messages:read", "read", [
    "list_messages", "read_message", "get_message_delivery", "get_mailbox_sending_limits",
    "list_folders", "download_attachment",
    "download_all_attachments", "get_raw_message", "prepare_reply",
    "prepare_reply_all", "prepare_forward", "list_scheduled", "list_identities",
    "list_templates", "list_blocked_senders", "list_external_accounts",
    "detect_external_account", "list_contacts", "export_contacts",
    "list_contact_groups", "list_contact_group_members", "list_calendar_events",
  ]),
  rule("messages:send", "write", [
    "send_message", "schedule_message", "reschedule_message", "respond_to_invitation",
  ]),
  rule("messages:send", "destructive", ["cancel_scheduled"]),
  rule("messages:write", "write", [
    "move_message", "update_message_flags",
    "save_draft", "update_draft", "report_spam", "report_ham", "bulk_action",
    "create_folder", "rename_folder", "create_identity", "update_identity", "set_reply_from_policy", "create_template",
    "update_template", "block_sender", "unblock_sender", "test_external_account",
    "create_external_account", "update_external_account", "test_saved_external_account",
    "create_contact", "update_contact", "import_contacts", "create_contact_group",
    "update_contact_group", "add_contact_group_members", "remove_contact_group_members",
    "create_calendar_event", "update_calendar_event",
  ]),
  rule("messages:write", "destructive", [
    "delete_message", "empty_folder", "delete_folder", "delete_identity",
    "delete_template", "delete_external_account", "delete_contact",
    "delete_contact_group", "delete_calendar_event",
  ]),

  rule("domains:read", "read", [
    "list_domains", "get_domain", "get_domain_alias", "get_domain_signature",
    "list_forwarding_addresses", "get_forwarding_address_log",
  ]),
  rule("domains:create", "write", ["create_domain", "bulk_add_domains"]),
  rule("domains:write", "write", [
    "update_domain_catch_all", "set_domain_mail_hosting", "retry_domain_dkim", "update_domain_note",
    "set_domain_alias",
    "create_forwarding_address", "update_forwarding_address",
    "update_domain_signature",
  ]),
  rule("domains:delete", "destructive", ["delete_domain"]),
  // Deleting a forwarding address is irreversible and silently stops mail for
  // that address, so it carries the same destructive gate as delete_alias even
  // though the REST scope behind it is domains:write.
  rule("domains:write", "destructive", ["delete_forwarding_address", "remove_domain_alias"]),
  rule("domains:dns:read", "read", ["get_dns_requirements", "get_domain_connect_setup", "get_dns_check"]),
  rule("domains:dns:recheck", "write", ["dns_recheck"]),
  rule("cloudflare:read", "read", [
    "validate_cloudflare_token", "list_cloudflare_zones", "preview_cloudflare_dns",
    "list_cloudflare_tokens",
  ]),
  // connect_cloudflare_domains stays reachable with cloudflare:write alone,
  // which is all that linking existing domains takes. An entry that ADDS a
  // domain also needs domains:create, checked by Laravel per request (ticket
  // #482); requiring it here would hide the tool from tokens that only link.
  rule("cloudflare:write", "write", ["connect_cloudflare_domains", "apply_cloudflare_dns"]),
  rule("cloudflare:delete", "destructive", ["delete_cloudflare_token"]),

  rule("branding:read", "read", ["get_domain_branding"]),
  rule("branding:write", "write", [
    "set_domain_branding", "set_domain_brand_logo", "verify_domain_branding_dns",
    "create_branding_preview", "remove_domain_brand_logo", "remove_domain_branding",
  ]),
  rule("branding:read", "read", ["get_white_label"]),
  // Client storage limits (ticket #482) ride on the member scopes, as their
  // REST routes do. Changing one also needs a caller that reaches every
  // domain; Laravel refuses a domain-confined one whatever its scopes.
  rule("members:read", "read", [
    "get_white_label_access_catalog", "list_white_label_members", "get_white_label_member",
    "list_client_limits",
  ]),
  rule("members:write", "write", [
    "invite_white_label_member", "update_white_label_member", "resume_white_label_member",
    "resend_white_label_invitation", "restore_white_label_member", "set_client_limit",
  ]),
  rule("members:write", "destructive", [
    "suspend_white_label_member", "remove_white_label_member", "remove_client_limit",
  ]),
  rule("activity:read", "read", ["list_white_label_activity"]),
  rule("activity:read", "read", ["get_white_label_member_activity"], ["members:read"]),

  rule("mailboxes:read", "read", [
    "list_mailboxes", "get_mailbox", "get_mail_client_setup", "get_apple_mail_profile",
    "list_aliases", "list_trashed_mailboxes",
    "list_mailbox_bounces", "list_mailbox_app_passwords",
  ]),
  rule("mailboxes:create", "write", [
    "create_mailbox_generated_password", "bulk_create_mailboxes",
  ]),
  rule("mailboxes:write", "write", [
    "update_account",
    "change_mailbox_password", "update_mailbox", "set_mailbox_storage", "set_mailboxes_drive_access",
    "suspend_mailbox_login", "resume_mailbox_login", "set_mailboxes_login_access",
    "update_mailbox_note", "pause_mailbox",
    "resume_mailbox", "enable_imap", "create_alias", "update_alias",
    // App passwords: the API also demands mailboxes:password:set of a member's
    // token, exactly as for change_mailbox_password; the catalog mirrors the
    // REST scope and leaves that membership check to Laravel.
    "create_mailbox_app_password", "set_mailbox_client_auth_mode",
  ]),
  rule("mailboxes:read", "read", ["list_shared_mailbox_members"], ["shared_mailboxes:read"]),
  rule("mailboxes:create", "write", ["create_shared_mailbox"], ["shared_mailboxes:write"]),
  rule("mailboxes:write", "write", [
    "add_shared_mailbox_member", "update_shared_mailbox_member", "remove_shared_mailbox_member",
    "convert_mailbox_to_shared", "convert_shared_mailbox_to_regular",
  ], ["shared_mailboxes:write"]),
  rule("mailboxes:write", "destructive", [
    "delete_alias", "rotate_mailbox_app_password", "revoke_mailbox_app_password",
  ]),
  rule("mailboxes:invites:create", "read", ["list_invites", "get_invite"]),
  rule("mailboxes:invites:create", "write", ["create_invite", "create_invites_bulk", "resend_invite"]),
  rule("mailboxes:invites:create", "destructive", ["cancel_invite"]),
  rule("mailboxes:forwarding:read", "read", ["get_forwarding"]),
  rule("mailboxes:forwarding:write", "write", ["set_forwarding"]),
  rule("mailboxes:rules:read", "read", ["list_mail_rules", "get_mail_rule", "get_sieve_script"]),
  rule("mailboxes:rules:write", "write", [
    "create_mail_rule", "update_mail_rule", "reorder_mail_rules", "upload_sieve_script",
  ]),
  rule("mailboxes:rules:write", "destructive", ["delete_mail_rule"]),
  rule("mailboxes:auto-reply:read", "read", ["get_auto_reply"]),
  rule("mailboxes:auto-reply:write", "write", ["set_auto_reply"]),
  rule("mailboxes:delete", "destructive", [
    "create_delete_intent", "confirm_delete_intent", "restore_mailbox",
  ]),
  rule("mailboxes:message-tokens:manage", "read", ["list_message_tokens"]),
  rule("mailboxes:message-tokens:manage", "write", ["create_message_token", "update_message_token"]),
  rule("mailboxes:message-tokens:manage", "destructive", ["revoke_message_token"]),

  rule("migrations:read", "read", [
    "list_migrations", "get_migration", "list_bulk_migrations", "get_bulk_migration",
  ]),
  rule("migrations:write", "write", [
    "test_migration_connection", "start_migration", "cancel_migration", "retry_migration",
    "preview_bulk_migration", "start_bulk_migration", "cancel_bulk_migration",
    "retry_bulk_migration", "update_bulk_migration_job_password", "resume_bulk_migration",
  ]),
  rule("migrations:write", "destructive", ["delete_migration", "delete_bulk_migration"]),
  rule("tickets:read", "read", ["list_tickets", "get_ticket", "get_ticket_messages"]),
  rule("tickets:write", "write", ["create_ticket", "reply_to_ticket", "close_ticket"]),

  rule("smtp:read", "read", [
    "get_smtp_config", "get_smtp_test_status", "get_domain_smtp",
    "get_account_smtp_default", "list_domain_smtp_profiles", "get_domain_smtp_test_status",
    "get_domain_smtp_profile_usage", "list_sending_ips", "get_domain_sending_ip",
  ]),
  rule("smtp:write", "write", [
    "update_smtp_config", "test_smtp", "set_domain_smtp", "set_account_smtp_default",
    "create_domain_smtp_profile", "update_domain_smtp_profile", "test_domain_smtp",
    "set_domain_sending_ip", "set_account_sending_ip_default",
  ]),
  rule("smtp:write", "destructive", ["delete_smtp_connection", "delete_domain_smtp_profile"]),
  rule("domains:read", "read", [
    "get_spam_metrics", "get_spam_summary", "get_domain_deliverability", "list_domain_bounces",
  ]),
  rule("verify:read", "read", [
    "verify_job_status", "verify_credits", "verify_list_jobs", "verify_job_download",
  ]),
  rule("verify:write", "write", ["verify_email", "verify_email_bulk", "verify_cancel_job"]),
  rule("verify:write", "destructive", ["verify_delete_job"]),

  rule(DRIVE_READ, "read", [
    "drive_spaces_list", "drive_storage_summary", "drive_space_usage", "drive_browse_folder",
    "drive_folder_tree", "drive_select_all_ids", "drive_file_get", "drive_file_download_url",
    "drive_trash_list",
  ]),
  rule(DRIVE_WRITE, "write", [
    "drive_file_rename", "drive_file_move", "drive_file_trash", "drive_file_restore",
    "drive_folder_create", "drive_folder_update", "drive_folder_move", "drive_folder_trash",
    "drive_folder_restore",
    "drive_bulk_trash", "drive_bulk_restore", "drive_bulk_move", "drive_upload_initiate",
    "drive_upload_complete", "drive_upload_refresh_parts", "drive_upload_abort", "drive_file_upload",
  ]),
  // Sharing a folder with every mailbox, or stopping it, is a sharing act on
  // Account Drive: Api\V1\Drive\FolderController::requireFolderSharingScopes()
  // asks drive:account:write AND drive:account:share, as the dashboard's routes
  // ask drive:account:share. (A shared create through drive_folder_create needs
  // both too, but a plain create does not, so that tool stays above.)
  rule("drive:account:write", "write", [
    "drive_folder_share_with_account", "drive_folder_stop_sharing",
  ], ["drive:account:share"]),
  rule("drive:mailbox:write", "write", [
    "drive_folder_share_with_domains", "drive_folder_stop_domain_sharing",
  ], ["drive:mailbox:share"]),
  rule(DRIVE_SHARE, "read", ["drive_share_list"]),
  rule(DRIVE_SHARE, "write", ["drive_share_create"]),
  rule(DRIVE_SHARE, "destructive", ["drive_share_revoke"]),
  rule(DRIVE_PURGE, "destructive", [
    "drive_file_purge", "drive_folder_purge", "drive_trash_empty", "drive_bulk_purge",
  ]),
  rule("drive:addon:read", "read", [
    "drive_addon_get", "drive_addon_pricing", "drive_addon_cancellation_preview",
  ]),
  rule("drive:devices:read", "read", ["drive_device_list"]),
  rule("drive:devices:write", "write", ["drive_device_create", "drive_device_rotate"]),
  rule("drive:devices:write", "destructive", ["drive_device_revoke"]),
];

const policyByName = new Map<string, Omit<PolicyRule, "names">>();
for (const policy of POLICY_RULES) {
  for (const name of policy.names) {
    if (policyByName.has(name)) {
      throw new Error(`Duplicate MCP tool policy entry: ${name}`);
    }
    policyByName.set(name, {
      anyOfCapabilities: policy.anyOfCapabilities,
      allOfCapabilities: policy.allOfCapabilities,
      access: policy.access,
    });
  }
}

const SENDING_GATED = new Set([
  "send_message",
  "respond_to_invitation",
  "schedule_message",
  "reschedule_message",
  "create_invite",
  "create_invites_bulk",
  "resend_invite",
  "invite_white_label_member",
  "resend_white_label_invitation",
]);
const MIGRATION_GATED = new Set([
  "test_migration_connection",
  "start_migration",
  "retry_migration",
  "delete_migration",
  "preview_bulk_migration",
  "start_bulk_migration",
  "retry_bulk_migration",
  "delete_bulk_migration",
  "update_bulk_migration_job_password",
  "test_external_account",
  "test_saved_external_account",
]);
const UNGATED_MUTATIONS = new Set([
  "create_private_note_encrypted", "update_private_note", "update_private_note_settings",
  // These are safety/abort operations or perform their own conditional gate.
  "cancel_migration",
  "cancel_bulk_migration",
  "resume_bulk_migration",
  "create_message_token",
  // Only removes capability; gating it would keep the broader token alive.
  "update_message_token",
]);

/**
 * Tools the API refuses outright to a caller confined to some domains,
 * whatever its scopes or arguments, so a confined connection never loads them.
 * Only whole-tool refusals belong here: a tool that a confined caller can still
 * use with other arguments (branding with scope=domain, a member invited to
 * listed domains, a mailbox-bound Drive device) stays visible and Laravel
 * refuses the account-wide form.
 *
 *   update_account       AccountController::update: token_resource_constrained
 *                        for a domain- or mailbox-confined caller (an account-
 *                        wide default for new mailboxes).
 *   set_client_limit,    WhiteLabelClientLimitController::constrainedWriterRefusal:
 *   remove_client_limit  scope_blocked_by_membership / token_resource_constrained
 *                        for a domain-confined member or key (plan D12). Reading
 *                        stays open: list_client_limits shows a confined
 *                        reader the limits on its own domains.
 *   set_account_sending_ip_default
 *                        Api\V1\SendingIpController::updateDefault:
 *                        token_resource_constrained for a domain- or mailbox-
 *                        confined caller (every domain on "inherit" follows
 *                        the account default, those it cannot reach too).
 *   drive_folder_stop_sharing
 *                        Api\V1\Drive\FolderController::stopSharing: 403
 *                        shared_folder_stop_sharing_admin_only for a caller
 *                        confined to mailboxes, as no mailbox stops a share in
 *                        webmail; on a folder that is not shared it is a no-op.
 *                        Domain-only confinement does not matter: Account Drive
 *                        has no domain.
 *
 * Checked and left visible for a mailbox-confined connection, because each has
 * a use inside its mailboxes: drive_trash_empty (a mailbox:N space; only the
 * account space answers 403 shared_folders_only), drive_folder_share_with_account
 * (the mailbox's own top-level folders), drive_folder_create (inside a shared
 * folder, or a new shared one), drive_upload_initiate (into a shared folder).
 */
const REQUIRES_ALL_DOMAINS = new Set([
  "update_account", "set_client_limit", "remove_client_limit", "set_account_sending_ip_default",
]);
const REQUIRES_ALL_MAILBOXES = new Set(["update_account", "drive_folder_stop_sharing", "set_account_sending_ip_default"]);

function safetyGateFor(name: string, access: ToolAccess): ToolSafetyGate | undefined {
  if (SENDING_GATED.has(name)) return "sending";
  if (MIGRATION_GATED.has(name)) return "migration";
  if (access !== "read" && !UNGATED_MUTATIONS.has(name)) return "destructive";
  return undefined;
}

const entries: ToolCatalogEntry[] = [];
const seen = new Set<string>();

for (const toolset of TOOLSETS) {
  for (const name of NAMES_BY_TOOLSET[toolset]) {
    if (seen.has(name)) {
      throw new Error(`Duplicate MCP tool catalog entry: ${name}`);
    }
    seen.add(name);
    const policy = policyByName.get(name);
    if (!policy) {
      throw new Error(`Missing MCP tool policy entry: ${name}`);
    }
    entries.push({
      name,
      toolset,
      transports: name === "drive_file_upload" ? STDIO_ONLY : BOTH_TRANSPORTS,
      ...policy,
      safetyGate: safetyGateFor(name, policy.access),
      requiresAllDomains: REQUIRES_ALL_DOMAINS.has(name),
      requiresAllMailboxes: REQUIRES_ALL_MAILBOXES.has(name),
    });
  }
}

for (const name of policyByName.keys()) {
  if (!seen.has(name)) {
    throw new Error(`Policy exists for unknown MCP tool: ${name}`);
  }
}
for (const name of [...REQUIRES_ALL_DOMAINS, ...REQUIRES_ALL_MAILBOXES]) {
  if (!seen.has(name)) {
    throw new Error(`Resource requirement exists for unknown MCP tool: ${name}`);
  }
}

export const TOOL_CATALOG: readonly ToolCatalogEntry[] = Object.freeze(entries);

/** Bump whenever grouping/capability/safety semantics change. */
export const TOOL_CATALOG_VERSION = "2027-01-02.1";

function fnv1a(value: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}

export const TOOL_CATALOG_HASH = fnv1a(JSON.stringify(
  TOOL_CATALOG.map((entry) => ({
    name: entry.name,
    toolset: entry.toolset,
    transports: entry.transports,
    anyOfCapabilities: [...entry.anyOfCapabilities].sort(),
    allOfCapabilities: [...entry.allOfCapabilities].sort(),
    access: entry.access,
    safetyGate: entry.safetyGate ?? null,
    requiresAllDomains: entry.requiresAllDomains,
    requiresAllMailboxes: entry.requiresAllMailboxes,
  })),
));

export const TOOL_CATALOG_BY_NAME: ReadonlyMap<string, ToolCatalogEntry> =
  new Map(TOOL_CATALOG.map((entry) => [entry.name, entry]));

const REQUIRED_TOOLS_BY_TOOLSET: Readonly<Partial<Record<Toolset, readonly string[]>>> = {
  email: ["list_mailboxes"],
  email_settings: ["list_mailboxes"],
  contacts: ["list_mailboxes"],
  calendar: ["list_mailboxes"],
};

export function catalogEntryForTool(name: string): ToolCatalogEntry | undefined {
  return TOOL_CATALOG_BY_NAME.get(name);
}

export function toolsForToolsets(toolsets: readonly Toolset[]): ReadonlySet<string> {
  const selected = new Set<Toolset>(toolsets);
  const names = new Set(
    TOOL_CATALOG
      .filter((entry) => selected.has(entry.toolset))
      .map((entry) => entry.name),
  );
  for (const toolset of selected) {
    for (const dependency of REQUIRED_TOOLS_BY_TOOLSET[toolset] ?? []) {
      names.add(dependency);
    }
  }
  return names;
}

/**
 * Whether a connection with these constraints can use the tool at all.
 * Undefined constraints mean they were not discovered: nothing is hidden for
 * them, and the API still refuses what it must.
 */
export function fitsResourceConstraints(
  name: string,
  constraints: ToolResourceConstraints | undefined,
): boolean {
  const entry = catalogEntryForTool(name);
  if (!entry || constraints === undefined) return true;
  if (entry.requiresAllDomains && constraints.domainIds !== null) return false;
  if (entry.requiresAllMailboxes && constraints.mailboxIds !== null) return false;
  return true;
}

export function hasCapabilityForTool(
  name: string,
  capabilities: readonly string[],
): boolean {
  const entry = catalogEntryForTool(name);
  if (!entry) return false;
  const granted = new Set(capabilities);
  return entry.anyOfCapabilities.some((capability) => granted.has(capability))
    && entry.allOfCapabilities.every((capability) => granted.has(capability));
}
