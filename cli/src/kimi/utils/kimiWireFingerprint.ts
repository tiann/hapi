/**
 * Reduced anchor recorded when a resumed session's lock is first observed
 * to be owned by this launch. The scanner starts at `offset` on the same
 * file identity; records are filtered by time against `acquisitionStartedAt`.
 */
export type KimiWireBaseline = {
    device: number;
    inode: number;
    offset: number;
    /** Wall-clock ms from the observed lock.startedAt of the accepted acquisition. */
    acquisitionStartedAt: number;
};
