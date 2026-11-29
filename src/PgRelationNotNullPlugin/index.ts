// A forward relation — from a row to the row its key references — published
// non-null where the catalog proves the target is always there for the role the
// schema is built under. PostGraphile publishes every relation nullable because it
// cannot know that; the catalog often can.
//
// The answer is written where a `|@notNull` tail of a `@foreignKey` tag lands:
// `relation.extensions.tags.notNull`, set in `PgRelationsPlugin`'s own
// `pgRelations_relation` hook, which every relation passes before it is
// registered. So a relation the plugin proves publishes exactly as one carrying the
// tail. The plugin only ever adds the tag; a relation it cannot prove is left as it
// found it. It reads nothing but the introspection every plugin shares and the
// catalog, so it knows no other plugin.
import type {} from 'postgraphile'
import { FOREIGN_KEY_FACTS, foreignKeyFactsOf } from './catalog.ts'
import type { ForeignKeyFacts } from './catalog.ts'
import { provesRelation } from './rule.ts'

export function PgRelationNotNullPlugin(): GraphileConfig.Plugin {
  // The catalog's foreign keys, by service, read as the service's own role at
  // introspection; every relation is decided later, at registration.
  const factsByService = new Map<string, ForeignKeyFacts[]>()
  return {
    name: 'PgRelationNotNullPlugin',
    version: '0.1.0',
    description:
      'Publishes a forward relation non-null where the catalog proves its target row ' +
      'exists and is visible to the role the schema is built under.',
    gather: {
      hooks: {
        async pgIntrospection_introspection(info, event) {
          const { serviceName } = event
          const pgServices = info.resolvedPreset.pgServices as
            readonly GraphileConfig.PgServiceConfiguration[] | undefined
          const pgService = pgServices?.find((service) => service.name === serviceName)
          if (!pgService) return
          const rows = await info.lib.dataplanPg.withPgClientFromPgService(
            pgService,
            pgService.pgSettingsForIntrospection ?? null,
            async (client) =>
              (await client.query<Record<string, unknown>>({ text: FOREIGN_KEY_FACTS })).rows
          )
          factsByService.set(serviceName, rows.map(foreignKeyFactsOf))
        },
        pgRelations_relation(_info, event) {
          const { relation, pgConstraint, serviceName } = event
          const facts = factsByService.get(serviceName)
          const source = pgConstraint.getClass()
          const target = pgConstraint.getForeignClass()
          const foreignSchema = target?.getNamespace()?.nspname
          if (!facts || !source || !target || !foreignSchema) return
          const attributes = relation.localCodec.attributes
          const proven = provesRelation(
            {
              isReferencee: relation.isReferencee === true,
              polymorphic: relation.localCodec.polymorphism !== undefined,
              sourceRelkind: source.relkind,
              constraintId: pgConstraint._id,
              backedBy: pgConstraint.getTags()['backedBy'],
              keyColumnsNotNull: relation.localAttributes.every(
                (column) => attributes[column]?.notNull === true
              ),
              foreignSchema,
              foreignRelation: target.relname,
              foreignColumns: relation.remoteAttributes
            },
            facts
          )
          if (!proven) return
          const extensions = (relation.extensions ??= Object.create(null) as NonNullable<
            typeof relation.extensions
          >)
          const tags = (extensions.tags ??= Object.create(null) as NonNullable<
            typeof extensions.tags
          >)
          tags.notNull = true
        }
      }
    }
  }
}
