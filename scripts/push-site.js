#!/usr/bin/env node
'use strict';
/**
 * 推送「代码 + 数据」到 GitHub（不含图片），基于 Git Data API
 *
 * 为什么不用 git push：
 *   · 本地缺少 assets/ 下 3000+ 张图片（远端有、本地没有），
 *     git push 是整树操作，会把这些图片从远端**删除**，直接毁掉线上站点；
 *   · 443 端口时通时断，整包推送容易中断且失败后状态难恢复。
 *
 * Git Data API 的做法：
 *   1. 读取远端 main 的 tree（拿到每个文件的 blob sha）
 *   2. 本地用 `git hash-object` 同款算法算出每个文件的 blob sha
 *      → 只有 sha 不同（或远端没有）的文件才需要上传
 *   3. 逐个上传 blob，再基于远端现有 tree 打补丁（base_tree），
 *      因此不会删除任何远端已有文件
 *   4. 创建 commit 并移动 main 引用
 *
 * 排除：
 *   · assets/**            图片，另行走 api-push-images.js
 *   · .github/workflows/** 需要 token 的 workflow 权限，当前 token 没有
 *   · data/**              中间产物与缓存（.gitignore 已排除）
 *
 * 用法：node scripts/push-site.js            dry-run，只列清单
 *       node scripts/push-site.js --go       真正提交
 *       node scripts/push-site.js --go --allow-dup   连未变化的文件也重传
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const OWNER = 'shao199402';
const REPO = 'brush-site';
const API = 'https://api.github.com';
const GO = process.argv.includes('--go');
const ALLOW_DUP = process.argv.includes('--allow-dup');
const CONCURRENCY = 3;
const MAX_RETRY = 12;
const TREE_CHUNK = 1;      // 实测：一次提交多条会 404，只能逐条累加

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const TOKEN = spawnSync('gh', ['auth', 'token'], { encoding: 'utf8' }).stdout.trim();
if (!TOKEN) { console.error('拿不到 gh token，请先 gh auth login'); process.exit(1); }

async function api(method, url, body) {
  const res = await fetch(API + url, {
    method,
    headers: {
      Authorization: 'Bearer ' + TOKEN,
      Accept: 'application/vnd.github+json',
      'User-Agent': 'dsh-push',
      'Content-Type': 'application/json',
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(180000),
  });
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { /* 非 JSON */ }
  return { ok: res.ok, status: res.status, json, text };
}

async function apiRetry(method, url, body, label) {
  let last = '';
  for (let i = 1; i <= MAX_RETRY; i++) {
    try {
      const r = await api(method, url, body);
      if (r.ok) return r;
      last = 'HTTP ' + r.status + ' ' + (r.text || '').slice(0, 200);
      // 4xx（限流除外）重试无意义
      if (r.status >= 400 && r.status < 500 && r.status !== 429 && r.status !== 422) {
        throw new Error(last + (label ? '  [' + label + ']' : ''));
      }
    } catch (e) {
      last = e.message;
      if (/HTTP 4(?!29)/.test(e.message) && !/HTTP 422/.test(e.message)) throw e;
    }
    await sleep(Math.min(1500 * i, 15000));
  }
  throw new Error('重试 ' + MAX_RETRY + ' 次仍失败: ' + last + (label ? '  [' + label + ']' : ''));
}

/** git blob sha：sha1("blob <字节数>\0" + 内容) */
function gitBlobSha(buf) {
  const head = Buffer.from('blob ' + buf.length + '\0', 'utf8');
  return crypto.createHash('sha1').update(head).update(buf).digest('hex');
}

/**
 * 需要同步的本地文件（相对路径，正斜杠）
 *
 * 纳入 assets/ 与 data/，但**严格按 .gitignore 过滤**：
 * 仓库自己的忽略规则决定什么该进版本库，避免把
 * 200MB 抓取缓存、截图、*.bak 备份推到线上。
 * 用 `git check-ignore --stdin` 一次性判定（5000 个文件也只要一次调用）。
 */
function collectLocalFiles() {
  const out = [];
  const SKIP_DIR = new Set(['.git', 'node_modules', '.github']);
  const walk = (dir) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      if (ent.name.startsWith('.') && ent.name !== '.gitignore') continue;
      const abs = path.join(dir, ent.name);
      const rel = path.relative(ROOT, abs).replace(/\\/g, '/');
      if (ent.isDirectory()) {
        if (SKIP_DIR.has(ent.name)) continue;
        // 备份目录（html-bak-20261027-102355 这类）不发布
        if (/bak/i.test(ent.name)) continue;
        walk(abs);
      } else {
        // 下划线开头的是临时探针脚本，不随站点发布
        if (ent.name.startsWith('_')) continue;
        out.push(rel);
      }
    }
  };
  walk(ROOT);

  // 用 git 自己的忽略规则过滤
  //
  // 两个坑：
  //  1. git 默认 core.quotepath=true，非 ASCII 路径会输出成 "\345\256\211..." 这种
  //     C 风格转义，跟本地原始文件名对不上，导致中文名文件（截图）漏过滤。
  //     必须传 -c core.quotepath=false。
  //  2. .gitignore 里的 `data/*.bak` 只匹配以 .bak **结尾**的文件，
  //     而我们的备份是 `xxx.bak-2026-10-22T05-35-01` 这种带时间戳的，
  //     规则管不到，得单独按文件名含 .bak 过滤掉（否则每个 9MB 的备份都会推上去）。
  const listed = out.join('\n');
  const r = spawnSync('git', ['-c', 'core.quotepath=false', 'check-ignore', '--stdin'], {
    cwd: ROOT, input: listed, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024,
  });
  const ignored = new Set(
    (r.stdout || '').split('\n').map((s) => s.trim()).filter(Boolean)
  );
  if (ignored.size) console.log('  .gitignore 排除: ' + ignored.size + ' 个文件');

  const isBackup = (f) => {
    const base = f.split('/').pop();
    // 注意 .bak2 / .bak6 这种带序号的也要拦住
    // （之前只匹配 .bak / .bak- / .bak.，导致 data/admin.html.bak2..6 被推到线上）
    return /\.bak\d*$/i.test(base) || /\.bak-/i.test(base) || /\.bak\./i.test(base)
      || /\.log$/i.test(base) || /\.tmp$/i.test(base) || /\.orig$/i.test(base);
  };
  const backups = out.filter((f) => !ignored.has(f) && isBackup(f)).length;
  if (backups) console.log('  备份/日志文件排除: ' + backups + ' 个');

  return out.filter((f) => !ignored.has(f) && !isBackup(f)).sort();
}

(async () => {
  console.log('=== 读取远端 main ===');
  const refR = await apiRetry('GET', '/repos/' + OWNER + '/' + REPO + '/git/ref/heads/main');
  const remoteSha = refR.json.object.sha;
  const commitR = await apiRetry('GET', '/repos/' + OWNER + '/' + REPO + '/git/commits/' + remoteSha);
  const baseTree = commitR.json.tree.sha;
  console.log('  commit ' + remoteSha.slice(0, 8) + '   tree ' + baseTree.slice(0, 8));

  console.log('\n=== 读取远端文件列表（recursive tree）===');
  const treeR = await apiRetry('GET', '/repos/' + OWNER + '/' + REPO + '/git/trees/' + baseTree + '?recursive=1');
  const remoteFiles = new Map();
  for (const e of treeR.json.tree || []) {
    if (e.type === 'blob') remoteFiles.set(e.path, e.sha);
  }
  console.log('  远端文件数: ' + remoteFiles.size);
  console.log('  远端图片数: ' + [...remoteFiles.keys()].filter((p) => /^assets\//.test(p)).length);

  const local = collectLocalFiles();
  const toUpload = [];
  const identical = [];
  for (const rel of local) {
    const buf = fs.readFileSync(path.join(ROOT, rel));
    const sha = gitBlobSha(buf);
    const remoteShaFile = remoteFiles.get(rel);
    if (remoteShaFile === sha && !ALLOW_DUP) {
      identical.push({ path: rel, size: buf.length });
    } else {
      toUpload.push({ path: rel, size: buf.length, sha, isNew: !remoteShaFile });
    }
  }

  const newFiles = toUpload.filter((f) => f.isNew);
  const changed = toUpload.filter((f) => !f.isNew);
  const totalBytes = toUpload.reduce((s, f) => s + f.size, 0);

  console.log('\n=== 推送计划 ===');
  console.log('  本地文件总数: ' + local.length);
  console.log('  未变化（跳过）: ' + identical.length);
  console.log('  新增: ' + newFiles.length);
  console.log('  修改: ' + changed.length);
  console.log('  需要上传体积: ' + (totalBytes / 1048576).toFixed(2) + ' MB');
  console.log('');
  console.log('  ── 新增 ──');
  newFiles.forEach((f) => console.log('    ' + (f.size / 1024).toFixed(0).padStart(7) + ' KB  ' + f.path));
  console.log('  ── 修改 ──');
  changed.forEach((f) => console.log('    ' + (f.size / 1024).toFixed(0).padStart(7) + ' KB  ' + f.path));

  if (!toUpload.length) { console.log('\n远端已是最新，无需推送。'); return; }
  if (!GO) { console.log('\n（dry-run。加 --go 才真正提交）'); return; }

  // ── 上传 blob ──
  console.log('\n=== 上传 blob（并发 ' + CONCURRENCY + '）===');
  const results = new Array(toUpload.length);
  let cursor = 0, done = 0, failed = 0;

  async function worker() {
    while (true) {
      const i = cursor++;
      if (i >= toUpload.length) return;
      const f = toUpload[i];
      try {
        const buf = fs.readFileSync(path.join(ROOT, f.path));
        const r = await apiRetry('POST', '/repos/' + OWNER + '/' + REPO + '/git/blobs', {
          content: buf.toString('base64'),
          encoding: 'base64',
        }, f.path);
        results[i] = { path: f.path, mode: '100644', type: 'blob', sha: r.json.sha };
        done++;
        console.log('  [' + done + '/' + toUpload.length + '] ' + f.path);
      } catch (err) {
        failed++;
        console.log('  ✗ 失败: ' + f.path + '  ' + err.message);
      }
    }
  }
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));

  if (failed > 0) {
    console.log('\n有 ' + failed + ' 个文件上传失败，为避免半成品提交已中止。可重跑（会重新校验）。');
    process.exit(1);
  }

  // ── 建 tree（基于远端现有 tree，逐条累加，绝不删除已有文件）──
  console.log('\n=== 创建 tree（base_tree 打补丁，保留全部远端图片）===');
  let curTree = baseTree;
  for (let i = 0; i < results.length; i += TREE_CHUNK) {
    const chunk = results.slice(i, i + TREE_CHUNK).map((r) => ({
      path: r.path, mode: r.mode, type: r.type, sha: r.sha,
    }));
    const tr = await apiRetry('POST', '/repos/' + OWNER + '/' + REPO + '/git/trees', {
      base_tree: curTree,
      tree: chunk,
    }, results[i].path);
    curTree = tr.json.sha;
    if ((i + 1) % 10 === 0 || i + 1 === results.length) {
      console.log('  ' + (i + 1) + '/' + results.length + '  → tree ' + curTree.slice(0, 8));
    }
  }
  console.log('  最终 tree: ' + curTree);

  // ── 建 commit ──
  const msg = [
    'Add Graff jewellery module: 566 products, 1,595 images',
    '',
    '通过 GitHub Git Data API 提交（基于远端现有 tree 打补丁，不删除任何已有图片）。',
    '',
    '新品牌模块：Graff（格拉夫）',
    '- 站点来源：graff.cn/cn-zh（jp-ja 会按 IP 跳转到中国站，中文名 + 人民币价）',
    '- 566 件商品，来自 sitemap + 分类页翻页补漏；商品页解析 JSON-LD',
    '- 11 个一级分类：戒指 130 / 耳环 124 / 项链和吊坠 113 / 手链和手镯 91 /',
    '  订婚戒指 53 / 婚戒 28 / 腕表 14 / 男士精品 7 / 香水 4 / 高级珠宝 1 / 品牌书籍 1',
    '- 二级维度：系列（series）、宝石（gem）、材质（metal）',
    '- 1,595 张图片（每件最多 3 张，sw=800）',
    '',
    '前端：',
    '- 新增 graff.html 品牌页（搜索/排序/分类标签/二级筛选/购物车/详情弹窗）',
    '- index.html 加第 08 张品牌卡片；8 品牌 / 6,230 商品',
    '- cart.js BRAND_RATE 加 graff: 1.2（CN¥ ×1.2，同 Beautylish）',
    '- catalog.js DIM_LABELS/DIM_KEYS 加 gem(宝石)/metal(材质)',
    '- admin.html BRAND_DATA 加 graff（订单商品可弹出详情）',
    '- 7 个品牌页资源版本统一 bump（v=20261226）',
    '',
    '脚本：scripts/graff-scrape.js（--list/--pages/--images/--build 分段可重跑）',
  ].join('\n');

  const cR = await apiRetry('POST', '/repos/' + OWNER + '/' + REPO + '/git/commits', {
    message: msg,
    tree: curTree,
    parents: [remoteSha],
  });
  console.log('\n=== 新 commit: ' + cR.json.sha + ' ===');

  const uR = await apiRetry('PATCH', '/repos/' + OWNER + '/' + REPO + '/git/refs/heads/main', {
    sha: cR.json.sha,
    force: false,
  });
  console.log('  更新 main: HTTP ' + uR.status + '  →  ' + (uR.json && uR.json.object ? uR.json.object.sha.slice(0, 8) : ''));

  console.log('\n✅ 推送完成。远端 main = ' + cR.json.sha.slice(0, 8));
  console.log('   上传 ' + toUpload.length + ' 个文件（' + (totalBytes / 1048576).toFixed(2) + ' MB），未删除任何远端文件。');
})().catch((e) => { console.error('\n失败: ' + e.message); process.exit(1); });
