/**
 * Download tunwg binaries for all platforms
 *
 * Downloads pre-built tunwg binaries from a pinned GitHub release and checks
 * each against a checked-in sha256, so a new or re-uploaded tunwg release
 * cannot reach a HAPI build without a reviewed change here.
 * Output directory: shared/tools/tunwg/
 *
 * To bump tunwg: change TUNWG_VERSION and TUNWG_LICENSE_COMMIT, then take
 * each asset's sha256 from
 * `gh api repos/tiann/tunwg/releases/tags/<tag> --jq '.assets[] | "\(.name) \(.digest)"'`.
 */

import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const TUNWG_VERSION = 'v26.08.03+122a6d0';
const TUNWG_LICENSE_COMMIT = '122a6d0e43585bed8782ceb893394104b6640589';

export type TunwgAsset = { asset: string; sha256: string };

/** Keyed by the `<arch>-<platform>` suffix the embedded file names use. */
export const TUNWG_ASSETS: Record<string, TunwgAsset> = {
    'x64-linux': { asset: 'tunwg', sha256: 'c1a7e08d956d9ee1087b8bf3b651d5dc32aee80eee1052c11218189fd5635768' },
    'arm64-linux': { asset: 'tunwg-arm64', sha256: 'd2d29afda075e26bb70140184b5ee6c8a8cf56b18f1fe56db3c002d7dbe5eef9' },
    'x64-darwin': { asset: 'tunwg-darwin', sha256: '5b354c7d071cf7c5346f446fbbec8f4fe218278c6d1d9c6dca217dcdd0b96c22' },
    'arm64-darwin': { asset: 'tunwg-darwin-arm64', sha256: '4ff96e3ff7271a1bb940c8e7e071900d2135b483baab387d4f8ba8dc2ddd333a' },
    'x64-win32': { asset: 'tunwg.exe', sha256: 'abb6538ee38a23353fe5e5a4ba74a9d597ef1ebacdbf147df2e19325ccb8c7e8' }
};

const TUNWG_LICENSE = {
    url: `https://raw.githubusercontent.com/tiann/tunwg/${TUNWG_LICENSE_COMMIT}/LICENSE`,
    sha256: 'd8ac11fb1304443975a04293266bc30227d0dbf01a44f9d51d9ece096aadbe36'
};

export function tunwgAssetUrl(asset: string): string {
    return `https://github.com/tiann/tunwg/releases/download/${encodeURIComponent(TUNWG_VERSION)}/${asset}`;
}

function sha256Of(data: Uint8Array): string {
    return createHash('sha256').update(data).digest('hex');
}

/**
 * Leave destPath holding bytes with the expected sha256: keep a matching
 * existing file, otherwise download to a temporary file and move it into
 * place only after its digest matches. A mismatch fails without touching
 * destPath.
 */
export async function ensureVerifiedFile(options: {
    url: string;
    destPath: string;
    sha256: string;
    fetchImpl?: typeof fetch;
}): Promise<void> {
    const { url, destPath, sha256 } = options;
    const fetchImpl = options.fetchImpl ?? fetch;

    if (existsSync(destPath)) {
        if (sha256Of(readFileSync(destPath)) === sha256) {
            console.log(`Skipping ${destPath} (already verified)`);
            return;
        }
        console.log(`Replacing ${destPath} (sha256 does not match the pinned release)`);
    }

    console.log(`Downloading ${url}...`);
    const response = await fetchImpl(url, { redirect: 'follow' });
    if (!response.ok) {
        throw new Error(`Failed to download ${url}: ${response.status} ${response.statusText}`);
    }
    const data = new Uint8Array(await response.arrayBuffer());
    const actual = sha256Of(data);
    if (actual !== sha256) {
        throw new Error(`sha256 mismatch for ${url}: expected ${sha256}, got ${actual}`);
    }

    mkdirSync(dirname(destPath), { recursive: true });
    const tmpPath = `${destPath}.download`;
    try {
        writeFileSync(tmpPath, data);
        renameSync(tmpPath, destPath);
    } finally {
        rmSync(tmpPath, { force: true });
    }
    console.log(`  -> ${destPath} (${(data.byteLength / 1024 / 1024).toFixed(2)} MB)`);
}

export async function downloadTunwg(options: {
    toolsDir: string;
    assets?: Record<string, TunwgAsset>;
    license?: { url: string; sha256: string };
    fetchImpl?: typeof fetch;
}): Promise<void> {
    const assets = options.assets ?? TUNWG_ASSETS;
    const license = options.license ?? TUNWG_LICENSE;

    for (const [platform, { asset, sha256 }] of Object.entries(assets)) {
        const isWin = platform.includes('win32');
        const destPath = join(options.toolsDir, `tunwg-${platform}${isWin ? '.exe' : ''}`);
        await ensureVerifiedFile({ url: tunwgAssetUrl(asset), destPath, sha256, fetchImpl: options.fetchImpl });
        if (!isWin) {
            chmodSync(destPath, 0o755);
        }
    }

    await ensureVerifiedFile({
        url: license.url,
        destPath: join(options.toolsDir, 'LICENSE'),
        sha256: license.sha256,
        fetchImpl: options.fetchImpl
    });
}

if (import.meta.main) {
    const scriptDir = dirname(fileURLToPath(import.meta.url));
    const toolsDir = join(scriptDir, '..', '..', 'shared', 'tools', 'tunwg');

    console.log(`Downloading tunwg ${TUNWG_VERSION} binaries...\n`);
    downloadTunwg({ toolsDir })
        .then(() => console.log('\nDone!'))
        .catch((error) => {
            console.error('Error:', error);
            process.exit(1);
        });
}
