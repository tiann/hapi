export function isLongMessage(text: string): boolean {
    return text.length > 4000 || text.split('\n').length > 40
}

export type LongPaste = {
    text: string
    draft: string
    start: number
    end: number
}
