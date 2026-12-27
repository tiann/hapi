const PDF_MIME_TYPE = 'application/pdf'

// The whole header, so that text which only mentions it is not taken for a
// PDF. Some writers put a `%` comment right after the version.
const PDF_HEADER = '%PDF-\\d\\.\\d(?=[ \\t]*(?:[\\r\\n%]|$))'
const PDF_AT_START = new RegExp(`^${PDF_HEADER}`)
const PDF_AT_LINE_START = new RegExp(`(?:^|[\\r\\n])${PDF_HEADER}`)

// Stands for the rest of a longer file, where `$` must not match.
const CUT = '\0'

// PDF viewers accept other bytes before the header, up to this offset.
const PDF_HEADER_BYTES = 1024

export function isPdfFileName(fileName: string): boolean {
    return /\.pdf$/i.test(fileName)
}

/**
 * The declared MIME type is not trusted: only content with a PDF header gets
 * the `application/pdf` type that lets a browser viewer open it. Without a
 * `.pdf` name the header must come first, so text that mentions it stays text.
 */
export async function asPdfBlob(blob: Blob, fileName: string): Promise<Blob | null> {
    const start = await blob.slice(0, PDF_HEADER_BYTES).text() + (blob.size > PDF_HEADER_BYTES ? CUT : '')
    const header = isPdfFileName(fileName) ? PDF_AT_LINE_START : PDF_AT_START
    return header.test(start) ? blob.slice(0, blob.size, PDF_MIME_TYPE) : null
}

/** For content of a `.pdf` file; null when it is not a PDF or not valid base64. */
export function base64ToPdfBlob(base64Content: string): Blob | null {
    let binary: string
    try {
        binary = atob(base64Content)
    } catch {
        return null
    }
    const start = binary.slice(0, PDF_HEADER_BYTES) + (binary.length > PDF_HEADER_BYTES ? CUT : '')
    if (!PDF_AT_LINE_START.test(start)) return null
    return new Blob([Uint8Array.from(binary, (char) => char.charCodeAt(0))], { type: PDF_MIME_TYPE })
}
