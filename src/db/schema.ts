import { sql } from 'drizzle-orm';
import {
  bigint,
  jsonb,
  pgSchema,
  pgTable,
  type PgTableFn,
  primaryKey,
  text,
  timestamp,
} from 'drizzle-orm/pg-core';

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
    env: jsonb().$type<Record<string, string>>().notNull().default({}),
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
    version: text().notNull(),
    commit: text('commit_hash').notNull(),
    commitMsg: text('commit_msg').notNull(),
    publisher: text().notNull(),
    publishedAt: timestamp('published_at', { withTimezone: true })
      .notNull()
      .default(sql`clock_timestamp()`),
  });
  return { apps, routes, releases };
}
