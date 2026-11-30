// What PostGraphile's introspection says about every real foreign key, read as
// the role the schema is built under, so `current_user` is the role the schema is
// published for. The introspection already gathers `pg_constraint`, `pg_class`,
// `pg_attribute`, `pg_roles`, `pg_auth_members` and the ACLs; nothing here needs a
// statement of its own, and the opt-in multipass introspection carries the same
// facts for every relation PostGraphile builds, so no `pgIntrospection_options`
// policy is needed either.

import { entityPermissions, expandRoles } from 'pg-introspection'
import type { Introspection, PgAttribute, PgClass, PgConstraint, PgRoles } from 'pg-introspection'

/** One real foreign key (`pg_constraint.contype = 'f'`) and the facts the rule reads. */
export interface ForeignKeyFacts {
  /** `pg_constraint.oid`, the `_id` PostGraphile's introspection gives the constraint. */
  id: string
  schema: string
  relation: string
  constraintName: string
  foreignSchema: string
  foreignRelation: string
  /** Referenced columns, in key order. */
  foreignColumns: string[]
  /**
   * Validated, enforced and not deferrable: every committed referencing row has its
   * target, and no transaction may see one without it.
   */
  guaranteesTarget: boolean
  /** The referenced relation is a table (`relkind` `r` or `p`), whose rows no predicate filters. */
  targetIsTable: boolean
  /** Row-level security is active on the referenced table for this role. */
  targetRowSecurityActive: boolean
  /** The role may `SELECT` every referenced column. */
  targetColumnsReadable: boolean
}

/**
 * `row_security_active(target)` over the introspection: the target table's row
 * security is on, the role neither is a superuser nor holds `BYPASSRLS`, and it
 * does not own the table outside forced row security.
 */
function rowSecurityActive(introspection: Introspection, target: PgClass, role: PgRoles): boolean {
  if (target.relrowsecurity !== true) return false
  if (role.rolsuper === true || role.rolbypassrls === true) return false
  const owner = target.getOwner()
  if (
    target.relforcerowsecurity !== true &&
    owner !== undefined &&
    expandRoles(introspection, [role]).some((candidate) => candidate._id === owner._id)
  ) {
    return false
  }
  return true
}

/**
 * `has_column_privilege(target, column, 'SELECT')` for every referenced column:
 * a table-level grant covers all of them, otherwise each needs its own column grant.
 */
function columnsReadable(
  introspection: Introspection,
  target: PgClass,
  columns: readonly PgAttribute[],
  role: PgRoles
): boolean {
  if (entityPermissions(introspection, target, role).select === true) return true
  return columns.every((column) => entityPermissions(introspection, column, role).select === true)
}

/** The facts of one real foreign key, or `undefined` where the introspection does not hold it. */
function foreignKeyFacts(
  introspection: Introspection,
  constraint: PgConstraint,
  role: PgRoles
): ForeignKeyFacts | undefined {
  const source = constraint.getClass()
  const target = constraint.getForeignClass()
  if (!source || !target) return undefined
  const schema = source.getNamespace()?.nspname
  const foreignSchema = target.getNamespace()?.nspname
  if (!schema || !foreignSchema) return undefined
  const foreignAttributes = constraint.getForeignAttributes()
  if (!foreignAttributes || foreignAttributes.length === 0) return undefined
  return {
    id: constraint._id,
    schema,
    relation: source.relname,
    constraintName: constraint.conname,
    foreignSchema,
    foreignRelation: target.relname,
    foreignColumns: foreignAttributes.map((attribute) => attribute.attname),
    guaranteesTarget:
      constraint.convalidated === true &&
      // `conenforced` exists from PostgreSQL 18; an earlier major enforces every key.
      constraint.conenforced !== false &&
      constraint.condeferrable !== true,
    targetIsTable: target.relkind === 'r' || target.relkind === 'p',
    targetRowSecurityActive: rowSecurityActive(introspection, target, role),
    targetColumnsReadable: columnsReadable(introspection, target, foreignAttributes, role)
  }
}

/**
 * Every real foreign key the introspection holds, with the facts the rule reads.
 * A foreign key whose source or target is not in the results proves nothing and is
 * left out; the rule treats a constraint it cannot find as no guarantee.
 */
export function foreignKeyFactsOf(introspection: Introspection): ForeignKeyFacts[] {
  const role = introspection.getCurrentUser()
  if (!role) return []
  const facts: ForeignKeyFacts[] = []
  for (const constraint of introspection.constraints) {
    if (constraint.contype !== 'f') continue
    const fact = foreignKeyFacts(introspection, constraint, role)
    if (fact) facts.push(fact)
  }
  return facts
}
