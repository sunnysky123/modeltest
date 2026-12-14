# modeltest

OpenAI 兼容接口的**模型查询与对话**工具，部署在阿里云 **ESA（Edge Security Acceleration）函数和 Pages**。
前端是零构建的原生 ES 模块，后端是一个 ESA 边缘函数，前后端完全分离，全部依赖都由平台自带（不引入任何第三方库）。

## 项目结构

```
├─ esa.jsonc                  # ESA Pages 配置(函数入口 + 静态资源目录)
├─ functions/
│  └─ api.js                  # ESA 边缘函数:POST /api/models、POST /api/chat
├─ public/                    # 静态资源(原样上传,无需构建)
│  ├─ index.html              # 页面骨架
│  ├─ style.css               # 设计令牌 + 全局样式(亮色 / 暗色)
│  ├─ favicon.svg
│  └─ js/
│     ├─ app.js               # 页面交互:查询、选择模型、对话
│     ├─ api.js               # 前端请求层:同源调用 /api/*
│     ├─ stream.js            # SSE / JSON 响应解析(Responses、Messages、Chat)
│     ├─ models.js            # 模型字段归一(上下文、最大输出、图片输入)
│     ├─ theme.js             # 主题切换(默认跟随系统)
│     └─ clipboard.js         # 复制兜底实现
├─ tools/
│  ├─ dev-server.js           # 本地预览:拼装 public/ + 边缘函数(仅用 Node 内置模块)
│  ├─ mock-upstream.js        # 本地联调用的 OpenAI 兼容上游(mock)
│  ├─ test-client.js          # 前端模块单元测试(解析 SSE、模型字段、地址规范化)
│  └─ test-backend.js         # 边缘函数测试(转发、流式、防滥用、脱敏)
└─ package.json
```

## 前后端分离

| 层 | 职责 | 产物 |
| --- | --- | --- |
| 前端 `public/` | 只做 UI 与同源 `fetch("/api/...")`，不含任何密钥 | 静态资源，直接托管 |
| 后端 `functions/api.js` | 校验入参、转发到用户填写的 OpenAI 兼容地址、回传结果 | 边缘函数 |

- 浏览器不再直接连接第三方接口，密钥只存在于本次请求的内存中，不写日志、不落盘。
- `public/` 里的文件不经过打包，`esa.jsonc` 把 `./public` 直接作为静态资源目录，因此**不需要构建步骤**。

## 接口

两个接口都只接受 `POST` + `application/json`。

### `POST /api/models`

```json
{ "url": "https://api.example.com/v1", "key": "sk-...", "protocol": "responses" }
```

- `protocol` 必填，只能是 `chat/completions`、`responses` 或 `messages`（Anthropic 风格，使用 `x-api-key`）；缺失或取值非法一律返回 `400`，不做任何默认补全。
- 自动补全 `/v1/models`；返回上游原始 JSON（前端读取 `data[].id`）。

### `POST /api/chat`

```json
{
  "url": "https://api.example.com/v1",
  "key": "sk-...",
  "protocol": "chat/completions",
  "model": "gpt-4o-mini",
  "messages": [{ "role": "user", "content": "你好" }],
  "stream": true
}
```

- `protocol`：`chat/completions` → `/v1/chat/completions`（前端默认项），`responses` → `/v1/responses`，`messages` → `/v1/messages`（自动补 `max_tokens`）。与 `/api/models` 相同，缺失即 `400`。
- `stream: true` 且上游返回 `text/event-stream` 时，边缘函数把数据流原样透传给浏览器。

## 公网防护

原 Node.js 版本是仅监听 `127.0.0.1` 的个人工具，放到公网后必须防滥用，边缘函数内置了以下限制：

- **默认仅允许 HTTPS（443 端口）**；`http://` 地址一律拒绝，需用环境变量 `ALLOW_HTTP` 显式开启（本机 mock 上游是 `http://`）。禁止用户名密码，HTTPS 只能走 443、HTTP（若开启）只能走 80。
- 端口白名单与域名白名单都可用环境变量覆盖（`ALLOWED_PORTS` / `ALLOWED_HOSTS`），缺省见下表。
- 禁止**回环、私网、链路本地、保留地址**与内网域名（`localhost`、`.local`、`.internal` 等），并识别 `127.1`、`2130706433`、`0x7f000001` 等 IPv4 变形写法 —— 防止被当作 SSRF 跳板。
- 上游请求 `redirect: "manual"`，不跟随 3xx，避免被重定向进内网。
- 只允许请求 `/models`、`/responses`、`/messages`、`/chat/completions` 端点。
- 请求体上限 16 KB（查询）/ 1 MB（对话）；上游响应上限 4 MB；超时 28 s / 100 s。
- 上游错误信息中会把密钥替换为 `[已隐藏]`。

## 环境变量与函数签名（重要）

ESA 边缘函数的入口签名与 Cloudflare Workers **不同，读写环境变量时不要照搬 Cloudflare 的示例**：

```js
// ✅ 阿里云 ESA
export default {
  async fetch(request, ctx, env) {
    const hosts = env.ALLOWED_HOSTS // 环境变量在第三个参数
  },
}

// ❌ Cloudflare Workers(参数顺序不同,照搬会拿不到 env)
export default {
  async fetch(request, env, ctx) {},
}
```

- ESA: `fetch(request, ctx, env)`
- Cloudflare: `fetch(request, env, ctx)`

本项目的配置在 `functions/api.js` 里由 `readOptions(env)` 每个请求解析一次，避免跨请求共享可变状态；布尔开关用 `envFlag()`、列表用 `envList()` / `parseAllowedPorts()` 归一化，`ctx` 暂未使用。所有可配置项见下一节。

### 在 ESA 控制台配置

函数和 Pages → 选择项目 → **设置 / 环境变量**（构建与运行时环境变量），新增下面任意项；不配置即使用默认值：

| 变量名 | 默认值 | 示例 | 说明 |
| --- | --- | --- | --- |
| `ALLOWED_HOSTS` | 空（不限域名） | `api.jina.ai,*.openai.com` | 逗号（或空白）分隔的域名白名单，支持精确域名与 `*.example.com` 通配子域（通配不含裸域） |
| `ALLOWED_PORTS` | `https:443,http:80` | `https:443,https:8443` | 逗号分隔的端口白名单，格式 `协议:端口` 或纯端口（同时适用于 http/https）；非法条目会被忽略 |
| `ALLOW_HTTP` | 关闭 | `1` | 设为 `1` / `true` / `yes` / `on` 才允许 `http://`（默认仅 HTTPS） |
| `ALLOW_PRIVATE_HOSTS` | 关闭 | `1` | 设为 `1` / `true` / `yes` / `on` 可放开内网、回环地址与 IP 直连限制 |
| `ALLOW_ANY_PORT` | 关闭 | `1` | 设为 `1` / `true` / `yes` / `on` 可完全跳过端口白名单 |

布尔开关都按**白名单取值**解析：只有 `1` / `true` / `yes` / `on`（不区分大小写）算开启，未设置、空串、`0` / `false` / `no` / `off` 或任意其它值一律按**关闭**处理；`ALLOWED_HOSTS` / `ALLOWED_PORTS` 未设置或为空串时回退到默认值，因此缺省始终是最严格的公网策略。

修改环境变量后需要重新部署（`esa-cli commit && esa-cli deploy`，或在控制台重新构建）才会生效。

> 默认（不配置任何环境变量）时**仅允许 HTTPS / 443**、禁止回环/私网地址、禁止 IP 直连、不限域名，这与公网部署的推荐状态一致。开放 `ALLOW_PRIVATE_HOSTS` 会让公网用户能借边缘节点访问内网资源，开放 `ALLOW_HTTP` 会让密钥经明文 HTTP 传输，都存在安全风险，务必只在私有化、可信场景下开启。

## 本地开发

```sh
npm run dev     # http://127.0.0.1:8787, 同源托管 public/ 并挂载边缘函数
npm test        # 前端解析逻辑 + 边缘函数(自动起 mock 上游,无需联网)
```

`tools/dev-server.js` 用 Node.js 内置的 `http` / `Request` / `Response` / `Readable.fromWeb` 复刻 ESA 的运行方式：
静态资源优先命中，未命中的 `/api/*` 交给 `functions/api.js`（SSE 直接透传），因此本地行为与线上一致，且同样不需要安装依赖。

想在本机连本机的模型服务联调时，用 `MODELTEST_ALLOW_PRIVATE=1 npm run dev` 启动：
dev-server 会在调用 `api.fetch(request, ctx, env)` 时把 `ALLOW_PRIVATE_HOSTS` / `ALLOW_ANY_PORT` / `ALLOW_HTTP` 注入到 `env`，
等价于在 ESA 控制台配置这些变量，源码里不再有任何“临时改 true”的硬编码开关。
其余同名环境变量（`ALLOWED_HOSTS`、`ALLOWED_PORTS` 等）也会原样透传给边缘函数，便于本地验证白名单。

`npm run mock` 会启动一个 OpenAI 兼容的模拟上游（端口 9911，密钥需包含 `sk-test`），
填 `http://127.0.0.1:9911` 即可完整走通查询、选择模型、流式对话（需要 `ALLOW_HTTP`，`MODELTEST_ALLOW_PRIVATE=1` 已包含）。该文件仅用于测试，不参与部署。

## 部署到 ESA

### 控制台方式

1. 把本目录推送到 GitHub / Gitee 仓库。
2. 进入阿里云 ESA 控制台 → 函数和 Pages → 新建 Pages 项目 → 连接仓库与分支。
3. 构建配置留空即可（仓库内的 `esa.jsonc` 优先级更高，会覆盖控制台设置）。
4. 部署完成后访问分配的域名。

### CLI 方式

```sh
npm install esa-cli -g
esa-cli login
esa-cli dev        # 本地调试(可选)
esa-cli commit
esa-cli deploy
```

### esa.jsonc

```jsonc
{
  "name": "modeltest",
  "entry": "./functions/api.js",
  "installCommand": "",
  "buildCommand": "",
  "assets": { "directory": "./public" }
}
```

官方文档：

- https://help.aliyun.com/zh/edge-security-acceleration/esa/user-guide/build-pages
- https://help.aliyun.com/zh/edge-security-acceleration/esa/user-guide/api-documentation/

## 使用说明

1. 填写 API 地址（如 `https://api.example.com/v1`，会自动补全 `/v1/models`；默认仅接受 HTTPS）与密钥，点击「获取模型列表」。
2. 从下拉框选择模型，可按 ID 搜索；卡片会显示上下文大小、最大输出与是否支持图片输入（上游未提供时显示"接口未提供"）。
3. 选择对话端点与是否流式输出，输入消息后回车发送；`Shift + Enter` 换行。
4. 对话过程中可随时「清空对话」，失败时会回滚本轮消息并把内容放回输入框。