// The rule, over the facts the plugin gathers: whether one forward relation's
// target row is always there for the role. Kept apart from the hooks so it can be
// read, and tested, without a database. The four conditions are in README.md,
// "The rule".
import type { ForeignKeyFacts } from './catalog.ts'

/** What the shared introspection says about one relation, as the rule needs it. */
export interface RelationFacts {
  /** The relation leads from the referenced row back to the referencing rows. */
  isReferencee: boolean
  /** The referencing codec is polymorphic (`@interface`). */
  polymorphic: boolean
  /** `relkind` of the referencing relation. */
  sourceRelkind: string
  /** `_id` of the constraint the relation was built from: an oid, or a declared key's name. */
  constraintId: string
  /** The constraint's `@backedBy` tag, as the introspection holds it. */
  backedBy: unknown
  /** Every key column is non-null in the introspection. */
  keyColumnsNotNull: boolean
  /**
   * A function or a composite column also yields the referencing relation's rows, which
   * then need not have passed its row security.
   */
  rowsCarriedElsewhere: boolean
  foreignSchema: string
  foreignRelation: string
  foreignColumns: readonly string[]
}

/**
 * The real foreign keys a declared key names in its `@backedBy` tag, each
 * `<schema>.<table>.<constraint>`, comma-separated; empty where it names none.
 */
export function backedByNames(tag: unknown): string[] {
  if (typeof tag !== 'string') return []
  return tag
    .split(',')
    .map((name) => name.trim())
    .filter((name) => name.length > 0)
}

function sameSet(left: readonly string[], right: readonly string[]): boolean {
  return (
    left.length === right.length &&
    [...left].sort().join('\u0000') === [...right].sort().join('\u0000')
  )
}

export function provesRelation(
  relation: RelationFacts,
  facts: readonly ForeignKeyFacts[]
): boolean {
  if (relation.isReferencee) return false
  // A polymorphic codec's relation is published on an interface, and its
  // implementations reach it through copies that are published nullable; an
  // interface field cannot be non-null where an implementation's is not.
  if (relation.polymorphic) return false
  // 1. Every key column non-null.
  if (!relation.keyColumnsNotNull) return false
  // A materialized view's stored row outlives the row its key referenced, whatever
  // key its source query carried.
  if (relation.sourceRelkind === 'm') return false
  // 2. The foreign keys that guarantee the target: the constraint itself where it
  // is real, else every one its `@backedBy` names.
  const real = facts.find((key) => key.id === relation.constraintId)
  const guarantors = real
    ? [real]
    : backedByNames(relation.backedBy).map((name) =>
        facts.find((key) => `${key.schema}.${key.relation}.${key.constraintName}` === name)
      )
  if (guarantors.length === 0) return false
  return guarantors.every(
    (key) =>
      key !== undefined &&
      key.foreignSchema === relation.foreignSchema &&
      key.foreignRelation === relation.foreignRelation &&
      sameSet(key.foreignColumns, relation.foreignColumns) &&
      key.guaranteesTarget &&
      // 3. The target hides no row from the role, and 4. the role reads it.
      key.targetIsTable &&
      // A view's rows pass the row security of its tables as the view's owner, so only a
      // relation of the key's own table rests on the comparison.
      (key.targetRowSecurity === 'inactive' ||
        (key.targetRowSecurity === 'repeatsSource' &&
          key === real &&
          !relation.rowsCarriedElsewhere)) &&
      key.targetColumnsReadable
  )
}
