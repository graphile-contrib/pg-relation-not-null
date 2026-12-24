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
// found it. It reads nothing but the introspection and the registry every plugin
// shares, so it knows no other plugin, and it decides each relation from that
// relation's own constraint and the keys its `@backedBy` names, whatever ran before it.
import type {} from 'postgraphile'
import { getInnerCodec } from 'postgraphile/@dataplan/pg'
import type { PgCodec, PgRegistryBuilder, PgResourceOptions } from 'postgraphile/@dataplan/pg'
import { guarantorFacts } from './catalog.ts'
import { backedByForeignKeys, policyFunctions } from './policy.ts'
import { provesRelation } from './rule.ts'

/**
 * A function's result or a column yields rows of the codec, alone or in an array or a
 * domain, so not every such row is read from its table by the role.
 */
function carriedElsewhere(
  registryBuilder: PgRegistryBuilder<any, any, any, any>,
  codec: PgCodec
): boolean {
  const registry = registryBuilder.getRegistryConfig()
  const resources = Object.values<PgResourceOptions>(registry.pgResources)
  const codecs = Object.values<PgCodec>(registry.pgCodecs)
  return (
    resources.some((resource) => resource.parameters && getInnerCodec(resource.codec) === codec) ||
    codecs.some((other) =>
      Object.values(other.attributes ?? {}).some(
        (attribute) => getInnerCodec(attribute.codec) === codec
      )
    )
  )
}

export function PgRelationNotNullPlugin(): GraphileConfig.Plugin {
  return {
    name: 'PgRelationNotNullPlugin',
    version: '0.2.0',
    description:
      'Publishes a forward relation non-null where the introspection proves its target ' +
      'row exists and is visible to the role the schema is built under.',
    gather: {
      hooks: {
        pgIntrospection_options(_info, { options }) {
          if (options.multipass) {
            options.multipass.policies.push(backedByForeignKeys, policyFunctions)
          }
        },
        async pgRelations_relation(info, event) {
          const { relation, pgConstraint, serviceName } = event
          const source = pgConstraint.getClass()
          const target = pgConstraint.getForeignClass()
          const foreignSchema = target?.getNamespace()?.nspname
          if (!source || !target || !foreignSchema) return
          const { introspection } = await info.helpers.pgIntrospection.getService(serviceName)
          const registryBuilder = await info.helpers.pgRegistry.getRegistryBuilder()
          const facts = guarantorFacts(introspection, pgConstraint)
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
              // Asked only where it matters: it walks the whole registry.
              rowsCarriedElsewhere:
                facts.some((key) => key.targetRowSecurity === 'repeatsSource') &&
                carriedElsewhere(registryBuilder, relation.localCodec),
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
