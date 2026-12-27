import { describe, expect, it } from 'vitest';
import { hapiPermissionOption, orderPermissionOptions } from './permissionOptions';

describe('orderPermissionOptions', () => {
    it('puts the narrowest approval first and denials last', () => {
        const ordered = orderPermissionOptions([
            { id: 'always', kind: 'allow', label: 'Always allow', scope: 'permanent' },
            { id: 'plan-a', kind: 'allow', label: 'Plan A', scope: 'once' },
            { id: 'reject', kind: 'deny', label: 'Reject', scope: 'once' },
            { id: 'plan-b', kind: 'allow', label: 'Plan B', scope: 'once' },
            hapiPermissionOption('allow_same_request')
        ]);

        expect(ordered.map((option) => option.id)).toEqual([
            'plan-a', 'plan-b', 'hapi:allow_same_request', 'always', 'reject'
        ]);
    });
});

describe('hapiPermissionOption', () => {
    it('says how long a rule lasts only when it ends with the session', () => {
        const rules = ['npm run *']
        expect(hapiPermissionOption('allow_rules', { rules }).label).toBe('Don\'t ask again for npm run * in this session')
        expect(hapiPermissionOption('allow_rules', { rules, scope: 'permanent' }).label).toBe('Don\'t ask again for npm run *')
    })
})
