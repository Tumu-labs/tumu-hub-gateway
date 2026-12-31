import { databaseUrl, loadEnv } from './config.ts';
import { createDatabase } from './db/client.ts';

loadEnv();
export const db = createDatabase(databaseUrl());
