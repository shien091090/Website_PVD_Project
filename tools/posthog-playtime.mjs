// PostHog 補設定: 儀表板「PVD計畫」加上全局通關時間、各關通關時間、每人停留時間、各頁停留時間、30 秒介紹影片、每天進站人數; 主題 AB 的停留時間改成每人加總;
// 順便修好第一次設定時中文欄位名沒加引號、跑不起來的圖表
// 用法: node tools/posthog-playtime.mjs [--dry-run] [--since="YYYY-MM-DD HH:mm"]。已有同名圖表就跳過, 可以重跑
// 自己人測試的紀錄: 把 person_id 加進 tools/posthog-exclude.txt 再重跑
// 需要 .secrets.env: POSTHOG_PERSONAL_KEY、POSTHOG_PROJECT_ID、POSTHOG_HOST(例 https://us.posthog.com)
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { quoteCJK } from './hogql.mjs';

const DRY = process.argv.includes('--dry-run');
const env = Object.fromEntries((existsSync('.secrets.env') ? readFileSync('.secrets.env', 'utf8') : '')
  .split(/\r?\n/).map(l => l.match(/^\s*([A-Z_]+)\s*=\s*(.*?)\s*$/)).filter(Boolean).map(m => [m[1], m[2]]));
for (const k of ['POSTHOG_PERSONAL_KEY', 'POSTHOG_PROJECT_ID', 'POSTHOG_HOST'])
  if (!env[k] && !DRY) { console.error(`.secrets.env 缺少 ${k}`); process.exit(1); }
const BASE = `${env.POSTHOG_HOST || 'https://us.posthog.com'}/api/projects/${env.POSTHOG_PROJECT_ID || '<PROJECT_ID>'}`;

async function ph(path, body, method = 'POST') {
  if (DRY && method !== 'GET') { console.log(method, BASE + path, body ? JSON.stringify(body) : ''); return {}; }
  if (DRY) return { results: [] };
  const r = await fetch(BASE + path, { method, headers: { Authorization: `Bearer ${env.POSTHOG_PERSONAL_KEY}`, 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) });
  const d = await r.json();
  if (!r.ok) throw new Error(`${path}: ${JSON.stringify(d)}`);
  return d;
}

const dash = (await ph('/dashboards/?limit=200', null, 'GET')).results.find(d => d.name === 'PVD計畫' && !d.deleted);
if (!dash && !DRY) { console.error('找不到儀表板「PVD計畫」, 請先跑 posthog-setup.mjs'); process.exit(1); }
const existing = (await ph('/insights/?limit=200', null, 'GET')).results.filter(i => !i.deleted);
// 數據起算時間(台灣時間): 存在 tools/posthog-since.txt, 儀表板每張圖只算這之後的事件。
// 正式發布時改成上線時間再重跑本工具, 封測數據就不會算進去; 也可用 --since="2026-11-20 00:00" 直接指定並存檔
const sinceArg = process.argv.find(a => a.startsWith('--since='))?.slice(8);
const SINCE_FILE = 'tools/posthog-since.txt';
const SINCE = (sinceArg || readFileSync(SINCE_FILE, 'utf8')).trim();
if (!/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(SINCE)) { console.error(`起算時間格式要是 YYYY-MM-DD HH:mm, 收到: ${SINCE}`); process.exit(1); }
if (sinceArg && !DRY) writeFileSync(SINCE_FILE, SINCE + '\n');
// 趨勢與漏斗圖的日期照專案時區(UTC)解讀, 先換成 UTC
const SINCE_UTC = new Date(SINCE.replace(' ', 'T') + ':00+08:00').toISOString().slice(0, 19);
// 排除自己人: tools/posthog-exclude.txt 列的 person_id 不算進任何查詢語法圖表(漏斗圖不受影響)
const EXCLUDE = (existsSync('tools/posthog-exclude.txt') ? readFileSync('tools/posthog-exclude.txt', 'utf8') : '')
  .split(/\r?\n/).map(l => l.trim()).filter(l => /^[0-9a-f-]{36}$/i.test(l));
if (EXCLUDE.length) console.log(`排除 ${EXCLUDE.length} 人`);
const SINCE_SQL = `timestamp >= toDateTime('${SINCE}:00', 'Asia/Taipei')`
  + (EXCLUDE.length ? ` AND toString(person_id) NOT IN (${EXCLUDE.map(id => `'${id}'`).join(', ')})` : '');
console.log(`數據起算: ${SINCE}(台灣時間)`);
const hogql = query => ({ kind: 'DataVisualizationNode', source: { kind: 'HogQLQuery', query: quoteCJK(query) } });
// 一段前景時間超過 2 小時視為分頁擺著沒看, 只算 2 小時
const FG = 'least(toFloat(properties.fg_ms), 7200000)';
// 排除機器: 社群平台抓連結預覽、Google 掃描等程式會從國外機房開網頁, 只開首頁、不點任何東西。
// 只算地點在台灣或日本, 或在網站上點過任何東西的人(國外又沒點東西的真人會被漏掉)
const REAL = `person_id IN (SELECT person_id FROM events WHERE ${SINCE_SQL}
    AND (toString(properties.$geoip_country_code) IN ('TW', 'JP') OR toString(properties.interacted) = 'true'))`;
const REAL_NOTE = '只算地點在台灣或日本、或在網站上點過任何東西的人(排除國外機房的預覽與掃描程式)';

async function upsert(name, description, query) {
  if (query.includes(REAL)) description += '。' + REAL_NOTE;
  const old = existing.find(i => i.name === name);
  if (old) { await ph(`/insights/${old.id}/`, { description, query: hogql(query) }, 'PATCH'); console.log(`已更新: ${name}`); }
  else { await ph('/insights/', { name, description, dashboards: [dash?.id], query: hogql(query) }); console.log(`已新增: ${name}`); }
}

// 原本的「各遊戲通關時間」(舊的玩完一局事件)改名成全局通關, 另加各關通關時間
const oldFinish = existing.find(i => i.name === '各遊戲通關時間');
if (oldFinish && !existing.some(i => i.name === '各遊戲全局通關時間')) { oldFinish.name = '各遊戲全局通關時間'; if (!DRY) await ph(`/insights/${oldFinish.id}/`, { name: oldFinish.name }, 'PATCH'); }

await upsert('各遊戲全局通關時間', '和最後一關的單關通關同時送出, 記錄這位玩家累計的實際遊玩時間(可能分好幾次玩; 暫停、分頁切走不算); 同一人重玩再破關只算第一次', `
SELECT g AS 遊戲, count() AS 破關人數,
  round(avg(s) / 60, 1) AS 平均分鐘,
  round(median(s) / 60, 1) AS 中位數分鐘
FROM (SELECT toString(properties.game) AS g, person_id, argMin(toFloat(properties.play_seconds), timestamp) AS s FROM events
  WHERE event = 'game_clear' AND properties.play_seconds IS NOT NULL AND ${SINCE_SQL}
  GROUP BY g, person_id)
GROUP BY 遊戲 ORDER BY 破關人數 DESC`);

// 原本是趨勢表(只算有頁面瀏覽的人、欄位英文), 改成查詢表: 每人只算一次, 來源與裝置取這個人第一筆紀錄
// 不重複人數: 每人只算在他最早的那個來源; 連結點擊次數: 每點一次短連結進站記一筆(link_open), 同一人重複點也照算
const SRC_COLS = `ifNull(toString(properties.utm_source), '') AS src,
      ifNull(toString(properties.link_code), '') != '' AS link,
      ifNull(toString(properties.utm_campaign), '') AS camp,
      ifNull(toString(properties.utm_content), '') AS post,
      ifNull(toString(properties.$device_type), '') AS dev`;
await upsert('各來源人數與裝置', '不重複人數: 每人只算一次, 算在他第一次進站的來源與裝置。連結點擊次數: 每點一次連結進站就算一次, 同一人重複點也照算(2026-11-09 之後才有紀錄)。瀏覽器擋掉數據的人算不到', `
SELECT multiIf(src != '', multiIf(src = 'threads', 'Threads', src = 'facebook', 'Facebook', src = 'bahamut', '巴哈姆特', src = 'discord', 'Discord', src = 'instagram', 'Instagram', src),
    link, '不指定平台', '直接進站') AS 來源平台,
  camp AS 活動, post AS 貼文代號,
  multiIf(dev = 'Mobile', '手機', dev = 'Desktop', '電腦', dev = 'Tablet', '平板', dev = '', '不明', dev) AS 裝置,
  sum(u) AS 不重複人數, sum(c) AS 連結點擊次數
FROM (
  SELECT argMin(src, timestamp) AS src, argMin(link, timestamp) AS link, argMin(camp, timestamp) AS camp, argMin(post, timestamp) AS post, argMin(dev, timestamp) AS dev, 1 AS u, 0 AS c
  FROM (SELECT person_id, timestamp, ${SRC_COLS} FROM events WHERE ${SINCE_SQL} AND ${REAL}) GROUP BY person_id
  UNION ALL
  SELECT ${SRC_COLS}, 0 AS u, 1 AS c FROM events WHERE event = 'link_open' AND ${SINCE_SQL} AND ${REAL}
)
GROUP BY 來源平台, 活動, 貼文代號, 裝置 ORDER BY 不重複人數 + 連結點擊次數 DESC`);

await upsert('各遊戲各關通關時間', '真的過關才算(失敗、重試不算), 時間含這一關失敗重試的時間; 馬戲團一天算一關', `
SELECT toString(properties.game) AS 遊戲, toInt(properties.level) AS 關卡, count() AS 通關次數, count(DISTINCT person_id) AS 人數,
  round(avg(toFloat(properties.play_seconds)) / 60, 1) AS 平均分鐘,
  round(median(toFloat(properties.play_seconds)) / 60, 1) AS 中位數分鐘
FROM events
WHERE event = 'level_clear' AND properties.play_seconds IS NOT NULL AND ${SINCE_SQL}
GROUP BY 遊戲, 關卡 ORDER BY 遊戲, 關卡`);

await upsert('每人在網站停留時間', '每人看得到網頁的時間加總(含玩遊戲、跨多次造訪)', `
SELECT count() AS 人數, round(avg(t) / 60000, 1) AS 平均分鐘, round(median(t) / 60000, 1) AS 中位數分鐘, round(max(t) / 60000, 1) AS 最長分鐘
FROM (SELECT person_id, sum(${FG}) AS t FROM events
  WHERE event = 'engaged' AND ${SINCE_SQL} AND ${REAL} GROUP BY person_id)`);

await upsert('各頁面停留時間', '各頁看得到的時間; 平均每人 = 總時間 / 有到過這頁的人數', `
SELECT multiIf(p = 'home', '首頁', p = 'play', '試玩頁', p = 'game', '遊玩中', p = 'vote', '投票頁', p = 'develop', '開發日誌', p) AS 頁面,
  count(DISTINCT person_id) AS 人數, round(sum(f) / 60000 / count(DISTINCT person_id), 1) AS 平均每人分鐘,
  round(sum(f) / 3600000, 1) AS 總時數
FROM (SELECT person_id, toString(properties.page) AS p, ${FG} AS f FROM events
  WHERE event = 'engaged' AND ${SINCE_SQL} AND ${REAL})
GROUP BY 頁面 ORDER BY 總時數 DESC`);

await upsert('各遊戲平均遊玩時間', '每次離開遊玩頁(含直接關分頁)一筆實際遊玩時間; 超過 2 小時不計', `
SELECT toString(properties.game) AS 遊戲, count() AS 遊玩次數,
  round(avg(toFloat(properties.seconds)) / 60, 1) AS 平均分鐘,
  round(median(toFloat(properties.seconds)) / 60, 1) AS 中位數分鐘
FROM events
WHERE event = 'game_leave' AND ${SINCE_SQL}
  AND toFloat(properties.seconds) BETWEEN 0 AND 7200
GROUP BY 遊戲 ORDER BY 遊玩次數 DESC`);

// 原本取每人「最長一次造訪」, 改成每人所有造訪加總
await upsert('主題 AB: 停留時間與很快離開的比例', '每人前景時間加總; 很快離開 = 沒點過任何東西且加總 < 10/30 秒', `
SELECT theme AS 主題, count() AS 人數, round(avg(fg) / 1000, 1) AS 平均停留秒數,
  round(100 * countIf(fg < 10000 AND NOT inter) / count(), 1) AS 十秒內離開百分比,
  round(100 * countIf(fg < 30000 AND NOT inter) / count(), 1) AS 三十秒內離開百分比
FROM (
  SELECT person_id, argMax(toString(properties.theme), timestamp) AS theme,
    sum(${FG}) AS fg, max(toString(properties.interacted) = 'true') AS inter
  FROM events WHERE event = 'engaged' AND ${SINCE_SQL} AND ${REAL}
  GROUP BY person_id
) GROUP BY theme ORDER BY theme`);

// 30 秒介紹影片: 每人每款只算一次, 歸到他看得最多的那一次, 四組不重疊:
// 看完 = 有一次播到結尾或最遠看到 95% 以上(拉進度條跳著看也算); 看了一段 = 沒看完但有一次實際播放 10 秒以上;
// 只看一下就關掉 = 每次實際播放都不到 10 秒; 沒播起來 = 點開了但影片一秒都沒播(多半是網路慢或載入失敗)
// 「全部」那列 = 至少看過一支的人
const TR_PCT = (cond, name) => `round(100 * countIf(${cond}) / count(), 1) AS ${name}`;
const TR_COLS = `count() AS 看影片人數,
  round(100 * count() / (SELECT count(DISTINCT person_id) FROM events
    WHERE event = '$pageview' AND properties.page = 'play' AND ${SINCE_SQL} AND ${REAL}), 1) AS 佔試玩頁人數百分比`;
await upsert('各遊戲 30 秒介紹影片', '每人每款只算一次, 歸到看得最多的那一次。佔試玩頁 = 看影片的人 / 到過試玩頁的人。看完 = 播到結尾或最遠看到 95% 以上(跳著看也算); 看了一段 = 沒看完但實際播放 10 秒以上; 只看一下就關掉 = 每次實際播放都不到 10 秒; 沒播起來 = 影片一秒都沒播(多半是網路慢或載入失敗)。四組加起來是看影片的人(關掉時沒送出紀錄的少數人不在四組裡)。「全部」= 至少看過一支的人', `
SELECT 遊戲, 看影片人數, 佔試玩頁人數百分比, 沒播起來百分比, 只看一下就關掉百分比, 看了一段百分比, 看完百分比 FROM (
  SELECT g AS 遊戲, 0 AS k, ${TR_COLS},
    ${TR_PCT('nc > 0 AND NOT d AND mp = 0', '沒播起來百分比')},
    ${TR_PCT('NOT d AND mp > 0 AND mp < 10000', '只看一下就關掉百分比')},
    ${TR_PCT('NOT d AND mp >= 10000', '看了一段百分比')},
    ${TR_PCT('d', '看完百分比')}
  FROM (SELECT toString(properties.game) AS g, person_id,
      countIf(event = 'trailer_close') AS nc,
      maxIf(toFloat(properties.played_ms), event = 'trailer_close') AS mp,
      max(event = 'trailer_close' AND (toString(properties.completed) = 'true' OR toFloat(properties.watched_pct) >= 95)) AS d
    FROM events WHERE event IN ('trailer_open', 'trailer_close') AND ${SINCE_SQL}
    GROUP BY g, person_id)
  GROUP BY g
  UNION ALL
  SELECT '全部(至少看一支)' AS 遊戲, 1 AS k, ${TR_COLS}, NULL, NULL, NULL, NULL
  FROM (SELECT DISTINCT person_id FROM events WHERE event = 'trailer_open' AND ${SINCE_SQL})
) ORDER BY k, 看影片人數 DESC`);

// 首頁影片: 進首頁 → 按播放 → 看完(中途關掉不算看完); 同一人當天內完成才算
{
  const name = '漏斗: 進首頁 → 播放影片 → 看完影片';
  const step = (event, props) => ({ kind: 'EventsNode', event, math: 'total', ...(props ? { properties: props } : {}) });
  const query = { kind: 'InsightVizNode', source: { kind: 'FunnelsQuery',
    series: [step('$pageview', [{ key: 'page', value: ['home'], operator: 'exact', type: 'event' }]), step('video_play'), step('video_complete')],
    dateRange: { date_from: SINCE_UTC, date_to: null, explicitDate: true },
    funnelsFilter: { funnelWindowInterval: 1, funnelWindowIntervalUnit: 'day', funnelVizType: 'steps' } } };
  query.source.series[0].custom_name = '進首頁'; query.source.series[1].custom_name = '播放影片'; query.source.series[2].custom_name = '看完影片';
  const description = '進首頁的人裡有幾成按播放、按播放的人裡有幾成看完; 一天內完成才算';
  const old = existing.find(i => i.name === name);
  if (old) { await ph(`/insights/${old.id}/`, { description, query }, 'PATCH'); console.log(`已更新: ${name}`); }
  else { await ph('/insights/', { name, description, dashboards: [dash?.id], query }); console.log(`已新增: ${name}`); }
}

// 每天進站人數: 折線圖, 用台灣時間切日期(趨勢圖只能照專案時區 UTC 切, 早上 8 點會斷成兩天, 所以用查詢語法畫)
{
  const name = '每天進站人數';
  const query = { ...hogql(`
SELECT toDate(toTimeZone(timestamp, 'Asia/Taipei')) AS 日期, count(DISTINCT person_id) AS 進站人數
FROM events WHERE event = '$pageview' AND ${SINCE_SQL} AND ${REAL}
GROUP BY 日期 ORDER BY 日期`),
    display: 'ActionsLineGraph', chartSettings: { xAxis: { column: '日期' }, yAxis: [{ column: '進站人數' }] } };
  const description = '每天有幾個人進網站(任何一頁都算, 同一人一天只算一次; 日期照台灣時間)。' + REAL_NOTE;
  const old = existing.find(i => i.name === name);
  if (old) { await ph(`/insights/${old.id}/`, { description, query }, 'PATCH'); console.log(`已更新: ${name}`); }
  else { await ph('/insights/', { name, description, dashboards: [dash?.id], query }); console.log(`已新增: ${name}`); }
}

// 趨勢與漏斗圖(第一次設定建的)沒有查詢語法可改, 直接把日期範圍設成從起算時間開始
for (const name of ['漏斗: 進站 → 開始玩 → 投票', '漏斗: 進站 → 開始玩 → 留言']) {
  const i = existing.find(x => x.name === name);
  if (!i?.query) { console.log(`找不到: ${name}`); continue; }
  const q = structuredClone(i.query), src = q.source || q;
  src.dateRange = { ...(src.dateRange || {}), date_from: SINCE_UTC, date_to: null, explicitDate: true };
  await ph(`/insights/${i.id}/`, { query: q }, 'PATCH'); console.log(`已更新起算時間: ${name}`);
}
