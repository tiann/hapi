import { describe, expect, it } from 'vitest'
import { asPdfBlob, base64ToPdfBlob } from './pdf'

const SHIFTED_PDF = '\n\n%PDF-1.7'

describe('PDF detection', () => {
    it('accepts a .pdf file with bytes before the signature', async () => {
        expect((await asPdfBlob(new Blob([SHIFTED_PDF]), 'report.pdf'))?.type).toBe('application/pdf')
        expect(base64ToPdfBlob(btoa(SHIFTED_PDF))?.type).toBe('application/pdf')
    })

    it('needs the signature first when the name is not .pdf', async () => {
        expect((await asPdfBlob(new Blob(['%PDF-1.7']), 'Report'))?.type).toBe('application/pdf')
        expect(await asPdfBlob(new Blob(["const signature = '%PDF-'"]), 'pdf.ts')).toBeNull()
    })

    it('ignores a signature past the header area', async () => {
        const content = ' '.repeat(1024) + '%PDF-1.7'
        expect(await asPdfBlob(new Blob([content]), 'report.pdf')).toBeNull()
        expect(base64ToPdfBlob(btoa(content))).toBeNull()
    })

    it('does not take text that mentions the marker for a PDF', async () => {
        for (const text of ['%PDF- needs a version.', 'The file should begin with %PDF-1.7.',
            'Header:\n%PDF-1.7 is the expected header', '%PDF-1.7 is the expected header']) {
            expect(await asPdfBlob(new Blob([text]), 'report.pdf')).toBeNull()
            expect(base64ToPdfBlob(btoa(text))).toBeNull()
        }
    })

    it('does not take the end of the header area for the end of the file', async () => {
        const text = '\n'.repeat(1016) + '%PDF-1.7 is the expected header'
        expect(await asPdfBlob(new Blob([text]), 'report.pdf')).toBeNull()
        expect(base64ToPdfBlob(btoa(text))).toBeNull()
    })

    it('accepts a comment or spaces after the version', async () => {
        for (const text of ['%PDF-1.4%\u00e2\u00e3\n1 0 obj', '%PDF-1.4 \r\n1 0 obj']) {
            expect((await asPdfBlob(new Blob([text]), 'Report'))?.type).toBe('application/pdf')
            expect(base64ToPdfBlob(btoa(text))?.type).toBe('application/pdf')
        }
    })

    it('returns null for invalid base64', () => {
        expect(base64ToPdfBlob('%%%')).toBeNull()
    })
})
