import type { AppRepository } from '../../src/modules/apps/model.ts';

export function stubRepository(overrides: Partial<AppRepository> = {}): AppRepository {
  const unexpected = (): never => {
    throw new Error('Unexpected repository call');
  };
  return {
    count: unexpected,
    list: unexpected,
    find: unexpected,
    findByDomain: unexpected,
    resolve: unexpected,
    alertTarget: unexpected,
    create: unexpected,
    update: unexpected,
    remove: unexpected,
    publish: unexpected,
    history: unexpected,
    rollback: unexpected,
    ...overrides,
  };
}
