import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { TrekMailClient } from "../src/client.js";
import { callApi } from "../src/tools/util.js";

/**
 * Which requests the client may send again. A change without an
 * Idempotency-Key that already reached the server must not be: the server
 * would do it a second time (two calendar events, two charged checks) while
 * the agent sees one success.
 */
function clientFor(baseUrl: string, timeoutMs = 30_000): TrekMailClient {
  return new TrekMailClient({ baseUrl, token: "tm_msg_test", timeoutMs, userAgent: "test" });
}

type Call = (client: TrekMailClient) => Promise<unknown>;

/** POSTs the API has no duplicate protection for. */
const UNKEYED_POSTS: Array<[string, Call]> = [
  ["verify_email", (c) => c.verifySingleEmail("someone@example.test")],
  ["create_calendar_event", (c) => c.createCalendarEvent({ title: "Call" })],
  ["create_template", (c) => c.createTemplate({ name: "Hello" })],
  ["create_contact_group", (c) => c.createContactGroup({ name: "Team" })],
];

const READ: Call = (c) => c.listTemplates();
const KEYED_MESSAGE_CHANGE: Call = (c) => c.sendMessage({ to: ["someone@example.test"], subject: "Hi" }, "send-key");
const KEYED_ACCOUNT_CHANGE: Call = (c) => c.createDomain("example.test", "domain-key");
const SET_VALUE: Call = (c) => c.updateTemplate(7, { name: "Hello again" });

describe("a connection that closes after the server did the work", () => {
  let server: Server;
  let baseUrl: string;
  let done: string[];
  let firstAnswer: "closes" | "never comes";

  beforeAll(async () => {
    server = createServer((request, response) => {
      request.resume();
      request.on("end", () => {
        done.push(`${request.method} ${request.url}`);
        if (done.length === 1) {
          if (firstAnswer === "closes") request.socket.destroy();
        } else response.end(JSON.stringify({ ok: true }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(async () => { server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)); });
  beforeEach(() => { done = []; firstAnswer = "closes"; });

  it.each(UNKEYED_POSTS)("%s is sent once, and the agent is told the result is unknown", async (_tool, call) => {
    const result = await callApi(() => call(clientFor(baseUrl)));

    expect(done).toHaveLength(1);
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain("may already have completed it");
  }, 15_000);

  it.each([["a read", READ], ["a keyed change", KEYED_MESSAGE_CHANGE], ["a change that sets a value", SET_VALUE]])(
    "%s is repeated", async (_name, call) => {
      await expect(call(clientFor(baseUrl))).resolves.toEqual({ ok: true });
      expect(done).toHaveLength(2);
    }, 15_000);

  // Its address is the old name, gone by then: the repeat said "Folder not found".
  it("a folder rename is sent once, and the agent is told to check", async () => {
    const result = await callApi(() => clientFor(baseUrl).renameFolder("Old", "Newer"));
    expect(done).toEqual(["PATCH /api/v1/messages/folders/Old"]);
    expect(JSON.stringify(result.content)).toContain("Connection lost before an answer: PATCH messages/folders/Old. TrekMail may already have completed it");
  }, 15_000);

  it("a read is repeated when the answer never comes", async () => {
    firstAnswer = "never comes";
    await expect(READ(clientFor(baseUrl, 300))).resolves.toEqual({ ok: true });
    expect(done).toHaveLength(2);
  }, 15_000);
});

describe("repeats by what the failure proves", () => {
  const fetchMock = vi.fn();
  beforeEach(() => { vi.useFakeTimers(); fetchMock.mockReset(); vi.stubGlobal("fetch", fetchMock); });
  afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

  const answer = (status: number, body: unknown = { ok: true }) =>
    new Response(JSON.stringify(body), { status });
  const refusal = (status: number) => answer(status, { error: { code: "x", message: "x" } });
  const networkError = (cause: object) => Object.assign(new TypeError("fetch failed"), { cause });
  const settle = async (call: Call) => {
    const outcome = call(clientFor("https://trekmail.test")).then(() => "ok", (error: Error) => error.message);
    await vi.runAllTimersAsync();
    return outcome;
  };
  /** A server that never answers: only our own timeout ends the request. */
  const hang = (_url: string, init: RequestInit) => new Promise<Response>((_, reject) => {
    init.signal!.addEventListener("abort", () => reject(new DOMException("This operation was aborted", "AbortError")));
  });

  const [, create] = UNKEYED_POSTS[2];

  it.each([429, 503])("a POST without a key is repeated after %s: the work was not done", async (status) => {
    fetchMock.mockResolvedValueOnce(refusal(status)).mockResolvedValue(answer(200));
    expect(await settle(create)).toBe("ok");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it.each([
    { code: "ECONNREFUSED", syscall: "connect" },
    { code: "ENOTFOUND", syscall: "getaddrinfo" },
    { code: "EAI_AGAIN", syscall: "getaddrinfo" },
    { code: "ETIMEDOUT", syscall: "connect" },
    { code: "UND_ERR_CONNECT_TIMEOUT" },
  ])("a POST without a key is repeated when no connection was made ($code)", async (cause) => {
    fetchMock.mockRejectedValueOnce(networkError(cause)).mockResolvedValue(answer(200));
    expect(await settle(create)).toBe("ok");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it.each([
    { code: "ECONNRESET", syscall: "read" },
    { code: "EPIPE", syscall: "write" },
    { code: "ETIMEDOUT", syscall: "read" },
    { code: "UND_ERR_SOCKET" },
  ])("a POST without a key is not repeated once it may have been sent ($code)", async (cause) => {
    fetchMock.mockRejectedValueOnce(networkError(cause)).mockResolvedValue(answer(200));
    expect(await settle(create)).toContain("may already have completed it");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it.each([["a read", READ], ["a message change with a key", KEYED_MESSAGE_CHANGE]])(
    "%s that got no answer in time is repeated once, with the same key", async (_name, call) => {
      fetchMock.mockImplementationOnce(hang).mockResolvedValue(answer(200));
      expect(await settle(call)).toBe("ok");
      expect(fetchMock).toHaveBeenCalledTimes(2);
      const [first, second] = fetchMock.mock.calls.map(([, init]) => (init.headers as Record<string, string>)["Idempotency-Key"]);
      expect(second).toBe(first);

      fetchMock.mockReset().mockImplementation(hang);
      expect(await settle(call)).toContain("timed out after 30000ms");
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

  // The account API holds a key for 30 s, our own default timeout: a repeat
  // after it ran the change a second time while the first was still at work.
  it.each([["a change without a key", create], ["an account change with a key", KEYED_ACCOUNT_CHANGE], ["a change that sets a value", SET_VALUE]])(
    "%s that got no answer in time is not repeated, and the agent is told to check", async (_name, call) => {
      fetchMock.mockImplementationOnce(hang).mockResolvedValue(answer(200));
      expect(await settle(call)).toMatch(/timed out after 30000ms: .*may already have completed it/);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

  describe("a repeat that learns nothing about the first try", () => {
    const DRAFT: Call = (c) => c.saveDraft({ subject: "Hi" }, "draft-key");
    const stillAtWork = () => answer(409, { error: { code: "conflict", message: "Another request with this Idempotency-Key is being processed.", hint: "Retry in a moment.", retryable: true } });
    const mailServerDown = () => answer(502, { error: { code: "imap_connection_failed", message: "Could not connect to mailbox.", hint: "Try again shortly.", retryable: true } });
    /** What the agent reads, not only the message. */
    const told = async (call: Call) => {
      const outcome = callApi(() => call(clientFor("https://trekmail.test")));
      await vi.runAllTimersAsync();
      return ((await outcome).content[0] as { text: string }).text;
    };

    // Told to retry in a moment, an agent saved a second draft: each call has its own key.
    it.each([["the first try is still at work", stillAtWork], ["it is refused for now", () => refusal(429)], ["the mail server is down", mailServerDown]])(
      "after a timeout: %s", async (_name, second) => {
        fetchMock.mockImplementationOnce(hang).mockImplementation(async () => second());
        expect(await told(DRAFT)).toBe("Client Error: Request timed out after 30000ms: POST messages/drafts. TrekMail may already have completed it; check before repeating this call.");
      });

    it("after a lost connection", async () => {
      fetchMock.mockRejectedValueOnce(networkError({ code: "ECONNRESET", syscall: "read" })).mockImplementation(async () => stillAtWork());
      expect(await told(KEYED_ACCOUNT_CHANGE)).toBe("Client Error: Connection lost before an answer: POST domains. TrekMail may already have completed it; check before repeating this call.");
    });

    it("passes on a decision about the call, and a conflict that is not with our own try", async () => {
      fetchMock.mockImplementationOnce(hang).mockImplementation(async () => answer(422, { error: { code: "validation_error", message: "Bad address." } }));
      expect(await told(DRAFT)).toContain("API Error [validation_error]: Bad address.");
      fetchMock.mockReset().mockImplementation(async () => stillAtWork());
      expect(await told(DRAFT)).toContain("API Error [conflict]: Another request");
    });
  });

  describe("an error page of a server in front of TrekMail", () => {
    const CHECK = "TrekMail may already have completed it; check before repeating this call.";
    const page = (status: number) => new Response("<html>gateway</html>", { status });

    it.each([502, 504, 520])("HTTP %s: a change may be done, a read has nothing to check", async (status) => {
      for (const call of [create, KEYED_ACCOUNT_CHANGE, KEYED_MESSAGE_CHANGE, SET_VALUE]) {
        fetchMock.mockReset().mockImplementation(async () => page(status));
        expect(await settle(call)).toBe(`API returned a non-JSON response with HTTP ${status}. ${CHECK}`);
      }
      expect(await settle(READ)).toBe(`API returned a non-JSON response with HTTP ${status}.`);
    });

    it("knows a page in JSON, and TrekMail's own answers from a page", async () => {
      fetchMock.mockImplementation(async () => answer(520, { title: "Error 520", status: 520 }));
      expect(await settle(create)).toBe(`An unknown error occurred. ${CHECK}`);

      // The mail server was not reached: nothing was done, and the API says so itself.
      fetchMock.mockImplementation(async () => answer(502, { error: { code: "imap_connection_failed", message: "Could not connect to mailbox." } }));
      expect(await settle(create)).toBe("Could not connect to mailbox.");
      fetchMock.mockImplementation(async () => page(503));
      expect(await settle(create)).toBe("API returned a non-JSON response with HTTP 503.");
    });

    it("a broken connection after every try, and one about a private note, leave the same doubt", async () => {
      const note = "A".repeat(43);
      fetchMock.mockRejectedValue(networkError({ code: "ECONNRESET", syscall: "read" }));
      expect(await settle(SET_VALUE)).toBe(`Connection lost before an answer: PATCH messages/templates/7. ${CHECK}`);
      expect(await settle((c) => c.consumePrivateNote(note, {}))).toBe(`Connection lost before an answer: POST private-notes/[note]/consume. ${CHECK}`);
      fetchMock.mockRejectedValue(networkError({ code: "ECONNREFUSED", syscall: "connect" }));
      expect(await settle((c) => c.consumePrivateNote(note, {}))).toBe("Request failed: POST private-notes/[note]/consume");
    });
  });

  it("an Apple profile download that got no answer in time is repeated", async () => {
    fetchMock.mockImplementationOnce(hang).mockResolvedValue(new Response("<plist/>", { status: 200 }));
    expect(await settle((c) => c.getAppleMailProfile(7))).toBe("ok");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("a gateway timeout (504) is repeated like our own", async () => {
    for (const [call, times] of [[create, 1], [KEYED_ACCOUNT_CHANGE, 1], [READ, 2], [KEYED_MESSAGE_CHANGE, 2]] as const) {
      fetchMock.mockReset().mockResolvedValueOnce(refusal(504)).mockResolvedValue(answer(200));
      await settle(call);
      expect(fetchMock).toHaveBeenCalledTimes(times);
    }
  });
});

/**
 * A standard MCP client waits 60 s for a tool call and then tells the agent
 * only "Request timed out". Our own error has to be there before that.
 */
describe("one tool call ends before the MCP client gives up", () => {
  const fetchMock = vi.fn();
  beforeEach(() => { vi.useFakeTimers(); fetchMock.mockReset(); vi.stubGlobal("fetch", fetchMock); });
  afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

  const never = (_url: string, init: RequestInit) => new Promise<Response>((_, reject) => {
    init.signal!.addEventListener("abort", () => reject(new DOMException("This operation was aborted", "AbortError")));
  });
  const after = (ms: number, status: number, body: unknown) => () => new Promise<Response>((resolve) => {
    setTimeout(() => resolve(new Response(JSON.stringify(body), { status })), ms);
  });
  const busy = (retryAfter: number) =>
    after(0, 429, { error: { code: "rate_limited", message: "Too many requests.", retry_after: retryAfter, retryable: true } });
  /** What the agent is told, and after how long. */
  const answerTo = async (call: Call, timeoutMs = 30_000) => {
    const startedAt = Date.now();
    const outcome = callApi(() => call(clientFor("https://trekmail.test", timeoutMs)))
      .then((result) => ({ text: (result.content[0] as { text: string }).text, seconds: (Date.now() - startedAt) / 1000 }));
    await vi.runAllTimersAsync();
    return outcome;
  };

  it.each([
    ["a read", READ, /^Client Error: Request timed out after 30000ms: GET messages\/templates$/],
    ["a send", KEYED_MESSAGE_CHANGE, /^Client Error: Request timed out after 30000ms: POST messages\/send\. .*may already have completed it; check/],
    ["an Apple profile", (c: TrekMailClient) => c.getAppleMailProfile(7), /^Client Error: Request timed out after 30000ms: GET mailboxes\/7/],
  ] as Array<[string, Call, RegExp]>)("%s that is never answered is tried twice", async (_name, call, told) => {
    fetchMock.mockImplementation(never);
    const { text, seconds } = await answerTo(call);
    expect(text).toMatch(told);
    expect(seconds).toBeLessThanOrEqual(55);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("does not sleep through a wait it has no time for: the agent gets the wait itself", async () => {
    fetchMock.mockImplementation(busy(240));
    const { text, seconds } = await answerTo(KEYED_MESSAGE_CHANGE);
    expect(text).toContain("rate_limited");
    expect(text).toContain('"retry_after":240');
    expect(seconds).toBe(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    fetchMock.mockReset().mockImplementationOnce(busy(20)).mockImplementationOnce(after(0, 200, { ok: true }));
    expect((await answerTo(KEYED_MESSAGE_CHANGE)).text).toContain('"ok": true');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("counts all requests of a call together", async () => {
    // The file is too large, which takes a while to find out; then the link never comes.
    fetchMock
      .mockImplementationOnce(after(29_000, 413, { error: { code: "attachment_too_large", message: "Too large." } }))
      .mockImplementation(never);
    const call: Call = (client) => client.downloadAttachment(1, 0).catch(() => client.getAttachmentDownloadUrl(1, 0));
    const { text, seconds } = await answerTo(call);
    expect(text).toMatch(/timed out after 26000ms: GET messages\/1\/attachments\/0\/download-url/);
    expect(seconds).toBe(55);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("does not start a change that would be cut off", async () => {
    fetchMock.mockImplementationOnce(busy(38)).mockImplementationOnce(after(4_500, 200, { ok: true })).mockImplementation(never);
    vi.spyOn(Math, "random").mockReturnValue(1);
    const { text } = await answerTo((client) => READ(client).then(() => KEYED_ACCOUNT_CHANGE(client)));
    vi.mocked(Math.random).mockRestore();
    expect(text).toContain("Not sent: POST domains.");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("keeps to a longer request timeout when the owner sets one", async () => {
    fetchMock.mockImplementation(never);
    const { text, seconds } = await answerTo(READ, 120_000);
    expect(text).toContain("timed out after 120000ms");
    expect(seconds).toBe(120);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
