export type PlayableMedia = { kind: 'video' | 'audio' | 'image'; mimeType: string }

/**
 * Files a browser can show from a URL. SVG is left out because it can run
 * scripts when opened directly, and formats that browsers cannot decode are
 * left out so that they stay plain files.
 */
const PLAYABLE_MEDIA: Record<string, PlayableMedia> = {
    mp4: { kind: 'video', mimeType: 'video/mp4' },
    m4v: { kind: 'video', mimeType: 'video/mp4' },
    // Browsers reject `video/quicktime`, but play MOV files with a codec they support.
    mov: { kind: 'video', mimeType: 'video/mp4' },
    webm: { kind: 'video', mimeType: 'video/webm' },
    mp3: { kind: 'audio', mimeType: 'audio/mpeg' },
    m4a: { kind: 'audio', mimeType: 'audio/mp4' },
    aac: { kind: 'audio', mimeType: 'audio/aac' },
    wav: { kind: 'audio', mimeType: 'audio/wav' },
    ogg: { kind: 'audio', mimeType: 'audio/ogg' },
    opus: { kind: 'audio', mimeType: 'audio/ogg' },
    flac: { kind: 'audio', mimeType: 'audio/flac' },
    png: { kind: 'image', mimeType: 'image/png' },
    jpg: { kind: 'image', mimeType: 'image/jpeg' },
    jpeg: { kind: 'image', mimeType: 'image/jpeg' },
    gif: { kind: 'image', mimeType: 'image/gif' },
    webp: { kind: 'image', mimeType: 'image/webp' },
    avif: { kind: 'image', mimeType: 'image/avif' },
    bmp: { kind: 'image', mimeType: 'image/bmp' },
    // The web app decodes HEIC itself where the browser cannot.
    heic: { kind: 'image', mimeType: 'image/heic' },
    heif: { kind: 'image', mimeType: 'image/heif' },
}

export function getPlayableMedia(path: string): PlayableMedia | null {
    const extension = /\.([a-z0-9]+)$/i.exec(path)?.[1]?.toLowerCase()
    return extension && Object.hasOwn(PLAYABLE_MEDIA, extension) ? PLAYABLE_MEDIA[extension]! : null
}
