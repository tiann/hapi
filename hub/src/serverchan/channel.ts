import type { Session } from '../sync/syncEngine'
import type { SessionEndReason } from '@hapi/protocol'
import type { NotificationChannel } from '../notifications/notificationTypes'
import { getAgentName, getSessionName } from '../notifications/sessionInfo'
import type { VisibilityTracker } from '../visibility/visibilityTracker'
import { composeInputRequestNotification, getFirstPendingRequest } from '../notifications/inputRequest'

const SCX_SENDKEY_REGEX = /^scx-([1-9][0-9]{0,19})-(.+)$/
const SCTP_SENDKEY_REGEX = /^sctp(\d+)t/

export function resolveServerChanUrl(sendKey: string): string {
    const key = sendKey.trim()
    if (!key) {
        throw new Error('Invalid ServerChan SendKey: SendKey must not be empty')
    }

    if (key.startsWith('scx-')) {
        const match = SCX_SENDKEY_REGEX.exec(key)
        if (!match) {
            throw new Error('Invalid ServerChan Max SendKey format')
        }
        return `https://${match[1]}.max.ft07.com/${key}.send`
    }

    if (key.startsWith('sctp')) {
        const match = SCTP_SENDKEY_REGEX.exec(key)
        if (!match) {
            throw new Error('Invalid ServerChan 3 SendKey format')
        }
        return `https://${match[1]}.push.ft07.com/send/${key}.send`
    }

    return `https://sctapi.ftqq.com/${key}.send`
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
        const url = resolveServerChanUrl(this.sendKey)
        const body = new URLSearchParams({
            title,
            desp
        })

        const response = await fetch(url, {
            method: 'POST',
            headers: {
                'content-type': 'application/x-www-form-urlencoded'
            },
            body
        })

        if (!response.ok) {
            const text = await response.text().catch(() => '')
            throw new Error(`Server酱发送失败: HTTP ${response.status} ${response.statusText}${text ? ` - ${text}` : ''}`)
        }
    }

    private shouldSuppress(session: Session): boolean {
        return this.backgroundOnly
            && this.visibilityTracker !== null
            && this.visibilityTracker.hasVisibleConnection(session.namespace)
    }
}
