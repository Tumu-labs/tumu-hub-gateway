import { sql } from 'drizzle-orm';
import {
  bigint,
  boolean,
  jsonb,
  pgSchema,
  pgTable,
  type PgTableFn,
  primaryKey,
  text,
  timestamp,
} from 'drizzle-orm/pg-core';
import type { AppProxy, MicroApp, Selection } from '../modules/apps/schema.ts';
import type { JsonObject } from '../modules/apps/values.ts';

// 表结构由 migrations/ 管理。显式的 schema 用于隔离测试，避免依赖 HTTP 连接的 search_path。
export function gatewayTables(schema?: string) {
  const table: PgTableFn<string | undefined> = schema ? pgSchema(schema).table : pgTable;
  const apps = table('apps', {
    appId: text('app_id').primaryKey(),
    name: text().notNull(),
    url: text(),
    version: text(),
    type: text({ enum: ['spa', 'ssg'] })
      .notNull()
      .default('spa'),
    env: jsonb().$type<JsonObject>().notNull().default({}),
    publicEnv: jsonb('public_env').$type<JsonObject>().notNull().default({}),
    publicEnvKeys: text('public_env_keys').array().notNull().default([]),
    locales: jsonb().$type<JsonObject>().notNull().default({}),
    microApps: jsonb('micro_apps').$type<MicroApp[]>().notNull().default([]),
    preservePrefix: boolean('preserve_prefix').notNull().default(false),
    proxy: jsonb().$type<AppProxy>(),
    canary: jsonb().$type<NonNullable<Selection['canary']>>(),
    internalCanary: jsonb('internal_canary').$type<NonNullable<Selection['internalCanary']>>(),
    percentCanary: jsonb('percent_canary').$type<NonNullable<Selection['percentCanary']>>(),
    backendGray: jsonb('backend_gray').$type<NonNullable<Selection['backendGray']>>(),
    swimlaneGray: jsonb('swimlane_gray').$type<NonNullable<Selection['swimlaneGray']>>(),
    appType: text('app_type'),
    createType: text('create_type'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  });
  const routes = table(
    'app_routes',
    {
      host: text().notNull(),
      prefix: text().notNull(),
      appId: text('app_id')
        .notNull()
        .references(() => apps.appId, { onDelete: 'cascade' }),
    },
    (t) => [primaryKey({ columns: [t.host, t.prefix] })],
  );
  const releases = table('app_releases', {
    id: bigint({ mode: 'bigint' }).primaryKey().generatedAlwaysAsIdentity(),
    appId: text('app_id')
      .notNull()
      .references(() => apps.appId, { onDelete: 'cascade' }),
    version: text(),
    metadata: jsonb().$type<JsonObject>().notNull().default({}),
    commit: text('commit_hash').notNull(),
    commitMsg: text('commit_msg').notNull(),
    publisher: text().notNull(),
    publishedAt: timestamp('published_at', { withTimezone: true })
      .notNull()
      .default(sql`clock_timestamp()`),
  });
  return { apps, routes, releases };
}
