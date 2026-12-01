// Issue #1700: over 4,000 characters or 40 lines.
export function isLongMessage(text: string): boolean {
    return text.length > 4000 || text.split('\n').length > 40
}

type PasteComposer = {
    getState: () => { text: string; attachments: readonly { id: string; status: { type: string } }[] }
    setText: (text: string) => void
    addAttachment: (file: File) => Promise<void>
    attachment: (selector: { id: string }) => { remove: () => Promise<void> }
}

// Moves the paste into a .txt attachment. If the upload doesn't end up ready,
// the paste goes back into the draft (in place if the draft is untouched,
// otherwise appended) so it is never lost.
export async function attachLongPaste(composer: PasteComposer, paste: string): Promise<void> {
    const file = new File([paste], 'pasted-text.txt', { type: 'text/plain' })
    const original = composer.getState().text
    const stripped = original.replace(paste, '')
    composer.setText(stripped)
    try {
        await composer.addAttachment(file)
    } catch (error) {
        console.error('Error attaching pasted text:', error)
    }
    const attachment = composer.getState().attachments.find((a) => 'file' in a && a.file === file)
    if (attachment && attachment.status.type !== 'incomplete') return
    if (attachment) await composer.attachment({ id: attachment.id }).remove().catch(() => {})
    const current = composer.getState().text
    composer.setText(current === stripped ? original : current ? `${current}\n${paste}` : paste)
}
