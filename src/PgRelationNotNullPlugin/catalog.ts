// What PostGraphile's introspection says about the real foreign keys one relation
// rests on, gathered as the role the schema is built under, so its `current_user`
// is the role the schema is published for. The introspection holds `pg_constraint`,
// `pg_class`, `pg_attribute`, `pg_policy`, `pg_proc`, `pg_roles`, `pg_auth_members`
// and the ACLs; nothing here runs a statement of its own. Under the opt-in multipass
// introspection the keys a `@backedBy` names, and the functions row security calls, are
// fetched by the policies in `policy.ts`.
//
// Whether row security is active for the role and whether the role may read a
// column are PostgreSQL's own answers (`row_security_active`, `has_column_privilege`),
// computed here from the same catalog rows by PostgreSQL's rules, not by
// pg-introspection's `expandRoles`/`resolvePermissions`: those follow a membership
// by the member's `rolinherit` alone (PostgreSQL 16 decides per grant, by
// `pg_auth_members.inherit_option`) and treat a member of a superuser role as a
// superuser (superuser is never inherited), so they could prove a relation whose
// target row the role cannot see.

import type {
  AclObject,
  Introspection,
  PgAttribute,
  PgClass,
  PgConstraint,
  PgRoles
} from 'postgraphile/graphile-build-pg/pg-introspection'
import { repeatsRowSecurity } from './row-security.ts'
import type { ReadPolicy } from './row-security.ts'
import { backedByNames } from './rule.ts'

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
   * target, and no transaction may see one without it. Not temporal: the periods of the
   * target cover the source's, and none need equal it. Not the copy PostgreSQL stores of a
   * key to a partitioned table for each of its partitions: the row may be in another. The
   * referencing table has no inheritance children, whose rows are read through it but not
   * held by its key.
   */
  guaranteesTarget: boolean
  /** The referenced relation is a table (`relkind` `r` or `p`), whose rows no predicate filters. */
  targetIsTable: boolean
  /**
   * What the referenced table's row security does to this role: `inactive`, as
   * `row_security_active` answers; `repeatsSource`, active and hiding no target of a row
   * read from the referencing table; or `mayHideRows`.
   */
  targetRowSecurity: 'inactive' | 'repeatsSource' | 'mayHideRows'
  /** `has_column_privilege(…, 'SELECT')` on every referenced column, for this role. */
  targetColumnsReadable: boolean
}

/**
 * A foreign key the catalog holds: its `_id` is a `pg_constraint` oid. A key a smart
 * tag declares (`PgFakeConstraintsPlugin`) has a made-up `_id` and is never real,
 * whenever it was added to the introspection.
 */
function isRealForeignKey(constraint: PgConstraint): boolean {
  return constraint.contype === 'f' && /^[1-9][0-9]*$/.test(constraint._id)
}

/** The server's major version, from `version()` as the introspection records it. */
function majorVersion(introspection: Introspection): number {
  const match = /PostgreSQL (\d+)/.exec(introspection.pg_version)
  return match ? Number(match[1]) : 0
}

/**
 * `has_privs_of_role(role, other)`: the role is `other`, is a superuser by its own
 * attribute, or reaches `other` through memberships that all inherit. From
 * PostgreSQL 16 a membership inherits by its own `inherit_option`; before, by the
 * member's `rolinherit`. The database owner is implicitly a member of
 * `pg_database_owner`, inheriting from 16 on and by its `rolinherit` before.
 */
function hasPrivsOfRole(introspection: Introspection, role: PgRoles, otherId: string): boolean {
  if (role.rolsuper === true) return true
  const perGrant = majorVersion(introspection) >= 16
  const databaseOwner = introspection.database?.datdba
  const databaseOwnerRole = introspection.roles.find((r) => r.rolname === 'pg_database_owner')
  const seen = new Set<string>([role._id])
  const pending = [role._id]
  for (let id = pending.pop(); id !== undefined; id = pending.pop()) {
    if (id === otherId) return true
    const memberInherits = introspection.getRoles({ id })?.rolinherit !== false
    const granted = introspection.auth_members
      .filter(
        (membership) =>
          membership.member === id &&
          (perGrant ? membership.inherit_option === true : memberInherits)
      )
      .map((membership) => membership.roleid)
    if (id === databaseOwner && databaseOwnerRole !== undefined && (perGrant || memberInherits)) {
      granted.push(databaseOwnerRole._id)
    }
    for (const next of granted) {
      if (!seen.has(next)) {
        seen.add(next)
        pending.push(next)
      }
    }
  }
  return false
}

/**
 * `row_security_active(target)`: row security is on, the role is neither a
 * superuser nor `BYPASSRLS` by its own attributes, and it does not have the owner's
 * privileges outside forced row security.
 */
function rowSecurityActive(introspection: Introspection, target: PgClass, role: PgRoles): boolean {
  if (target.relrowsecurity !== true) return false
  if (role.rolsuper === true || role.rolbypassrls === true) return false
  if (target.relforcerowsecurity === true) return true
  return !hasPrivsOfRole(introspection, role, target.relowner)
}

/**
 * The policies PostgreSQL applies when the role reads the table: those for `SELECT` or
 * `ALL`, to `PUBLIC` or to a role whose privileges the role has. A policy without
 * `USING` neither opens nor hides a row.
 */
function readPolicies(introspection: Introspection, pgClass: PgClass, role: PgRoles): ReadPolicy[] {
  return introspection.policies.flatMap((policy) =>
    policy.polrelid === pgClass._id &&
    (policy.polcmd === 'r' || policy.polcmd === '*') &&
    policy.polqual &&
    policy.polroles?.some((id) => id === '0' || hasPrivsOfRole(introspection, role, id))
      ? [{ permissive: policy.polpermissive === true, using: policy.polqual }]
      : []
  )
}

/**
 * The function promises one answer per statement (`STABLE` or `IMMUTABLE`). One of
 * PostgreSQL's own (an oid below `FirstNormalObjectId`) promises nothing here: only
 * multipass introspection holds it, and the answer must not depend on the mode. A set
 * has no promised order, and a call does not show the defaults it leaves out, which
 * may be volatile.
 */
function isStableFunction(introspection: Introspection, id: string): boolean {
  const proc = introspection.getProc({ id })
  return (
    Number(id) >= 16384 &&
    (proc?.provolatile === 's' || proc?.provolatile === 'i') &&
    proc.proretset === false &&
    proc.pronargdefaults === 0
  )
}

/**
 * The ACL grants one of the privileges to `PUBLIC` or to a role whose privileges the
 * role has.
 */
function grantsAny(
  introspection: Introspection,
  acl: readonly AclObject[],
  privileges: readonly ('select' | 'insert' | 'update' | 'delete')[],
  role: PgRoles
): boolean {
  return acl.some((entry) => {
    if (!privileges.some((privilege) => entry[privilege])) return false
    if (entry.role === 'public') return true
    const grantee = introspection.roles.find((r) => r.rolname === entry.role)
    return grantee !== undefined && hasPrivsOfRole(introspection, role, grantee._id)
  })
}

/** The role may insert into, update or delete from the table, or a column of it. */
function mayWrite(introspection: Introspection, pgClass: PgClass, role: PgRoles): boolean {
  return [pgClass, ...pgClass.getAttributes()].some((entity) =>
    grantsAny(introspection, entity.getACL(), ['insert', 'update', 'delete'], role)
  )
}

/**
 * The comparison holds only for a source row read in the state its target is read in. The
 * payload of a mutation is a row whose policies answered before the change, so a source
 * the role may write is not compared.
 */
function targetRowSecurity(
  introspection: Introspection,
  source: PgClass,
  target: PgClass,
  role: PgRoles
): ForeignKeyFacts['targetRowSecurity'] {
  if (!rowSecurityActive(introspection, target, role)) return 'inactive'
  return rowSecurityActive(introspection, source, role) &&
    !mayWrite(introspection, source, role) &&
    repeatsRowSecurity(
      readPolicies(introspection, source, role),
      readPolicies(introspection, target, role),
      (id) => isStableFunction(introspection, id)
    )
    ? 'repeatsSource'
    : 'mayHideRows'
}

/**
 * `has_column_privilege(target, column, 'SELECT')` for every referenced column: the
 * role is a superuser by its own attribute, or the table's ACL or the column's grants
 * `SELECT` to `PUBLIC` or to a role whose privileges the role has.
 */
function columnsReadable(
  introspection: Introspection,
  target: PgClass,
  columns: readonly PgAttribute[],
  role: PgRoles
): boolean {
  if (role.rolsuper === true) return true
  const grantsSelect = (acl: readonly AclObject[]): boolean =>
    grantsAny(introspection, acl, ['select'], role)
  if (grantsSelect(target.getACL())) return true
  return columns.every((column) => grantsSelect(column.getACL()))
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
      constraint.condeferrable !== true &&
      // `conperiod` exists from PostgreSQL 18.
      constraint.conperiod !== true &&
      // A copy made for a partition of the referencing table keeps the target of its parent
      // key; one made for a partition of the referenced table does not.
      (constraint.conparentid === '0' ||
        introspection.constraints.find((key) => key._id === constraint.conparentid)?.confrelid ===
          constraint.confrelid) &&
      !(source.relkind === 'r' && source.relhassubclass === true),
    targetIsTable: target.relkind === 'r' || target.relkind === 'p',
    targetRowSecurity: targetRowSecurity(introspection, source, target, role),
    targetColumnsReadable: columnsReadable(introspection, target, foreignAttributes, role)
  }
}

/** The real foreign keys one `<schema>.<table>.<constraint>` name denotes. */
function namedForeignKeys(introspection: Introspection, name: string): PgConstraint[] {
  const parts = name.split('.')
  if (parts.length !== 3) return []
  const [schema, table, constraintName] = parts
  const pgClass = introspection.getNamespace({ name: schema })?.getClass({ name: table })
  return (pgClass?.getConstraints() ?? []).filter(
    (constraint) => constraint.conname === constraintName && isRealForeignKey(constraint)
  )
}

/**
 * The facts of the real foreign keys a relation's constraint rests on: the
 * constraint itself where it is real, else every real foreign key its `@backedBy`
 * names. A key the introspection does not hold is left out; the rule then proves
 * nothing through it.
 */
export function guarantorFacts(
  introspection: Introspection,
  constraint: PgConstraint
): ForeignKeyFacts[] {
  const role = introspection.getCurrentUser()
  if (!role) return []
  const keys = isRealForeignKey(constraint)
    ? [constraint]
    : backedByNames(constraint.getTags()['backedBy']).flatMap((name) =>
        namedForeignKeys(introspection, name)
      )
  return keys.flatMap((key) => {
    const facts = foreignKeyFacts(introspection, key, role)
    return facts ? [facts] : []
  })
}
