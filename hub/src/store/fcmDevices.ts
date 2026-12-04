import type { Database } from 'bun:sqlite'

import type {
    NativeDevicePlatform,
    NativePushPreferences,
    NativePushPreferencesInput,
    StoredFcmDevice
} from './types'

type DbFcmDeviceRow = {
    id: number
    namespace: string
    token: string
    platform: string
    device_id: string
    push_key: string | null
    cf_access_email: string | null
    cf_access_sub: string | null
    preferences_json: string | null
    created_at: number
    updated_at: number
}

export function normalizeNativePushPreferences(
    input: NativePushPreferencesInput
): NativePushPreferences {
    return {
        ready: input.ready ?? true,
        permissionRequest: input.permissionRequest ?? true,
        inputRequest: input.inputRequest ?? true,
        modelError: input.modelError ?? true
    }
}

export function parseNativePushPreferences(raw: string | null | undefined): NativePushPreferences | null {
    if (!raw) return null
    try {
        const parsed = JSON.parse(raw) as unknown
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
        const obj = parsed as Record<string, unknown>
        return {
            ready: typeof obj.ready === 'boolean' ? obj.ready : true,
            permissionRequest: typeof obj.permissionRequest === 'boolean' ? obj.permissionRequest : true,
            inputRequest: typeof obj.inputRequest === 'boolean' ? obj.inputRequest : true,
            modelError: typeof obj.modelError === 'boolean' ? obj.modelError : true
        }
    } catch {
        return null
    }
}

/**
 * Returns whether a native device wants push delivery for `eventType`.
 * Unset preferences (`null`/`undefined`) and unknown future event types fail open (`true`).
 */
export function isNativePushEventEnabled(
    preferences: NativePushPreferences | null | undefined,
    eventType: string
): boolean {
    if (!preferences) return true
    switch (eventType) {
        case 'ready':
            return preferences.ready
        case 'permission-request':
            return preferences.permissionRequest
        case 'input-request':
            return preferences.inputRequest
        case 'model-error':
            return preferences.modelError
        default:
            return true
    }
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
        preferences: parseNativePushPreferences(row.preferences_json),
        createdAt: row.created_at,
        updatedAt: row.updated_at
    }
}

export type FcmDeviceIdentity = {
    /** Verified Access email; null for token/passkey/Telegram registrations. */
    cfAccessEmail?: string | null
    cfAccessSub?: string | null
}

export type FcmDeviceRegistration = FcmDeviceIdentity & {
    token: string
    platform: NativeDevicePlatform
    deviceId: string
    pushKey?: string
    preferences?: NativePushPreferencesInput
}

export function upsertFcmDevice(
    db: Database,
    namespace: string,
    device: FcmDeviceRegistration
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
        preferences_json: device.preferences === undefined
            ? null
            : JSON.stringify(normalizeNativePushPreferences(device.preferences)),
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
        // Registration without a preferences object keeps the saved device filter.
        db.prepare(`
            INSERT INTO fcm_devices (
                namespace, token, platform, device_id, push_key, cf_access_email, cf_access_sub,
                preferences_json, created_at, updated_at
            ) VALUES (
                @namespace, @token, @platform, @device_id, @push_key, @cf_access_email, @cf_access_sub,
                @preferences_json, @created_at, @updated_at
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
                preferences_json = COALESCE(excluded.preferences_json, fcm_devices.preferences_json),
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
