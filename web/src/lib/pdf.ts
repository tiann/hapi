const PDF_MIME_TYPE = 'application/pdf'

// At the start of a line and with its version, so that text which only
// mentions the signature is not taken for a PDF.
const PDF_SIGNATURE = /(?:^|[\r\n])%PDF-\d\.\d/
const PDF_SIGNATURE_BYTES = '%PDF-1.7'.length

// PDF viewers accept other bytes before the signature, up to this offset.
const PDF_HEADER_BYTES = 1024

export function isPdfFileName(fileName: string): boolean {
    return /\.pdf$/i.test(fileName)
}

/**
 * The declared MIME type is not trusted: only content with a PDF signature gets
 * the `application/pdf` type that lets a browser viewer open it. Without a
 * `.pdf` name the signature must come first, so text that mentions it stays text.
 */
export async function asPdfBlob(blob: Blob, fileName: string): Promise<Blob | null> {
    const headerBytes = isPdfFileName(fileName) ? PDF_HEADER_BYTES : PDF_SIGNATURE_BYTES
    const header = await blob.slice(0, headerBytes).text()
    return PDF_SIGNATURE.test(header) ? blob.slice(0, blob.size, PDF_MIME_TYPE) : null
}

/** For content of a `.pdf` file; null when it is not a PDF or not valid base64. */
export function base64ToPdfBlob(base64Content: string): Blob | null {
    let binary: string
    try {
        binary = atob(base64Content)
    } catch {
        return null
    }
    if (!PDF_SIGNATURE.test(binary.slice(0, PDF_HEADER_BYTES))) return null
    return new Blob([Uint8Array.from(binary, (char) => char.charCodeAt(0))], { type: PDF_MIME_TYPE })
}
