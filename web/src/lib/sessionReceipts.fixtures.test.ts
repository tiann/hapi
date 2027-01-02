import { readdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { buildReceiptFixtureDocument } from '../../scripts/fixtures/receipts/build'
import { receiptFixtureCases } from '../../scripts/fixtures/receipts/cases'
import { toCanonicalJson } from '../../scripts/fixtures/serialize'

// Self-conformance for shared/fixtures/receipts: a failure means the receipt
// format or its parser changed. Run `bun run gen:fixtures` from the repo root
// and commit the diff, which is what flips the native suites red.

const receiptsDir = resolve(process.cwd(), '../shared/fixtures/receipts')

describe('shared/fixtures/receipts golden fixtures', () => {
    it('has one file per case', () => {
        expect(readdirSync(receiptsDir).sort()).toEqual(receiptFixtureCases.map(({ name }) => `${name}.json`).sort())
    })

    it.each(receiptFixtureCases)('$name', (fixtureCase) => {
        expect(readFileSync(join(receiptsDir, `${fixtureCase.name}.json`), 'utf8')).toBe(toCanonicalJson(buildReceiptFixtureDocument(fixtureCase)))
    })
})
