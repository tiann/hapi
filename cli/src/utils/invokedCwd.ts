import { isAbsolute } from 'node:path';

let launchCwd: string | undefined;

// Only this CLI invocation owns the override. A terminal or agent may change
// directories before launching another HAPI process.
export function captureInvokedCwd(): void {
    launchCwd = process.env.HAPI_INVOKED_CWD;
    delete process.env.HAPI_INVOKED_CWD;
}

export function getInvokedCwd(): string {
    const invokedCwd = launchCwd ?? process.env.HAPI_INVOKED_CWD;
    if (invokedCwd && isAbsolute(invokedCwd)) {
        return invokedCwd;
    }
    return process.cwd();
}
