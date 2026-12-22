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
        preferences: parseNativePushPreferences(row.preferences_json),
        createdAt: row.created_at,
        updatedAt: row.updated_at
    }
}

export function upsertFcmDevice(
    db: Database,
    namespace: string,
    device: {
        token: string
        platform: NativeDevicePlatform
        deviceId: string
        pushKey?: string
        preferences?: NativePushPreferencesInput
    }
): void {
    const now = Date.now()
    const hasPreferences = device.preferences !== undefined
    const preferencesJson = hasPreferences
        ? JSON.stringify(normalizeNativePushPreferences(device.preferences!))
        : null
    const params = {
        namespace,
        token: device.token,
        platform: device.platform,
        device_id: device.deviceId,
        push_key: device.pushKey ?? null,
        preferences_json: preferencesJson,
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

        if (hasPreferences) {
            db.prepare(`
                INSERT INTO fcm_devices (
                    namespace, token, platform, device_id, push_key, preferences_json, created_at, updated_at
                ) VALUES (
                    @namespace, @token, @platform, @device_id, @push_key, @preferences_json, @created_at, @updated_at
                )
                ON CONFLICT(namespace, device_id, platform)
                DO UPDATE SET
                    token = excluded.token,
                    push_key = excluded.push_key,
                    preferences_json = excluded.preferences_json,
                    updated_at = excluded.updated_at
            `).run(params)
        } else {
            // When preferences are omitted (e.g. legacy client or token-only
            // refresh), preserve any previously saved per-device filter.
            db.prepare(`
                INSERT INTO fcm_devices (
                    namespace, token, platform, device_id, push_key, preferences_json, created_at, updated_at
                ) VALUES (
                    @namespace, @token, @platform, @device_id, @push_key, NULL, @created_at, @updated_at
                )
                ON CONFLICT(namespace, device_id, platform)
                DO UPDATE SET
                    token = excluded.token,
                    push_key = excluded.push_key,
                    updated_at = excluded.updated_at
            `).run(params)
        }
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
