import { createHash } from 'node:crypto'
import { readdir, stat } from 'node:fs/promises'
import { join } from 'node:path'
import type { CursorChatStoreStatus } from '@hapi/protocol/apiTypes'
import { cursorConfigDirCandidates } from './cursorConfigDir'

type InspectCursorChatStoreOptions = {
    home: string
    workspacePath: string
    cursorSessionId: string
    /**
     * Cursor config directories to search, in order. Defaults to the ones the
     * launchers use for `home` (CURSOR_CONFIG_DIR, XDG_CONFIG_HOME/cursor,
     * then <home>/.cursor).
     */
    configDirs?: readonly string[]
    /** Config directory recorded for the session (metadata.cursorConfigDir); searched first. */
    recordedConfigDir?: string
    env?: NodeJS.ProcessEnv
}

function isSafeCursorSessionId(value: string): boolean {
    return value !== '.'
        && value !== '..'
        && /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(value)
}

async function isFile(path: string): Promise<boolean> {
    try {
        return (await stat(path)).isFile()
    } catch {
        return false
    }
}

async function hasUniqueLegacyStore(configDir: string, cursorSessionId: string): Promise<boolean> {
    const chatsRoot = join(configDir, 'chats')
    let workspaceDrawers: string[]
    try {
        workspaceDrawers = await readdir(chatsRoot)
    } catch {
        return false
    }

    let matches = 0
    for (const workspaceDrawer of workspaceDrawers) {
        const candidate = join(chatsRoot, workspaceDrawer, cursorSessionId, 'store.db')
        if (await isFile(candidate)) {
            matches += 1
            if (matches > 1) {
                return false
            }
        }
    }
    return matches === 1
}

export async function inspectCursorChatStore(
    options: InspectCursorChatStoreOptions
): Promise<CursorChatStoreStatus> {
    const cursorSessionId = options.cursorSessionId.trim()
    const workspacePath = options.workspacePath
    if (!isSafeCursorSessionId(cursorSessionId) || workspacePath.length === 0) {
        return { onDisk: false, store: null }
    }

    const configDirs = options.configDirs ?? cursorConfigDirCandidates(options.env ?? process.env, options.home, options.recordedConfigDir)
    for (const configDir of configDirs) {
        const status = await inspectConfigDir(configDir, workspacePath, cursorSessionId)
        if (status) return status
    }
    return { onDisk: false, store: null }
}

async function inspectConfigDir(
    configDir: string,
    workspacePath: string,
    cursorSessionId: string
): Promise<CursorChatStoreStatus | null> {
    if (await isFile(join(configDir, 'acp-sessions', cursorSessionId, 'store.db'))) {
        return { onDisk: true, store: 'acp' }
    }

    const workspaceHash = createHash('md5').update(workspacePath).digest('hex')
    if (await isFile(join(configDir, 'chats', workspaceHash, cursorSessionId, 'store.db'))) {
        return { onDisk: true, store: 'legacy' }
    }

    if (await hasUniqueLegacyStore(configDir, cursorSessionId)) {
        return { onDisk: true, store: 'legacy' }
    }

    if (await isFile(join(configDir, 'acp-sessions', cursorSessionId, 'meta.json'))) {
        return { onDisk: true, store: 'empty' }
    }

    return null
}
