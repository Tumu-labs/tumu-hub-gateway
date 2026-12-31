# 托管、灰度与代理接入

先按 [README](../README.md) 初始化数据库，设置 `ADMIN_TOKEN`、`ASSET_ORIGINS` 和所需的代理源站。本文的 JSON 示例可作为 `POST /gw-api/apps/:appId` 或 `PATCH /gw-api/apps/:appId` 的请求体，统一使用 Bearer 鉴权。修改数据库中的应用配置即时生效，修改环境变量需重启进程。

## 页面初始化

假设 `ASSET_ORIGINS=https://assets.example.com`，创建一个位于 `/docs` 的应用：

```json
{
  "name": "文档站",
  "domain": "hub.example.com/docs",
  "url": "https://assets.example.com/web",
  "type": "spa",
  "preservePrefix": true,
  "version": "v2",
  "env": { "ENV": "production", "FEATURE_A": true },
  "publicEnvKeys": ["ENV", "FEATURE_A"],
  "publicEnv": { "API_URL": "/api" },
  "locales": { "zh-CN": { "title": "帮助" } },
  "microApps": [
    {
      "appId": "search",
      "baseroute": "/docs/search",
      "url": "https://assets.example.com/search",
      "version": 7,
      "iframe": true,
      "destroy": false,
      "locales": { "zh-CN": { "title": "搜索" } },
      "config": { "compact": true }
    }
  ]
}
```

入口 HTML 可以保留 `<script>window.YD = {};</script>`。网关替换内联脚本里顶层 `window.YD = ...` 的右侧，保留脚本属性、其他语句和原页面结构。没有初始化语句但配置了公开值、语言包或微应用时，网关会补充初始化脚本。使用严格 CSP 的站点应预留符合其策略的脚本，并验证改写后的策略允许执行。

`window.YD` 按以下顺序合并，后面的同名值优先：

1. `publicEnvKeys` 从应用私有 `env` 选出的键。默认不公开任何键，且禁止选取 `ERROR_WEB_HOOK` 等保留键。
2. `publicEnv` 和 `locales`，都以顶层字段合并。
3. 实际选中的 `version` 和 `MICRO_APPS`。子应用的 `name` 取 `appId`，`url` 拼接为 `https://assets.example.com/search/7/index.html`。仅输出加载需要的配置，不下发子应用的提交人和提交信息。

**公开配置、语言包和微应用的 `config` 都可由浏览器读取。** 不要把密钥写进这些字段。`PATCH` 对传入的对象和数组做整体替换。例如，清空微应用传 `{"microApps":[]}`。

## 资源布局与缓存

| 浏览器路径         | 类型 | `preservePrefix: true`          | `preservePrefix: false`    |
| ------------------ | ---- | ------------------------------- | -------------------------- |
| `/docs/intro`      | SPA  | `/web/v2/index.html`            | `/web/v2/index.html`       |
| `/docs/intro`      | SSG  | `/web/v2/docs/intro/index.html` | `/web/v2/intro/index.html` |
| `/docs/intro.html` | SSG  | `/web/v2/docs/intro.html`       | `/web/v2/intro.html`       |
| `/docs/main.js`    | 两者 | `/web/v2/docs/main.js`          | `/web/v2/main.js`          |

`type` 取 `spa` 或 `ssg`。创建时也接受旧字段 `appType`、`createType`（`create` / `exist`），其中 `appType: "ssg"` 可推断 SSG，其他值默认 SPA。`preservePrefix` 显式配置优先。构建工具的资源公共路径需包含挂载前缀。

- `CDN_ORIGIN` 只替换 HTML 回源的协议、主机和端口；也兼容旧 `CND_DOMAIN` 主机名，使用 HTTPS。相对 favicon 按原站点页面所在的版本目录补全。静态文件支持 HEAD、条件请求、Range 和 MIME 类型推断。
- 网关按应用、配置修订、选中版本的资源 URL 和公开设置缓存改写后的 HTML。每进程最多 50 项、50 MiB，`HTML_CACHE_TTL_MS` 默认 `60000`，设 `0` 可关闭。配置更新、发布和回滚都会使旧缓存失效；仅追加历史保持缓存。
- 源站的 `no-store`、`no-cache`、`private`、`Set-Cookie`、带 nonce 的 CSP 和非压缩相关的 `Vary` 会阻止共享缓存。HTML 的 ETag 和 Content-Length 按改写后内容生成。源 HTML 解压后上限 4 MiB，输出上限 8 MiB。
- 静态源站必须在 `ASSET_ORIGINS` 内，且只能提供可信产物。网关不向静态源站转发业务鉴权、Cookie 或查询参数，也不转发其 `Set-Cookie`。回源重定向返回 `502`。

## 版本选择

`GET /app-api/info` 使用 `baseurl` 或 `base-url` 请求头指定应用路径，返回 `{name, id, version}`。默认使用 `Host`。只有可信入口会覆盖 `Domain` 或 `X-Real-IP` 时，才可分别开启 `TRUST_DOMAIN_HEADER` 或 `TRUST_REAL_IP_HEADER`。

页面和应用信息按以下顺序选版。规则未配置、未命中或依赖不可用时，继续下一项：

1. **页面 Lane 覆盖**：配置 `LANE_API_URL` 后，HTML 请求的 `X-XYBOT-Gray` 或 `Lane` 可按泳道名及应用 ID 选择版本。可使用 `LANE_API_TOKEN` 设置服务端 Bearer 令牌。应用信息和静态文件不使用这一覆盖。
2. **显式版本**：`Version: v2`。默认开启，版本必须是安全的单个路径段。若不允许客户端访问其他已上传的版本，请设 `ALLOW_VERSION_HEADER=false`，并限制源站的直接访问。
3. **泳道路由**：`swimlaneGray.enabled` 和 `SWIMLANE_GATEWAY_API_URL` 同时配置时，请求 `POST /inner/gateway/routing/resolve`。仅传入应用 ID 及用户、组织和租户 ID，优先使用 `grayMetadata.grayVersion`，其次为 `swimlaneMetadata.version`。
4. **后端特性规则**：`backendGray.enabled` 和 `BACKEND_GRAY_API_BASE_URL` 同时配置时，按 `featureKey` 请求 `GET /middleware/grayFeatureRoute/findFeatureRuleConfig`。按时间范围、黑名单、全局开关、白名单和用户或组织百分比判断。规则按需读取，缓存 10 秒。
5. **用户和企业**：Cookie 同时有 `uuid` 和 `enterpriseUuid` 时，在对应企业里优先查找个人版本。
6. **内网**：开启 `internalCanary.enabled` 后，将客户端 IP 与 `INTERNAL_GRAY_IPS` 中逗号分隔的 IP 逐一匹配。默认使用直连客户端地址。
7. **百分比**：首次随机分桶，使用 `gray_hash_<appId>` Cookie 保存版本和桶号 30 天。更改百分比会复用原桶号，更改灰度版本时重新分桶。
8. 应用当前发布版本。

静态文件只使用显式版本或当前发布版本。灰度构建建议使用带版本号或内容哈希的不可变资源地址，确保页面引用的脚本与页面版本一致。选版规则用于流量分配，业务权限需由后端验证。

```json
{
  "swimlaneGray": { "enabled": true },
  "backendGray": {
    "enabled": true,
    "featureKey": "portal",
    "version": "v4",
    "blackListVersion": "v2"
  },
  "canary": [
    { "enterpriseUuid": "org-1", "version": "v3", "users": [{ "uuid": "user-1", "version": "v4" }] }
  ],
  "internalCanary": { "enabled": true, "version": "v3" },
  "percentCanary": { "percentage": 10, "version": "v3" }
}
```

向 `PATCH` 传 `{"percentCanary":null}` 等可删除对应规则。远程选版请求最多等待 3 秒，受更短的 `UPSTREAM_TIMEOUT_MS` 限制，不跟随重定向。

## API 与应用代理

业务代理保留 HTTP 方法、查询参数、请求体、Cookie、Authorization、响应状态和多个 `Set-Cookie`，重写上游 Host，过滤逐跳头和客户端伪造的转发头。SSE、下载和上传按流转发。代理不跟随业务重定向，客户端会收到原始状态和 Location。

| 请求                             | 配置               | 约定                                                    |
| -------------------------------- | ------------------ | ------------------------------------------------------- |
| `/api`、`/api/*`、`/oauth/token` | `API_ORIGIN`       | 原路径转发                                              |
| `/ai-chatbot` 及子路径           | `CHATBOT_ORIGIN`   | 保留前缀                                                |
| `/ai-infra-api` 及子路径         | `AI_INFRA_ORIGIN`  | 保留前缀                                                |
| `/socket.io` 及子路径            | `SOCKET_IO_ORIGIN` | HTTP 轮询和 WebSocket 升级，留空时使用 `CHATBOT_ORIGIN` |
| `/exchange/sso/token`            | `SSO_ORIGIN`       | 转发到已有 SSO 服务的同路径，由该服务提供中转页         |

未配置对应上游时返回 `503`。兼容旧开关 `DISABLE_PROXY=true`，只关闭 Socket.IO 轮询和升级。`/share/share`、`/client/appstore/detail` 会跳转到 `/embed/application/detail`，保留查询参数并分别设置 `container=browser`、`container=modal`。`/report-api` 和 `/metrics` 预留给独立服务，当前返回 `404`。

### 应用级代理

将 `https://backend.example.com` 加入 `PROXY_ORIGINS` 后，可更新应用：

```json
{
  "proxy": {
    "target": "https://backend.example.com/base",
    "changeOrigin": true,
    "stripPrefix": true
  }
}
```

挂载点为 `/docs` 时，访问 `/docs/help?q=1` 会转发到 `/base/help?q=1`。默认 `stripPrefix: false`，即转发到 `/base/docs/help?q=1`。代理始终使用目标 Host，并验证 TLS 证书。应用可以只配置 `proxy`；同时具备静态源站和当前版本时，静态文件的 GET/HEAD 仍走静态源站。管理、健康检查和全局代理路由优先。

### 跨域与业务告警

- `CORS_ORIGINS` 允许为公开路由配置跨域来源列表或 `*`，不包含管理接口。留空时网关不额外授权跨域访问。启用后网关不授予跨域携带凭据的权限。
- `API_ALERT_ORIGINS` 和应用私有 `env.ERROR_WEB_HOOK` 同时配置后，`/api` 的 HTTP 200 小型 JSON 响应可触发飞书文本告警。仅检查不超过 64 KiB 的 JSON，跳过正常响应。告警包含应用名、错误码、方法、路径和追踪 ID，不附加查询参数、原始正文或用户凭据。告警失败不影响业务响应。
