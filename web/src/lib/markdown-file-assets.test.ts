import { describe, expect, it } from 'vitest'
import {
    getMarkdownImageMimeType,
    isIpLiteralHostname,
    isLoopbackHostname,
    isMixedContentBlockedImage,
    resolveMarkdownFileImage,
    resolveMarkdownFileLink,
} from './markdown-file-assets'

describe('markdown file assets', () => {
    it('resolves sibling links relative to the current Markdown file', () => {
        expect(resolveMarkdownFileLink('notes/notes-01.md', 'error-notes.md')).toEqual({
            kind: 'local',
            path: 'notes/error-notes.md',
        })
    })

    it('resolves nested relative image paths and normalizes dot segments', () => {
        expect(resolveMarkdownFileImage('notes/notes-01.md', './images/../images/page-001.png')).toEqual({
            kind: 'local',
            path: 'notes/images/page-001.png',
        })
    })

    it('rejects paths that escape the session root', () => {
        expect(resolveMarkdownFileLink('notes/notes-01.md', '../../secret.md')).toEqual({
            kind: 'inert',
            href: '../../secret.md',
        })
    })

    it('keeps safe absolute in-workspace paths as local targets', () => {
        expect(resolveMarkdownFileLink('/workspace/notes/notes-01.md', '/workspace/notes/error-notes.md', { workspacePath: '/workspace' })).toEqual({
            kind: 'local',
            path: '/workspace/notes/error-notes.md',
        })
    })

    it('keeps out-of-workspace absolute paths inert', () => {
        expect(resolveMarkdownFileLink('/workspace/notes/notes-01.md', '/etc/secret.md', { workspacePath: '/workspace' })).toEqual({
            kind: 'inert',
            href: '/etc/secret.md',
        })
    })

    it('rejects traversal beyond the root of an absolute current file path', () => {
        expect(resolveMarkdownFileLink('/workspace/notes/readme.md', '../../../secret.md', { workspacePath: '/workspace' })).toEqual({
            kind: 'inert',
            href: '../../../secret.md',
        })
    })

    it('recognizes Windows drive paths and applies workspace containment', () => {
        expect(resolveMarkdownFileLink('C:\\workspace\\notes\\notes-01.md', 'C:\\workspace\\notes\\error-notes.md', { workspacePath: 'C:\\workspace' })).toEqual({
            kind: 'local',
            path: 'C:/workspace/notes/error-notes.md',
        })
        expect(resolveMarkdownFileLink('C:\\workspace\\notes\\notes-01.md', 'C:\\Users\\other\\secret.md', { workspacePath: 'C:\\workspace' })).toEqual({
            kind: 'inert',
            href: 'C:\\Users\\other\\secret.md',
        })
    })

    it('passes HTTPS images through as remote targets', () => {
        expect(resolveMarkdownFileImage('notes/notes-01.md', 'https://example.com/page.png')).toEqual({
            kind: 'remote',
            href: 'https://example.com/page.png',
        })
    })

    it('preserves safe non-HTTP URI links for the shared link policy', () => {
        expect(resolveMarkdownFileLink('notes/notes-01.md', 'mailto:help@example.com')).toEqual({
            kind: 'uri',
            href: 'mailto:help@example.com',
        })
    })

    it('keeps anchors and known app routes navigable', () => {
        expect(resolveMarkdownFileLink('notes/notes-01.md', '#section')).toEqual({ kind: 'anchor', href: '#section' })
        expect(resolveMarkdownFileLink('notes/notes-01.md', '/settings')).toEqual({ kind: 'anchor', href: '/settings' })
    })

    it('maps supported image extensions to MIME types', () => {
        expect(getMarkdownImageMimeType('images/page-001.PNG')).toBe('image/png')
        expect(getMarkdownImageMimeType('images/animation.apng')).toBe('image/apng')
        expect(getMarkdownImageMimeType('images/scan.tif')).toBe('image/tiff')
        expect(getMarkdownImageMimeType('images/scan.tiff')).toBe('image/tiff')
        expect(getMarkdownImageMimeType('images/photo.HEIC')).toBe('image/heic')
        expect(getMarkdownImageMimeType('docs/readme.md')).toBeNull()
    })

    it('distinguishes unsupported image formats from blocked image sources', () => {
        expect(resolveMarkdownFileImage('notes/readme.md', 'notes/readme.md')).toEqual({
            kind: 'inert',
            href: 'notes/readme.md',
            reason: 'unsupported-image',
        })
        expect(resolveMarkdownFileImage('notes/readme.md', '../../outside.png')).toEqual({
            kind: 'inert',
            href: '../../outside.png',
            reason: 'blocked',
        })
    })
    it('classifies an unrecognized image extension as an unsupported format', () => {
        expect(resolveMarkdownFileImage('notes/readme.md', 'images/photo.jxl')).toEqual({
            kind: 'inert',
            href: 'images/photo.jxl',
            reason: 'unsupported-image',
        })
        expect(resolveMarkdownFileImage('notes/readme.md', '/etc/photo.jxl', { workspacePath: '/workspace' })).toEqual({
            kind: 'inert',
            href: '/etc/photo.jxl',
            reason: 'blocked',
        })
    })
    it('resolves image extensions declared in the MIME map', () => {
        expect(resolveMarkdownFileImage('notes/readme.md', 'images/animation.apng')).toEqual({
            kind: 'local',
            path: 'notes/images/animation.apng',
        })
    })

    it('separates loopback hosts from other IP literals', () => {
        expect(isLoopbackHostname('localhost')).toBe(true)
        expect(isLoopbackHostname('app.localhost')).toBe(true)
        expect(isLoopbackHostname('127.0.0.1')).toBe(true)
        expect(isLoopbackHostname('[::1]')).toBe(true)
        // A DNS name that merely starts with a loopback-looking label is not loopback.
        expect(isLoopbackHostname('127.images.example')).toBe(false)
        expect(isIpLiteralHostname('127.images.example')).toBe(false)
        expect(isIpLiteralHostname('192.0.2.77')).toBe(true)
        expect(isIpLiteralHostname('[2001:db8::1]')).toBe(true)
    })

    it('treats a plain HTTP IP literal as blocked mixed content on an HTTPS page', () => {
        const originalLocation = window.location
        Object.defineProperty(window, 'location', {
            configurable: true,
            value: { ...originalLocation, protocol: 'https:', origin: 'https://hapi.example.com' },
        })
        try {
            expect(isMixedContentBlockedImage('http://192.0.2.77/chart.png')).toBe(true)
            // Loopback is potentially trustworthy and keeps loading over plain HTTP.
            expect(isMixedContentBlockedImage('http://127.0.0.1:8080/chart.png')).toBe(false)
            expect(isMixedContentBlockedImage('http://localhost:8080/chart.png')).toBe(false)
            // A scheme-relative source inherits https and an https literal is not mixed content.
            expect(isMixedContentBlockedImage('//192.0.2.77/chart.png')).toBe(false)
            expect(isMixedContentBlockedImage('https://192.0.2.77/chart.png')).toBe(false)
            // A DNS host is upgraded by the browser, so it stays retryable.
            expect(resolveMarkdownFileImage('notes/readme.md', 'http://cdn.example.com/chart.png')).toEqual({
                kind: 'remote',
                href: 'http://cdn.example.com/chart.png',
            })
            expect(resolveMarkdownFileImage('notes/readme.md', 'http://127.0.0.1:8080/chart.png')).toEqual({
                kind: 'remote',
                href: 'http://127.0.0.1:8080/chart.png',
            })
            // The browser never requests this image, so no retry could refresh anything.
            expect(resolveMarkdownFileImage('notes/readme.md', 'http://192.0.2.77/chart.png')).toEqual({
                kind: 'inert',
                href: 'http://192.0.2.77/chart.png',
                reason: 'blocked',
            })
        } finally {
            Object.defineProperty(window, 'location', { configurable: true, value: originalLocation })
        }
    })

    it('keeps an HTTP IP literal loadable on a plain HTTP page', () => {
        expect(window.location.protocol).toBe('http:')
        expect(isMixedContentBlockedImage('http://192.0.2.77/chart.png')).toBe(false)
        expect(resolveMarkdownFileImage('notes/readme.md', 'http://192.0.2.77/chart.png')).toEqual({
            kind: 'remote',
            href: 'http://192.0.2.77/chart.png',
        })
    })
})
