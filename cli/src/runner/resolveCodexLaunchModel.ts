import {
    getCodexModelFamilyLabel,
    isCodexModelFamilySelector,
    resolveCodexModelFamily
} from '@hapi/protocol'
import { listCodexModels } from '@/modules/common/codexModels'

// The hub's HTTP server drops a spawn request idle for 50 s, and startup itself
// may take 30 s. A slower lookup must fail here, not start a session the caller
// was told did not start. It still finishes and is cached for the next attempt.
const CATALOG_TIMEOUT_MS = 10_000

async function listCodexModelsWithinSpawnDeadline(): ReturnType<typeof listCodexModels> {
    let timer: NodeJS.Timeout | undefined
    try {
        return await Promise.race([
            listCodexModels(),
            new Promise<never>((_, reject) => {
                timer = setTimeout(() => reject(new Error('Codex did not list its models in time')), CATALOG_TIMEOUT_MS)
            })
        ])
    } finally {
        clearTimeout(timer)
    }
}

/**
 * Turn `latest:<family>` into this runner's newest model of that family. Any
 * other model is returned unchanged. Throws rather than picking a model the
 * user did not choose.
 */
export async function resolveCodexLaunchModel(model: string | undefined): Promise<string | undefined> {
    if (!isCodexModelFamilySelector(model)) return model

    const label = getCodexModelFamilyLabel(model)
    let catalog: Awaited<ReturnType<typeof listCodexModels>>
    try {
        catalog = await listCodexModelsWithinSpawnDeadline()
    } catch (error) {
        const detail = error instanceof Error ? error.message : String(error)
        throw new Error(`Cannot look up the latest Codex ${label} model on this machine: ${detail}`)
    }
    const resolved = resolveCodexModelFamily(model, catalog)
    if (!resolved) {
        throw new Error(`No stable Codex ${label} model is available on this machine. Choose another model.`)
    }
    return resolved.id
}
