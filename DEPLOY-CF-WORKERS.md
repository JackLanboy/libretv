# 在 Cloudflare Workers 上部署

上游 2.24.3 是 Next.js 应用，服务端 API 路由声明 `runtime = 'nodejs'`、且依赖
`node:crypto` / `node:zlib` / `node:dns` / `node:net`。Cloudflare Workers 的
`nodejs_compat` 能覆盖其中绝大部分，因此本项目可以直接跑在 Workers 上，
不需要 Node VPS 或 Docker。

## 一次性准备

```bash
npm install
```

`@opennextjs/cloudflare` 对 Next.js 版本有硬性要求（`>=15.5.29 <16 || >=16.4.5`），
`package.json` 里已经钉到 `^15.5.29`。

## 密码怎么配

**这一步是必做的，没配密码站点会返回 503。**

密码是 Secret，只存在 Cloudflare 侧，不会进仓库、不会进构建产物、不会出现在任何
文档里。三选一：

```bash
# 方式一：CLI（推荐）
npx wrangler secret put PASSWORD      # 交互式输入，不回显、不进 shell history

# 方式二：Dashboard
# Worker → Settings → Variables and Secrets → Add → 类型选 Secret，名称 PASSWORD

# 方式三：Deploy to Cloudflare 按钮部署时，在 setup 页面填写
```

想换密码就再执行一次 `secret put`，覆盖即可，不用重新部署。

本地开发用 `.dev.vars`（已在 `.gitignore` 里）：

```bash
cp .dev.vars.example .dev.vars
# 编辑 .dev.vars，把 PASSWORD 改成你自己的
```

> **不要把密码写进 `wrangler.jsonc` 的 `vars`**。`vars` 会明文保存在仓库和部署配置里，
> 一旦推到公开仓库就等于公开了。`wrangler.jsonc` 里刻意没有任何 `PASSWORD` 声明。

## 本地预览

```bash
npm run cf:preview
```

等价于先 `opennextjs-cloudflare build` 再 `wrangler dev`。

## 部署

```bash
npx wrangler login      # 只需一次
npm run cf:deploy
```

或走 GitHub 集成：**Deploy to Cloudflare** 按钮会把仓库克隆到部署者自己的账号，
用 Workers Builds 构建（Build command `npm run cf:build`，
Deploy command `npm run deploy`），之后每次 push 自动重新部署。

`package.json` 里特意加了 `deploy` 脚本，就是为了让 Cloudflare 自动预填到部署命令里。
不要用默认的 `npx wrangler deploy`——它只上传 `.open-next/` 里已有的产物，
首次部署时该目录还不存在，会直接失败。

仓库里已带 `.github/workflows/deploy-worker.yml`，想用 GitHub Actions 部署的话，
在仓库 Secrets 里配 `CLOUDFLARE_API_TOKEN` 和 `CLOUDFLARE_ACCOUNT_ID` 即可；
没配时该 job 自动跳过，不影响 PR 的 CI。

## 绑定与环境变量

| 名称 | 类型 | 说明 |
| --- | --- | --- |
| `ASSETS` | Assets | 静态资源，`wrangler.jsonc` 里已声明 |
| `PASSWORD` | **Secret** | 站点密码门；必须配置，否则 503 |
| `PROXY_SECRET` | Secret（可选） | 会话签名密钥，不设则从 `PASSWORD` 派生 |
| `LIVE_ALLOW_PRIVATE` | 变量 | 设 `1` 时放行内网 IPTV 订阅与直播流 |
| `LIVE_SOURCES` | 变量 | 预置直播源，JSON 数组字符串 |

## 为跑通 Workers 做的代码改动

### `src/lib/ssrf.ts` —— undici 改成延迟加载

Workers 上**不能**把 undici 打进 worker bundle，会踩两个运行时限制：

1. undici@6 把 llhttp 的 HTTP 解析器编译成 WASM，运行时用
   `WebAssembly.compile()` 初始化；workerd 禁止动态编译 WASM：
   `CompileError: WebAssembly.compile(): Wasm code generation disallowed by embedder`。
2. 就算绕开 WASM，`buildConnector` 建连时要传 `ALPNProtocols`，workerd 未实现该选项：
   `ERR_OPTION_NOT_IMPLEMENTED The options.ALPNProtocols option is not implemented`。

所以顶部只保留 `import type`（编译期擦除），运行期用
`createRequire(import.meta.url)('undici')` 按需加载；Workers 上恒为 `null`，
连接级 SSRF 校验降级为「请求前应用层 DNS 复检 + 平台出网隔离」。

### `src/lib/ssrf.ts` —— DNS 复检必须打 skipCheck

workerd 的 `node:dns` 是**用 fetch 往 `https://cloudflare-dns.com/dns-query` 发 DoH
请求**实现的。而 `installFetchSSRFProtection()` 包装了全局 `fetch`，受保护作用域内
每次 fetch 都会调 `checkUpstreamAllowed` → `dns.lookup` → 又发一次 fetch →
再复检…… 无限递归直到 isolate 内存耗尽：

```
V8 fatal error; location = Reached heap limit
[wrangler:warn] The Workers runtime crashed unexpectedly and is being restarted (crash #1)
```

前端看到的只是 `Error: Network connection lost.`（HTTP 500），完全指不到真正原因。
定位方式是临时在包装器里打印每条出网 URL，会看到 `cloudflare-dns.com/dns-query`
反复出现。修法是 `isBlockedByDNS` 里把 lookup 包进 `skipCheck: true` 的作用域。

### `src/lib/ssrf.ts` —— 平台 fetch 必须以 globalThis 为 this

workerd 的全局 `fetch` 是宿主内建函数，`const f = globalThis.fetch; f(...)`
会抛 `TypeError: Illegal invocation: function called with incorrect this reference`。
统一走 `Reflect.apply(originalFetch, globalThis, [input, init])`。

### `src/lib/xmltv.ts` —— zlib 解压上限受 workerd 约束

workerd 的 `node:zlib` 对 `maxOutputLength` 有硬上界 134217728（128MB），
超过不是截断而是直接抛参数非法：

```
The value of "options.maxOutputLength" is out of range.
It must be >= 1 and <= 134217728. Received 268435456
```

表现为 `/api/live/epg` 一律 502「节目单地址请求失败」，看着像上游挂了。现已按运行时
分别取 128MB / 256MB。

## 已验证的链路

在 `wrangler dev`（workerd 4.171.1 / compatibility_date 2026-08-04）实测通过：

- 页面：`/`、`/live`、`/watch`、`/about`、`/manifest.webmanifest` 全 200，
  `/_next/static/**` 的 CSS/JS 正常返回（CSS 45KB、watch chunk 34KB）。
- 搜索：5 个源并发聚合，「流浪地球」16 条、失败源 0。
- 详情：`/api/detail` 拿到剧集列表 + 标题 + 封面 + 简介，m3u8 实测 200。
- 代理：`/api/proxy` 对 m3u8 清单（272KB）与二进制 TS 分片（370KB，
  同步字节 0x47）都正确透传。
- 直播：`/api/live/playlist`（iptv-org 中国列表 158 频道 / 28 分组）、
  `/api/live/stream`（含旧式 `[url]` 路径）、`/api/live/probe`
  （返回 `ok:true, status:206, level:segment, kbps:539`）。
- EPG：`/api/live/epg` 用 `epg.pw` 的中国节目单（解压 7.9MB / 700 频道）
  取到 CCTV-1 综合 38 条节目。
- 豆瓣：`/api/douban` 热门、`/api/hot-list` 的 `douban_movie_weekly` /
  `douban_tv_chinese` / `baidu_teleplay`、`/api/bangumi/calendar` 全部 200。
- 其他：`/api/quality` 探测出 608p、`/api/source/test` 返回 `ok:true, ms:1242`。

线上部署后同样回归过一遍：页面与 `/_next/static/**` 全 200，
未登录 API 401、错密码 401、正确密码下发 `ltv_session`，
搜索 / 详情 / 代理 / 直播 / 豆瓣 / 番剧全部正常。

## 关键发现：CF 出口 IP 会被部分源站封

这是 Workers 部署最需要注意的一点。Workers 的出网 IP 属于 Cloudflare
（实测 `2a06:98c0:3600::103` / `172.69.23.90`），**部分影视源站/CDN 对该段做
了限制**，表现为播放时 `/api/proxy` 直接 403，而同一 URL 从家宽直连是 200。

实测 10 个源（搜索 + 取首集走代理）：

| 源 | 搜索 | 播放 |
| --- | --- | --- |
| 如意资源 `cj.rycjapi.com` | 5 条 | 可播 |
| 量子资源 `cj.lziapi.com` | 7 条 | 可播 |
| 魔都资源 `www.mdzyapi.com` | 4 条 | 可播 |
| 非凡影视 `cj.ffzyapi.com` | 4 条 | 403 |
| 非凡资源 `ffzy5.tv` | 4 条 | 403 |
| 无尽资源 `api.wujinapi.me` | 5 条 | 403 |
| 暴风资源 `bfzyapi.com` | 7 条 | 404 |
| 极速资源 `jszyapi.com` | 5 条 | 500 |
| 卧龙资源 `collect.wolongzyw.com` | 0 条 | — |
| 天涯资源 `tyyszyapi.com` | 0 条 | — |

同一现象也出现在公开测试流上：mux / apple / unified-streaming 都 200，
akamai 的 `cph-p2p-msl.akamaized.net` 403。所以这不是本项目代码问题，而是
CDN 对云厂商 IP 段的策略差异。

取舍：**默认源列表里优先放已验证可播的源**（如意/量子/魔都）。某个源在
Workers 上播不了时，用一台 VPS 反向代理转发该源即可，不必改本站代码。

## 自定义域名

Dashboard 里 **Worker → Settings → Domains & Routes → Add → Custom domain**。

若域名下已有橙云（Proxied）的 A/CNAME 记录，Custom domain 会报
`100117 Hostname already has externally managed DNS records`，此时改用 Zone 级 Route：

```
你的域名 → Workers Routes → Add route
Route: example.com/*
Worker: 你的实例
```

Route 方式不改 DNS、无需清空原有记录，橙云代理直接生效。

## 已知限制

- `/api/publish`（发布源列表到 paste.rs / 0x.st）当前不可用：这两个公开粘贴服务
  自身已失效（paste.rs 对合法 POST 返回 400 的 HTML、0x.st 503），与本项目无关。
- Workers 单次请求 CPU 时间有限，聚合搜索在源站很慢时依赖上游自带的
  8s 超时与 `SEARCH_MAX_PAGES` 截断；把源数量控制在 10 个以内。
- `caches` / KV 增量缓存未启用（`open-next.config.ts` 里留空），服务端无状态。
- `HTTPS_PROXY` / `HTTP_PROXY` 在 Workers 上无效——workerd 没有 Node socket/agent，
  出网只走平台 `fetch`。上游文档里「服务端 403 就配出网代理」的解法在此不适用。
- 源站对 CF 出口 IP 的封禁见上一节，属于外部策略，无法在代码层规避。
