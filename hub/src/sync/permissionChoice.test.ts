import { expect, it } from 'bun:test'
import type { PermissionOption } from '@hapi/protocol/schemas'
import { SyncEngine } from './syncEngine'

it('does not let a reply without an option choose between several answers', async () => {
    const plans: PermissionOption[] = [
        { id: 'plan_opt_0', kind: 'allow', label: 'Small fix', scope: 'once' },
        { id: 'plan_opt_1', kind: 'allow', label: 'Rewrite', scope: 'once' }
    ]
    const sent: unknown[] = []
    const approve = (options: PermissionOption[], optionId?: string) => SyncEngine.prototype.approvePermission.call({
        getSession: () => ({ agentState: { requests: { r1: { tool: 'plan', arguments: {}, options } } } }),
        rpcGateway: { approvePermission: async (...args: unknown[]) => { sent.push(args.at(-1)) } }
    } as unknown as SyncEngine, 's1', 'r1', undefined, undefined, undefined, undefined, undefined, optionId)

    await expect(approve(plans)).rejects.toThrow('several answers')
    await approve(plans, 'plan_opt_1')
    await approve([plans[0], { id: 'always', kind: 'allow', label: 'Always', scope: 'permanent' }])
    expect(sent).toEqual(['plan_opt_1', undefined])
})
