import { parseSessionReceiptMessage } from '@hapi/protocol'
import { FIXTURE_VERSION } from '../fixtureTypes'
import type { ReceiptFixtureCase, ReceiptFixtureDocument } from './types'

export function buildReceiptFixtureDocument({ name, description, text }: ReceiptFixtureCase): ReceiptFixtureDocument {
    return { fixtureVersion: FIXTURE_VERSION, name, description, text, expected: parseSessionReceiptMessage(text) }
}
