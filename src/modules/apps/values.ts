import { z } from 'zod';

function validString(value: string) {
  return value.isWellFormed() && !value.includes('\0');
}

export const text = z.string().refine(validString);
export const version = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._+-]{0,127}$/);
export const versionInput = z.union([version, z.number().int().nonnegative().transform(String)]);

// 限制嵌套深度，避免 JSONB 无法保存的字符串和会改变对象原型的键。
function validJson(value: unknown, depth: number): boolean {
  if (depth > 20) return false;
  if (typeof value === 'string') return validString(value);
  if (value === null || typeof value === 'boolean') return true;
  if (typeof value === 'number') return Number.isFinite(value);
  if (Array.isArray(value)) return value.every((item) => validJson(item, depth + 1));
  return (
    typeof value === 'object' &&
    Object.entries(value).every(
      ([key, item]) => key !== '__proto__' && validString(key) && validJson(item, depth + 1),
    )
  );
}

export type JsonObject = Record<string, z.core.util.JSONType>;
export const jsonObject = z.custom<JsonObject>(
  (value) =>
    value !== null && typeof value === 'object' && !Array.isArray(value) && validJson(value, 0),
  'Expected a JSON object with at most 20 levels',
);
