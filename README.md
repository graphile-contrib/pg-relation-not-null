# @graphile-contrib/pg-relation-not-null

An opt-in PostGraphile v5 plugin that publishes a forward relation — from a row to
the row its key references — as non-null where the PostgreSQL catalog proves the
target row is always there for the role the schema is built under.
