import { join } from 'path';
import { isKnownFlavor } from '@hapi/protocol';
import type { AgentFlavor } from '@hapi/protocol';

/**
 * Per-flavor filesystem layout facts for skill and slash-command discovery.
 * CLI-only: only this CLI reads these layouts, so they live next to their
 * consumers (like DEFAULT_COMMANDS in agent/agentLaunchCommand.ts) instead of
 * the shared trait table in @hapi/protocol. The table declares facts only;
 * consumers read the override env vars and resolve homes with their own
 * established semantics.
 */

/** A directory under a base the consumer resolves: the user's home directory or the flavor's config home. */
type DirRef = {
    base: 'home' | 'configDir';
    segments: readonly string[];
};

type AgentDirectoryTraits = {
    /** Env var overriding the flavor's config home; null when it has none. */
    configDirEnvVar: string | null;
    /** Config home segments under the home directory when the override is unset. */
    configDirSegments: readonly string[];
    /** Skill roots scanned after `~/.agents/skills`. */
    userSkillRoots: readonly DirRef[];
    /** Skill roots scanned after `<project>/.agents/skills`, relative to the project directory. */
    projectSkillRoots: readonly (readonly string[])[];
    /** Segments of the flavor's absolute admin skills root, joined verbatim; null when it has none. */
    adminSkillRoot: readonly string[] | null;
    /** User commands directory; null when the flavor has none. */
    userCommandsDir: DirRef | null;
    /** Project commands directory segments; null when the flavor has none. */
    projectCommandsDirSegments: readonly string[] | null;
    /** Whether slash commands are discovered from the flavor's plugin manifest. */
    supportsCommandPlugins: boolean;
};

/** The `~/.<flavor>` convention with no extra roots; also the fallback for unknown flavor ids. */
function defaultTraits(flavor: string): AgentDirectoryTraits {
    return {
        configDirEnvVar: null,
        configDirSegments: [`.${flavor}`],
        userSkillRoots: [],
        projectSkillRoots: [],
        adminSkillRoot: null,
        userCommandsDir: null,
        projectCommandsDirSegments: null,
        supportsCommandPlugins: false,
    };
}

const AGENT_DIRECTORIES = {
    agy: {
        // agy keeps its config home in the gemini config directory.
        configDirEnvVar: null,
        configDirSegments: ['.gemini', 'config'],
        userSkillRoots: [
            { base: 'configDir', segments: ['skills'] },
            { base: 'home', segments: ['.gemini', 'antigravity-cli', 'skills'] },
        ],
        projectSkillRoots: [['.agent', 'skills'], ['_agents', 'skills'], ['_agent', 'skills']],
        adminSkillRoot: null,
        userCommandsDir: null,
        projectCommandsDirSegments: null,
        supportsCommandPlugins: false,
    },
    claude: {
        configDirEnvVar: 'CLAUDE_CONFIG_DIR',
        configDirSegments: ['.claude'],
        userSkillRoots: [{ base: 'configDir', segments: ['skills'] }],
        projectSkillRoots: [['.claude', 'skills']],
        adminSkillRoot: null,
        userCommandsDir: { base: 'configDir', segments: ['commands'] },
        projectCommandsDirSegments: ['.claude', 'commands'],
        supportsCommandPlugins: true,
    },
    codex: {
        configDirEnvVar: 'CODEX_HOME',
        configDirSegments: ['.codex'],
        userSkillRoots: [{ base: 'configDir', segments: ['skills'] }],
        projectSkillRoots: [['.codex', 'skills']],
        adminSkillRoot: ['/etc', 'codex', 'skills'],
        userCommandsDir: { base: 'configDir', segments: ['prompts'] },
        projectCommandsDirSegments: ['.codex', 'prompts'],
        supportsCommandPlugins: false,
    },
    dsh: {
        // Mirrors DSH's own skill-filesystem provider.
        configDirEnvVar: 'DSH_HOME',
        configDirSegments: ['.dsh'],
        userSkillRoots: [{ base: 'configDir', segments: ['skills'] }],
        projectSkillRoots: [['.dsh', 'skills']],
        adminSkillRoot: null,
        userCommandsDir: null,
        projectCommandsDirSegments: null,
        supportsCommandPlugins: false,
    },
    copilot: {
        configDirEnvVar: null,
        configDirSegments: ['.copilot'],
        userSkillRoots: [{ base: 'configDir', segments: ['skills'] }],
        projectSkillRoots: [['.copilot', 'skills'], ['.github', 'skills']],
        adminSkillRoot: null,
        userCommandsDir: null,
        projectCommandsDirSegments: null,
        supportsCommandPlugins: false,
    },
    cursor: defaultTraits('cursor'),
    gemini: defaultTraits('gemini'),
    grok: {
        configDirEnvVar: 'GROK_HOME',
        configDirSegments: ['.grok'],
        userSkillRoots: [{ base: 'configDir', segments: ['skills'] }],
        projectSkillRoots: [['.grok', 'skills']],
        adminSkillRoot: null,
        // grok keeps user commands in the shared agents directory, not its config home.
        userCommandsDir: { base: 'home', segments: ['.agents', 'commands'] },
        projectCommandsDirSegments: ['.grok', 'commands'],
        supportsCommandPlugins: false,
    },
    hermes: {
        // Hermes resolves its home from $HERMES_HOME, then ~/.hermes.
        configDirEnvVar: 'HERMES_HOME',
        configDirSegments: ['.hermes'],
        userSkillRoots: [{ base: 'configDir', segments: ['skills'] }],
        projectSkillRoots: [['.hermes', 'skills']],
        adminSkillRoot: null,
        userCommandsDir: null,
        projectCommandsDirSegments: null,
        supportsCommandPlugins: false,
    },
    kimi: defaultTraits('kimi'),
    // opencode resolves its user commands from the XDG config home in slashCommands.ts.
    opencode: { ...defaultTraits('opencode'), projectCommandsDirSegments: ['.opencode', 'command'] },
    pi: defaultTraits('pi'),
} satisfies Record<AgentFlavor, AgentDirectoryTraits>;

/** Directory traits for a flavor id; unknown ids fall back to the `~/.<flavor>` convention with no extra roots. */
export function getAgentDirectoryTraits(flavor: string): AgentDirectoryTraits {
    return isKnownFlavor(flavor) ? AGENT_DIRECTORIES[flavor] : defaultTraits(flavor);
}

/** Joins a declared directory under its base; `home` and `configDir` are resolved by the caller. */
export function resolveDirRef(ref: DirRef, home: string, configDir: string): string {
    return join(ref.base === 'home' ? home : configDir, ...ref.segments);
}
