import { hashObject } from '@/utils/deterministicJson';
import type { ZcodeMode } from '../types';

/**
 * Canonical mode hash for a ZCode queue batch. Shared by the MessageQueue2
 * hasher (runZcode) and the remote launcher's active-turn steer guard, so a
 * queued row's modeHash and the in-flight turn's modeHash are comparable.
 */
export function zcodeBatchModeHash(mode: ZcodeMode): string {
    return hashObject({
        permissionMode: mode.permissionMode,
        model: mode.model,
        effort: mode.effort,
    });
}