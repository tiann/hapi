import { execFile } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import type { AgentQuotaAccount, AgentQuotaBucket } from '@hapi/protocol/apiTypes'
import { getAgentAvailability } from './agentAvailability'

const USAGE_URL = 'https://api2.cursor.sh/aiserver.v1.DashboardService/GetCurrentPeriodUsage'

type CursorUsage = {
    billingCycleEnd?: string | number
    planUsage?: { limit?: string | number; includedSpend?: string | number; totalPercentUsed?: number; autoPercentUsed?: number; apiPercentUsed?: number }
}

export function cursorQuotaBuckets(usage: CursorUsage): AgentQuotaBucket[] {
    const end = usage.billingCycleEnd
    const resetsAt = (Number(end) || Date.parse(String(end))) || null
    const plan = usage.planUsage ?? {}
    // Free plans report 0% of a missing limit (proto3 drops zeros). Unified paid plans
    // also omit limit but report nonzero usage, so only all-zero, limitless data is dropped.
    const used = [plan.totalPercentUsed, plan.autoPercentUsed, plan.apiPercentUsed].some(p => typeof p === 'number' && p > 0)
    const limit = Number(plan.limit)
    const hasLimit = limit > 0
    if (!hasLimit && !used) return []
    const pools = [
        // A positive limit proves the allowance exists; without a percent, use spend / limit (omitted spend = 0).
        ['included', 'Included plan usage', plan.totalPercentUsed ?? (hasLimit ? (Number(plan.includedSpend) || 0) / limit * 100 : undefined)],
        ['auto', 'Auto', plan.autoPercentUsed],
        ['api', 'API', plan.apiPercentUsed],
    ] as const
    return pools.flatMap(([id, label, percent]) => {
        if (typeof percent !== 'number' || !Number.isFinite(percent)) return []
        const usedPercent = Math.min(100, Math.max(0, percent))
        const bucket: AgentQuotaBucket = { id, label, usedPercent, remainingPercent: 100 - usedPercent, resetsAt }
        // The composer chip shows the included pool as its billing-cycle window.
        return [id === 'included' ? { ...bucket, window: 'billing' } : bucket]
    })
}

// ponytail: reads env/macOS keychain/auth.json only; Linux secret-tool and Windows DPAPI logins show as not signed in.
async function readCursorToken(env: NodeJS.ProcessEnv): Promise<string | undefined> {
    if (env.CURSOR_AUTH_TOKEN?.trim()) return env.CURSOR_AUTH_TOKEN.trim()
    if (process.platform === 'darwin') {
        const token = await promisify(execFile)('/usr/bin/security', [
            'find-generic-password', '-s', 'cursor-access-token', '-a', 'cursor-user', '-w'
        ], { timeout: 5_000 }).then(r => r.stdout.trim(), () => '')
        if (token) return token
    }
    const home = env.HOME || env.USERPROFILE || homedir()
    const dir = process.platform === 'darwin' ? join(home, '.cursor')
        : process.platform === 'win32' ? join(env.APPDATA || join(home, 'AppData', 'Roaming'), 'Cursor')
        : join(env.XDG_CONFIG_HOME || join(home, '.config'), 'cursor')
    try {
        const { accessToken } = JSON.parse(await readFile(join(dir, 'auth.json'), 'utf8'))
        return typeof accessToken === 'string' && accessToken.trim() ? accessToken.trim() : undefined
    } catch {
        return undefined
    }
}

export async function probeCursorQuota(env: NodeJS.ProcessEnv, timeoutMs: number): Promise<AgentQuotaAccount> {
    const available = getAgentAvailability('cursor', env).available
    const account: AgentQuotaAccount = { agent: 'cursor', available, status: 'unavailable', buckets: [], updatedAt: Date.now() }
    if (!available) return account
    const token = await readCursorToken(env)
    if (!token) return { ...account, status: 'unauthenticated', note: 'No readable Cursor login on this runner' }
    try {
        // Undocumented endpoint used by Cursor CLI; host is fixed so the token never leaves Cursor.
        const res = await fetch(USAGE_URL, {
            method: 'POST',
            redirect: 'error',
            signal: AbortSignal.timeout(timeoutMs),
            headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', 'connect-protocol-version': '1' },
            body: '{}'
        })
        if (res.status === 401) return { ...account, status: 'unauthenticated', note: 'Sign in to Cursor on the runner' }
        if (!res.ok) return { ...account, status: 'error', note: `Cursor usage service returned HTTP ${res.status}` }
        const buckets = cursorQuotaBuckets(await res.json() as CursorUsage)
        return buckets.length
            ? { ...account, status: 'ok', buckets }
            : { ...account, note: 'Cursor did not report included usage for this plan' }
    } catch {
        return { ...account, status: 'error', note: 'Could not read quota from the Cursor usage service' }
    }
}
