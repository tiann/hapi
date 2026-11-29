import { describe, it, expect } from 'vitest';
import { MessageQueue2 } from './MessageQueue2';
import { hashObject } from './deterministicJson';

describe('MessageQueue2', () => {
    it('should create a queue', () => {
        const queue = new MessageQueue2<string>(mode => mode);
        expect(queue.size()).toBe(0);
        expect(queue.isClosed()).toBe(false);
    });

    it('keeps the closed generation signal aborted when the queue resets', () => {
        const queue = new MessageQueue2<string>(mode => mode);
        const previous = queue.closeSignal;
        queue.close();
        queue.reset();
        expect(previous.aborted).toBe(true);
        expect(queue.closeSignal.aborted).toBe(false);
        expect(queue.isClosed()).toBe(false);
    });

    it('answers in-flight for a dequeued-but-uncommitted localId so a Cancel holds the row busy instead of double-delivering', async () => {
        // Round-7 cross-review §3.1 sequence A: with the ACK deferred to the
        // dispatch commit, a Cancel landing inside the dequeue→commit window
        // used to answer false ('not-found'), which pushed the hub row to
        // indeterminate and let a Retry re-emit the message → delivered twice.
        const queue = new MessageQueue2<string>(mode => mode);
        const consumed: string[][] = [];
        queue.onBatchConsumed = (ids) => { consumed.push([...ids]); };
        queue.push('M', 'local', 'L');
        const batch = await queue.waitForDeferredBatch();
        expect(batch?.items.map(item => item.localId)).toEqual(['L']);
        expect(consumed).toEqual([]);
        // Cancel inside the window: the row is neither queued nor reserved.
        expect(queue.cancelByLocalId('L')).toBe('in-flight');
        // The commit lands after the cancel attempt: the message is delivered
        // exactly once, the hub row goes invoked, and the in-flight mark is
        // cleared immediately even while the queue stays idle.
        expect(queue.markBatchSent(batch!)).toBe(true);
        queue.commitBatch(batch!);
        expect(consumed).toEqual([['L']]);
        expect(queue.cancelByLocalId('L')).toBe(false);
        // A retry re-emit with the same localId must still be cancellable —
        // both while queued and when reserved via takeByLocalId.
        queue.push('M again', 'local', 'L');
        expect(queue.cancelByLocalId('L')).toBe(true);
        expect(queue.size()).toBe(0);
        queue.push('M reserved', 'local', 'L');
        expect(queue.takeByLocalId('L')).not.toBeNull();
        expect(queue.cancelByLocalId('L')).toBe(true);
        expect(queue.size()).toBe(0);
    });

    it('keeps answering in-flight for repeated cancels while the batch is still uncommitted', async () => {
        // Round-7 cross-review §3.1 sequence B: a second Cancel on the
        // indeterminate row must not read 'not-found' (the hub would delete
        // the row while the CLI still dispatches it — delivered after an
        // explicit cancel). Until the commit settles, the answer stays
        // 'in-flight'.
        const queue = new MessageQueue2<string>(mode => mode);
        queue.push('M', 'local', 'L');
        await queue.waitForDeferredBatch();
        expect(queue.cancelByLocalId('L')).toBe('in-flight');
        expect(queue.cancelByLocalId('L')).toBe('in-flight');
        // Terminal hygiene: resetting the queue clears the in-flight marks.
        queue.reset();
        expect(queue.cancelByLocalId('L')).toBe(false);
    });

    it('clears in-flight tracking when a deferred batch is dropped via releaseBatch', async () => {
        const queue = new MessageQueue2<string>(mode => mode);
        const consumed: string[][] = [];
        queue.onBatchConsumed = (ids) => { consumed.push([...ids]); };
        queue.push('M', 'local', 'L');
        const batch = await queue.waitForDeferredBatch();
        expect(queue.cancelByLocalId('L')).toBe('in-flight');

        queue.releaseBatch(batch!);
        expect(consumed).toEqual([]);
        expect(queue.cancelByLocalId('L')).toBe(false);

        queue.push('M retry', 'local', 'L');
        expect(queue.takeByLocalId('L')).not.toBeNull();
        expect(queue.cancelByLocalId('L')).toBe(true);
    });

    it('acknowledges a row only after proven delivery, returns a failed write, and holds an undecidable one uncertain', async () => {
        const queue = new MessageQueue2<string>(mode => mode);
        const consumed: string[][] = [];
        queue.onBatchConsumed = ids => { consumed.push([...ids]); };

        // A write that fails before any byte is accepted returns the row to
        // the queue head, still linked to its hub row and never acknowledged.
        queue.push('failed', 'local', 'failed');
        const failed = await queue.waitForDeferredBatch();
        expect(failed?.items[0]?.delivery).toBe('claimed');
        expect(queue.beginBatchDispatch(failed!)).toBe(true);
        expect(failed?.items[0]?.delivery).toBe('dispatching');
        // The Hub ack is unreachable until delivery is proven.
        expect(queue.commitBatch(failed!)).toBe(false);
        expect(queue.returnBatch(failed!)).toBe(true);
        expect(consumed).toEqual([]);
        expect(queue.pendingLocalIds()).toEqual(['failed']);

        // The returned row is queued again and must re-prove delivery.
        const retry = await queue.waitForDeferredBatch();
        expect(retry?.items[0]?.delivery).toBe('claimed');
        expect(queue.beginBatchDispatch(retry!)).toBe(true);
        expect(queue.markBatchSent(retry!)).toBe(true);
        expect(retry?.items[0]?.delivery).toBe('sent');
        expect(queue.commitBatch(retry!)).toBe(true);
        expect(consumed).toEqual([['failed']]);

        // An undecidable write is held uncertain: never acknowledged, never
        // requeued, and a later explicit cancel is the user's resolution.
        queue.push('unknown', 'local', 'unknown');
        const unknown = await queue.waitForDeferredBatch();
        expect(queue.beginBatchDispatch(unknown!)).toBe(true);
        expect(queue.markBatchUncertain(unknown!)).toBe(true);
        expect(unknown?.items[0]?.delivery).toBe('uncertain');
        expect(queue.commitBatch(unknown!)).toBe(false);
        expect(queue.returnBatch(unknown!)).toBe(false);
        expect(consumed).toEqual([['failed']]);
        expect(queue.cancelByLocalId('unknown')).toBe(true);
    });

    it('never marks non-deferred waitForMessagesAndGetAsString batches as in-flight (opencode, claude, agy)', async () => {
        const queueWithAck = new MessageQueue2<string>(mode => mode);
        const consumed: string[][] = [];
        queueWithAck.onBatchConsumed = (ids) => { consumed.push([...ids]); };
        queueWithAck.push('M1', 'local', 'L1');
        await queueWithAck.waitForMessagesAndGetAsString();
        expect(consumed).toEqual([['L1']]);
        expect(queueWithAck.cancelByLocalId('L1')).toBe(false);

        const queueWithoutAck = new MessageQueue2<string>(mode => mode);
        queueWithoutAck.push('M2', 'local', 'L2');
        await queueWithoutAck.waitForMessagesAndGetAsString();
        expect(queueWithoutAck.cancelByLocalId('L2')).toBe(false);
    });

    it('unshiftBatch restores a dequeued batch in original order with localIds intact and no extra ACK', async () => {
        const queue = new MessageQueue2<string>(mode => mode);
        const consumed: string[][] = [];
        queue.onBatchConsumed = ids => { consumed.push(ids); };
        queue.push('a', 'local', 'id-a');
        queue.push('b', 'local', 'id-b');
        const batch = await queue.waitForMessagesAndGetAsString();
        expect(batch?.items.map(item => item.localId)).toEqual(['id-a', 'id-b']);
        expect(queue.size()).toBe(0);
        queue.unshiftBatch(batch!);
        expect(queue.pendingLocalIds()).toEqual(['id-a', 'id-b']);
        const again = await queue.waitForMessagesAndGetAsString();
        expect(again?.message).toBe('a\nb');
        expect(again?.items.map(item => item.localId)).toEqual(['id-a', 'id-b']);
        // One ACK per collection: the unshift itself fired none.
        expect(consumed).toEqual([['id-a', 'id-b'], ['id-a', 'id-b']]);
    });

    it('unshiftBatch preserves internal provenance for non-isolated batches', async () => {
        const queue = new MessageQueue2<string>(mode => mode);
        const internal = { kind: 'control' } as const;
        // A non-isolated batch that carries an internal item (the shape the
        // launchers' requeue helpers hand back): the unshift branch must keep
        // the provenance or hasPendingNonBridgeTurn miscounts the row.
        queue.unshiftBatch({
            mode: 'local',
            isolate: false,
            items: [{ message: 'ctrl', localId: 'id-c', internal }]
        });
        const again = await queue.waitForMessagesAndGetAsString();
        expect(again?.items[0]?.internal).toEqual(internal);
    });

    it('should push and retrieve messages with same mode', async () => {
        const queue = new MessageQueue2<string>(mode => mode);
        
        queue.push('message1', 'local');
        queue.push('message2', 'local');
        queue.push('message3', 'local');
        
        const result = await queue.waitForMessagesAndGetAsString();
        expect(result).not.toBeNull();
        expect(result?.message).toBe('message1\nmessage2\nmessage3');
        expect(result?.mode).toBe('local');
        expect(queue.size()).toBe(0);
    });

    it('should return only messages with same mode and keep others', async () => {
        const queue = new MessageQueue2<string>(mode => mode);
        
        queue.push('local1', 'local');
        queue.push('local2', 'local');
        queue.push('remote1', 'remote');
        queue.push('remote2', 'remote');
        
        // First call should return local messages
        const result1 = await queue.waitForMessagesAndGetAsString();
        expect(result1).not.toBeNull();
        expect(result1?.message).toBe('local1\nlocal2');
        expect(result1?.mode).toBe('local');
        expect(queue.size()).toBe(2); // remote messages still in queue
        
        // Second call should return remote messages
        const result2 = await queue.waitForMessagesAndGetAsString();
        expect(result2).not.toBeNull();
        expect(result2?.message).toBe('remote1\nremote2');
        expect(result2?.mode).toBe('remote');
        expect(queue.size()).toBe(0);
    });

    it('should handle complex mode objects', async () => {
        interface Mode {
            type: string;
            context?: string;
        }
        
        const queue = new MessageQueue2<Mode>(
            mode => `${mode.type}-${mode.context || 'default'}`
        );
        
        queue.push('message1', { type: 'local' });
        queue.push('message2', { type: 'local' });
        queue.push('message3', { type: 'local', context: 'test' });
        
        // First batch - same mode hash
        const result1 = await queue.waitForMessagesAndGetAsString();
        expect(result1).not.toBeNull();
        expect(result1?.message).toBe('message1\nmessage2');
        expect(result1?.mode).toEqual({ type: 'local' });
        
        // Second batch - different context
        const result2 = await queue.waitForMessagesAndGetAsString();
        expect(result2).not.toBeNull();
        expect(result2?.message).toBe('message3');
        expect(result2?.mode).toEqual({ type: 'local', context: 'test' });
    });

    it('should wait for messages when queue is empty', async () => {
        const queue = new MessageQueue2<string>(mode => mode);
        
        // Start waiting
        const waitPromise = queue.waitForMessagesAndGetAsString();
        
        // Push messages while waiting
        setTimeout(() => {
            queue.push('delayed1', 'local');
            queue.push('delayed2', 'local');
        }, 10);
        
        const result = await waitPromise;
        expect(result).not.toBeNull();
        expect(result?.message).toBe('delayed1\ndelayed2');
        expect(result?.mode).toBe('local');
    });

    it('should return null when waiting and queue closes', async () => {
        const queue = new MessageQueue2<string>(mode => mode);
        
        // Start waiting
        const waitPromise = queue.waitForMessagesAndGetAsString();
        
        // Close queue
        setTimeout(() => {
            queue.close();
        }, 10);
        
        const result = await waitPromise;
        expect(result).toBeNull();
    });

    it('should handle abort signal', async () => {
        const queue = new MessageQueue2<string>(mode => mode);
        const abortController = new AbortController();
        
        // Start waiting
        const waitPromise = queue.waitForMessagesAndGetAsString(abortController.signal);
        
        // Abort
        setTimeout(() => {
            abortController.abort();
        }, 10);
        
        const result = await waitPromise;
        expect(result).toBeNull();
    });

    it('should return null immediately if abort signal is already aborted', async () => {
        const queue = new MessageQueue2<string>(mode => mode);
        const abortController = new AbortController();
        
        // Abort before calling
        abortController.abort();
        
        const result = await queue.waitForMessagesAndGetAsString(abortController.signal);
        expect(result).toBeNull();
    });

    it('should handle abort signal with existing messages', async () => {
        const queue = new MessageQueue2<string>(mode => mode);
        const abortController = new AbortController();

        // Add messages
        queue.push('message1', 'local');

        // Should return messages even with abort signal
        const result = await queue.waitForMessagesAndGetAsString(abortController.signal);
        expect(result).not.toBeNull();
        expect(result?.message).toBe('message1');
    });

    it('does not collect or ACK pending messages when the signal is already aborted', async () => {
        const queue = new MessageQueue2<string>(mode => mode);
        const consumed: string[][] = [];
        queue.onBatchConsumed = (ids) => { consumed.push([...ids]); };
        queue.push('message1', 'local', 'id1');
        queue.push('message2', 'local', 'id2');

        const abortController = new AbortController();
        abortController.abort();

        const result = await queue.waitForMessagesAndGetAsString(abortController.signal);
        expect(result).toBeNull();
        expect(consumed).toEqual([]);
        expect(queue.pendingLocalIds()).toEqual(['id1', 'id2']);
    });

    it.each(['pending', 'awakened'] as const)('preserves internal control identity across an aborted %s drain', async (state) => {
        const queue = new MessageQueue2<string>(mode => mode);
        const consumed: string[][] = [];
        queue.onBatchConsumed = ids => { consumed.push([...ids]); };
        const controller = new AbortController();
        const waiting = state === 'awakened'
            ? queue.waitForMessagesAndGetAsString(controller.signal)
            : undefined;
        queue.pushIsolated('/auto on', 'remote', undefined, { internal: { kind: 'control' } });
        queue.push('follow-up', 'remote', 'original-user');
        controller.abort();

        expect(await (waiting ?? queue.waitForMessagesAndGetAsString(controller.signal))).toBeNull();
        expect(queue.size()).toBe(2);
        expect(consumed).toEqual([]);
        const control = await queue.waitForMessagesAndGetAsString(new AbortController().signal);
        expect(control?.items).toEqual([{ message: '/auto on', localId: undefined, internal: { kind: 'control' } }]);
        expect(control?.isolate).toBe(true);
        expect(consumed).toEqual([]);
        const user = await queue.waitForMessagesAndGetAsString();
        expect(user?.items).toEqual([{ message: 'follow-up', localId: 'original-user', internal: undefined }]);
        expect(consumed).toEqual([['original-user']]);
        expect(queue.size()).toBe(0);
    });

    it('does not collect an idle-waited message that arrives while the signal is aborted; a fresh signal collects it exactly once', async () => {
        const queue = new MessageQueue2<string>(mode => mode);
        const consumed: string[][] = [];
        queue.onBatchConsumed = (ids) => { consumed.push([...ids]); };

        const abortController = new AbortController();
        const pending = queue.waitForMessagesAndGetAsString(abortController.signal);

        // Abort, then a message arrives during teardown — must NOT be collected.
        abortController.abort();
        queue.push('message1', 'local', 'id1');

        const result = await pending;
        expect(result).toBeNull();
        expect(consumed).toEqual([]);
        expect(queue.pendingLocalIds()).toEqual(['id1']);

        // After teardown, a fresh (non-aborted) signal collects the same
        // message exactly once.
        const fresh = new AbortController();
        const second = await queue.waitForMessagesAndGetAsString(fresh.signal);
        expect(second?.message).toBe('message1');
        expect(consumed).toEqual([['id1']]);
        expect(queue.size()).toBe(0);
    });

    it('does not collect when the idle waiter wakes true and the signal aborts before the continuation', async () => {
        const queue = new MessageQueue2<string>(mode => mode);
        const consumed: string[][] = [];
        queue.onBatchConsumed = (ids) => { consumed.push([...ids]); };

        const abortController = new AbortController();
        const pending = queue.waitForMessagesAndGetAsString(abortController.signal);

        // Wake the waiter with a message, then synchronously abort so the
        // post-await continuation must NOT collectBatch / ACK.
        queue.push('message1', 'local', 'id1');
        abortController.abort();

        const result = await pending;
        expect(result).toBeNull();
        expect(consumed).toEqual([]);
        expect(queue.pendingLocalIds()).toEqual(['id1']);

        const fresh = new AbortController();
        const second = await queue.waitForMessagesAndGetAsString(fresh.signal);
        expect(second?.message).toBe('message1');
        expect(consumed).toEqual([['id1']]);
        expect(queue.size()).toBe(0);
    });

    it('should throw when pushing to closed queue', () => {
        const queue = new MessageQueue2<string>(mode => mode);
        queue.close();
        
        expect(() => queue.push('message', 'local')).toThrow('Cannot push to closed queue');
    });

    it('should handle multiple waiting and pushing cycles', async () => {
        const queue = new MessageQueue2<string>(mode => mode);
        
        // First cycle
        queue.push('cycle1', 'mode1');
        const result1 = await queue.waitForMessagesAndGetAsString();
        expect(result1?.message).toBe('cycle1');
        expect(result1?.mode).toBe('mode1');
        
        // Second cycle with waiting
        const waitPromise = queue.waitForMessagesAndGetAsString();
        queue.push('cycle2', 'mode2');
        const result2 = await waitPromise;
        expect(result2?.message).toBe('cycle2');
        expect(result2?.mode).toBe('mode2');
        
        // Third cycle
        queue.push('cycle3-1', 'mode3');
        queue.push('cycle3-2', 'mode3');
        const result3 = await queue.waitForMessagesAndGetAsString();
        expect(result3?.message).toBe('cycle3-1\ncycle3-2');
        expect(result3?.mode).toBe('mode3');
    });

    it('should batch messages with enhanced mode hashing', async () => {
        
        interface EnhancedMode {
            permissionMode: string;
            model?: string;
            fallbackModel?: string;
            customSystemPrompt?: string;
            appendSystemPrompt?: string;
            allowedTools?: string[];
            disallowedTools?: string[];
        }
        
        const queue = new MessageQueue2<EnhancedMode>(mode => hashObject(mode));
        
        // Push messages with different enhanced mode combinations
        queue.push('message1', { permissionMode: 'default', model: 'sonnet' });
        queue.push('message2', { permissionMode: 'default', model: 'sonnet' }); // Same as message1
        queue.push('message3', { permissionMode: 'default', model: 'haiku' }); // Different model
        queue.push('message4', { permissionMode: 'default', fallbackModel: 'opus' }); // Different fallback model
        queue.push('message5', { permissionMode: 'default', customSystemPrompt: 'You are a helpful assistant' }); // Different system prompt
        queue.push('message6', { permissionMode: 'default', appendSystemPrompt: 'Be concise' }); // Different append prompt
        queue.push('message7', { permissionMode: 'default', allowedTools: ['Read', 'Write'] }); // Different allowed tools
        queue.push('message8', { permissionMode: 'default', disallowedTools: ['Bash'] }); // Different disallowed tools
        
        // First batch - same permission mode and model
        const result1 = await queue.waitForMessagesAndGetAsString();
        expect(result1).not.toBeNull();
        expect(result1?.message).toBe('message1\nmessage2');
        expect(result1?.mode).toEqual({ permissionMode: 'default', model: 'sonnet' });
        expect(queue.size()).toBe(6); // remaining messages in queue
        
        // Second batch - same permission mode, different model
        const result2 = await queue.waitForMessagesAndGetAsString();
        expect(result2).not.toBeNull();
        expect(result2?.message).toBe('message3');
        expect(result2?.mode).toEqual({ permissionMode: 'default', model: 'haiku' });
        expect(queue.size()).toBe(5); // remaining messages
        
        // Third batch - same permission mode, fallback model
        const result3 = await queue.waitForMessagesAndGetAsString();
        expect(result3).not.toBeNull();
        expect(result3?.message).toBe('message4');
        expect(result3?.mode).toEqual({ permissionMode: 'default', fallbackModel: 'opus' });
        expect(queue.size()).toBe(4); // remaining messages
        
        // Fourth batch - same permission mode, custom system prompt
        const result4 = await queue.waitForMessagesAndGetAsString();
        expect(result4).not.toBeNull();
        expect(result4?.message).toBe('message5');
        expect(result4?.mode).toEqual({ permissionMode: 'default', customSystemPrompt: 'You are a helpful assistant' });
        expect(queue.size()).toBe(3); // remaining messages
        
        // Fifth batch - same permission mode, append system prompt
        const result5 = await queue.waitForMessagesAndGetAsString();
        expect(result5).not.toBeNull();
        expect(result5?.message).toBe('message6');
        expect(result5?.mode).toEqual({ permissionMode: 'default', appendSystemPrompt: 'Be concise' });
        expect(queue.size()).toBe(2); // remaining messages
        
        // Sixth batch - same permission mode, allowed tools
        const result6 = await queue.waitForMessagesAndGetAsString();
        expect(result6).not.toBeNull();
        expect(result6?.message).toBe('message7');
        expect(result6?.mode).toEqual({ permissionMode: 'default', allowedTools: ['Read', 'Write'] });
        expect(queue.size()).toBe(1); // one message left
        
        // Seventh batch - same permission mode, disallowed tools
        const result7 = await queue.waitForMessagesAndGetAsString();
        expect(result7).not.toBeNull();
        expect(result7?.message).toBe('message8');
        expect(result7?.mode).toEqual({ permissionMode: 'default', disallowedTools: ['Bash'] });
        expect(queue.size()).toBe(0);
    });

    it('should handle null reset values properly', async () => {
        
        interface EnhancedMode {
            permissionMode: string;
            model?: string;
            customSystemPrompt?: string;
            allowedTools?: string[];
            disallowedTools?: string[];
        }
        
        const queue = new MessageQueue2<EnhancedMode>(mode => hashObject(mode));
        
        // Push messages with null reset behavior
        queue.push('message1', { permissionMode: 'default', model: 'sonnet' });
        queue.push('message2', { permissionMode: 'default', model: undefined }); // Reset
        queue.push('message3', { permissionMode: 'default', customSystemPrompt: 'You are helpful' });
        queue.push('message4', { permissionMode: 'default', customSystemPrompt: undefined }); // Reset
        queue.push('message5', { permissionMode: 'default', allowedTools: ['Read', 'Write'] });
        queue.push('message6', { permissionMode: 'default', allowedTools: undefined }); // Reset
        queue.push('message7', { permissionMode: 'default', disallowedTools: ['Bash'] });
        queue.push('message8', { permissionMode: 'default', disallowedTools: undefined }); // Reset
        
        // First batch - model set
        const result1 = await queue.waitForMessagesAndGetAsString();
        expect(result1).not.toBeNull();
        expect(result1?.message).toBe('message1');
        expect(result1?.mode).toEqual({ permissionMode: 'default', model: 'sonnet' });
        
        // Second batch - model reset (undefined)
        const result2 = await queue.waitForMessagesAndGetAsString();
        expect(result2).not.toBeNull();
        expect(result2?.message).toBe('message2');
        expect(result2?.mode).toEqual({ permissionMode: 'default' }); // No model field
        
        // Third batch - custom system prompt set
        const result3 = await queue.waitForMessagesAndGetAsString();
        expect(result3).not.toBeNull();
        expect(result3?.message).toBe('message3');
        expect(result3?.mode).toEqual({ permissionMode: 'default', customSystemPrompt: 'You are helpful' });
        
        // Fourth batch - custom system prompt reset (undefined)
        const result4 = await queue.waitForMessagesAndGetAsString();
        expect(result4).not.toBeNull();
        expect(result4?.message).toBe('message4');
        expect(result4?.mode).toEqual({ permissionMode: 'default' }); // No customSystemPrompt field
        
        // Fifth batch - allowed tools set
        const result5 = await queue.waitForMessagesAndGetAsString();
        expect(result5).not.toBeNull();
        expect(result5?.message).toBe('message5');
        expect(result5?.mode).toEqual({ permissionMode: 'default', allowedTools: ['Read', 'Write'] });
        
        // Sixth batch - allowed tools reset (undefined)
        const result6 = await queue.waitForMessagesAndGetAsString();
        expect(result6).not.toBeNull();
        expect(result6?.message).toBe('message6');
        expect(result6?.mode).toEqual({ permissionMode: 'default' }); // No allowedTools field
        
        // Seventh batch - disallowed tools set
        const result7 = await queue.waitForMessagesAndGetAsString();
        expect(result7).not.toBeNull();
        expect(result7?.message).toBe('message7');
        expect(result7?.mode).toEqual({ permissionMode: 'default', disallowedTools: ['Bash'] });
        
        // Eighth batch - disallowed tools reset (undefined)
        const result8 = await queue.waitForMessagesAndGetAsString();
        expect(result8).not.toBeNull();
        expect(result8?.message).toBe('message8');
        expect(result8?.mode).toEqual({ permissionMode: 'default' }); // No disallowedTools field
        
        expect(queue.size()).toBe(0);
    });

    it('should notify waiter immediately when message is pushed', async () => {
        const queue = new MessageQueue2<string>(mode => mode);
        
        let resolved = false;
        const waitPromise = queue.waitForMessagesAndGetAsString().then(result => {
            resolved = true;
            return result;
        });
        
        // Should not be resolved yet
        expect(resolved).toBe(false);
        
        // Push message
        queue.push('immediate', 'local');
        
        // Give a tiny bit of time for promise to resolve
        await new Promise(resolve => setTimeout(resolve, 0));
        
        expect(resolved).toBe(true);
        const result = await waitPromise;
        expect(result?.message).toBe('immediate');
    });

    it('should batch messages pushed with pushImmediate normally', async () => {
        const queue = new MessageQueue2<{ type: string }>((mode) => mode.type);
        
        // Add some regular messages
        queue.push('message1', { type: 'A' });
        queue.push('message2', { type: 'A' });
        
        // Add an immediate message (does not clear or isolate)
        queue.pushImmediate('immediate', { type: 'A' });
        
        // Add more messages after
        queue.push('message3', { type: 'A' });
        queue.push('message4', { type: 'A' });
        
        // All messages should be batched together since they have the same mode
        const batch1 = await queue.waitForMessagesAndGetAsString();
        expect(batch1?.message).toBe('message1\nmessage2\nimmediate\nmessage3\nmessage4');
        expect(batch1?.mode.type).toBe('A');
    });

    it('should preserve pending messages when pushIsolated is used', async () => {
        const queue = new MessageQueue2<{ type: string }>((mode) => mode.type);

        queue.push('message1', { type: 'A' });
        queue.push('message2', { type: 'A' });

        queue.pushIsolated('isolated', { type: 'A' });

        queue.push('message3', { type: 'A' });

        const batch1 = await queue.waitForMessagesAndGetAsString();
        expect(batch1?.message).toBe('message1\nmessage2');
        expect(batch1?.isolate).toBe(false);

        const batch2 = await queue.waitForMessagesAndGetAsString();
        expect(batch2?.message).toBe('isolated');
        expect(batch2?.isolate).toBe(true);

        const batch3 = await queue.waitForMessagesAndGetAsString();
        expect(batch3?.message).toBe('message3');
    });

    it('should isolate messages pushed with pushIsolateAndClear', async () => {
        const queue = new MessageQueue2<{ type: string }>((mode) => mode.type);
        
        // Add some regular messages
        queue.push('message1', { type: 'A' });
        queue.push('message2', { type: 'A' });
        
        // Add an isolated message that clears the queue
        queue.pushIsolateAndClear('isolated', { type: 'A' });
        
        // Add more messages after
        queue.push('message3', { type: 'A' });
        queue.push('message4', { type: 'A' });
        
        // First batch should only contain the isolated message
        const batch1 = await queue.waitForMessagesAndGetAsString();
        expect(batch1?.message).toBe('isolated');
        expect(batch1?.mode.type).toBe('A');
        
        // Second batch should contain the messages added after
        const batch2 = await queue.waitForMessagesAndGetAsString();
        expect(batch2?.message).toBe('message3\nmessage4');
        expect(batch2?.mode.type).toBe('A');
    });

    it('should stop batching when hitting isolated message', async () => {
        const queue = new MessageQueue2<{ type: string }>((mode) => mode.type);
        
        // Add regular messages
        queue.push('message1', { type: 'A' });
        queue.push('message2', { type: 'A' });
        
        // Manually add an isolated message without clearing (simulating edge case)
        queue.queue.push({
            message: 'isolated',
            mode: { type: 'A' },
            modeHash: 'A',
            isolate: true
        });
        
        // Add more regular messages
        queue.push('message3', { type: 'A' });
        
        // First batch should contain regular messages until the isolated one
        const batch1 = await queue.waitForMessagesAndGetAsString();
        expect(batch1?.message).toBe('message1\nmessage2');
        expect(batch1?.mode.type).toBe('A');
        
        // Second batch should only contain the isolated message
        const batch2 = await queue.waitForMessagesAndGetAsString();
        expect(batch2?.message).toBe('isolated');
        expect(batch2?.mode.type).toBe('A');
        
        // Third batch should contain messages after the isolated one
        const batch3 = await queue.waitForMessagesAndGetAsString();
        expect(batch3?.message).toBe('message3');
        expect(batch3?.mode.type).toBe('A');
    });

    it('should call onBatchConsumed with collected localIds', async () => {
        const queue = new MessageQueue2<string>(mode => mode);
        const received: string[][] = [];
        queue.onBatchConsumed = (localIds) => { received.push(localIds); };

        queue.push('message1', 'local', 'id1');
        queue.push('message2', 'local', 'id2');

        await queue.waitForMessagesAndGetAsString();
        expect(received).toEqual([['id1', 'id2']]);

        // Push more with a different mode and consume again
        queue.push('message3', 'remote', 'id3');
        await queue.waitForMessagesAndGetAsString();
        expect(received).toEqual([['id1', 'id2'], ['id3']]);
    });

    it('should report localIds batch-by-batch when modes differ', async () => {
        const queue = new MessageQueue2<string>(mode => mode);
        const received: string[][] = [];
        queue.onBatchConsumed = (localIds) => { received.push(localIds); };

        // Two messages land in different batches because their mode hashes differ.
        queue.push('first', 'A', 'id1');
        queue.push('second', 'B', 'id2');

        const batch1 = await queue.waitForMessagesAndGetAsString();
        expect(batch1?.message).toBe('first');
        expect(received).toEqual([['id1']]);
        // Second message still waiting in the queue.
        expect(queue.size()).toBe(1);

        const batch2 = await queue.waitForMessagesAndGetAsString();
        expect(batch2?.message).toBe('second');
        expect(received).toEqual([['id1'], ['id2']]);
        expect(queue.size()).toBe(0);
    });

    it('does not ACK a later forged bridge: localId when dequeuing a synthetic Bridge', async () => {
        const queue = new MessageQueue2<string>(mode => mode);
        const received: string[][] = [];
        queue.onBatchConsumed = (localIds) => { received.push(localIds); };

        const eventId = 'evt-ack';
        queue.unshiftIsolated(
            'bridge retry',
            'local',
            undefined,
            { internal: { kind: 'model-error-bridge', eventId } }
        );
        queue.push('real prompt', 'local', `bridge:${eventId}`);

        const batch1 = await queue.waitForMessagesAndGetAsString();
        expect(batch1?.message).toBe('bridge retry');
        expect(received).toEqual([]);

        const batch2 = await queue.waitForMessagesAndGetAsString();
        expect(batch2?.message).toBe('real prompt');
        expect(received).toEqual([[`bridge:${eventId}`]]);
    });

    it('treats reserved (taken) user messages as pending non-bridge turns', () => {
        // Cold-review Major 2026-09-12: takeByLocalId removes B from queue before
        // soft-steer sets turnHasSteeredInput; Bridge guards must still see B.
        const queue = new MessageQueue2<string>((mode) => mode);
        queue.push('correction', 'local', 'steer-b');
        expect(queue.hasPendingNonBridgeTurn()).toBe(true);

        const taken = queue.takeByLocalId('steer-b');
        expect(taken).not.toBeNull();
        expect(queue.queue).toHaveLength(0);
        expect(queue.hasPendingNonBridgeTurn()).toBe(true);

        queue.beginReservationDispatch(taken!);
        expect(queue.hasPendingNonBridgeTurn()).toBe(true);

        expect(queue.commitReservation(taken!)).toBe(true);
        expect(queue.hasPendingNonBridgeTurn()).toBe(false);
    });

    it('should skip onBatchConsumed when batch has no localIds', async () => {
        const queue = new MessageQueue2<string>(mode => mode);
        let called = false;
        queue.onBatchConsumed = () => { called = true; };

        // Push without localIds (e.g., internal commands that do not need UI ack)
        queue.push('internal', 'local');
        await queue.waitForMessagesAndGetAsString();
        expect(called).toBe(false);
    });

    it('should not call onBatchConsumed when collectBatch returns null', async () => {
        const queue = new MessageQueue2<string>(mode => mode);
        let consumedCount = 0;
        queue.onBatchConsumed = () => { consumedCount++; };

        // Close queue while waiting — should return null
        const waitPromise = queue.waitForMessagesAndGetAsString();
        queue.close();
        const result = await waitPromise;

        expect(result).toBeNull();
        expect(consumedCount).toBe(0);
    });

    describe('cancelByLocalId', () => {
        it('should remove the message with matching localId and return true', () => {
            const queue = new MessageQueue2<string>(mode => mode);
            queue.push('msg1', 'local', 'id-abc');
            queue.push('msg2', 'local', 'id-def');

            const removed = queue.cancelByLocalId('id-abc');
            expect(removed).toBe(true);
            expect(queue.size()).toBe(1);
            expect(queue.queue[0].localId).toBe('id-def');
        });

        it('should return false when localId is not found', () => {
            const queue = new MessageQueue2<string>(mode => mode);
            queue.push('msg1', 'local', 'id-abc');

            const removed = queue.cancelByLocalId('id-nonexistent');
            expect(removed).toBe(false);
            expect(queue.size()).toBe(1);
        });

        it('should return false when queue is empty', () => {
            const queue = new MessageQueue2<string>(mode => mode);
            const removed = queue.cancelByLocalId('id-abc');
            expect(removed).toBe(false);
        });

        it('should not remove a message without localId even if localId param matches empty string', () => {
            const queue = new MessageQueue2<string>(mode => mode);
            queue.push('msg-no-localid', 'local'); // no localId

            const removed = queue.cancelByLocalId('');
            expect(removed).toBe(false);
            expect(queue.size()).toBe(1);
        });

        it('should only remove the first matching localId when duplicates exist', () => {
            const queue = new MessageQueue2<string>(mode => mode);
            queue.push('msg1', 'local', 'id-dup');
            queue.push('msg2', 'local', 'id-dup');

            const removed = queue.cancelByLocalId('id-dup');
            expect(removed).toBe(true);
            expect(queue.size()).toBe(1);
            // msg2 still remains
            expect(queue.queue[0].message).toBe('msg2');
        });

        it('should not affect messages without localId when cancelling by id', () => {
            const queue = new MessageQueue2<string>(mode => mode);
            queue.push('msg-no-id', 'local');
            queue.push('msg-with-id', 'local', 'target-id');
            queue.push('msg-no-id-2', 'local');

            const removed = queue.cancelByLocalId('target-id');
            expect(removed).toBe(true);
            expect(queue.size()).toBe(2);
            expect(queue.queue[0].message).toBe('msg-no-id');
            expect(queue.queue[1].message).toBe('msg-no-id-2');
        });
    });

    it('restores a reserved item relative to surviving neighbors', async () => {
        const queue = new MessageQueue2<string>(mode => mode);
        queue.push('a', 'A', 'a');
        queue.push('b', 'B', 'b');
        queue.push('c', 'B', 'c');

        const reservation = queue.takeByLocalId('b');
        expect(reservation).not.toBeNull();
        expect(queue.cancelByLocalId('a')).toBe(true);
        expect(queue.restoreReservation(reservation!)).toBe(true);
        expect(queue.queue.map((item) => item.localId)).toEqual(['b', 'c']);
    });

    it('restores multiple reservations in FIFO order regardless of completion order', () => {
        const queue = new MessageQueue2<string>(mode => mode);
        queue.push('a', 'A', 'a');
        queue.push('b', 'A', 'b');
        queue.push('c', 'A', 'c');
        queue.push('d', 'A', 'd');
        const b = queue.takeByLocalId('b');
        const c = queue.takeByLocalId('c');
        expect(b).not.toBeNull();
        expect(c).not.toBeNull();
        expect(queue.restoreReservation(c!)).toBe(true);
        expect(queue.restoreReservation(b!)).toBe(true);
        expect(queue.queue.map((item) => item.localId)).toEqual(['a', 'b', 'c', 'd']);
    });

    it('retries an indeterminate reservation without automatic replay', () => {
        const queue = new MessageQueue2<string>(mode => mode);
        queue.push('b', 'B', 'b');
        const reservation = queue.takeByLocalId('b');
        expect(reservation).not.toBeNull();
        expect(queue.beginReservationDispatch(reservation!)).toBe(true);
        expect(queue.markReservationIndeterminate(reservation!)).toBe(true);
        expect(queue.size()).toBe(0);
        const retry = queue.takeByLocalId('b');
        expect(retry).not.toBeNull();
        expect(retry).not.toBe(reservation);
        expect(queue.beginReservationDispatch(retry!)).toBe(true);
        expect(queue.commitReservation(reservation!)).toBe(false);
        expect(queue.markReservationIndeterminate(reservation!)).toBe(false);
        expect(queue.cancelByLocalId('b')).toBe('in-flight');
        expect(queue.restoreReservation(retry!)).toBe(true);
        const nextRetry = queue.takeByLocalId('b');
        expect(nextRetry).not.toBeNull();
        expect(nextRetry).not.toBe(retry);
        expect(queue.commitReservation(retry!)).toBe(false);
    });

    it('allows a positive reconciliation after a queue reset', () => {
        const queue = new MessageQueue2<string>(mode => mode);
        queue.push('steer', 'B', 'steer');
        const reservation = queue.takeByLocalId('steer');
        expect(reservation).not.toBeNull();
        expect(queue.beginReservationDispatch(reservation!)).toBe(true);
        expect(queue.markReservationIndeterminate(reservation!)).toBe(true);
        queue.reset();
        expect(queue.commitReservation(reservation!)).toBe(true);
    });

    it('preserves a dispatched reservation across an abort reset', () => {
        const queue = new MessageQueue2<string>(mode => mode);
        queue.push('b', 'B', 'b');
        const reservation = queue.takeByLocalId('b');
        expect(reservation).not.toBeNull();
        expect(queue.beginReservationDispatch(reservation!)).toBe(true);
        queue.reset({ preserveDispatchingReservations: true });
        expect(queue.cancelByLocalId('b')).toBe('in-flight');
        expect(queue.markReservationIndeterminate(reservation!)).toBe(true);
        expect(queue.commitReservation(reservation!)).toBe(true);
    });

    it('releases an indeterminate reservation on explicit cancel', () => {
        const queue = new MessageQueue2<string>(mode => mode);
        queue.push('old', 'B', 'b');
        const reservation = queue.takeByLocalId('b');
        expect(reservation).not.toBeNull();
        expect(queue.beginReservationDispatch(reservation!)).toBe(true);
        expect(queue.markReservationIndeterminate(reservation!)).toBe(true);
        expect(queue.cancelByLocalId('b')).toBe(true);
        queue.push('replacement', 'B', 'b');
        expect(queue.takeByLocalId('b')?.item.message).toBe('replacement');
    });

    it('does not restore an indeterminate reservation after clear', () => {
        const queue = new MessageQueue2<string>(mode => mode);
        queue.push('b', 'B', 'b');
        const reservation = queue.takeByLocalId('b');
        expect(reservation).not.toBeNull();
        expect(queue.beginReservationDispatch(reservation!)).toBe(true);
        expect(queue.markReservationIndeterminate(reservation!)).toBe(true);
        queue.pushIsolateAndClear('clear', 'B');
        expect(queue.restoreReservation(reservation!)).toBe(false);
        expect(queue.queue.map((item) => item.message)).toEqual(['clear']);
    });

    it('should differentiate between pushImmediate and pushIsolateAndClear behavior', async () => {
        const queue = new MessageQueue2<{ type: string }>((mode) => mode.type);
        
        // Test pushImmediate behavior - does NOT clear queue
        queue.push('before1', { type: 'A' });
        queue.push('before2', { type: 'A' });
        queue.pushImmediate('immediate', { type: 'A' });
        queue.push('after', { type: 'A' });
        
        // All should be batched together
        const batch1 = await queue.waitForMessagesAndGetAsString();
        expect(batch1?.message).toBe('before1\nbefore2\nimmediate\nafter');
        expect(batch1?.mode.type).toBe('A');
        
        // Test pushIsolateAndClear behavior - DOES clear queue and isolate
        queue.push('will-be-cleared1', { type: 'B' });
        queue.push('will-be-cleared2', { type: 'B' });
        queue.pushIsolateAndClear('isolated', { type: 'B' });
        queue.push('after-isolated', { type: 'B' });
        
        // First batch should only be the isolated message
        const batch2 = await queue.waitForMessagesAndGetAsString();
        expect(batch2?.message).toBe('isolated');
        expect(batch2?.mode.type).toBe('B');
        
        // Second batch should be the message added after
        const batch3 = await queue.waitForMessagesAndGetAsString();
        expect(batch3?.message).toBe('after-isolated');
        expect(batch3?.mode.type).toBe('B');
    });
});
