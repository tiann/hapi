// Issue #1700: over 4,000 characters or 40 lines.
export function isLongMessage(text: string): boolean {
    return text.length > 4000 || text.split('\n').length > 40
}
