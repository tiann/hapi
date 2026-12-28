import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";

export function encodeProjectId(workingDirectory: string): string {
    return resolve(workingDirectory).replace(/[^a-zA-Z0-9]/g, '-');
}

export function resolveClaudeConfigDir(workingDirectory?: string, home?: string): string {
    const configured = process.env.CLAUDE_CONFIG_DIR?.trim();
    if (configured) {
        if (isAbsolute(configured)) {
            return configured;
        }
        // Relative CLAUDE_CONFIG_DIR is resolved by the Claude child against
        // its workspace cwd. The HAPI CLI or runner process often has a different cwd.
        return workingDirectory !== undefined
            ? resolve(workingDirectory, configured)
            : resolve(configured);
    }
    return join(home || homedir(), '.claude');
}

export function getClaudeProjectsDir(workingDirectory?: string, home?: string): string {
    return join(resolveClaudeConfigDir(workingDirectory, home), 'projects');
}

export function getProjectPath(workingDirectory: string, home?: string): string {
    return join(getClaudeProjectsDir(workingDirectory, home), encodeProjectId(workingDirectory));
}
