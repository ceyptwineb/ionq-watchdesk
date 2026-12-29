const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

const ROOT = path.resolve(__dirname, "..");

function loadHelpers(relativePath, names, env = {}) {
  const filename = path.join(ROOT, relativePath);
  const source = fs.readFileSync(filename, "utf8");
  const module = { exports: {} };
  const sandboxProcess = { env: { ...env } };
  const expose = `\nmodule.exports.__test = { ${names.join(", ")} };`;
  vm.runInNewContext(source + expose, {
    AbortController,
    URL,
    clearTimeout,
    console,
    exports: module.exports,
    fetch,
    module,
    process: sandboxProcess,
    setTimeout
  }, { filename });
  return module.exports;
}

test("Cronは1時間間隔", () => {
  const config = fs.readFileSync(path.join(ROOT, "netlify.toml"), "utf8");
  assert.match(config, /schedule\s*=\s*"30 \* \* \* \*"/);
});

test("公開URLは現在のNetlifyサイトに統一されている", () => {
  const files = [
    "index.html",
    "netlify/functions/watch-ionq.js",
    "netlify/functions/report.js"
  ].map((file) => fs.readFileSync(path.join(ROOT, file), "utf8")).join("\n");
  assert.match(files, /https:\/\/ionqnews\.netlify\.app/);
  assert.doesNotMatch(files, /https:\/\/ionqwatchdesk\.netlify\.app/);
});

test("初回同期キューはinitより先に初期化される", () => {
  const html = fs.readFileSync(path.join(ROOT, "index.html"), "utf8");
  const queue = html.indexOf("const pendingOps = new Map()");
  const init = html.indexOf("\n    init();");
  assert.ok(queue >= 0);
  assert.ok(init > queue);
});

test("初期表示期間は説明どおり48時間", () => {
  const html = fs.readFileSync(path.join(ROOT, "index.html"), "utf8");
  assert.match(html, /const DEFAULT_MAX_AGE_HOURS = 48;/);
  assert.match(html, /id="age48" class="primary"/);
});

test("PC表示ではヘッダーと2カラムの作業画面を配置する", () => {
  const html = fs.readFileSync(path.join(ROOT, "index.html"), "utf8");
  assert.match(
    html,
    /\.app\s*\{[^}]*grid-template-columns:\s*minmax\(0, 1fr\) minmax\(330px, 390px\);/s
  );
  assert.match(html, /\.main\s*\{[^}]*grid-template-rows:\s*auto minmax\(0, 1fr\);/s);
  assert.match(html, /class="toolbar-row"/);
  assert.match(html, /\.age-tabs\s*\{[^}]*flex-wrap:\s*wrap;/s);
});

test("検索・フィルター後は表示中の記事へ詳細を同期する", () => {
  const html = fs.readFileSync(path.join(ROOT, "index.html"), "utf8");
  assert.match(html, /const selectionVisible = items\.some/);
  assert.match(html, /if \(!selectionVisible && items\.length\) \{\s*selectItem\(items\[0\]\.id\);/s);
  assert.match(html, /表示対象の記事がありません/);
});

test("古いキャッシュと軽量収集をIDでマージする", () => {
  const { __test } = loadHelpers("netlify/functions/latest-ionq.js", ["mergeWithCached"]);
  const cached = [
    { id: "old", title: "専門媒体", publishedAt: "2026-07-13T00:00:00Z" },
    { id: "same", title: "古い題名", titleJa: "保存済み訳", publishedAt: "2026-07-13T01:00:00Z" }
  ];
  const live = [
    { id: "same", title: "新しい題名", publishedAt: "2026-07-14T01:00:00Z" },
    { id: "new", title: "新着", publishedAt: "2026-07-14T02:00:00Z" }
  ];
  const result = __test.mergeWithCached(live, cached);
  assert.deepEqual(Array.from(result, (item) => item.id), ["new", "same", "old"]);
  assert.equal(result[1].title, "新しい題名");
  assert.equal(result[1].titleJa, "保存済み訳");
});

test("キャッシュは1時間Cronに余裕を持たせ、未来時刻は拒否する", () => {
  const { __test } = loadHelpers("netlify/functions/latest-ionq.js", ["isCacheFresh"]);
  assert.equal(__test.isCacheFresh({ cachedAt: new Date(Date.now() - 130 * 60 * 1000).toISOString() }), true);
  assert.equal(__test.isCacheFresh({ cachedAt: new Date(Date.now() - 160 * 60 * 1000).toISOString() }), false);
  assert.equal(__test.isCacheFresh({ cachedAt: new Date(Date.now() + 10 * 60 * 1000).toISOString() }), false);
});

test("ローカルプレビューからlatest APIを読めるCORS設定がある", async () => {
  const latest = loadHelpers("netlify/functions/latest-ionq.js", ["isCacheFresh"]);
  const response = await latest.handler({ httpMethod: "OPTIONS" });
  assert.equal(response.statusCode, 204);
  assert.equal(response.headers["access-control-allow-origin"], "*");
  assert.match(response.headers["access-control-allow-methods"], /GET/);
});

test("通知は既定6時間以内に限定し、環境変数で短縮できる", () => {
  const base = loadHelpers(
    "netlify/functions/watch-ionq.js",
    ["effectiveLookbackMinutes", "shouldNotifyByTime"]
  ).__test;
  assert.equal(base.effectiveLookbackMinutes(), 360);

  const shortened = loadHelpers(
    "netlify/functions/watch-ionq.js",
    ["effectiveLookbackMinutes"],
    { WATCH_LOOKBACK_MINUTES: "90" }
  ).__test;
  assert.equal(shortened.effectiveLookbackMinutes(), 90);

  const now = "2026-07-17T12:00:00+09:00";
  assert.equal(base.shouldNotifyByTime({ publishedAt: "2026-07-17T07:00:00+09:00" }, now), true);
  assert.equal(base.shouldNotifyByTime({ publishedAt: "2026-07-17T05:00:00+09:00" }, now), false);
  assert.equal(base.shouldNotifyByTime({ publishedAt: "" }, now), false);
});

test("収集時に日時不明・未来日・8日超の記事を除外する", () => {
  const { __test } = loadHelpers(
    "netlify/functions/watch-ionq.js",
    ["isCollectableItemTime"]
  );
  const now = Date.parse("2026-07-17T12:00:00+09:00");
  assert.equal(__test.isCollectableItemTime({ publishedAt: "2026-07-17T11:00:00+09:00" }, now), true);
  assert.equal(__test.isCollectableItemTime({ publishedAt: "2026-07-08T11:00:00+09:00" }, now), false);
  assert.equal(__test.isCollectableItemTime({ publishedAt: "2026-07-17T12:10:00+09:00" }, now), false);
  assert.equal(__test.isCollectableItemTime({ publishedAt: "" }, now), false);
});

test("DiscordはIonQ直結の重要材料を優先し、薄い株価記事を除外する", () => {
  const { __test } = loadHelpers("netlify/functions/watch-ionq.js", [
    "newsPriorityScore", "isNotificationWorthy", "compareNewsPriority", "priorityReasonLabels"
  ]);
  const now = "2026-07-17T12:00:00+09:00";
  const contract = {
    title: "IonQ wins major government quantum computing contract",
    source: "IonQ IR",
    category: "ir",
    publishedAt: "2026-07-17T11:00:00+09:00"
  };
  const fluff = {
    title: "Should You Buy IonQ Stock Today? Price Prediction",
    source: "Market Blog",
    category: "news",
    publishedAt: "2026-07-17T11:30:00+09:00"
  };
  assert.equal(__test.isNotificationWorthy(contract, now), true);
  assert.equal(__test.isNotificationWorthy(fluff, now), false);
  assert.ok(__test.newsPriorityScore(contract, now) > __test.newsPriorityScore(fluff, now));
  assert.ok(__test.compareNewsPriority(contract, fluff, now) < 0);
  assert.deepEqual(Array.from(__test.priorityReasonLabels(contract)), ["IonQ直結", "一次情報", "重要材料"]);

  const mislabeled = {
    title: "Upcoming and recent IPOs calendar",
    source: "Yahoo Finance Singapore",
    label: "IONQ速報",
    category: "news",
    publishedAt: "2026-07-17T11:30:00+09:00"
  };
  assert.equal(__test.isNotificationWorthy(mislabeled, now), false);
  assert.equal(Array.from(__test.priorityReasonLabels(mislabeled)).includes("IonQ直結"), false);
});

test("IonQ買収企業の記事をグループ材料として識別する", () => {
  const { __test } = loadHelpers("netlify/functions/watch-ionq.js", [
    "matchIonqPortfolioCompany", "newsPriorityScore", "priorityReasonLabels"
  ]);
  const contract = {
    title: "Capella Space wins multi-year defense satellite contract",
    source: "Space News",
    category: "portfolio",
    companyName: "Capella Space",
    ionqPortfolio: true,
    publishedAt: "2026-07-17T11:00:00+09:00"
  };
  const routine = {
    title: "Skyloom appoints a new human resources director",
    source: "Company News",
    category: "portfolio",
    companyName: "Skyloom",
    ionqPortfolio: true,
    publishedAt: "2026-07-17T11:00:00+09:00"
  };
  assert.equal(__test.matchIonqPortfolioCompany(contract), "Capella Space");
  assert.equal(__test.matchIonqPortfolioCompany({ title: "IDQ launches a new detector", source: "" }), "ID Quantique");
  assert.ok(__test.newsPriorityScore(contract) >= 60);
  assert.ok(__test.newsPriorityScore(routine) < 60);
  assert.equal(Array.from(__test.priorityReasonLabels(contract))[0], "IonQグループ");
});

test("投稿優先度は鮮度と分離し、時間経過だけでは変化しない", () => {
  const { __test } = loadHelpers("netlify/functions/watch-ionq.js", [
    "newsPriorityScore", "isImmediateNews", "isNotificationWorthy"
  ]);
  const important = {
    title: "IonQ wins major government quantum computing contract",
    source: "IonQ IR",
    category: "news",
    publishedAt: "2026-07-17T11:00:00+09:00"
  };
  const mentionOnly = {
    title: "IonQ mentioned in a weekly quantum stocks roundup",
    source: "Market Blog",
    category: "news",
    publishedAt: "2026-07-17T11:00:00+09:00"
  };
  const freshScore = __test.newsPriorityScore(important, "2026-07-17T12:00:00+09:00");
  const oldScore = __test.newsPriorityScore(important, "2026-07-20T12:00:00+09:00");
  assert.equal(freshScore, oldScore);
  assert.equal(__test.isImmediateNews(important, "2026-07-17T12:00:00+09:00"), true);
  assert.equal(__test.isNotificationWorthy(mentionOnly, "2026-07-17T12:00:00+09:00"), false);

  const recap = {
    title: "Looking back at IonQ's quarterly results and revenue",
    source: "Market Blog",
    category: "news",
    publishedAt: "2026-07-17T11:00:00+09:00"
  };
  assert.ok(__test.newsPriorityScore(recap, "2026-07-17T12:00:00+09:00") < 60);

  const skytUnrelated = {
    title: "SkyWater opens a manufacturing training program",
    source: "Nasdaq/SKYT",
    ticker: "SKYT",
    category: "ir",
    publishedAt: "2026-07-17T11:00:00+09:00"
  };
  assert.equal(__test.isNotificationWorthy(skytUnrelated, "2026-07-17T12:00:00+09:00"), false);
});

test("AI重要度は投稿価値を再評価し、速報候補も格下げできる", () => {
  const { __test } = loadHelpers("netlify/functions/watch-ionq.js", [
    "mergeAiPriorityScore", "parseAiPriorityResponse"
  ]);
  assert.equal(__test.mergeAiPriorityScore(35, 85), 68);
  assert.equal(__test.mergeAiPriorityScore(85, 10), 36);
  const parsed = __test.parseAiPriorityResponse('```json\n{"items":[{"id":"a","score":72,"reason":"大型契約"}]}\n```');
  assert.deepEqual(Array.from(parsed, (item) => ({ ...item })), [{ id: "a", score: 72, reason: "大型契約" }]);
});

test("金融ニュースは米株を動かすマクロ材料だけを採用する", () => {
  const { __test } = loadHelpers("netlify/functions/watch-ionq.js", [
    "isImportantMacroNews", "newsPriorityScore", "isNotificationWorthy"
  ]);
  const now = "2026-07-17T12:00:00+09:00";
  const macro = {
    title: "Federal Reserve rate cut lifts Nasdaq technology stocks",
    source: "Financial News",
    category: "macro",
    publishedAt: "2026-07-17T11:00:00+09:00"
  };
  const unrelated = {
    title: "Local bank opens a new branch downtown",
    source: "Local News",
    category: "macro",
    publishedAt: "2026-07-17T11:00:00+09:00"
  };
  assert.equal(__test.isImportantMacroNews(macro), true);
  assert.equal(__test.isImportantMacroNews(unrelated), false);
  assert.equal(__test.isNotificationWorthy(macro, now), true);
  assert.ok(__test.newsPriorityScore(macro, now) >= 60);

  const officialCpi = {
    title: "Consumer Price Index Summary",
    source: "BLS CPI",
    category: "macro",
    publishedAt: "2026-07-17T11:00:00+09:00"
  };
  assert.equal(__test.isImportantMacroNews(officialCpi), true);
  assert.equal(__test.isNotificationWorthy(officialCpi, now), true);

  const economicSignals = [
    ["US GDP growth beats forecasts as Nasdaq futures rise", true],
    ["Jobless claims jump and Wall Street stocks fall", true],
    ["Government shutdown fears rattle US markets", false],
    ["VIX spikes as technology stocks sell off", true],
    ["Weak Treasury auction pushes yields higher and pressures Nasdaq", true]
  ];
  economicSignals.forEach(([title, shouldNotify]) => {
    const item = { title, source: "Financial News", category: "macro", publishedAt: macro.publishedAt };
    assert.equal(__test.isImportantMacroNews(item), true, title);
    assert.equal(__test.isNotificationWorthy(item, now), shouldNotify, title);
  });
});

test("速報は即通知、投稿候補は朝夜まとめに分ける", () => {
  const { __test } = loadHelpers("netlify/functions/watch-ionq.js", [
    "isImmediateNews", "currentDigestSlot", "mergeDigestQueue"
  ]);
  const now = "2026-07-17T12:00:00+09:00";
  const important = {
    id: "important",
    title: "IonQ announces major government contract",
    source: "IonQ IR",
    category: "ir",
    publishedAt: "2026-07-17T11:00:00+09:00"
  };
  const macro = {
    id: "macro",
    title: "Federal Reserve rate cut lifts Nasdaq stocks",
    source: "Financial News",
    category: "macro",
    publishedAt: "2026-07-17T11:00:00+09:00"
  };
  const crisis = {
    id: "crisis",
    title: "VIX spikes as bank crisis triggers market selloff",
    source: "Financial News",
    category: "macro",
    publishedAt: "2026-07-17T11:00:00+09:00"
  };
  assert.equal(__test.isImmediateNews(important, now), true);
  assert.equal(__test.isImmediateNews(macro, now), false);
  assert.equal(__test.isImmediateNews(crisis, now), true);
  assert.equal(__test.currentDigestSlot("2026-07-16T23:00:00Z"), "2026-07-17-08");
  assert.equal(__test.currentDigestSlot("2026-07-17T11:00:00Z"), "2026-07-17-20");
  assert.equal(__test.currentDigestSlot("2026-07-17T12:00:00Z"), "");
  assert.equal(__test.mergeDigestQueue([], [macro, macro], now, new Set()).length, 1);
  const candidates = Array.from({ length: 7 }, (_, index) => ({
    ...macro,
    id: `candidate-${index}`,
    form: "TEST",
    publishedAt: `2026-07-17T${String(11 - index).padStart(2, "0")}:00:00+09:00`
  }));
  assert.equal(__test.mergeDigestQueue([], candidates, now, new Set()).length, 5);
});

test("Discord通知は6件以上でも5件単位に分割して全件を残す", () => {
  const { __test } = loadHelpers("netlify/functions/watch-ionq.js", ["splitNotificationBatches"]);
  const items = Array.from({ length: 12 }, (_, index) => ({ id: `item-${index}` }));
  const batches = __test.splitNotificationBatches(items, 5);
  assert.deepEqual(Array.from(batches, (batch) => batch.length), [5, 5, 2]);
  assert.deepEqual(Array.from(batches.flat(), (item) => item.id), Array.from(items, (item) => item.id));
});

test("通知先が未設定なら成功扱いにせず再試行可能なままにする", async () => {
  const { __test } = loadHelpers("netlify/functions/watch-ionq.js", ["sendNotificationBatches"]);
  await assert.rejects(
    __test.sendNotificationBatches([{ id: "retry", title: "IonQ contract", url: "https://example.com" }]),
    /Notification target is not configured/
  );
});

test("IonQ公式ニュースページをGoogle Newsなしで直接読める", () => {
  const { __test } = loadHelpers("netlify/functions/watch-ionq.js", ["parseIonqOfficialHtml"]);
  const html = `
    <article><time>July 17, 2026</time><a href="/news/ionq-major-contract">
      <span>IonQ Wins Major Government Quantum Contract</span>
      <span>IonQ Press Release</span>
    </a></article>`;
  const items = __test.parseIonqOfficialHtml(html);
  assert.equal(items.length, 1);
  assert.equal(items[0].source, "IonQ公式");
  assert.equal(items[0].url, "https://www.ionq.com/news/ionq-major-contract");
  assert.match(items[0].publishedAt, /^2026-07-17/);
});

test("画面に収集元の状態と米国市場時間帯を表示する", () => {
  const html = fs.readFileSync(path.join(ROOT, "index.html"), "utf8");
  assert.match(html, /id="sources">収集 --/);
  assert.match(html, /function renderSourceHealth/);
  assert.match(html, /function marketSessionLabel/);
  assert.match(html, /米プレ/);
  assert.match(html, /米市場中/);
  assert.match(html, /米アフター/);
});

test("画面では日時不明の記事を新着扱いしない", () => {
  const html = fs.readFileSync(path.join(ROOT, "index.html"), "utf8");
  assert.match(html, /function isFreshItem[\s\S]*if \(!Number\.isFinite\(ms\)\) return false;/);
  assert.match(html, /age >= -5 \* 60 \* 1000/);
});

test("スマホでも投稿済み操作を表示し、速報の週間まとめを作れる", () => {
  const html = fs.readFileSync(path.join(ROOT, "index.html"), "utf8");
  assert.match(html, /id="weeklyDigest"[^>]*>🚨速報の週間まとめ/);
  assert.match(html, /id="markAllPosted"[^>]*>表示中を投稿済み/);
  assert.match(html, /id="clearPosted"[^>]*>投稿済みクリア/);
  assert.doesNotMatch(html, /\.toolbar-row \.secondary-action\s*\{\s*display:\s*none/);
  assert.match(html, /function weeklyPriorityItems[\s\S]*isWithinHours\(item, 168\)[\s\S]*postTier\(item\) === 0/);
  assert.match(html, /function buildWeeklyDigestText/);
  assert.match(html, /const CLAUDE_NEW_CHAT_URL = "https:\/\/claude\.ai\/new";/);
  assert.match(html, /const CLAUDE_WEEKLY_URL = "https:\/\/claude\.ai\/code\/project\/chan_[A-Za-z0-9]+";/);
  assert.match(html, /const CLAUDE_REPORT_URL = "https:\/\/claude\.ai\/code\/project\/chan_[A-Za-z0-9]+";/);
  assert.match(html, /window\.location\.assign\(webUrl === CLAUDE_NEW_CHAT_URL \? CLAUDE_APP_URL : webUrl\)/);
  assert.match(html, /const CLAUDE_APP_URL = "claude:\/\/";/);
  assert.match(html, /function createWeeklyDigest[\s\S]*copyAndOpenClaude\(text, CLAUDE_WEEKLY_URL\)/);
  assert.match(html, /function copyAndOpenGpts[\s\S]*copyAndOpenClaude\(buildGptsText\(item\), CLAUDE_REPORT_URL\)/);
  assert.doesNotMatch(html, /chatgpt\.com|chatgpt:\/\/|CHATGPT_/);
  assert.match(html, /スレッドには分割しないでください/);
  assert.match(html, /投稿済みの記事も振り返り対象に含みます/);
});

test("Jina Reader URLは元URLを一度だけ連結する", () => {
  const { __test } = loadHelpers("netlify/functions/report.js", ["readerUrls"]);
  assert.deepEqual(
    Array.from(__test.readerUrls("https://example.com/article")),
    ["https://r.jina.ai/https://example.com/article"]
  );
});

test("report APIはSecret未設定時に停止する", async () => {
  const report = loadHelpers("netlify/functions/report.js", ["readerUrls"]);
  const response = await report.handler({ httpMethod: "POST", headers: {}, body: "{}" });
  assert.equal(response.statusCode, 503);
  assert.equal(JSON.parse(response.body).error, "report_secret_not_configured");
});

// ---- 収集精度(2026-12): 落とさない・混ぜない ----

function loadWatch(names, fetchImpl) {
  const filename = path.join(ROOT, "netlify/functions/watch-ionq.js");
  const module = { exports: {} };
  vm.runInNewContext(
    fs.readFileSync(filename, "utf8") + `\nmodule.exports.__test = { ${names.join(", ")} };`,
    {
      AbortController, URL, clearTimeout, setTimeout, module, exports: module.exports,
      console: { log() {}, warn() {}, error() {} },
      fetch: fetchImpl || fetch,
      process: { env: {} }
    },
    { filename }
  );
  return module.exports.__test;
}

const HOUR = 60 * 60 * 1000;
const newsAt = (title, hoursAgo, extra = {}) => ({
  title, url: `https://example.com/${encodeURIComponent(title)}`, source: "Example",
  publishedAt: new Date(Date.now() - hoursAgo * HOUR).toUTCString(), ...extra
});

test("Google Newsは同時2本までで、429が出たら残りを打ち切る", async () => {
  const { createGoogleRunner } = loadWatch(["createGoogleRunner"]);
  let active = 0;
  let peak = 0;
  let calls = 0;
  const ok = createGoogleRunner(async () => {
    calls += 1; const id = calls; active += 1; peak = Math.max(peak, active);
    await new Promise((resolve) => setTimeout(resolve, 5));
    active -= 1;
    return [newsAt(`story number ${id}`, 1)];
  }, { gapMs: 1 });
  const all = await ok.runAll(["a", "b", "c", "d", "e"], "7d");
  assert.equal(all.items.length, 5);
  assert.ok(peak <= 2);

  let blockedCalls = 0;
  const blocked = createGoogleRunner(async () => {
    blockedCalls += 1;
    throw new Error("Google News request failed: 429");
  }, { gapMs: 1 });
  const none = await blocked.runAll(["a", "b", "c", "d", "e", "f"], "7d");
  assert.ok(blockedCalls <= 2);
  assert.equal(none.errors.length, 6);
});

test("検索結果は期間で絞って新しい順にしてから件数で切る", () => {
  const { pickRecentItems } = loadWatch(["pickRecentItems"]);
  const old = Array.from({ length: 40 }, (_, i) => newsAt(`old story ${i}`, 24 * 30));
  const result = pickRecentItems([...old, newsAt("fresh story b", 5), newsAt("fresh story a", 2)], "7d");
  assert.deepEqual(Array.from(result, (item) => item.title), ["fresh story a", "fresh story b"]);
});

test("収集に失敗しても前回の記事を引き継ぎ、古い記事と価格ページは引き継がない", () => {
  const { mergeWithPreviousItems } = loadWatch(["mergeWithPreviousItems"]);
  const previous = [
    { id: "keep", category: "news", ...newsAt("IonQ signs new contract", 10) },
    { id: "same", category: "news", ...newsAt("IonQ older copy of story", 3) },
    { id: "old", category: "news", ...newsAt("IonQ very old story", 24 * 9) },
    { id: "macro", category: "macro", ...newsAt("Fed holds interest rates", 60) },
    { id: "quote", category: "news", ...newsAt("IONQ Dec 2026 41.000 put (IONQ261224P00041000) Stock Price, News, Quote & History", 2) }
  ];
  const current = [{ id: "same", category: "news", ...newsAt("IonQ newer copy of story", 3) }];
  const merged = mergeWithPreviousItems(current, previous);
  assert.deepEqual(Array.from(merged, (item) => item.id), ["same", "keep"]);
  assert.equal(merged[0].title, "IonQ newer copy of story");
});

test("量子ニュースは1媒体1日5件までで、重要な記事を優先して残す", () => {
  const { limitPerSourcePerDay } = loadWatch(["limitPerSourcePerDay"]);
  const noon = `${new Date(Date.now() - 24 * HOUR).toISOString().slice(0, 10)}T12:00:00Z`;
  const minor = Array.from({ length: 15 }, (_, i) => ({ title: `Quantum theory note ${i}`, source: "Quantum Zeitgeist", publishedAt: noon }));
  const major = { title: "Researchers demonstrate logical qubit error correction below threshold in published experiment", source: "Quantum Zeitgeist", publishedAt: noon };
  const other = { title: "Quantum startup news", source: "The Quantum Insider", publishedAt: noon };
  const result = limitPerSourcePerDay([...minor, major, other]);
  assert.equal(result.filter((item) => item.source === "Quantum Zeitgeist").length, 5);
  assert.ok(result.includes(major));
  assert.ok(result.includes(other));
});

test("価格ページを除外し、通常の記事は残す(画面側と同じ判定)", () => {
  const { isExcludedSource } = loadWatch(["isExcludedSource"]);
  const html = fs.readFileSync(path.join(ROOT, "index.html"), "utf8");
  const start = html.indexOf("const EXCLUDED_SOURCE_PATTERNS");
  const front = vm.runInNewContext(`${html.slice(start, html.indexOf("function isUnreadableSource"))}; isExcludedSource`);
  const junk = [
    "IONQ Dec 2026 41.000 put (IONQ261224P00041000) Stock Price, News, Quote & History",
    "IONQ Dec 2026 25.500 call Interactive Stock Chart",
    "IonQ, Inc. (IONQ) Stock Price, News, Quote & History"
  ];
  const real = [
    "IonQ registers 3.45 million shares for resale",
    "IonQ stock price falls 9% after filing",
    "Rigetti may launch new processor in 2027, company says"
  ];
  junk.forEach((title) => { assert.ok(isExcludedSource({ title }), title); assert.ok(front({ title }), title); });
  real.forEach((title) => { assert.ok(!isExcludedSource({ title }), title); assert.ok(!front({ title }), title); });
});

test("1回の収集でGoogle Newsへのアクセスは6本以内、3時間で全検索が一巡する", async () => {
  const queries = new Set();
  for (let hour = 0; hour < 3; hour += 1) {
    let count = 0;
    const { collectLatest } = loadWatch(["collectLatest"], async (url) => {
      if (String(url).includes("news.google.com")) { count += 1; queries.add(String(url)); }
      return { ok: true, status: 200, text: async () => "<rss></rss>", json: async () => ({}) };
    });
    const result = await collectLatest(hour * HOUR);
    assert.ok(count <= 6, `hour ${hour}: ${count}`);
    assert.equal(result.stats.speed.error, null);
  }
  assert.equal(queries.size, 14);
});

test("Nasdaqなど個別の取得失敗を収集状態に残す", async () => {
  const { collectLatest } = loadWatch(["collectLatest"], async (url) => {
    if (/nasdaq|news\.google/.test(String(url))) return { ok: false, status: /nasdaq/.test(url) ? 403 : 429, text: async () => "" };
    return { ok: true, status: 200, text: async () => "<rss></rss>", json: async () => ({}) };
  });
  const { stats } = await collectLatest(0);
  assert.match(stats.wire.error, /Nasdaq\/IONQ: wire_403/);
  assert.match(stats.speed.error, /429/);
  assert.equal(stats.official.waiting, undefined);
});

function scoringFromBothSides() {
  const names = ["newsPriorityScore"];
  const back = loadHelpers("netlify/functions/watch-ionq.js", names).__test.newsPriorityScore;
  const html = fs.readFileSync(path.join(ROOT, "index.html"), "utf8");
  const signalText = html.match(/function signalText\(item\) \{[\s\S]*?\n    \}/)[0];
  const block = html.slice(html.indexOf("const HIGH_IMPACT_NEWS_RE"), html.indexOf("function compareNewsPriority"));
  const front = vm.runInNewContext(`${signalText}\n${block}; newsPriorityScore`);
  return [back, front];
}

const SCORING_CASES = [
  // [分類, 媒体, 見出し, 最低点, 最高点]
  ["ir", "IonQ公式", "IonQ and Indian Institute of Science Sign MOU to Establish Quantum Center of Excellence", 60, 79],
  ["news", "PR Newswire", "Flex Set to Join S&P 500; IonQ to Join S&P MidCap 400; Others to Join S&P SmallCap 600", 80, 100],
  ["news", "Reuters", "IonQ registers resale of 3.45 million shares", 60, 100],
  ["news", "Reuters", "IonQ to acquire Elisity", 60, 100],
  ["news", "Business Wire", "IonQ Appoints New Chief Executive Officer", 60, 100],
  ["news", "bsinews.id", "IonQ Dilution and Loss Risks Ahead of 2027", 0, 59],
  ["news", "FourWeekMBA", "IonQ Paid $1.15 Billion in Stock for Elisity", 0, 59],
  ["news", "Yahoo Finance", "Don't Buy IonQ Stock Just Because It Looks Cheap", 0, 39],
  ["news", "TOKENPOST", "IonQ Shares Fall 5.28% in Wednesday Afternoon Trading", 0, 39],
  ["competitor", "BigGo Finance", "Morgan Stanley Names Quantinuum Top Pick in Quantum Computing, Upgrades to Overweight", 0, 59],
  ["competitor", "Quantum Zeitgeist", "IBM Finds A Way To Measure Logical Qubits Without Adding Extra Hardware", 80, 100],
  // 「hidden order」「operating」を注文・格付けと取り違えない
  ["quantum", "Quantum Zeitgeist", "Local noise cannot create one kind of hidden order in thin quantum systems", 0, 39],
  ["news", "Local News", "IonQ explains operating hours of its visitor lobby", 0, 39]
];

test("採点: 提携・指数入りを拾い、煽り・株価だけ・低品質媒体は候補にしない(画面側も同点)", () => {
  const [back, front] = scoringFromBothSides();
  SCORING_CASES.forEach(([category, source, title, min, max]) => {
    const item = { category, source, title };
    const score = back(item);
    assert.ok(score >= min && score <= max, `${score}: ${title}`);
    assert.equal(front(item), score, `画面側と不一致: ${title}`);
  });
  const official = { category: "news", source: "PR Newswire", title: "IonQ shares rise 5% after record revenue" };
  assert.ok(back(official) >= 80, "公式発表には上限をかけない");
});

test("米国以外の市場ニュースは収集枠に入れず、同名の別会社をIonQグループにしない", () => {
  const { isImportantMacroNews, matchIonqPortfolioCompany } = loadWatch(["isImportantMacroNews", "matchIonqPortfolioCompany"]);
  ["India VIX jumps as Nifty stocks fall on inflation worries", "HoSE market cap rises as stocks gain on GDP growth of 8%"].forEach((title) => {
    assert.equal(isImportantMacroNews({ title, source: "News" }), false, title);
  });
  ["Nikkei plunge and BOJ interest rates drag Nasdaq futures lower", "Fed holds interest rates as tech stocks rise"].forEach((title) => {
    assert.equal(isImportantMacroNews({ title, source: "News" }), true, title);
  });
  assert.equal(matchIonqPortfolioCompany({ title: "Seed Innovations (LSE:SEED) Lands On Cannabis Watchlists", source: "Kalkine Media" }), "");
  assert.equal(matchIonqPortfolioCompany({ title: "IonQ's Seed Innovations wins defense work", source: "" }), "Seed Innovations");
});

test("投稿タスク用の写しは直近72時間だけを、公開項目と投稿済みの印つきで書き出す", () => {
  const { buildFeed } = require("../scripts/build-feed.js");
  const now = Date.parse("2026-12-29T06:00:00Z");
  const latest = {
    cachedAt: "2026-12-29T05:30:00Z",
    items: [
      { id: "a", title: "新しい記事", source: "X", publishedAt: "2026-12-29T01:00:00Z", url: "https://example.com/a", secretField: "no" },
      { id: "b", title: "古い記事", source: "X", publishedAt: "2026-12-20T01:00:00Z", url: "https://example.com/b" }
    ]
  };
  const feed = buildFeed(latest, { ids: ["a"] }, now);
  assert.equal(feed.items.length, 1);
  assert.equal(feed.items[0].posted, true);
  assert.equal("secretField" in feed.items[0], false);
  assert.equal(feed.cachedAt, latest.cachedAt);
  assert.equal(buildFeed(latest, null, now).postedKnown, false);
  assert.throws(() => buildFeed({ items: [] }, null, now));
});
