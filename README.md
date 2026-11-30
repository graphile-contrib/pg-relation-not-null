# @graphile-contrib/pg-relation-not-null

A PostGraphile v5 plugin that marks a forward relation (from a row to the row
its key references) as non-nullable where the PostgreSQL catalog proves the
target row is always there for the role the schema is built under.

PostGraphile publishes every forward relation nullable, [because row-level
security may hide the target row from the reading
role](https://postgraphile.org/postgraphile/5/why-nullable#relations-rls-visibility).
Often the catalog shows it cannot, and assuming things never change, the client
is left handling a `null` that never comes.

> [!WARNING]
> Benjie's note: beware that changing a relation from non-nullable to nullable
> is a breaking change (existing clients won't have needed null handling code,
> but nulls are now possible), so be sure that these rules aren't just true for
> your rows now, but will remain true for the lifetime of all of your existing
> clients. In particular note that adding or changing your RLS policies may
> change the nullability assertions you can make about a row as seen by a
> consumer.

## Install

```sh
npm install @graphile-contrib/pg-relation-not-null
```

## Use

```ts
import { PgRelationNotNullPlugin } from '@graphile-contrib/pg-relation-not-null'

export default {
  plugins: [PgRelationNotNullPlugin()]
}
```

The plugin takes no options and knows no other plugin. It runs no query of its own:
it reads PostGraphile's introspection results, gathered as the role the schema is
built under (the service's `pgSettingsForIntrospection` included), and decides each
relation in `PgRelationsPlugin`'s `pgRelations_relation` hook, which runs after every
introspection hook — so after every smart tag, and every tag another plugin declares
in the introspection, is in place. It decides from the relation's own constraint and
the keys its `@backedBy` names, and tells a real foreign key from a declared one by
its record (a real one's id is a `pg_constraint` oid), so it needs no ordering. Under
the multipass introspection (`pgMultipassIntrospection`) it adds a policy that
fetches every foreign key a `@backedBy` names, with its tables, wherever they live.

It needs PostGraphile 5.3.0 or later; until 5.3.0 is released, the peer dependency is
the 5.3.0 snapshot (`5.3.0-aardvark.next-20261126000638`).

The answer is written where a `|@notNull` tail of a `@foreignKey` smart tag lands,
`relation.extensions.tags.notNull`: a relation the plugin proves publishes exactly
as one carrying the tail, and the tail is then redundant.

## The rule

A forward relation is published non-null only when all of these hold; where any one
is not proved, the relation is left exactly as it was. The plugin only ever adds
non-nullness, never removes it.

1. **Every key column is non-null** in the introspection: `NOT NULL` in the catalog,
   or declared non-null by a tag (`@notNull`, a `@primaryKey` column).
2. **The target's existence is guaranteed by real foreign keys.** For a real
   constraint, itself; for a declared key, every key its `@backedBy` names, and at
   least one (below). Each is a `pg_constraint` row with `contype = 'f'` that
   references this relation's target table by the same columns and is validated
   (`convalidated`), enforced (`conenforced`, PostgreSQL 18; every key of an earlier
   major is enforced) and not deferrable (`condeferrable`), so no transaction sees a
   referencing row without its target. The referencing relation is not a
   materialized view, whose stored row outlives the row its key referenced.
3. **The target hides no row from the role.** The target is a table (`relkind` `r`
   or `p`) and row-level security is not active on it for the role, as
   `row_security_active` answers: row security is off on it, or the role bypasses it
   (it is a superuser or `BYPASSRLS` by its own attributes, or it has the owner's
   privileges and row security is not forced). The role has the owner's privileges
   when it is the owner or reaches it through memberships that all inherit — by each
   grant's `inherit_option` from PostgreSQL 16, by the member's `rolinherit` before.
4. **The role may read the target.** `has_column_privilege(…, 'SELECT')` holds for
   every referenced column: the role is a superuser by its own attribute, or `SELECT`
   on the table or on the column is granted to `PUBLIC` or to a role whose privileges
   the role has, as above. Superuser is never inherited.

Conditions 3 and 4 are PostgreSQL's own functions, computed from the introspected
catalog rows by PostgreSQL's rules.

## `@backedBy`

A key a smart tag declares — `@foreignKey`, which `PgFakeConstraintsPlugin` turns into
a constraint with no `pg_constraint` row of its own — carries no guarantee that its
target exists. Whoever declares it states which real foreign keys back it, with a tag
on the key after `|`, where a `|@notNull` tail goes:

```
@foreignKey (currency_id) references app.currency (id)|@backedBy app.tx.tx_currency_id_fkey
```

The value is one or more `<schema>.<table>.<constraint>`, comma-separated — one per
row source where the declaring relation has several (a `UNION`'s branches). It is a
pointer the plugin verifies, not a claim it believes: each named constraint is read in
`pg_constraint`, and a name that does not exist, is not a foreign key, references
another target, or does not hold by the rule proves nothing. What the tag cannot be
checked for is the declaration itself — that the declaring relation's column carries
the base column's value — which is the declarer's statement, as the `@foreignKey` is.
PostGraphile ignores the tag; a schema built with and without it is the same.

[`@graphile-contrib/view-constraints`](https://github.com/graphile-contrib/view-constraints)
writes `@backedBy` on every relation of a view it leads from real foreign keys; a
human writing `@foreignKey` by hand may write it too.

## Known limits

- **A relation of a polymorphic codec (`@interface`) is not proved.** Such a relation
  is published on the interface, and its implementations reach it through copies that
  `PgPolymorphismPlugin` publishes nullable; an interface field cannot be non-null
  while an implementation's field is nullable, so the schema would not build. Proving
  these relations needs the copies to carry the answer too.
- A target that is a view, a materialized view or anything else whose rows a predicate
  may filter is not proved, even where it filters nothing.
- The answer is for the role the schema is built under. A schema served under another
  role is answered for the build role only; a role that may not read the target gets
  a permission error from the database, not a `null`.
- The rule reads no plugin that adds conditions to a forward relation's own query; a
  plugin that filters a to-one relation's target would make a proved relation wrong
  (`@graphile-contrib/pg-omit-archived` filters only connections and lists).
- A backward relation is never touched.

## Tests

`yarn test` runs the rule over hand-built catalog facts, with no database: each
condition fails a relation on its own. `yarn test:lab` builds a schema on a database of
its own, as a role that does not own it, without the plugin and with it, and compares
each relation's published type: non-null in every proved case, unchanged in each
unproved one. Every build is made three ways — single-pass introspection, multipass
introspection, and with the plugin ordered after `PgFakeConstraintsPlugin` — and all
three must answer alike. It needs a superuser connection (`PGHOST`, `PGPORT`,
`PGUSER`), as it creates its roles and the database; CI runs it against PostgreSQL 15
to 18.
