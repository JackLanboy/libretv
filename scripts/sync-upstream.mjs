#!/usr/bin/env node
/**
 * 从上游 LibreSpark/LibreTV 同步更新到本仓库。
 *
 * 用法：
 *   npm run sync            # 只检查，不合并
 *   npm run sync -- --apply # 检查并合并，冲突时停下等人处理
 *
 * 合并策略：上游是 Next.js 应用，本仓库在其之上增加了 Workers 适配
 * （ssrf.ts / xmltv.ts / open-next.config.ts / wrangler.jsonc / DEPLOY-CF-WORKERS.md）。
 * 这些是我们独有的文件，上游不会改，所以普通 merge 通常无冲突。
 * 真正容易冲突的是 src/ 下两边都改的文件（例如 api/ 路由、lib/ 工具），
 * 冲突时必须保留上游逻辑 + 重新应用 Workers 适配，不能简单 --ours。
 */
import { execFileSync } from 'node:child_process';
import process from 'node:process';

const run = (args, opts = {}) => {
  const { allowFail, ...rest } = opts;
  try {
    const out = execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], ...rest });
    return (out ?? '').trim();
  } catch (err) {
    if (allowFail) return null;
    const msg = String(err.stderr ?? err.stdout ?? err.message ?? '未知错误').trim();
    throw new Error(`git ${args.join(' ')} 失败：${msg}`);
  }
};

const apply = process.argv.includes('--apply');

console.log('→ 拉取上游...');
run(['fetch', '--quiet', 'upstream', 'main']);

const behind = run(['rev-list', '--count', 'HEAD..upstream/main']);
const ahead = run(['rev-list', '--count', 'upstream/main..HEAD']);

if (behind === '0') {
  console.log(`✓ 已是最新（本地比上游多 ${ahead} 个提交，都是 Workers 适配）`);
  process.exit(0);
}

console.log(`\n上游有 ${behind} 个新提交，本地有 ${ahead} 个自有提交：\n`);
console.log(run(['log', '--oneline', `HEAD..upstream/main`]));

// 上游改了哪些文件
const changed = run(['diff', '--name-only', `HEAD...upstream/main`]).split('\n').filter(Boolean);
const ours = new Set([
  'open-next.config.ts',
  'wrangler.jsonc',
  'DEPLOY-CF-WORKERS.md',
  'src/lib/ssrf.ts',
  'src/lib/xmltv.ts',
]);
const risky = changed.filter((f) => ours.has(f));

console.log(`\n上游改动的文件共 ${changed.length} 个。`);
if (risky.length) {
  console.log('\n⚠️  以下文件两边都改过，合并时重点核对：');
  for (const f of risky) console.log(`   - ${f}`);
} else {
  console.log('✓ 上游没有碰我们的 Workers 适配文件，可以直接合并。');
}

if (!apply) {
  console.log('\n（只检查，未合并。确认无误后运行：npm run sync -- --apply）');
  process.exit(0);
}

console.log('\n→ 开始合并 upstream/main ...');
try {
  run(['merge', '--no-ff', 'upstream/main', '-m', `merge: 同步上游 LibreSpark/LibreTV ${run(['log', '-1', '--format=%h', 'upstream/main'])}`], {
    stdio: 'inherit',
  });
} catch {
  console.log('\n✗ 合并冲突。处理方式：');
  console.log('   1. git status 看冲突文件');
  console.log('   2. 保留上游逻辑，再重新应用 Workers 适配（参考 DEPLOY-CF-WORKERS.md 的「为跑通 Workers 做的代码改动」）');
  console.log('   3. git add <file> && git commit');
  console.log('   4. npm run cf:deploy 验证');
  process.exit(1);
}

console.log('\n✓ 合并完成。下一步：');
console.log('   npm run typecheck && npm test     # 先本地验证');
console.log('   npm run cf:preview                # 起本地 Worker 预览');
console.log('   npm run cf:deploy                 # 部署到线上');
