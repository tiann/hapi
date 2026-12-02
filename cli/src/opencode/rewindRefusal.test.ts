import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { OpenCodeRewindReport } from '@hapi/protocol/apiTypes';
import type { OpenCodeRewindOperation } from '@hapi/protocol/schemas';
import { refuseReservedOpenCodeRewind } from './rewind';

const reserved: OpenCodeRewindOperation = {
    operationId: 'operation',
    nativeSessionId: 'native',
    workerId: 'worker',
    requestedLocalId: 'local2',
    nativeMessageId: 'u2',
    cutoffSeq: 3,
    sourceEpoch: 0,
    sourceMaxSeq: 4,
    reservationVersion: 2,
    sourceTranscriptHash: 'c'.repeat(64),
    workerPid: 4242,
    workerStartMarker: 'worker-start',
    phase: 'reserved'
};

function fixture(opts?: { initial?: OpenCodeRewindOperation; rewindAdvertised?: boolean }) {
    let current: OpenCodeRewindOperation | undefined = opts && 'initial' in opts ? opts.initial : reserved;
    let rewindAdvertised = opts?.rewindAdvertised ?? false;
    const rejected: OpenCodeRewindReport[] = [];
    const readRewindMetadata = vi.fn(async (): Promise<{
        metadata: {
            opencodeRewind?: OpenCodeRewindOperation;
            capabilities?: { conversationHistory?: { rewindToMessage?: boolean } };
        };
    } | null> => ({
        metadata: {
            opencodeRewind: current,
            ...(rewindAdvertised ? { capabilities: { conversationHistory: { rewindToMessage: true } } } : {})
        }
    }));
    const reportOpenCodeRewind = vi.fn(async (report: OpenCodeRewindReport): Promise<OpenCodeRewindOperation> => {
        if (report.phase !== 'rejected') throw new Error(`Unexpected rewind report: ${report.phase}`);
        rejected.push(report);
        current = { ...report.operation, phase: 'rejected' };
        return current;
    });
    return {
        client: { readRewindMetadata, reportOpenCodeRewind },
        readRewindMetadata,
        reportOpenCodeRewind,
        rejected,
        setCurrent(operation: OpenCodeRewindOperation | undefined) { current = operation; },
        setRewindAdvertised(advertised: boolean) { rewindAdvertised = advertised; }
    };
}

describe('fenced OpenCode rewind refusal', () => {
    beforeEach(() => { vi.useFakeTimers(); });
    afterEach(() => { vi.useRealTimers(); });

    it('retries a transient metadata read failure and stops after one rejection', async () => {
        const f = fixture();
        f.readRewindMetadata.mockResolvedValueOnce(null);
        const exit = new AbortController();

        const pending = refuseReservedOpenCodeRewind(f.client, exit.signal);
        await vi.advanceTimersByTimeAsync(0);
        expect(f.readRewindMetadata).toHaveBeenCalledTimes(1);
        await vi.advanceTimersByTimeAsync(999);
        expect(f.reportOpenCodeRewind).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        await pending;

        expect(f.readRewindMetadata).toHaveBeenCalledTimes(2);
        expect(f.rejected).toHaveLength(1);
        expect(f.rejected[0]).toMatchObject({ operation: reserved, phase: 'rejected' });
        await vi.advanceTimersByTimeAsync(60_000);
        expect(f.readRewindMetadata).toHaveBeenCalledTimes(2);
    });

    it('retries a failed rejection report and stops after one accepted rejection', async () => {
        const f = fixture();
        f.reportOpenCodeRewind.mockRejectedValueOnce(new Error('report unavailable'));
        const exit = new AbortController();

        const pending = refuseReservedOpenCodeRewind(f.client, exit.signal);
        await vi.advanceTimersByTimeAsync(0);
        expect(f.reportOpenCodeRewind).toHaveBeenCalledTimes(1);
        await vi.advanceTimersByTimeAsync(1_000);
        await pending;

        expect(f.readRewindMetadata).toHaveBeenCalledTimes(2);
        expect(f.reportOpenCodeRewind).toHaveBeenCalledTimes(2);
        expect(f.rejected).toHaveLength(1);
        await vi.advanceTimersByTimeAsync(60_000);
        expect(f.reportOpenCodeRewind).toHaveBeenCalledTimes(2);
    });

    it('stops without reporting when a different operation supersedes the reservation', async () => {
        const f = fixture();
        f.reportOpenCodeRewind.mockRejectedValueOnce(new Error('report unavailable'));
        const exit = new AbortController();

        const pending = refuseReservedOpenCodeRewind(f.client, exit.signal);
        await vi.advanceTimersByTimeAsync(0);
        f.setCurrent({ ...reserved, operationId: 'replacement', reservationVersion: 3 });
        await vi.advanceTimersByTimeAsync(1_000);
        await pending;

        expect(f.readRewindMetadata).toHaveBeenCalledTimes(2);
        expect(f.reportOpenCodeRewind).toHaveBeenCalledTimes(1);
        expect(f.reportOpenCodeRewind).toHaveBeenCalledWith({ operation: reserved, phase: 'rejected' });
        expect(f.rejected).toHaveLength(0);
    });

    it('cancels a pending retry when the session exits', async () => {
        const f = fixture();
        f.readRewindMetadata.mockRejectedValue(new Error('metadata unavailable'));
        const exit = new AbortController();
        let settled = false;

        const pending = refuseReservedOpenCodeRewind(f.client, exit.signal);
        void pending.then(() => { settled = true; });
        await vi.advanceTimersByTimeAsync(0);
        expect(settled).toBe(false);

        exit.abort();
        await pending;
        await vi.advanceTimersByTimeAsync(60_000);
        expect(f.readRewindMetadata).toHaveBeenCalledTimes(1);
        expect(f.reportOpenCodeRewind).not.toHaveBeenCalled();
        expect(vi.getTimerCount()).toBe(0);
    });

    it('keeps checking until hub confirms capability withdrawal and rejects a reservation created after the first empty snapshot', async () => {
        const f = fixture({ initial: undefined, rewindAdvertised: true });
        const exit = new AbortController();
        let settled = false;

        const pending = refuseReservedOpenCodeRewind(f.client, exit.signal).then(() => { settled = true; });
        await vi.advanceTimersByTimeAsync(0);
        expect(f.readRewindMetadata).toHaveBeenCalledTimes(1);
        expect(f.reportOpenCodeRewind).not.toHaveBeenCalled();
        expect(settled).toBe(false);

        // Hub reserves a rewind while CLI RPC delivery is unavailable, then reconnect finishes withdrawing capability.
        f.setCurrent(reserved);
        f.setRewindAdvertised(false);
        await vi.advanceTimersByTimeAsync(1_000);
        await pending;

        expect(settled).toBe(true);
        expect(f.readRewindMetadata).toHaveBeenCalledTimes(2);
        expect(f.rejected).toHaveLength(1);
        expect(f.rejected[0]).toMatchObject({ operation: reserved, phase: 'rejected' });
        await vi.advanceTimersByTimeAsync(60_000);
        expect(f.readRewindMetadata).toHaveBeenCalledTimes(2);
        expect(vi.getTimerCount()).toBe(0);
    });

    it('rechecks metadata after withdrawal when an earlier reservation was rejected before withdrawal landed', async () => {
        const f = fixture({ initial: reserved, rewindAdvertised: true });
        const exit = new AbortController();
        let settled = false;

        const pending = refuseReservedOpenCodeRewind(f.client, exit.signal).then(() => { settled = true; });
        await vi.advanceTimersByTimeAsync(0);
        expect(f.rejected).toHaveLength(1);
        expect(settled).toBe(false);

        const second: OpenCodeRewindOperation = { ...reserved, operationId: 'operation-2', reservationVersion: 3 };
        f.setCurrent(second);
        f.setRewindAdvertised(false);
        await vi.advanceTimersByTimeAsync(1_000);
        await pending;

        expect(settled).toBe(true);
        expect(f.readRewindMetadata).toHaveBeenCalledTimes(2);
        expect(f.rejected).toHaveLength(2);
        expect(f.rejected[1]).toMatchObject({ operation: second, phase: 'rejected' });
        expect(vi.getTimerCount()).toBe(0);
    });
});
