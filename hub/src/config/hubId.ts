import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { z } from 'zod'
import { getConfiguration } from '../configuration'
import { getOrCreateJsonFile } from './generators'

const hubIdFileSchema = z.object({
    hubId: z.string().trim().min(1)
})

let cachedHubId: string | null = null
let cachedDataDir: string | null = null

export async function getOrCreateHubId(dataDir?: string): Promise<string> {
    const resolvedDir = dataDir ?? getConfiguration().dataDir
    if (cachedHubId !== null && cachedDataDir === resolvedDir) {
        return cachedHubId
    }

    const hubIdFile = join(resolvedDir, 'hub-id.json')

    const result = await getOrCreateJsonFile({
        filePath: hubIdFile,
        readValue: (raw) => {
            const parsed = hubIdFileSchema.parse(JSON.parse(raw))
            return parsed.hubId
        },
        writeValue: (hubId) => JSON.stringify({ hubId }, null, 4),
        generate: () => randomUUID(),
        fileMode: 0o600,
        dirMode: 0o700
    })

    cachedHubId = result.value
    cachedDataDir = resolvedDir
    return result.value
}
