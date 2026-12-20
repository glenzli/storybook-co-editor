import { afterEach, describe, expect, it, vi } from 'vitest';
import { requestBackdropTint } from './backdropSampling';

function deferredTint() {
  let resolve!: (color: string) => void;
  const promise = new Promise<string>(done => { resolve = done; });
  return { promise, resolve };
}

afterEach(() => { vi.useRealTimers(); });

describe('local backdrop sampling requests', () => {
  it('commits a sampled color once when its page and revision still match', async () => {
    const result = vi.fn();
    const settled = vi.fn();
    const sample = vi.fn().mockResolvedValue('#824f44');
    requestBackdropTint({ key: 'cover-title', sample, isCurrent: () => true }, result, settled);

    await vi.waitFor(() => expect(result).toHaveBeenCalledExactlyOnceWith('#824f44'));
    expect(sample).toHaveBeenCalledOnce();
    expect(settled).toHaveBeenCalledOnce();
  });

  it('ignores an old sample after cancellation or a newer selection', async () => {
    const previous = deferredTint();
    const oldSample = vi.fn<(signal: AbortSignal) => Promise<string>>(() => previous.promise);
    const result = vi.fn();
    const oldSettled = vi.fn();
    const cancel = requestBackdropTint({ key: 'cover-author', sample: oldSample, isCurrent: () => true }, result, oldSettled);
    await vi.waitFor(() => expect(oldSample).toHaveBeenCalledOnce());
    cancel();

    requestBackdropTint({ key: 'cover-title', sample: async () => '#d8b895', isCurrent: () => true }, result, vi.fn());
    previous.resolve('#bc7b5c');
    await vi.waitFor(() => expect(result).toHaveBeenCalledExactlyOnceWith('#d8b895'));
    expect(oldSample.mock.calls[0][0].aborted).toBe(true);
    expect(oldSettled).not.toHaveBeenCalled();
  });

  it('does not apply a tint if the live revision becomes stale before the response', async () => {
    const pending = deferredTint();
    const result = vi.fn();
    const settled = vi.fn();
    let current = true;
    requestBackdropTint({ key: 'body-1', sample: () => pending.promise, isCurrent: () => current }, result, settled);
    current = false;
    pending.resolve('#55483f');

    await vi.waitFor(() => expect(settled).toHaveBeenCalledOnce());
    expect(result).not.toHaveBeenCalled();
  });

  it('falls back once when local sampling fails or exceeds its deadline', async () => {
    vi.useFakeTimers();
    const failed = vi.fn();
    requestBackdropTint({ key: 'body-1', sample: async () => { throw new Error('decode failed'); }, isCurrent: () => true }, failed, vi.fn());
    await vi.advanceTimersByTimeAsync(0);
    expect(failed).toHaveBeenCalledExactlyOnceWith(undefined);

    const pending = deferredTint();
    const sample = vi.fn<(signal: AbortSignal) => Promise<string>>(() => pending.promise);
    const result = vi.fn();
    const settled = vi.fn();
    requestBackdropTint({ key: 'body-2', sample, isCurrent: () => true }, result, settled);
    await vi.advanceTimersByTimeAsync(1500);
    expect(result).toHaveBeenCalledExactlyOnceWith(undefined);
    expect(sample.mock.calls[0][0].aborted).toBe(true);
    pending.resolve('#b7805c');
    await vi.advanceTimersByTimeAsync(0);
    expect(result).toHaveBeenCalledOnce();
    expect(settled).toHaveBeenCalledOnce();
  });
});
