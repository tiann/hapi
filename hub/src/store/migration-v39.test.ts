import { expect, it, spyOn } from 'bun:test'
import { Database } from 'bun:sqlite'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Store } from '.'

it.each([37, 38])('keeps existing push subscriptions and devices with a null Access identity when upgrading from v%i to v39', (version) => {
    const dir = mkdtempSync(join(tmpdir(), 'hapi-access-v39-migration-'))
    const log = spyOn(console, 'log').mockImplementation(() => {})
    try {
        const path = join(dir, 'hub.db')
        new Store(path).close()
        const legacy = new Database(path)
        legacy.exec(`
            ALTER TABLE push_subscriptions DROP COLUMN cf_access_email;
            ALTER TABLE push_subscriptions DROP COLUMN cf_access_sub;
            ALTER TABLE fcm_devices DROP COLUMN cf_access_email;
            ALTER TABLE fcm_devices DROP COLUMN cf_access_sub;
            INSERT INTO push_subscriptions (namespace, endpoint, p256dh, auth, created_at)
            VALUES ('default', 'https://push.example/endpoint-1', 'p256dh-key', 'auth-key', 1);
            INSERT INTO fcm_devices (namespace, token, platform, device_id, created_at, updated_at)
            VALUES ('default', 'tok-1', 'phone', 'pixel-1', 1, 1);
            PRAGMA user_version = ${version};
        `)
        if (version === 37) {
            legacy.exec('ALTER TABLE fcm_devices DROP COLUMN preferences_json')
        } else {
            legacy.prepare('UPDATE fcm_devices SET preferences_json = ?').run(JSON.stringify({ ready: false }))
        }
        legacy.close()

        const migrated = new Store(path)
        try {
            expect(log.mock.calls).toEqual([
                [`[Store] Migrating database schema from v${version} to v39...`],
                [`[Store] Database schema migration complete (v${version} to v39).`]
            ])
            const internalDb = (migrated as unknown as { db: Database }).db
            expect((internalDb.prepare('PRAGMA user_version').get() as { user_version: number }).user_version).toBe(39)

            // Existing rows survive with a null Access identity and keep
            // delivering: they were enrolled before identity binding existed.
            const subscriptions = migrated.push.getPushSubscriptionsByNamespace('default')
            expect(subscriptions).toHaveLength(1)
            expect(subscriptions[0]).toMatchObject({
                endpoint: 'https://push.example/endpoint-1',
                cfAccessEmail: null,
                cfAccessSub: null
            })
            const devices = migrated.fcm.getDevicesByNamespace('default')
            expect(devices).toHaveLength(1)
            expect(devices[0]).toMatchObject({
                token: 'tok-1',
                cfAccessEmail: null,
                cfAccessSub: null,
                preferences: version === 37 ? null : {
                    ready: false, permissionRequest: true, inputRequest: true, modelError: true
                }
            })

            // And the migrated schema accepts new Access-bound rows.
            migrated.push.addPushSubscription('default', {
                endpoint: 'https://push.example/endpoint-2',
                p256dh: 'p256dh-2',
                auth: 'auth-2',
                cfAccessEmail: 'alice@example.com',
                cfAccessSub: 'subject-1'
            })
            const added = migrated.push.getPushSubscriptionsByNamespace('default')
                .find((subscription) => subscription.endpoint === 'https://push.example/endpoint-2')
            expect(added).toMatchObject({
                cfAccessEmail: 'alice@example.com',
                cfAccessSub: 'subject-1'
            })
        } finally { migrated.close() }

        log.mockClear()
        new Store(path).close()
        expect(log).not.toHaveBeenCalled()
    } finally {
        log.mockRestore()
        Bun.gc(true)
        rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
    }
})
