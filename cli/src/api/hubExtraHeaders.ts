import { configuration } from '@/configuration'
import { warnIfTokenSentCleartext } from '@/ui/apiUrlInit'

export function buildHubRequestHeaders(baseHeaders: Record<string, string>): Record<string, string> {
    // Every token-bearing hub request builds its headers here, so this is the
    // one spot that sees the credential and the destination together.
    if (baseHeaders.Authorization) warnIfTokenSentCleartext(configuration.apiUrl)
    return {
        ...configuration.extraHeaders,
        ...baseHeaders
    }
}

export function buildSocketIoExtraHeaderOptions(): {
    extraHeaders?: Record<string, string>
} {
    if (Object.keys(configuration.extraHeaders).length === 0) {
        return {}
    }

    return {
        extraHeaders: { ...configuration.extraHeaders }
    }
}
