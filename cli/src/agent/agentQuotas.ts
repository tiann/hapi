import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import type {
    AgentQuotaAccount,
    AgentQuotaBucket,
    AgentQuotasResponse
} from '@hapi/protocol/apiTypes'
import { buildAgyAcpEnv } from '@/agy/utils/agyAcpBackend'
import { checkAgyTokenStorages } from '@/agy/utils/agyTokenStorage'
import { getDefaultClaudeCodePath } from '@/claude/sdk/utils'
import { CodexAppServerClient } from '@/codex/codexAppServerClient'
import type {
    AccountRateLimitsReadResponse,
    AccountReadResponse,
    CodexRateLimitEntry,
    CodexRateLimitWindow
} from '@/codex/appServerTypes'
import { resolveHapiHomeDir } from '@/configuration'
import { hasAgyAuthRequiredOutput } from '@/modules/common/agyModels'
import { withBunRuntimeEnv } from '@/utils/bunRuntime'
import { killProcessByChildProcess } from '@/utils/process'
import { getAgentAvailability } from './agentAvailability'
import { getAgentLaunchCommand } from './agentLaunchCommand'
import { probeCursorQuota } from './cursorQuota'

const CACHE_TTL_MS = 60_000
const DEFAULT_PROVIDER_PROBE_TIMEOUT_MS = 5_000
// `agy usage` answers in about 3s from a local disk, but took 20s with agy and
// its data on a slow NFS home. A read may therefore outlive the request that
// started it; its result then answers the next one.
const AGY_USAGE_TIMEOUT_MS = 90_000
const AGY_CREDITS_TIMEOUT_MS = 10_000
// The hub gives the whole machine 20s, so a slow agy must not hold back the
// other accounts: leave 3s to write the response.
const AGY_RESPONSE_WAIT_MS = 20_000 - 3_000
const AGY_LAST_READING_MAX_AGE_MS = 15 * 60_000
const CLAUDE_PROBE_TIMEOUT_MS = DEFAULT_PROVIDER_PROBE_TIMEOUT_MS
const CLAUDE_INIT_REQ_ID = 'hapi-claude-quota-init'
const CLAUDE_STATUS_REQ_ID = 'hapi-claude-quota-status'
const CLAUDE_USAGE_REQ_ID = 'hapi-claude-quota-usage'
// Plan windows read from the CLI `get_usage` control request, in display order.
const CLAUDE_USAGE_WINDOW_KEYS: readonly string[] = ['five_hour', 'seven_day']
// `get_usage` asks an endpoint that refuses a login for a while after about 30 requests
// an hour, also for `/usage` and other tools. Running sessions report the same windows
// for free, so an ordinary poll only asks when their values are older than this.
const CLAUDE_USAGE_MAX_AGE_MS = 15 * 60_000
// Claude uses its last answer again for this long before it asks the endpoint.
const CLAUDE_USAGE_REUSE_MS = 60_000
// For how long after a login change a response can be for a request from before. No request
// waits that long.
const CLAUDE_LATE_RESPONSE_MAX_AGE_MS = 24 * 60 * 60_000

type RecordValue = Record<string, unknown>

function asRecord(value: unknown): RecordValue | null {
    return typeof value === 'object' && value !== null && !Array.isArray(value)
        ? value as RecordValue
        : null
}

function asNonEmptyString(value: unknown): string | null {
    return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null
}

function asFiniteNumber(value: unknown): number | null {
    return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function clampPercent(value: number): number {
    return Math.max(0, Math.min(100, Math.round(value * 10) / 10))
}

function normalizeResetTimestampMs(value: unknown): number | null {
    if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
        return value < 1_000_000_000_000 ? Math.round(value * 1000) : Math.round(value)
    }
    if (typeof value === 'string' && value.trim()) {
        const parsed = Date.parse(value.trim())
        if (Number.isFinite(parsed) && parsed > 0) {
            return parsed
        }
    }
    return null
}

function formatPlanName(raw: string | null | undefined): string | null {
    if (!raw || !raw.trim()) return null
    const trimmed = raw.trim()
    const lower = trimmed.toLowerCase()
    if (lower === 'pro') return 'Pro'
    if (lower === 'plus') return 'Plus'
    if (lower === 'team') return 'Team'
    if (lower === 'enterprise') return 'Enterprise'
    if (lower === 'free') return 'Free'
    if (lower === 'max') return 'Max'
    return trimmed
}

function formatWindowMinutes(mins: number | null | undefined): { window: string | null; label: string } {
    if (!mins || mins <= 0) return { window: null, label: 'Rate limit' }
    if (mins === 300) return { window: '5h', label: '5h window' }
    if (mins === 10080) return { window: 'weekly', label: 'Weekly (7d)' }
    if (mins === 1440) return { window: '24h', label: 'Daily (24h)' }
    if (mins % 1440 === 0) {
        const days = mins / 1440
        return { window: `${days}d`, label: `${days}d window` }
    }
    if (mins % 60 === 0) {
        const hours = mins / 60
        return { window: `${hours}h`, label: `${hours}h window` }
    }
    return { window: `${mins}m`, label: `${mins}m window` }
}

function formatCodexCredits(
    rateLimits: CodexRateLimitEntry | null | undefined,
    resetCreditsCount: number | null | undefined
): string | null {
    const parts: string[] = []
    const credits = rateLimits?.credits
    if (credits?.unlimited === true) {
        parts.push('Unlimited credits')
    } else if (credits?.hasCredits && credits.balance !== null && credits.balance !== undefined) {
        const num = typeof credits.balance === 'number' ? credits.balance : Number(credits.balance)
        if (Number.isFinite(num)) {
            parts.push(`${num.toLocaleString('en-US', { maximumFractionDigits: 2 })} credits`)
        }
    }
    if (typeof resetCreditsCount === 'number' && Number.isFinite(resetCreditsCount) && resetCreditsCount > 0) {
        parts.push(`${resetCreditsCount} free reset${resetCreditsCount === 1 ? '' : 's'}`)
    }
    return parts.length > 0 ? parts.join(' · ') : null
}

function parseCodexWindowBucket(
    id: string,
    windowObj: CodexRateLimitWindow | null | undefined,
    prefixLabel?: string | null
): AgentQuotaBucket | null {
    if (!windowObj || typeof windowObj !== 'object') return null
    const usedRaw = asFiniteNumber(windowObj.usedPercent ?? (windowObj as RecordValue).used_percent)
    if (usedRaw === null) return null
    const usedPercent = clampPercent(usedRaw)
    const remainingPercent = clampPercent(100 - usedPercent)
    const durationMins = asFiniteNumber(windowObj.windowDurationMins ?? (windowObj as RecordValue).window_duration_mins)
    const { window, label: windowLabel } = formatWindowMinutes(durationMins)
    const resetsAt = normalizeResetTimestampMs(windowObj.resetsAt ?? (windowObj as RecordValue).resets_at)
    const label = prefixLabel ? `${prefixLabel} · ${windowLabel}` : windowLabel
    return {
        id,
        label,
        group: prefixLabel ?? null,
        window,
        usedPercent,
        remainingPercent,
        resetsAt
    }
}

export function extractCodexQuotaBuckets(response: AccountRateLimitsReadResponse | null | undefined): AgentQuotaBucket[] {
    if (!response) return []
    const buckets: AgentQuotaBucket[] = []
    const seen = new Set<string>()

    const addEntryBuckets = (entry: CodexRateLimitEntry | null | undefined, keyPrefix: string, groupLabel?: string | null) => {
        if (!entry) return
        const primary = parseCodexWindowBucket(`${keyPrefix}-primary`, entry.primary, groupLabel)
        if (primary) {
            const sig = `${primary.group ?? ''}|${primary.window ?? ''}|${primary.usedPercent}|${primary.resetsAt ?? ''}`
            if (!seen.has(sig)) {
                seen.add(sig)
                buckets.push(primary)
            }
        }
        const secondary = parseCodexWindowBucket(`${keyPrefix}-secondary`, entry.secondary, groupLabel)
        if (secondary) {
            const sig = `${secondary.group ?? ''}|${secondary.window ?? ''}|${secondary.usedPercent}|${secondary.resetsAt ?? ''}`
            if (!seen.has(sig)) {
                seen.add(sig)
                buckets.push(secondary)
            }
        }
    }

    addEntryBuckets(response.rateLimits, response.rateLimits?.limitId ?? 'codex', response.rateLimits?.limitName ?? null)

    if (response.rateLimitsByLimitId && typeof response.rateLimitsByLimitId === 'object') {
        for (const [limitId, entry] of Object.entries(response.rateLimitsByLimitId)) {
            const groupLabel = asNonEmptyString(entry?.limitName) ?? (limitId !== 'codex' ? limitId : null)
            addEntryBuckets(entry, limitId, groupLabel)
        }
    }

    return buckets
}

// Live in-memory observations + cross-process per-observation atomic files under HAPI_HOME/agent-quotas-live
type LiveClaudeBucketRecord = AgentQuotaBucket & {
    updatedAt: number
    accountKey: string
    rateLimitType: string
}

type PersistedLiveQuotaState = {
    codexUpdatedAt?: number
    claudeBuckets?: Record<string, LiveClaudeBucketRecord>
    claudeAnswers?: Record<string, LiveClaudeBucketRecord[]>
    agyTierLabel?: string | null
    agyUpdatedAt?: number
}

let cachedResponse: { startedAt: number; expiresAt: number; response: AgentQuotasResponse } | null = null
let inflightPromise: Promise<AgentQuotasResponse> | null = null
const liveClaudeBuckets = new Map<string, LiveClaudeBucketRecord>()
// The windows of the last `get_usage` answer per account, and when it was last asked for.
const liveClaudeAnswers = new Map<string, LiveClaudeBucketRecord[]>()
const claudeAskedAt = new Map<string, number>()
let claudeLoginKey: string | null = null
// When this process noticed the change away from each earlier login.
const earlierClaudeLogins = new Map<string, number>()
let liveAgyTierLabel: string | null = null
// The latest finished read, good or failed, reused by ordinary polls until it expires.
// `late` marks one that a request gave up waiting for; it is kept for the next refresh.
let agyRecentRead: { account: AgentQuotaAccount; expiresAt: number; late?: boolean } | null = null
// The latest successful reading, shown when a newer read outlasts the request.
let agyLastReading: AgentQuotaAccount | null = null
let agyReadInflight: Promise<AgentQuotaAccount> | null = null

function shortHash(value: string): string {
    return createHash('sha256').update(value).digest('hex').slice(0, 16)
}

function sanitizeKeySegment(value: string): string {
    return value.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 48) || 'default'
}

function resolveLiveQuotaStateDir(env: NodeJS.ProcessEnv = process.env): string | null {
    if (env.VITEST === 'true' && !env.HAPI_HOME) {
        return null
    }
    return join(resolveHapiHomeDir(env), 'agent-quotas-live')
}

function writeAtomicJsonFile(filePath: string, payload: unknown): void {
    try {
        mkdirSync(dirname(filePath), { recursive: true })
        const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`
        writeFileSync(tmpPath, JSON.stringify(payload), 'utf8')
        renameSync(tmpPath, filePath)
    } catch {
        // Best-effort cross-process state persistence
    }
}

export function resolveClaudeEnvCredentialKey(env: NodeJS.ProcessEnv = process.env): string | null {
    const token = asNonEmptyString(env.CLAUDE_CODE_OAUTH_TOKEN)
        ?? asNonEmptyString(env.ANTHROPIC_AUTH_TOKEN)
        ?? asNonEmptyString(env.ANTHROPIC_API_KEY)
    if (!token) return null
    return `cred:${shortHash(token)}`
}

export function normalizeClaudeAccountKey(rawIdentity: string | null | undefined): string | null {
    const trimmed = asNonEmptyString(rawIdentity)
    if (!trimmed) return null
    const lower = trimmed.toLowerCase()
    if (lower.startsWith('auth:')) {
        return null
    }
    if (
        lower.startsWith('acct:')
        || lower.startsWith('cred:')
        || lower.startsWith('url:')
        || lower.startsWith('org:')
    ) {
        return lower
    }
    if (lower.startsWith('http://') || lower.startsWith('https://')) {
        return `url:${lower}`
    }
    return `acct:${lower}`
}

/** Claude's config file, the first one with a login. */
function readClaudeConfig(env: NodeJS.ProcessEnv): RecordValue | null {
    const configDir = asNonEmptyString(env.CLAUDE_CONFIG_DIR)
    const home = asNonEmptyString(env.HOME) ?? (env.VITEST === 'true' ? null : homedir())
    const candidates: string[] = []
    if (configDir) {
        candidates.push(join(configDir, '.claude.json'))
    }
    if (home) {
        candidates.push(join(home, '.claude.json'))
    }
    for (const filePath of candidates) {
        if (!existsSync(filePath)) continue
        try {
            const config = asRecord(JSON.parse(readFileSync(filePath, 'utf8')))
            if (asRecord(config?.oauthAccount)) return config
        } catch {
            // Ignore malformed config file
        }
    }
    return null
}

function readClaudeConfigAccountKey(env: NodeJS.ProcessEnv): string | null {
    const oauthAccount = asRecord(readClaudeConfig(env)?.oauthAccount)
    const identity = asNonEmptyString(oauthAccount?.emailAddress)
        ?? asNonEmptyString(oauthAccount?.accountUuid)
    if (!identity) return null
    // One login can be in several organizations, each with its own limits.
    const organization = asNonEmptyString(oauthAccount?.organizationUuid)
    return `acct:${identity}${organization ? ` org:${organization}` : ''}`.toLowerCase()
}

/** The login from Claude's config file, or null when a token or an endpoint decides the account. */
function readClaudeLoginKey(env: NodeJS.ProcessEnv, explicit: string | null): string | null {
    if (resolveClaudeEnvCredentialKey(env) || (explicit && !explicit.startsWith('acct:'))) return null
    return readClaudeConfigAccountKey(env)
}

export function resolveClaudeSessionAccountKey(
    env: NodeJS.ProcessEnv = process.env,
    explicitIdentity?: string | null
): string | null {
    const explicit = normalizeClaudeAccountKey(explicitIdentity)
    // A running Claude follows a login change, so the account it reported at its start can be outdated.
    const loginKey = readClaudeLoginKey(env, explicit)
    if (loginKey) return loginKey
    if (explicit) return explicit
    const envCredKey = resolveClaudeEnvCredentialKey(env)
    if (envCredKey) return envCredKey
    const baseUrl = asNonEmptyString(env.ANTHROPIC_BASE_URL)
    if (baseUrl) return `url:${baseUrl.toLowerCase()}`
    return null
}

function claudeBucketCompositeKey(accountKey: string, rateLimitType: string): string {
    return `${accountKey}::${rateLimitType}`
}

function claudeBucketFileName(accountKey: string, rateLimitType: string): string {
    return `claude-bucket-${shortHash(accountKey)}-${sanitizeKeySegment(rateLimitType)}.json`
}

function parsePersistedClaudeBucket(raw: unknown): LiveClaudeBucketRecord | null {
    const entry = asRecord(raw)
    if (!entry) return null
    const id = asNonEmptyString(entry.id)
    const label = asNonEmptyString(entry.label)
    const usedPercent = asFiniteNumber(entry.usedPercent)
    const remainingPercent = asFiniteNumber(entry.remainingPercent)
    const updatedAt = asFiniteNumber(entry.updatedAt)
    const accountKey = normalizeClaudeAccountKey(asNonEmptyString(entry.accountKey))
    if (!id || !label || usedPercent === null || remainingPercent === null || updatedAt === null || !accountKey) {
        return null
    }
    const rateLimitType = asNonEmptyString(entry.rateLimitType) ?? id.replace(/^claude-/, '')
    return {
        id,
        label,
        group: asNonEmptyString(entry.group),
        window: asNonEmptyString(entry.window),
        usedPercent,
        remainingPercent,
        resetsAt: asFiniteNumber(entry.resetsAt),
        updatedAt,
        accountKey,
        rateLimitType
    }
}

function readPersistedLiveQuotaState(env: NodeJS.ProcessEnv = process.env): PersistedLiveQuotaState {
    const dirPath = resolveLiveQuotaStateDir(env)
    if (!dirPath || !existsSync(dirPath)) return {}

    let codexUpdatedAt: number | undefined
    let agyTierLabel: string | null = null
    let agyUpdatedAt: number | undefined
    const claudeBuckets: Record<string, LiveClaudeBucketRecord> = {}
    const claudeAnswers: Record<string, LiveClaudeBucketRecord[]> = {}

    try {
        const files = readdirSync(dirPath)
        for (const name of files) {
            if (!name.endsWith('.json') || name.endsWith('.tmp')) continue
            const fullPath = join(dirPath, name)
            try {
                const parsed = asRecord(JSON.parse(readFileSync(fullPath, 'utf8')))
                if (!parsed) continue
                if (name === 'codex.json') {
                    const ts = asFiniteNumber(parsed.updatedAt ?? parsed.codexUpdatedAt)
                    if (ts !== null && (codexUpdatedAt === undefined || ts > codexUpdatedAt)) {
                        codexUpdatedAt = ts
                    }
                } else if (name === 'agy.json') {
                    const tier = asNonEmptyString(parsed.tierLabel ?? parsed.agyTierLabel)
                    const ts = asFiniteNumber(parsed.updatedAt) ?? 0
                    if (tier && (agyUpdatedAt === undefined || ts >= agyUpdatedAt)) {
                        agyTierLabel = tier
                        agyUpdatedAt = ts
                    }
                } else if (name.startsWith('claude-bucket-')) {
                    const bucket = parsePersistedClaudeBucket(parsed)
                    if (bucket) {
                        const compKey = claudeBucketCompositeKey(bucket.accountKey, bucket.rateLimitType)
                        const prev = claudeBuckets[compKey]
                        if (!prev || bucket.updatedAt >= prev.updatedAt) {
                            claudeBuckets[compKey] = bucket
                        }
                    }
                } else if (name.startsWith('claude-usage-') && Array.isArray(parsed.windows)) {
                    const windows = parsed.windows.flatMap((entry) => parsePersistedClaudeBucket(entry) ?? [])
                    if (windows.length > 0) claudeAnswers[windows[0].accountKey] = windows
                }
            } catch {
                // Ignore individual file parse errors
            }
        }
    } catch {
        // Ignore directory read errors
    }

    return { codexUpdatedAt, claudeBuckets, claudeAnswers, agyTierLabel, agyUpdatedAt }
}

function getLatestLiveQuotaUpdateAt(env: NodeJS.ProcessEnv = process.env): number {
    const persisted = readPersistedLiveQuotaState(env)
    let latest = Math.max(persisted.codexUpdatedAt ?? 0, persisted.agyUpdatedAt ?? 0)
    if (persisted.claudeBuckets) {
        for (const entry of Object.values(persisted.claudeBuckets)) {
            if (entry.updatedAt > latest) {
                latest = entry.updatedAt
            }
        }
    }
    for (const entry of liveClaudeBuckets.values()) {
        if (entry.updatedAt > latest) {
            latest = entry.updatedAt
        }
    }
    return latest
}

export function recordCodexRateLimitsUpdate(params: unknown, env: NodeJS.ProcessEnv = process.env): void {
    const record = asRecord(params)
    if (!record) return
    const now = Date.now()
    cachedResponse = null
    const dirPath = resolveLiveQuotaStateDir(env)
    if (dirPath) {
        writeAtomicJsonFile(join(dirPath, 'codex.json'), { updatedAt: now })
    }
}

function describeClaudeRateLimitWindow(rateLimitType: string): { window: string; label: string } {
    const lowerType = rateLimitType.toLowerCase()
    const window = lowerType.includes('5h') || lowerType.includes('five_hour')
        ? '5h'
        : lowerType.includes('7d') || lowerType.includes('seven_day') || lowerType.includes('week')
            ? 'weekly'
            : rateLimitType
    const label = window === '5h'
        ? '5h window'
        : window === 'weekly'
            ? 'Weekly (7d)'
            : `Limit (${rateLimitType})`
    return { window, label }
}

type ClaudeWindowObservation = {
    rateLimitType: string
    usedPercent: number
    resetsAt: number | null
}

/**
 * Follow the login a running session uses. Called for each prompt, turn start and event, so
 * that a change before the first response is noticed too.
 */
export function noteClaudeLogin(
    env: NodeJS.ProcessEnv = process.env,
    accountIdentity?: string | null
): string | null {
    const accountKey = readClaudeLoginKey(env, normalizeClaudeAccountKey(accountIdentity))
    if (!accountKey) return null
    if (claudeLoginKey && claudeLoginKey !== accountKey) earlierClaudeLogins.set(claudeLoginKey, Date.now())
    earlierClaudeLogins.delete(accountKey)
    claudeLoginKey = accountKey
    return accountKey
}

type ClaudeWindow = Pick<LiveClaudeBucketRecord, 'rateLimitType' | 'resetsAt'>

/**
 * Whether windows are from the same account as the known ones, null if nothing tells. A
 * running window keeps its reset time, but the usage endpoint can give it a moment early.
 */
function matchClaudeWindows(windows: ClaudeWindow[], known: ClaudeWindow[]): boolean | null {
    const now = Date.now()
    const matches = windows.flatMap(({ rateLimitType, resetsAt }) => {
        const knownReset = known.find((entry) => entry.rateLimitType === rateLimitType)?.resetsAt
        return resetsAt && resetsAt > now && knownReset ? [Math.abs(resetsAt - knownReset) < 60_000] : []
    })
    return matches.length > 0 ? matches.every(Boolean) : null
}

/** Whether a response with these windows can be for a request sent with an earlier login. */
function canBeEarlierLogin(persisted: PersistedLiveQuotaState, loginKey: string, windows: ClaudeWindow[]): boolean {
    const now = Date.now()
    const earlierKeys = [...earlierClaudeLogins]
        .filter(([, leftAt]) => now - leftAt < CLAUDE_LATE_RESPONSE_MAX_AGE_MS)
        .map(([accountKey]) => accountKey)
    const matches = (accountKey: string) => (
        matchClaudeWindows(windows, pickActiveClaudeRecords(listClaudeRecords(persisted, new Set([accountKey]))))
    )
    return earlierKeys.some((accountKey) => matches(accountKey) ?? matches(loginKey) !== true)
}

/**
 * Windows Claude attaches to every `rate_limit_event`, also while the status is
 * plainly `allowed` and the top level has no utilization. With a long-lived
 * token this is the only source: `get_usage` has no rate limits there.
 */
function readClaudeUnifiedWindows(value: unknown): ClaudeWindowObservation[] {
    const windows = asRecord(value)
    if (!windows) return []
    const observations: ClaudeWindowObservation[] = []
    for (const rateLimitType of CLAUDE_USAGE_WINDOW_KEYS) {
        const entry = asRecord(windows[rateLimitType])
        const utilization = asFiniteNumber(entry?.utilization)
        if (!entry || utilization === null) continue
        observations.push({
            rateLimitType,
            // Always a fraction here, slightly above 1 when over the limit.
            usedPercent: clampPercent(utilization * 100),
            resetsAt: normalizeResetTimestampMs(entry.resetsAt)
        })
    }
    return observations
}

function readClaudeTopLevelWindow(record: RecordValue): ClaudeWindowObservation | null {
    const rejected = asNonEmptyString(record.status)?.toLowerCase() === 'rejected'
    const utilization = asFiniteNumber(record.utilization)
    if (!rejected && utilization === null) return null
    return {
        rateLimitType: asNonEmptyString(record.rateLimitType) ?? 'default',
        usedPercent: rejected || utilization === null
            ? 100
            : clampPercent(utilization <= 1 ? utilization * 100 : utilization),
        resetsAt: normalizeResetTimestampMs(record.resetsAt)
    }
}

export function recordClaudeRateLimitEvent(
    info: unknown,
    env: NodeJS.ProcessEnv = process.env,
    accountIdentity?: string | null
): void {
    const record = asRecord(info)
    if (!record) return
    const unifiedWindows = readClaudeUnifiedWindows(record.unifiedWindows)
    const observations = new Map(unifiedWindows.map((observation) => [observation.rateLimitType, observation]))
    // The top level describes the window that decided the status, so it wins.
    const topLevel = readClaudeTopLevelWindow(record)
    // Claude keeps a warning there from an earlier response, even after a switch to an account
    // without that window. The windows of the current response then lack it.
    const isLeftover = topLevel !== null
        && asRecord(record.unifiedWindows) !== null
        && CLAUDE_USAGE_WINDOW_KEYS.includes(topLevel.rateLimitType)
        && !observations.has(topLevel.rateLimitType)
    if (topLevel && !isLeftover) {
        const sameWindow = observations.get(topLevel.rateLimitType)
        observations.set(topLevel.rateLimitType, {
            ...topLevel,
            resetsAt: topLevel.resetsAt ?? sameWindow?.resetsAt ?? null
        })
    }
    if (observations.size === 0) return

    const explicitAccount = accountIdentity
        ?? asNonEmptyString(record.accountEmail)
        ?? asNonEmptyString(record.email)
    const loginKey = noteClaudeLogin(env, explicitAccount)
    const accountKey = loginKey ?? resolveClaudeSessionAccountKey(env, explicitAccount)
    cachedResponse = null
    if (!accountKey) {
        return
    }
    // Older CLIs only report the top level.
    const reported = unifiedWindows.length > 0 ? unifiedWindows : [...observations.values()]
    const persisted = readPersistedLiveQuotaState(env)
    if (loginKey && canBeEarlierLogin(persisted, loginKey, reported)) return

    const dirPath = resolveLiveQuotaStateDir(env)
    const persistedBuckets = persisted.claudeBuckets
    for (const { rateLimitType, usedPercent, resetsAt } of observations.values()) {
        const compKey = claudeBucketCompositeKey(accountKey, rateLimitType)
        const { window, label } = describeClaudeRateLimitWindow(rateLimitType)
        const bucketRecord: LiveClaudeBucketRecord = {
            id: `claude-${rateLimitType}`,
            label,
            group: null,
            window,
            usedPercent,
            remainingPercent: clampPercent(100 - usedPercent),
            resetsAt: resetsAt
                ?? liveClaudeBuckets.get(compKey)?.resetsAt
                ?? persistedBuckets?.[compKey]?.resetsAt
                ?? null,
            updatedAt: Date.now(),
            accountKey,
            rateLimitType
        }
        liveClaudeBuckets.set(compKey, bucketRecord)
        if (dirPath) {
            writeAtomicJsonFile(join(dirPath, claudeBucketFileName(accountKey, rateLimitType)), bucketRecord)
        }
    }
}

export function recordAgyTier(tierName: string | null | undefined, env: NodeJS.ProcessEnv = process.env): void {
    const normalized = asNonEmptyString(tierName)
    if (normalized) {
        liveAgyTierLabel = normalized
        cachedResponse = null
        const dirPath = resolveLiveQuotaStateDir(env)
        if (dirPath) {
            writeAtomicJsonFile(join(dirPath, 'agy.json'), {
                tierLabel: normalized,
                updatedAt: Date.now()
            })
        }
    }
}

export async function probeCodexQuota(
    env: NodeJS.ProcessEnv = process.env,
    timeoutMs: number = DEFAULT_PROVIDER_PROBE_TIMEOUT_MS
): Promise<AgentQuotaAccount> {
    const updatedAt = Date.now()
    const availability = getAgentAvailability('codex', env)
    if (!availability.available) {
        return {
            agent: 'codex',
            available: false,
            status: 'unavailable',
            buckets: [],
            updatedAt
        }
    }

    const client = new CodexAppServerClient({ cwd: homedir() })
    let timeoutHandle: ReturnType<typeof setTimeout> | null = null
    const timeoutPromise = new Promise<never>((_, reject) => {
        timeoutHandle = setTimeout(() => {
            reject(new Error('Codex quota probe timed out'))
        }, timeoutMs)
    })

    try {
        return await Promise.race([
            (async (): Promise<AgentQuotaAccount> => {
                await client.connect()
                await client.initialize({
                    clientInfo: {
                        name: 'hapi-codex-quota',
                        version: '1.0.0'
                    },
                    capabilities: {
                        experimentalApi: true
                    }
                })

                let accountReadError: unknown = null
                let rateLimitsReadError: unknown = null
                const [accountRes, rateLimitsRes] = await Promise.all([
                    client.readAccount().catch((error): AccountReadResponse => {
                        accountReadError = error
                        return {}
                    }),
                    client.readRateLimits().catch((error): AccountRateLimitsReadResponse => {
                        rateLimitsReadError = error
                        return {}
                    })
                ])

                const account = accountRes.account
                if (!account && accountRes.requiresOpenaiAuth) {
                    return {
                        agent: 'codex',
                        available: true,
                        status: 'unauthenticated',
                        buckets: [],
                        note: 'Not signed in to Codex',
                        updatedAt
                    }
                }

                const email = asNonEmptyString(account?.email)
                const accountType = asNonEmptyString(account?.type)
                const accountLabel = email ?? (accountType === 'apiKey' ? 'OpenAI API Key' : null)
                const planLabel = formatPlanName(
                    asNonEmptyString(account?.planType) ?? asNonEmptyString(rateLimitsRes.rateLimits?.planType)
                )
                const resetCount = asFiniteNumber(rateLimitsRes.rateLimitResetCredits?.availableCount)
                const creditsLabel = formatCodexCredits(rateLimitsRes.rateLimits, resetCount)
                const buckets = extractCodexQuotaBuckets(rateLimitsRes)

                if (accountType === 'apiKey' && buckets.length === 0 && !rateLimitsReadError) {
                    return {
                        agent: 'codex',
                        available: true,
                        status: 'custom_provider',
                        accountLabel,
                        planLabel: planLabel ?? 'API Key',
                        creditsLabel,
                        buckets: [],
                        note: 'Authenticated via OpenAI API key',
                        updatedAt
                    }
                }

                const readError = rateLimitsReadError ?? accountReadError
                if (readError !== null) {
                    return {
                        agent: 'codex',
                        available: true,
                        status: 'error',
                        accountLabel,
                        planLabel,
                        creditsLabel,
                        buckets,
                        note: readError instanceof Error ? readError.message : 'Failed to query Codex quota',
                        updatedAt
                    }
                }

                return {
                    agent: 'codex',
                    available: true,
                    status: 'ok',
                    accountLabel,
                    planLabel,
                    creditsLabel,
                    buckets,
                    note: rateLimitsRes.rateLimits?.spendControlReached ? 'Spend control limit reached' : null,
                    updatedAt
                }
            })(),
            timeoutPromise
        ])
    } catch (error) {
        return {
            agent: 'codex',
            available: true,
            status: 'error',
            buckets: [],
            note: error instanceof Error ? error.message : 'Failed to query Codex quota',
            updatedAt
        }
    } finally {
        if (timeoutHandle) clearTimeout(timeoutHandle)
        // Bound disconnect cleanup so a hung subprocess cannot stall the RPC response
        await Promise.race([
            client.disconnect().catch(() => undefined),
            new Promise<void>((resolve) => setTimeout(resolve, 250))
        ])
    }
}

export function parseAgyUsageCommandJson(stdout: string): {
    buckets: AgentQuotaBucket[]
    unauthenticated?: boolean
} | null {
    if (hasAgyAuthRequiredOutput(stdout)) {
        return { buckets: [], unauthenticated: true }
    }

    for (const line of stdout.split('\n')) {
        const trimmed = line.trim()
        if (!trimmed.startsWith('{')) continue
        let parsed: unknown
        try {
            parsed = JSON.parse(trimmed)
        } catch {
            continue
        }
        const root = asRecord(parsed)
        const command = asRecord(root?.command)
        if (command?.name !== 'usage') continue
        const data = asRecord(command.data)
        const groups = Array.isArray(data?.groups) ? data.groups : []
        const buckets: AgentQuotaBucket[] = []

        for (const rawGroup of groups) {
            const group = asRecord(rawGroup)
            if (!group) continue
            const groupName = asNonEmptyString(group.name) ?? 'Models'
            const groupBuckets = Array.isArray(group.buckets) ? group.buckets : []
            for (const rawBucket of groupBuckets) {
                const bucket = asRecord(rawBucket)
                if (!bucket) continue
                const fraction = asFiniteNumber(bucket.remaining_fraction)
                if (fraction === null) continue
                const remainingPercent = clampPercent(fraction * 100)
                const usedPercent = clampPercent(100 - remainingPercent)
                const window = asNonEmptyString(bucket.window)
                const bucketName = asNonEmptyString(bucket.name) ?? (window ?? 'Quota')
                const shortWindow = window === '5h'
                    ? '5h'
                    : window === 'weekly'
                        ? 'Weekly'
                        : bucketName
                const id = asNonEmptyString(bucket.id) ?? `${groupName}-${shortWindow}`
                const resetsAt = normalizeResetTimestampMs(bucket.reset_time)
                buckets.push({
                    id,
                    label: `${groupName} · ${shortWindow}`,
                    group: groupName,
                    window,
                    usedPercent,
                    remainingPercent,
                    resetsAt
                })
            }
        }
        return { buckets }
    }
    return null
}

export function parseAgyCreditsCommandJson(stdout: string): number | null {
    for (const line of stdout.split('\n')) {
        const trimmed = line.trim()
        if (!trimmed.startsWith('{')) continue
        let parsed: unknown
        try {
            parsed = JSON.parse(trimmed)
        } catch {
            continue
        }
        const root = asRecord(parsed)
        const command = asRecord(root?.command)
        if (command?.name !== 'credits') continue
        const data = asRecord(command.data)
        const remaining = asFiniteNumber(data?.remaining_credits)
        if (remaining !== null) return remaining
    }
    return null
}

type AgyCommandOutput = {
    stdout: string
    stderr: string
    exitCode: number | null
}

async function runAgyCommand(
    command: string,
    args: string[],
    label: string,
    env: NodeJS.ProcessEnv,
    timeoutMs: number,
    useTokenFile?: boolean
): Promise<AgyCommandOutput> {
    if (timeoutMs <= 0) {
        throw new Error(`Antigravity ${label} timed out`)
    }
    return new Promise((resolve, reject) => {
        const useProcessGroup = process.platform !== 'win32'
        const child = spawn(command, args, {
            cwd: homedir(),
            env: buildAgyAcpEnv(env, useTokenFile),
            stdio: ['ignore', 'pipe', 'pipe'],
            shell: false,
            windowsHide: process.platform === 'win32',
            ...(useProcessGroup ? { detached: true } : {})
        })

        let stdout = ''
        let stderr = ''
        let settled = false

        const finish = (cb: () => void) => {
            if (settled) return
            settled = true
            clearTimeout(timer)
            cb()
        }

        const timer = setTimeout(() => {
            if (useProcessGroup && child.pid) {
                try {
                    process.kill(-child.pid, 'SIGKILL')
                } catch {}
            } else {
                void killProcessByChildProcess(child, true).catch(() => undefined)
            }
            finish(() => reject(new Error(`Antigravity ${label} timed out`)))
        }, timeoutMs)

        child.stdout?.on('data', (chunk) => {
            stdout += chunk.toString()
        })
        child.stderr?.on('data', (chunk) => {
            stderr += chunk.toString()
        })
        child.on('error', (error) => {
            finish(() => reject(error))
        })
        child.on('close', (exitCode) => {
            finish(() => resolve({ stdout, stderr, exitCode }))
        })
    })
}

async function readAgyQuota(command: string, env: NodeJS.ProcessEnv): Promise<AgentQuotaAccount> {
    const failed = (status: 'unauthenticated' | 'error', note: string): AgentQuotaAccount => ({
        agent: 'agy',
        available: true,
        status,
        buckets: [],
        note,
        updatedAt: Date.now()
    })

    try {
        // Signed out, `agy usage` exits with a message, while the `-p` commands
        // open an interactive sign-in. Nothing with `-p` may run before this
        // one has succeeded. Both token storages share one time budget.
        const usageDeadlineAt = Date.now() + AGY_USAGE_TIMEOUT_MS
        const { usageOut, usage, useTokenFile } = await checkAgyTokenStorages(
            env,
            async (useTokenFile) => {
                const usageOut = await runAgyCommand(
                    command,
                    ['usage', '--json'],
                    'usage',
                    env,
                    Math.max(0, usageDeadlineAt - Date.now()),
                    useTokenFile
                )
                return {
                    usageOut,
                    usage: parseAgyUsageCommandJson(`${usageOut.stdout}\n${usageOut.stderr}`),
                    useTokenFile
                }
            },
            ({ usageOut, usage }) => {
                if (usage?.unauthenticated) return 'signed-out'
                if (usageOut.exitCode === 0 && usage) return 'signed-in'
                return 'inconclusive'
            }
        )
        if (usage?.unauthenticated) {
            agyLastReading = null
            return failed('unauthenticated', 'Not signed in to Antigravity')
        }
        if (usageOut.exitCode !== 0 || !usage) {
            return failed('error', 'Unable to parse Antigravity quota output')
        }

        const reading: AgentQuotaAccount = {
            agent: 'agy',
            available: true,
            status: 'ok',
            accountLabel: null,
            planLabel: liveAgyTierLabel ?? readPersistedLiveQuotaState(env).agyTierLabel ?? null,
            creditsLabel: null,
            buckets: usage.buckets,
            updatedAt: Date.now()
        }
        // Available to a waiting request even if credits take too long.
        agyLastReading = reading

        const creditsOut = await runAgyCommand(
            command,
            ['-p', '/credits', '--output-format', 'json'],
            '/credits',
            env,
            AGY_CREDITS_TIMEOUT_MS,
            useTokenFile
        ).catch(() => null)
        const credits = creditsOut ? parseAgyCreditsCommandJson(creditsOut.stdout) : null
        if (credits !== null && credits > 0) {
            agyLastReading = { ...reading, creditsLabel: `${credits.toLocaleString('en-US')} G1 credits` }
        }
        return agyLastReading
    } catch (error) {
        return failed('error', error instanceof Error ? error.message : 'Failed to query Antigravity quota')
    }
}

/** Joins the running read, or starts one: agy never runs twice at a time for quotas. */
function startAgyRead(command: string, env: NodeJS.ProcessEnv): Promise<AgentQuotaAccount> {
    agyReadInflight ??= readAgyQuota(command, env).then((account) => {
        // A sign-in must show on the next poll, so that verdict is not kept.
        agyRecentRead = account.status === 'unauthenticated'
            ? null
            : { account, expiresAt: Date.now() + CACHE_TTL_MS }
        agyReadInflight = null
        return account
    })
    return agyReadInflight
}

export async function probeAgyQuota(
    env: NodeJS.ProcessEnv = process.env,
    options?: { refresh?: boolean }
): Promise<AgentQuotaAccount> {
    if (!getAgentAvailability('agy', env).available) {
        return {
            agent: 'agy',
            available: false,
            status: 'unavailable',
            buckets: [],
            updatedAt: Date.now()
        }
    }

    const refresh = options?.refresh === true
    if (agyRecentRead && agyRecentRead.expiresAt > Date.now()) {
        if (!refresh) return agyRecentRead.account
        // The user was told to refresh for this result, good or failed: hand it
        // over once instead of making them wait for another slow read.
        if (agyRecentRead.late) {
            agyRecentRead.late = false
            return agyRecentRead.account
        }
    }

    const command = getAgentLaunchCommand('agy', env)
    const joined = agyReadInflight
    // A joined read may have failed before the refresh was asked for, for
    // example before the user signed in, so a refresh then reads once more.
    const read = refresh && joined
        ? joined.then((account) => account.status === 'ok' ? account : startAgyRead(command, env))
        : startAgyRead(command, env)

    let timer: ReturnType<typeof setTimeout> | undefined
    const outOfTime = new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), AGY_RESPONSE_WAIT_MS)
    })
    const account = await Promise.race([read, outOfTime])
    clearTimeout(timer)
    if (account) {
        if (refresh && agyRecentRead) agyRecentRead.late = false
        return account
    }

    // Drop the response this request is about to cache once the read finishes.
    void read.then(() => {
        cachedResponse = null
        if (agyRecentRead) agyRecentRead.late = true
    })
    const now = Date.now()
    if (agyLastReading && now - agyLastReading.updatedAt < AGY_LAST_READING_MAX_AGE_MS) {
        const minutes = Math.max(1, Math.round((now - agyLastReading.updatedAt) / 60_000))
        return { ...agyLastReading, note: `Read about ${minutes} min ago; Antigravity is slow to answer` }
    }
    return {
        agent: 'agy',
        available: true,
        status: 'error',
        buckets: [],
        note: 'Antigravity is slow to answer; refresh again in a moment',
        updatedAt: now
    }
}

type ClaudeControlProbeResult = {
    account: RecordValue | null
    statusRows: Map<string, string>
    /** `rate_limits` from the `get_usage` control response; absent when the CLI did not answer it. */
    rateLimits?: RecordValue | null
}

/**
 * Builds buckets from the `rate_limits` object of the Claude CLI `get_usage`
 * control response (the data behind `/usage`). Utilization is a 0-100 percent.
 */
export function extractClaudeUsageBuckets(rateLimits: unknown): AgentQuotaBucket[] {
    const record = asRecord(rateLimits)
    if (!record) return []
    const buckets: AgentQuotaBucket[] = []
    for (const key of CLAUDE_USAGE_WINDOW_KEYS) {
        const entry = asRecord(record[key])
        const utilization = asFiniteNumber(entry?.utilization)
        if (!entry || utilization === null) continue
        const usedPercent = clampPercent(utilization)
        const { window, label } = describeClaudeRateLimitWindow(key)
        buckets.push({
            id: `claude-${key}`,
            label,
            group: null,
            window,
            usedPercent,
            remainingPercent: clampPercent(100 - usedPercent),
            resetsAt: normalizeResetTimestampMs(entry.resets_at)
        })
    }
    return buckets
}

export function parseClaudeQuotaControlLine(
    line: string,
    target: ClaudeControlProbeResult
): { initDone: boolean; statusDone: boolean; usageDone: boolean } {
    const none = { initDone: false, statusDone: false, usageDone: false }
    const trimmed = line.trim()
    if (!trimmed.startsWith('{')) return none
    let parsed: unknown
    try {
        parsed = JSON.parse(trimmed)
    } catch {
        return none
    }
    const message = asRecord(parsed)
    if (message?.type !== 'control_response') return none
    const response = asRecord(message.response)
    const reqId = asNonEmptyString(response?.request_id)
    const inner = asRecord(response?.response)

    if (reqId === CLAUDE_INIT_REQ_ID) {
        target.account = asRecord(inner?.account)
        return { ...none, initDone: true }
    }
    if (reqId === CLAUDE_USAGE_REQ_ID) {
        // Older CLIs answer with an error response; treat that as "no usage data".
        target.rateLimits = asRecord(inner?.rate_limits)
        return { ...none, usageDone: true }
    }
    if (reqId === CLAUDE_STATUS_REQ_ID) {
        const sections = Array.isArray(inner?.sections) ? inner.sections : []
        for (const rawSection of sections) {
            const section = asRecord(rawSection)
            const rows = Array.isArray(section?.rows) ? section.rows : []
            for (const rawRow of rows) {
                const row = asRecord(rawRow)
                const label = asNonEmptyString(row?.label)
                const value = asNonEmptyString(row?.value)
                if (label && value) {
                    target.statusRows.set(label, value)
                }
            }
        }
        return { ...none, statusDone: true }
    }
    return none
}

function runClaudeStatusProbe(
    executable: string,
    env: NodeJS.ProcessEnv,
    readUsage: boolean
): Promise<ClaudeControlProbeResult> {
    const args = [
        '--print',
        '--input-format', 'stream-json',
        '--output-format', 'stream-json',
        '--verbose',
        '--setting-sources', 'user',
        '--strict-mcp-config',
        '--settings', JSON.stringify({ disableAllHooks: true })
    ]

    return new Promise((resolve, reject) => {
        const child = spawn(executable, args, {
            cwd: homedir(),
            env: withBunRuntimeEnv(env, { allowBunBeBun: false }),
            stdio: ['pipe', 'pipe', 'pipe'],
            shell: false,
            windowsHide: process.platform === 'win32'
        })

        const result: ClaudeControlProbeResult = {
            account: null,
            statusRows: new Map()
        }
        let initDone = false
        let statusDone = false
        let usageDone = !readUsage
        let stdoutBuffer = ''
        let stderr = ''
        let settled = false

        const finish = (cb: () => void) => {
            if (settled) return
            settled = true
            clearTimeout(timer)
            if (child.pid) {
                void (async () => {
                    await killProcessByChildProcess(child, false).catch(() => false)
                    await killProcessByChildProcess(child, true).catch(() => false)
                })()
            }
            cb()
        }

        const timer = setTimeout(() => {
            finish(() => {
                if (initDone || statusDone) {
                    resolve(result)
                } else {
                    reject(new Error('Claude status probe timed out'))
                }
            })
        }, CLAUDE_PROBE_TIMEOUT_MS)

        child.stdout?.on('data', (chunk) => {
            stdoutBuffer += chunk.toString()
            let idx = stdoutBuffer.indexOf('\n')
            while (idx !== -1 && !settled) {
                const line = stdoutBuffer.slice(0, idx)
                stdoutBuffer = stdoutBuffer.slice(idx + 1)
                idx = stdoutBuffer.indexOf('\n')
                const step = parseClaudeQuotaControlLine(line, result)
                if (step.initDone) initDone = true
                if (step.statusDone) statusDone = true
                if (step.usageDone) usageDone = true
                if (initDone && statusDone && usageDone) {
                    finish(() => resolve(result))
                    return
                }
            }
        })
        child.stderr?.on('data', (chunk) => {
            stderr += chunk.toString()
        })
        child.on('error', (error) => {
            finish(() => reject(error))
        })
        child.on('close', (code) => {
            finish(() => {
                if (initDone || statusDone) {
                    resolve(result)
                } else {
                    reject(new Error(stderr.trim() || `Claude exited with code ${code ?? 'unknown'}`))
                }
            })
        })
        child.stdin?.on('error', () => { /* handled via close */ })
        child.stdin?.write(
            `${JSON.stringify({ type: 'control_request', request_id: CLAUDE_INIT_REQ_ID, request: { subtype: 'initialize' } })}\n`
            + `${JSON.stringify({ type: 'control_request', request_id: CLAUDE_STATUS_REQ_ID, request: { subtype: 'get_status' } })}\n`
            + (readUsage
                ? `${JSON.stringify({ type: 'control_request', request_id: CLAUDE_USAGE_REQ_ID, request: { subtype: 'get_usage', skip_behaviors: true } })}\n`
                : '')
        )
    })
}

function computeProbedClaudeAccountKey(params: {
    email: string | null
    accountUuid?: string | null
    baseUrl: string | null
    organization: string | null
}): string | null {
    if (params.email) return `acct:${params.email.toLowerCase()}`
    if (params.accountUuid) return `acct:${params.accountUuid.toLowerCase()}`
    if (params.baseUrl) return `url:${params.baseUrl.toLowerCase()}`
    if (params.organization) return `org:${params.organization.toLowerCase()}`
    return null
}

/** The last `get_usage` answer. Sessions and a restarted runner have it from the shared folder. */
function getClaudeAnswer(accountKey: string, persisted: PersistedLiveQuotaState): LiveClaudeBucketRecord[] {
    return liveClaudeAnswers.get(accountKey) ?? persisted.claudeAnswers?.[accountKey] ?? []
}

/** The values of these accounts from events and `get_usage` answers, also of windows that have reset. */
function listClaudeRecords(
    persisted: PersistedLiveQuotaState,
    accountKeys: ReadonlySet<string>
): LiveClaudeBucketRecord[] {
    const answered = [...accountKeys].flatMap((accountKey) => getClaudeAnswer(accountKey, persisted))
    const answeredAt = Math.max(0, ...answered.map((entry) => entry.updatedAt))
    return [
        ...Object.values(persisted.claudeBuckets ?? {}),
        ...liveClaudeBuckets.values(),
        ...answered
    ].filter((entry) => accountKeys.has(entry.accountKey) && (
        // An answer lists all plan windows, so an older value is void even if the answer lacks its window.
        entry.updatedAt >= answeredAt || !CLAUDE_USAGE_WINDOW_KEYS.includes(entry.rateLimitType)
    ))
}

/** The newest value of each window that has not reset since, plan windows first. */
function pickActiveClaudeRecords(records: LiveClaudeBucketRecord[]): LiveClaudeBucketRecord[] {
    const now = Date.now()
    const newest = new Map<string, LiveClaudeBucketRecord>()
    for (const entry of records) {
        if (entry.resetsAt && entry.resetsAt <= now) continue
        const existing = newest.get(entry.rateLimitType)
        if (!existing || entry.updatedAt >= existing.updatedAt) {
            newest.set(entry.rateLimitType, entry)
        }
    }
    return [
        ...CLAUDE_USAGE_WINDOW_KEYS.flatMap((key) => newest.get(key) ?? []),
        ...[...newest.values()].filter((entry) => !CLAUDE_USAGE_WINDOW_KEYS.includes(entry.rateLimitType))
    ]
}

function toClaudeBuckets(records: LiveClaudeBucketRecord[]): AgentQuotaBucket[] {
    return records.map(({
        updatedAt: _updatedAt,
        accountKey: _accountKey,
        rateLimitType: _rateLimitType,
        ...bucket
    }) => bucket)
}

/**
 * The last answer Claude stored. It uses it again for a minute, and for an hour when the
 * endpoint refuses, and reports success each time.
 */
function readClaudeStoredUsage(env: NodeJS.ProcessEnv): { storedAt: number; buckets: AgentQuotaBucket[] } | null {
    const stored = asRecord(readClaudeConfig(env)?.cachedUsageUtilization)
    const storedAt = asFiniteNumber(stored?.fetchedAtMs)
    return storedAt === null ? null : { storedAt, buckets: extractClaudeUsageBuckets(stored?.utilization) }
}

/** Remember an answer. Two reads can overlap, such as a refresh and a poll; the later one counts. */
function storeClaudeAnswer(env: NodeJS.ProcessEnv, accountKey: string, windows: LiveClaudeBucketRecord[]): void {
    const last = liveClaudeAnswers.get(accountKey)
    if (last && last[0].updatedAt > windows[0].updatedAt) return
    liveClaudeAnswers.set(accountKey, windows)
    const dirPath = resolveLiveQuotaStateDir(env)
    if (dirPath) {
        writeAtomicJsonFile(join(dirPath, `claude-usage-${shortHash(accountKey)}.json`), { windows })
    }
}

/** Remember when an account was asked. Overlapping reads can end in any order. */
function noteClaudeUsageRead(accountKey: string, askedAt: number): void {
    claudeAskedAt.set(accountKey, Math.max(askedAt, claudeAskedAt.get(accountKey) ?? 0))
}

function needsClaudeUsageRead(env: NodeJS.ProcessEnv, accountKey: string): boolean {
    const now = Date.now()
    const persisted = readPersistedLiveQuotaState(env)
    const records = listClaudeRecords(persisted, new Set([accountKey]))
        .filter((entry) => CLAUDE_USAGE_WINDOW_KEYS.includes(entry.rateLimitType))
    // After an answer, only the windows in it or in later events belong to the plan.
    const windows = getClaudeAnswer(accountKey, persisted).length > 0
        ? new Set(records.map((entry) => entry.rateLimitType))
        : new Set(CLAUDE_USAGE_WINDOW_KEYS)
    const recent = pickActiveClaudeRecords(records).filter((entry) => now - entry.updatedAt < CLAUDE_USAGE_MAX_AGE_MS)
    if (recent.length === windows.size) return false

    // A failed read counts too, it may have been one request too many. Only a reset makes the
    // last values wrong at once.
    const askedAt = claudeAskedAt.get(accountKey) ?? 0
    const hasResetSince = records.some(({ resetsAt }) => resetsAt && resetsAt > askedAt && resetsAt <= now)
    return hasResetSince || now - askedAt >= CLAUDE_USAGE_MAX_AGE_MS
}

/** The age of the plan windows, if a request should have got newer ones. */
function describeClaudeUsageAge(records: LiveClaudeBucketRecord[], requestedAt: number, refresh: boolean): string | null {
    const ageMs = Math.max(0, ...records
        .filter((entry) => CLAUDE_USAGE_WINDOW_KEYS.includes(entry.rateLimitType))
        .map((entry) => requestedAt - entry.updatedAt))
    if (ageMs < (refresh ? CACHE_TTL_MS : CLAUDE_USAGE_MAX_AGE_MS)) return null
    const minutes = Math.max(1, Math.round(ageMs / 60_000))
    const age = minutes < 120 ? `${minutes} min` : `${Math.round(minutes / 60)} h`
    return `Read about ${age} ago; Claude gave no newer values`
}

let claudeStatusProbeOverrideForTests: typeof runClaudeStatusProbe | null = null

export function _setClaudeStatusProbeForTests(fn: typeof runClaudeStatusProbe | null): void {
    claudeStatusProbeOverrideForTests = fn
}

/** The probe runs in the home directory, so its Claude looks for a relative config directory there. */
function resolveClaudeProbeEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
    const configDir = asNonEmptyString(env.CLAUDE_CONFIG_DIR)
    return configDir && !isAbsolute(configDir) ? { ...env, CLAUDE_CONFIG_DIR: join(homedir(), configDir) } : env
}

export async function probeClaudeQuota(
    runnerEnv: NodeJS.ProcessEnv = process.env,
    options?: { refresh?: boolean }
): Promise<AgentQuotaAccount> {
    const env = resolveClaudeProbeEnv(runnerEnv)
    const updatedAt = Date.now()
    const availability = getAgentAvailability('claude', env)
    if (!availability.available) {
        return {
            agent: 'claude',
            available: false,
            status: 'unavailable',
            buckets: [],
            updatedAt
        }
    }

    const sessionAccountKey = resolveClaudeSessionAccountKey(env) ?? ''
    const refresh = options?.refresh === true
    const readUsage = refresh || needsClaudeUsageRead(env, sessionAccountKey)
    const storedBefore = readClaudeStoredUsage(env)
    try {
        const probeRunner = claudeStatusProbeOverrideForTests ?? runClaudeStatusProbe
        const executable = claudeStatusProbeOverrideForTests ? 'claude' : getDefaultClaudeCodePath(env)
        const probe = await probeRunner(executable, env, readUsage)
        if ((resolveClaudeSessionAccountKey(env) ?? '') !== sessionAccountKey) {
            // The login changed meanwhile, so the answer can be for either account.
            return await probeClaudeQuota(env, options)
        }
        const answer = extractClaudeUsageBuckets(probe.rateLimits)
        // Another read can have replaced the stored values that Claude answered with.
        const stored = [readClaudeStoredUsage(env), storedBefore]
            .find((entry) => isDeepStrictEqual(entry?.buckets, answer))
        const storedAt = stored && stored.storedAt < updatedAt ? stored.storedAt : null
        // Stored values can be from another organization of the login, and Claude doesn't tell.
        const usageBuckets = storedAt === null ? answer : []
        const isReused = storedAt !== null && updatedAt - storedAt < CLAUDE_USAGE_REUSE_MS
        if (readUsage && !isReused) noteClaudeUsageRead(sessionAccountKey, updatedAt)

        const rows = probe.statusRows
        const account = probe.account

        const loginRow = rows.get('Login')
        if (loginRow && loginRow.toLowerCase().startsWith('expired')) {
            return {
                agent: 'claude',
                available: true,
                status: 'unauthenticated',
                accountLabel: rows.get('Email') ?? null,
                buckets: [],
                note: loginRow,
                updatedAt
            }
        }

        const email = rows.get('Email') ?? asNonEmptyString(account?.email)
        const baseUrl = rows.get('Anthropic base URL')
            ?? rows.get('Gateway URL')
            ?? rows.get('Bedrock base URL')
            ?? rows.get('Vertex base URL')
            ?? asNonEmptyString(env.ANTHROPIC_BASE_URL)
        const loginMethod = rows.get('Login method')
            ?? asNonEmptyString(account?.subscriptionType)
        const authTokenSource = rows.get('Auth token')
            ?? rows.get('API key')
            ?? asNonEmptyString(account?.tokenSource)
        const apiProvider = rows.get('API provider')
            ?? asNonEmptyString(account?.apiProvider)
        const organization = rows.get('Organization')

        if (!email && !authTokenSource && !loginMethod && !baseUrl) {
            return {
                agent: 'claude',
                available: true,
                status: 'unauthenticated',
                buckets: [],
                note: 'Not signed in to Claude Code',
                updatedAt
            }
        }

        const probedAccountKey = computeProbedClaudeAccountKey({
            email: email ?? null,
            accountUuid: asNonEmptyString(account?.accountUuid),
            baseUrl: baseUrl ?? null,
            organization: organization ?? null
        })
        const allowedKeys = new Set<string>()
        if (probedAccountKey) {
            // The probe reports the organization only by name, the session key has its id.
            const isSessionAccount = sessionAccountKey.split(' org:')[0] === probedAccountKey
            allowedKeys.add(isSessionAccount ? sessionAccountKey : probedAccountKey)
        }
        const envCredKey = resolveClaudeEnvCredentialKey(env)
        if (envCredKey) {
            allowedKeys.add(envCredKey)
        }
        if (allowedKeys.size === 0) {
            allowedKeys.add(sessionAccountKey)
        }

        if (usageBuckets.length > 0) {
            const accountKey = allowedKeys.has(sessionAccountKey) ? sessionAccountKey : [...allowedKeys][0]
            storeClaudeAnswer(env, accountKey, usageBuckets.map((bucket) => ({
                ...bucket,
                rateLimitType: bucket.id.replace(/^claude-/, ''),
                accountKey,
                updatedAt
            })))
        }
        const records = pickActiveClaudeRecords(listClaudeRecords(readPersistedLiveQuotaState(env), allowedKeys))
        const buckets = toClaudeBuckets(records)

        const isCustomProvider = Boolean(baseUrl) || (apiProvider !== null && apiProvider !== 'firstParty') || (!loginMethod && Boolean(authTokenSource))
        const accountLabel = email ?? baseUrl ?? organization ?? authTokenSource
        const planLabel = loginMethod
            ? loginMethod.replace(/\s+account$/i, '')
            : authTokenSource ?? apiProvider ?? null

        if (isCustomProvider && buckets.length === 0) {
            const noteParts: string[] = []
            if (baseUrl) noteParts.push(`Endpoint: ${baseUrl}`)
            if (authTokenSource) noteParts.push(`Auth: ${authTokenSource}`)
            return {
                agent: 'claude',
                available: true,
                status: 'custom_provider',
                accountLabel,
                planLabel,
                buckets: [],
                note: noteParts.join(' · ') || 'Custom provider endpoint (no fixed subscription window)',
                updatedAt
            }
        }

        return {
            agent: 'claude',
            available: true,
            status: 'ok',
            accountLabel,
            planLabel,
            buckets,
            note: buckets.length === 0
                ? 'Quota utilization updates on the next Claude turn'
                : describeClaudeUsageAge(records, updatedAt, refresh),
            updatedAt
        }
    } catch (error) {
        if (readUsage) noteClaudeUsageRead(sessionAccountKey, updatedAt)
        return {
            agent: 'claude',
            available: true,
            status: 'error',
            buckets: toClaudeBuckets(pickActiveClaudeRecords(
                listClaudeRecords(readPersistedLiveQuotaState(env), new Set([sessionAccountKey]))
            )),
            note: error instanceof Error ? error.message : 'Failed to query Claude status',
            updatedAt
        }
    }
}

export async function getAgentQuotasResponse(options?: {
    refresh?: boolean
    env?: NodeJS.ProcessEnv
    probeTimeoutMs?: number
}): Promise<AgentQuotasResponse> {
    const refresh = options?.refresh === true
    const env = options?.env ?? process.env
    const probeTimeoutMs = options?.probeTimeoutMs ?? DEFAULT_PROVIDER_PROBE_TIMEOUT_MS
    const now = Date.now()
    const latestLiveUpdateAt = getLatestLiveQuotaUpdateAt(env)

    if (
        !refresh
        && cachedResponse
        && cachedResponse.expiresAt > now
        && latestLiveUpdateAt <= cachedResponse.startedAt
    ) {
        return cachedResponse.response
    }

    if (!refresh && inflightPromise) {
        return await inflightPromise
    }

    const startedAt = Date.now()
    const promise = (async (): Promise<AgentQuotasResponse> => {
        const accounts = await Promise.all([
            probeCodexQuota(env, probeTimeoutMs),
            probeAgyQuota(env, { refresh }),
            probeClaudeQuota(env, { refresh }),
            probeCursorQuota(env, probeTimeoutMs)
        ])
        const agyReadAt = accounts[1].updatedAt
        const fetchedAt = Date.now()
        const response: AgentQuotasResponse = {
            accounts,
            fetchedAt
        }
        cachedResponse = {
            startedAt,
            // An earlier Antigravity reading must not outlive its own age limit here.
            expiresAt: Math.min(fetchedAt + CACHE_TTL_MS, agyReadAt + AGY_LAST_READING_MAX_AGE_MS),
            response
        }
        return response
    })().finally(() => {
        if (inflightPromise === promise) {
            inflightPromise = null
        }
    })

    inflightPromise = promise
    return await promise
}

export function _resetAgentQuotasCacheForTests(): void {
    cachedResponse = null
    inflightPromise = null
    liveClaudeBuckets.clear()
    liveClaudeAnswers.clear()
    claudeAskedAt.clear()
    claudeLoginKey = null
    earlierClaudeLogins.clear()
    liveAgyTierLabel = null
    agyRecentRead = null
    agyLastReading = null
    agyReadInflight = null
    claudeStatusProbeOverrideForTests = null
}
