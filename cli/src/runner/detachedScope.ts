import { readFileSync, readdirSync } from 'node:fs';
import { z } from 'zod';
import { getSystemBootId } from '@/utils/process';

// Linux detached sessions retain their SID across leader exit/reparenting.
// Keep generation anchors, never use an unverified historical PGID to signal.
export const DetachedScopeSchema = z.object({
    pid: z.number().int().positive(),
    bootId: z.string().uuid(),
    scopeId: z.string().uuid().optional(),
    members: z.record(z.string(), z.string()),
});
export type DetachedScope = z.infer<typeof DetachedScopeSchema>;
type Member = { pid: number; sid: number; marker: string; zombie: boolean };

function readMember(pid: number): Member | null {
    try {
        const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
        const fields = stat.slice(stat.lastIndexOf(')') + 2).trim().split(/\s+/);
        if (!/^\d+$/.test(fields[19] ?? '') || !Number.isSafeInteger(Number(fields[3]))) {
            throw new Error('Invalid process stat');
        }
        return { pid, sid: Number(fields[3]), marker: fields[19], zombie: (fields[0] === 'Z' || fields[0] === 'X') && Number(fields[17]) <= 1 };
    } catch (error) {
        if (['ENOENT', 'ESRCH'].includes((error as NodeJS.ErrnoException).code ?? '')) return null;
        throw error;
    }
}

export function captureDetachedScope(pid: number, scopeId?: string): DetachedScope | null {
    if (process.platform !== 'linux') return null;
    try {
        const bootId = getSystemBootId();
        const leader = readMember(pid);
        if (!bootId || !leader || leader.sid !== pid) return null;
        return { pid, bootId, scopeId, members: { [pid]: leader.marker } };
    } catch { return null; }
}

/** An inherited identity covers descendants born between membership samples. */
function hasScopeIdentity(member: Member, scope: DetachedScope): boolean {
    if (!scope.scopeId) return false;
    try {
        return readFileSync(`/proc/${member.pid}/environ`, 'utf8').split('\0')
            .includes(`HAPI_RUNNER_DSH_SCOPE_ID=${scope.scopeId}`);
    } catch { return false; }
}

/** Updates anchors while a verified generation or inherited identity survives. */
function membersOf(scope: DetachedScope): Member[] | null {
    const bootId = getSystemBootId();
    if (!bootId) return null;
    if (scope.bootId !== bootId) return [];
    let previousZombies: string | null = null;
    for (let attempt = 0; attempt < 3; attempt++) {
        try {
            let vanished = false;
            const members: Member[] = [];
            for (const name of readdirSync('/proc').filter(name => /^\d+$/.test(name))) {
                let member: Member | null;
                try { member = readMember(Number(name)); }
                catch (error) {
                    // Directory ownership can change without leaving the session.
                    // NSsid's first value is relative to this procfs mount.
                    if (['EACCES', 'EPERM'].includes((error as NodeJS.ErrnoException).code ?? '')) {
                        const status = readFileSync(`/proc/${name}/status`, 'utf8');
                        const sid = /^NSsid:[ \t]+(\d+)\b/m.exec(status)?.[1];
                        if (sid && Number(sid) !== scope.pid) continue;
                    }
                    throw error;
                }
                if (!member) vanished = true;
                else if (member.sid === scope.pid) members.push(member);
            }
            const live = members.filter(member => !member.zombie);
            if (live.length === 0) {
                if (vanished) {
                    previousZombies = null;
                    continue;
                }
                if (members.length) {
                    // A parent may have forked after the directory snapshot and
                    // become a zombie before stat. Confirm the same dead generations
                    // in a fresh snapshot so its unseen child cannot escape this scan.
                    const zombies = members.map(member => `${member.pid}:${member.marker}`).sort().join(',');
                    if (zombies !== previousZombies) {
                        previousZombies = zombies;
                        continue;
                    }
                }
                // hidepid can omit entire processes, leaving no stat or NSsid
                // to check. Only an unrestricted procfs can prove absence.
                const mounts = readFileSync('/proc/self/mounts', 'utf8').split('\n')
                    .map(line => line.split(' ')).filter(fields => fields[1] === '/proc');
                const complete = mounts.length > 0 && mounts.every(([, , type, options]) =>
                    type === 'proc' && options && options.split(',').every(option =>
                        !option.startsWith('hidepid=') || option === 'hidepid=0' || option === 'hidepid=off'));
                return complete ? [] : null;
            }
            if (!members.some(member => scope.members[member.pid] === member.marker
                || hasScopeIdentity(member, scope))) return null;
            scope.members = Object.fromEntries(members.map(member => [member.pid, member.marker]));
            return live;
        } catch { return null; }
    }
    return null;
}

export function refreshDetachedScope(scope: DetachedScope): 'empty' | 'owned' | 'unknown' {
    const members = membersOf(scope);
    return members === null ? 'unknown' : members.length === 0 ? 'empty' : 'owned';
}

/** Bounded per-PID signals with a generation recheck, including after reparenting. */
export async function stopDetachedScope(scope: DetachedScope): Promise<boolean> {
    const started = Date.now();
    const deadline = started + 5_000;
    const signalled = new Set<string>();
    while (true) {
        const members = membersOf(scope);
        if (members === null) return false;
        if (!members.length) return true;
        if (Date.now() >= deadline) return false;
        for (const member of members) {
            try {
                const current = readMember(member.pid);
                if (!current || current.marker !== member.marker || current.sid !== scope.pid) continue;
                const signal = Date.now() - started < 2_500 ? 'SIGTERM' : 'SIGKILL';
                const key = `${member.pid}:${member.marker}:${signal}`;
                if (signalled.has(key)) continue;
                process.kill(member.pid, signal);
                signalled.add(key);
            } catch (error) {
                if ((error as NodeJS.ErrnoException).code !== 'ESRCH') return false;
            }
        }
        await new Promise(resolve => setTimeout(resolve, 50));
    }
}
