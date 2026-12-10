import { createHash } from 'node:crypto';
import { open } from 'node:fs/promises';
import { logger } from '@/ui/logger';

/**
 * File identity, byte offset and prefix fingerprint captured by the locator
 * when a native resume began, plus the boundary measured once its session
 * lock named this launch. The scanner reuses the offset only while the journal
 * still carries that prefix. A journal replaced under a new inode continues
 * after the copied prefix only while no read has passed `offset`; one replaced
 * after reads passed it resumes at its current end; one whose new content does
 * not carry the prefix is read from its start by the rotation handling.
 */
export type KimiWireBaseline = {
    device: number;
    inode: number;
    offset: number;
    /** sha256 of the journal's first `offset` bytes at launch; null when unreadable. */
    prefixHash: string | null;
    /**
     * Boundary the locator recorded on the first poll whose lock check found
     * the lock naming this launch: the end of the last complete record at or
     * before the size measured after the lock read, on the same file the check
     * was run against. It is recorded once and reused by later polls, and never
     * moves forward to cover bytes no scan has read. Every record before it
     * predates the lock, so the scanner mirrors from it once the journal is
     * still the recorded file and reaches it, while a journal that grew before
     * the lock or lost its prefix cannot resume at the captured offset. The
     * earlier, pre-check size is not used, so an append made while the lock
     * read was in flight is skipped rather than mirrored, and an append made
     * after the lock is mirrored rather than skipped.
     */
    lockedSize?: number;
};

/** Bytes read per round. The prefix is hashed in chunks so a large journal does not need a buffer of its own size. */
const HASH_CHUNK_SIZE = 64 * 1024;

/**
 * sha256 of the journal's first `length` bytes, or null when that range
 * cannot be read. The locator fingerprints the journal before the launch, so
 * a replacement journal can be told apart from a copy of the prelaunch one.
 */
export async function hashKimiWirePrefix(wirePath: string, length: number): Promise<string | null> {
    if (length <= 0) {
        return createHash('sha256').digest('hex');
    }
    try {
        const handle = await open(wirePath, 'r');
        try {
            const hash = createHash('sha256');
            const buffer = Buffer.allocUnsafe(Math.min(HASH_CHUNK_SIZE, length));
            let bytesRead = 0;
            while (bytesRead < length) {
                const wanted = Math.min(buffer.length, length - bytesRead);
                const result = await handle.read(buffer, 0, wanted, bytesRead);
                if (result.bytesRead === 0) break;
                hash.update(buffer.subarray(0, result.bytesRead));
                bytesRead += result.bytesRead;
            }
            if (bytesRead < length) {
                return null;
            }
            return hash.digest('hex');
        } finally {
            await handle.close();
        }
    } catch (error) {
        logger.debug(`[kimi-wire-fingerprint] Failed to fingerprint wire file ${wirePath}: ${error}`);
        return null;
    }
}
