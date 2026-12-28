type Request = <T>(path: string, options?: RequestInit) => Promise<T>;

const unanswered = new WeakSet<object>();

/**
 * The Shell's request reports a lost connection as a TypeError, and an answer that is not JSON, such as a page of a proxy,
 * as a SyntaxError. A defect in our own code or in stored content gives the same types. This remembers which ones are its.
 */
export function watched(request: Request): Request {
  return async (path, options) => {
    try {
      return await request(path, options);
    } catch (error) {
      if (error instanceof TypeError || error instanceof SyntaxError) unanswered.add(error);
      throw error;
    }
  };
}

/**
 * The request may succeed unchanged later: no answer from the service, or it is restarting or busy.
 * An error while reading the content of an answer is final, because the same content would come again.
 */
export function transient(error: unknown) {
  const { status, code } = (error ?? {}) as { status?: number; code?: string };
  // The Shell reports a write without a readable answer under this code, whatever its status. It may have been stored.
  if (code === 'OPERATION_OUTCOME_UNKNOWN') return true;
  return status === undefined ? unanswered.has(error as object) : status === 0 || status === 429 || status >= 500;
}

/**
 * Repeats a request while the service is away or busy and `wanted` holds. Any other failure is final.
 * `waiting` runs before every pause, with a function that ends the pause at once.
 */
export async function untilAvailable<T>(attempt: () => Promise<T>, wanted: () => boolean, waiting?: (tryNow: () => void) => void): Promise<T> {
  for (let delay = 1000; ; delay = Math.min(delay * 2, 15_000)) {
    try {
      return await attempt();
    } catch (error) {
      if (!transient(error) || !wanted()) throw error;
    }
    await new Promise<void>(resolve => {
      setTimeout(resolve, delay);
      waiting?.(resolve);
    });
    if (!wanted()) throw new Error('No longer wanted.');
  }
}
