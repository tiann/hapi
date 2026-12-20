import { access, readdir, readFile } from 'fs/promises';
import { dirname, join, resolve } from 'path';
import { homedir } from 'os';
import { parse as parseYaml } from 'yaml';
import { getBuiltinSlashCommands, mergeSlashCommands } from '@hapi/protocol/slashCommands';
import type { SlashCommand, SlashCommandsResponse } from '@hapi/protocol/apiTypes';
import { getAgentDirectoryTraits, resolveDirRef } from './agentDirectories';

export type { SlashCommand } from '@hapi/protocol/apiTypes';

export interface ListSlashCommandsRequest {
    agent: string;
}

export type ListSlashCommandsResponse = SlashCommandsResponse;

/**
 * Interface for installed_plugins.json structure
 */
interface InstalledPluginsFile {
    version: number;
    plugins: Record<string, Array<{
        scope: string;
        installPath: string;
        version: string;
        installedAt: string;
        lastUpdated: string;
        gitCommitSha?: string;
    }>>;
}

/**
 * Parse frontmatter from a markdown file content.
 * Returns the description (from frontmatter) and the body content.
 */
function parseFrontmatter(fileContent: string): { description?: string; content: string } {
    // Match frontmatter: starts with ---, ends with ---
    const match = fileContent.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
    if (match) {
        const yamlContent = match[1];
        const body = match[2].trim();
        try {
            const parsed = parseYaml(yamlContent) as Record<string, unknown> | null;
            const description = typeof parsed?.description === 'string' ? parsed.description : undefined;
            return { description, content: body };
        } catch {
            // Invalid YAML - the --- block is not valid frontmatter, return entire file
            return { content: fileContent.trim() };
        }
    }
    // No frontmatter, entire file is content
    return { content: fileContent.trim() };
}

/**
 * Get the agent's config home: its override environment variable when set,
 * otherwise the declared home-relative default.
 */
function getAgentConfigHome(agent: string): string {
    const traits = getAgentDirectoryTraits(agent);
    // `??` on the raw agent id (no normalization, an empty override stays empty) is this
    // module's pre-table behavior; skills.ts deliberately reads with `||` instead.
    const override = traits.configDirEnvVar === null ? undefined : process.env[traits.configDirEnvVar];
    return override ?? join(homedir(), ...traits.configDirSegments);
}

/**
 * Get the user commands directory for an agent type.
 * Returns null if the agent doesn't support user commands.
 */
function getUserCommandsDir(agent: string): string | null {
    // opencode follows the XDG base directory spec rather than a per-flavor override, so
    // its user commands resolve here instead of from the directory table.
    if (agent === 'opencode') {
        const xdgConfigHome = process.env.XDG_CONFIG_HOME ?? join(homedir(), '.config');
        return join(xdgConfigHome, 'opencode', 'command');
    }
    const dir = getAgentDirectoryTraits(agent).userCommandsDir;
    if (!dir) {
        return null;
    }
    return resolveDirRef(dir, homedir(), getAgentConfigHome(agent));
}

/**
 * Get the project commands directory for an agent type.
 * Returns null if the agent doesn't support project commands.
 */
function getProjectCommandsDir(agent: string, projectDir: string): string | null {
    const segments = getAgentDirectoryTraits(agent).projectCommandsDirSegments;
    return segments ? join(projectDir, ...segments) : null;
}

async function pathExists(path: string): Promise<boolean> {
    try {
        await access(path);
        return true;
    } catch {
        return false;
    }
}

async function listProjectCommandDirs(agent: string, projectDir?: string): Promise<string[]> {
    if (!projectDir) {
        return [];
    }

    const resolvedProjectDir = resolve(projectDir);
    const directories = [resolvedProjectDir];
    let currentDirectory = resolvedProjectDir;

    while (true) {
        if (await pathExists(join(currentDirectory, '.git'))) {
            return [...directories]
                .reverse()
                .map((directory) => getProjectCommandsDir(agent, directory))
                .filter((directory): directory is string => directory !== null);
        }

        const parentDirectory = dirname(currentDirectory);
        if (parentDirectory === currentDirectory) {
            const dir = getProjectCommandsDir(agent, resolvedProjectDir);
            return dir ? [dir] : [];
        }

        currentDirectory = parentDirectory;
        directories.push(currentDirectory);
    }
}

/**
 * Scan a directory for commands (*.md files).
 * Returns commands with parsed frontmatter.
 */
async function scanCommandsDir(
    dir: string,
    source: 'user' | 'plugin' | 'project',
    pluginName?: string
): Promise<SlashCommand[]> {
    async function scanRecursive(currentDir: string, segments: string[]): Promise<SlashCommand[]> {
        const entries = await readdir(currentDir, { withFileTypes: true }).catch(() => null);
        if (!entries) {
            return [];
        }

        const commandsByEntry = await Promise.all(
            entries.map(async (entry): Promise<SlashCommand[]> => {
                if (entry.name.startsWith('.') || entry.isSymbolicLink()) {
                    return [];
                }

                if (entry.isDirectory()) {
                    if (entry.name.includes(':')) return [];
                    return scanRecursive(join(currentDir, entry.name), [...segments, entry.name]);
                }

                if (!entry.isFile() || !entry.name.endsWith('.md')) {
                    return [];
                }

                const baseName = entry.name.slice(0, -3);
                if (!baseName || baseName.includes(':')) {
                    return [];
                }

                const localName = [...segments, baseName].join(':');
                const name = pluginName ? `${pluginName}:${localName}` : localName;
                const fallbackDescription = source === 'plugin' ? `${pluginName ?? 'plugin'} command` : 'Custom command';

                try {
                    const filePath = join(currentDir, entry.name);
                    const fileContent = await readFile(filePath, 'utf-8');
                    const parsed = parseFrontmatter(fileContent);

                    return [{
                        name,
                        description: parsed.description ?? fallbackDescription,
                        source,
                        content: parsed.content,
                        pluginName,
                    }];
                } catch {
                    return [{
                        name,
                        description: fallbackDescription,
                        source,
                        pluginName,
                    }];
                }
            })
        );

        return commandsByEntry.flat();
    }

    const commands = await scanRecursive(dir, []);
    return commands.sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * Scan user-defined commands from ~/.claude/commands/ or equivalent
 */
async function scanUserCommands(agent: string): Promise<SlashCommand[]> {
    const dir = getUserCommandsDir(agent);
    if (!dir) {
        return [];
    }
    return scanCommandsDir(dir, 'user');
}

/**
 * Scan project-defined commands from <projectDir>/.claude/commands/ or equivalent.
 */
async function scanProjectCommands(agent: string, projectDir?: string): Promise<SlashCommand[]> {
    const dirs = await listProjectCommandDirs(agent, projectDir);
    const commands = await Promise.all(dirs.map(async (dir) => await scanCommandsDir(dir, 'project')));
    return commands.flat();
}

/**
 * Scan plugin commands from installed plugins.
 * Reads the agent's plugins/installed_plugins.json to find installed plugins,
 * then scans each plugin's commands directory.
 */
async function scanPluginCommands(agent: string): Promise<SlashCommand[]> {
    // Only flavors that declare command-plugin support are scanned
    if (!getAgentDirectoryTraits(agent).supportsCommandPlugins) {
        return [];
    }

    const installedPluginsPath = join(getAgentConfigHome(agent), 'plugins', 'installed_plugins.json');

    try {
        const content = await readFile(installedPluginsPath, 'utf-8');
        const installedPlugins = JSON.parse(content) as InstalledPluginsFile;

        if (!installedPlugins.plugins) {
            return [];
        }

        const allCommands: SlashCommand[] = [];

        // Process each installed plugin
        for (const [pluginKey, installations] of Object.entries(installedPlugins.plugins)) {
            // Plugin key format: "pluginName@marketplace" or "@scope/pluginName@marketplace"
            // Use the last '@' as the separator between plugin name and marketplace
            const lastAtIndex = pluginKey.lastIndexOf('@');
            const pluginName = lastAtIndex > 0 ? pluginKey.substring(0, lastAtIndex) : pluginKey;

            if (installations.length === 0) continue;

            // Sort installations by lastUpdated descending to get the newest one
            const sortedInstallations = [...installations].sort((a, b) => {
                return new Date(b.lastUpdated).getTime() - new Date(a.lastUpdated).getTime();
            });

            const installation = sortedInstallations[0];
            if (!installation?.installPath) continue;

            const commandsDir = join(installation.installPath, 'commands');
            const commands = await scanCommandsDir(commandsDir, 'plugin', pluginName);
            allCommands.push(...commands);
        }

        return allCommands.sort((a, b) => a.name.localeCompare(b.name));
    } catch {
        // installed_plugins.json doesn't exist or is invalid
        return [];
    }
}

/**
 * List all available slash commands for an agent type.
 * Returns built-in commands, user-defined commands, plugin commands, and project commands.
 *
 * Merge order follows locality precedence for custom commands:
 * built-in -> global user -> plugin -> project (project overrides same-name globals).
 */
export async function listSlashCommands(agent: string, projectDir?: string): Promise<SlashCommand[]> {
    const builtin = getBuiltinSlashCommands(agent);

    // Scan all command sources in parallel
    const [user, plugin, project] = await Promise.all([
        scanUserCommands(agent),
        scanPluginCommands(agent),
        scanProjectCommands(agent, projectDir),
    ]);

    return mergeSlashCommands([...builtin, ...user, ...plugin, ...project]);
}
