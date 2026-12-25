import { MIN_ATTEMPT_MS } from "./call-budget.js";
import { TrekMailApiError } from "./errors.js";

export interface RetryOptions {
  maxRetries?: number;
  baseDelayMs?: number;
  jitterFraction?: number;
  /**
   * A second run is harmless: a read, a change that sets a value, or a request
   * the server deduplicates by its Idempotency-Key. Without it only failures
   * that prove the server did not do the work are retried.
   */
  idempotent?: boolean;
  /**
   * Harmless even while the first run may still be at work: repeat after a 504,
   * and once after our own timeout.
   */
  repeatAfterTimeout?: boolean;
  /** No repeat that would not fit before this moment (performance.now()). */
  deadline?: number;
}

/** The server refused the request before doing it. */
const REFUSED_STATUS_CODES = new Set([429, 503]);

/** The connection failed, possibly after the server did the work. */
const BROKEN_CONNECTION_CODES = new Set(["ECONNRESET", "ETIMEDOUT", "EPIPE"]);

/** No connection was made, so the request never left. */
const NOT_SENT_ERROR_CODES = new Set([
  "ECONNREFUSED",
  "ENOTFOUND",
  "EAI_AGAIN",
  "UND_ERR_CONNECT_TIMEOUT",
]);

interface SystemError {
  code?: string;
  syscall?: string;
  /** Node tried several addresses of the host and none connected. */
  errors?: SystemError[];
}

/** A failure of the connection itself, as Node's fetch reports it. */
export function isNetworkError(error: unknown): error is TypeError {
  return error instanceof TypeError &&
    (error.cause !== undefined || error.message.includes("fetch failed"));
}

export function wasNeverSent(error: TypeError): boolean {
  const cause = error.cause as SystemError | undefined;
  const attempts = cause?.errors?.length ? cause.errors : cause ? [cause] : [];
  return attempts.length > 0 && attempts.every((attempt) =>
    attempt.syscall === "connect" || NOT_SENT_ERROR_CODES.has(attempt.code ?? ""));
}

/** Our own timeout aborted the request. */
export function isTimeout(error: unknown): error is DOMException {
  return error instanceof DOMException && error.name === "AbortError";
}

/** An error page of a server in front of the API (nginx 502 and 504, Cloudflare 520): it lost the API's answer. */
export function isGatewayPage(error: unknown): error is TrekMailApiError {
  return error instanceof TrekMailApiError && error.statusCode >= 500 && !REFUSED_STATUS_CODES.has(error.statusCode) &&
    // The API itself always names a code.
    (error.code === "non_json_response" || error.code === "unknown_error");
}

/** There was no answer from the API, and it may have done the work. */
export function leavesResultUnknown(error: unknown): boolean {
  return isTimeout(error) || isGatewayPage(error) || (isNetworkError(error) && !wasNeverSent(error));
}

/** The API decided on the request; "later" or "still at work on it" is no decision. */
export function isVerdict(error: unknown): boolean {
  return error instanceof TrekMailApiError && !REFUSED_STATUS_CODES.has(error.statusCode) &&
    error.retryable !== true && !isGatewayPage(error);
}

function isRetryableError(error: unknown, opts: RetryOptions): boolean {
  if (error instanceof TrekMailApiError) {
    // Respect API's retryable field — if explicitly false, don't retry even on 429
    if (error.retryable === false) {
      return false;
    }
    if (error.statusCode === 504) return opts.repeatAfterTimeout ?? false;
    return REFUSED_STATUS_CODES.has(error.statusCode);
  }

  // Network errors from Node fetch: TypeError wrapping system errors
  if (error instanceof TypeError) {
    if (wasNeverSent(error)) return true;
    const code = (error.cause as SystemError | undefined)?.code ?? "";
    return (opts.idempotent ?? false) &&
      (BROKEN_CONNECTION_CODES.has(code) || error.message.includes("fetch failed"));
  }

  return false;
}

function getRetryAfterMs(error: unknown): number | null {
  if (error instanceof TrekMailApiError && error.statusCode === 429) {
    const retryAfter = error.extra["retry_after"];
    if (typeof retryAfter === "number" && retryAfter > 0) {
      return retryAfter * 1000;
    }
  }
  return null;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function withRetry<T>(
  fn: () => Promise<T>,
  opts: RetryOptions = {},
): Promise<T> {
  const maxRetries = opts.maxRetries ?? 2;
  const baseDelayMs = opts.baseDelayMs ?? 1000;
  const jitterFraction = opts.jitterFraction ?? 0.25;

  let lastError: unknown;
  let timeouts = 0;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      return await fn();
    } catch (error) {
      lastError = error;

      const canRetry = isTimeout(error)
        ? opts.repeatAfterTimeout === true && ++timeouts === 1
        : isRetryableError(error, opts);

      if (attempt >= maxRetries || !canRetry) {
        throw error;
      }

      const retryAfterMs = getRetryAfterMs(error);
      const exponentialDelay = baseDelayMs * Math.pow(2, attempt);
      const baseDelay = retryAfterMs ?? exponentialDelay;
      const jitter = baseDelay * jitterFraction * Math.random();
      const delayMs = baseDelay + jitter;

      // The API may name a wait of minutes: the agent gets that answer now.
      if (opts.deadline !== undefined && performance.now() + delayMs + MIN_ATTEMPT_MS > opts.deadline) {
        throw error;
      }

      await sleep(delayMs);
    }
  }

  throw lastError;
}
