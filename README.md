# @graphile-contrib/pg-relation-not-null

A PostGraphile v5 plugin that publishes a forward relation (from a row to the
row its foreign key references) as non-nullable where the PostgreSQL catalog
proves the target row is always there for the role the schema is built under.

## The problem

PostGraphile publishes every forward relation nullable, [because row-level
security may hide the target row from the reading
role](https://postgraphile.org/postgraphile/5/why-nullable#relations-rls-visibility).
For most foreign keys the catalog shows that cannot happen: the key column is
`NOT NULL`, the foreign key is enforced, and the target table has no row
security for the role. Clients still have to handle a `null` that never comes.

> [!WARNING]
> Benjie's note: beware that changing a relation from non-nullable to nullable
> is a breaking change (existing clients won't have needed null handling code,
> but nulls are now possible), so be sure that these rules aren't just true for
> your rows now, but will remain true for the lifetime of all of your existing
> clients. In particular note that adding or changing your RLS policies may
> change the nullability assertions you can make about a row as seen by a
> consumer.

## Example

```sql
create table app.account (id int primary key, name text not null);

create table app.secret_note (id int primary key, body text not null);
alter table app.secret_note enable row level security;
create policy visible on app.secret_note for select using (false);

create table app.post (
  id int primary key,
  author_id int not null references app.account, -- proved
  editor_id int references app.account,          -- nullable key column: not proved
  note_id int not null references app.secret_note -- RLS on the target: not proved
);

-- Both tables open to the same readers by the same policy.
create function app.is_moderator() returns boolean stable
  return current_setting('app.role', true) = 'moderator';

create table app.report (id int primary key);
alter table app.report enable row level security;
create policy moderators on app.report for select using (app.is_moderator());

create table app.report_comment (
  id int primary key,
  report_id int not null references app.report -- RLS on the target hides nothing: proved
);
alter table app.report_comment enable row level security;
create policy moderators on app.report_comment for select using (app.is_moderator());
```

Built as a role that may read all these tables, writes none of them and is
subject to their row security:

```graphql
# Without the plugin
type Post {
  accountByAuthorId: Account
  accountByEditorId: Account
  secretNoteByNoteId: SecretNote
}
type ReportComment {
  reportByReportId: Report
}

# With the plugin
type Post {
  accountByAuthorId: Account!
  accountByEditorId: Account
  secretNoteByNoteId: SecretNote
}
type ReportComment {
  reportByReportId: Report!
}
```

A client reading

```graphql
query {
  allPosts {
    nodes {
      accountByAuthorId {
        name
      }
    }
  }
}
```

now gets `accountByAuthorId: { name: string }` from its code generator instead
of `accountByAuthorId: { name: string } | null`, and drops the null branch.

## Install

```sh
npm install @graphile-contrib/pg-relation-not-null
```

```ts
import { PostGraphileAmberPreset } from 'postgraphile/presets/amber'
import { PgRelationNotNullPlugin } from '@graphile-contrib/pg-relation-not-null'

const preset: GraphileConfig.Preset = {
  extends: [PostGraphileAmberPreset],
  plugins: [PgRelationNotNullPlugin()]
  // pgServices: [...]
}

export default preset
```

`PgRelationNotNullPlugin()` takes no options and registers no behavior; adding
it is the whole configuration. The only input it reads beyond the catalog is
the `@backedBy` smart tag ([below](#views-and-declared-keys-backedby)).

## The rule

A forward relation is published non-null only when all four conditions hold.
Where any one is not proved the relation is left exactly as it was: the plugin
only ever adds non-nullness, never removes it.

1. **Every key column is non-null**: `NOT NULL` in the catalog, or declared
   non-null by a smart tag (`@notNull`, or a `@primaryKey` column).
2. **Real foreign keys guarantee the target exists.** For a real constraint,
   itself; for a key declared with `@foreignKey`, every key its `@backedBy`
   names, at least one. Each is a `pg_constraint` row with `contype = 'f'` that
   references this relation's target table by the same columns, and is
   validated (`convalidated`), enforced (`conenforced`, PostgreSQL 18; every
   key of an earlier major is enforced) and not deferrable (`condeferrable`),
   so no transaction sees a referencing row without its target. It is not
   temporal (`conperiod`, PostgreSQL 18): the periods of its target cover the
   referencing row's, but none need equal it. A key to a
   partitioned table does not guarantee a relation to one of its partitions: the
   row may be in another. The referencing relation is not a materialized view,
   whose stored row outlives the row its key referenced, and the key's own table
   has no inheritance children (`relhassubclass`), whose rows are read through it
   but not held by its key.
3. **The target hides no row from the role.** The target is a table
   (`relkind` `r` or `p`), and row-level security is not active on it for the
   role or [repeats that of the source](#row-security-on-both-tables). Whether
   it is active is what `row_security_active` answers: it is not when row
   security is off, or the role bypasses it (superuser or `BYPASSRLS` by its own
   attributes, or it has the owner's privileges and row security is not forced).
   The role has the owner's privileges when it is the owner or reaches it through
   memberships that all inherit — by each grant's `inherit_option` from
   PostgreSQL 16, by the member's `rolinherit` before.
4. **The role may read the target.** `has_column_privilege(…, 'SELECT')` holds
   for every referenced column: the role is a superuser by its own attribute,
   or `SELECT` on the table or the column is granted to `PUBLIC` or to a role
   whose privileges it has, as above. Superuser is never inherited.

Conditions 3 and 4 are PostgreSQL's own functions, evaluated over the
introspected catalog rows by PostgreSQL's rules.

How each case of the example is decided:

| Relation                         | Result       | Why                                              |
| -------------------------------- | ------------ | ------------------------------------------------ |
| `Post.accountByAuthorId`         | `Account!`   | all four conditions hold                         |
| `Post.accountByEditorId`         | `Account`    | `editor_id` is nullable (condition 1)            |
| `Post.secretNoteByNoteId`        | `SecretNote` | row security on the target may hide the row (3)  |
| `ReportComment.reportByReportId` | `Report!`    | the target repeats the source's row security (3) |
| a backward relation              | unchanged    | backward relations are never touched             |

### Row security on both tables

Row security that is active on the target hides no row of a visible source row
when all of this holds for the role:

- Row security is active on the source too, and the relation is that table's own
  foreign key. A key named by `@backedBy` does not qualify: a view reads its
  tables under its owner's row security.
- The role may not write the source: neither `INSERT`, `UPDATE` nor `DELETE` on
  the table or on a column of it is granted to `PUBLIC` or to a role whose
  privileges it has, as above. The row in a mutation's payload passed the
  policies before the change, and its target is read after it.
- At least one permissive policy opens the source; without one the role sees no
  row of it, and nothing is proved.
- Every permissive policy that opens the source is on the target as well, and
  every restrictive policy on the target is on the source as well. The policies
  compared are those PostgreSQL applies to the role's reads: for `SELECT` or
  `ALL`, to `PUBLIC` or to a role whose privileges the role has, as above. Two
  policies are the same when their stored `USING` expressions are; their names
  do not matter, and no predicate is reasoned about. So a function called with
  named arguments (`f(scope => 'read')`) is the same call only where the same
  names are given the same values in the same order: a positional call, or the
  names in another order, is another expression.
- Each of those policies answers alike for every row of both tables. Its
  expression is made only of constants, `AND`/`OR`/`NOT`, `IS [NOT] NULL`, calls
  of your own functions (with positional or named arguments) and `(SELECT …)`
  around them. A column, at any depth, a table, an operator, a cast or a
  function of `pg_catalog` disqualifies it; put those inside a function.
- Each function called is `STABLE` or `IMMUTABLE`, returns no set and declares
  no argument defaults. The plugin believes the volatility a function declares,
  as PostgreSQL does.
- No function PostGraphile exposes returns the source's rows and no column
  carries them. Such rows (from a `SECURITY DEFINER` function, say) need not
  have passed the source's row security.

## Which role

The answer is for the role the schema is built under: the role of the
introspection connection, including the service's `pgSettingsForIntrospection`:

```ts
makePgService({
  connectionString: process.env.DATABASE_URL,
  schemas: ['app'],
  pgSettingsForIntrospection: { role: 'app_reader' }
})
```

Build the schema as the role your requests run as. A schema built as the
table owner or a superuser proves relations that row security would hide from
a less privileged role.

## Views and declared keys (`@backedBy`)

A key declared with a `@foreignKey` smart tag has no `pg_constraint` row of its
own, so nothing guarantees its target exists. Its declarer names the real
foreign keys that back it with a `@backedBy` tag after the `|`, where a
`|@notNull` tail would go:

```sql
create view app.post_summary as select id, author_id from app.post;

comment on view app.post_summary is
  E'@primaryKey id\n@foreignKey (author_id) references app.account (id)|@backedBy app.post.post_author_id_fkey';
comment on column app.post_summary.author_id is E'@notNull';
```

```graphql
# Without @backedBy, or without the plugin
type PostSummary {
  accountByAuthorId: Account
}

# With both
type PostSummary {
  accountByAuthorId: Account!
}
```

- The value is one or more `<schema>.<table>.<constraint>`, comma-separated:
  one per row source where the declaring relation has several (the branches of
  a `UNION`), and every one must hold.
- It is a pointer the plugin verifies, not a claim it believes: each named
  constraint is read from `pg_constraint`, and a name that does not exist, is
  not a foreign key, references another target or columns, or fails the rule
  proves nothing.
- What cannot be checked is the declaration itself — that the view's column
  carries the base column's value. That is the declarer's statement, as the
  `@foreignKey` is.
- The named constraint may live in a schema PostGraphile does not expose.
- PostGraphile itself ignores the tag: a schema built without this plugin is
  the same with and without it.

[`@graphile-contrib/view-constraints`](https://github.com/graphile-contrib/view-constraints)
writes `@backedBy` on every relation of a view it derives from real foreign
keys; a `@foreignKey` written by hand may carry it too.

## Relation to `|@notNull`

The plugin writes its answer where the `|@notNull` tail of a `@foreignKey` tag
lands (`relation.extensions.tags.notNull`). A proved relation publishes exactly
like one carrying the tail, so a hand-written `|@notNull` on a relation the
plugin proves is redundant and can be removed:

```sql
-- before: asserted by hand, nothing checks it
comment on view app.post_summary is
  E'@foreignKey (author_id) references app.account (id)|@notNull';
-- after: proved from the catalog
comment on view app.post_summary is
  E'@foreignKey (author_id) references app.account (id)|@backedBy app.post.post_author_id_fkey';
```

## How it works

The plugin runs no query of its own. It reads PostGraphile's introspection,
gathered as the role the schema is built under, and decides each relation in
`PgRelationsPlugin`'s `pgRelations_relation` gather hook, which runs after
every introspection hook — so after every smart tag, including tags other
plugins declare in the introspection. It tells a real foreign key from a
declared one by its record (a real one's id is a `pg_constraint` oid), so it
needs no plugin ordering.

With multipass introspection (`pgMultipassIntrospection`) it adds
introspection policies that fetch every foreign key a `@backedBy` names, and the
partitioned table's key it is a copy of, with their tables, schemas and
columns, and every function a row security policy calls, wherever they live.

## Compatibility

- PostGraphile 5.3.0 or later (`postgraphile` is the only peer dependency).
  Until 5.3.0 is released, the peer dependency is the 5.3.0 snapshot
  (`5.3.0-aardvark.next-20261126000638`).
- PostgreSQL 15, 16, 17 and 18: CI builds the lab schema against each.
- Node.js 22 or newer.

## Limitations

- **A relation of a polymorphic codec (`@interface`) is not proved.** It is
  published on the interface, and its implementations reach it through copies
  that `PgPolymorphismPlugin` publishes nullable; an interface field cannot be
  non-null while an implementation's is nullable.
- A target that is a view, a materialized view, or anything else a predicate
  may filter is not proved, even where it filters nothing.
- A table whose last inheritance child was dropped stays unproved until
  `ANALYZE` on it clears `relhassubclass`.
- The answer holds for the build role only. A schema served under another role
  is still answered for the build role; a serving role that may not read the
  target gets a permission error from the database, not a `null`.
- Where both tables have row security, the source and the target may be read by
  separate statements. A change between them to what a policy's function reads
  can hide the target of a row already returned.
- The rule does not see plugins that add conditions to a forward relation's
  query; a plugin that filters a to-one relation's target would make a proved
  relation wrong (`@graphile-contrib/pg-omit-archived` filters only connections
  and lists, so it is safe).
- Backward relations are never touched.

## Contributing

```sh
corepack enable
yarn install
yarn build
yarn test           # the rule over hand-built catalog facts; no database
yarn test:lab       # real schema builds against PostgreSQL
yarn prettier:check
```

`yarn test` checks that each condition fails a relation on its own.
`yarn test:lab` builds a schema on a database of its own, as a role that does
not own it, without the plugin and with it, and compares each relation's
published type: non-null in every proved case, unchanged in every unproved one.
Every build is made three ways — single-pass introspection, multipass
introspection, and with the plugin ordered after `PgFakeConstraintsPlugin` —
and all three must agree. In each it also runs mutations whose payload relation
is `null`. It creates roles and a database, so it needs a
superuser connection (`PGHOST`, `PGPORT`, `PGUSER`); CI runs it against
PostgreSQL 15 to 18.

## License

MIT
