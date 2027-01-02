import { lstatSync, realpathSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, sep } from 'node:path'
import { isObject } from '@hapi/protocol'
import type { PermissionOption } from '@hapi/protocol/schemas'
import type { PermissionRequest } from '@/agent/types'
import { validatePath } from '../pathSecurity'
import { isAcpChoiceRequest } from './acpPermissionOptions'
import { hapiPermissionOption } from './permissionOptions'

type Grant = { action: 'allow_edits' | 'allow_same_request'; key: string }

function text(input: Record<string, unknown>, keys: string[]): string | undefined {
    return keys.map((key) => input[key]).find((value): value is string => typeof value === 'string' && value !== '')
}

/** Where a file is, or would be created, with links resolved; null when that is unclear. */
function realLocation(path: string): string | null {
    try {
        return realpathSync.native(path)
    } catch {
        try {
            // It exists but cannot be resolved, such as a link to a missing file.
            if (lstatSync(path, { throwIfNoEntry: false })) return null
        } catch {
            return null
        }
        const parent = dirname(path)
        const realParent = parent === path ? null : realLocation(parent)
        return realParent && join(realParent, basename(path))
    }
}

function isInside(path: string, workingDirectory: string): boolean {
    const directory = realLocation(workingDirectory)
    // Not path.resolve: it would drop `link/..` before the link is followed.
    const target = realLocation(isAbsolute(path) ? path : `${workingDirectory}${sep}${path}`)
    return directory !== null && target !== null && validatePath(target, directory).valid
}

/** What a session approval of this request would cover; null when that cannot be told reliably. */
function grantFor(request: PermissionRequest, workingDirectory: string): Grant | null {
    if (isAcpChoiceRequest(request) || !request.options.some((option) => option.kind === 'allow_once')) return null
    const input = isObject(request.rawInput) ? request.rawInput : {}

    if (request.kind === 'edit') {
        // agy writes its plans for review as files with this field.
        if (input.ArtifactMetadata || !request.paths?.length) return null
        return request.paths.every((path) => isInside(path, workingDirectory))
            ? { action: 'allow_edits', key: 'edit' }
            : null
    }
    if (request.kind === 'execute') {
        // agy only: its commands always start in the session's directory. Requests from
        // Cursor and OpenCode do not say where the command runs, and a `cd` in Grok
        // lasts, so there the same text could later run somewhere else.
        const command = text(input, ['CommandLine'])
        if (!command) return null
        // Not every agy version has these: a named directory, and leaving the sandbox.
        const directory = realLocation(text(input, ['Cwd']) ?? workingDirectory)
        if (!directory) return null
        const parts = ['execute', command, directory, input.BypassSandbox === true]
        return { action: 'allow_same_request', key: JSON.stringify(parts) }
    }
    const isFetch = request.kind === 'fetch' && text(input, ['url', 'Url'])
    const isAgyMcpCall = text(input, ['ServerName']) && text(input, ['ToolName'])
    if (isFetch || isAgyMcpCall) {
        // Free text that agents word anew for every call.
        const { toolSummary: _summary, description: _description, ...rest } = input
        return { action: 'allow_same_request', key: JSON.stringify([request.kind, rest]) }
    }
    return null
}

/**
 * HAPI's own session approvals, for ACP agents that have none. HAPI answers a
 * covered request itself with the agent's one-time option, so nothing is saved
 * by the agent. File edits are covered inside the working directory only. Kept in
 * memory for one conversation.
 */
export class AcpSessionGrants {
    private readonly keys = new Set<string>()

    constructor(private readonly workingDirectory: string) {}

    option(request: PermissionRequest): PermissionOption | null {
        const grant = grantFor(request, this.workingDirectory)
        return grant && hapiPermissionOption(grant.action)
    }

    /** Remembers the approval if `optionId` is the option above. */
    accept(request: PermissionRequest, optionId: string | undefined): boolean {
        const grant = grantFor(request, this.workingDirectory)
        if (!grant || hapiPermissionOption(grant.action).id !== optionId) return false
        this.keys.add(grant.key)
        return true
    }

    covers(request: PermissionRequest): boolean {
        const grant = grantFor(request, this.workingDirectory)
        return grant !== null && this.keys.has(grant.key)
    }

    clear(): void {
        this.keys.clear()
    }
}
