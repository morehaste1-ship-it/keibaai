/**
 * 地方競馬（NAR）の試し用データベース（data/nar.sqlite）。JRA のデータベース（keiba.sqlite）とは別のファイル。
 *
 * 2026-11-28 の段階では「人気ごとの回収率を JRA と比べる」ための結果と払戻だけを持つ。
 * 予想に使うようになったら、項目を足す（そのときは移行の手順を決める）
 */
import Database from 'better-sqlite3';
import fs from 'fs';
import path from 'path';

export type NarDB = Database.Database;

/** 既定の保存先。環境変数 KEIBA_NAR_DB_PATH で変更可能 */
export const NAR_DB_PATH = process.env.KEIBA_NAR_DB_PATH || path.resolve(process.cwd(), 'data', 'nar.sqlite');

export function openNarDatabase(dbPath: string = NAR_DB_PATH): NarDB {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new Database(dbPath);
  db.pragma('journal_mode = WAL');
  db.exec(`
    -- レース（結果ページから）
    CREATE TABLE IF NOT EXISTS nar_races (
      race_id         TEXT PRIMARY KEY,      -- netkeiba のレースID（12桁）
      date            TEXT NOT NULL,         -- YYYY-MM-DD
      venue_code      TEXT NOT NULL,
      venue_name      TEXT NOT NULL,
      race_no         INTEGER NOT NULL,
      race_name       TEXT,
      surface         TEXT,
      distance        INTEGER,
      track_condition TEXT,
      headcount       INTEGER,
      fetched_at      TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_nar_races_date ON nar_races(date);
    -- 着順（1頭1行）
    CREATE TABLE IF NOT EXISTS nar_results (
      race_id         TEXT NOT NULL,
      horse_number    INTEGER NOT NULL,
      horse_id        TEXT,
      horse_name      TEXT,
      finish_position INTEGER,               -- 取消・除外・中止は null
      finish_text     TEXT,
      popularity      INTEGER,
      win_odds        REAL,
      PRIMARY KEY (race_id, horse_number)
    );
    -- 払戻（券種ごと。100円あたり）
    CREATE TABLE IF NOT EXISTS nar_payouts (
      race_id   TEXT NOT NULL,
      bet_type  TEXT NOT NULL,               -- tansho / fukusho / wide / umaren / umatan / sanrenpuku / sanrentan
      combo     TEXT NOT NULL,               -- 馬番を「-」でつないだもの（順序のある券種は着順どおり）
      payout    INTEGER NOT NULL,
      PRIMARY KEY (race_id, bet_type, combo)
    );
    -- 調べ終えた日（開催一覧を読み、対象の場のレースをすべて読んだ日）
    CREATE TABLE IF NOT EXISTS nar_days (
      date       TEXT NOT NULL,              -- YYYY-MM-DD
      venues     TEXT NOT NULL,              -- 対象にした場のコード（例 42,43,44,45）
      races      INTEGER NOT NULL,           -- 対象のレース数
      saved      INTEGER NOT NULL,           -- 保存できたレース数
      checked_at TEXT NOT NULL,
      PRIMARY KEY (date, venues)
    );
  `);
  return db;
}
