/**
 * 地方競馬（NAR）の結果と払戻を集める（試し用。data/nar.sqlite に保存。JRA のデータベースには書き込まない）
 *
 * 実行: caffeinate -i npm run nar-results                           … 南関東4場（浦和・船橋・大井・川崎）の過去1年分
 *       npm run nar-results -- --from 2026-01-01 --to 2026-11-27     … 期間を指定
 *       npm run nar-results -- --venues 42,44                         … 場を指定（会場コードは netkeiba.ts の NAR_VENUES）
 *       npm run nar-results -- --status                               … 集まった件数だけ表示
 *
 * - 新しい日から順に、開催一覧 → 対象の場のレースの結果ページを読む。保存済みのレース・調べ終えた日は読み直さない
 * - 地方競馬のページ（nar.netkeiba.com）だけを読み、JRA の取得（夜間処理・出馬表・さかのぼり取得）とは別に動く。
 *   取得の印（crawl.lock）は使わず、二重に起動しないよう data/nar.lock を使う。間隔は5秒
 * - アクセス制限の兆候が出たら止める（あとで同じコマンドで続きから）
 * - 中止・不成立などで結果が読めないレースは、その日の「保存できなかった」に数えて先へ進む
 */
import fs from 'node:fs';
import path from 'node:path';
import { NarDB, NAR_DB_PATH, openNarDatabase } from '../db/nar-db';
import { NetkeibaSource, NAR_VENUES } from '../sources/netkeiba';
import { PoliteFetcher } from '../sources/fetcher';

const DEFAULT_VENUES = ['42', '43', '44', '45'];
const LOCK = path.join(path.dirname(NAR_DB_PATH), 'nar.lock');

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}
function ymd(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function acquire(): boolean {
  try {
    const fd = fs.openSync(LOCK, 'wx');
    fs.writeSync(fd, String(process.pid));
    fs.closeSync(fd);
    return true;
  } catch {
    // 残った印（前回が途中で終わった）なら、そのプロセスがもう無いことを確かめて取り直す
    try {
      const pid = Number(fs.readFileSync(LOCK, 'utf8'));
      if (pid > 0) {
        try {
          process.kill(pid, 0);
          return false; // まだ動いている
        } catch {
          fs.unlinkSync(LOCK);
          return acquire();
        }
      }
    } catch {
      /* 読めなければ取らない */
    }
    return false;
  }
}

function status(db: NarDB): void {
  const r = db.prepare('SELECT COUNT(*) n, MIN(date) a, MAX(date) b FROM nar_races').get() as { n: number; a: string | null; b: string | null };
  const byVenue = db.prepare('SELECT venue_name v, COUNT(*) n FROM nar_races GROUP BY venue_name ORDER BY n DESC').all() as { v: string; n: number }[];
  const days = db.prepare('SELECT COUNT(*) n FROM nar_days').get() as { n: number };
  const size = fs.existsSync(NAR_DB_PATH) ? fs.statSync(NAR_DB_PATH).size : 0;
  console.log(`[NAR] 保存済み ${r.n}レース（${r.a ?? '-'}〜${r.b ?? '-'}）・調べ終えた日 ${days.n}日・ファイル ${(size / 1024 / 1024).toFixed(1)}MB`);
  console.log(`[NAR]   ${byVenue.map((x) => `${x.v} ${x.n}`).join('・') || '-'}`);
}

async function main(): Promise<void> {
  console.log(`[NAR] script start ${new Date().toISOString()}`);
  const db = openNarDatabase();
  try {
    if (process.argv.includes('--status')) {
      status(db);
      return;
    }
    const venues = (arg('venues') ?? DEFAULT_VENUES.join(',')).split(',').map((v) => v.trim()).filter((v) => NAR_VENUES[v]);
    if (venues.length === 0) {
      console.log('[NAR] 対象の場がありません（--venues の会場コードを確かめてください）');
      return;
    }
    const venueKey = venues.join(',');
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const to = arg('to') ? new Date(`${arg('to')}T00:00:00`) : new Date(today.getTime() - 86400000);
    const from = arg('from') ? new Date(`${arg('from')}T00:00:00`) : new Date(today.getTime() - 365 * 86400000);
    if (!(from <= to)) {
      console.log('[NAR] 期間が正しくありません（--from は --to より前の日付）');
      return;
    }
    if (!acquire()) {
      console.log('[NAR] すでに動いているため、今回は何もしません');
      return;
    }
    console.log(`[NAR] 対象 ${venues.map((v) => NAR_VENUES[v]).join('・')}／${ymd(from)}〜${ymd(to)}（新しい日から）`);
    const source = new NetkeibaSource(new PoliteFetcher({ minIntervalMs: 5000 }));
    const dayDone = db.prepare('SELECT 1 FROM nar_days WHERE date = ? AND venues = ?');
    const raceSaved = db.prepare('SELECT 1 FROM nar_races WHERE race_id = ?');
    const insRace = db.prepare(
      `INSERT OR REPLACE INTO nar_races (race_id, date, venue_code, venue_name, race_no, race_name, surface, distance, track_condition, headcount, fetched_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const insResult = db.prepare(
      `INSERT OR REPLACE INTO nar_results (race_id, horse_number, horse_id, horse_name, finish_position, finish_text, popularity, win_odds)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const insPayout = db.prepare('INSERT OR REPLACE INTO nar_payouts (race_id, bet_type, combo, payout) VALUES (?, ?, ?, ?)');
    const insDay = db.prepare('INSERT OR REPLACE INTO nar_days (date, venues, races, saved, checked_at) VALUES (?, ?, ?, ?, ?)');

    let pages = 0;
    let savedTotal = 0;
    for (let d = new Date(to); d >= from; d.setDate(d.getDate() - 1)) {
      const date = ymd(d);
      if (dayDone.get(date, venueKey)) continue;
      let ids: string[];
      try {
        ids = (await source.fetchNarRaceIds(date.replace(/-/g, ''))).filter((id) => venues.includes(id.substring(4, 6)));
        pages++;
      } catch (err: any) {
        if (err?.name === 'RateLimitedError') {
          console.log(`[NAR] アクセス制限の兆候のため止めます（${err.message}）。時間をおいて同じコマンドで続きから取得できます`);
          break;
        }
        console.log(`[NAR] ${date}: 開催一覧を読めませんでした（${err?.message ?? err}）。次回に回します`);
        continue;
      }
      let saved = 0;
      let stop = false;
      for (const id of ids) {
        if (raceSaved.get(id)) {
          saved++;
          continue;
        }
        try {
          const o = await source.fetchNarRaceOutcome(id);
          pages++;
          const now = new Date().toISOString();
          db.transaction(() => {
            insRace.run(id, date, id.substring(4, 6), NAR_VENUES[id.substring(4, 6)], Number(id.substring(10, 12)), o.result.raceName, o.result.surface, o.result.distance, o.result.trackCondition, o.result.headcount, now);
            for (const r of o.result.rows) insResult.run(id, r.horseNumber, r.horseId ?? null, r.horseName, r.finishPosition, r.finishText, r.popularity, r.winOdds);
            for (const [type, list] of Object.entries(o.payouts)) for (const p of list ?? []) insPayout.run(id, type, p.combo.join('-'), p.payout);
          })();
          saved++;
          savedTotal++;
        } catch (err: any) {
          if (err?.name === 'RateLimitedError') {
            console.log(`[NAR] アクセス制限の兆候のため止めます（${err.message}）。時間をおいて同じコマンドで続きから取得できます`);
            stop = true;
            break;
          }
          console.log(`[NAR] ${id}: 結果を読めませんでした（${err?.message ?? err}）`);
        }
      }
      if (stop) break;
      insDay.run(date, venueKey, ids.length, saved, new Date().toISOString());
      if (ids.length > 0) console.log(`[NAR] ${date}: ${ids.length}レース中 ${saved}レースを保存`);
    }
    console.log(`[NAR] 今回 ${savedTotal}レースを保存（読んだページ ${pages}）`);
    status(db);
  } finally {
    db.close();
    try {
      if (fs.existsSync(LOCK) && fs.readFileSync(LOCK, 'utf8') === String(process.pid)) fs.unlinkSync(LOCK);
    } catch {
      /* 印が消せなくても次回のプロセス確認で取り直せる */
    }
    console.log(`[NAR] script end ${new Date().toISOString()}`);
  }
}

main();
