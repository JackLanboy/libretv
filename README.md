# LibreTV Workers

**把影视聚合站跑在 Cloudflare Workers 上：不买服务器、不用 Docker、不碰 VPS，一个按钮部署到 Cloudflare 全球网络。**

> 这是本仓库自己的部署形态。上游 [LibreSpark/LibreTV](https://github.com/LibreSpark/LibreTV) 从 v2.24 起是纯 Next.js 应用，官方只给 Docker / 预构建包；本仓库把同一套应用适配到了 Workers 运行时，并按 Workers 的实际情况重做了部署入口与文档。

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/xinerqu/libretv-workers)

---

## 为什么用 Workers 版

| | 本仓库（Workers） | 上游官方（Docker） |
| --- | --- | --- |
| 需要服务器 | 不需要 | 需要一台 VPS / NAS |
| 部署方式 | GitHub 一键部署 / `wrangler deploy` | 拉镜像、配 compose、开端口 |
| 成本 | 免费额度内 0 元 | 服务器 + 带宽 |
| 运维 | 无（无需管进程、证书、重启） | 要管容器、反向代理、HTTPS |
| 自定义域名 | Cloudflare 托管域直接绑 | 自己配 Nginx / Caddy |
| 冷启动 | 约 20 ms | 无（常驻） |
| 出网 IP | Cloudflare 出口（**部分源站会拒**，见下） | 你的服务器 IP |

取舍很明确：**要省事选 Workers，要最大源站兼容性选 Docker。**两者跑的是同一套代码。

## 一键部署

1. 点上面的 **Deploy to Cloudflare** 按钮。
2. Cloudflare 会把本仓库克隆到你自己的 GitHub 账号，生成一个属于你的仓库。
3. 在部署配置页填 **`PASSWORD`**——这是站点访问密码，只有你自己知道，别用示例值。
4. 点部署。Cloudflare 会从 `package.json` 里自动预填：
   - Build command：`npm run cf:build`
   - Deploy command：`npm run deploy`

   两个都可以直接接受。`cf:build` 跑 OpenNext 构建，`deploy` 先构建再 `wrangler deploy`。
5. 完成后拿到 `https://<你的worker名>.<你的子域>.workers.dev`，直接访问。

> **`PASSWORD` 留空视为「未配置」**：站点会返回 503 并提示管理员配置密码。这是预期行为，不是部署失败。
>
> 注意部署命令别用默认的 `npx wrangler deploy`：它只上传 `.open-next/` 里已有的产物，
> 第一次部署时那个目录还不存在。`npm run deploy` 会自动先构建。

### 部署后改密码

密码是 Secret，不进仓库、不进构建产物：

```bash
npx wrangler secret put PASSWORD     # 交互式输入新密码
```

或在 Dashboard：**Worker → Settings → Variables and Secrets → 编辑 `PASSWORD`**。改完立即生效，无需重新部署。

### 绑自己的域名

Dashboard：**Worker → Settings → Domains & Routes → Add → Custom domain**。

如果域名下有橙云（Proxied）记录导致 Custom domain 加不上，改用 Zone 级 Route：
**你的域名 → Workers Routes → Add route**，pattern 填 `example.com/*`，Worker 选你的实例。Route 方式不用改 DNS，原有记录直接生效。

## 特性

- **聚合搜索**：多个采集站在服务端并行搜索，任一源失败不影响整体结果；同名片自动合并成一张卡片，展开即可跨源比较。
- **播放**：ArtPlayer + hls.js，支持倍速、快捷键、自动连播、移动端长按 3 倍速、广告分片过滤、片头/中段/片尾标记与自动跳过、边看边缓存、「下载本集」。
- **直播 / IPTV**：M3U 订阅解析，按分组浏览与搜索频道，站内播放 HLS 与 HTTP-FLV，支持 XMLTV 节目单（EPG）、频道收藏、导出标准 M3U 给 PotPlayer / VLC。
- **换源测速**：跨源搜同名资源、测速排序，一键换源并保留当前集数位置。
- **源健康度**：搜索时自动记录各源状态，连续失败的源按 30 分钟 → 24 小时 → 长期阶梯停用，可一键恢复。
- **订阅与分享**：一份 JSON 同时下发点播源与直播源；也接受 TVBOX 配置（自动挑出能直接用的接口）；可导出、可按周期自动刷新。
- **首页推荐**：豆瓣电影/剧集、Bangumi 新番、豆瓣周榜 + 百度热播，服务端直连并缓存，免 key。
- **进度与历史**：存本机 IndexedDB，精确到秒续播，只存定位信息不存内容。
- **PWA**：可装到桌面，亮暗双主题无首屏闪烁。
- **访问控制**：密码门 + httpOnly 签名会话 cookie（前端拿不到任何可重放凭证）+ 登录 IP 限速（10 次 / 10 分钟）+ 代理内置 SSRF 防护。

## 环境变量

只需要一个必填项，其余按需。

| 变量 | 必填 | 说明 |
| --- | --- | --- |
| `PASSWORD` | **是** | 站点访问密码。用 Secret 配置，不要写进 `wrangler.jsonc` 的 `vars` |
| `PROXY_SECRET` | 否 | 会话签名密钥，不设则从 `PASSWORD` 派生 |
| `DEFAULT_SOURCES` | 否 | 预置点播源，JSON 数组 |
| `DEFAULT_LIVE_SOURCES` | 否 | 预置直播源，JSON 数组 |
| `DEFAULT_SUBSCRIPTIONS` | 否 | 预置数据源订阅地址，JSON 数组 |
| `DEFAULT_RECOMMEND_SOURCE` | 否 | 首页推荐默认值：`douban` / `bangumi` / `hot-list` |
| `SEARCH_MAX_PAGES` | 否 | 每源最多抓取页数，默认 5 |
| `SEARCH_SOURCE_TIMEOUT_MS` | 否 | 单源总死线，默认 10000 |
| `REQUEST_TIMEOUT` / `MAX_RETRIES` | 否 | 代理上游超时与重试 |
| `LIVE_ALLOW_PRIVATE` | 否 | 设 `1` 放行内网 IPTV 源（默认拦截） |
| `HTTPS_PROXY` / `HTTP_PROXY` | 否 | 出网代理；**Workers 上无效**，见下方说明 |
| `60S_API_BASE` | 否 | 影视榜单数据源实例地址 |

Workers 上通过 `wrangler secret put` 或 Dashboard 设置；本地开发用 `.dev.vars`（参考 `.dev.vars.example`）。

## 跟随上游更新

本仓库保留了上游全部提交历史，并配了 `upstream` remote，可以直接 merge 同步：

```bash
npm run sync              # 检查上游有多少新提交、哪些文件会冲突
npm run sync -- --apply   # 真正合并
npm run typecheck && npm test
npm run cf:preview        # 本地 workerd 预览
npm run cf:deploy         # 上线
```

冲突高发点是 `src/lib/ssrf.ts` 与 `src/lib/xmltv.ts`——这两个文件为适配 workerd 改过，上游重写时需要把改动重新贴回去（说明见 [DEPLOY-CF-WORKERS.md](DEPLOY-CF-WORKERS.md)）。

### 自动更新

仓库带 `.github/workflows/deploy-worker.yml`：给仓库配好 `CLOUDFLARE_API_TOKEN` 与 `CLOUDFLARE_ACCOUNT_ID` 两个 Secret 后，**每次 push 到 `main` 自动构建并部署**。之后想更新，只需要 GitHub 网页上点一下「Sync fork」或合并一个 PR，Worker 会自己更新。

没配这两个 Secret 时 job 会自动跳过，不会报红。

## 本仓库相对上游改了什么

代码层面只有 4 个文件，其余与上游一致（另有本 README、部署文档等纯文档改动）：

| 文件 | 改动 |
| --- | --- |
| `open-next.config.ts` | 新增，OpenNext 构建配置 |
| `wrangler.jsonc` | 新增，Worker 名称 / 兼容性日期 / Assets 绑定 |
| `src/lib/ssrf.ts` | undici 延迟加载、DoH 复检加 `skipCheck`、`fetch` 以 `globalThis` 为 this |
| `src/lib/xmltv.ts` | `zlib.maxOutputLength` 按运行时取 128MB（workerd 上限） |

每处都附了在 workerd 上撞到的原始报错，见 [DEPLOY-CF-WORKERS.md](DEPLOY-CF-WORKERS.md)。

## 已知限制

- **Cloudflare 出口 IP 会被部分源站封**。同一 m3u8 从家宽直连 200、经 Worker 403。实测「如意 / 量子 / 魔都」可播，「非凡 / 无尽」被拒。这是 CDN 对云厂商 IP 段的策略，代码层绕不过；要全源兼容就用 Docker 版或给自己的转发服务套一层。
- **`HTTPS_PROXY` 在 Workers 上无效**：workerd 没有 Node 的 socket / agent，出网只能走平台 `fetch`。上游文档里那条「服务端 403 就配代理」的解法在这里不适用，替代方案是用另一台机器做反向代理并把源改成那个地址。
- `/api/publish`（发布到公开粘贴板）依赖的 paste.rs / 0x.st 自身已失效，与本项目无关。
- Workers 单次请求有 CPU 与子请求限制，聚合搜索建议源数量控制在 10 个以内。
- 未启用 KV / R2 增量缓存，服务端无状态。

## 本地开发

```bash
npm install
echo 'PASSWORD=dev-password' > .dev.vars
npm run dev          # http://localhost:8080，纯 Next.js
npm run cf:preview   # 本地 workerd 里跑，最接近线上
npm test             # 单元测试
npm run typecheck
```

## 免责声明

本项目**不存储、不制作、不分发任何音视频内容**，也不内置任何点播源或直播频道。它只是一个把第三方公开接口返回的播放地址解析出来、在浏览器里播放的工具。

- 所有内容均来自用户自行添加的第三方接口，内容的合法性、可用性、版权归属由对应接口方负责，与本项目无关。
- 请在**符合你所在地区法律法规**的前提下使用。使用者自行承担使用行为的全部后果。
- 请勿用于商业用途或对外公开提供服务；自用、学习、技术研究是本项目的预期场景。
- 项目按「现状」提供，不附带任何担保，包括但不限于可用性、适用性与无侵权担保。
- 本项目不含任何破解、绕过付费墙或规避版权保护的功能。

## 致谢

本仓库的应用代码来自 [LibreSpark/LibreTV](https://github.com/LibreSpark/LibreTV) 及其贡献者，本项目只做了 Cloudflare Workers 适配与部署文档。感谢上游作者与社区持续维护这个项目。

同样感谢这些被本应用使用的开源项目：Next.js、React、Tailwind CSS、ArtPlayer、hls.js、mpegts.js、Zustand、Dexie、TanStack Query，以及 OpenNext 与 Cloudflare Workers 团队提供的适配层与运行时。

## 许可

[AGPL-3.0-or-later](LICENSE)。原始版权归 LibreSpark/LibreTV 及其贡献者；本仓库的修改部分同样以 AGPL-3.0-or-later 发布。
