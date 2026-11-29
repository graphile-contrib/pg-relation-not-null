// What the catalog says about every real foreign key, read once per service on
// the connection the schema is built under, so `current_user` is the role the
// schema is published for.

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
  /** `row_security_active` on the referenced table, for this role. */
  targetRowSecurityActive: boolean
  /** The role may `SELECT` every referenced column. */
  targetColumnsReadable: boolean
}

// `conenforced` exists from PostgreSQL 18; read through `to_jsonb` so an earlier
// major, where every foreign key is enforced, answers `true`.
export const FOREIGN_KEY_FACTS = `
select c.oid::text as id,
       n.nspname as schema,
       r.relname as relation,
       c.conname as constraint_name,
       fn.nspname as foreign_schema,
       fr.relname as foreign_relation,
       array(select a.attname::text
             from unnest(c.confkey) with ordinality as k(attnum, position)
                  join pg_catalog.pg_attribute a on a.attrelid = c.confrelid and a.attnum = k.attnum
             order by k.position) as foreign_columns,
       c.convalidated
         and coalesce((to_jsonb(c) ->> 'conenforced')::boolean, true)
         and not c.condeferrable as guarantees_target,
       fr.relkind in ('r', 'p') as target_is_table,
       pg_catalog.row_security_active(c.confrelid) as target_row_security_active,
       (select bool_and(pg_catalog.has_column_privilege(c.confrelid, a.attnum, 'SELECT'))
        from pg_catalog.pg_attribute a
        where a.attrelid = c.confrelid and a.attnum = any (c.confkey)) as target_columns_readable
from pg_catalog.pg_constraint c
     join pg_catalog.pg_class r on r.oid = c.conrelid
     join pg_catalog.pg_namespace n on n.oid = r.relnamespace
     join pg_catalog.pg_class fr on fr.oid = c.confrelid
     join pg_catalog.pg_namespace fn on fn.oid = fr.relnamespace
where c.contype = 'f'
`

export function foreignKeyFactsOf(row: Record<string, unknown>): ForeignKeyFacts {
  return {
    id: String(row['id']),
    schema: String(row['schema']),
    relation: String(row['relation']),
    constraintName: String(row['constraint_name']),
    foreignSchema: String(row['foreign_schema']),
    foreignRelation: String(row['foreign_relation']),
    foreignColumns: (row['foreign_columns'] as string[]).map(String),
    guaranteesTarget: row['guarantees_target'] === true,
    targetIsTable: row['target_is_table'] === true,
    targetRowSecurityActive: row['target_row_security_active'] !== false,
    targetColumnsReadable: row['target_columns_readable'] === true
  }
}
