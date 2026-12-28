import { afterEach, describe, expect, it, vi } from 'vitest';
import { untilAvailable } from '../src/native/availability';

const failure = (status: number) => Object.assign(new Error('HTTP ' + status), { status });

describe('opening a file while the service is away', () => {
  afterEach(() => { vi.useRealTimers(); });

  it('repeats the request until the service answers', async () => {
    vi.useFakeTimers();
    const attempt = vi.fn<() => Promise<string>>()
      .mockRejectedValueOnce(new TypeError('Failed to fetch')).mockRejectedValueOnce(failure(503)).mockResolvedValue('file');
    const opened = untilAvailable(attempt, () => true);
    await vi.advanceTimersByTimeAsync(3000);
    await expect(opened).resolves.toBe('file');
    expect(attempt).toHaveBeenCalledTimes(3);
  });

  it('does not repeat a refusal, and stops when the editor is closed', async () => {
    vi.useFakeTimers();
    const refused = vi.fn().mockRejectedValue(failure(403));
    await expect(untilAvailable(refused, () => true)).rejects.toThrow('HTTP 403');
    expect(refused).toHaveBeenCalledTimes(1);
    let open = true;
    const away = vi.fn().mockRejectedValue(failure(503));
    const closed = expect(untilAvailable(away, () => open)).rejects.toThrow('No longer wanted.');
    await vi.advanceTimersByTimeAsync(500);
    open = false;
    await vi.advanceTimersByTimeAsync(1000);
    await closed;
    expect(away).toHaveBeenCalledTimes(1);
  });
});
