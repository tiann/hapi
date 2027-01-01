const HEIC_BRANDS = new Set(['heic', 'heix', 'heim', 'heis', 'hevc', 'hevx'])
/** HEIF container brands shared by HEIC and AVIF; the compatible brands tell them apart. */
const GENERIC_HEIF_BRANDS = new Set(['mif1', 'msf1'])

function ascii(bytes: Uint8Array, start: number): string {
    return String.fromCharCode(...bytes.subarray(start, start + 4))
}

/** Detect HEIC (HEVC-coded HEIF) from the leading `ftyp` box. */
export function isHeicImage(bytes: Uint8Array): boolean {
    if (bytes.length < 12 || ascii(bytes, 4) !== 'ftyp') return false
    const majorBrand = ascii(bytes, 8)
    if (HEIC_BRANDS.has(majorBrand)) return true
    if (!GENERIC_HEIF_BRANDS.has(majorBrand)) return false

    const boxSize = new DataView(bytes.buffer, bytes.byteOffset, 4).getUint32(0)
    const end = Math.min(bytes.length, boxSize)
    for (let offset = 16; offset + 4 <= end; offset += 4) {
        if (HEIC_BRANDS.has(ascii(bytes, offset))) return true
    }
    return false
}
