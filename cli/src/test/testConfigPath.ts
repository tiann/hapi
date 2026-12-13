import { randomBytes } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/**
 * Vitest `provide` / `inject` key for the per-run isolated-hub config path.
 *
 * Workers cannot inherit process.env from globalSetup. Vitest's provide/inject
 * channel does reach setupFiles (verified on vitest 4.1.12), so globalSetup
 * can mint a unique path per run and setup.ts can inject it - no machine-global
 * fixed file, and no shared path between concurrent runs in the same tree.
 */
export const HAPI_TEST_CONFIG_PROVIDE_KEY = 'hapiTestConfigFile' as const

export function makeUniqueTestConfigFile(): string {
    return join(tmpdir(), `hapi-test-config-${randomBytes(8).toString('hex')}.json`)
}

/**
 * Fail closed when inject() returns nothing. Coercing undefined into a path
 * (or falling back to a fixed name) would reintroduce the shared-global bug
 * invisibly - every run would collide on the same file again.
 */
export function requireInjectedTestConfigFile(value: unknown): string {
    if (typeof value !== 'string' || value.length === 0) {
        throw new Error(
            `[test setup] vitest inject(${HAPI_TEST_CONFIG_PROVIDE_KEY}) returned no path ` +
                `(got ${String(value)}). globalSetup must provide a unique per-run config path; ` +
                'do not fall back to a fixed /tmp name.'
        )
    }
    return value
}
