import { describe, expect, it } from 'bun:test'
import { isHeicImage } from './heic'

function ftyp(major: string, ...compatible: string[]): Uint8Array {
    const body = Buffer.from(`ftyp${major}\0\0\0\0${compatible.join('')}`, 'latin1')
    const size = Buffer.alloc(4)
    size.writeUInt32BE(body.length + 4)
    return Buffer.concat([size, body])
}

describe('isHeicImage', () => {
    it('accepts HEIC brands and rejects other ftyp files', () => {
        expect(isHeicImage(ftyp('heic', 'mif1', 'heic'))).toBe(true)
        expect(isHeicImage(ftyp('mif1', 'mif1', 'heic'))).toBe(true)
        expect(isHeicImage(ftyp('mif1', 'mif1', 'avif'))).toBe(false)
        expect(isHeicImage(ftyp('avif', 'mif1'))).toBe(false)
        expect(isHeicImage(ftyp('isom', 'mp42'))).toBe(false)
        expect(isHeicImage(new Uint8Array(4))).toBe(false)
    })
})
