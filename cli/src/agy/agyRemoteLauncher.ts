import { chooseAgyTokenStorage } from '@/modules/common/agyModels';
import type { AgySession } from './session';
import { AgyAcpStartError, agyAcpRemoteLauncher } from './agyAcpRemoteLauncher';
import { runStreamJsonAgyAfterAcpFailure, selectLegacyStreamJsonAgy } from './legacyStreamJson';

export async function agyRemoteLauncher(session: AgySession): Promise<'switch' | 'exit'> {
    const legacy = await selectLegacyStreamJsonAgy();
    if (legacy) {
        await chooseAgyTokenStorage().catch(() => {});
        return legacy(session);
    }
    try {
        return await agyAcpRemoteLauncher(session);
    } catch (error) {
        if (!(error instanceof AgyAcpStartError)) throw error;
        // A signed-out agy never reaches this point: the ACP launcher waits for
        // the sign-in instead of failing, because stream-json needs it too.
        return runStreamJsonAgyAfterAcpFailure(session, error);
    }
}
