import { describe, expect, it } from 'bun:test'
import {
    getCodexModelFamilyLabel,
    isCodexModelFamilySelector,
    listCodexModelFamilies,
    resolveCodexModelFamily
} from './codexModelFamilies'

const catalog = (...ids: string[]) => ids.map((id) => ({ id, displayName: id }))

describe('Codex model families', () => {
    it('picks the numerically newest stable version of the requested family only', () => {
        const models = catalog('gpt-6.9-astra', 'gpt-6.10-astra', 'gpt-6-astra', 'gpt-7-sol')
        expect(resolveCodexModelFamily('latest:astra', models)?.id).toBe('gpt-6.10-astra')
        expect(resolveCodexModelFamily('latest:sol', models)?.id).toBe('gpt-7-sol')
    })

    it('ignores previews, specialized variants, and other providers', () => {
        expect(resolveCodexModelFamily('latest:astra', [
            ...catalog('gpt-6-astra', 'gpt-7-astra-preview', 'gpt-7-astra-mini', 'openai/gpt-7-astra', 'claude-7-astra', 'gpt-20261201-astra'),
            { id: 'gpt-8-astra', displayName: 'GPT-8-Astra (Preview)' },
            { id: 'gpt-9-astra', displayName: 'GPT-9-Astra Mini' },
            { id: 'gpt-10-astra', displayName: 'Preview GPT-10-Astra' },
            { id: 'gpt-11-astra', displayName: 'GPT-11 Mini Astra' }
        ])?.id).toBe('gpt-6-astra')
        expect(resolveCodexModelFamily('latest:astra', [{ id: 'gpt-6.3-astra', displayName: 'GPT-6.3 Astra' }])?.id).toBe('gpt-6.3-astra')
    })

    it('resolves to nothing instead of another family when there is no match', () => {
        expect(resolveCodexModelFamily('latest:luna', catalog('gpt-7-sol'))).toBeNull()
        expect(resolveCodexModelFamily('latest:unknown', catalog('gpt-7-unknown'))).toBeNull()
        expect(getCodexModelFamilyLabel('latest:constructor')).toBe('constructor')
    })

    it('offers only families the catalog contains and never reads a pin as a family', () => {
        expect(listCodexModelFamilies(catalog('gpt-6-sol', 'gpt-6-astra', 'gpt-6.1-sol', 'gpt-5.3-codex', 'gpt-reserve'))
            .map(({ selector, model }) => [selector, model.id])).toEqual([
            ['latest:astra', 'gpt-6-astra'],
            ['latest:sol', 'gpt-6.1-sol']
        ])
        expect(isCodexModelFamilySelector('gpt-6-astra')).toBe(false)
        expect(isCodexModelFamilySelector('auto')).toBe(false)
    })
})
