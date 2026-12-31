# Tumu Hub Gateway

基于 Hono 5、Node.js 24、Drizzle ORM 和 PostgreSQL 的前端网关。支持 Neon HTTP 和普通 PostgreSQL。应用配置、域名映射和发布历史都保存在 PostgreSQL 中，无需 Nacos。每次匹配应用时直接查库，配置提交后各实例在下一次请求中即可读到新值。

## 本地启动

需要 Node.js ≥ 24.12 和 pnpm 12。自带的 Compose 文件仅启动本地开发用的 PostgreSQL 19，也可以直接使用已有的 PostgreSQL 数据库。

```sh
pnpm install --frozen-lockfile
cp .env.example .env
openssl rand -hex 32
```

将生成的令牌填入 `.env` 的 `ADMIN_TOKEN`，然后执行：

```sh
docker compose up -d --wait postgres
pnpm db:migrate
pnpm dev
```

`curl http://127.0.0.1:3000/health` 应返回 `{"status":"healthy","initialized":true,"configCount":0}`。空库完成迁移后即可接入应用；数据库不可用或尚未建表时返回 `503`。

### 使用 Neon

使用 Neon 时可以跳过本地 PostgreSQL 容器。在 Neon 控制台选择同一分支和数据库，将以下两个连接串一起写入 `.env.local` 或部署环境的密钥配置：

- `DATABASE_URL`：启用连接池的地址，主机名含 `-pooler`。网关对 `*.neon.tech` 使用 `@neondatabase/serverless` 和 Drizzle 的 `neon-http` 驱动，其他主机使用 Drizzle 的 `node-postgres` 驱动。
- `DATABASE_URL_UNPOOLED`：关闭连接池后的直连地址。运行 `pnpm db:migrate` 时通过 `pg` 直连，以便在同一事务内加锁、执行 SQL 并记录迁移。未设置时使用 `DATABASE_URL`。

执行 `pnpm db:migrate`，再运行 `pnpm dev`。环境变量优先级为进程环境、`.env.local`、`.env`。在高优先级位置设置 `DATABASE_URL` 后，低优先级文件中的 `DATABASE_URL_UNPOOLED` 不会生效。仅迁移进程需要直连地址；不要把数据库凭据放入前端配置、源码或镜像。

应用和路由一起写入，域名冲突会回滚整次修改。Neon HTTP 使用批量事务；普通 PostgreSQL 使用连接池事务。切换版本和插入发布记录在一条 SQL 中完成。

### 注册应用并发布版本

在另一个终端执行。这里用 `Host` 模拟应用域名，无需修改本机 DNS。

```sh
BASE=http://127.0.0.1:3000
TOKEN=$(sed -n 's/^ADMIN_TOKEN=//p' .env)

curl "$BASE/gw-api/apps/docs" -H "Authorization: Bearer $TOKEN" \
  --json '{"name":"文档站","domain":"hub.test/docs"}'

curl "$BASE/gw-api/apps/publish/docs" -H "Authorization: Bearer $TOKEN" \
  --json '{"version":"1.0.0","publisher":"local","commit":"abc123","commitMsg":"首次发布"}'

curl "$BASE/app-api/info" -H 'Host: hub.test' -H 'Base-Url: /docs/intro'
# {"name":"文档站","id":"docs","version":"1.0.0"}
```

发布接口只切换版本并记录历史。前端构建产物需提前上传至静态源站。上面的例子只注册路由和版本，配置 `url` 后才会提供页面。

## 配置

| 变量                    | 作用                                                                     |
| ----------------------- | ------------------------------------------------------------------------ |
| `DATABASE_URL`          | 运行时必填。Neon 使用连接池地址，本地示例连接 `127.0.0.1:5433`。         |
| `DATABASE_URL_UNPOOLED` | 迁移专用的直连地址。普通 PostgreSQL 可留空。                             |
| `PORT`                  | 网关监听端口，默认 `3000`。                                              |
| `ADMIN_TOKEN`           | 管理接口的 Bearer 令牌，24–256 字符。留空时 `/gw-api` 返回 `503`。       |
| `API_ORIGIN`            | 业务 API 源站，如 `https://api.example.com`。留空时 API 转发返回 `503`。 |
| `ASSET_ORIGINS`         | 允许托管的静态源站，多个用英文逗号分隔。留空时禁止配置和访问静态源站。   |
| `UPSTREAM_TIMEOUT_MS`   | 上游请求超时，默认 `15000` 毫秒。                                        |
| `TEST_DATABASE_URL`     | 独立测试库的直连地址，需有创建 schema 的权限。                           |

源站使用 `http(s)://主机[:端口]` 格式，修改环境变量后重启进程。Compose 将数据库绑定在本机回环地址，若设置 `POSTGRES_PORT`，需同步修改两个连接串。线上请使用独立的数据库凭据和管理令牌。

### 托管前端

例如将 `ASSET_ORIGINS` 设为 `https://cdn.example.com` 并重启，再更新应用：

```sh
curl -X PATCH "$BASE/gw-api/apps/docs" -H "Authorization: Bearer $TOKEN" \
  --json '{"url":"https://cdn.example.com/site","type":"spa"}'
```

网关按 `Host` 和最长完整路径前缀匹配应用。`hub.test/docs` 可以与 `hub.test` 并存，`/docs-old` 只匹配后者。`domain` 可以是以英文逗号分隔的多个地址，最多 16 个。挂载到子路径时，前端构建的资源公共路径也要包含该前缀。

| 访问路径             | 类型          | 实际请求的源站路径             |
| -------------------- | ------------- | ------------------------------ |
| `/docs/intro`        | `spa`（默认） | `/site/1.0.0/index.html`       |
| `/docs/intro`        | `ssg`         | `/site/1.0.0/intro/index.html` |
| `/docs/img/logo.png` | 两者          | `/site/1.0.0/img/logo.png`     |

只对静态资源源站发起 GET/HEAD 请求。网关会移除挂载前缀，隔离 Cookie、授权头和查询参数，并拒绝源站重定向。应用未匹配返回 `404`，缺少 `url`、版本或源站授权时返回 `503`。

### 路由

`/gw-api` 下的所有接口都需要 `Authorization: Bearer <ADMIN_TOKEN>`。写请求使用 `application/json`，请求体上限 64 KiB。管理接口响应格式为 `{code, success, data, message}`；应用 ID 或域名路径冲突返回 `409`，整次修改回滚。

| 方法   | 路径                                        | 说明                                                                          |
| ------ | ------------------------------------------- | ----------------------------------------------------------------------------- |
| GET    | `/gw-api/apps`                              | 应用数组                                                                      |
| GET    | `/gw-api/apps/list`、`/gw-api/platform`     | 分别以应用 ID、域名及路径为键的配置                                           |
| GET    | `/gw-api/apps/:appId`、`/gw-api/app/:appId` | 查询单个应用                                                                  |
| GET    | `/gw-api/apps/domain/:domain`               | 按域名匹配，含路径时将 `/` 编码为 `%2F`                                       |
| POST   | `/gw-api/apps/:appId`                       | 必填 `name`、`domain`；可选 `url`、`type`、`env`、初始 `version`              |
| PATCH  | `/gw-api/apps/:appId`                       | 更新 `name`、`domain`、`url`、`type`、`env`。传 `url: null` 停止托管。        |
| DELETE | `/gw-api/apps/:appId`                       | 同时删除关联路由及发布历史                                                    |
| POST   | `/gw-api/apps/publish/:appId`               | 必填 `version`；可选 `publisher`、`commit`、`commitMsg`。重发旧版本即可回滚。 |
| GET    | `/gw-api/apps/publishList/:appId`           | 最近 50 条发布记录，最新在前                                                  |

`appId` 以字母或数字开头，允许 `.`、`_`、`-`，最长 100 字符，`list` 为保留字。创建后通过发布接口切换版本。`env` 是仅管理端可读的字符串键值对，更新时整体替换。业务接口与前端页面不返回该字段。

- `GET /app-api/info`：根据 `Host` 和可选的 `Base-Url` / `baseurl` 请求头查找应用。未匹配返回 `{}`。
- `/api`、`/api/*`、`/oauth/token`：透传到 `API_ORIGIN`，保留业务凭据、方法、路径、查询、请求体和响应状态。上游连接失败返回 `502`，等待响应超时返回 `504`。
- `GET /health`、管理接口、应用信息和业务 API 优先于页面托管。响应携带 `X-Trace-ID`。

## 项目结构

```text
src/
  server.ts          启动和关闭 HTTP 服务、释放数据库资源
  app.ts             组装 Hono 中间件和路由，可注入不同的应用仓储
  config.ts          环境变量校验
  errors.ts          可向调用方展示的业务错误
  db.ts              加载运行环境，导出 Drizzle 数据库实例
  db/                驱动选择、表映射、连接池、事务和迁移执行器
  http/              JSON 校验、统一错误响应和上游请求转发
  modules/
    apps/            应用配置、域名匹配、版本发布与历史
    hosting/         应用信息、SPA 和 SSG 静态资源托管
    api-proxy/       业务 API 与 OAuth 代理
    health/          健康检查
migrations/          按编号执行的 SQL 文件
test/
  unit/              配置、业务规则和路径处理
  http/              路由、鉴权和本地上下游转发
  integration/       真实 PostgreSQL 上的迁移、事务和跨实例行为
  helpers/           隔离测试环境、模拟仓储和临时 HTTP 服务
```

`apps` 模块中，`routes.ts` 解析 HTTP 请求，`schema.ts` 定义输入规则，`service.ts` 处理业务逻辑。`model.ts` 定义数据类型和仓储接口，`repository.ts` 实现 PostgreSQL 查询。新增接口时可直接用模拟仓储测试路由；涉及 SQL 的改动还需添加集成测试。页面托管使用通配路由，在 `app.ts` 中最后注册。

## 测试和构建

```sh
pnpm check       # Prettier、Oxlint、类型检查、单元和 HTTP 测试
pnpm test:db     # 在 TEST_DATABASE_URL 下创建独立临时 schema，结束后删除
pnpm build
pnpm start
```

GitHub Actions 在提交到 `main` 和打开或更新拉取请求时执行 `pnpm check`、PostgreSQL 19 集成测试和构建。Neon HTTP 的请求和错误处理通过模拟网络测试，不需要 CI 密钥。`pnpm test:db` 只使用 `TEST_DATABASE_URL`，请使用独立测试库。填入 Neon 直连地址时，建表和清理走 `pg`，业务查询走 Neon HTTP，查询显式限定到每个用例的临时 schema。

迁移脚本按文件名顺序执行 `migrations/` 中未应用的 SQL，使用事务和数据库锁防止重复执行。修改表结构时新增编号文件并更新 `src/db/schema.ts`，部署前单独执行迁移。

```sh
docker build -t tumu-hub-gateway .
docker run --rm --env-file .env.deploy tumu-hub-gateway node dist/db/migrate.js
docker run --rm --env-file .env.deploy -p 3000:3000 tumu-hub-gateway
```

`.env.deploy` 中的数据库和源站地址需能从容器内部访问。镜像默认以 `node` 用户运行，环境文件在启动时传入。
