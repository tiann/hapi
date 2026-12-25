/**
 * Inline media bridge diagnostics (display_image / display_video / display_media / display_links + helper script).
 */

import chalk from 'chalk'
import { existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { resolveHapiHomeDir } from '@/configuration'
import { isBunCompiled, projectPath } from '@/projectPath'
import { cursorHapiMcpServerId } from '@/cursor/utils/cursorMcpOverlay'
import { buildDisplayLinksToolName } from '@hapi/protocol'
import {
    displayLinksHubFetch,
    probeDisplayLinksCredentialAccepted,
    probeDisplayLinksPaintBase,
    resolveDisplayLinksPublishContext,
    type DisplayLinksCredentialState,
    type DisplayLinksPublishContext,
} from '@/commands/displayLinks'

/**
 * Conditions under which doctor may report display-links publishable from the
 * current terminal. A missing precondition is a failed item in this list.
 */
export const DISPLAY_LINKS_PUBLISH_CONDITIONS = [
    'owningSessionResolved',
    'listenerAdvertised',
    'listenerReachable',
    'credentialAccessible',
    'credentialAccepted',
] as const

export type DisplayLinksPublishCondition = (typeof DISPLAY_LINKS_PUBLISH_CONDITIONS)[number]

export type DisplayLinksPublishReadiness = {
    owningSessionId: string | null
    conditions: Record<DisplayLinksPublishCondition, boolean>
    publishable: boolean
    credentialAbsent: boolean
    credentialRejected: boolean
}

const DISPLAY_LINKS_PUBLISH_LABELS: Record<DisplayLinksPublishCondition, string> = {
    owningSessionResolved: 'owning session resolved',
    listenerAdvertised: 'listener advertised for the owning session',
    listenerReachable: 'listener reachable and identifies the owning session',
    credentialAccessible: 'session credential readable or mintable from this home',
    credentialAccepted: 'listener accepts this terminal credential',
}

function emptyPublishConditions(): Record<DisplayLinksPublishCondition, boolean> {
    return {
        owningSessionResolved: false,
        listenerAdvertised: false,
        listenerReachable: false,
        credentialAccessible: false,
        credentialAccepted: false,
    }
}

export async function evaluateDisplayLinksPublishReadiness(
    context: {
        owningSessionId: string | null
        candidates: string[]
        credential: DisplayLinksCredentialState
    },
): Promise<DisplayLinksPublishReadiness> {
    const conditions = emptyPublishConditions()
    const owningId = context.owningSessionId?.trim() || null
    const unreadiness = (
        credentialAbsent = false,
        credentialRejected = false,
    ): DisplayLinksPublishReadiness => ({
        owningSessionId: owningId,
        conditions,
        publishable: false,
        credentialAbsent,
        credentialRejected,
    })
    conditions.owningSessionResolved = Boolean(owningId)
    if (!owningId) {
        return { ...unreadiness(), owningSessionId: null }
    }

    // Consume the candidate list resolved with the publish context.
    const candidates = context.candidates
    conditions.listenerAdvertised = candidates.length > 0
    if (candidates.length === 0) {
        return unreadiness()
    }

    let selected: string | null = null
    for (const paintBase of candidates) {
        try {
            await probeDisplayLinksPaintBase(paintBase, owningId)
            selected = paintBase
            conditions.listenerReachable = true
            break
        } catch {
            // Stale dedicated URL falls through to the MCP candidate, matching publish.
        }
    }
    if (!selected) {
        return unreadiness()
    }

    conditions.credentialAccessible = context.credential.accessible
    if (!conditions.credentialAccessible) {
        return unreadiness()
    }

    const token = context.credential.token
    if (!token) {
        return unreadiness(true, false)
    }

    try {
        await probeDisplayLinksCredentialAccepted(selected, owningId, token)
        conditions.credentialAccepted = true
    } catch (error) {
        conditions.credentialAccepted = false
        const message = error instanceof Error ? error.message : String(error)
        return unreadiness(false, /rejected this terminal credential/.test(message))
    }

    const publishable = DISPLAY_LINKS_PUBLISH_CONDITIONS.every((name) => conditions[name])
    return {
        owningSessionId: owningId,
        conditions,
        publishable,
        credentialAbsent: false,
        credentialRejected: false,
    }
}

export type InlineMediaDoctorCheck = {
    ok: boolean
    label: string
    detail: string
}

export type InlineMediaSessionBridge = {
    id: string
    prefix: string
    flavor: string | null
    hapiMcpUrl: string | null
    hapiDisplayLinksUrl: string | null
    listShowsMcpUrl: boolean
    path: string | null
    name: string | null
}

/**
 * Repo root used to locate the shell-fallback helper script.
 *
 * A Bun-compiled (packaged) install has no repo checkout: `projectPath()` resolves inside
 * Bun's virtual filesystem (`B:/~BUN/root` on Windows, `/$bunfs/root` elsewhere) and
 * `resolve()` clamps at that virtual drive root, so deriving any path from it yields
 * something like `B:\scripts\tooling\...`, which exists on no real volume. Report the
 * absence of a checkout instead of inventing an element of one.
 */
function repoRootFromCli(): string | null {
    if (isBunCompiled()) {
        return null
    }
    return resolve(projectPath(), '..')
}

/** Absolute path to the shell-fallback helper script, or null when this install has no repo checkout. */
export function inlineMediaHelperScriptPath(): string | null {
    const repoRoot = repoRootFromCli()
    return repoRoot === null ? null : join(repoRoot, 'scripts/tooling/hapi-display-image.mjs')
}

function mcpSdkResolvable(): boolean {
    const repoRoot = repoRootFromCli()
    if (repoRoot === null) {
        return false
    }
    const candidates = [
        join(projectPath(), 'node_modules/@modelcontextprotocol/sdk/package.json'),
        join(repoRoot, 'node_modules/@modelcontextprotocol/sdk/package.json'),
    ]
    return candidates.some((p) => existsSync(p))
}

/** POSIX-safe single-quote wrapping (handles embedded quotes). */
export function shellSingleQuote(value: string): string {
    return `'${value.replaceAll("'", "'\"'\"'")}'`
}

function asRecord(value: unknown): Record<string, unknown> | null {
    return value !== null && typeof value === 'object' ? value as Record<string, unknown> : null
}

function sessionDisplayName(metadata: Record<string, unknown> | null): string | null {
    if (!metadata) return null
    const name = metadata.name
    return typeof name === 'string' ? name : null
}

export function formatInlineMediaCommand(
    scriptPath: string,
    sessionPrefix: string,
    samplePath = '/absolute/path/to/image.png'
): string {
    const scriptDir = resolve(scriptPath, '..', '..', '..')
    const q = shellSingleQuote
    // The helper reads the session credential from HAPI_HOME. Pass it resolved: a
    // relative value would change meaning after the cd, and an argument works in
    // PowerShell too, unlike `VAR=value command`.
    const home = process.env.HAPI_HOME ? `--hapi-home ${q(resolveHapiHomeDir())} ` : ''
    return `cd ${q(scriptDir)} && bun scripts/tooling/hapi-display-image.mjs ${home}${q(sessionPrefix)} ${q(samplePath)} "title"`
}

function bridgeFromSession(
    session: Record<string, unknown> | null,
    fallbackId: string | null,
): { id: string, hapiDisplayLinksUrl: string | null, hapiMcpUrl: string | null } | null {
    if (!session) {
        return null
    }
    const metadata = asRecord(session.metadata)
    const id = typeof session.id === 'string' ? session.id : fallbackId
    if (!id) {
        return null
    }
    return {
        id,
        hapiMcpUrl: metadata && typeof metadata.hapiMcpUrl === 'string' ? metadata.hapiMcpUrl : null,
        hapiDisplayLinksUrl: metadata && typeof metadata.hapiDisplayLinksUrl === 'string'
            ? metadata.hapiDisplayLinksUrl
            : null,
    }
}

export async function collectInlineMediaSessionBridges(
    headers: Record<string, string>,
    hubBase: string,
): Promise<InlineMediaSessionBridge[]> {
    const listRes = await displayLinksHubFetch(`${hubBase}/api/sessions?limit=200`, {
        headers,
    })
    if (!listRes.ok) {
        throw new Error(`sessions list failed: ${listRes.status}`)
    }
    const listBody = (await listRes.json()) as { sessions?: unknown[] }
    const sessions = Array.isArray(listBody.sessions) ? listBody.sessions : []
    const active = sessions.filter((s) => asRecord(s)?.active === true)

    const bridges: InlineMediaSessionBridge[] = []
    for (const row of active) {
        const summary = asRecord(row)
        if (!summary || typeof summary.id !== 'string') continue
        const listMeta = asRecord(summary.metadata)
        const listMcp = listMeta && typeof listMeta.hapiMcpUrl === 'string' ? listMeta.hapiMcpUrl : null

        const detailRes = await displayLinksHubFetch(
            `${hubBase}/api/sessions/${encodeURIComponent(summary.id)}`,
            { headers },
        )
        if (!detailRes.ok) continue
        const detailBody = (await detailRes.json()) as { session?: unknown }
        const detailRow = asRecord(detailBody.session) ?? asRecord(detailBody)
        const detailMeta = asRecord(detailRow?.metadata)
        const detailMcp = detailMeta && typeof detailMeta.hapiMcpUrl === 'string' ? detailMeta.hapiMcpUrl : null
        const detailDisplayLinks = detailMeta && typeof detailMeta.hapiDisplayLinksUrl === 'string'
            ? detailMeta.hapiDisplayLinksUrl
            : null
        const flavor = detailMeta && typeof detailMeta.flavor === 'string' ? detailMeta.flavor : null
        const path = detailMeta && typeof detailMeta.path === 'string' ? detailMeta.path : null

        bridges.push({
            id: summary.id,
            prefix: summary.id.slice(0, 8),
            flavor,
            hapiMcpUrl: detailMcp,
            hapiDisplayLinksUrl: detailDisplayLinks,
            listShowsMcpUrl: listMcp !== null,
            path,
            name: sessionDisplayName(detailMeta),
        })
    }
    return bridges
}

export async function runDoctorInlineMedia(): Promise<number> {
    console.log(chalk.bold.cyan('\n🖼️  hapi inline media doctor\n'))

    const checks: InlineMediaDoctorCheck[] = []
    const helperScriptPath = inlineMediaHelperScriptPath()
    const helperScriptExists = helperScriptPath !== null && existsSync(helperScriptPath)

    let helperScriptDetail: string
    if (helperScriptPath === null) {
        helperScriptDetail = 'not applicable (packaged install — use the MCP tools)'
    } else if (helperScriptExists) {
        helperScriptDetail = helperScriptPath
    } else {
        helperScriptDetail = `missing: ${helperScriptPath} (optional outside source checkout)`
    }
    checks.push({
        ok: helperScriptExists,
        label: 'Helper script (repo image shell fallback)',
        detail: helperScriptDetail,
    })

    const sdkOk = mcpSdkResolvable()
    checks.push({
        ok: sdkOk,
        label: '@modelcontextprotocol/sdk (repo image shell fallback)',
        detail: helperScriptPath === null
            ? 'not applicable (packaged install)'
            : (sdkOk ? 'resolvable from cli or repo root' : 'not found — optional outside source checkout'),
    })

    // Packaged installs ship `hapi display-links` (loopback POST); only the
    // image helper script requires a source checkout.
    checks.push({
        ok: true,
        label: 'display-links shell command',
        detail: 'hapi display-links <href> [title]',
    })

    const envSessionId = process.env.HAPI_SESSION_ID
    if (envSessionId) {
        checks.push({
            ok: true,
            label: 'HAPI_SESSION_ID',
            detail: envSessionId,
        })
    }

    let context: DisplayLinksPublishContext | null = null
    try {
        // Same resolved publish context the shell publisher uses. Doctor does
        // not re-derive hub base, token, headers, session, or candidates.
        context = await resolveDisplayLinksPublishContext({
            interactive: false,
            requireSession: false,
        })
    } catch {
        context = null
    }
    const jwt = context?.jwt ?? null
    const hubBase = context?.hubBase ?? ''
    checks.push({
        ok: jwt !== null,
        label: 'Hub auth',
        detail: jwt ? hubBase : 'CLI_API_TOKEN missing or auth failed',
    })

    for (const check of checks) {
        const mark = check.ok
            ? chalk.green('✓')
            : (check.label === 'Hub auth' ? chalk.red('✗') : chalk.yellow('○'))
        console.log(`${mark} ${check.label}: ${chalk.gray(check.detail)}`)
    }

    if (!jwt || !context) {
        console.log(chalk.red('\nCannot probe sessions without hub auth.\n'))
        return 1
    }

    let bridges: InlineMediaSessionBridge[] = []
    try {
        bridges = await collectInlineMediaSessionBridges(context.headers, hubBase)
    } catch (error) {
        // Overview is display only. A list failure must not decide readiness.
        const msg = error instanceof Error ? error.message : String(error)
        console.log(chalk.yellow(`\n⚠ Session overview unavailable: ${msg}\n`))
        bridges = []
    }

    const withBridge = bridges.filter((b) => b.hapiMcpUrl)
    const listOmitsMcp = bridges.some((b) => b.hapiMcpUrl && !b.listShowsMcpUrl)
    // The repo shell fallback needs an actual checkout: helper script present and its MCP SDK resolvable.
    const shellFallbackScriptPath = helperScriptExists && sdkOk ? helperScriptPath : null

    console.log(chalk.bold('\nActive sessions'))
    if (bridges.length === 0) {
        console.log(chalk.yellow('  No active sessions on hub.'))
    } else {
        for (const b of bridges) {
            const bridgeMark = b.hapiMcpUrl
                ? chalk.green('bridge')
                : (b.hapiDisplayLinksUrl ? chalk.green('shell') : chalk.yellow('no bridge'))
            const title = b.name ?? b.path ?? b.id
            console.log(
                `  ${chalk.blue(b.prefix)} ${bridgeMark} ${chalk.gray(title)}`
                + (b.flavor ? chalk.gray(` (${b.flavor})`) : '')
            )
            if (b.hapiMcpUrl) {
                console.log(chalk.gray(`    mcp: ${b.hapiMcpUrl}`))
                if (shellFallbackScriptPath) {
                    console.log(chalk.gray(`    ${formatInlineMediaCommand(shellFallbackScriptPath, b.prefix)}`))
                }
            }
            if (b.hapiDisplayLinksUrl) {
                console.log(chalk.gray(`    display-links advertised: ${b.hapiDisplayLinksUrl}`))
                console.log(chalk.gray('    run hapi display-links <href> [title] inside the target wrapped session'))
            }
        }
    }

    if (listOmitsMcp) {
        console.log(chalk.yellow(
            '\n⚠ Some active sessions have hapiMcpUrl on detail GET but not on list — upgrade hub or use per-session GET.'
        ))
    }

    const cursorSessions = withBridge.filter((b) => b.flavor === 'cursor')
    if (cursorSessions.length > 0) {
        console.log(chalk.bold('\nCursor ACP'))
        console.log(chalk.gray('  Cursor ignores session/new mcpServers. Remote sessions use ~/.cursor/mcp.json + `agent mcp enable hapi-<sessionId>`.'))
        console.log(chalk.gray('  Tool names are bare: display_image, display_video, display_media, change_title (not hapi_display_image).'))
        console.log(chalk.gray('  display_links MCP is Cursor-only and per-session: hapi_<sessionId>_display_links (requires sessionId); shell uses POST /display-links on all flavors.'))
        console.log(chalk.gray('  Overlay check from a normal terminal lacks HAPI_CURSOR_ORIGIN_SESSION_ID, so the bridge withholds display_links there — confirm discovery inside the running HAPI Cursor ACP session.'))
        for (const session of cursorSessions) {
            const serverId = cursorHapiMcpServerId(session.id)
            console.log(chalk.gray(`  Overlay check (${session.prefix}): agent mcp list-tools ${serverId}`))
            console.log(chalk.gray(`  Display links tool (${session.prefix}): ${buildDisplayLinksToolName(session.id)} — verify via MCP inside the HAPI Cursor ACP session`))
        }
    }

    console.log(chalk.bold('\nAgent inline path'))
    console.log(chalk.gray('  1. MCP tool display_image / display_video / display_media in the running session (ACP flavors via hapi bridge); display_links MCP is Cursor-only as hapi_<sessionId>_display_links'))
    console.log(chalk.gray('  2. display-links shell (all installs, loopback POST /display-links):'))
    console.log(chalk.green('    hapi display-links <href> [title]'))
    if (shellFallbackScriptPath) {
        console.log(chalk.gray('  3. Image shell fallback (HAPI session id prefix, not cursorSessionId; source checkout):'))
        if (withBridge.length > 0) {
            console.log(chalk.green(`    ${formatInlineMediaCommand(shellFallbackScriptPath, withBridge[0].prefix)}`))
        } else if (envSessionId) {
            console.log(chalk.green(`    ${formatInlineMediaCommand(shellFallbackScriptPath, envSessionId.slice(0, 8))}`))
        } else {
            console.log(chalk.gray(`    ${formatInlineMediaCommand(shellFallbackScriptPath, '<hapi-session-prefix>')}`))
        }
    } else {
        console.log(chalk.gray('  3. Image shell fallback unavailable (packaged install / no repo checkout) — use MCP display_image / display_video / display_media'))
    }

    // Advertised metadata is not current-terminal availability. Doctor reports
    // publishable only when every enumerated condition holds. The owning
    // session comes from the shared publish context, not the capped overview.
    const owningId = context.owningSessionId
    const owningBridge = bridgeFromSession(context.session, owningId)
    const readiness = await evaluateDisplayLinksPublishReadiness(context)
    const shellUsableHere = readiness.publishable
    const listenerReachable = readiness.conditions.listenerReachable
    console.log(chalk.bold('\nDisplay-links publish readiness'))
    for (const name of DISPLAY_LINKS_PUBLISH_CONDITIONS) {
        const passed = readiness.conditions[name]
        const mark = passed ? chalk.green('✓') : chalk.yellow('○')
        console.log(`  ${mark} ${DISPLAY_LINKS_PUBLISH_LABELS[name]}`)
    }
    if (shellUsableHere) {
        console.log(chalk.green('  Shell publishing is available from this terminal for the owning session.'))
    } else if (listenerReachable && !readiness.conditions.credentialAccessible) {
        console.log(chalk.yellow('  Display-links listener is reachable, but the session credential is not ready.'))
    } else if (listenerReachable && readiness.credentialAbsent) {
        console.log(chalk.yellow('  Display-links listener is reachable. The first publish will initialize the credential, and acceptance is unverified.'))
    } else if (listenerReachable && readiness.credentialRejected) {
        console.log(chalk.yellow('  Display-links listener is reachable, but it does not accept this terminal credential.'))
    }

    // Link readiness stays on the owning session from the shared publish context.
    // Image/media availability is a separate diagnostic: an advertised MCP bridge
    // remains success from an ordinary terminal, and a rejected link credential
    // does not hide that media path. Overview media presence is not link readiness.
    // Repo shell helper is optional. Shell publishing is independent of MCP media.
    const dedicatedOnly = !owningBridge?.hapiMcpUrl && Boolean(owningBridge?.hapiDisplayLinksUrl)
    const mediaBridgeAvailable = Boolean(owningBridge?.hapiMcpUrl) || withBridge.length > 0
    const linkRejectedWithoutMedia = readiness.credentialRejected && !mediaBridgeAvailable
    const ok = jwt !== null && !linkRejectedWithoutMedia && (
        shellUsableHere
        || mediaBridgeAvailable
    )

    if (ok) {
        console.log(chalk.green('\n✓ Inline media path available\n'))
        return 0
    }

    if (dedicatedOnly) {
        console.log(chalk.yellow('\n⚠ Dedicated display-links listener is advertised — run hapi display-links inside the target wrapped session.\n'))
    } else if (!mediaBridgeAvailable && !owningBridge?.hapiDisplayLinksUrl && !envSessionId) {
        console.log(chalk.yellow('\n⚠ No active session with hapiMcpUrl or hapiDisplayLinksUrl — start or resume a remote session first.\n'))
    } else {
        console.log(chalk.red('\n✗ Inline media checks failed — fix items marked ✗ above.\n'))
    }
    return 1
}
