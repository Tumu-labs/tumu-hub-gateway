import type { CreateApp, Publication, Route, UpdateApp } from './schema.ts';

export interface App {
  appId: string;
  name: string;
  domain: string;
  url: string | null;
  version: string | null;
  type: 'spa' | 'ssg';
  env: Record<string, string>;
}

export type MatchedApp = Omit<App, 'domain' | 'env'> & { prefix: string };
export type Release = Publication & { time: string };

export interface AppRepository {
  count(): Promise<number>;
  list(): Promise<App[]>;
  find(id: string): Promise<App | undefined>;
  findByDomain(route: Route): Promise<App | undefined>;
  resolve(host: string, path: string): Promise<MatchedApp | undefined>;
  create(id: string, input: CreateApp): Promise<void>;
  update(id: string, patch: UpdateApp): Promise<boolean>;
  remove(id: string): Promise<boolean>;
  publish(id: string, release: Publication): Promise<boolean>;
  history(id: string): Promise<Release[] | undefined>;
}
