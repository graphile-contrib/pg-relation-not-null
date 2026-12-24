// A real schema build: the introspection gathered as the role the schema is built
// under, the declared keys `PgFakeConstraintsPlugin` turns into constraints, and the
// relation fields `PgRelationsPlugin` publishes from them. The lab is built as a role
// that is not its owner (the owner cases are tables the role owns, directly or through
// a role it inherits), without the plugin and with it, and each relation's published
// type is compared. Every build is made three ways: single-pass introspection,
// multipass introspection (`pgMultipassIntrospection`), and single-pass with the
// plugin ordered after `PgFakeConstraintsPlugin`, so neither the introspection mode
// nor the hook order changes an answer. That build needs a live PostgreSQL, so this
// file is run by `yarn test:lab` in the CI `lab` job (PostgreSQL 15-18) and is not
// part of `yarn test`: a job without a server would otherwise report a skipped test,
// which is not a green result.

import assert from 'node:assert/strict'
import process from 'node:process'
import { test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import type { GraphQLObjectType, GraphQLSchema } from 'graphql'
import pg from 'pg'
import { makeSchema } from 'postgraphile'
import { grafast } from 'postgraphile/grafast'
import { makePgService } from 'postgraphile/adaptors/pg'
import { PostGraphileAmberPreset } from 'postgraphile/presets/amber'
import { PgRelationNotNullPlugin } from '../src/PgRelationNotNullPlugin/index.ts'

const DATABASE = 'pg_relation_not_null_lab'
const S = 'lab'
// A schema PostGraphile does not expose: only `@backedBy` reaches into it.
const BASE = 'lab_base'
// Not `pg_…`: PostgreSQL reserves that prefix for its own roles.
const READER = 'relation_not_null_reader'
// A role the reader is a member of and inherits.
const TEAM = 'relation_not_null_team'
// A role the reader is a member of without inheriting it (PostgreSQL 16+).
const KEEPER = 'relation_not_null_keeper'
// A superuser role the reader is a member of: superuser is never inherited.
const ROOT = 'relation_not_null_root'
const ROLES = [READER, TEAM, KEEPER, ROOT]

// A view's declared key, its key column declared non-null, and the `@backedBy` tail
// under test.
const declaredView = (name: string, from: string, backedBy: string | null): string => `
create view ${S}.${name} as select id, currency_id from ${S}.${from};
comment on view ${S}.${name} is E'@primaryKey id\\n@foreignKey (currency_id) references ${S}.currency (id)${
  backedBy === null ? '' : `|@backedBy ${backedBy}`
}';
comment on column ${S}.${name}.currency_id is E'@notNull';
`

/**
 * A source and its target, both under row security, each with its policies: what follows
 * `create policy … on <table>`.
 */
interface GuardedPair {
  /** Names the tables `<key>_source` and `<key>_target`. */
  key: string
  name: string
  source: string[]
  target: string[]
  /** What the role may do to the source besides reading it: `grant … on <source> to …`. */
  grants?: { privileges: string; to: string }[]
  proven: boolean
}

const ALLOWS = `using (${BASE}.allows('read'))`
const ALLOWS_BY_NAME = `using (${BASE}.allows_at(scope => 'read', place => 'here'))`
// Reads the table the mutations of `PAYLOADS` change.
const WRITTEN = `for select using (${BASE}.allows_while_written())`

const GUARDED_PAIRS: GuardedPair[] = [
  {
    key: 'same',
    name: 'the target repeats the row security of the source',
    source: [ALLOWS],
    target: [ALLOWS],
    proven: true
  },
  {
    key: 'applied',
    name: 'only the policies that apply to a read by the role are compared',
    source: [
      `for select to ${READER} using ((select ${BASE}.allows('read')) and ${BASE}.allows('more'))`,
      `as restrictive to ${TEAM} using (${BASE}.allows('limit') is not null)`,
      `to ${KEEPER} using (${BASE}.allows('keeper'))`,
      `for update using (${BASE}.allows('update'))`
    ],
    target: [
      `for all to ${TEAM}   using ((select ${BASE}.allows('read')) and ${BASE}.allows('more'))`,
      `as restrictive for select to public using (${BASE}.allows('limit') is not null)`,
      `as restrictive to ${KEEPER} using (false)`,
      `as restrictive for insert with check (false)`,
      `using (id > 0)`
    ],
    // A privilege of a role the role does not inherit is not its own.
    grants: [{ privileges: 'insert, update, delete', to: KEEPER }],
    proven: true
  },
  {
    key: 'named',
    name: 'the target repeats a policy that names the arguments of its function',
    source: [ALLOWS_BY_NAME, `using ((select ${BASE}.allows(scope => 'read')))`],
    target: [`using ((select ${BASE}.allows(scope := 'read')))`, ALLOWS_BY_NAME],
    proven: true
  },
  {
    key: 'named_otherwise',
    name: 'the same values are given to other names',
    source: [ALLOWS_BY_NAME],
    target: [`using (${BASE}.allows_at(place => 'read', scope => 'here'))`],
    proven: false
  },
  // Each of these two asks for the same right, but in another expression.
  {
    key: 'named_in_turn',
    name: 'the same names and values come in another order',
    source: [ALLOWS_BY_NAME],
    target: [`using (${BASE}.allows_at(place => 'here', scope => 'read'))`],
    proven: false
  },
  {
    key: 'named_once',
    name: 'the arguments are named on the source and positional on the target',
    source: [ALLOWS_BY_NAME],
    target: [`using (${BASE}.allows_at('read', 'here'))`],
    proven: false
  },
  {
    key: 'written',
    name: 'the same policies, the role may update and delete the source',
    source: [WRITTEN, 'for update using (true)', 'for delete using (true)'],
    target: [WRITTEN],
    grants: [{ privileges: 'update, delete', to: READER }],
    proven: false
  },
  {
    key: 'inserted',
    name: 'the same policies, everyone may insert into the source',
    source: [ALLOWS],
    target: [ALLOWS],
    grants: [{ privileges: 'insert', to: 'public' }],
    proven: false
  },
  {
    key: 'column_written',
    name: 'the same policies, the role may update a column of the source through a role it inherits',
    source: [ALLOWS],
    target: [ALLOWS],
    grants: [{ privileges: 'update (target_id)', to: TEAM }],
    proven: false
  },
  {
    key: 'hiding',
    name: 'the target asks for another right',
    source: [ALLOWS],
    target: [`using (${BASE}.allows('other'))`],
    proven: false
  },
  {
    key: 'wider',
    name: 'a second permissive policy opens the source only',
    source: [ALLOWS, 'using (true)'],
    target: [ALLOWS],
    proven: false
  },
  {
    key: 'inherited',
    name: 'the policy of the target is for a role the role does not inherit',
    source: [ALLOWS],
    target: [`to ${KEEPER} ${ALLOWS}`],
    proven: false
  },
  {
    key: 'closed',
    name: 'no policy opens the source to the role',
    source: [`to ${KEEPER} ${ALLOWS}`],
    target: [ALLOWS],
    proven: false
  },
  {
    key: 'restricted',
    name: 'a restrictive policy on the target only',
    source: [ALLOWS],
    target: [ALLOWS, `as restrictive using (${BASE}.allows('limit'))`],
    proven: false
  },
  ...[
    ['column', 'a column', 'id > 0'],
    ['argument', 'a column passed to a function', `${BASE}.allows_id(id)`],
    ['named_argument', 'a column passed to a function by name', `${BASE}.allows_id(id => id)`],
    ['nested', 'a column inside a subquery', `(select ${BASE}.allows_id(id))`],
    ['whole_row', 'the whole row', `${'$table'} is not null`],
    ['system_column', 'a system column', 'ctid is not null'],
    ['table_read', 'another table', `exists (select from ${S}.currency)`],
    ['volatile', 'a volatile function', `${BASE}.allows_at_random()`],
    ['default', 'a volatile default of a function', `${BASE}.allows_by_default()`],
    ['set', 'a set of no promised order', `(select ${BASE}.allows_set() limit bigint '1')`],
    ['builtin', 'a function of pg_catalog', `pg_has_role('${READER}', 'usage')`],
    ['operator', 'an operator', 'random() < 0.5']
  ].map(([key, reads, using]) => ({
    key,
    name: `the same policy reading ${reads}`,
    source: [`using (${using})`],
    target: [`using (${using})`],
    proven: false
  })),
  // Their source rows also come by a way other than a read of the table; see the fixture.
  {
    key: 'returned',
    name: 'the same policies, a function returning rows of the source',
    source: [ALLOWS],
    target: [ALLOWS],
    proven: false
  },
  {
    key: 'carried',
    name: 'the same policies, a column carrying rows of the source',
    source: [ALLOWS],
    target: [ALLOWS],
    proven: false
  }
]

const guardedTable = (table: string, columns: string, policies: string[]): string => `
create table ${S}.${table} (id int primary key${columns});
alter table ${S}.${table} enable row level security;
${policies
  .map(
    (policy, index) =>
      `create policy p${index} on ${S}.${table} ${policy.replace('$table', table)};`
  )
  .join('\n')}
`

const guardedPair = ({ key, source, target }: GuardedPair): string =>
  guardedTable(`${key}_target`, '', target) +
  guardedTable(
    `${key}_source`,
    `, target_id int not null references ${S}.${key}_target (id)`,
    source
  )

const guardedGrants = ({ key, grants = [] }: GuardedPair): string =>
  grants
    .map(({ privileges, to }) => `grant ${privileges} on ${S}.${key}_source to ${to};\n`)
    .join('')

/** The mutations whose payload is a row of a source their own policies no longer open. */
const PAYLOADS = [
  'deleteWrittenSourceByRowId(input: { rowId: 1 })',
  'updateWrittenSourceByRowId(input: { rowId: 1, writtenSourcePatch: { rowId: 2 } })'
]

/** `NOT ENFORCED` and temporal (`PERIOD`) foreign keys exist from PostgreSQL 18. */
const fixture = (postgres18: boolean): string => `
create schema ${S};
create schema ${BASE};
grant usage on schema ${S} to ${READER};

create table ${S}.currency (id int primary key, code text not null);
-- Row security on, the role subject to it: a row may be hidden.
create table ${S}.secret (id int primary key);
alter table ${S}.secret enable row level security;
create policy secret_some on ${S}.secret for select using (id > 0);
-- Row security on, but the role owns the table and is not forced: nothing hidden.
create table ${S}.owned (id int primary key);
alter table ${S}.owned enable row level security;
alter table ${S}.owned owner to ${READER};
-- The owner forced under its own policies: a row may be hidden again.
create table ${S}.forced (id int primary key);
alter table ${S}.forced enable row level security;
alter table ${S}.forced force row level security;
create policy forced_some on ${S}.forced for select using (id > 0);
alter table ${S}.forced owner to ${READER};
-- Row security on, the table owned by a role the role inherits, not forced: nothing
-- hidden.
create table ${S}.team_owned (id int primary key);
alter table ${S}.team_owned enable row level security;
create policy team_owned_some on ${S}.team_owned for select using (id > 0);
alter table ${S}.team_owned owner to ${TEAM};
-- Row security on, the table owned by a role the role is a member of without
-- inheriting it (PostgreSQL 16+; on an earlier major the role is not a member):
-- the owner's exemption does not reach the role, so a row may be hidden.
create table ${S}.kept (id int primary key);
alter table ${S}.kept enable row level security;
create policy kept_some on ${S}.kept for select using (id > 0);
alter table ${S}.kept owner to ${KEEPER};
-- The role reads the row but not its key column.
create table ${S}.keyless (id int primary key, label text);
-- The role holds no grant on it; it is a member of a superuser role, which grants
-- nothing, since superuser is never inherited.
create table ${S}.rooted (id int primary key);
-- Keys whose target the constraint does not guarantee at every read.
create table ${S}.unchecked (id int primary key);
create table ${S}.deferred (id int primary key);
create table ${S}.unenforced (id int primary key);

create table ${S}.item (
  id int primary key,
  currency_id int not null references ${S}.currency (id),
  optional_currency_id int references ${S}.currency (id),
  secret_id int not null references ${S}.secret (id),
  owned_id int not null references ${S}.owned (id),
  forced_id int not null references ${S}.forced (id),
  team_owned_id int not null references ${S}.team_owned (id),
  kept_id int not null references ${S}.kept (id),
  keyless_id int not null references ${S}.keyless (id),
  rooted_id int not null references ${S}.rooted (id),
  unchecked_id int not null,
  deferred_id int not null references ${S}.deferred (id) deferrable initially immediate,
  unenforced_id int not null${postgres18 ? ` references ${S}.unenforced (id) not enforced` : ''},
  -- A key a smart tag states, with no constraint behind it.
  tagged_currency_id int not null
);
alter table ${S}.item add constraint item_unchecked_id_fkey
  foreign key (unchecked_id) references ${S}.unchecked (id) not valid;
comment on table ${S}.item is E'@foreignKey (tagged_currency_id) references ${S}.currency (id)|@fieldName taggedCurrency';

-- A second real key to the currency, and one not validated.
create table ${S}.price (
  id int primary key,
  currency_id int not null references ${S}.currency (id)
);
create table ${S}.draft_price (id int primary key, currency_id int not null);
alter table ${S}.draft_price add constraint draft_price_currency_id_fkey
  foreign key (currency_id) references ${S}.currency (id) not valid;

${declaredView('backed_view', 'item', `${S}.item.item_currency_id_fkey`)}
${declaredView('unbacked_view', 'item', null)}
${declaredView('stale_view', 'item', `${S}.item.item_gone_fkey`)}
${declaredView('mismatched_view', 'item', `${S}.item.item_secret_id_fkey`)}
${declaredView('unvalidated_view', 'draft_price', `${S}.draft_price.draft_price_currency_id_fkey`)}

-- A view over a table in a schema PostGraphile does not expose, backed by that table's
-- real foreign key.
create table ${BASE}.tx (id int primary key, currency_id int not null references ${S}.currency (id));
create view ${S}.cross_schema_view as select id, currency_id from ${BASE}.tx;
comment on view ${S}.cross_schema_view is E'@primaryKey id\\n@foreignKey (currency_id) references ${S}.currency (id)|@backedBy ${BASE}.tx.tx_currency_id_fkey';
comment on column ${S}.cross_schema_view.currency_id is E'@notNull';

-- The same over one partition: its key is the copy of the partitioned table's.
create table ${BASE}.ledger (
  id int primary key,
  currency_id int not null references ${S}.currency (id)
) partition by range (id);
create table ${BASE}.ledger_one partition of ${BASE}.ledger for values from (0) to (10);
create view ${S}.partition_view as select id, currency_id from ${BASE}.ledger_one;
comment on view ${S}.partition_view is E'@primaryKey id\\n@foreignKey (currency_id) references ${S}.currency (id)|@backedBy ${BASE}.ledger_one.ledger_currency_id_fkey';
comment on column ${S}.partition_view.currency_id is E'@notNull';

-- One key per branch: every named key must hold.
create view ${S}.union_view as
  select id, currency_id from ${S}.item union all select id, currency_id from ${S}.price;
comment on view ${S}.union_view is E'@foreignKey (currency_id) references ${S}.currency (id)|@backedBy ${S}.item.item_currency_id_fkey, ${S}.price.price_currency_id_fkey';
comment on column ${S}.union_view.currency_id is E'@notNull';
create view ${S}.partial_union_view as
  select id, currency_id from ${S}.item union all select id, currency_id from ${S}.draft_price;
comment on view ${S}.partial_union_view is E'@foreignKey (currency_id) references ${S}.currency (id)|@backedBy ${S}.item.item_currency_id_fkey, ${S}.draft_price.draft_price_currency_id_fkey';
comment on column ${S}.partial_union_view.currency_id is E'@notNull';

-- A backed key over a column nothing declares non-null.
create view ${S}.nullable_view as select id, currency_id from ${S}.item;
comment on view ${S}.nullable_view is E'@primaryKey id\\n@foreignKey (currency_id) references ${S}.currency (id)|@backedBy ${S}.item.item_currency_id_fkey';

-- A stored copy outlives the rows its keys referenced.
create materialized view ${S}.item_copy as select id, currency_id from ${S}.item;
comment on materialized view ${S}.item_copy is E'@primaryKey id\\n@foreignKey (currency_id) references ${S}.currency (id)|@backedBy ${S}.item.item_currency_id_fkey';
comment on column ${S}.item_copy.currency_id is E'@notNull';

-- A target that is a view: its rows are a predicate's.
create view ${S}.live_currency as select id, code from ${S}.currency where id > 0;
comment on view ${S}.live_currency is E'@primaryKey id';
comment on table ${S}.price is E'@foreignKey (currency_id) references ${S}.live_currency (id)|@fieldName liveCurrency|@backedBy ${S}.price.price_currency_id_fkey';

-- A row of the child is read through its parent, whose key it does not have.
create table ${S}.visit (
  id int primary key,
  currency_id int not null references ${S}.currency (id)
);
create table ${S}.guided_visit () inherits (${S}.visit);

-- A key to a partitioned table is also stored once for each of its partitions.
create table ${S}.place (id int primary key) partition by range (id);
comment on table ${S}.place is E'@partitionExpose both';
create table ${S}.place_low partition of ${S}.place for values from (0) to (10);
create table ${S}.place_high partition of ${S}.place for values from (10) to (20);
create table ${S}.trip (
  id int primary key,
  place_id int not null references ${S}.place (id),
  low_id int not null references ${S}.place_low (id)
);
-- Its own keys are stored once more for each of its partitions, whose rows they hold.
create table ${S}.tour (
  id int primary key,
  place_id int not null references ${S}.place (id),
  low_id int not null references ${S}.place_low (id)
) partition by range (id);
comment on table ${S}.tour is E'@partitionExpose both';
create table ${S}.tour_one partition of ${S}.tour for values from (0) to (10);
${
  postgres18
    ? `
-- The periods of a temporal key's target cover that of its source; none need equal it.
create table ${S}.rate (
  code int4range not null,
  valid daterange not null,
  primary key (code, valid without overlaps)
);
create table ${S}.booking (
  id int primary key,
  rate_code int4range not null,
  during daterange not null,
  foreign key (rate_code, period during) references ${S}.rate (code, period valid)
);
`
    : ''
}
-- A relational polymorphic root: its relations are published on the interface, and
-- each variant reaches them through a copy.
create table ${S}.vehicle (
  id int primary key,
  kind text not null,
  currency_id int not null references ${S}.currency (id)
);
comment on table ${S}.vehicle is E'@interface mode:relational type:kind\\n@type car references:car';
create table ${S}.car (
  id int primary key references ${S}.vehicle (id),
  seats int not null
);

-- What the policies call, in a schema PostGraphile does not expose.
create function ${BASE}.allows(scope text) returns boolean stable language sql as 'select true';
create function ${BASE}.allows_at(scope text, place text) returns boolean stable language sql as 'select true';
create function ${BASE}.allows_id(id int) returns boolean stable language sql as 'select true';
create function ${BASE}.allows_at_random() returns boolean volatile language sql as 'select random() < 0.5';
create function ${BASE}.allows_by_default(at float default random()) returns boolean stable
  language sql as 'select at < 0.5';
create function ${BASE}.allows_set() returns setof boolean stable language sql as 'select true';
create function ${BASE}.allows_while_written() returns boolean stable security definer
  language plpgsql as 'begin return exists (select from ${S}.written_source where id = 1); end';
${GUARDED_PAIRS.map(guardedPair).join('')}
insert into ${S}.written_target values (1);
-- Rows of a guarded source that its row security did not let through.
create function ${S}.every_returned_source() returns setof ${S}.returned_source
  stable security definer language sql as 'select * from ${S}.returned_source';
create view ${S}.carrier as select source.id, source from ${S}.carried_source source;
-- A view reads its tables under the row security of its owner.
create view ${S}.same_view as select id, target_id from ${S}.same_source;
comment on view ${S}.same_view is E'@primaryKey id\\n@foreignKey (target_id) references ${S}.same_target (id)|@backedBy ${S}.same_source.same_source_target_id_fkey';
comment on column ${S}.same_view.target_id is E'@notNull';
-- Row security on the target only.
create table ${S}.open_source (
  id int primary key,
  target_id int not null references ${S}.same_target (id)
);

grant select on all tables in schema ${S} to ${READER};
revoke select on ${S}.keyless from ${READER};
grant select (label) on ${S}.keyless to ${READER};
revoke select on ${S}.rooted from ${READER};
${GUARDED_PAIRS.map(guardedGrants).join('')}`

interface Case {
  name: string
  type: string
  field: string
  target: string
  proven: boolean
}

/** The GraphQL name of a table of the lab. */
const typeName = (table: string): string =>
  table.replace(/(?:^|_)(.)/g, (_match, letter: string) => letter.toUpperCase())

const CASES: Case[] = [
  ...GUARDED_PAIRS.map(({ key, name, proven }) => ({
    name,
    type: typeName(`${key}_source`),
    field: `${key.replace(/_(.)/g, (_match, letter: string) => letter.toUpperCase())}TargetByTargetId`,
    target: typeName(`${key}_target`),
    proven
  })),
  {
    name: 'row security on the target, not on the source',
    type: 'OpenSource',
    field: 'sameTargetByTargetId',
    target: 'SameTarget',
    proven: false
  },
  {
    name: 'a view backed by a key whose target repeats the row security of its source',
    type: 'SameView',
    field: 'sameTargetByTargetId',
    target: 'SameTarget',
    proven: false
  },
  {
    name: 'a not-null key under a validated foreign key to a table the role reads',
    type: 'Item',
    field: 'currencyByCurrencyId',
    target: 'Currency',
    proven: true
  },
  {
    name: 'the role owns the target and row security is not forced on it',
    type: 'Item',
    field: 'ownedByOwnedId',
    target: 'Owned',
    proven: true
  },
  {
    name: 'the role owns the target through a role it inherits',
    type: 'Item',
    field: 'teamOwnedByTeamOwnedId',
    target: 'TeamOwned',
    proven: true
  },
  {
    name: 'the role is a member of the target owner without inheriting it',
    type: 'Item',
    field: 'keptByKeptId',
    target: 'Kept',
    proven: false
  },
  {
    name: 'the role may read the target only through a superuser role it is a member of',
    type: 'Item',
    field: 'rootedByRootedId',
    target: 'Rooted',
    proven: false
  },
  {
    name: '@backedBy naming a foreign key in a schema PostGraphile does not expose',
    type: 'CrossSchemaView',
    field: 'currencyByCurrencyId',
    target: 'Currency',
    proven: true
  },
  {
    name: '@backedBy naming the key of a partition in a schema PostGraphile does not expose',
    type: 'PartitionView',
    field: 'currencyByCurrencyId',
    target: 'Currency',
    proven: true
  },
  {
    name: 'a nullable key column',
    type: 'Item',
    field: 'currencyByOptionalCurrencyId',
    target: 'Currency',
    proven: false
  },
  {
    name: 'row security on the target, the role subject to it',
    type: 'Item',
    field: 'secretBySecretId',
    target: 'Secret',
    proven: false
  },
  {
    name: 'row security forced on the target the role owns',
    type: 'Item',
    field: 'forcedByForcedId',
    target: 'Forced',
    proven: false
  },
  {
    name: 'the role may not read the referenced key column',
    type: 'Item',
    field: 'keylessByKeylessId',
    target: 'Keyless',
    proven: false
  },
  {
    name: 'a foreign key not validated',
    type: 'Item',
    field: 'uncheckedByUncheckedId',
    target: 'Unchecked',
    proven: false
  },
  {
    name: 'a deferrable foreign key',
    type: 'Item',
    field: 'deferredByDeferredId',
    target: 'Deferred',
    proven: false
  },
  {
    name: 'a declared key on a table without @backedBy',
    type: 'Item',
    field: 'taggedCurrency',
    target: 'Currency',
    proven: false
  },
  {
    name: 'a declared key on a view backed by a real foreign key',
    type: 'BackedView',
    field: 'currencyByCurrencyId',
    target: 'Currency',
    proven: true
  },
  {
    name: 'a declared key on a view without @backedBy',
    type: 'UnbackedView',
    field: 'currencyByCurrencyId',
    target: 'Currency',
    proven: false
  },
  {
    name: '@backedBy naming a constraint that does not exist',
    type: 'StaleView',
    field: 'currencyByCurrencyId',
    target: 'Currency',
    proven: false
  },
  {
    name: '@backedBy naming a foreign key to another target',
    type: 'MismatchedView',
    field: 'currencyByCurrencyId',
    target: 'Currency',
    proven: false
  },
  {
    name: '@backedBy naming a foreign key not validated',
    type: 'UnvalidatedView',
    field: 'currencyByCurrencyId',
    target: 'Currency',
    proven: false
  },
  {
    name: "@backedBy naming every branch's real foreign key",
    type: 'UnionView',
    field: 'currencyByCurrencyId',
    target: 'Currency',
    proven: true
  },
  {
    name: '@backedBy where one named key does not hold',
    type: 'PartialUnionView',
    field: 'currencyByCurrencyId',
    target: 'Currency',
    proven: false
  },
  {
    name: 'a backed key over a column not declared non-null',
    type: 'NullableView',
    field: 'currencyByCurrencyId',
    target: 'Currency',
    proven: false
  },
  {
    name: "a materialized view's backed key",
    type: 'ItemCopy',
    field: 'currencyByCurrencyId',
    target: 'Currency',
    proven: false
  },
  {
    name: 'a target that is a view',
    type: 'Price',
    field: 'liveCurrency',
    target: 'LiveCurrency',
    proven: false
  },
  {
    name: 'a table with an inheritance child',
    type: 'Visit',
    field: 'currencyByCurrencyId',
    target: 'Currency',
    proven: false
  },
  {
    name: 'the partitioned table the key references',
    type: 'Trip',
    field: 'placeByPlaceId',
    target: 'Place',
    proven: true
  },
  {
    name: 'a partition of the table the key references',
    type: 'Trip',
    field: 'placeLowByPlaceId',
    target: 'PlaceLow',
    proven: false
  },
  {
    name: 'a partition the key itself references',
    type: 'Trip',
    field: 'placeLowByLowId',
    target: 'PlaceLow',
    proven: true
  },
  {
    name: 'a partition of the referencing table, the key to a partitioned table',
    type: 'TourOne',
    field: 'placeByPlaceId',
    target: 'Place',
    proven: true
  },
  {
    name: 'a partition of the referencing table, the key to a partition',
    type: 'TourOne',
    field: 'placeLowByLowId',
    target: 'PlaceLow',
    proven: true
  },
  {
    name: "a polymorphic root's relation",
    type: 'Vehicle',
    field: 'currencyByCurrencyId',
    target: 'Currency',
    proven: false
  }
]

/** Keys an earlier major has no syntax for. */
const POSTGRES_18_CASES: Case[] = [
  {
    name: 'a foreign key not enforced',
    type: 'Item',
    field: 'unenforcedByUnenforcedId',
    target: 'Unenforced',
    proven: false
  },
  {
    name: 'a temporal foreign key',
    type: 'Booking',
    field: 'rateByRateCodeAndDuring',
    target: 'Rate',
    proven: false
  }
]

/**
 * `release()` returns when the pool has sent its goodbyes, not when the server has reaped
 * the backends; `DROP DATABASE … WITH (FORCE)` would then terminate them under a client
 * that logs the termination as an error. Waits (for two seconds at most) until none is left.
 */
async function backendsGone(admin: pg.Client, database: string): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt++) {
    const { rowCount } = await admin.query('select 1 from pg_stat_activity where datname = $1', [
      database
    ])
    if (rowCount === 0) return
    await sleep(20)
  }
}

function fieldType(schema: GraphQLSchema, typeName: string, fieldName: string): string {
  const type = schema.getType(typeName) as GraphQLObjectType | undefined
  assert.ok(type, `${typeName} is published`)
  const field = type.getFields()[fieldName]
  assert.ok(field, `${typeName}.${fieldName} is published`)
  return String(field.type)
}

test('a forward relation is non-null exactly where the catalog proves its target', async () => {
  const host = process.env['PGHOST'] ?? '127.0.0.1'
  const port = process.env['PGPORT'] ?? '5432'
  const user = process.env['PGUSER'] ?? 'postgres'
  const adminDatabase = process.env['PGDATABASE'] ?? 'postgres'
  const admin = new pg.Client({
    connectionString: `postgres://${user}@${host}:${port}/${adminDatabase}`
  })
  await admin.connect()
  const labUrl = `postgres://${user}@${host}:${port}/${DATABASE}`
  let pool: pg.Pool | undefined
  try {
    await admin.query(`DROP DATABASE IF EXISTS ${DATABASE} WITH (FORCE)`)
    for (const role of ROLES) await admin.query(`DROP ROLE IF EXISTS ${role}`)
    await admin.query(`CREATE ROLE ${READER} NOLOGIN`)
    await admin.query(`CREATE ROLE ${TEAM} NOLOGIN`)
    await admin.query(`CREATE ROLE ${KEEPER} NOLOGIN`)
    await admin.query(`CREATE ROLE ${ROOT} NOLOGIN SUPERUSER`)
    await admin.query(`GRANT ${TEAM} TO ${READER}`)
    await admin.query(`GRANT ${ROOT} TO ${READER}`)
    const { rows } = await admin.query<{ version: number }>(
      "select current_setting('server_version_num')::int as version"
    )
    const version = rows[0]?.version ?? 0
    const postgres18 = version >= 180000
    // A membership that does not inherit exists per grant from PostgreSQL 16.
    if (version >= 160000) {
      await admin.query(`GRANT ${KEEPER} TO ${READER} WITH INHERIT FALSE`)
    }
    await admin.query(`CREATE DATABASE ${DATABASE}`)
    const lab = new pg.Client({ connectionString: labUrl })
    await lab.connect()
    try {
      await lab.query(fixture(postgres18))
    } finally {
      await lab.end()
    }

    pool = new pg.Pool({ connectionString: labUrl })
    const build = async (
      plugins: GraphileConfig.Plugin[],
      multipass: boolean
    ): ReturnType<typeof makeSchema> =>
      makeSchema({
        extends: [PostGraphileAmberPreset],
        plugins,
        gather: { pgMultipassIntrospection: multipass },
        grafast: { context: { pgSettings: { role: READER } } },
        pgServices: [
          makePgService({ pool, schemas: [S], pgSettingsForIntrospection: { role: READER } })
        ]
      })
    // The plugin as any preset may order it: its answers must not depend on whether
    // the declared keys are already in the introspection when its hooks run.
    const afterFakeConstraints: GraphileConfig.Plugin = {
      ...PgRelationNotNullPlugin(),
      after: ['PgFakeConstraintsPlugin']
    }
    const builds = [
      { mode: 'single-pass', multipass: false, plugin: PgRelationNotNullPlugin() },
      { mode: 'multipass', multipass: true, plugin: PgRelationNotNullPlugin() },
      { mode: 'after PgFakeConstraintsPlugin', multipass: false, plugin: afterFakeConstraints }
    ]
    // A backward relation is never touched: the referenced table's fields keep their
    // types.
    const fieldTypes = (schema: GraphQLSchema): Record<string, string> =>
      Object.fromEntries(
        Object.entries((schema.getType('Currency') as GraphQLObjectType).getFields()).map(
          ([name, field]) => [name, String(field.type)]
        )
      )

    // Every wrong answer of every build, so one run names them all.
    const wrong: string[] = []
    for (const { mode, multipass, plugin } of builds) {
      const { schema: without } = await build([], multipass)
      const { schema: withPlugin, resolvedPreset } = await build([plugin], multipass)
      for (const relation of postgres18 ? [...CASES, ...POSTGRES_18_CASES] : CASES) {
        const before = fieldType(without, relation.type, relation.field)
        if (before !== relation.target) {
          wrong.push(`${mode}: without the plugin, ${relation.name}: ${before}`)
        }
        const after = fieldType(withPlugin, relation.type, relation.field)
        if (after !== (relation.proven ? `${relation.target}!` : relation.target)) {
          wrong.push(`${mode}: with the plugin, ${relation.name}: ${after}`)
        }
      }
      // The source row of a payload passed the policies before the change; the target is
      // read after it.
      for (const mutation of PAYLOADS) {
        await pool.query(`truncate ${S}.written_source`)
        await pool.query(`insert into ${S}.written_source values (1, 1)`)
        const result = await grafast({
          schema: withPlugin,
          resolvedPreset,
          requestContext: {},
          source: `mutation { payload: ${mutation} {
            writtenSource { targetId writtenTargetByTargetId { rowId } }
          } }`
        })
        const answer = JSON.stringify(result)
        if (
          answer !==
          '{"data":{"payload":{"writtenSource":{"targetId":1,"writtenTargetByTargetId":null}}}}'
        ) {
          wrong.push(`${mode}: ${mutation}: ${answer}`)
        }
      }
      assert.ok(
        Object.keys(fieldTypes(without)).length > 2,
        `${mode}: Currency publishes its backward relations`
      )
      assert.deepEqual(fieldTypes(withPlugin), fieldTypes(without), mode)
      // What the plugin asks the introspection for publishes nothing of its own.
      assert.deepEqual(
        Object.keys(withPlugin.getTypeMap()).sort(),
        Object.keys(without.getTypeMap()).sort(),
        `${mode}: the same types are published`
      )
    }
    assert.deepEqual(wrong, [])
  } finally {
    await pool?.end()
    await backendsGone(admin, DATABASE)
    await admin.query(`DROP DATABASE IF EXISTS ${DATABASE} WITH (FORCE)`).catch(() => undefined)
    for (const role of ROLES) {
      await admin.query(`DROP ROLE IF EXISTS ${role}`).catch(() => undefined)
    }
    await admin.end()
  }
})
