// The rule over the facts the plugin gathers, without a database: each condition of
// README.md, "The rule", fails a relation on its own. `yarn test:lab` builds real
// schemas over the same cases.

import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { ForeignKeyFacts } from '../src/PgRelationNotNullPlugin/catalog.ts'
import { backedByNames, provesRelation } from '../src/PgRelationNotNullPlugin/rule.ts'
import type { RelationFacts } from '../src/PgRelationNotNullPlugin/rule.ts'

const key = (name: string, facts: Partial<ForeignKeyFacts> = {}): ForeignKeyFacts => ({
  id: `oid_${name}`,
  schema: 'app',
  relation: 'tx',
  constraintName: name,
  foreignSchema: 'app',
  foreignRelation: 'currency',
  foreignColumns: ['id'],
  guaranteesTarget: true,
  targetIsTable: true,
  targetRowSecurityActive: false,
  targetColumnsReadable: true,
  ...facts
})

const FACTS = [
  key('tx_currency_id_fkey'),
  key('refund_currency_id_fkey', { relation: 'refund' }),
  key('draft_currency_id_fkey', { relation: 'draft', guaranteesTarget: false }),
  key('tx_account_id_fkey', { foreignRelation: 'account' })
]

const real: RelationFacts = {
  isReferencee: false,
  polymorphic: false,
  sourceRelkind: 'r',
  constraintId: 'oid_tx_currency_id_fkey',
  backedBy: undefined,
  keyColumnsNotNull: true,
  foreignSchema: 'app',
  foreignRelation: 'currency',
  foreignColumns: ['id']
}

const declared: RelationFacts = {
  ...real,
  sourceRelkind: 'v',
  constraintId: 'FAKE_app_v_tx_foreignKey_0',
  backedBy: 'app.tx.tx_currency_id_fkey'
}

test('a real foreign key proves its relation when every condition holds', () => {
  assert.equal(provesRelation(real, FACTS), true)
})

test('each condition fails a real foreign key on its own', () => {
  assert.equal(provesRelation({ ...real, isReferencee: true }, FACTS), false)
  assert.equal(provesRelation({ ...real, polymorphic: true }, FACTS), false)
  assert.equal(provesRelation({ ...real, keyColumnsNotNull: false }, FACTS), false)
  for (const facts of [
    { guaranteesTarget: false },
    { targetIsTable: false },
    { targetRowSecurityActive: true },
    { targetColumnsReadable: false }
  ]) {
    assert.equal(
      provesRelation(real, [key('tx_currency_id_fkey', facts)]),
      false,
      JSON.stringify(facts)
    )
  }
})

test('a declared key is proved only through the real foreign keys its @backedBy names', () => {
  assert.equal(provesRelation(declared, FACTS), true)
  assert.equal(
    provesRelation(
      { ...declared, backedBy: 'app.tx.tx_currency_id_fkey, app.refund.refund_currency_id_fkey' },
      FACTS
    ),
    true
  )
  // No tag, an empty one, a name the catalog does not hold, a key of another target,
  // a key that does not hold, and one bad name among good ones.
  for (const backedBy of [
    undefined,
    true,
    '',
    'app.tx.gone',
    'app.tx.tx_account_id_fkey',
    'app.draft.draft_currency_id_fkey',
    'app.tx.tx_currency_id_fkey, app.draft.draft_currency_id_fkey'
  ]) {
    assert.equal(provesRelation({ ...declared, backedBy }, FACTS), false, String(backedBy))
  }
  // The referenced columns must be the key's.
  assert.equal(provesRelation({ ...declared, foreignColumns: ['code'] }, FACTS), false)
  // A materialized view's stored row outlives its target, whatever backs it.
  assert.equal(provesRelation({ ...declared, sourceRelkind: 'm' }, FACTS), false)
})

test('@backedBy lists names separated by commas', () => {
  assert.deepEqual(backedByNames(' a.b.c ,d.e.f,, '), ['a.b.c', 'd.e.f'])
  assert.deepEqual(backedByNames(true), [])
})
