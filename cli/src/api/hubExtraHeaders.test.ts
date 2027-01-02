import { beforeEach, describe, expect, it, vi } from 'vitest'
import { configuration, parseExtraHeaders } from '@/configuration'
import { buildHubRequestHeaders, buildSocketIoExtraHeaderOptions } from './hubExtraHeaders'

describe('parseExtraHeaders', () => {
    it('parses a JSON object with string values', () => {
        expect(parseExtraHeaders('{"Cookie":"a=b","X-Test":"1"}')).toEqual({
            Cookie: 'a=b',
            'X-Test': '1'
        })
    })

    it('drops non-string values', () => {
        const warn = vi.fn()
        expect(parseExtraHeaders('{"Cookie":"a=b","X-Num":1,"X-Bool":true}', warn)).toEqual({
            Cookie: 'a=b'
        })
        expect(warn).toHaveBeenCalledOnce()
    })

    it('returns empty object and warns for invalid json', () => {
        const warn = vi.fn()
        expect(parseExtraHeaders('{not-json', warn)).toEqual({})
        expect(warn).toHaveBeenCalledOnce()
    })

    it('returns empty object and warns for non-object json', () => {
        const warn = vi.fn()
        expect(parseExtraHeaders('["a"]', warn)).toEqual({})
        expect(warn).toHaveBeenCalledOnce()
    })
})

describe('hub extra headers helpers', () => {
    beforeEach(() => {
        configuration._setExtraHeaders({})
    })

    it('merges custom headers into REST requests without overriding built-in auth headers', () => {
        configuration._setExtraHeaders({
            Cookie: 'CF_Authorization=token',
            Authorization: 'should-not-win'
        })

        expect(buildHubRequestHeaders({
            Authorization: 'Bearer cli-token',
            'Content-Type': 'application/json'
        })).toEqual({
            Cookie: 'CF_Authorization=token',
            Authorization: 'Bearer cli-token',
            'Content-Type': 'application/json'
        })
    })

    it('builds socket transport options when extra headers are configured', () => {
        configuration._setExtraHeaders({
            Cookie: 'CF_Authorization=token',
            'X-Test': '1'
        })

        expect(buildSocketIoExtraHeaderOptions()).toEqual({
            extraHeaders: {
                Cookie: 'CF_Authorization=token',
                'X-Test': '1'
            }
        })
    })

    it('returns empty socket options when no extra headers are configured', () => {
        expect(buildSocketIoExtraHeaderOptions()).toEqual({})
    })
})

describe('cleartext hub warning', () => {
    beforeEach(() => {
        configuration._setExtraHeaders({})
    })

    it('warns when a token is sent to a remote http hub', () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
        configuration._setApiUrl('http://headers-warn.invalid:3006')
        try {
            buildHubRequestHeaders({ Authorization: 'Bearer cli-token' })
            const lines = warn.mock.calls.map(call => String(call[0])).join('\n')
            expect(lines).toContain('headers-warn.invalid:3006')
            expect(lines).toContain('https')
        } finally {
            warn.mockRestore()
            configuration._setApiUrl('http://localhost:3006')
        }
    })

    it('stays quiet for a loopback hub and for header-less requests', () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
        const savedProxy = {
            HTTP_PROXY: process.env.HTTP_PROXY,
            http_proxy: process.env.http_proxy,
            HTTPS_PROXY: process.env.HTTPS_PROXY,
            https_proxy: process.env.https_proxy,
            ALL_PROXY: process.env.ALL_PROXY,
            all_proxy: process.env.all_proxy
        }
        for (const key of Object.keys(savedProxy)) delete process.env[key]
        configuration._setApiUrl('http://localhost:3006')
        try {
            buildHubRequestHeaders({ Authorization: 'Bearer cli-token' })
            configuration._setApiUrl('http://headers-quiet.invalid:3006')
            buildHubRequestHeaders({ 'Content-Type': 'application/json' })
            expect(warn).not.toHaveBeenCalled()
        } finally {
            for (const [key, value] of Object.entries(savedProxy)) {
                if (value === undefined) delete process.env[key]
                else process.env[key] = value
            }
            warn.mockRestore()
            configuration._setApiUrl('http://localhost:3006')
        }
    })
})
