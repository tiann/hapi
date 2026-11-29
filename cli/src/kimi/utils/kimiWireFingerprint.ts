import { createHash } from 'node:crypto';
import { open } from 'node:fs/promises';
import { logger } from '@/ui/logger';

/**
 * File identity, byte offset and prefix fingerprint captured by the locator
 * when a native resume began. The scanner reuses the offset only while the
 * journal still carries that prefix: a replacement that copies the prefix
 * continues after it, while a replacement with new records is read from its
 * start by the rotation handling.
 */
export type KimiWireBaseline = {
    device: number;
    inode: number;
    offset: number;
    /** sha256 of the journal's first `offset` bytes at launch; null when unreadable. */
    prefixHash: string | null;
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
