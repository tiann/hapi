const FENCE = /^ {0,3}(`{3,}|~{3,})/
const DEFINITION = /^ {0,3}\[(?!\^)[^\]]+\]:\s*(\S)?/
const FOOTNOTE = /^ {0,3}\[\^[^\]\s]+\]:/
const LIST_ITEM = /^ {0,3}(?:[-*+]|\d{1,9}[.)])\s/

/**
 * Splits Markdown that is still being written into finished blocks and one open
 * block. Finished blocks never change, so only the open one is parsed again.
 * A footnote is the exception: it needs its references in the same document, so
 * it joins everything into one open block.
 */
export class MarkdownBlockSplitter {
    blocks: readonly string[] = []
    open = ''
    /** Link reference definitions of the whole text, one per line. */
    definitions = ''
    /** Position in `open` up to which complete lines were already scanned. */
    private scanned = 0
    private fence: string | null = null
    private math = false
    private joined = false
    private definitionLabel = ''
    private afterBlank = false

    /** True while the open block is inside a code fence. */
    get inFence(): boolean {
        return this.fence !== null
    }

    append(text: string): void {
        this.open += text
        for (let end = this.open.indexOf('\n', this.scanned); end !== -1; end = this.open.indexOf('\n', this.scanned)) {
            const line = this.open.slice(this.scanned, end)
            if (this.startsBlock(line)) {
                this.blocks = [...this.blocks, this.open.slice(0, this.scanned)]
                this.open = this.open.slice(this.scanned)
                end = line.length
            }
            this.scanned = end + 1
            this.track(line)
        }
    }

    private startsBlock(line: string): boolean {
        if (this.joined) return false
        // An unindented fence interrupts a paragraph even without a blank line.
        if (!this.fence && !this.math && /^(?:`{3}|~{3})/.test(line) && this.open.slice(0, this.scanned).trim()) return true
        if (!this.afterBlank || this.fence || this.math || !line.trim() || /^\s/.test(line)) return false
        // Items separated by blank lines are still one list.
        return !(LIST_ITEM.test(line) && LIST_ITEM.test(this.open.trimStart()))
    }

    private track(line: string): void {
        const marker = FENCE.exec(line)?.[1]
        const label = this.definitionLabel
        this.definitionLabel = ''
        if (this.fence) {
            if (marker && marker[0] === this.fence[0] && marker.length >= this.fence.length && !line.trim().slice(marker.length)) {
                this.fence = null
                this.afterBlank = true
                return
            }
        } else if (marker) {
            this.fence = marker
        } else if (line.trim() === '$$') {
            this.math = !this.math
        } else if (!this.math) {
            const definition = DEFINITION.exec(line)
            // The destination may be on the next line.
            if (definition?.[1]) this.definitions += `${line}\n`
            else if (definition) this.definitionLabel = line
            else if (label && line.trim()) this.definitions += `${label} ${line.trim()}\n`
            if (!this.joined && FOOTNOTE.test(line)) this.join()
        }
        this.afterBlank = !line.trim() && this.open.trim() !== ''
    }

    private join(): void {
        const before = this.blocks.join('')
        this.blocks = []
        this.open = before + this.open
        this.scanned += before.length
        this.joined = true
    }
}
