import { describe, expect, it } from 'vitest'
import { MuseaiSession } from './session'

describe('MuseaiSession permission mode', () => {
    it('applies a later permission mode, including Yolo, to the running session', () => {
        const session = Object.create(MuseaiSession.prototype) as MuseaiSession & {
            permissionMode?: string
            setPermissionMode: (mode: 'default' | 'yolo') => void
            getPermissionMode: () => string | undefined
        }
        session.permissionMode = 'default'
        expect(session.getPermissionMode()).toBe('default')
        session.setPermissionMode('yolo')
        expect(session.getPermissionMode()).toBe('yolo')
    })
})
