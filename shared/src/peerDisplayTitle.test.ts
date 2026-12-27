import { describe, expect, it } from 'bun:test'
import { normalizeDisplayedPeerTitle, stripTerminalControls } from './peerDisplayTitle'

describe('peerDisplayTitle', () => {
    it('strips VT/C0 then collapses whitespace for displayed titles', () => {
        // Same fixture as cli formatPeerSessionsList / resolvePeerSessionLabel.
        const dirty = 'Scout\u001b[31m hetzner\u001b[0m\u0007'
        expect(stripTerminalControls(dirty)).toBe('Scout hetzner')
        expect(normalizeDisplayedPeerTitle(dirty)).toBe('Scout hetzner')
    })

    it('collapses repeated spaces without inventing content', () => {
        expect(normalizeDisplayedPeerTitle('Restore  staging')).toBe('Restore staging')
        expect(normalizeDisplayedPeerTitle('  plain  ')).toBe('plain')
    })
})
