import { afterEach, describe, expect, it } from 'vitest'
import {
    applyHubAgentTitlePolicy,
    buildAgentTitleSteer,
    getAgentTitlePolicy,
    isNameOnceAgentTitlePolicy,
    isNameOnceTitleLockEnforced,
    resetAgentTitlePolicyForTests
} from './agentTitlePolicy'

afterEach(() => {
    resetAgentTitlePolicyForTests()
    delete process.env.HAPI_AGENT_TITLE_POLICY
})

describe('agentTitlePolicy', () => {
    it('defaults to allow_rename', () => {
        expect(getAgentTitlePolicy({})).toBe('allow_rename')
        expect(isNameOnceAgentTitlePolicy({})).toBe(false)
    })

    it('applies hub bootstrap preference', () => {
        applyHubAgentTitlePolicy('name_once')
        expect(getAgentTitlePolicy({})).toBe('name_once')
        expect(buildAgentTitleSteer('change_title', {})).toContain('spawn label')
        expect(buildAgentTitleSteer('change_title', {})).toContain('one change_title')
    })

    it('lets env override hub for prompt steer only', () => {
        applyHubAgentTitlePolicy('name_once')
        expect(getAgentTitlePolicy({ HAPI_AGENT_TITLE_POLICY: 'allow_rename' })).toBe('allow_rename')
        expect(isNameOnceAgentTitlePolicy({ HAPI_AGENT_TITLE_POLICY: 'allow_rename' })).toBe(false)
        // Lock enforcement still follows the hub preference (#2831).
        expect(isNameOnceTitleLockEnforced()).toBe(true)
    })

    it('keeps allow_rename steer mentioning objective changes', () => {
        expect(buildAgentTitleSteer('mcp__hapi__change_title', {})).toContain('primary objective changes')
    })
})
