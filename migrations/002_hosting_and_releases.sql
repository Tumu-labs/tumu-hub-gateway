-- 已有应用沿用去掉挂载前缀的资源布局，且不会自动公开原 env。
ALTER TABLE apps
  ADD COLUMN preserve_prefix boolean NOT NULL DEFAULT false,
  ADD COLUMN public_env jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(public_env) = 'object'),
  ADD COLUMN public_env_keys text[] NOT NULL DEFAULT '{}',
  ADD COLUMN locales jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(locales) = 'object'),
  ADD COLUMN micro_apps jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(micro_apps) = 'array'),
  ADD COLUMN proxy jsonb CHECK (jsonb_typeof(proxy) = 'object'),
  ADD COLUMN canary jsonb CHECK (jsonb_typeof(canary) = 'array'),
  ADD COLUMN internal_canary jsonb CHECK (jsonb_typeof(internal_canary) = 'object'),
  ADD COLUMN percent_canary jsonb CHECK (jsonb_typeof(percent_canary) = 'object'),
  ADD COLUMN backend_gray jsonb CHECK (jsonb_typeof(backend_gray) = 'object'),
  ADD COLUMN swimlane_gray jsonb CHECK (jsonb_typeof(swimlane_gray) = 'object'),
  ADD COLUMN app_type text,
  ADD COLUMN create_type text;

-- 兼容未指定版本、只追加历史的发布。保留旧记录和已有的按应用倒序索引。
ALTER TABLE app_releases
  ALTER COLUMN version DROP NOT NULL,
  ADD COLUMN metadata jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(metadata) = 'object');
