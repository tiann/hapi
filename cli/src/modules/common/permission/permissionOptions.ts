import type { PermissionOption, PermissionOptionAction } from '@hapi/protocol/schemas';

// English text for clients that do not translate the action.
const HAPI_OPTIONS: Record<PermissionOptionAction, Pick<PermissionOption, 'kind' | 'label' | 'scope'>> = {
    allow: { kind: 'allow', label: 'Allow', scope: 'once' },
    allow_rules: { kind: 'allow', label: 'Don\'t ask again', scope: 'session' },
    allow_same_request: { kind: 'allow', label: 'Don\'t ask again for this request in this session', scope: 'session' },
    allow_edits: { kind: 'allow', label: 'Allow all file edits in this session', scope: 'session' },
    deny: { kind: 'deny', label: 'Deny', scope: 'once' },
    abort: { kind: 'abort', label: 'Abort' }
};

/** An option that HAPI words and carries out itself. Its id cannot clash with an agent's option id. */
export function hapiPermissionOption(
    action: PermissionOptionAction,
    details: { scope?: PermissionOption['scope']; rules?: string[] } = {}
): PermissionOption {
    const base = HAPI_OPTIONS[action];
    const scope = details.scope ?? base.scope;
    return {
        ...base,
        id: scope === 'permanent' ? `hapi:${action}:permanent` : `hapi:${action}`,
        action,
        ...(scope ? { scope } : {}),
        ...(details.rules ? {
            label: `${base.label} for ${details.rules.join(', ')}${scope === 'session' ? ' in this session' : ''}`,
            rules: details.rules
        } : {})
    };
}

function rank(option: PermissionOption): number {
    if (option.kind === 'abort') return 5;
    if (option.kind === 'deny') return option.scope === 'permanent' ? 4 : 3;
    return option.scope === 'permanent' ? 2 : option.scope === 'session' ? 1 : 0;
}

/**
 * Narrowest approval first, then denials. Some agents list their lasting approval
 * first, where it is easy to tap by mistake.
 */
export function orderPermissionOptions(options: PermissionOption[]): PermissionOption[] {
    return [...options].sort((a, b) => rank(a) - rank(b));
}
