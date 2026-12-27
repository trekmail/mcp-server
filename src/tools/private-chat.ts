import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { TrekMailClient } from "../client.js";
import { TrekMailApiError } from "../errors.js";
import { callApi } from "./util.js";

const locale = z.enum(["en", "es", "fr", "de", "pt", "it", "nl", "ru", "zh", "ja", "ko", "ar", "he"]);
const minutes = z.union([z.literal(10), z.literal(15), z.literal(30)]);
const output = {
  data: z.object({
    setup_url: z.string().url(),
    guide_url: z.string().url(),
    locale,
    minutes,
    room_created: z.literal(false),
    requires_user_action: z.literal(true),
    limits: z.object({
      participants: z.literal(2),
      name_max: z.number().int().positive(),
      message_min: z.literal(1),
      message_max: z.number().int().positive(),
      unit: z.literal("UTF-16"),
    }),
  }),
  meta: z.object({ request_id: z.string() }),
};

export function registerPrivateChatTools(server: McpServer, client: TrekMailClient): void {
  server.registerTool("prepare_private_chat", {
    title: "Prepare Private Chat",
    description: "Get a browser setup page for a two-person chat. Give the setup URL to the person starting the chat. Only they can create a room, invite a guest and approve entry in their browser. Never request or pass an invitation, name, message or key. No email is sent.",
    inputSchema: z.object({
      locale: locale.optional().describe("Page language, default en"),
      minutes: minutes.optional().describe("Duration from browser creation, default 30 minutes"),
    }).strict(),
    outputSchema: output,
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    _meta: {
      "openai/toolInvocation/invoking": "Preparing chat options",
      "openai/toolInvocation/invoked": "Chat setup ready",
    },
  }, async ({ locale = "en", minutes = 30 }) => {
    let result: z.infer<typeof response> | undefined;
    let refusal: TrekMailApiError | undefined;
    const prepare = async () => {
      const parsed = response.safeParse(await client.preparePrivateChat(locale, minutes));
      const prefix = locale === "en" ? "" : "/" + locale;
      if (parsed.success) {
        const { data } = parsed.data;
        const origin = new URL(data.setup_url).origin;
        // Only return a setup URL, even if a mismatched server supplies a room secret.
        if (origin.startsWith("https://") && origin === client.serviceOrigin && data.locale === locale && data.minutes === minutes &&
            data.setup_url === origin + prefix + "/tools/private-chat?minutes=" + minutes &&
            data.guide_url === origin + prefix + "/docs/webmail-clients/private-chat") {
          result = parsed.data;
          return result;
        }
      }
      throw new TrekMailApiError(502, "invalid_chat_setup", "The service did not return a valid HTTPS setup page.",
        { hint: "Verify that the API supports Private Chat. Never paste invitation links here.", retryable: false });
    };
    const answer = await callApi(async () => {
      try {
        return await prepare();
      } catch (error) {
        if (error instanceof TrekMailApiError) refusal = error;
        throw error;
      }
    });
    if (refusal) {
      return { ...answer, _meta: {
        "trekmail/error": { code: refusal.code, status: refusal.statusCode,
          retryable: refusal.retryable, request_id: refusal.requestId, hint: refusal.hint },
      } };
    }
    if (!result) return answer;
    return { ...answer, structuredContent: result, _meta: { "trekmail/requestId": result.meta.request_id } };
  });
}

const response = z.object(output);
