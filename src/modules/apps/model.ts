import type { Publication, Release } from './releases.ts';
import type { AppProxy, CreateApp, MicroApp, Route, Selection, UpdateApp } from './schema.ts';
import type { JsonObject } from './values.ts';

interface Site extends Selection {
  appId: string;
  name: string;
  url: string | null;
  version: string | null;
  type: 'spa' | 'ssg';
  preservePrefix?: boolean;
  publicEnv?: JsonObject;
  locales?: JsonObject;
  microApps?: MicroApp[];
  proxy?: AppProxy | null;
}

export interface App extends Site {
  domain: string;
  env: JsonObject;
  publicEnvKeys: string[];
  publishList: Release[];
  appType: string | null;
  createType: string | null;
}

export type MatchedApp = Site & { prefix: string; revision?: string };

export interface AppRepository {
  count(): Promise<number>;
  list(): Promise<App[]>;
  find(id: string): Promise<App | undefined>;
  findByDomain(route: Route): Promise<App | undefined>;
  resolve(host: string, path: string): Promise<MatchedApp | undefined>;
  alertTarget(
    host: string,
    path: string,
  ): Promise<{ name: string; hook: string | null } | undefined>;
  create(id: string, input: CreateApp): Promise<void>;
  update(id: string, patch: UpdateApp): Promise<boolean>;
  remove(id: string): Promise<boolean>;
  publish(id: string, release: Publication): Promise<boolean>;
  history(id: string): Promise<Release[] | undefined>;
  rollback(id: string, version: string): Promise<'updated' | 'missing' | 'invalid'>;
}
