declare module 'vitest' {
    interface ProvidedContext {
        /** Absolute path to this run's isolated hub config (see globalSetup.ts). */
        hapiTestConfigFile: string
    }
}

export {}
