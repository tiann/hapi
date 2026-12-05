import { SKILL_LOOKUP_INSTRUCTION } from '@/modules/common/skillLookupInstruction'
import { withSessionJobInstruction } from '@/modules/common/sessionJobInstruction'
import { withSessionSummaryInstruction } from '@/modules/common/sessionSummaryInstruction'
import { buildPerTurnTitleParagraph, isAutoTitlePerTurnEnabled } from '@/modules/common/titleInstruction'

/** Stock (per-turn mode off) title line, kept verbatim so off-mode prompts stay byte-identical. */
const GROK_STOCK_TITLE_LINE =
    'Use the tool "hapi_change_title" once after the initial request is clear to set a concise session title. Do not rename for routine progress or substeps.'

export const GROK_TITLE_INSTRUCTION = `${GROK_STOCK_TITLE_LINE}\n${SKILL_LOOKUP_INSTRUCTION}`

export function getGrokTitleInstruction(env: NodeJS.ProcessEnv = process.env): string {
    // The title line is resolved at call time so the Hub's per-turn title
    // preference (session bootstrap) and HAPI_AUTO_TITLE_PER_TURN apply.
    const titleLine = isAutoTitlePerTurnEnabled(env)
        ? buildPerTurnTitleParagraph('hapi_change_title')
        : GROK_STOCK_TITLE_LINE
    const base = `${titleLine}\n${SKILL_LOOKUP_INSTRUCTION}`
    return withSessionSummaryInstruction(withSessionJobInstruction(base), env)
}
