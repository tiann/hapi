import { getConfiguration } from '../configuration'

/**
 * Current Cloudflare Access email-to-namespace allowlist, or null when the
 * Access configuration is disabled. Emails are stored lowercased, matching
 * the verifier's normalization.
 */
export type AccessAllowlist = Record<string, string> | null

/** Source of the current allowlist (tests may inject). */
export type AccessAllowlistSource = () => AccessAllowlist

/** Live source backed by the hub configuration singleton. */
export function configurationAccessAllowlist(): AccessAllowlist {
    return getConfiguration().cloudflareAccess?.users ?? null
}

type AccessBoundRegistration = { cfAccessEmail?: string | null }

/**
 * Allowlist for a delivery pass. Returns null when no registration carries an
 * Access identity, so the configuration singleton is not consulted on the
 * common unbound path.
 */
export function deliveryAccessAllowlist(
    registrations: readonly AccessBoundRegistration[],
    getAllowlist: AccessAllowlistSource
): AccessAllowlist {
    return registrations.some((registration) => Boolean(registration.cfAccessEmail))
        ? getAllowlist()
        : null
}

/**
 * Deliverable subset of `registrations`. An Access-bound registration whose
 * verified email no longer maps to the namespace in the current allowlist is
 * skipped and deleted via `remove`; a disabled Access configuration unmapped
 * every Access-bound registration, since Access-derived sessions cannot mint
 * new ones without it. Unbound registrations always pass.
 */
export function deliverableRegistrations<T extends AccessBoundRegistration>(
    namespace: string,
    registrations: readonly T[],
    allowlist: AccessAllowlist,
    remove: (registration: T) => void
): T[] {
    return registrations.filter((registration) => {
        if (!registration.cfAccessEmail) return true
        if (allowlist?.[registration.cfAccessEmail] === namespace) return true
        remove(registration)
        return false
    })
}
