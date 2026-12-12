import type { Session } from '../sync/syncEngine'
import type { SessionEndReason } from '@hapi/protocol'
import type { NotificationChannel } from '../notifications/notificationTypes'
import { getAgentName, getSessionName } from '../notifications/sessionInfo'
import type { VisibilityTracker } from '../visibility/visibilityTracker'
import { composeInputRequestNotification, getFirstPendingRequest } from '../notifications/inputRequest'

const SCX_SENDKEY_REGEX = /^scx-([1-9][0-9]{0,19})-(.+)$/
const SCTP_SENDKEY_REGEX = /^sctp(\d+)t(.+)$/
const SAFE_ERROR_CODE_REGEX = /^[A-Za-z][A-Za-z0-9_]{1,39}$/

type ServerChanEdition = 'ServerChan Max' | 'ServerChan 3' | 'ServerChan Turbo'

function resolveServerChanTarget(sendKey: string): { url: string; edition: ServerChanEdition } {
    const key = sendKey.trim()
    if (!key) {
        throw new Error('Invalid ServerChan SendKey: SendKey must not be empty')
    }

    if (key.startsWith('scx-')) {
        const match = SCX_SENDKEY_REGEX.exec(key)
        if (!match) {
            throw new Error('Invalid ServerChan Max SendKey format')
        }
        return {
            url: `https://${match[1]}.max.ft07.com/${key}.send`,
            edition: 'ServerChan Max'
        }
    }

    if (key.startsWith('sctp')) {
        const match = SCTP_SENDKEY_REGEX.exec(key)
        if (!match) {
            throw new Error('Invalid ServerChan 3 SendKey format')
        }
        return {
            url: `https://${match[1]}.push.ft07.com/send/${key}.send`,
            edition: 'ServerChan 3'
        }
    }

    return {
        url: `https://sctapi.ftqq.com/${key}.send`,
        edition: 'ServerChan Turbo'
    }
}

export function resolveServerChanUrl(sendKey: string): string {
    return resolveServerChanTarget(sendKey).url
}

function extractSafeErrorCode(error: unknown): string | null {
    if (!error || typeof error !== 'object') {
        return null
    }
    const rawCode = (error as { code?: unknown }).code
    if (typeof rawCode === 'string' && SAFE_ERROR_CODE_REGEX.test(rawCode)) {
        return rawCode
    }
    return null
}

function buildSessionUrl(baseUrl: string, sessionId: string): string {
    try {
        return new URL(`/sessions/${sessionId}`, baseUrl).toString()
    } catch {
        const normalized = baseUrl.replace(/\/+$/, '')
        return `${normalized}/sessions/${sessionId}`
    }
}

export class ServerChanChannel implements NotificationChannel {
    constructor(
        private readonly sendKey: string,
        private readonly publicUrl: string,
        private readonly visibilityTracker: VisibilityTracker | null = null,
        private readonly backgroundOnly = false
    ) {}

    async sendReady(session: Session): Promise<void> {
        if (!session.active || this.shouldSuppress(session)) {
            return
        }

        const agentName = getAgentName(session)
        const name = getSessionName(session)
        const url = buildSessionUrl(this.publicUrl, session.id)
        await this.send('HAPI Ready for input', `${agentName} 正在等待输入\n\n会话：${name}\n\n${url}`)
    }

    async sendPermissionRequest(session: Session): Promise<void> {
        if (!session.active || this.shouldSuppress(session)) {
            return
        }

        const name = getSessionName(session)
        const pending = getFirstPendingRequest(session)
        const request = pending?.request
        const inputNotification = composeInputRequestNotification(session, pending)
        const toolName = request?.tool ? ` (${request.tool})` : ''
        const url = buildSessionUrl(this.publicUrl, session.id)
        await this.send(
            inputNotification ? `HAPI ${inputNotification.title}` : 'HAPI Permission Request',
            `${inputNotification?.body ?? `${name}${toolName}`}\n\n${url}`
        )
    }

    async sendSessionCompletion(session: Session, _reason: SessionEndReason): Promise<void> {
        if (this.shouldSuppress(session)) {
            return
        }

        const agentName = getAgentName(session)
        const name = getSessionName(session)
        const url = buildSessionUrl(this.publicUrl, session.id)
        await this.send('HAPI Session completed', `${agentName} · ${name}\n\n会话已结束。\n\n${url}`)
    }

    private async send(title: string, desp: string): Promise<void> {
        const { url, edition } = resolveServerChanTarget(this.sendKey)
        const body = new URLSearchParams({
            title,
            desp
        })

        let response: Response
        try {
            response = await fetch(url, {
                method: 'POST',
                headers: {
                    'content-type': 'application/x-www-form-urlencoded'
                },
                body
            })
        } catch (error) {
            const code = extractSafeErrorCode(error)
            throw new Error(
                `Server酱发送失败 (${edition}): network request failed${code ? ` (${code})` : ''}`
            )
        }

        if (!response.ok) {
            throw new Error(`Server酱发送失败 (${edition}): HTTP ${response.status}`)
        }

        let text: string
        try {
            text = await response.text()
        } catch (error) {
            const code = extractSafeErrorCode(error)
            throw new Error(
                `Server酱发送失败 (${edition}): failed to read response body${code ? ` (${code})` : ''}`
            )
        }

        const requiresJsonResult = edition !== 'ServerChan Turbo'
        if (!text.trim()) {
            if (requiresJsonResult) {
                throw new Error(`Server酱发送失败 (${edition}): empty API response`)
            }
            return
        }

        let parsed: unknown
        try {
            parsed = JSON.parse(text)
        } catch {
            if (requiresJsonResult) {
                throw new Error(`Server酱发送失败 (${edition}): invalid JSON API response`)
            }
            return
        }

        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            if (requiresJsonResult) {
                throw new Error(`Server酱发送失败 (${edition}): unexpected API response format`)
            }
            return
        }

        const record = parsed as Record<string, unknown>
        if (typeof record.code === 'number' && record.code !== 0) {
            throw new Error(`Server酱发送失败 (${edition}): API error code ${record.code}`)
        }
        if (typeof record.errno === 'number' && record.errno !== 0) {
            throw new Error(`Server酱发送失败 (${edition}): API errno ${record.errno}`)
        }
    }

    private shouldSuppress(session: Session): boolean {
        return this.backgroundOnly
            && this.visibilityTracker !== null
            && this.visibilityTracker.hasVisibleConnection(session.namespace)
    }
}
