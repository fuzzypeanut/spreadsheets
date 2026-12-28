/** The request may succeed unchanged later: no answer, or the service is restarting or busy. */
export function transient(error: unknown) {
  const status = (error as { status?: number })?.status;
  return status === undefined ? error instanceof TypeError : status === 0 || status === 429 || status >= 500;
}

/** Repeats a request while the service is away or busy and `wanted` holds. Any other failure is final. */
export async function untilAvailable<T>(attempt: () => Promise<T>, wanted: () => boolean): Promise<T> {
  for (let delay = 1000; ; delay = Math.min(delay * 2, 15_000)) {
    try {
      return await attempt();
    } catch (error) {
      if (!transient(error) || !wanted()) throw error;
    }
    await new Promise(resolve => setTimeout(resolve, delay));
    if (!wanted()) throw new Error('No longer wanted.');
  }
}
