import type { CursorModelSummary } from '@hapi/protocol/apiTypes';
import type { CursorExecutableIdentity } from '@/modules/common/cursorModelsSharedCache';

export type CursorModelsSnapshot = {
    availableModels: CursorModelSummary[];
    currentModelId: string | null;
    /** ACP advertised the parameterized picker (bare bases + fast/thought_level options). */
    parameterized?: boolean;
    /** Executable that produced this snapshot; leftover rows must not be restamped. */
    cursorExecutable?: CursorExecutableIdentity | null;
    capturedAt?: number;
};

let snapshot: CursorModelsSnapshot | null = null;

export function setCursorAcpModelsSnapshot(value: CursorModelsSnapshot | null): void {
    snapshot = value;
}

export function getCursorAcpModelsSnapshot(): CursorModelsSnapshot | null {
    return snapshot;
}
