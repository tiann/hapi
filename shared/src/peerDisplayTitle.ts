import { stripVTControlCharacters } from 'node:util'

/**
 * Strip VT/ANSI and remaining C0/C1 controls. Shared by CLI peer labels
 * (`terminalText` / resolvePeerSessionLabel) and hub session search matching so
 * displayed titles and searchable titles cannot drift.
 */
export function stripTerminalControls(value: string): string {
    // stripVT removes ESC-based VT; also scrub C0 + DEL + C1 (incl. 8-bit OSC/ST).
    return stripVTControlCharacters(value).replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ')
}

/**
 * Normalize a peer title the way agents see it in dense/list rows:
 * strip terminal controls, then collapse whitespace.
 */
export function normalizeDisplayedPeerTitle(value: string): string {
    return stripTerminalControls(value).replace(/\s+/g, ' ').trim()
}
