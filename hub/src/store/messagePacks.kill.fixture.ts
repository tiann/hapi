// Packs a database and kills its own process inside the transaction that
// follows the given number of committed batches (see messagePacks.test.ts).
import type { Database } from 'bun:sqlite'
import { Store } from '.'
import { packIdleSessions } from './messagePacker'

const [path, now, killAfterCommits] = process.argv.slice(2)
const db = (new Store(path!) as unknown as { db: Database }).db
const transaction = db.transaction.bind(db)
let commits = 0
db.transaction = ((run: () => unknown) => transaction(() => {
    const result = run()
    if (commits++ === Number(killAfterCommits)) process.kill(process.pid, 'SIGKILL')
    return result
})) as typeof db.transaction
await packIdleSessions(db, { now: Number(now) })
