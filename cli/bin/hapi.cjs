#!/usr/bin/env node

const { execFileSync } = require('child_process');
const path = require('path');
const { version: PACKAGE_VERSION } = require('../package.json');

const platform = process.platform;
const arch = process.arch;
const RELEASE_URL = 'https://github.com/tiann/hapi/releases';
const OFFICIAL_NPM_REGISTRY = 'https://registry.npmjs.org';
const SUPPORTED_PLATFORMS = [
    {
        key: 'darwin-arm64',
        label: 'darwin-arm64 (macOS Apple Silicon)',
    },
    {
        key: 'darwin-x64',
        label: 'darwin-x64 (macOS Intel)',
    },
    {
        key: 'linux-arm64',
        label: 'linux-arm64',
    },
    {
        key: 'linux-x64',
        label: 'linux-x64',
    },
    {
        key: 'win32-x64',
        label: 'win32-x64',
    },
];

function getPlatformKey(platformName = platform, archName = arch) {
    return `${platformName}-${archName}`;
}

function isSupportedPlatform(platformName = platform, archName = arch) {
    return SUPPORTED_PLATFORMS.some((item) => item.key === getPlatformKey(platformName, archName));
}

function getBinaryPath(platformName = platform, archName = arch) {
    const pkgName = `@twsxtd/hapi-${platformName}-${archName}`;
    let pkgPath;

    try {
        // Try to find the platform-specific package
        pkgPath = require.resolve(`${pkgName}/package.json`);
    } catch (e) {
        return null;
    }

    // A failed optional dependency upgrade can leave an older package on disk.
    // Node resolves that package even though it does not satisfy our pinned version.
    const installedVersion = require(pkgPath).version;
    if (installedVersion !== PACKAGE_VERSION) {
        throw new Error(
            `Platform package version mismatch: ${pkgName}\n` +
            `Expected ${PACKAGE_VERSION}, but found ${installedVersion ?? 'unknown'}.\n` +
            'Refusing to run a platform binary from a different HAPI release.'
        );
    }

    const binName = platformName === 'win32' ? 'hapi.exe' : 'hapi';
    return path.join(path.dirname(pkgPath), 'bin', binName);
}

function formatCommand(binPath, args) {
    return [binPath, ...args].map((arg) => JSON.stringify(String(arg))).join(' ');
}

/**
 * Any `hapi [ -- ] job … -- <workload>` argv can carry tokens in flags /
 * shell -c text. Binary strips one leading runtime `--` (cliArgs); parser
 * also accepts flags before the action word. Keep CLI diagnostics (stdio
 * inherit), but never echo workload args from the npm launcher.
 */
function jobWorkloadSeparatorIndex(args) {
    if (!Array.isArray(args) || args.length === 0) {
        return -1;
    }
    let commandIndex = 0;
    if (args[0] === '--') {
        commandIndex = 1;
    }
    if (args[commandIndex] !== 'job') {
        return -1;
    }
    const separator = args.indexOf('--', commandIndex + 1);
    if (separator === -1 || separator === args.length - 1) {
        return -1;
    }
    return separator;
}

function displayArgsForFailure(args) {
    const separator = jobWorkloadSeparatorIndex(args);
    if (separator === -1) {
        return args;
    }
    return args.slice(0, separator + 1).concat(['<workload>']);
}

function normalizeExecError(error) {
    return {
        status: typeof error?.status === 'number' ? error.status : null,
        signal: typeof error?.signal === 'string' ? error.signal : null,
        message: error?.message ? String(error.message) : null,
    };
}

function reportExecutionFailure(error, binPath, args, log = console.error) {
    const { status, signal, message } = normalizeExecError(error);
    const displayArgs = displayArgsForFailure(args);
    const omitRawExecMessage = jobWorkloadSeparatorIndex(args) !== -1;

    log(`Failed to execute: ${formatCommand(binPath, displayArgs)}`);

    if (signal) {
        log(`Binary terminated by signal ${signal}.`);
    }

    if (status !== null) {
        log(`Binary exited with status ${status}.`);
    }

    // Token-by-token redaction of Node's argv-bearing message is unsafe when a
    // short flag overlaps a longer credential arg. For job + workload argv,
    // drop the raw message entirely — CLI diagnostics already went to stderr.
    if (message && !omitRawExecMessage) {
        log(message);
    }

    return { status, signal };
}

function reportUnsupportedPlatform(platformName = platform, archName = arch, log = console.error) {
    log(`Unsupported platform: ${platformName}-${archName}`);
    log('');
    log('Supported platforms:');
    for (const item of SUPPORTED_PLATFORMS) {
        log(`  - ${item.label}`);
    }
    log('');
    log('You can download the binary manually from:');
    log(`  ${RELEASE_URL}`);
}

function reportReinstall(log = console.error) {
    log('Try reinstalling with the official npm registry:');
    log('Use the same package manager as your current installation:');
    log(`  npm install -g @twsxtd/hapi@${PACKAGE_VERSION} --registry=${OFFICIAL_NPM_REGISTRY}`);
    log('For Bun, remove the launcher first to retry skipped optional dependencies:');
    log(`  bun remove -g @twsxtd/hapi && bun add -g @twsxtd/hapi@${PACKAGE_VERSION} --registry=${OFFICIAL_NPM_REGISTRY}`);
    log('');
    log('Or download the binary manually from:');
    log(`  ${RELEASE_URL}`);
}

function reportMissingPlatformPackage(platformName = platform, archName = arch, log = console.error) {
    const platformPackage = `@twsxtd/hapi-${platformName}-${archName}`;
    log(`Missing platform package: ${platformPackage}`);
    log('');
    log(`Detected platform ${platformName}-${archName} is supported, but the platform binary package was not installed.`);
    log('This may happen when using a registry mirror that has not synced all optionalDependencies.');
    log('');
    reportReinstall(log);
}

function main() {
    if (!isSupportedPlatform()) {
        reportUnsupportedPlatform();
        process.exit(1);
    }

    let binPath;
    try {
        binPath = getBinaryPath();
    } catch (error) {
        console.error(error.message);
        console.error('');
        reportReinstall();
        process.exit(1);
    }

    if (!binPath) {
        reportMissingPlatformPackage();
        process.exit(1);
    }

    const args = process.argv.slice(2);

    try {
        // The binary may hand this launcher's macOS responsibility on to the
        // processes it detaches (see cli/src/runtime/responsibility.ts).
        execFileSync(binPath, args, {
            stdio: 'inherit',
            env: { ...process.env, HAPI_LAUNCHER_PID: String(process.pid) },
        });
    } catch (error) {
        const { status, signal } = reportExecutionFailure(error, binPath, args);

        if (status !== null) {
            process.exit(status);
        }

        if (signal) {
            try {
                process.kill(process.pid, signal);
            } catch {
                // ignore unsupported/invalid signal names on this platform
            }
        }

        process.exit(1);
    }
}

if (require.main === module) {
    main();
}

module.exports = {
    displayArgsForFailure,
    formatCommand,
    getPlatformKey,
    getBinaryPath,
    isSupportedPlatform,
    jobWorkloadSeparatorIndex,
    normalizeExecError,
    reportExecutionFailure,
    reportMissingPlatformPackage,
    reportUnsupportedPlatform,
};
