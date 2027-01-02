import { expect, it } from 'bun:test'
import type { PermissionOption } from '@hapi/protocol/schemas'
import { SyncEngine } from './syncEngine'

it('does not let a reply without an option choose between several answers', async () => {
    const small: PermissionOption = { id: 'plan_opt_0', kind: 'allow', label: 'Small fix', scope: 'once' }
    const rewrite: PermissionOption = { id: 'plan_opt_1', kind: 'allow', label: 'Rewrite', scope: 'once' }
    const always: PermissionOption = { id: 'always', kind: 'allow', label: 'Always', scope: 'permanent' }
    const revise: PermissionOption = { id: 'revise', kind: 'deny', label: 'Revise', scope: 'once' }
    const exit: PermissionOption = { id: 'exit', kind: 'deny', label: 'Reject and Exit', scope: 'once' }

    const sent: unknown[] = []
    const engine = (options: PermissionOption[]) => Object.assign(Object.create(SyncEngine.prototype), {
        getSession: () => ({ agentState: { requests: { r1: { tool: 'plan', arguments: {}, options } } } }),
        rpcGateway: {
            approvePermission: async (...args: unknown[]) => { sent.push(args.at(-1)) },
            denyPermission: async (...args: unknown[]) => { sent.push(args[2] ?? args.at(-1)) }
        }
    }) as SyncEngine
    const approve = (options: PermissionOption[], optionId?: string) =>
        engine(options).approvePermission('s1', 'r1', undefined, undefined, undefined, undefined, undefined, optionId)
    const deny = (options: PermissionOption[], decision?: 'abort', optionId?: string) =>
        engine(options).denyPermission('s1', 'r1', decision, undefined, optionId)

    await expect(approve([small, rewrite, revise])).rejects.toThrow('several answers')
    await approve([small, rewrite], 'plan_opt_1')
    await approve([small, always])
    await expect(deny([small, revise, exit])).rejects.toThrow('several answers')
    await deny([revise, exit], undefined, 'exit')
    await deny([revise, exit], 'abort')
    await deny([small, rewrite, revise])
    expect(sent).toEqual(['plan_opt_1', undefined, 'exit', 'abort', undefined])
})
