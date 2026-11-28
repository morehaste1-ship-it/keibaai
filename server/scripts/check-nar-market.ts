/**
 * 地方競馬（NAR）と JRA の「人気ごとの回収率」を比べる（読むだけ・どちらのデータベースにも書き込まない）
 *
 * 実行: npm run nar-market                                  … 地方競馬の集めた期間と同じ期間の JRA と比べる
 *
 * 見るもの（100円ずつ買ったとして）
 *  - 単勝・複勝：人気の帯（1・2・3・4〜5・6〜9・10番人気以下）ごとの回収率
 *  - 3連複・3連単：1〜3番人気の組み合わせ1点の的中率・回収率
 * 「人気薄が過小評価されている（オッズが割れていて、人気薄を買うほうが得）」なら、人気薄の帯の回収率が JRA より高く出る。
 * 回収率は高配当で大きく動くので、件数（頭数・レース数）も一緒に見る
 */
import { openDatabase } from '../db/index';
import { openNarDatabase } from '../db/nar-db';

const BANDS: { label: string; test: (p: number) => boolean }[] = [
  { label: '1番人気', test: (p) => p === 1 },
  { label: '2番人気', test: (p) => p === 2 },
  { label: '3番人気', test: (p) => p === 3 },
  { label: '4〜5番人気', test: (p) => p >= 4 && p <= 5 },
  { label: '6〜9番人気', test: (p) => p >= 6 && p <= 9 },
  { label: '10番人気以下', test: (p) => p >= 10 },
];

/** 1レース分（人気・着順・払戻） */
interface RaceData {
  horses: { num: number; pop: number }[];
  pay: Record<string, Map<string, number>>;
}

interface Stat {
  n: number;
  hits: number;
  ret: number;
}
const newStat = (): Stat => ({ n: 0, hits: 0, ret: 0 });
const roi = (s: Stat) => (s.n > 0 ? `${((s.ret / (s.n * 100)) * 100).toFixed(1)}%` : '-');
const rate = (s: Stat) => (s.n > 0 ? `${((s.hits / s.n) * 100).toFixed(1)}%` : '-');

function analyze(races: RaceData[]) {
  const tan = BANDS.map(newStat);
  const fuku = BANDS.map(newStat);
  const trio = newStat();
  const tri = newStat();
  let heads = 0;
  for (const r of races) {
    heads += r.horses.length;
    for (const h of r.horses) {
      const i = BANDS.findIndex((b) => b.test(h.pop));
      if (i < 0) continue;
      const t = r.pay.tansho?.get(String(h.num));
      const f = r.pay.fukusho?.get(String(h.num));
      tan[i].n++;
      fuku[i].n++;
      if (t) {
        tan[i].hits++;
        tan[i].ret += t;
      }
      if (f) {
        fuku[i].hits++;
        fuku[i].ret += f;
      }
    }
    const top = [1, 2, 3].map((p) => r.horses.find((h) => h.pop === p)?.num);
    if (top.every((x) => x !== undefined)) {
      const nums = top as number[];
      trio.n++;
      const p1 = r.pay.sanrenpuku?.get([...nums].sort((a, b) => a - b).join('-'));
      if (p1) {
        trio.hits++;
        trio.ret += p1;
      }
      tri.n++;
      const p2 = r.pay.sanrentan?.get(nums.join('-'));
      if (p2) {
        tri.hits++;
        tri.ret += p2;
      }
    }
  }
  return { races: races.length, avgHeads: races.length ? heads / races.length : 0, tan, fuku, trio, tri };
}

function pad(text: string, width: number): string {
  const w = [...text].reduce((n, c) => n + (c.charCodeAt(0) > 0xff ? 2 : 1), 0);
  return text + ' '.repeat(Math.max(0, width - w));
}

function main(): void {
  const nar = openNarDatabase();
  const jra = openDatabase();
  try {
    const span = nar.prepare('SELECT MIN(date) a, MAX(date) b FROM nar_races').get() as { a: string | null; b: string | null };
    if (!span.a || !span.b) {
      console.log('[Market] 地方競馬のデータがまだありません（先に npm run nar-results）');
      return;
    }

    // 地方競馬
    const narRaces = new Map<string, RaceData & { venue: string }>();
    for (const r of nar.prepare('SELECT race_id, venue_name FROM nar_races').all() as { race_id: string; venue_name: string }[]) {
      narRaces.set(r.race_id, { venue: r.venue_name, horses: [], pay: {} });
    }
    for (const h of nar.prepare('SELECT race_id, horse_number, popularity FROM nar_results WHERE popularity IS NOT NULL').all() as {
      race_id: string;
      horse_number: number;
      popularity: number;
    }[]) {
      narRaces.get(h.race_id)?.horses.push({ num: h.horse_number, pop: h.popularity });
    }
    for (const p of nar.prepare('SELECT race_id, bet_type, combo, payout FROM nar_payouts').all() as {
      race_id: string;
      bet_type: string;
      combo: string;
      payout: number;
    }[]) {
      const r = narRaces.get(p.race_id);
      if (!r) continue;
      (r.pay[p.bet_type] ??= new Map()).set(p.combo, p.payout);
    }

    // JRA（同じ期間。全券種の払戻を保存しているレースだけ）
    const jraRaces: RaceData[] = [];
    for (const row of jra
      .prepare(
        `SELECT o.finishes_json f, o.payouts_json p FROM race_outcomes o JOIN races r ON r.race_key = o.race_key
          WHERE r.date BETWEEN ? AND ? AND o.payouts_json IS NOT NULL`,
      )
      .all(span.a, span.b) as { f: string; p: string }[]) {
      const finishes = JSON.parse(row.f) as { horseNumber: number; popularity: number | null }[];
      const payouts = JSON.parse(row.p) as Record<string, { combo: number[]; payout: number }[]>;
      const pay: RaceData['pay'] = {};
      for (const [type, list] of Object.entries(payouts)) pay[type] = new Map(list.map((x) => [x.combo.join('-'), x.payout]));
      jraRaces.push({ horses: finishes.filter((f) => typeof f.popularity === 'number').map((f) => ({ num: f.horseNumber, pop: f.popularity as number })), pay });
    }

    const all = analyze([...narRaces.values()]);
    const j = analyze(jraRaces);
    console.log(`[Market] 期間 ${span.a}〜${span.b}`);
    console.log(`[Market] 地方 ${all.races}レース（平均 ${all.avgHeads.toFixed(1)}頭）・JRA ${j.races}レース（平均 ${j.avgHeads.toFixed(1)}頭）`);
    console.log(`\n[Market] 単勝の回収率（的中率）`);
    console.log(`  ${pad('人気', 14)}${pad('地方', 22)}JRA`);
    BANDS.forEach((b, i) => console.log(`  ${pad(b.label, 14)}${pad(`${roi(all.tan[i])}（${rate(all.tan[i])}・${all.tan[i].n}頭）`, 22)}${roi(j.tan[i])}（${rate(j.tan[i])}・${j.tan[i].n}頭）`));
    console.log(`\n[Market] 複勝の回収率（的中率）`);
    BANDS.forEach((b, i) => console.log(`  ${pad(b.label, 14)}${pad(`${roi(all.fuku[i])}（${rate(all.fuku[i])}）`, 22)}${roi(j.fuku[i])}（${rate(j.fuku[i])}）`));
    console.log(`\n[Market] 1〜3番人気の組み合わせ1点`);
    console.log(`  3連複  地方 ${roi(all.trio)}（的中 ${rate(all.trio)}）／JRA ${roi(j.trio)}（的中 ${rate(j.trio)}）`);
    console.log(`  3連単  地方 ${roi(all.tri)}（的中 ${rate(all.tri)}）／JRA ${roi(j.tri)}（的中 ${rate(j.tri)}）`);

    // 場ごと（単勝の人気の帯）
    const venues = [...new Set([...narRaces.values()].map((r) => r.venue))];
    console.log(`\n[Market] 場ごとの単勝の回収率（1番人気／4〜5番人気／6〜9番人気／10番人気以下）`);
    for (const v of venues) {
      const a = analyze([...narRaces.values()].filter((r) => r.venue === v));
      console.log(`  ${pad(v, 8)}${a.races}R  ${roi(a.tan[0])}／${roi(a.tan[3])}／${roi(a.tan[4])}／${roi(a.tan[5])}`);
    }
    console.log('\n[Market] 見方：人気薄の帯で地方の回収率が JRA よりはっきり高ければ、「オッズが割れて人気薄が得」の兆しです。件数の少ない帯は偶然で動きます');
  } finally {
    nar.close();
    jra.close();
  }
}

try {
  main();
} catch (err: any) {
  console.error('[Market] 失敗:', err?.message ?? err);
  process.exitCode = 1;
}
