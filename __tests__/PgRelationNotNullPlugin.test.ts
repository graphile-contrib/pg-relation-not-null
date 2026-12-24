// The rule over the facts the plugin gathers, without a database: each condition of
// README.md, "The rule", fails a relation on its own. `yarn test:lab` builds real
// schemas over the same cases.

import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { ForeignKeyFacts } from '../src/PgRelationNotNullPlugin/catalog.ts'
import { repeatsRowSecurity } from '../src/PgRelationNotNullPlugin/row-security.ts'
import type { ReadPolicy } from '../src/PgRelationNotNullPlugin/row-security.ts'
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
  targetRowSecurity: 'inactive',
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
  rowsCarriedElsewhere: false,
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
  const failing: Partial<ForeignKeyFacts>[] = [
    { guaranteesTarget: false },
    { targetIsTable: false },
    { targetRowSecurity: 'mayHideRows' },
    { targetColumnsReadable: false }
  ]
  for (const facts of failing) {
    assert.equal(
      provesRelation(real, [key('tx_currency_id_fkey', facts)]),
      false,
      JSON.stringify(facts)
    )
  }
})

test('row security on the target is no obstacle where it repeats that of the source', () => {
  const repeated = key('tx_currency_id_fkey', { targetRowSecurity: 'repeatsSource' })
  assert.equal(provesRelation(real, [repeated]), true)
  assert.equal(provesRelation({ ...real, rowsCarriedElsewhere: true }, [repeated]), false)
  assert.equal(provesRelation(declared, [repeated]), false)
  // Without row security on the target neither matters.
  assert.equal(provesRelation({ ...real, rowsCarriedElsewhere: true }, FACTS), true)
})

const STABLE = '1'
const VOLATILE = '2'
const call = (id: string, location = -1): string =>
  `{FUNCEXPR :funcid ${id} :funcretset false :args <> :location ${location}}`
const opens = (using: string): ReadPolicy => ({ permissive: true, using })
const limits = (using: string): ReadPolicy => ({ permissive: false, using })
const repeats = (source: ReadPolicy[], target: ReadPolicy[]): boolean =>
  repeatsRowSecurity(source, target, (id) => id === STABLE)

test('the target repeats the row security of the source', () => {
  const either = `{BOOLEXPR :boolop or :args (${call(STABLE)} {CONST :constvalue 1 [ 1 ]}) :location -1}`
  assert.equal(repeats([opens(call(STABLE))], [opens(call(STABLE))]), true)
  assert.equal(repeats([opens(call(STABLE, 40))], [opens(call(STABLE, 52))]), true)
  // The target may open more, and the source may restrict more.
  assert.equal(
    repeats(
      [opens(call(STABLE)), limits(either), limits(call(VOLATILE))],
      [opens(call(STABLE)), limits(either), opens(call(VOLATILE))]
    ),
    true
  )
})

test('a named argument is compared with its name, its position and its value', () => {
  const named = (name: string, position: number, value: string): string =>
    `{FUNCEXPR :funcid ${STABLE} :args ({NAMEDARGEXPR :arg ${value} :name ${name} :argnumber ${position} :location -1}) :location -1}`
  const value = '{CONST :constvalue 1 [ 1 ]}'
  const using = opens(named('scope', 0, value))
  assert.equal(repeats([using], [using]), true)
  assert.equal(repeats([using], [opens(named('place', 1, value))]), false)
  assert.equal(repeats([using], [opens(named('scope', 0, '{CONST :constvalue 1 [ 0 ]}'))]), false)
  const readsRow = opens(named('scope', 0, '{VAR :varno 1 :varattno 2 :varlevelsup 0}'))
  assert.equal(repeats([readsRow], [readsRow]), false)
})

test('row security that may hide the target of a visible row is not repeated', () => {
  const always = '{CONST :constvalue 1 [ 1 ]}'
  assert.equal(repeats([opens(call(STABLE))], []), false)
  assert.equal(repeats([opens(call(STABLE))], [opens(always)]), false)
  assert.equal(repeats([opens(call(STABLE)), opens(always)], [opens(always)]), false)
  assert.equal(repeats([opens(always)], [opens(always), limits(call(STABLE))]), false)
  // A restrictive policy is not matched by a permissive one, nor the reverse.
  assert.equal(
    repeats([opens(always), opens(call(STABLE))], [opens(always), limits(call(STABLE))]),
    false
  )
  // Policies alike, but not in their answers: a column, one inside a subquery, a volatile
  // function, a table, an operator and a node the rule does not know.
  for (const using of [
    '{VAR :varno 1 :varattno 2 :varlevelsup 0}',
    '{SUBLINK :subselect {QUERY :jointree {FROMEXPR :quals {VAR :varattno 0 :varlevelsup 1}}}}',
    call(VOLATILE),
    '{SUBLINK :subselect {QUERY :rtable ({RANGETBLENTRY :relid 5})}}',
    `{OPEXPR :opfuncid ${STABLE} :args <>}`,
    '{SOMENEWNODE}'
  ]) {
    assert.equal(repeats([opens(using)], [opens(using)]), false, using)
    assert.equal(
      repeats([opens(always), limits(using)], [opens(always), limits(using)]),
      false,
      using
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
