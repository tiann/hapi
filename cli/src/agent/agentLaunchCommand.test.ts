import { describe, expect, it } from 'vitest'
import {
    absolutizeEnvPath,
    absolutizePathEntries,
    cursorSpawnEnv,
    filterEnv,
    pathEnvKey,
} from './agentLaunchCommand'

describe('absolutizePathEntries', () => {
    it('rewrites relative and empty posix entries against the trusted cwd, leaving absolute ones alone', () => {
        const result = absolutizePathEntries('bin:/usr/bin::rel/dir', '/trusted', 'linux')
        expect(result).toBe('/trusted/bin:/usr/bin:/trusted:/trusted/rel/dir')
    })

    it('rewrites relative win32 entries, including a leading drive-relative entry, against the trusted cwd', () => {
        const result = absolutizePathEntries('bin;C:\\Windows;C:bin', 'C:\\trusted', 'win32')
        expect(result.split(';')).toEqual(['C:\\trusted\\bin', 'C:\\Windows', 'C:\\trusted\\bin'])
    })

    it('splits win32 PATH on the win32 delimiter even when the host OS is posix', () => {
        const result = absolutizePathEntries('bin;rel', 'C:\\trusted', 'win32')
        expect(result).toBe('C:\\trusted\\bin;C:\\trusted\\rel')
    })

    it('splits posix PATH on `:` even when invoked with an explicit non-win32 platform on a win32 host', () => {
        const result = absolutizePathEntries('rel:/abs', '/trusted', 'linux')
        expect(result).toBe('/trusted/rel:/abs')
    })

    it('preserves a quoted win32 entry containing a space after rewriting it', () => {
        const result = absolutizePathEntries('"rel dir"', 'C:\\trusted', 'win32')
        expect(result).toBe('"C:\\trusted\\rel dir"')
    })

    it('does not let an absolute quoted win32 entry get silently destroyed', () => {
        const result = absolutizePathEntries('"C:\\Program Files\\x"', 'C:\\trusted', 'win32')
        expect(result).toBe('"C:\\Program Files\\x"')
    })

    it('does not quote a rewritten posix PATH entry when the trusted cwd contains spaces', () => {
        const result = absolutizePathEntries('bin:/usr/bin', '/trusted dir', 'linux')
        expect(result).toBe('/trusted dir/bin:/usr/bin')
        expect(result.includes('"')).toBe(false)
    })

    it('qualifies a drive-rooted win32 PATH entry against the trusted resolve directory', () => {
        const result = absolutizePathEntries('\\Tools;C:\\Windows', 'C:\\trusted', 'win32')
        expect(result.split(';')).toEqual(['C:\\Tools', 'C:\\Windows'])
    })
})

describe('pathEnvKey', () => {
    it('finds PATH case-insensitively, matching how Windows commonly stores it as Path', () => {
        expect(pathEnvKey({ Path: 'C:\\Windows' })).toBe('Path')
        expect(pathEnvKey({ PATH: '/usr/bin' })).toBe('PATH')
    })

    it('falls back to PATH when no path-like key exists', () => {
        expect(pathEnvKey({ HOME: '/home/x' })).toBe('PATH')
    })
})

describe('absolutizeEnvPath', () => {
    it('rewrites a Windows-cased Path entry even though a plain object copy of process.env loses case-insensitive access', () => {
        const env = { Path: 'rel' }
        const result = absolutizeEnvPath(env, 'C:\\trusted', 'win32')
        expect(result).toEqual({ Path: 'C:\\trusted\\rel' })
    })

    it('is a no-op when the env carries no PATH at all', () => {
        const env = { HOME: '/home/x' }
        expect(absolutizeEnvPath(env, '/trusted', 'linux')).toBe(env)
    })
})

describe('filterEnv', () => {
    it('drops undefined entries so the result is safe to spread into a string-only env', () => {
        const env = { PATH: '/usr/bin', HAPI_UNSET: undefined } as NodeJS.ProcessEnv
        expect(filterEnv(env)).toEqual({ PATH: '/usr/bin' })
    })
})

describe('cursorSpawnEnv', () => {
    it('disables Windows cwd executable lookup for .cmd/.bat launchers only', () => {
        const env = { PATH: 'C:\\Windows\\System32' }
        expect(cursorSpawnEnv('/opt/cursor/agent.cmd', env, 'win32')).toEqual({
            PATH: 'C:\\Windows\\System32',
            NoDefaultCurrentDirectoryInExePath: '1',
        })
        expect(cursorSpawnEnv('/opt/cursor/agent.exe', env, 'win32')).toEqual(env)
        expect(cursorSpawnEnv('/opt/cursor/agent', env, 'linux')).toEqual(env)
    })
})
