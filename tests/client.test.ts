import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { TrekMailClient, type ClientConfig } from "../src/client.js";
import { TrekMailApiError } from "../src/errors.js";
import { createMockFetch, mockFetchResponse, getLastFetchCall, getLastFetchHeaders } from "./helpers/mock-fetch.js";

describe("TrekMailClient", () => {
  let client: TrekMailClient;
  let mockFetch: ReturnType<typeof createMockFetch>;
  const originalFetch = globalThis.fetch;

  const config: ClientConfig = {
    baseUrl: "https://trekmail.test",
    token: "tm_live_testtoken",
    timeoutMs: 30_000,
    userAgent: "trekmail-mcp/1.0.0",
  };

  beforeEach(() => {
    mockFetch = createMockFetch({ status: 200, body: { data: "ok" } });
    globalThis.fetch = mockFetch;
    client = new TrekMailClient(config);
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("sends correct Authorization header", async () => {
    await client.listDomains();
    const headers = getLastFetchHeaders(mockFetch);
    expect(headers.Authorization).toBe("Bearer tm_live_testtoken");
  });

  it("returns complete verification CSV while preserving JSON errors", async () => {
    const csv = 'Email,Status,Trust Score\nqa@example.invalid,invalid,0\n';
    globalThis.fetch = vi.fn().mockResolvedValueOnce(new Response(csv, {
      status: 200, headers: { "Content-Type": "text/csv" },
    })).mockResolvedValueOnce(new Response(JSON.stringify({ error: {
      code: "job_not_downloadable", message: "No results yet.",
    } }), { status: 409, headers: { "Content-Type": "application/json" } }));
    await expect(client.getVerifyJobDownload(7, "all")).resolves.toBe(csv);
    await expect(client.getVerifyJobDownload(7)).rejects.toMatchObject({ code: "job_not_downloadable" });
  });

  it("does not report a malformed successful JSON endpoint as tool success", async () => {
    globalThis.fetch = vi.fn().mockResolvedValue(new Response('<html>Unexpected upstream page</html>', { status: 200 }));
    await expect(client.listDomains()).rejects.toMatchObject({ code: "non_json_response" });
  });

  it("adopts a reissued key for subsequent calls on the shared client", async () => {
    mockFetchResponse(mockFetch, { status: 201, body: { status: "reissued", api_token: "tm_live_replacement" } });
    await expect(client.agentReissueKey()).resolves.toEqual({ status: "reissued", api_token: "tm_live_replacement" });
    expect(getLastFetchHeaders(mockFetch).Authorization).toBe("Bearer tm_live_testtoken");
    await client.listDomains();
    expect(getLastFetchHeaders(mockFetch).Authorization).toBe("Bearer tm_live_replacement");
  });

  it("retains the current key when reissue is unchanged or refused", async () => {
    mockFetchResponse(mockFetch, { status: 200, body: { status: "unchanged" } });
    await client.agentReissueKey();
    mockFetchResponse(mockFetch, { status: 200, body: { data: "ok" } });
    await client.getMe();
    expect(getLastFetchHeaders(mockFetch).Authorization).toBe("Bearer tm_live_testtoken");
    mockFetchResponse(mockFetch, { status: 403, body: { error: { code: "not_an_agent_key", message: "Refused" } } });
    await expect(client.agentReissueKey()).rejects.toThrow();
    mockFetchResponse(mockFetch, { status: 200, body: { data: "ok" } });
    await client.getMe();
    expect(getLastFetchHeaders(mockFetch).Authorization).toBe("Bearer tm_live_testtoken");
  });

  it("sends X-Request-Id header in UUID format", async () => {
    await client.listDomains();
    const headers = getLastFetchHeaders(mockFetch);
    expect(headers["X-Request-Id"]).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    );
  });

  it("sends User-Agent from config", async () => {
    await client.listDomains();
    const headers = getLastFetchHeaders(mockFetch);
    expect(headers["User-Agent"]).toBe("trekmail-mcp/1.0.0");
  });

  it("sends Idempotency-Key on POST requests", async () => {
    await client.dnsRecheck(1, "my-idem-key");
    const headers = getLastFetchHeaders(mockFetch);
    expect(headers["Idempotency-Key"]).toBe("my-idem-key");
  });

  it("sends Idempotency-Key on PUT requests", async () => {
    await client.setForwarding(1, { enabled: true, targets: ["a@b.com"], keep_copy: false }, "put-key");
    const headers = getLastFetchHeaders(mockFetch);
    expect(headers["Idempotency-Key"]).toBe("put-key");
  });

  it("sends Idempotency-Key on PATCH requests when provided", async () => {
    await (client as unknown as {
      request: (
        method: string,
        path: string,
        opts: { body: Record<string, unknown>; idempotencyKey: string },
      ) => Promise<unknown>;
    }).request("PATCH", "test-patch", { body: { enabled: true }, idempotencyKey: "patch-key" });
    const headers = getLastFetchHeaders(mockFetch);
    expect(headers["Idempotency-Key"]).toBe("patch-key");
  });

  it("sends generated Idempotency-Key on DELETE helper methods", async () => {
    await client.deleteMessage(42, { folder: "INBOX" });
    const headers = getLastFetchHeaders(mockFetch);
    expect(headers["Idempotency-Key"]).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    );
  });

  it("getMessageById encodes the id as one path segment and sends the last known location", async () => {
    const messages = new TrekMailClient({ ...config, token: "tm_msg_test" });
    await messages.getMessageById("m1_a/b?c", { folder: "Projects/A & B", uid: 42 });
    const { url, init } = getLastFetchCall(mockFetch);
    const parsed = new URL(url);
    expect(init.method).toBe("GET");
    expect(parsed.pathname).toBe("/api/v1/messages/by-id/m1_a%2Fb%3Fc");
    expect(Object.fromEntries(parsed.searchParams)).toEqual({ folder: "Projects/A & B", uid: "42" });
    expect(getLastFetchHeaders(mockFetch).Authorization).toBe("Bearer tm_msg_test");
  });

  it("builds correct URL for list endpoints with query params", async () => {
    await client.listDomains({ status: "active", page: 2, per_page: 10 });
    const { url } = getLastFetchCall(mockFetch);
    const parsed = new URL(url);
    expect(parsed.pathname).toBe("/api/v1/domains");
    expect(parsed.searchParams.get("status")).toBe("active");
    expect(parsed.searchParams.get("page")).toBe("2");
    expect(parsed.searchParams.get("per_page")).toBe("10");
  });

  it("posts the agent dedicated IP purchase with the credential as its header", async () => {
    mockFetchResponse(mockFetch, { status: 200, body: { status: "subscribed", product: "dedicated_ip", quantity: 1 } });
    await client.agentSubscribeDedicatedIp('Payment credential="abc"');
    const { url, init } = getLastFetchCall(mockFetch);
    expect(new URL(url).pathname).toBe("/api/v1/agent/dedicated-ip");
    expect(init.method).toBe("POST");
    expect(JSON.parse(String(init.body))).toEqual({});
    expect(getLastFetchHeaders(mockFetch)["Payment-Authorization"]).toBe('Payment credential="abc"');

    // The first call carries no credential: it is how the 402 learns the amount.
    mockFetchResponse(mockFetch, { status: 200, body: { status: "subscribed", product: "dedicated_ip", quantity: 1 } });
    await client.agentSubscribeDedicatedIp();
    expect(getLastFetchHeaders(mockFetch)["Payment-Authorization"]).toBeUndefined();
  });

  it("builds correct URL for domain show", async () => {
    await client.getDomain(42);
    const { url } = getLastFetchCall(mockFetch);
    expect(new URL(url).pathname).toBe("/api/v1/domains/42");
  });

  it("builds matching-address URLs and preserves write idempotency", async () => {
    mockFetch.mockImplementation(async () => new Response(JSON.stringify({ data: "ok" }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    }));

    await client.getDomainAlias(42);
    expect(new URL(getLastFetchCall(mockFetch).url).pathname)
      .toBe("/api/v1/domains/42/matching-addresses");

    await client.setDomainAlias(42, 7, "connect-key");
    let call = getLastFetchCall(mockFetch);
    expect(new URL(call.url).pathname).toBe("/api/v1/domains/42/matching-addresses");
    expect(call.init.method).toBe("PUT");
    expect(JSON.parse(call.init.body as string)).toEqual({ primary_domain_id: 7 });
    expect(getLastFetchHeaders(mockFetch)["Idempotency-Key"]).toBe("connect-key");

    await client.removeDomainAlias(42, "disconnect-key");
    call = getLastFetchCall(mockFetch);
    expect(new URL(call.url).pathname).toBe("/api/v1/domains/42/matching-addresses");
    expect(call.init.method).toBe("DELETE");
    expect(getLastFetchHeaders(mockFetch)["Idempotency-Key"]).toBe("disconnect-key");
  });

  it("builds the mail-client setup URL", async () => {
    await client.getMailClientSetup(42, "ru");
    const { url } = getLastFetchCall(mockFetch);
    expect(new URL(url).pathname).toBe("/api/v1/mailboxes/42/client-setup");
    expect(new URL(url).searchParams.get("lang")).toBe("ru");
  });

  it("downloads an Apple profile as an MCP-safe Base64 file", async () => {
    const xml = '<?xml version="1.0"?><plist><string>alice@example.test</string></plist>';
    mockFetch.mockResolvedValueOnce(new Response(xml, {
      status: 200,
      headers: {
        "Content-Type": "application/x-apple-aspen-config; charset=UTF-8",
        "Content-Disposition": 'attachment; filename="trekmail-apple-mail-42.mobileconfig"',
      },
    }));

    const result = await client.getAppleMailProfile(42, "ru");
    const { url, init } = getLastFetchCall(mockFetch);

    expect(new URL(url).pathname).toBe("/api/v1/mailboxes/42/apple-mail-profile");
    expect(new URL(url).searchParams.get("lang")).toBe("ru");
    expect((init.headers as Record<string, string>).Accept).toContain("application/x-apple-aspen-config");
    expect(result).toEqual({
      file_name: "trekmail-apple-mail-42.mobileconfig",
      media_type: "application/x-apple-aspen-config",
      encoding: "base64",
      content_base64: Buffer.from(xml).toString("base64"),
      password_included: false,
    });
  });

  it("preserves structured API errors from Apple profile downloads", async () => {
    mockFetch.mockResolvedValue(new Response(JSON.stringify({
      error: {
        code: "mail_client_setup_not_ready",
        message: "Outgoing mail is not ready.",
        reason: "smtp_not_configured",
      },
    }), {
      status: 409,
      headers: { "Content-Type": "application/json" },
    }));

    await expect(client.getAppleMailProfile(42)).rejects.toMatchObject({
      code: "mail_client_setup_not_ready",
      statusCode: 409,
      extra: { reason: "smtp_not_configured" },
    });
  });

  it("builds correct URL for delete-intent confirm", async () => {
    await client.confirmDeleteIntent(7, "idem-key");
    const { url } = getLastFetchCall(mockFetch);
    expect(new URL(url).pathname).toBe("/api/v1/delete-intents/7:confirm");
  });

  it("sends X-Confirm-Delete header on confirmDeleteIntent", async () => {
    await client.confirmDeleteIntent(7, "idem-key");
    const headers = getLastFetchHeaders(mockFetch);
    expect(headers["X-Confirm-Delete"]).toBe("true");
  });

  it("parses successful JSON response", async () => {
    mockFetchResponse(mockFetch, { status: 200, body: { id: 1, name: "test" } });
    const result = await client.getDomain(1);
    expect(result).toEqual({ id: 1, name: "test" });
  });

  it("treats a successful empty response as success", async () => {
    mockFetch.mockResolvedValueOnce(new Response(null, { status: 204 }));

    await expect(client.deleteMessage(42, { folder: "INBOX" })).resolves.toEqual({
      success: true,
    });
  });

  it("throws TrekMailApiError for 4xx/5xx responses", async () => {
    mockFetchResponse(mockFetch, {
      status: 422,
      body: {
        error: {
          code: "validation_error",
          message: "Invalid data",
          request_id: "req-123",
        },
      },
    });

    await expect(client.getDomain(999)).rejects.toThrow(TrekMailApiError);

    try {
      await client.getDomain(999);
    } catch (e) {
      // This won't actually run because the first assertion catches it,
      // but the above expect is sufficient
    }
  });

  it("surfaces a short hint for non-JSON API errors", async () => {
    mockFetch.mockResolvedValueOnce(
      new Response("<html><body>Bad gateway from proxy</body></html>", {
        status: 502,
        headers: { "Content-Type": "text/html" },
      }),
    );

    await expect(client.getDomain(999)).rejects.toMatchObject({
      code: "non_json_response",
      statusCode: 502,
      hint: expect.stringContaining("Bad gateway from proxy"),
    });
  });

  it("includes password_mode in createMailboxGeneratedPassword body", async () => {
    await client.createMailboxGeneratedPassword(
      { domain_id: 1, local_part: "alice" },
      "idem-key",
    );
    const { init } = getLastFetchCall(mockFetch);
    const body = JSON.parse(init.body as string);
    expect(body.password_mode).toBe("generated_one_time");
    expect(body.domain_id).toBe(1);
    expect(body.local_part).toBe("alice");
  });

  it("preserves conversation_view=false in updateMailbox body", async () => {
    await client.updateMailbox(42, { conversation_view: false }, "mailbox-pref-key");

    const { url, init } = getLastFetchCall(mockFetch);
    const body = JSON.parse(init.body as string);
    expect(new URL(url).pathname).toBe("/api/v1/mailboxes/42");
    expect(body).toEqual({ conversation_view: false });
    expect(getLastFetchHeaders(mockFetch)["Idempotency-Key"]).toBe(
      "mailbox-pref-key",
    );
  });
});
