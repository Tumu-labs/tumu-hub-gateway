CREATE TABLE apps (
  app_id text PRIMARY KEY,
  name text NOT NULL,
  url text,
  version text,
  type text NOT NULL DEFAULT 'spa' CHECK (type IN ('spa', 'ssg')),
  env jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(env) = 'object'),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- 根路径用空字符串表示，host 和路径前缀的组合只能属于一个应用。
CREATE TABLE app_routes (
  host text NOT NULL,
  prefix text NOT NULL,
  app_id text NOT NULL REFERENCES apps ON DELETE CASCADE,
  PRIMARY KEY (host, prefix)
);

CREATE INDEX app_routes_app_id_idx ON app_routes (app_id);

CREATE TABLE app_releases (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  app_id text NOT NULL REFERENCES apps ON DELETE CASCADE,
  version text NOT NULL,
  commit_hash text NOT NULL,
  commit_msg text NOT NULL,
  publisher text NOT NULL,
  published_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE INDEX app_releases_recent_idx ON app_releases (app_id, id DESC);
