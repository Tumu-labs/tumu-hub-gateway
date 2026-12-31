import { z } from 'zod';
import { jsonObject, text, versionInput } from './values.ts';

export const historyLimit = 50;

const entry = z.strictObject({
  version: z
    .union([versionInput, z.literal(''), z.null()])
    .optional()
    .transform((value) => value || null),
  publisher: text.trim().max(128).default(''),
  commit: text.max(128).default(''),
  commitMsg: text.max(2048).default(''),
  // 兼容历史中的流水线记录，不触发外部构建。
  id: text.max(256).optional(),
  order: jsonObject.optional(),
  runId: z.number().int().nonnegative().optional(),
  status: text.max(64).optional(),
  approval: text.max(64).optional(),
  step: text.max(64).optional(),
  bossDevCheck: jsonObject.optional(),
});

function hasContent(item: z.infer<typeof entry>) {
  return Boolean(
    item.version || item.publisher || item.commit || item.commitMsg || item.id || item.order,
  );
}

export const publication = entry.refine(hasContent, 'Publication is empty');
export const rollback = z.strictObject({ version: versionInput });

// 旧管理端以中国标准时间保存无时区的 time。新接口还提供带时区的 publishedAt。
const legacyTime = z
  .string()
  .transform((value) => value.replace(' ', 'T'))
  .pipe(z.iso.datetime({ local: true, offset: true }))
  .transform((value) => (/(?:Z|[+-]\d\d:\d\d)$/.test(value) ? value : `${value}+08:00`));
export const importedHistory = z
  .array(
    entry
      .extend({
        time: legacyTime.optional(),
        publishedAt: z.iso.datetime({ offset: true }).optional(),
      })
      .refine(hasContent, 'Publication is empty'),
  )
  .max(historyLimit);

export type Publication = z.infer<typeof publication>;
export type Release = Publication & { time: string; publishedAt: string };

export function releaseFields({ version, publisher, commit, commitMsg, ...metadata }: Publication) {
  return { version, publisher, commit, commitMsg, metadata };
}

export function currentFirst(history: Release[], current: string | null) {
  if (!current) return history;
  const index = history.findIndex((item) => item.version === current);
  if (index <= 0) return history;
  return [history[index]!, ...history.slice(0, index), ...history.slice(index + 1)];
}
