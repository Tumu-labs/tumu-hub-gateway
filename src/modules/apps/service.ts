import { DomainError } from '../../errors.ts';
import type { AppRepository } from './model.ts';
import { currentFirst, type Publication } from './releases.ts';
import type { CreateApp, Route, UpdateApp } from './schema.ts';

function requireApp<T>(value: T | undefined): T {
  if (value === undefined || value === false) {
    throw new DomainError('missing', 'App not found');
  }
  return value;
}

export function createAppService(repository: AppRepository) {
  return {
    count: () => repository.count(),
    list: () => repository.list(),
    resolve: (host: string, path: string) => repository.resolve(host, path),
    alertTarget: (host: string, path: string) => repository.alertTarget(host, path),

    async byId() {
      const apps = await repository.list();
      return Object.fromEntries(apps.map((app) => [app.appId, app]));
    },

    async byDomain() {
      const apps = await repository.list();
      return Object.fromEntries(
        apps.flatMap((app) => app.domain.split(',').map((key) => [key, app] as const)),
      );
    },

    async find(id: string) {
      return requireApp(await repository.find(id));
    },

    async findByDomain(binding: Route) {
      return requireApp(await repository.findByDomain(binding));
    },

    async create(id: string, input: CreateApp) {
      if (input.appId && input.appId !== id) {
        throw new DomainError('invalid', 'appId must match the URL');
      }
      await repository.create(id, input);
    },

    async update(id: string, patch: UpdateApp) {
      requireApp(await repository.update(id, patch));
    },

    async remove(id: string) {
      requireApp(await repository.remove(id));
    },

    async publish(id: string, release: Publication) {
      requireApp(await repository.publish(id, release));
    },

    async history(id: string) {
      return requireApp(await repository.history(id));
    },

    async versions(id: string) {
      const app = requireApp(await repository.find(id));
      return currentFirst(app.publishList, app.version);
    },

    async rollback(id: string, version: string) {
      const result = await repository.rollback(id, version);
      if (result === 'missing') throw new DomainError('missing', 'App not found');
      if (result === 'invalid')
        throw new DomainError('invalid', 'Version is not in the release history');
    },
  };
}

export type AppService = ReturnType<typeof createAppService>;
