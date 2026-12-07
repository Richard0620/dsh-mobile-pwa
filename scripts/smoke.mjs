#!/usr/bin/env node
/**
 * 零依赖冒烟脚本：`node scripts/smoke.mjs`
 *
 * 顺序执行 7 项检查，逐项打印 PASS / FAIL；只要有一项失败，最后以 exit 1 结束。
 * 不引入测试框架，只用 node 内置模块 + 现有测试脚本。
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
let failed = 0;

function indent(text) {
  return String(text || '').trim().split(/\r?\n/).map((line) => '      ' + line).join('\n');
}

// 用当前 Node 可执行文件跑子脚本，避免 PATH 里换成别的版本
function runNode(args, label) {
  const r = spawnSync(process.execPath, args, { cwd: root, encoding: 'utf8' });
  if (r.error) throw new Error(`${label} 启动失败：${r.error.message}`);
  if (r.status !== 0) {
    const out = [r.stdout, r.stderr].filter(Boolean).join('\n').trim();
    throw new Error(out || `${label} 退出码 ${r.status}`);
  }
}

async function step(label, fn) {
  try {
    await fn();
    console.log(`PASS  ${label}`);
  } catch (e) {
    failed += 1;
    console.log(`FAIL  ${label}`);
    console.log(indent(e && (e.stack || e.message) || e));
  }
}

function srcPath(rel) {
  return pathToFileURL(join(root, rel)).href;
}

async function main() {
  console.log('DSH 冒烟测试\n');

  await step('1/7 build --check', () => runNode(['scripts/build.mjs', '--check'], 'build --check'));

  await step('2/7 node --check agents/bridge.mjs', () => runNode(['--check', 'agents/bridge.mjs'], 'node --check'));

  await step('3/7 preview-bundle host tests', () => runNode(['preview-bundle/test/host.mjs'], 'host tests'));

  await step('4/7 preview-bundle sw tests', () => runNode(['preview-bundle/test/sw.mjs'], 'sw tests'));

  await step('5/7 markdown 裸 URL linkify', async () => {
    const { mdToHtml } = await import(srcPath('src/core/markdown.js'));

    // 英文尾标点留在链接外
    const en = mdToHtml('see https://example.com/a.');
    assert.ok(
      en.includes('<a href="https://example.com/a" target="_blank" rel="noopener noreferrer">https://example.com/a</a>.'),
      '英文句号应留在链接外：' + en,
    );

    // 中文尾标点留在链接外
    const zh = mdToHtml('见 https://example.com/b。');
    assert.ok(zh.includes('>https://example.com/b</a>。'), '中文句号应留在链接外：' + zh);

    // 平衡括号完整保留在 URL 内
    const paren = mdToHtml('see https://en.wikipedia.org/wiki/Foo_(bar)');
    assert.ok(paren.includes('href="https://en.wikipedia.org/wiki/Foo_(bar)"'), '平衡括号不应被截断：' + paren);

    // 代码块里的 URL 不参与 linkify
    const code = mdToHtml('```js\nconst u = "https://example.com/code";\n```');
    assert.ok(!code.includes('<a '), '代码块里的 URL 不应被 linkify：' + code);

    // 已有 Markdown 链接不重复嵌套
    const mdLink = mdToHtml('[docs](https://example.com/doc)');
    assert.equal((mdLink.match(/<a /g) || []).length, 1, 'Markdown 链接不应重复嵌套：' + mdLink);
    assert.equal(
      mdLink,
      '<p><a href="https://example.com/doc" target="_blank" rel="noopener noreferrer">docs</a></p>',
      'Markdown 链接渲染结果不符：' + mdLink,
    );
  });

  await step('6/7 detectScreenApproval', async () => {
    const { detectScreenApproval } = await import(srcPath('src/features/terminal-session.js'));

    const approvals = [
      'Do you want to run this command?\n❯ 1. Yes\n  2. No',
      'Allow once',
      '是否允许执行以下命令？\n1. 是\n2. 否',
      'Press Enter to confirm',
      'Continue? (y/n)',
    ];
    for (const text of approvals) {
      assert.equal(detectScreenApproval(text), true, '应识别为审批提示：' + JSON.stringify(text));
    }

    const normals = [
      '[12:00:00] build finished successfully\nready on http://localhost:3000',
      'Here are the steps:\n1. Open the file\n2. Edit it\n3. Save',
      'npm test\n> 21 passing (2s)',
    ];
    for (const text of normals) {
      assert.equal(detectScreenApproval(text), false, '不应识别为审批提示：' + JSON.stringify(text));
    }
  });

  await step('7/7 isDesktopRunning', async () => {
    const { isDesktopRunning, state } = await import(srcPath('src/core/state.js'));
    const prev = { termPane: state.termPane, sessions: state.sessions, busy: state.busy };
    try {
      state.termPane = null;
      state.busy = false;

      state.sessions = [{ sessionId: 's-desktop', status: 'running', lastTurn: { rpcId: 'desktop-1' } }];
      assert.equal(isDesktopRunning('s-desktop'), true, '桌面端运行中应为 true');

      state.sessions = [{ sessionId: 's-mobile', status: 'running', lastTurn: { rpcId: 'mobile:1' } }];
      assert.equal(isDesktopRunning('s-mobile'), false, 'mobile: 前缀应为 false');

      state.sessions = [{ sessionId: 's-idle', status: 'idle', lastTurn: {} }];
      assert.equal(isDesktopRunning('s-idle'), false, '空闲态应为 false');

      state.termPane = { paneId: 'w1:p1' };
      state.sessions = [{ sessionId: 's-desktop', status: 'running', lastTurn: { rpcId: 'desktop-1' } }];
      assert.equal(isDesktopRunning('s-desktop'), false, '终端会话不参与接管判定');
    } finally {
      state.termPane = prev.termPane;
      state.sessions = prev.sessions;
      state.busy = prev.busy;
    }
  });

  if (failed) {
    console.log(`\n${failed} 项 FAIL`);
    process.exit(1);
  }
  console.log('\n全部 PASS');
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
