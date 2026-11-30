import { fuzzySkillDistance } from '@/utils/skillSearch'

/**
 * Finds the active word at the cursor position that starts with one of the given prefixes
 * @param content The full text content
 * @param selection The current cursor position/selection
 * @param prefixes Array of prefix characters to look for (e.g., ['@', '/'])
 * @returns An object containing word info, or undefined if no prefixed word is found
 */

// Characters that stop the active word search (hard stops — do not cross).
const STOP_CHARACTERS = ['\n', ',', '(', ')', '[', ']', '{', '}', '<', '>', ';', '!', '?', '.']
const SKILL_STOP_CHARACTERS = /[\s、。，；：！？（）【】《》「」『』〈〉“”‘’…—]/
const SKILL_BRACKETS = /[\p{Ps}\p{Pe}<>＜＞]/u

/** Rich-composer mirror uses U+FFFC for session atoms — hard word boundary. */
const MENTION_MIRROR_CHAR = '\uFFFC'

function isHardStopChar(char: string): boolean {
    return char === MENTION_MIRROR_CHAR || STOP_CHARACTERS.includes(char)
}

function isSkillStopChar(char: string): boolean {
    return isHardStopChar(char) || SKILL_STOP_CHARACTERS.test(char) || SKILL_BRACKETS.test(char)
}

function isPrefixBoundaryBefore(content: string, index: number): boolean {
    if (index === 0) return true
    const prev = content.charAt(index - 1)
    return prev === ' ' || prev === '\n' || prev === MENTION_MIRROR_CHAR
}

interface Selection {
    start: number
    end: number
}

export interface ActiveWord {
    word: string           // Full word from prefix to end (e.g., "@username")
    activeWord: string     // Part from prefix to cursor (e.g., "@use")
    offset: number         // Starting position of the word
    length: number         // Total length of the complete word
    activeLength: number   // Length from prefix to cursor
    endOffset: number      // Position where the word ends (offset + length)
}

function findActiveWordStart(
    content: string,
    selection: Selection,
    prefixes: string[]
): number {
    let startIndex = selection.start - 1
    let spaceIndex = -1
    let foundPrefix = false
    let prefixIndex = -1

    while (startIndex >= 0) {
        const char = content.charAt(startIndex)

        // Hard stops (newline / mention atom / punctuation) — never cross.
        if (isHardStopChar(char)) {
            if (foundPrefix) {
                return prefixIndex
            }
            return startIndex + 1
        }
        // Soft space boundary (same as historical textarea behavior).
        if (char === ' ') {
            if (foundPrefix) {
                return prefixIndex
            }
            if (spaceIndex >= 0) {
                return spaceIndex + 1
            }
            spaceIndex = startIndex
            startIndex--
            continue
        }
        // Prefix at a word boundary
        if (prefixes.includes(char) && isPrefixBoundaryBefore(content, startIndex)) {
            if (char === '@') {
                foundPrefix = true
                prefixIndex = startIndex
                return startIndex
            }
            return startIndex
        }
        startIndex--
    }

    // Reached beginning of text
    if (foundPrefix) {
        return prefixIndex
    }
    return (spaceIndex >= 0 ? spaceIndex : startIndex) + 1
}

function findSkillWordStart(content: string, cursor: number): number {
    let activeStart = -1
    for (let index = cursor - 1; index >= 0; index--) {
        const char = content.charAt(index)
        if (char === '$') {
            if (activeStart < 0) activeStart = index
            if (index === 0 || isSkillStopChar(content.charAt(index - 1))) return activeStart
        }
        if (isSkillStopChar(char)) break
    }
    return -1
}

function isCataloguedSkillBoundary(content: string, index: number, names: readonly string[]): boolean {
    for (let previous = index; previous >= 0;) {
        if (findSkillWordStart(content, previous + 1) === previous) return true
        const start = content.lastIndexOf('$', previous - 1)
        if (start < 0 || start >= previous) return false
        const name = content.slice(start + 1, previous).toLowerCase()
        if (Array.from(name).some(isSkillStopChar) && !names.includes(name)) return false
        previous = start
    }
    return false
}

function isSingleEditOrSwap(text: string, target: string): boolean {
    if (Math.abs(text.length - target.length) > 1) return false
    let index = 0
    while (index < Math.min(text.length, target.length) && text[index] === target[index]) index++
    if (text.length > target.length) return text.slice(index + 1) === target.slice(index)
    if (target.length > text.length) return text.slice(index) === target.slice(index + 1)
    if (index === text.length) return false
    if (text.slice(index + 1) === target.slice(index + 1)) return true
    return index + 1 < text.length && text[index] === target[index + 1]
        && text[index + 1] === target[index] && text.slice(index + 2) === target.slice(index + 2)
}

export function getSuggestionReplaceEnd(
    content: string,
    active: ActiveWord,
    suggestion: string,
    skillNames: readonly string[] = [],
): number {
    if (!active.word.startsWith('$') || !suggestion.startsWith('$')) return active.endOffset

    const selected = suggestion.toLowerCase()
    const typed = active.activeWord.toLowerCase()
    const typedEnd = active.offset + active.activeLength
    const selectedEnd = active.offset + suggestion.length
    const endsAtSeparator = isSkillStopChar(typed.charAt(typed.length - 1))
    if (endsAtSeparator) {
        const next = content.charAt(selectedEnd)
        const exactMatch = selectedEnd >= active.endOffset && !/[\s$\uFFFC]/.test(suggestion.slice(1))
            && content.slice(active.offset, selectedEnd).toLowerCase() === selected
            && (!next || next === '$' || isSkillStopChar(next))
        return exactMatch ? selectedEnd : typedEnd
    }

    let cataloguedEnd = active.endOffset
    let confirmedCataloguedWord = false
    for (const name of skillNames) {
        const end = active.offset + name.length + 1
        if (end < cataloguedEnd || /[\s$\uFFFC]/.test(name)) continue
        const nameKey = name.toLowerCase()
        const unread = content.slice(typedEnd, end)
        if (selected !== `$${nameKey}`) {
            const hasTypedBracket = SKILL_BRACKETS.test(typed)
            const hasProseBoundary = Array.from(unread).some(char => isSkillStopChar(char) && char !== '—'
                && !(hasTypedBracket && /[\p{Pe}>＞]/u.test(char)))
            if (hasProseBoundary) continue
        }
        const next = content.charAt(end)
        if (next && next !== '$' && !isSkillStopChar(next)) continue
        if (content.slice(active.offset + 1, end).toLowerCase() !== nameKey) continue
        cataloguedEnd = end
        confirmedCataloguedWord = true
    }
    const typedPunctuation = Array.from(typed).some(isSkillStopChar)
    if (cataloguedEnd > active.endOffset || (confirmedCataloguedWord && typedPunctuation)) return cataloguedEnd

    const word = active.word.toLowerCase()
    if (typedEnd < active.endOffset && typedPunctuation
        && !selected.startsWith(word)
        && !(selected.startsWith(typed) && isSingleEditOrSwap(word, selected))) return typedEnd

    if (selectedEnd <= active.endOffset) {
        return active.endOffset
    }
    if (/[\s$\uFFFC]/.test(suggestion.slice(1))) {
        return active.endOffset
    }
    for (let end = Math.min(selectedEnd, content.length); end > active.endOffset; end--) {
        const next = content.charAt(end)
        if (next && next !== '$' && !isSkillStopChar(next)) continue
        if (end < selectedEnd) {
            const suffix = content.slice(active.endOffset, end)
            if (!suffix.startsWith('—') || isSkillStopChar(content.charAt(end - 1))
                || Array.from(suffix.slice(1)).some(isSkillStopChar)) continue
        }
        if (selected.startsWith(content.slice(active.offset, end).toLowerCase())) return end
    }
    return active.endOffset
}

function findCataloguedSkillWordStart(content: string, cursor: number, skillNames: readonly string[]): number {
    if (!skillNames.length) return -1
    const names = skillNames.map(name => name.toLowerCase())
    const maxLength = names.reduce((longest, name) => Math.max(longest, name.length), 0)
    for (let index = cursor - 1; index >= Math.max(0, cursor - 2 * maxLength - 3); index--) {
        const char = content.charAt(index)
        if (char === '$') {
            if (!isCataloguedSkillBoundary(content, index, names)) return -1
            const query = content.slice(index + 1, cursor).toLowerCase()
            if (/\s/.test(query)) {
                if (names.some(name => query.startsWith(name) && /\s/.test(query.charAt(name.length)))) return -1
                return names.some(name => name.startsWith(query)) ? index : -1
            }
            const separators = Array.from(query).filter(isSkillStopChar)
            if (!separators.length) return index
            if (names.some(name => name.startsWith(query))) return index
            if (separators.some(separator => separator !== '—')) return -1
            return names.some(name => matchesPunctuatedSkillTypo(query, name)) ? index : -1
        }
        if (char === MENTION_MIRROR_CHAR || (char !== ' ' && /\s/.test(char))) break
    }
    return -1
}

function matchesPunctuatedSkillTypo(query: string, name: string): boolean {
    if (!Number.isFinite(fuzzySkillDistance(query, name))) return false
    let stemEnd = 0
    for (let index = 0; index < query.length - 1 && query[index] === name[index]; index++) {
        if (isSkillStopChar(query.charAt(index))) stemEnd = index + 1
    }
    if (stemEnd > 0) return Number.isFinite(fuzzySkillDistance(query.slice(stemEnd), name.slice(stemEnd)))
    for (let index = 1; index < query.length - 1; index++) {
        const separator = query.charAt(index)
        if (!isSkillStopChar(separator)) continue
        const nameSeparator = name.indexOf(separator)
        return nameSeparator > 0 && name.slice(nameSeparator).startsWith(query.slice(index))
    }
    return false
}

function findActiveWordEnd(
    content: string,
    cursorPos: number,
    prefix: string
): number {
    let endIndex = cursorPos

    while (endIndex < content.length) {
        const char = content.charAt(endIndex)

        // For file paths starting with @, don't stop at / or .
        if (prefix === '@' && (char === '/' || char === '.')) {
            endIndex++
            continue
        }

        const isWordEnd = prefix === '$' ? char === '$' || isSkillStopChar(char) : char === ' ' || isHardStopChar(char)
        if (isWordEnd) {
            break
        }
        endIndex++
    }

    return endIndex
}

export function findActiveWord(
    content: string,
    selection: Selection,
    prefixes: string[] = ['@', '/'],
    skillNames: readonly string[] = []
): ActiveWord | undefined {
    // Only detect when cursor is at a single point (no text selected)
    if (selection.start !== selection.end) {
        return undefined
    }

    // Don't detect if cursor is at the very beginning
    if (selection.start === 0) {
        return undefined
    }

    let startIndex = findActiveWordStart(content, selection, prefixes)
    const legacyPrefix = content.charAt(startIndex)
    if (prefixes.includes('$') && (legacyPrefix === '$' || !prefixes.includes(legacyPrefix))) {
        startIndex = findSkillWordStart(content, selection.end)
        if (startIndex < 0) startIndex = findCataloguedSkillWordStart(content, selection.end, skillNames)
        if (startIndex < 0) return undefined
    }
    const activeWordPart = content.substring(startIndex, selection.end)

    // Check if the active word ends with a space - if so, no active word
    if (activeWordPart.endsWith(' ')) {
        return undefined
    }

    // Check if the word starts with one of our prefixes
    if (activeWordPart.length > 0) {
        const firstChar = activeWordPart.charAt(0)
        if (prefixes.includes(firstChar)) {
            // Find where the word ends after the cursor
            const endIndex = findActiveWordEnd(content, selection.end, firstChar)
            const fullWord = content.substring(startIndex, endIndex)

            // Don't return just the prefix character alone
            if (activeWordPart.length === 1 && fullWord.length === 1) {
                return {
                    word: fullWord,
                    activeWord: activeWordPart,
                    offset: startIndex,
                    length: fullWord.length,
                    activeLength: activeWordPart.length,
                    endOffset: endIndex
                } // Return single prefix to show suggestions immediately
            }
            return {
                word: fullWord,
                activeWord: activeWordPart,
                offset: startIndex,
                length: fullWord.length,
                activeLength: activeWordPart.length,
                endOffset: endIndex
            }
        }
    }

    return undefined
}

/**
 * Extracts just the query part without the prefix
 * @param activeWord The active word including prefix
 * @returns The query string without prefix
 */
export function getActiveWordQuery(activeWord: string): string {
    if (activeWord.length > 1) {
        return activeWord.substring(1)
    }
    return ''
}
