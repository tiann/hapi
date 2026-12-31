/** Matches the CLI limit for media shown in chat. */
export const MAX_HEIC_BYTES = 25 * 1024 * 1024

export async function heicToJpeg(blob: Blob): Promise<Blob> {
    // The decoder is about 3 MB, so load it only when a HEIC image needs it.
    const { heicTo } = await import('heic-to/csp')
    return await heicTo({ blob, type: 'image/jpeg', quality: 0.92 })
}

/** Agents cannot read HEIC, so uploads use a JPEG copy. Returns null when the file cannot be converted. */
export async function heicFileToJpeg(file: File): Promise<File | null> {
    if (file.size > MAX_HEIC_BYTES) return null
    try {
        const jpeg = await heicToJpeg(file)
        return new File([jpeg], `${file.name.replace(/\.hei[cf]$/i, '')}.jpg`, {
            type: 'image/jpeg',
            lastModified: file.lastModified,
        })
    } catch {
        return null
    }
}
