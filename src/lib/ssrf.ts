import { AsyncLocalStorage } from 'node:async_hooks';
import { createRequire } from 'node:module';
import type { LookupAddress } from 'node:dns';
import { BlockList } from 'node:net';
import { lookup as callbackLookup } from 'node:dns';
import dns from 'node:dns/promises';

/**
 * 运行在 Cloudflare Workers（workerd）上时为 true。
 *
 * 原因：连接级 SSRF 防护依赖 undici 的 `buildConnector` / `Agent`，而它最终要把
 * `ALPNProtocols` 传给 `node:tls`；workerd 未实现该选项，任何带自定义 connector 的
 * 请求都会在建连阶段同步失败：
 *   `ERR_OPTION_NOT_IMPLEMENTED The options.ALPNProtocols option is not implemented`
 * （这是官方 undici@6 + workerd 的已知缺口，不是本项目的 bug。）
 *
 * 因此在 Workers 上放弃「连接池级」校验，改为在每次受保护 fetch 之前做一次
 * 应用层 DNS 复检（`checkUpstreamAllowed`）+ 依赖平台自身的出网隔离。
 * 代价：DNS Rebinding 的 TOCTOU 窗口无法像 Node 那样被彻底闭合——这是运行时限制，
 * 只能靠「请求前复检 + 逐跳重定向复检」把窗口收到最小。
 */
const IS_CLOUDFLARE_WORKERS =
  typeof navigator !== 'undefined' && navigator.userAgent === 'Cloudflare-Workers';

/**
 * undici 必须延迟加载，且不能在 Workers 构建里被静态打包。
 *
 * 原因之二：undici@6 把 llhttp 的 HTTP 解析器编译成 WASM，在**运行时**用
 * `WebAssembly.compile(bytes)` 初始化。workerd 禁止动态编译 WASM
 * （`CompileError: WebAssembly.compile(): Wasm code generation disallowed by embedder`），
 * 一旦 undici 被打进 worker bundle，任何一次请求走到它就会炸掉整个 isolate。
 *
 * 所以只保留 `import type`（编译期擦除，不进 bundle），运行期由 getUndiciSync 按需加载；
 * Cloudflare Workers 上恒为 null，走平台 fetch。
 */
type UndiciModule = typeof import('undici');
/**
 * dispatcher 的类型只在编译期用（`import type` 会被完全擦除，不进 bundle），
 * 这样既能保住原有的类型契约与测试，又不会把 undici 拉进 Workers 构建。
 */
type AnyDispatcher = import('undici').Dispatcher;

const IS_NODE_RUNTIME = typeof globalThis.process !== 'undefined'
  && typeof (globalThis.process as { versions?: { node?: string } }).versions?.node === 'string';

let undiciRef: UndiciModule | null = null;

/**
 * 同步取 undici（Node 下可用；Workers 恒为 null）。
 *
 * 用 `createRequire` 而不是 `import`：打包器无法静态分析 `nodeRequire('undici')`，
 * 因此 undici 不会被拉进 Workers bundle；而在 Node / vitest 下它照常从 node_modules
 * 解析，行为与改造前完全一致。
 */
function getUndiciSync(): UndiciModule | null {
  if (IS_CLOUDFLARE_WORKERS || !IS_NODE_RUNTIME) return null;
  if (undiciRef) return undiciRef;
  try {
    const nodeRequire = createRequire(import.meta.url);
    undiciRef = nodeRequire('undici') as UndiciModule;
  } catch {
    undiciRef = null;
  }
  return undiciRef;
}

/** 去掉 URL.hostname 对 IPv6 附加的方括号（"[::1]" → "::1"） */
function stripBrackets(host: string): string {
  return host.trim().replace(/^\[+|\]+$/g, '');
}

/**
 * IPv4-mapped / IPv4-compatible IPv6 还原为点分十进制，命中不到时返回 null。
 * "::ffff:192.168.1.100" 与 "::ffff:c0a8:164" 都会归一化成 "192.168.1.100"，
 * 否则这类地址会绕过下面的私网规则被当成公网放行。
 */
function toIPv4(ip: string): string | null {
  const v = ip.replace(/^0:0:0:0:0:/i, '::'); // 全写形式
  const dotted = /^::(?:ffff:)?(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(v);
  if (dotted) return dotted[1];
  const hex = /^::(?:ffff:)?([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(v);
  if (!hex) return null;
  const n = (((parseInt(hex[1], 16) << 16) | parseInt(hex[2], 16)) >>> 0);
  return [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join('.');
}

/**
 * 用 Node 内置 BlockList 做严谨 CIDR 匹配，避免手写前缀判断漏掉
 * 100.64–100.127（CGNAT）、0.0.0.0/8、fe80–febf（IPv6 链路本地）这类整段范围。
 */
const BLOCKED_NETWORKS = new BlockList();
for (const [network, prefix, type] of [
  ['0.0.0.0', 8, 'ipv4'],          // 当前网络
  ['10.0.0.0', 8, 'ipv4'],         // 私有
  ['100.64.0.0', 10, 'ipv4'],      // CGNAT（100.64–100.127）
  ['127.0.0.0', 8, 'ipv4'],        // 回环
  ['169.254.0.0', 16, 'ipv4'],     // 链路本地 / 云元数据
  ['172.16.0.0', 12, 'ipv4'],      // 私有
  ['192.0.0.0', 24, 'ipv4'],       // IETF 协议分配
  ['192.168.0.0', 16, 'ipv4'],     // 私有
  ['198.18.0.0', 15, 'ipv4'],      // 基准测试
  ['224.0.0.0', 4, 'ipv4'],        // 组播
  ['240.0.0.0', 4, 'ipv4'],        // 保留（含 255.255.255.255）
  ['::', 128, 'ipv6'],             // 未指定
  ['::1', 128, 'ipv6'],            // 回环
  ['fc00::', 7, 'ipv6'],           // 唯一本地地址
  ['fe80::', 10, 'ipv6'],          // 链路本地（fe80–febf）
  ['ff00::', 8, 'ipv6'],           // 组播
] as const) {
  BLOCKED_NETWORKS.addSubnet(network, prefix, type);
}

function isBlockedIP(ip: string): boolean {
  if (ip.includes(':')) {
    // 全写 / 带前导零的 IPv6 先经 URL 归一化，再尝试还原 IPv4-mapped 形式
    let normalized = ip;
    try {
      normalized = stripBrackets(new URL(`http://[${ip}]/`).hostname);
    } catch { /* 非法 IPv6 仍交给 BlockList 判断 */ }
    const mapped = toIPv4(normalized);
    if (mapped) return BLOCKED_NETWORKS.check(mapped, 'ipv4');
    return BLOCKED_NETWORKS.check(normalized, 'ipv6');
  }
  return BLOCKED_NETWORKS.check(ip, 'ipv4');
}

/** 判断 IP 是否为私有/回环/链路本地/保留地址（SSRF 防护） */
export function isPrivateIP(ip: string): boolean {
  return isBlockedIP(stripBrackets(ip.trim()));
}

const BLOCKED_HOSTNAMES = new Set(['localhost', '127.0.0.1', '0.0.0.0', '::1']);

/** URL 字面量校验：协议白名单 + 主机名/字面量 IP 黑名单 */
export function isValidProxyUrl(urlString: string): boolean {
  try {
    const parsed = new URL(urlString);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    const host = stripBrackets(parsed.hostname); // "[::1]" 也要能被黑名单命中
    if (BLOCKED_HOSTNAMES.has(host)) return false;
    if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.includes(':')) {
      if (isPrivateIP(host)) return false;
    }
    return true;
  } catch {
    return false;
  }
}

/** DNS 解析后校验目标主机名是否解析到内网/保留地址 */
export async function isBlockedByDNS(urlString: string): Promise<boolean> {
  try {
    const hostname = stripBrackets(new URL(urlString).hostname);
    if (/^\d{1,3}(\.\d{1,3}){3}$/.test(hostname) || hostname.includes(':')) {
      return isPrivateIP(hostname);
    }
    // 关键：workerd 的 node:dns 是用 fetch 往 https://cloudflare-dns.com/dns-query
    // 发 DoH 请求实现的。这段 lookup 若发生在受保护的 fetch 作用域里，
    // 包装器会把这条 DoH 请求也当成受保护请求 → 再触发 checkUpstreamAllowed
    // → 再 dns.lookup → 无限递归，直到 isolate OOM
    //   （workerd 表现为 `Network connection lost.` + V8 heap out of memory）。
    // 因此 lookup 期间必须打上 skipCheck，让包装器直接放行这条解析器自身的请求。
    const result = await ssrfStorage.run(
      { active: true, skipCheck: true },
      () => dns.lookup(hostname, { all: true })
    );
    return result.some((r) => isPrivateIP(r.address));
  } catch {
    return false; // 解析失败不阻断，交给后续请求处理
  }
}

export type UpstreamVerdict = { ok: true } | { ok: false; reason: string };

/**
 * 出网请求的统一校验入口：字面量校验 + DNS 解析校验。
 *
 * 任何由用户输入驱动的服务端请求（采集站搜索/详情、代理转发）都必须先过这一关，
 * 否则服务器会变成内网探测跳板（/api/search 曾直接用用户传的 source.url 发请求）。
 */
export async function checkUpstreamAllowed(urlString: string): Promise<UpstreamVerdict> {
  if (!isValidProxyUrl(urlString)) {
    return { ok: false, reason: '目标地址不在允许范围内（仅支持公网 http/https）' };
  }
  if (await isBlockedByDNS(urlString)) {
    return { ok: false, reason: '目标地址解析到私有/保留网络' };
  }
  return { ok: true };
}

/** 直播场景是否放行内网地址（自建 IPTV）；由部署者显式开启 */
export function allowLivePrivate(): boolean {
  return process.env.LIVE_ALLOW_PRIVATE === '1';
}

/**
 * 直播地址专用校验：协议必须 http(s)，默认仍拒绝内网，但部署者可用
 * LIVE_ALLOW_PRIVATE=1 显式放行（自建 IPTV 常位于内网）。
 *
 * 与点播侧 checkUpstreamAllowed 的区别只在这一处开关：
 * 订阅/播放列表若沿用点播那把尺子，会静默过滤掉内网自建源。
 */
export async function checkLiveUrlAllowed(urlString: string): Promise<UpstreamVerdict> {
  try {
    const parsed = new URL(urlString);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return { ok: false, reason: '直播地址仅支持 http/https 协议' };
    }
  } catch {
    return { ok: false, reason: '无效的直播地址' };
  }
  if (allowLivePrivate()) return { ok: true };
  return checkUpstreamAllowed(urlString);
}


export interface SSRFProtectionContext {
  active: boolean;
  allowPrivate?: boolean;
  /**
   * 跳过应用层复检，直接放行本次 fetch。
   *
   * 只用于「解析器自身的请求」：workerd 的 node:dns 走 DoH（向
   * cloudflare-dns.com/dns-query 发 fetch）。若这条请求也过包装器的复检，
   * 就会 fetch → dns.lookup → fetch → … 无限递归直到 isolate OOM。
   */
  skipCheck?: boolean;
}

const ssrfStorage = new AsyncLocalStorage<SSRFProtectionContext>();

/**
 * 创建受连接级 SSRF / DNS Rebinding 防护的专用 undici Agent。
 *
 * 核心机制（解决 #941）：
 * 1. 独立 Dispatcher：避免复用全局或其他作用域的连接池，杜绝通过已有的 keep-alive socket 绕过连接层校验；
 * 2. 连接前检查：拦截目标为字面量私网 IP 及黑名单主机名（如 127.0.0.1、localhost）；
 * 3. 连接时 DNS 校验：通过 safeLookup（使用标准 callback 签名的 node:dns 接口）解析域名，
 *    只要解析结果包含任何私网/保留 IP，立即抛出 ERR_SSRF_BLOCKED 中断连接，杜绝 DNS Rebinding TOCTOU 绕过；
 * 4. 禁用连接保活：使用完毕即释放连接，不留复用窗口。
 */
export function createSSRFAgent(options: { allowPrivate?: boolean } = {}): AnyDispatcher {
  const { allowPrivate = false } = options;

  // undici 只在 Node 运行时可加载（见文件头 getUndiciSync 的说明）。
  // Workers 上永远拿到 null —— 调用方本就不该走到这里。
  const undici = getUndiciSync();
  if (!undici) {
    throw Object.assign(
      new Error('当前运行时不支持 undici 连接级 dispatcher'),
      { code: 'ERR_SSRF_UNSUPPORTED_RUNTIME' }
    );
  }
  const { Agent, buildConnector } = undici;

  function safeLookup(
    hostname: string,
    opts: unknown,
    cb: (err: NodeJS.ErrnoException | null, address?: string | LookupAddress[], family?: number) => void
  ): void {
    const cleanHost = stripBrackets(hostname);
    if (!allowPrivate && BLOCKED_HOSTNAMES.has(cleanHost.toLowerCase())) {
      const blockErr = Object.assign(new Error(`目标主机名在黑名单中 (${hostname})`), {
        code: 'ERR_SSRF_BLOCKED',
      });
      return cb(blockErr, '');
    }

    callbackLookup(cleanHost, { all: true }, (err, addresses) => {
      if (err) return cb(err, '');
      const list = Array.isArray(addresses) ? addresses : [];
      if (list.length === 0) {
        return cb(new Error(`未找到主机地址: ${hostname}`), '');
      }
      if (!allowPrivate) {
        for (const item of list) {
          if (isPrivateIP(item.address)) {
            const blockErr = Object.assign(new Error(`目标地址解析到私有/保留网络 (${item.address})`), {
              code: 'ERR_SSRF_BLOCKED',
            });
            return cb(blockErr, '');
          }
        }
      }

      const wantAll = opts && typeof opts === 'object' && (opts as { all?: boolean }).all;
      if (wantAll) {
        cb(null, list);
      } else {
        cb(null, list[0].address, list[0].family);
      }
    });
  }

  const baseConnector = buildConnector({
    lookup: safeLookup as unknown as (hostname: string, options: import('node:dns').LookupOptions, callback: (err: NodeJS.ErrnoException | null, address: string | import('node:dns').LookupAddress[], family?: number) => void) => void,
  });

  function ssrfConnect(
    opts: import('undici').buildConnector.Options,
    cb: import('undici').buildConnector.Callback
  ) {
    const cleanHost = stripBrackets(opts.hostname || '');
    if (!allowPrivate) {
      if (BLOCKED_HOSTNAMES.has(cleanHost.toLowerCase())) {
        const blockErr = Object.assign(new Error(`目标主机名在黑名单中 (${cleanHost})`), {
          code: 'ERR_SSRF_BLOCKED',
        });
        return cb(blockErr, null);
      }
      if (/^\d{1,3}(\.\d{1,3}){3}$/.test(cleanHost) || cleanHost.includes(':')) {
        if (isPrivateIP(cleanHost)) {
          const blockErr = Object.assign(new Error(`目标地址属于私有/保留网络 (${cleanHost})`), {
            code: 'ERR_SSRF_BLOCKED',
          });
          return cb(blockErr, null);
        }
      }
    }
    return baseConnector(opts, cb);
  }

  return new Agent({
    connect: ssrfConnect,
    pipelining: 0,
    keepAliveTimeout: 1,
    keepAliveMaxTimeout: 1,
  });
}

/**
 * 读取部署者显式配置的出网代理地址；未配置返回 null。
 *
 * 只认 HTTPS_PROXY / https_proxy / HTTP_PROXY / http_proxy。macOS 的系统代理
 * 设置（networksetup）不会被 Node/undici 继承，必须通过环境变量显式告知应用，
 * 否则应用仍然直连，表现为「curl 走代理能通、应用里 403/超时」。
 */
export function getUpstreamProxyUrl(): string | null {
  const raw =
    process.env.HTTPS_PROXY ??
    process.env.https_proxy ??
    process.env.HTTP_PROXY ??
    process.env.http_proxy;
  if (!raw) return null;
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  return parsed.href;
}

/** 目标主机是否命中 NO_PROXY / no_proxy（命中则直连，不走代理） */
export function isNoProxyHost(hostname: string): boolean {
  const raw = process.env.NO_PROXY ?? process.env.no_proxy;
  if (!raw) return false;
  const host = stripBrackets(hostname).toLowerCase();
  for (const entry of raw.split(/[,\s]+/)) {
    const item = entry.trim().toLowerCase();
    if (!item) continue;
    if (item === '*') return true;
    const bare = item.startsWith('.') ? item.slice(1) : item;
    if (host === bare || host.endsWith(`.${bare}`)) return true;
  }
  return false;
}

/** 从 fetch 入参里取出目标 URL（string / URL / Request 三种形态） */
function requestTargetUrl(input: RequestInfo | URL): string {
  if (typeof input === 'string') return input;
  if (input instanceof URL) return input.href;
  return (input as Request).url ?? '';
}

/**
 * 创建出网 dispatcher：配置了代理且目标未命中 NO_PROXY 时走 ProxyAgent，
 * 否则走连接级 SSRF Agent。
 *
 * 走代理时连接层 SSRF 校验（safeLookup / ssrfConnect）不再生效——TCP 连接由
 * 代理建立、目标域名也由代理解析。应用层校验（isValidProxyUrl + isBlockedByDNS）
 * 在每次请求前仍然执行，内网/保留地址目标依旧会被拦下。
 */
export function createUpstreamDispatcher(
  options: { allowPrivate?: boolean; url?: string } = {}
): AnyDispatcher {
  // Workers 上不存在 undici，也无法构造连接级 dispatcher（见 IS_CLOUDFLARE_WORKERS 注释）
  const undici = getUndiciSync();
  if (!undici) {
    throw Object.assign(
      new Error('当前运行时不支持连接级 SSRF dispatcher，请改用平台 fetch'),
      { code: 'ERR_SSRF_UNSUPPORTED_RUNTIME' }
    );
  }
  const proxyUrl = getUpstreamProxyUrl();
  if (proxyUrl) {
    let targetHost = '';
    try {
      targetHost = new URL(options.url ?? '').hostname;
    } catch {
      targetHost = '';
    }
    if (!targetHost || !isNoProxyHost(targetHost)) {
      return new undici.ProxyAgent({ uri: proxyUrl });
    }
  }
  return createSSRFAgent({ allowPrivate: options.allowPrivate });
}

const GLOBAL_FETCH_WRAPPED = Symbol.for('libretv.ssrf.fetch.wrapped');

/**
 * 安装安全的 fetch SSRF 防护包装器。
 * 仅在 runWithSSRFProtection 激活的作用域内生效，自动注入安全专用的 Agent，
 * 不影响外部全局网络通信，杜绝 monkey-patch net.Socket.prototype 造成的全局副作用。
 *
 * 受保护的那一路必须用**依赖自带的 undici 的 fetch** 发请求，不能把我们的 Agent
 * 当 dispatcher 交给运行时内置 fetch：dispatcher 与 fetch 分属两个 undici 副本时，
 * 接口并不保证兼容。实测（issue #984）：
 * - Node 22 / 24：内置 undici 与 undici@6 同代，能接受，请求正常出网；
 * - Node 26：内置 undici 已换到 7.x，对 6.x dispatcher 递进来的 handler 校验
 *   `onError` 不通过，在建立连接之前就同步抛 `TypeError: fetch failed`
 *   （cause: `InvalidArgumentError: invalid onError method`，耗时 11ms、请求根本没出网），
 *   表现得像「网络挂了」。连不带自定义 connector 的裸 `new Agent()` 也一样失败，
 *   说明与我们的 safeLookup 无关，纯粹是跨副本不兼容。
 * 用同一份 undici 的 fetch 之后，运行时内置 undici 怎么换代都影响不到这里。
 */
export function installFetchSSRFProtection(): void {
  const g = globalThis as unknown as Record<symbol, boolean>;
  if (g[GLOBAL_FETCH_WRAPPED]) return;
  g[GLOBAL_FETCH_WRAPPED] = true;

  const originalFetch = globalThis.fetch;

  /**
   * workerd 的全局 fetch 是宿主内建函数，必须以 `globalThis` 作为 this 调用，
   * 否则报 `TypeError: Illegal invocation: function called with incorrect this reference`。
   * Node 下 Reflect.apply 与直接调用等价，不影响原有行为。
   */
  const callOriginalFetch = (
    input: RequestInfo | URL,
    init?: RequestInit
  ): Promise<Response> =>
    Reflect.apply(originalFetch, globalThis, [input, init]) as Promise<Response>;

  globalThis.fetch = async function ssrfProtectedFetch(
    input: RequestInfo | URL,
    init?: RequestInit & { dispatcher?: unknown }
  ): Promise<Response> {
    const ctx = ssrfStorage.getStore();
    if (!ctx || !ctx.active) {
      return callOriginalFetch(input, init);
    }
    // 解析器自身的 DoH 请求：直接放行，否则会 fetch → dns.lookup → fetch 无限递归
    if (ctx.skipCheck) {
      return callOriginalFetch(input, init);
    }

    // —— Cloudflare Workers 分支 ——
    // 无法构造连接级 dispatcher（见 IS_CLOUDFLARE_WORKERS 注释），改为：
    // 1) 请求前做一次应用层 DNS 复检（字面量校验 + 解析结果校验）；
    // 2) 用平台 fetch 发请求，去掉 dispatcher 之类的 undici 专有 init；
    // 3) 平台侧的网络隔离作为最后一道防线。
    // 这会让 DNS Rebinding 的 TOCTOU 窗口无法像 Node 那样被彻底闭合 —— 运行时限制。
    if (IS_CLOUDFLARE_WORKERS) {
      const targetUrl = requestTargetUrl(input);
      if (targetUrl) {
        const verdict = ctx.allowPrivate
          ? await checkLiveUrlAllowed(targetUrl)
          : await checkUpstreamAllowed(targetUrl);
        if (!verdict.ok) {
          throw Object.assign(new Error(`连接目标被拒绝: ${verdict.reason}`), {
            cause: Object.assign(new Error(verdict.reason), { code: 'ERR_SSRF_BLOCKED' }),
          });
        }
      }
      // 剥掉 undici 专有的 dispatcher / agent，平台 fetch 不认识它们
      const { dispatcher: _dispatcher, agent: _agent, ...rest } = (init ?? {}) as RequestInit & {
        dispatcher?: unknown;
        agent?: unknown;
      };
      void _dispatcher;
      void _agent;
      return callOriginalFetch(input, rest);
    }

    // 在受保护作用域内，如果未提供专属 dispatcher，自动注入安全专用的 Agent
    const undici = getUndiciSync();
    if (!undici) {
      // 运行时不支持连接池级校验（理论上已被上面的 Workers 分支拦下，这里兜底）
      return callOriginalFetch(input, init);
    }
    const agent = createUpstreamDispatcher({
      allowPrivate: ctx.allowPrivate,
      url: requestTargetUrl(input),
    }) as import('undici').Dispatcher;
    try {
      // input/init 走 undici 自己的重载签名：DOM 的 Request 类型与 undici 的
      // Request 类型在 duplex 上要求不同，直接传会报类型不兼容，这里只是同族对象互转
      const res = await undici.fetch(input as Parameters<typeof undici.fetch>[0], {
        ...(init as object),
        dispatcher: agent,
      });
      // 收到响应后优雅计划关闭 Agent，避免连接池跨请求保留
      agent.close?.().catch?.(() => {});
      return res as unknown as Response;
    } catch (err) {
      agent.destroy?.().catch?.(() => {});
      throw err;
    }
  };
}

// 兼容别名
export const installConnectionSSRFProtection = installFetchSSRFProtection;

// 模块加载时自动安装防护
installFetchSSRFProtection();

/**
 * 在受连接级 SSRF / DNS Rebinding 防护的作用域中执行异步请求
 */
export function runWithSSRFProtection<T>(
  options: { allowPrivate?: boolean } = {},
  fn: () => Promise<T>
): Promise<T> {
  return ssrfStorage.run({ active: true, allowPrivate: options.allowPrivate }, fn);
}
