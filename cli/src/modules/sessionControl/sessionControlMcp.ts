import { z } from 'zod'
import { SESSION_ID_PREFIX_PARAM_DESCRIPTION } from '@hapi/protocol/sessionCitation'
import { controlSession, type SessionAction } from './sessionControl'

const sessionIdPrefix = z.string().trim().min(1).describe(SESSION_ID_PREFIX_PARAM_DESCRIPTION)
const answerInput = z.object({
    sessionIdPrefix,
    requestId: z.string().min(1).describe('Id of the pending request, as shown by inspect_peer'),
    approve: z.boolean().describe('true approves this one request, false denies it')
})
const deleteInput = z.object({ sessionIdPrefix })

async function run(sessionIdPrefix: string, action: SessionAction) {
    try {
        const { sessionId, name } = await controlSession(sessionIdPrefix, action)
        return { content: [{ type: 'text' as const, text: `${action.type}: OK - ${sessionId} (${name})` }], isError: false }
    } catch (error) {
        return { content: [{ type: 'text' as const, text: error instanceof Error ? error.message : String(error) }], isError: true }
    }
}

/** Like spawn_peer, these are never pre-approved: the permission mode of the calling session decides. */
export const SESSION_CONTROL_TOOLS = [
    {
        name: 'answer_peer_permission',
        config: {
            title: 'Answer Peer Permission',
            description: 'Approve or deny one pending permission request of another HAPI session. '
                + 'Read it with inspect_peer first and judge what it would do.',
            inputSchema: answerInput as z.ZodTypeAny
        },
        run: async (args: unknown) => {
            const { sessionIdPrefix, requestId, approve } = answerInput.parse(args)
            return run(sessionIdPrefix, { type: approve ? 'approve' : 'deny', requestId })
        }
    },
    {
        name: 'delete_peer',
        config: {
            title: 'Delete Peer Session',
            description: 'Permanently delete an inactive HAPI session and its history. '
                + 'Only one you started or the user named. `hapi archive <id>` only stops it.',
            inputSchema: deleteInput as z.ZodTypeAny
        },
        run: async (args: unknown) => run(deleteInput.parse(args).sessionIdPrefix, { type: 'delete' })
    }
] as const
