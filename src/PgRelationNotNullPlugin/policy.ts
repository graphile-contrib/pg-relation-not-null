// The opt-in multipass introspection (`pgMultipassIntrospection`) fetches only what a
// policy asks for, starting from the exposed schemas. A declared key's `@backedBy`
// names real foreign keys anywhere in the database — often on a table in a schema
// PostGraphile does not expose — which no built-in policy asks for. This policy asks
// for each named key, and the key it is a partition's copy of, with its two tables, their
// schemas and the key's columns on both sides: what PostGraphile's pruning keeps a foreign
// key for, and what the rule reads.
// Roles, memberships and the database row come with every introspection.

import {
  defineIntrospectionPolicy,
  parseSmartComment
} from 'postgraphile/graphile-build-pg/pg-introspection'
import { calledFunctionIds } from './row-security.ts'
import { backedByNames } from './rule.ts'

declare global {
  namespace PgIntrospection {
    interface PurposeRegistry {
      /** A real foreign key a declared key's `@backedBy` names, and what the rule reads of it. */
      pgRelationNotNull_backedBy: true
      /** Fetched only to find a key a `@backedBy` names. */
      _pgRelationNotNull_backedBy: true
      /** A function a row security policy calls, for its volatility. */
      pgRelationNotNull_policyFunction: true
    }
  }
}

const KEEP = ['pgRelationNotNull_backedBy'] as const
const FIND = ['_pgRelationNotNull_backedBy'] as const

/** The `@backedBy` names in a class's `@foreignKey` specs, each after its `|`. */
function backedByOfDeclaredKeys(foreignKey: unknown): string[] {
  const specs = Array.isArray(foreignKey) ? foreignKey : [foreignKey]
  return specs.flatMap((spec) => {
    if (typeof spec !== 'string') return []
    // As `PgFakeConstraintsPlugin` reads a spec: the key, then its tags after `|`.
    const tail = spec.split('|').slice(1).join('\n')
    return backedByNames(parseSmartComment(tail).tags['backedBy'])
  })
}

export const backedByForeignKeys = defineIntrospectionPolicy({
  name: 'PgRelationNotNullPlugin_backedByForeignKeys',
  entity: 'classes',
  select(row, details) {
    const foreignKey = details.getTagsAndDescription('classes', row)?.tags['foreignKey']
    for (const name of backedByOfDeclaredKeys(foreignKey)) {
      const parts = name.split('.')
      if (parts.length !== 3) continue
      const [schema, table, constraintName] = parts
      // Each peek is `undefined` until fetched; the policy is then selected again.
      const source = details.peekByName('classes', [schema, table], FIND)
      if (!source) continue
      const named = details.peek(
        'constraints',
        { conrelid: source._id, conname: constraintName, contype: 'f' },
        FIND
      )?.[0]
      if (!named) continue
      const parent =
        named.conparentid && named.conparentid !== '0'
          ? details.peek('constraints', { _id: named.conparentid }, FIND)?.[0]
          : undefined
      for (const key of parent ? [named, parent] : [named]) {
        if (!key.conrelid || !key.confrelid) continue
        details.request('constraints', { _id: key._id }, KEEP)
        for (const [id, columns] of [
          [key.conrelid, key.conkey],
          [key.confrelid, key.confkey]
        ] as const) {
          const pgClass = details.peek('classes', { _id: id }, FIND)?.[0]
          if (!pgClass) continue
          details.request('classes', { _id: id }, KEEP)
          details.request('namespaces', { _id: pgClass.relnamespace }, KEEP)
          for (const attnum of columns ?? []) {
            details.request('attributes', { attrelid: id, attnum }, KEEP)
          }
        }
      }
    }
  }
})

/**
 * PostGraphile fetches the row security policies of every table it relates, but not the
 * functions those call, which often live in a schema it does not expose.
 */
export const policyFunctions = defineIntrospectionPolicy({
  name: 'PgRelationNotNullPlugin_policyFunctions',
  entity: 'policies',
  select(row, details) {
    for (const id of calledFunctionIds(row.polqual ?? '')) {
      details.request('procs', { _id: id }, ['pgRelationNotNull_policyFunction'])
    }
  }
})
