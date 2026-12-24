// Whether the target of a foreign key hides nothing its source shows, by comparing
// the policies PostgreSQL applies to each (`get_policies_for_relation` and
// `add_security_quals` in its `rowsecurity.c`). Policies are compared as the catalog
// stores them, by their expression trees; no predicate is reasoned about.

/** One policy that filters what the role reads of a table. */
export interface ReadPolicy {
  permissive: boolean
  /** `pg_policy.polqual`: the `USING` expression, a `pg_node_tree`. */
  using: string
}

/**
 * The nodes a compared expression may be made of. None reads the row: a column, a
 * system column and the whole row are each a `VAR`, at any depth of subquery. None
 * reads a table (`RANGETBLENTRY`), and only `FUNCEXPR` calls a function, which it
 * names by `funcid`; the operators and casts left out call functions too.
 */
const COMPARABLE_NODES = new Set([
  'CONST',
  'BOOLEXPR',
  'NULLTEST',
  'FUNCEXPR',
  // `f(name => …)`: an argument with the name and the position it was given to.
  'NAMEDARGEXPR',
  // `(select f())`
  'SUBLINK',
  'QUERY',
  'FROMEXPR',
  'TARGETENTRY'
])

/** The oids of the functions an expression tree calls. */
export function calledFunctionIds(tree: string): string[] {
  return [...tree.matchAll(/:funcid (\d+)/g)].map((match) => match[1])
}

/** The expression has one answer for every row of every table. */
function answersAlike(tree: string, isStable: (functionId: string) => boolean): boolean {
  return (
    [...tree.matchAll(/\{(\w*)/g)].every((match) => COMPARABLE_NODES.has(match[1])) &&
    calledFunctionIds(tree).every(isStable)
  )
}

/** Before PostgreSQL 17 a stored tree keeps the offsets of its `CREATE POLICY` text. */
function withoutLocations(tree: string): string {
  return tree.replace(/ :location -?\d+/g, '')
}

/**
 * Some permissive policy opens the source, every one that does also opens the target,
 * every restrictive policy of the target also restricts the source, and each of them
 * answers alike for both tables.
 */
export function repeatsRowSecurity(
  source: readonly ReadPolicy[],
  target: readonly ReadPolicy[],
  isStable: (functionId: string) => boolean
): boolean {
  const repeated = (policy: ReadPolicy, among: readonly ReadPolicy[]): boolean =>
    answersAlike(policy.using, isStable) &&
    among.some(
      (other) =>
        other.permissive === policy.permissive &&
        withoutLocations(other.using) === withoutLocations(policy.using)
    )
  return (
    source.some((policy) => policy.permissive) &&
    source.every((policy) => !policy.permissive || repeated(policy, target)) &&
    target.every((policy) => policy.permissive || repeated(policy, source))
  )
}
