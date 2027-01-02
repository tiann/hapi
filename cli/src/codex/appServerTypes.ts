export type ApprovalPolicyPreset = 'untrusted' | 'on-failure' | 'on-request' | 'never';

export type SandboxMode = 'read-only' | 'workspace-write' | 'danger-full-access';

export interface InitializeCapabilities {
    experimentalApi: boolean;
}

export interface InitializeParams {
    clientInfo: {
        name: string;
        title?: string;
        version: string;
    };
    capabilities: InitializeCapabilities | null;
}

export interface InitializeResponse {
    userAgent?: string;
    [key: string]: unknown;
}

export interface ModelListParams {
    cursor?: string;
    includeHidden?: boolean;
}

export interface ModelListItem {
    id: string;
    model?: string;
    displayName?: string;
    description?: string;
    hidden?: boolean;
    supportedReasoningEfforts?: Array<{
        reasoningEffort?: string;
        description?: string;
    }>;
    defaultReasoningEffort?: string | null;
    serviceTiers?: Array<{
        id?: string;
        name?: string;
        description?: string;
    }>;
    defaultServiceTier?: string | null;
    isDefault?: boolean;
    [key: string]: unknown;
}

export interface ModelListResponse {
    data?: ModelListItem[];
    nextCursor?: string | null;
    [key: string]: unknown;
}

export interface SkillsListParams {
    cwds: string[];
    forceReload?: boolean;
}

export interface SkillMetadata {
    name: string;
    description: string;
    path: string;
    scope: string;
    enabled: boolean;
    [key: string]: unknown;
}

export interface SkillsListResponse {
    data?: Array<{
        cwd: string;
        skills: SkillMetadata[];
        errors?: unknown[];
    }>;
    [key: string]: unknown;
}

export type ResponseItem = Record<string, unknown>;

export interface ThreadReadParams {
    threadId: string;
    includeTurns?: boolean;
}

export interface ThreadReadResponse {
    thread: {
        id: string;
        turns?: Array<{
            id?: string;
            status?: string;
            items?: ResponseItem[];
        }>;
    };
    [key: string]: unknown;
}

export type UserInput =
    | {
        type: 'text';
        text: string;
        textElements?: Array<{
            byteRange: { start: number; end: number };
            placeholder?: string;
        }>;
    }
    | {
        type: 'image';
        url: string;
    }
    | {
        type: 'localImage';
        path: string;
    }
    | {
        type: 'skill';
        name: string;
        path: string;
    }
    | {
        type: 'mention';
        name: string;
        path: string;
    };

export type SandboxPolicy =
    | { type: 'dangerFullAccess' }
    | { type: 'readOnly' }
    | { type: 'externalSandbox'; networkAccess?: 'restricted' | 'enabled' }
    | {
        type: 'workspaceWrite';
        writableRoots?: string[];
        networkAccess?: boolean;
        excludeTmpdirEnvVar?: boolean;
        excludeSlashTmp?: boolean;
    };

// The app server reports supported effort identifiers per model. Keep this
// open so newly introduced server values can flow through without a CLI update.
export type ReasoningEffort = string;
export interface CodexAccountInfo {
    type?: string | null;
    email?: string | null;
    planType?: string | null;
    [key: string]: unknown;
}

export interface AccountReadResponse {
    account?: CodexAccountInfo | null;
    requiresOpenaiAuth?: boolean;
    [key: string]: unknown;
}

export interface CodexRateLimitWindow {
    usedPercent?: number | null;
    windowDurationMins?: number | null;
    resetsAt?: number | null;
    [key: string]: unknown;
}

export interface CodexRateLimitCredits {
    hasCredits?: boolean | null;
    unlimited?: boolean | null;
    balance?: string | number | null;
    [key: string]: unknown;
}

export interface CodexRateLimitEntry {
    limitId?: string | null;
    limitName?: string | null;
    normalModelSlug?: string | null;
    primary?: CodexRateLimitWindow | null;
    secondary?: CodexRateLimitWindow | null;
    credits?: CodexRateLimitCredits | null;
    planType?: string | null;
    spendControlReached?: boolean | null;
    rateLimitReachedType?: string | null;
    [key: string]: unknown;
}

export interface AccountRateLimitsReadResponse {
    ordinaryUsageAllowed?: boolean;
    rateLimits?: CodexRateLimitEntry | null;
    rateLimitsByLimitId?: Record<string, CodexRateLimitEntry> | null;
    rateLimitResetCredits?: {
        availableCount?: number | null;
        [key: string]: unknown;
    } | null;
    [key: string]: unknown;
}
