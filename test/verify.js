/* Independent verification of the tool page.
 *
 * 1. officialFee() re-implements the fee rules from the official sources with
 *    explicit per-category branches — deliberately NOT the tier-loop shape the
 *    page uses — and is checked against the page's fees.json model over a dense
 *    price grid.
 * 2. trueMinPrice() finds the reverse-solve answer by brute-force scan, and is
 *    checked against solvePrice()'s analytic segments.
 * 3. The real page is then driven in a browser and its rendered numbers are
 *    compared against these expectations.
 */
const fs = require('fs');
const path = require('path');
const http = require('http');
const { chromium } = require('playwright');

const DIR = path.join(__dirname, '..', 'rieki');
const DATA = JSON.parse(fs.readFileSync(path.join(DIR, 'fees.json'), 'utf8'));

let pass = 0, fail = 0;
function check(name, got, want) {
  const ok = got === want;
  if (ok) pass++; else { fail++; console.log(`  FAIL ${name}: got ${got}, want ${want}`); }
  return ok;
}

/* ---------- 1. independent fee model ---------- */

const AMZ_84 = ['エレクトロニクス', 'パソコン・周辺機器', '家電・カメラ'];
const AMZ_104 = ['スポーツ', 'おもちゃ・ホビー'];

function officialFee(mallId, cat, price) {
  if (!(price > 0)) return 0;
  if (mallId === 'amazon') {
    if (cat === '本・CD・DVD') return Math.round(price * 0.154);   // media: no 5% rule, no floor
    let r;
    if (price <= 750) r = 0.05;
    else if (cat === 'ビューティー') r = price <= 1500 ? 0.084 : 0.104;
    else if (cat === '服・ファッション小物') r = price <= 2500 ? 0.084 : 0.124;
    else if (AMZ_84.includes(cat)) r = 0.084;
    else if (AMZ_104.includes(cat)) r = 0.104;
    else r = 0.154;                                                // ホーム・キッチン / その他
    return Math.max(Math.round(price * r), 30);
  }
  if (mallId === 'rakuten') {
    const r = cat === 'スタンダードプラン' ? 0.07 : cat === 'がんばれ!プラン' ? 0.09 : 0.08;
    return Math.round(price * r);
  }
  return Math.round(price * 0.10);
}

/* The model under test is lifted out of index.html between the /*<model>*/ /*
   markers, so this suite always exercises the code that actually ships. */
const HTML = fs.readFileSync(path.join(DIR, 'index.html'), 'utf8');
const block = HTML.match(/\/\*<model>\*\/([\s\S]*?)\/\*<\/model>\*\//);
if (!block) { console.log('FAIL: model block not found in index.html'); process.exit(1); }
const MODEL = new Function(block[1] + '\nreturn { rateAt: rateAt, feeAt: feeAt, calc: calc, solvePrice: solvePrice };')();
const modelFee = MODEL.feeAt;
const calc = MODEL.calc;
const solvePrice = MODEL.solvePrice;

console.log('[1] fee model vs official rules, price grid');
const GRID = [];
for (let p = 1; p <= 3000; p++) GRID.push(p);
[3500, 4000, 5000, 9999, 12500, 50000, 123456].forEach(p => GRID.push(p));
let gridFails = 0;
for (const mall of DATA.malls) {
  for (const cat of mall.categories) {
    const catName = mall.id === 'mercari' ? '一律' : cat.label;
    for (const p of GRID) {
      const a = modelFee(cat, p), b = officialFee(mall.id, catName, p);
      if (a !== b) {
        if (gridFails < 5) console.log(`  FAIL ${mall.label}/${cat.label} @¥${p}: model ${a}, official ${b}`);
        gridFails++;
      }
    }
  }
}
if (gridFails === 0) { pass++; console.log(`  OK  ${DATA.malls.reduce((n, m) => n + m.categories.length, 0)} categories × ${GRID.length} prices`); }
else { fail++; console.log(`  ${gridFails} mismatches`); }

/* ---------- 2. named edge cases ---------- */

console.log('[2] edge cases');
const amazon = DATA.malls.find(m => m.id === 'amazon');
const cat = l => amazon.categories.find(c => c.label === l);

check('750円 ホーム・キッチン = 5%', modelFee(cat('ホーム・キッチン'), 750), 38);
check('751円 ホーム・キッチン = 15.4%', modelFee(cat('ホーム・キッチン'), 751), 116);
check('最低手数料30円が効く (¥500→5%=25→30)', modelFee(cat('エレクトロニクス'), 500), 30);
check('¥601で下限を抜ける (5%=30.05→30)', modelFee(cat('エレクトロニクス'), 601), 30);
check('¥700 5%=35 > 下限30', modelFee(cat('エレクトロニクス'), 700), 35);
check('本・CD・DVDは750円特例なし', modelFee(cat('本・CD・DVD'), 500), 77);
check('本・CD・DVDは下限30円なし (¥100→15.4)', modelFee(cat('本・CD・DVD'), 100), 15);
check('ビューティー ¥1,500 = 8.4%', modelFee(cat('ビューティー'), 1500), 126);
check('ビューティー ¥1,501 = 10.4%', modelFee(cat('ビューティー'), 1501), 156);
check('服 ¥2,500 = 8.4%', modelFee(cat('服・ファッション小物'), 2500), 210);
check('服 ¥2,501 = 12.4%', modelFee(cat('服・ファッション小物'), 2501), 310);
check('0円は手数料0', modelFee(cat('ホーム・キッチン'), 0), 0);
check('段階制フラグは服のみ', amazon.categories.filter(c => c.marginal).map(c => c.label).join(','), '服・ファッション小物');

/* ---------- 3. reverse solve ---------- */

/* Brute force: smallest integer price whose margin reaches the target.
   p(1-margin) >= fixed + fee >= fixed, so floor(fixed/(1-margin)) is a hard
   lower bound and the scan can start there. Returns {p, to} where `to` is how
   far the scan looked, so an unreachable answer can be told from a short scan. */
function trueMinPrice(c, cost, ship, other, margin, span = 400000) {
  const fixed = cost + ship + other;
  if (!(fixed > 0) || !(margin < 1)) return { p: null, to: 0 };
  const start = Math.max(1, Math.floor(fixed / (1 - margin)) - 5);
  const to = start + span;
  for (let p = start; p <= to; p++) {
    const r = calc(c, p, cost, ship, other);
    if (r.margin !== null && r.margin >= margin - 1e-9) return { p, to };
  }
  return { p: null, to };
}


console.log('[3] reverse solve vs brute force');
let rsFails = 0, rsRuns = 0;
const COSTS = [[100, 0, 0], [300, 100, 0], [1200, 350, 50], [5000, 500, 200], [30000, 1000, 500]];
const TARGETS = [0, 0.05, 0.1, 0.15, 0.2, 0.25, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9];
for (const mall of DATA.malls) {
  for (const c of mall.categories) {
    for (const [cost, ship, other] of COSTS) {
      for (const t of TARGETS) {
        rsRuns++;
        const got = solvePrice(c, cost, ship, other, t);
        const { p: want, to } = trueMinPrice(c, cost, ship, other, t);
        /* consistent either when they agree, or when the scan simply didn't reach that far */
        const okRun = got === want || (want === null && got !== null && got > to);
        if (!okRun) {
          if (rsFails < 8) console.log(`  FAIL ${mall.label}/${c.label} 原価${cost}+${ship}+${other} 目標${(t * 100).toFixed(0)}%: solver ${got}, brute ${want} (scanned to ${to})`);
          rsFails++;
        }
        /* whatever it returns must clear the target, and one yen less must not */
        if (got !== null) {
          const a = calc(c, got, cost, ship, other), b = calc(c, got - 1, cost, ship, other);
          if (!(a.margin >= t - 1e-9)) { rsFails++; console.log(`  FAIL ${mall.label}/${c.label}: ¥${got} does not reach ${t}`); }
          if (got > 1 && b.margin !== null && b.margin >= t - 1e-9) { rsFails++; console.log(`  FAIL ${mall.label}/${c.label}: ¥${got - 1} also reaches ${t}`); }
        }
      }
    }
  }
}
if (rsFails === 0) { pass++; console.log(`  OK  ${rsRuns} combinations, minimal and target-clearing`); }
else { fail++; console.log(`  ${rsFails} mismatches over ${rsRuns} combinations`); }

console.log('[4] unreachable targets');
check('料率15.4%で利益率85%は不可', solvePrice(cat('ホーム・キッチン'), 1000, 0, 0, 0.85), null);
check('原価0なら解なし', solvePrice(cat('ホーム・キッチン'), 0, 0, 0, 0.2), null);
check('料率15.4%で利益率84.5%は可', solvePrice(cat('ホーム・キッチン'), 1000, 0, 0, 0.845) > 0, true);

console.log('[5] 単体のHTML文書として成立しているか');
check('doctype がある', /^<!doctype html>/i.test(HTML.trim()), true);
check('charset を自前で宣言している', /<meta\s+charset=["']?utf-8/i.test(HTML), true);
check('viewport を自前で宣言している', /<meta\s+name=["']viewport["']/i.test(HTML), true);
check('lang="ja" がある', /<html[^>]*\slang=["']ja["']/i.test(HTML), true);
check('body の margin を自前で打ち消している', /body\s*\{\s*margin:\s*0/.test(HTML), true);

/* ---------- 6. drive the real page ---------- */

(async () => {
  console.log('[6] 実画面での照合');
  const server = http.createServer((req, res) => {
    const f = req.url === '/' ? 'index.html' : req.url.replace(/^\//, '').split('?')[0];
    const p = path.join(DIR, path.basename(f));
    if (!fs.existsSync(p)) { res.writeHead(404); res.end(); return; }
    res.writeHead(200, { 'Content-Type': f.endsWith('.json') ? 'application/json' : 'text/html' });
    res.end(fs.readFileSync(p));
  }).listen(8731);

  const browser = await chromium.launch();
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(String(e)));
  page.on('console', m => {
    /* the container proxies HTTPS, so Google Fonts cannot load in this harness */
    if (m.type() === 'error' && !/ERR_TUNNEL_CONNECTION_FAILED|fonts\.googleapis/.test(m.text())) errors.push(m.text());
  });
  await page.goto('http://127.0.0.1:8731/', { waitUntil: 'networkidle' });

  check('ブラウザが UTF-8 と解釈する', await page.evaluate(() => document.characterSet), 'UTF-8');
  check('日本語が化けていない', (await page.textContent('h1')).includes('物販の利益'), true);

  const money = s => parseInt(String(s).replace(/[^0-9]/g, ''), 10) * (String(s).indexOf('−') === 0 ? -1 : 1);

  async function setFields(o) {
    for (const [k, v] of Object.entries(o)) await page.fill('#' + k, String(v));
    await page.waitForTimeout(40);
  }

  /* default state */
  let big = await page.textContent('#out .big');
  let pill = await page.textContent('#out .pill');
  let exp = calc(cat('ホーム・キッチン'), 2980, 1200, 350, 50);
  check('初期表示 利益', money(big), exp.profit);
  check('初期表示 利益率', pill.trim().split(' ')[0], (exp.margin * 100).toFixed(1) + '%');

  /* a loss */
  await setFields({ price: 900, cost: 1200, ship: 350, other: 50 });
  exp = calc(cat('ホーム・キッチン'), 900, 1200, 350, 50);
  check('赤字ケース 利益', money(await page.textContent('#out .big')), exp.profit);
  check('赤字ケースは neg クラス', await page.getAttribute('#out .big', 'class'), 'big neg');

  /* 750-yen rule through the UI */
  await setFields({ price: 750, cost: 300, ship: 0, other: 0 });
  exp = calc(cat('ホーム・キッチン'), 750, 300, 0, 0);
  check('¥750の5%特例 利益', money(await page.textContent('#out .big')), exp.profit);
  check('¥750の適用料率表示', (await page.textContent('#out .bd')).includes('5.0%'), true);

  /* marginal-rate warning */
  await page.selectOption('#cat', { label: '服・ファッション小物' });
  await page.waitForTimeout(40);
  check('段階制の注意が出る', (await page.textContent('#out')).includes('段階制'), true);
  await page.selectOption('#cat', { label: 'ホーム・キッチン' });

  /* mall switch repopulates the second select */
  await page.selectOption('#mall', 'rakuten');
  await page.waitForTimeout(40);
  check('楽天に切り替えるとプラン一覧になる', await page.textContent('#cat-label'), '出店プラン');
  await setFields({ price: 2980, cost: 1200, ship: 350, other: 50 });
  exp = calc(DATA.malls.find(m => m.id === 'rakuten').categories[0], 2980, 1200, 350, 50);
  check('楽天スタンダード 利益', money(await page.textContent('#out .big')), exp.profit);
  await page.selectOption('#mall', 'amazon');
  await page.waitForTimeout(40);

  /* reverse solve tab */
  await page.click('#tab-price');
  await page.waitForTimeout(40);
  check('逆算タブで売値欄が隠れる', await page.getAttribute('#f-price', 'hidden') !== null, true);
  await page.selectOption('#cat', { label: 'ホーム・キッチン' });
  for (const [c, s, o, t] of [[1200, 350, 50, 25], [300, 100, 0, 10], [5000, 500, 200, 40], [100, 0, 0, 5]]) {
    await setFields({ cost: c, ship: s, other: o, target: t });
    const want = trueMinPrice(cat('ホーム・キッチン'), c, s, o, t / 100).p;
    check(`逆算 原価${c} 目標${t}%`, money(await page.textContent('#out .big')), want);
  }
  /* the solved price must actually clear the target once rounded to yen */
  await setFields({ cost: 1200, ship: 350, other: 50, target: 25 });
  const solved = money(await page.textContent('#out .big'));
  check('逆算結果が目標を満たす', calc(cat('ホーム・キッチン'), solved, 1200, 350, 50).margin >= 0.25, true);
  check('1円下げると目標を割る', calc(cat('ホーム・キッチン'), solved - 1, 1200, 350, 50).margin < 0.25, true);

  /* compare tab */
  await page.click('#tab-compare');
  await page.waitForTimeout(40);
  await setFields({ price: 2980, cost: 1200, ship: 350, other: 50 });
  const rows = await page.$$eval('#out .row .amt', ns => ns.map(n => n.firstChild.textContent.trim()));
  const rakuten = DATA.malls.find(m => m.id === 'rakuten');
  const mercari = DATA.malls.find(m => m.id === 'mercari');
  check('比較 Amazon', money(rows[0]), calc(cat('ホーム・キッチン'), 2980, 1200, 350, 50).profit);
  check('比較 楽天', money(rows[1]), calc(rakuten.categories[0], 2980, 1200, 350, 50).profit);
  check('比較 メルカリ', money(rows[2]), calc(mercari.categories[0], 2980, 1200, 350, 50).profit);
  check('手残り最大が1つだけ付く', (await page.$$('#out .chip')).length, 1);
  check('手残り最大は楽天', (await page.textContent('#out .row.best .who')).includes('楽天'), true);

  check('コンソールエラーなし', errors.length, 0);
  if (errors.length) console.log('  ', errors.slice(0, 3));

  await browser.close();
  server.close();

  console.log(`\n${fail === 0 ? 'ALL PASS' : 'FAILURES'}  pass=${pass} fail=${fail}`);
  process.exit(fail === 0 ? 0 : 1);
})();
