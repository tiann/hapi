import type { ParsedSessionReceipt } from '@hapi/protocol'

export type ReceiptFixtureCase = {
    /** Kebab-case name; becomes shared/fixtures/receipts/<name>.json */
    name: string
    description: string
    /** Text of a message the hub posted into a session. */
    text: string
}

export type ReceiptFixtureDocument = ReceiptFixtureCase & {
    fixtureVersion: number
    /** `parseSessionReceiptMessage(text)`; null means "show the text as it is". */
    expected: ParsedSessionReceipt | null
}
