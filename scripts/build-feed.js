// ウォッチデスクの一覧から、X自動投稿タスク用の軽い写し(feed/latest.json)を作る。
// 記事の見出し・媒体・日時・URLなど、サイトで公開している項目だけを書き出す。
const fs = require("node:fs");
const path = require("node:path");

const BASE = "https://ionqnews.netlify.app/.netlify/functions";
const MAX_AGE_HOURS = 72;
const FIELDS = ["id", "title", "source", "publishedAt", "category", "url", "form", "companyName"];

function buildFeed(latest, posted, now = Date.now()) {
  if (!latest || !Array.isArray(latest.items) || !latest.items.length) throw new Error("記事一覧が空です");
  const postedIds = new Set(posted && Array.isArray(posted.ids) ? posted.ids : []);
  const items = latest.items
    .filter((item) => {
      const time = Date.parse(item.acceptedAt || item.publishedAt || "");
      return Number.isFinite(time) && now - time <= MAX_AGE_HOURS * 3600 * 1000;
    })
    .map((item) => {
      const row = {};
      FIELDS.forEach((key) => { if (item[key]) row[key] = item[key]; });
      if (postedIds.has(item.id)) row.posted = true;
      return row;
    });
  return { cachedAt: latest.cachedAt || latest.updatedAt || null, mirroredAt: new Date(now).toISOString(), postedKnown: Boolean(posted), items };
}

async function getJson(name) {
  const response = await fetch(`${BASE}/${name}`, { signal: AbortSignal.timeout(30000) });
  if (!response.ok) throw new Error(`${name}: HTTP ${response.status}`);
  return response.json();
}

async function main() {
  const latest = await getJson("latest-ionq");
  const posted = await getJson("posted").catch(() => null);
  const out = process.argv[2] || "feed/latest.json";
  fs.mkdirSync(path.dirname(out), { recursive: true });
  const feed = buildFeed(latest, posted);
  // 1記事1行にして、必要な行だけ読めるようにする
  const { items, ...meta } = feed;
  fs.writeFileSync(out, `{"meta":${JSON.stringify(meta)},"items":[\n${items.map((item) => JSON.stringify(item)).join(",\n")}\n]}\n`);
  console.log(`${items.length}件 cachedAt=${feed.cachedAt}`);
}

module.exports = { buildFeed };
if (require.main === module) main().catch((error) => { console.error(error.message); process.exit(1); });
