import { BackgroundWorkRefSchema } from '@hapi/protocol/backgroundWork'
import type { BackgroundWorkRef } from '@hapi/protocol/backgroundWork'

export function asBackgroundWorkRef(value: unknown): BackgroundWorkRef | undefined {
    if (value == null) return undefined
    const parsed = BackgroundWorkRefSchema.safeParse(value)
    return parsed.success ? parsed.data : undefined
}

export function backgroundExitCode(ref: BackgroundWorkRef | undefined): number | null {
    return ref?.terminal?.status === 'exited' && typeof ref.terminal.exitCode === 'number'
        ? ref.terminal.exitCode
        : null
}
