#!/usr/bin/env node
/**
 * 检查本地推送补丁是否还和已安装的 dsh-mobile-plugin 对得上。
 * 插件升级后跑一次：node patches/check.mjs [--plugin=<插件目录>]
 *
 * 检查项：
 *   1. 仓库里的 patches/push-notify.js 语法
 *   2. 插件目录 / 补丁依赖模块是否还在（升级后路径可能变）
 *   3. 已安装的 push-notify.js 是否就是仓库这份（hash 不一致 = 需要重新 cp + 重启 DSH）
 *   4. 已安装文件里是否还有 badgeNumber / mirrorToWebPush
 *   5. 已安装的 lib/mobile/guarded.js 是否含 Web PWA 放行补丁（isWebPwa）且语法通过
 */
import { readFileSync, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const repoPatch = join(root, 'patches', 'push-notify.js');
const pluginArg = process.argv.find((a) => a.startsWith('--plugin='));
const pluginDir = pluginArg
  ? pluginArg.slice('--plugin='.length)
  : join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'profiles', process.env.DSH_PROFILE || 'desktop', 'node_modules', 'dsh-mobile-plugin');

const fails = [];
const warns = [];
const sha = (p) => createHash('sha256').update(readFileSync(p)).digest('hex');
const line = (m) => console.log('  ' + m);
const mobileDir = join(pluginDir, 'lib', 'mobile');

// 0. 插件目录
if (!existsSync(pluginDir)) {
  fails.push(`找不到插件目录：${pluginDir}`);
} else {
  line(`✓ 插件目录存在：${pluginDir}`);

  const installed = join(mobileDir, 'push-notify.js');

  if (existsSync(installed)) {
    // 老版插件（如 0.5.93）：照常检查 push-notify.js 补丁

    // 1. 仓库补丁语法
    if (!existsSync(repoPatch)) {
      fails.push('仓库里没有 patches/push-notify.js');
    } else {
      const r = spawnSync(process.execPath, ['--check', repoPatch], { stdio: 'ignore' });
      if (r.status !== 0) fails.push('patches/push-notify.js 语法检查未通过');
      else line('✓ 仓库补丁语法通过');
    }

    // 2. 依赖模块
    const deps = ['notification-prefs.js', 'approvals.js', 'questions.js', 'push-notify.js'];
    for (const d of deps) {
      if (existsSync(join(mobileDir, d))) line(`✓ 依赖存在：lib/mobile/${d}`);
      else fails.push(`插件里缺少 lib/mobile/${d}（升级后路径变了？补丁需要重新适配）`);
    }

    // 3. 已安装补丁 hash 对比与标记检查
    if (existsSync(repoPatch)) {
      const same = sha(installed) === sha(repoPatch);
      if (!same) {
        fails.push('已安装的 push-notify.js 与仓库补丁不一致：需要重新执行 cp patches/push-notify.js <插件>/lib/mobile/，然后重启 DSH');
      } else {
        line('✓ 已安装补丁与仓库一致');
      }
      const text = readFileSync(installed, 'utf8');
      for (const key of ['badgeNumber', 'mirrorToWebPush']) {
        if (text.includes(key)) line(`✓ 已安装补丁包含 ${key}`);
        else fails.push(`已安装补丁缺少 ${key}，补丁可能被插件升级覆盖`);
      }
    }
  } else {
    // 新版插件（0.5.194+）：已重构移除旧 push-notify.js，跳过旧版推送补丁检查
    line('· 插件已重构不含旧 lib/mobile/push-notify.js（跳过旧版推送补丁检查）');
  }

  // 5. guarded.js Web PWA 放行补丁（0.5.194+ 强制 E2EE 对 platform === 'web' 放行）
  const guarded = join(mobileDir, 'guarded.js');
  if (existsSync(guarded)) {
    const guardedText = readFileSync(guarded, 'utf8');
    if (guardedText.includes('isWebPwa')) {
      line('✓ 已安装 guarded.js 包含 isWebPwa（Web PWA 放行补丁）');
    } else {
      fails.push('已安装的 lib/mobile/guarded.js 缺少 isWebPwa（Web PWA 放行补丁缺失）：请运行 patches/reapply-push-patch.ps1，然后彻底重启 DSH 桌面端');
    }
    const g = spawnSync(process.execPath, ['--check', guarded], { stdio: 'ignore' });
    if (g.status !== 0) {
      fails.push('已安装的 lib/mobile/guarded.js 语法检查未通过：请检查文件或运行 patches/reapply-push-patch.ps1 后彻底重启 DSH 桌面端');
    } else {
      line('✓ 已安装 guarded.js 语法通过');
    }
  } else {
    line('· 未找到 lib/mobile/guarded.js（跳过 Web PWA 放行检查）');
  }
}

console.log('');
if (warns.length) for (const w of warns) console.warn('  ⚠ ' + w);
if (fails.length) {
  console.error(`PATCH CHECK FAILED (${fails.length})`);
  for (const f of fails) console.error('  - ' + f);
  process.exit(1);
}
console.log('PATCH CHECK PASSED');
