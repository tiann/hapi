import { expect, it, vi } from 'vitest';
import { createRootEnd } from './archive';
import type { SharedCodexRoot } from './root';

function fixture() {
    const request = vi.fn();
    const root = { threadId: 'root', client: { request } } as unknown as SharedCodexRoot;
    const roots = new Map([[root.threadId, root]]);
    const finalize = vi.fn(async (_root: SharedCodexRoot) => {});
    return { root, roots, request, finalize, end: createRootEnd(roots, new WeakSet(), finalize) };
}

it('keeps a native archive confirmation that arrives during a failed retry', async () => {
    const { root, roots, request, finalize, end } = fixture();
    request.mockRejectedValueOnce(new Error('timeout')).mockResolvedValueOnce({ data: [] });
    await expect(end(root)).rejects.toThrow('timeout');
    expect(roots.get('root')).toBe(root);

    const retry = Promise.withResolvers<void>();
    request.mockReturnValueOnce(retry.promise);
    const result = end(root);
    await end(root, false);
    // No need to wait for the stalled request once the root is confirmed.
    await result;
    retry.reject(new Error('no rollout found'));
    expect(roots.size).toBe(0);
    expect(finalize).toHaveBeenCalledExactlyOnceWith(root);
    expect(request).toHaveBeenCalledTimes(3);
});

it('recovers a missed notification only with an exact archived thread match', async () => {
    const { root, roots, request, finalize, end } = fixture();
    request.mockRejectedValueOnce(new Error('no rollout found')).mockResolvedValueOnce({ data: [{ id: 'root' }] });
    await end(root);
    expect(request).toHaveBeenLastCalledWith('thread/list', {
        archived: true, includedThreadIds: ['root'], modelProviders: [], limit: 1,
        sourceKinds: expect.arrayContaining(['appServer'])
    }, 5_000);
    expect(roots.size).toBe(0);
    expect(finalize).toHaveBeenCalledExactlyOnceWith(root);
});

it('retains the root on unrelated or unavailable evidence and allows a later retry', async () => {
    const { root, roots, request, finalize, end } = fixture();
    const failure = new Error('no rollout found');
    request.mockRejectedValueOnce(failure).mockResolvedValueOnce({ data: [{ id: 'other' }] })
        .mockRejectedValueOnce(failure).mockRejectedValueOnce(new Error('offline'));
    await expect(end(root)).rejects.toBe(failure);
    await expect(end(root)).rejects.toBe(failure);
    expect(roots.get('root')).toBe(root);
    expect(finalize).not.toHaveBeenCalled();
    request.mockResolvedValueOnce({});
    await end(root);
    await end(root, false);
    expect(finalize).toHaveBeenCalledTimes(1);
    expect(request).toHaveBeenCalledTimes(5);
});

it('shares the outcome of concurrent requests and accepts confirmation during the probe', async () => {
    const { root, request, finalize, end } = fixture();
    const probe = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    request.mockRejectedValueOnce(new Error('timeout')).mockImplementationOnce(() => {
        started.resolve();
        return probe.promise;
    });
    const first = end(root);
    const second = end(root);
    await started.promise;
    await end(root, false);
    await Promise.all([first, second]);
    probe.reject(new Error('offline'));
    expect(finalize).toHaveBeenCalledTimes(1);
    expect(request).toHaveBeenCalledTimes(2);
});

it('retries failed persistence without issuing another native archive', async () => {
    const { root, roots, request, finalize, end } = fixture();
    request.mockResolvedValueOnce({});
    finalize.mockRejectedValueOnce(new Error('write failed'));
    await expect(end(root)).rejects.toThrow('write failed');
    expect(roots.get('root')).toBe(root);
    await end(root);
    expect(request).toHaveBeenCalledTimes(1);
    expect(finalize).toHaveBeenCalledTimes(2);
    expect(roots.size).toBe(0);
});
