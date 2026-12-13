import { defineCloudflareConfig } from '@opennextjs/cloudflare';

export default defineCloudflareConfig({
  // 默认即可：使用 Workers 的 Node.js 运行时（nodejs_compat）
  // 增量缓存（R2/KV）暂不启用 —— 本应用服务端无状态，数据全在浏览器 IndexedDB
});
