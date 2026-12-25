import { AsyncLocalStorage } from "node:async_hooks";

/**
 * How long one tool call may take, repeats included. An MCP client stops
 * waiting after 60 s by default and then tells the agent only "Request timed
 * out"; our own error, which says what may have happened, must come first.
 */
export const CALL_BUDGET_MS = 55_000;

/** Less than this is no fair try: a slow answer would be cut off. */
export const MIN_ATTEMPT_MS = 5_000;

const calls = new AsyncLocalStorage<{ startedAt: number }>();

/** All API requests of `fn` share one budget; the outermost caller starts it. */
export function withCallBudget<T>(fn: () => T): T {
  return calls.getStore() ? fn() : calls.run({ startedAt: performance.now() }, fn);
}

/** When the current call must be over, on the performance.now() clock. */
export function callDeadline(timeoutMs: number): number {
  const { startedAt } = calls.getStore() ?? { startedAt: performance.now() };
  // Whoever sets a longer request timeout has a client that waits longer.
  return startedAt + Math.max(CALL_BUDGET_MS, timeoutMs);
}
