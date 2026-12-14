export const NOTIFICATION_CLICK_MESSAGE_TYPE = 'HAPI_NOTIFICATION_CLICK'
export const NOTIFICATION_CLICK_ACK_TYPE = 'HAPI_NOTIFICATION_CLICK_HANDLED'

export const NOTIFICATION_CLICK_DECLINED_TYPE = 'HAPI_NOTIFICATION_CLICK_DECLINED'

/** The Access account a detailed notification was shown for. */
export type NotificationClickAudience = { ns: string; sub: string }

export type NotificationClickMessage = {
    type: typeof NOTIFICATION_CLICK_MESSAGE_TYPE
    url: string
    audience?: NotificationClickAudience
}

export type NotificationClickAck = {
    type: typeof NOTIFICATION_CLICK_ACK_TYPE
}

export function resolveNotificationTarget(rawUrl: string | undefined, appScope: string): string {
    const route = (rawUrl ?? '/').replace(/^\/+/, '')
    return new URL(route, appScope).toString()
}

export function parseNotificationClickAudience(value: unknown): NotificationClickAudience | null {
    if (!value || typeof value !== 'object') return null
    const candidate = value as { ns?: unknown; sub?: unknown }
    if (typeof candidate.ns !== 'string' || typeof candidate.sub !== 'string') return null
    return { ns: candidate.ns, sub: candidate.sub }
}

/**
 * Whether this tab may take a notification click. A click that names an
 * account is only for a tab whose validated identity is that account; a
 * click without one keeps going to any open tab.
 */
export function notificationClickMatchesAccount(
    message: unknown,
    current: NotificationClickAudience | null,
): boolean {
    const audience = parseNotificationClickAudience((message as { audience?: unknown } | null)?.audience)
    if (!audience) return true
    return current !== null && current.ns === audience.ns && current.sub === audience.sub
}

export function getNotificationClickHref(message: unknown, origin: string): string | null {
    if (!message || typeof message !== 'object') {
        return null
    }

    const candidate = message as { type?: unknown; url?: unknown }
    if (candidate.type !== NOTIFICATION_CLICK_MESSAGE_TYPE || typeof candidate.url !== 'string') {
        return null
    }

    let targetUrl: URL
    try {
        targetUrl = new URL(candidate.url, origin)
    } catch {
        return null
    }
    if (targetUrl.origin !== origin) {
        return null
    }

    return `${targetUrl.pathname}${targetUrl.search}${targetUrl.hash}`
}

export type NotificationClickClient = {
    url: string
    focused?: boolean
    focus: () => Promise<unknown>
    navigate: (url: string) => Promise<NotificationClickClient | null>
    postMessage?: (message: NotificationClickMessage, transfer: Transferable[]) => void
}

export type NotificationClickClients = {
    matchAll: (options: { type: 'window'; includeUncontrolled: true }) => Promise<readonly NotificationClickClient[]>
    openWindow?: (url: string) => Promise<NotificationClickClient | null>
}

/** A click opens a window only inside the browser's user-activation window, so the wait for replies is bounded. */
const CLICK_REPLY_TIMEOUT_MS = 1000

async function deliverNotificationClickMessage(
    client: NotificationClickClient,
    targetUrl: string,
    audience: NotificationClickAudience | null = null,
    waitMs: number = CLICK_REPLY_TIMEOUT_MS
): Promise<boolean> {
    if (!client.postMessage || waitMs <= 0) {
        return false
    }
    const message: NotificationClickMessage = audience
        ? { type: NOTIFICATION_CLICK_MESSAGE_TYPE, url: targetUrl, audience }
        : { type: NOTIFICATION_CLICK_MESSAGE_TYPE, url: targetUrl }
    const postMessage = (message: NotificationClickMessage, transfer: Transferable[]) => {
        client.postMessage?.(message, transfer)
    }

    if (typeof MessageChannel === 'undefined') {
        try {
            postMessage(message, [])
            return false
        } catch {
            return false
        }
    }

    const channel = new MessageChannel()
    return new Promise((resolve) => {
        let settled = false
        const timeoutId = setTimeout(() => finish(false), waitMs)

        const finish = (handled: boolean) => {
            if (settled) return
            settled = true
            clearTimeout(timeoutId)
            channel.port1.close()
            resolve(handled)
        }

        channel.port1.onmessage = (event) => {
            const data = event.data as { type?: unknown } | null
            if (data?.type === NOTIFICATION_CLICK_ACK_TYPE) {
                finish(true)
            } else if (data?.type === NOTIFICATION_CLICK_DECLINED_TYPE) {
                finish(false)
            }
        }
        channel.port1.start()

        try {
            postMessage(message, [channel.port2])
        } catch {
            finish(false)
        }
    })
}

export async function focusOrOpenNotificationClient(
    clients: NotificationClickClients,
    targetUrl: string,
    appScope: string,
    audience: NotificationClickAudience | null = null
): Promise<void> {
    const windowClients = await clients.matchAll({
        type: 'window',
        includeUncontrolled: true
    })
    const scopeUrl = new URL(appScope)
    const scopePath = scopeUrl.pathname.endsWith('/')
        ? scopeUrl.pathname
        : `${scopeUrl.pathname}/`
    const targetOrigin = new URL(targetUrl).origin
    const appClients = windowClients.filter((client) => {
        try {
            const clientUrl = new URL(client.url)
            return clientUrl.origin === targetOrigin
                && (clientUrl.pathname === scopeUrl.pathname || clientUrl.pathname.startsWith(scopePath))
        } catch {
            return false
        }
    })
    const targetClient = appClients.find((client) => client.url === targetUrl)
        ?? appClients.find((client) => client.focused)
        ?? appClients[0]

    if (audience) {
        // The notification belongs to one account. Only a tab that confirms
        // it holds that account takes the click; a tab of another account is
        // never routed to a session it cannot open, so with no match the
        // click opens a fresh window.
        const ordered = targetClient
            ? [targetClient, ...appClients.filter((client) => client !== targetClient)]
            : []
        // One deadline covers every tab, so frozen tabs cannot add up to a
        // delay that outlasts the activation window.
        const deadline = Date.now() + CLICK_REPLY_TIMEOUT_MS
        for (const client of ordered) {
            if (await deliverNotificationClickMessage(client, targetUrl, audience, deadline - Date.now())) {
                await client.focus()
                return
            }
        }
    } else if (targetClient) {
        // Keep the SPA's router in control of an already-open app window. Some
        // installed browser runtimes resolve WindowClient.navigate() without
        // updating the active SPA route on subsequent notification clicks.
        if (await deliverNotificationClickMessage(targetClient, targetUrl)) {
            await targetClient.focus()
            return
        }

        try {
            const navigatedClient = await targetClient.navigate(targetUrl)
            await (navigatedClient ?? targetClient).focus()
        } catch {
            await targetClient.focus()
        }
        return
    }

    const openedClient = await clients.openWindow?.(targetUrl)
    await openedClient?.focus()
}
