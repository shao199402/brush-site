#!/usr/bin/env node
'use strict';
/**
 * Graff（格拉夫）珠宝商品抓取
 * ═══════════════════════════════════════════════════════════════════
 * 站点：https://www.graff.cn/cn-zh/（Salesforce Commerce Cloud / Demandware）
 *
 * 为什么用中国站而不是 graff.com/jp-ja：
 *   · 从中文网络访问 graff.com/jp-ja 会被 302 到 graff.cn/cn-zh（按 IP 地区跳转）
 *   · 中国站本身是中文商品名 + 人民币价格，正好适合本站
 *
 * 抓取策略：
 *   1. sitemap_0/1.xml → 全部商品 URL
 *   2. 主分类页（戒指/项链/耳环/…）翻页补漏，拿到 sitemap 没有的商品
 *   3. 每个商品页解析 JSON-LD（name / description / image / category /
 *      material / color / size / additionalProperty / offers）
 *   4. 下载商品图（sw=800，控制在 3 张以内）到 assets/graff/
 *   5. 产出 graff-data.js（window.PRODUCTS）
 *
 * 用法：
 *   node scripts/graff-scrape.js              全量
 *   node scripts/graff-scrape.js --list       只抓商品清单
 *   node scripts/graff-scrape.js --pages      只抓商品详情
 *   node scripts/graff-scrape.js --images     只下载图片
 *   node scripts/graff-scrape.js --build      只生成 graff-data.js
 *   node scripts/graff-scrape.js --limit=10   限量（调试）
 */

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const DATA = path.join(ROOT, 'data');
const CACHE = path.join(DATA, 'graff-cache');
const IMG_DIR = path.join(ROOT, 'assets', 'graff');

const ORIGIN = 'https://www.graff.cn';
const LIST_FILE = path.join(DATA, 'graff-list.json');
const RAW_FILE = path.join(DATA, 'graff-raw.json');
const OUT_FILE = path.join(ROOT, 'graff-data.js');

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const args = process.argv.slice(2);
const FLAG = (n) => args.includes('--' + n);
const getArg = (n, d) => {
  const a = args.find((x) => x.startsWith('--' + n + '='));
  return a ? a.slice(n.length + 3) : d;
};
const LIMIT = Number(getArg('limit', '0')) || 0;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ───────────────── HTTP（带 cookie 的手动重定向）───────────────── */

const jar = new Map();
const cookieHeader = () => [...jar].map(([k, v]) => k + '=' + v).join('; ');
function absorb(sc) {
  if (!sc) return;
  for (const part of sc.split(/,(?=[^;,]+=)/)) {
    const m = part.trim().match(/^([^=]+)=([^;]*)/);
    if (m) jar.set(m[1].trim(), m[2]);
  }
}

async function httpGet(url, { tries = 3, asText = true } = {}) {
  for (let i = 0; i < tries; i++) {
    try {
      let cur = url;
      for (let hop = 0; hop < 12; hop++) {
        const r = await fetch(cur, {
          redirect: 'manual',
          headers: {
            'User-Agent': UA,
            'Accept': asText ? 'text/html,application/xhtml+xml,*/*;q=0.8' : '*/*',
            'Accept-Language': 'zh-CN,zh;q=0.9',
            ...(cookieHeader() ? { Cookie: cookieHeader() } : {}),
          },
          signal: AbortSignal.timeout(60000),
        });
        absorb(r.headers.get('set-cookie'));
        const loc = r.headers.get('location');
        if (loc && r.status >= 300 && r.status < 400) { cur = new URL(loc, cur).href; continue; }
        if (asText) return { status: r.status, url: cur, text: await r.text() };
        return { status: r.status, url: cur, buffer: Buffer.from(await r.arrayBuffer()), type: r.headers.get('content-type') || '' };
      }
      throw new Error('重定向过多');
    } catch (e) {
      if (i === tries - 1) throw e;
      await sleep(1500 * (i + 1));
    }
  }
}

/* ───────────────── 阶段 1：商品清单 ───────────────── */

const MAIN_CATEGORIES = [
  ['戒指', '/cn-zh/jewellery-collections/view-by-category/rings/'],
  ['项链和吊坠', '/cn-zh/jewellery-collections/view-by-category/necklaces-pendants/'],
  ['耳环', '/cn-zh/jewellery-collections/view-by-category/earrings/'],
  ['耳钉', '/cn-zh/jewellery-collections/view-by-category/stud-earrings/'],
  ['手链和手镯', '/cn-zh/jewellery-collections/view-by-category/bracelets-bangles/'],
  ['腕表', '/cn-zh/jewellery-collections/view-by-category/watches/'],
  ['男士精品', '/cn-zh/jewellery-collections/view-by-category/mens-jewellery/'],
];

function pidOf(url) {
  const m = String(url).match(/\/([A-Z0-9]+_[A-Z0-9]+)(?:_[A-Z0-9]+)?\.html/i);
  return m ? m[1].toUpperCase() : '';
}
function absUrl(href) {
  try { return new URL(href, ORIGIN).href; } catch { return ''; }
}

function extractProductLinks(html) {
  const out = new Map();
  const re = /href="(\/cn-zh\/[^"#]+\.html)"/g;
  let m;
  while ((m = re.exec(html)) !== null) {
    const url = absUrl(m[1]);
    const pid = pidOf(url);
    if (pid && !out.has(pid)) out.set(pid, url);
  }
  return out;
}

async function crawlList() {
  fs.mkdirSync(DATA, { recursive: true });
  const products = new Map();

  console.log('=== 1) sitemap ===');
  for (const sm of ['https://www.graff.com/jp-ja/sitemap_0.xml', 'https://www.graff.com/jp-ja/sitemap_1.xml']) {
    try {
      const r = await httpGet(sm, { tries: 2 });
      const locs = [...r.text.matchAll(/<loc>([^<]+)<\/loc>/g)].map((x) => x[1].trim());
      let n = 0;
      for (const u of locs) {
        const pid = pidOf(u);
        if (!pid) continue;
        if (!products.has(pid)) { products.set(pid, { url: u, categories: [] }); n++; }
      }
      console.log('  ' + sm.split('/').pop() + '  HTTP ' + r.status + '  URL ' + locs.length + '  新增商品 ' + n);
    } catch (e) {
      console.log('  ' + sm.split('/').pop() + '  失败: ' + e.message.slice(0, 50));
    }
  }

  console.log('\n=== 2) 分类页补漏 ===');
  await httpGet(ORIGIN + '/cn-zh/home/?nh=true').catch(() => {});

  for (const [name, pathname] of MAIN_CATEGORIES) {
    try {
      const first = await httpGet(ORIGIN + pathname);
      const found = extractProductLinks(first.text);
      let added = 0;
      for (const [pid, url] of found) {
        if (!products.has(pid)) { products.set(pid, { url, categories: [name] }); added++; }
        else if (!products.get(pid).categories.includes(name)) products.get(pid).categories.push(name);
      }

      const cgidM = first.text.match(/cgid=([A-Za-z0-9_]+)/);
      const totalM = first.text.match(/(\d+)\s*款/);
      const total = totalM ? Number(totalM[1]) : 0;
      let pageSize = 40;
      const psM = first.text.match(/data-page-size="(\d+)"/);
      if (psM) pageSize = Number(psM[1]);

      let start = pageSize;
      let pages = 1;
      while (cgidM && total && start < total + pageSize && pages < 30) {
        const ajaxUrl = ORIGIN + '/on/demandware.store/Sites-Graff_CN-Site/zh_CN/Search-ShowAjax?cgid=' +
          cgidM[1] + '&start=' + start;
        try {
          const r = await httpGet(ajaxUrl);
          const more = extractProductLinks(r.text);
          if (!more.size) break;
          let newCount = 0;
          for (const [pid, url] of more) {
            if (!products.has(pid)) { products.set(pid, { url, categories: [name] }); added++; newCount++; }
          }
          console.log('    ' + name + ' 第 ' + (start / pageSize + 1) + ' 页: ' + more.size + ' 个（新 ' + newCount + '）');
          start += pageSize;
          pages++;
          await sleep(400);
        } catch (e) { console.log('    ' + name + ' 翻页失败: ' + e.message.slice(0, 40)); break; }
      }
      console.log('  ' + name.padEnd(8) + ' 首屏 ' + found.size + ' 个，补漏新增 ' + added + '，总计 ' + total + ' 款');
      await sleep(400);
    } catch (e) {
      console.log('  ' + name + ' 失败: ' + e.message.slice(0, 60));
    }
  }

  const out = [...products.entries()].map(([pid, v]) => ({ pid, url: v.url, categories: v.categories }));
  fs.writeFileSync(LIST_FILE, JSON.stringify(out, null, 1), 'utf8');
  console.log('\n商品清单: ' + out.length + ' 个 → ' + path.relative(ROOT, LIST_FILE));
  return out;
}

/* ───────────────── 阶段 2：商品详情（JSON-LD）───────────────── */

function parseProductPage(html, url) {
  const ldM = html.match(/<script[^>]+application\/ld\+json[^>]*>([\s\S]*?)<\/script>/);
  if (!ldM) return null;
  let j;
  try { j = JSON.parse(ldM[1]); } catch { return null; }

  const clean = (s) => String(s == null ? '' : s).replace(/&quot;/g, '"').replace(/&amp;/g, '&')
    .replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/\s+/g, ' ').trim();

  const offers = j.offers || {};
  let price = '';
  if (offers.price != null) price = 'CN¥' + Number(offers.price).toLocaleString('zh-CN');
  else if (offers.lowPrice != null) {
    const lo = Number(offers.lowPrice), hi = Number(offers.highPrice);
    price = 'CN¥' + lo.toLocaleString('zh-CN') + (hi && hi !== lo ? ' - CN¥' + hi.toLocaleString('zh-CN') : '');
  }

  const props = (Array.isArray(j.additionalProperty) ? j.additionalProperty : [])
    .map((p) => ({ name: clean(p.name), value: clean(p.value) }))
    .filter((p) => p.name && p.value);

  const images = (Array.isArray(j.image) ? j.image : j.image ? [j.image] : []).map(clean).filter(Boolean);

  return {
    pid: pidOf(url) || clean(j.sku),
    sku: clean(j.sku),
    mpn: clean(j.mpn),
    name: clean(j.name),
    url: clean(j.url) || url,
    description: clean(j.description),
    category: clean(j.category),
    material: clean(j.material),
    color: clean(j.color),
    size: clean(j.size),
    props,
    images,
    price,
    priceCurrency: clean(offers.priceCurrency),
    priceLow: offers.lowPrice != null ? Number(offers.lowPrice) : (offers.price != null ? Number(offers.price) : null),
    priceHigh: offers.highPrice != null ? Number(offers.highPrice) : (offers.price != null ? Number(offers.price) : null),
  };
}

async function crawlProduct(list, raw) {
  fs.mkdirSync(CACHE, { recursive: true });
  let done = 0, failed = 0, added = 0;
  const total = list.length;
  const toDo = list.filter((p) => {
    if (FLAG('fresh')) return true;
    return !raw[p.pid];
  });
  console.log('待抓商品页: ' + toDo.length + ' / ' + total + '（已有 ' + Object.keys(raw).length + '）');

  async function worker(queue) {
    while (queue.length) {
      const item = queue.shift();
      const pid = item.pid;
      try {
        const cacheFile = path.join(CACHE, pid + '.html');
        let html;
        if (fs.existsSync(cacheFile)) html = fs.readFileSync(cacheFile, 'utf8');
        else {
          const r = await httpGet(item.url);
          html = r.text;
          fs.writeFileSync(cacheFile, html, 'utf8');
          await sleep(350);
        }
        const p = parseProductPage(html, item.url);
        if (!p) { failed++; console.log('  ✗ 无 JSON-LD: ' + pid); continue; }
        raw[pid] = p;
        added++;
      } catch (e) {
        failed++;
        console.log('  ✗ ' + pid + ' ' + e.message.slice(0, 60));
      }
      done++;
      if (done % 25 === 0) {
        fs.writeFileSync(RAW_FILE, JSON.stringify(raw), 'utf8');
        console.log('  进度 ' + done + '/' + toDo.length + '（成功 ' + added + '，失败 ' + failed + '）');
      }
    }
  }

  const queue = toDo.slice();
  await Promise.all([worker(queue), worker(queue), worker(queue)]);
  fs.writeFileSync(RAW_FILE, JSON.stringify(raw), 'utf8');
  console.log('商品详情完成: 成功 ' + added + '，失败 ' + failed + '，累计 ' + Object.keys(raw).length);
  return raw;
}

/* ───────────────── 阶段 3：图片 ───────────────── */

function imgName(pid, i) { return pid.toLowerCase() + '-' + (i + 1) + '.jpg'; }

async function downloadImages(raw) {
  fs.mkdirSync(IMG_DIR, { recursive: true });
  const jobs = [];
  for (const pid of Object.keys(raw)) {
    const p = raw[pid];
    const imgs = (p.images || []).slice(0, 3);
    imgs.forEach((u, i) => jobs.push({ pid, i, url: u }));
  }
  console.log('图片任务: ' + jobs.length + ' 张（每件最多 3 张）');
  let done = 0, skip = 0, ok = 0, fail = 0;

  async function worker(queue) {
    while (queue.length) {
      const j = queue.shift();
      const file = path.join(IMG_DIR, imgName(j.pid, j.i));
      if (fs.existsSync(file) && fs.statSync(file).size > 1000) { skip++; done++; continue; }
      try {
        const url = j.url.replace(/([?&])sw=\d+/, '$1sw=800').replace(/([?&])sh=\d+/, '$1sh=800');
        const r = await httpGet(url, { asText: false, tries: 2 });
        if (r.status !== 200 || !r.buffer || r.buffer.length < 500) throw new Error('HTTP ' + r.status);
        fs.writeFileSync(file, r.buffer);
        ok++;
        await sleep(120);
      } catch (e) {
        fail++;
        if (fail <= 10) console.log('  ✗ 图片 ' + imgName(j.pid, j.i) + ' ' + e.message.slice(0, 40));
      }
      done++;
      if (done % 100 === 0) console.log('  图片进度 ' + done + '/' + jobs.length + '（成功 ' + ok + '，跳过 ' + skip + '，失败 ' + fail + '）');
    }
  }

  const queue = jobs.slice();
  await Promise.all([worker(queue), worker(queue), worker(queue), worker(queue)]);
  console.log('图片完成: 成功 ' + ok + '，跳过 ' + skip + '，失败 ' + fail);
}

/* ───────────────── 阶段 4：生成 graff-data.js ───────────────── */

function classify(p, url) {
  const u = String(url || p.url || '');
  const segs = String(p.category || '').split(' > ').map((s) => s.trim()).filter(Boolean);
  const name = String(p.name || '');

  if (/\/fragrance\//.test(u)) return { level1: '香水', collection: '' };
  if (/\/book\//.test(u)) return { level1: '品牌书籍', collection: '' };

  const s0 = segs[0] || '';
  const s1 = segs[1] || '';
  const s2 = segs[2] || '';
  const s3 = segs[3] || '';

  if (s0 === '珠宝系列') {
    if (s1 === '浏览系列') {
      let leaf = s3;
      if (leaf === '耳钉') leaf = '耳环';
      if (leaf === '手链' || leaf === 'Bracelets') leaf = '手链和手镯';
      if (leaf) return { level1: leaf, collection: s2 };
      return { level1: guessByType(name, s2), collection: s2 };
    }
    if (s1 === '浏览类别') {
      if (s3) return { level1: s2, collection: s3 };
      return { level1: s2 || '其他', collection: s2 };
    }
    if (s1 === '按金属选购') {
      return { level1: /婚戒/.test(name) ? '婚戒' : (s2 || '其他'), collection: '' };
    }
  }

  if (s0 === '订婚及婚嫁系列') {
    if (s1 === '订婚珠宝系列') return { level1: '订婚戒指', collection: s3 };
    if (s1 === '婚嫁珠宝系列') return { level1: s2 || '婚戒', collection: s3 };
  }

  if (s0 === '赠礼') return { level1: '赠礼', collection: s1 };
  if (s0 === '刊物') return { level1: '品牌书籍', collection: '' };
  if (s0 === '高级珠宝') return { level1: '高级珠宝', collection: s2 || s1 };

  if (s3) return { level1: s3, collection: s2 };
  if (s2) return { level1: s2, collection: '' };
  if (s1) return { level1: s1, collection: '' };
  return { level1: '其他', collection: '' };
}

function guessByType(name, collection) {
  if (/戒指|戒环/.test(name)) return '戒指';
  if (/耳环|耳钉|耳扣|耳骨/.test(name)) return '耳环';
  if (/吊坠|项链/.test(name)) return '项链和吊坠';
  if (/手链|手镯|手串/.test(name)) return '手链和手镯';
  if (/腕表|手表/.test(name)) return '腕表';
  if (/香水/.test(name)) return '香水';
  return '其他';
}

function splitList(s) {
  return String(s || '').split(/[,，、]/).map((x) => x.trim()).filter((x) => x && x !== '无宝石');
}

function buildData(raw, list) {
  const listByPid = new Map(list.map((x) => [x.pid, x]));
  const products = [];

  for (const pid of Object.keys(raw).sort()) {
    const p = raw[pid];
    const meta = listByPid.get(pid) || {};
    const handle = 'graff-' + pid.toLowerCase();
    const { level1, collection } = classify(p, meta.url || p.url);

    const gem = splitList((p.props.find((x) => /宝石/.test(x.name)) || {}).value || '');
    const metal = splitList(p.material || '');
    const dimensions = {};
    if (collection) dimensions.series = [collection];
    if (gem.length) dimensions.gem = gem;
    if (metal.length) dimensions.metal = metal;

    const localImgs = (p.images || []).slice(0, 3)
      .map((_, i) => 'assets/graff/' + imgName(pid, i));
    const existing = localImgs.filter((rel) => fs.existsSync(path.join(ROOT, rel)));

    const rows = [];
    if (p.material) rows.push(['材质', p.material]);
    if (p.color) rows.push(['颜色', p.color]);
    if (p.size) rows.push(['尺寸', p.size]);
    p.props.forEach((x) => rows.push([x.name, x.value]));
    const detailHtml = '<p>' + String(p.description || '').split(/\n+/).map((s) => s.trim()).filter(Boolean).join('</p><p>') + '</p>'
      + (rows.length ? '<table class="sstable"><tbody>' + rows.map(([k, v]) => '<tr><th>' + k + '</th><td>' + v + '</td></tr>').join('') + '</tbody></table>' : '');

    products.push({
      title: p.name,
      type: collection || level1,
      price: p.price || '价格待询',
      image: existing[0] || '',
      images: existing,
      desc: p.description,
      detail: [p.description, ...rows.map(([k, v]) => k + '：' + v)].join(' '),
      detailHtml,
      handle,
      sku: p.sku,
      categories: String(p.category || '').split(' > ').filter(Boolean),
      level1,
      dimensions,
    });
  }

  return products;
}

/* ───────────────── 主流程 ───────────────── */

(async () => {
  fs.mkdirSync(DATA, { recursive: true });
  const only = { list: FLAG('list'), pages: FLAG('pages'), images: FLAG('images'), build: FLAG('build') };
  const anyOnly = only.list || only.pages || only.images || only.build;
  const all = !anyOnly;

  let list = [];
  if (fs.existsSync(LIST_FILE) && !FLAG('fresh')) list = JSON.parse(fs.readFileSync(LIST_FILE, 'utf8'));
  if (all || only.list) {
    list = await crawlList();
  }
  if (!list.length) { console.log('没有商品清单，先跑 --list'); return; }

  let raw = {};
  if (fs.existsSync(RAW_FILE) && !FLAG('fresh')) raw = JSON.parse(fs.readFileSync(RAW_FILE, 'utf8'));

  if (all || only.pages) {
    const target = LIMIT ? list.slice(0, LIMIT) : list;
    raw = await crawlProduct(target, raw);
  }

  if (all || only.images) {
    await downloadImages(raw);
  }

  if (all || only.build) {
    const products = buildData(raw, list);
    fs.writeFileSync(OUT_FILE, 'window.PRODUCTS = ' + JSON.stringify(products) + ';\n', 'utf8');
    console.log('\n生成 ' + path.relative(ROOT, OUT_FILE) + ': ' + products.length + ' 件商品');
    const l1 = {};
    products.forEach((p) => { l1[p.level1] = (l1[p.level1] || 0) + 1; });
    console.log('一级分类: ' + JSON.stringify(l1));
  }
})().catch((e) => { console.error('失败: ' + e.message); process.exit(1); });
