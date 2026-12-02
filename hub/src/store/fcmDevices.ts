import type { Database } from 'bun:sqlite'

import type { NativeDevicePlatform, StoredFcmDevice } from './types'

type DbFcmDeviceRow = {
    id: number
    namespace: string
    token: string
    platform: string
    device_id: string
    push_key: string | null
    cf_access_email: string | null
    cf_access_sub: string | null
    created_at: number
    updated_at: number
}

function toStoredFcmDevice(row: DbFcmDeviceRow): StoredFcmDevice {
    return {
        id: row.id,
        namespace: row.namespace,
        token: row.token,
        platform: row.platform as StoredFcmDevice['platform'],
        deviceId: row.device_id,
        pushKey: row.push_key,
        cfAccessEmail: row.cf_access_email,
        cfAccessSub: row.cf_access_sub,
        createdAt: row.created_at,
        updatedAt: row.updated_at
    }
}

export type FcmDeviceIdentity = {
    /** Verified Access email; null for token/passkey/Telegram registrations. */
    cfAccessEmail?: string | null
    cfAccessSub?: string | null
}

export function upsertFcmDevice(
    db: Database,
    namespace: string,
    device: { token: string; platform: NativeDevicePlatform; deviceId: string; pushKey?: string } & FcmDeviceIdentity
): void {
    const now = Date.now()
    const params = {
        namespace,
        token: device.token,
        platform: device.platform,
        device_id: device.deviceId,
        push_key: device.pushKey ?? null,
        cf_access_email: device.cfAccessEmail ?? null,
        cf_access_sub: device.cfAccessSub ?? null,
        created_at: now,
        updated_at: now
    }

    db.transaction(() => {
        // One push token must not deliver across namespaces. Re-pairing the
        // same native install under a new namespace drops stale rows that
        // still reference this token elsewhere.
        db.prepare(`
            DELETE FROM fcm_devices
            WHERE token = @token
              AND (namespace != @namespace OR device_id != @device_id OR platform != @platform)
        `).run(params)

        // Preserve independent authorization only for the same delivery credentials.
        db.prepare(`
            INSERT INTO fcm_devices (
                namespace, token, platform, device_id, push_key, cf_access_email, cf_access_sub, created_at, updated_at
            ) VALUES (
                @namespace, @token, @platform, @device_id, @push_key, @cf_access_email, @cf_access_sub, @created_at, @updated_at
            )
            ON CONFLICT(namespace, device_id, platform)
            DO UPDATE SET
                token = excluded.token,
                push_key = excluded.push_key,
                cf_access_email = CASE
                    WHEN fcm_devices.cf_access_email IS NULL AND fcm_devices.cf_access_sub IS NULL
                        AND (fcm_devices.token, fcm_devices.push_key) IS (excluded.token, excluded.push_key)
                    THEN NULL ELSE excluded.cf_access_email END,
                cf_access_sub = CASE
                    WHEN fcm_devices.cf_access_email IS NULL AND fcm_devices.cf_access_sub IS NULL
                        AND (fcm_devices.token, fcm_devices.push_key) IS (excluded.token, excluded.push_key)
                    THEN NULL ELSE excluded.cf_access_sub END,
                updated_at = excluded.updated_at
        `).run(params)
    })()
}

export function removeFcmDeviceByToken(db: Database, namespace: string, token: string): void {
    db.prepare('DELETE FROM fcm_devices WHERE namespace = ? AND token = ?').run(namespace, token)
}

export function getFcmDevicesByNamespace(
    db: Database,
    namespace: string,
    platforms?: readonly NativeDevicePlatform[]
): StoredFcmDevice[] {
    if (platforms && platforms.length > 0) {
        const placeholders = platforms.map(() => '?').join(', ')
        const rows = db.prepare(
            `SELECT * FROM fcm_devices WHERE namespace = ? AND platform IN (${placeholders}) ORDER BY updated_at DESC`
        ).all(namespace, ...platforms) as DbFcmDeviceRow[]
        return rows.map(toStoredFcmDevice)
    }
    const rows = db.prepare(
        'SELECT * FROM fcm_devices WHERE namespace = ? ORDER BY updated_at DESC'
    ).all(namespace) as DbFcmDeviceRow[]
    return rows.map(toStoredFcmDevice)
}
