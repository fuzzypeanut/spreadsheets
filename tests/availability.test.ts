import { afterEach, describe, expect, it, vi } from 'vitest';
import { untilAvailable, watched } from '../src/native/availability';

const failure = (status: number) => Object.assign(new Error('HTTP ' + status), { status });

describe('opening a file while the service is away', () => {
  afterEach(() => { vi.useRealTimers(); });

  it('repeats the request until the service answers', async () => {
    vi.useFakeTimers();
    const attempt = vi.fn<() => Promise<any>>()
      .mockRejectedValueOnce(new TypeError('Failed to fetch')).mockRejectedValueOnce(failure(503)).mockResolvedValue('file');
    const request = watched(attempt);
    const opened = untilAvailable(() => request<string>('/file'), () => true);
    await vi.advanceTimersByTimeAsync(3000);
    await expect(opened).resolves.toBe('file');
    expect(attempt).toHaveBeenCalledTimes(3);
  });

  it('says that it is waiting, and tries again at once when asked', async () => {
    vi.useFakeTimers();
    const attempt = vi.fn().mockRejectedValueOnce(failure(503)).mockRejectedValueOnce(failure(503)).mockResolvedValue('file');
    let tryNow: (() => void) | undefined;
    const opened = untilAvailable(attempt, () => true, now => { tryNow = now; });
    await vi.advanceTimersByTimeAsync(1000);
    expect(attempt).toHaveBeenCalledTimes(2);
    tryNow!();
    await expect(opened).resolves.toBe('file');
  });

  it('does not repeat an answer that our own code fails to read', async () => {
    const unreadable = vi.fn().mockRejectedValue(new TypeError('Cannot read properties of null'));
    await expect(untilAvailable(unreadable, () => true)).rejects.toThrow('Cannot read');
    expect(unreadable).toHaveBeenCalledTimes(1);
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
