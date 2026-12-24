#!/usr/bin/env node
/**
 * ふたみの日（Futami Special Day）の日付リストをルールから再計算して更新する
 *
 * 2026-08-17 運営（西田さん）要望：
 *   「毎月23日。23日が土・日・祝日に当たる場合は翌平日を代替日とする」
 *   （公式サイト https://www.fureai-iyosasaeru.com/ サウナページの記載どおり）
 *   ＋ 社長確認 2026-08-17：「火曜日も翌営業日でお願いします」
 *      → 公園の定休日は火曜（config/business_calendar.defaultClosedDays = [2]）。
 *        火曜に置くとカレンダーが「休」になり、ふたみマークも出ず予約導線が消える
 *        （index.html の disabled 判定でマーク描画ごと落ちるため、静かに開催なしになる）。
 *
 * ★過ぎた日と9月までは触らない：2026-09-23 に既にふたみの日の予約が入っていたため。
 *   適用は「今日」と 2026-10-01 の遅い方から（運営指示「10月以降のカレンダーから順次適用」）。
 *   今月のふたみの日がもう過ぎていれば、今月は足しも消しもしない（1か月に2日できるのを防ぐ）。
 *
 * ★日付を動かすと、その日のサウナ予約の扱いも変わる（ふたみの日は通常の貸切サウナを受けない）。
 *   消える日・増える日に確定済みのサウナ予約があれば予約番号を出し、--force が無ければ書き込まない。
 *
 * 書き込み先：Firestore /config/special_days.sauna_capacity_days（配列）
 *   → Cloud Functions は lib/futamiDays.ts が 30秒キャッシュで読む（キャッシュは自然に切れる）。
 *   → 公開カレンダー・staff2 月俯瞰・料金(2,300円/人)・8名共有枠・通知メールが全部これ1本で連動する。
 *
 * 使い方:
 *   node scripts/set_futami_days_20260817.js          # DRY-RUN（差分表示のみ）
 *   node scripts/set_futami_days_20260817.js --apply  # 実書込み
 *   node scripts/set_futami_days_20260817.js --apply --force  # 予約のある日を動かすと承知のうえで書く
 *   ※ firebase-admin は functions/node_modules にあるので functions ディレクトリから実行するか
 *      NODE_PATH=../functions/node_modules を付ける。
 */

const BASE_CUTOVER = '2026-10-01';   // これより前は入れ替えない（9月までの既存予約を守る）
const UNTIL = { year: 2028, month: 3 };  // 現行リストと同じ地平線を維持

// 祝日テーブル（出典: https://holidays-jp.github.io/api/v1/date.json 取得 2026-08-17）
// 2028年ぶんは内閣府未公表のため、日付が法定で固定の祝日のみ手当てしてある。
// 対象は「23日〜その数日後」だけなので、変動祝日（春分・秋分）の未確定は影響しない。
const HOLIDAYS = new Set([
  '2026-09-21', '2026-09-22', '2026-09-23', '2026-10-12', '2026-11-03', '2026-11-23',
  '2027-01-01', '2027-01-11', '2027-02-11', '2027-02-23', '2027-03-21', '2027-03-22',
  '2027-04-29', '2027-05-03', '2027-05-04', '2027-05-05', '2027-07-19', '2027-08-11',
  '2027-09-20', '2027-09-23', '2027-10-11', '2027-11-03', '2027-11-23',
  '2028-01-01', '2028-02-11', '2028-02-23', '2028-03-20',
]);

const WD = '日月火水木金土';

/** businessDays.ts の isClosedDay と同じ規約：YYYY-MM-DD を UTC 日付として曜日を取る。 */
function utcDow(dateStr) {
  return new Date(dateStr + 'T00:00:00Z').getUTCDay();
}
function addDays(dateStr, n) {
  const d = new Date(dateStr + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
function isSatSunHoliday(dateStr) {
  const dow = utcDow(dateStr);
  return dow === 0 || dow === 6 || HOLIDAYS.has(dateStr);
}
/** 公園の休館日か（forceClosed > forceOpen > defaultClosedDays の順は businessDays.ts と同じ）。 */
function isParkClosed(dateStr, cal) {
  if (cal.forceClosed.includes(dateStr)) return true;
  if (cal.forceOpen.includes(dateStr)) return false;
  return cal.defaultClosedDays.includes(utcDow(dateStr));
}

/**
 * その月のふたみの日を返す。23日から始めて「土日祝でなく、かつ公園が開いている日」まで前に送る。
 * 送り先が無限に伸びないよう 14 日で打ち切る（実運用では最大でも数日）。
 */
function futamiDayForMonth(year, month, cal) {
  let d = `${year}-${String(month).padStart(2, '0')}-23`;
  for (let i = 0; i < 14; i++) {
    if (!isSatSunHoliday(d) && !isParkClosed(d, cal)) return d;
    d = addDays(d, 1);
  }
  throw new Error(`14日送っても営業日が見つからない: ${year}-${month}`);
}

/** JST の今日。 */
function jstToday(nowMs = Date.now()) {
  return new Date(nowMs + 9 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

/**
 * 今の一覧と営業カレンダーから、次の一覧と「消える日・増える日」を出す（純粋関数）。
 */
function planFutamiDays({ current, cal, today }) {
  const cutover = today > BASE_CUTOVER ? today : BASE_CUTOVER;
  const keep = current.filter(d => d < cutover).sort();
  const upcoming = current.filter(d => d >= cutover).sort();

  const recomputed = [];
  let y = Number(cutover.slice(0, 4));
  let m = Number(cutover.slice(5, 7));
  while (y < UNTIL.year || (y === UNTIL.year && m <= UNTIL.month)) {
    const month = `${y}-${String(m).padStart(2, '0')}`;
    const day = futamiDayForMonth(y, m, cal);
    if (day < cutover || keep.some(d => d.startsWith(month))) {
      recomputed.push(...upcoming.filter(d => d.startsWith(month)));
    } else {
      recomputed.push(day);
    }
    if (++m === 13) { m = 1; y++; }
  }

  const next = Array.from(new Set([...keep, ...recomputed])).sort();
  return {
    cutover,
    keep,
    next,
    upcomingNext: next.filter(d => d >= cutover),
    removed: upcoming.filter(d => !next.includes(d)),
    added: next.filter(d => !current.includes(d)),
  };
}

/** 一覧と営業カレンダーを読む。get は通常の読取とトランザクション内の読取を差し替えるため。 */
async function readConfig(db, get) {
  const specialDoc = await get(db.doc('config/special_days'));
  const calDoc = await get(db.doc('config/business_calendar'));
  const calData = calDoc.exists ? calDoc.data() : {};
  return {
    current: ((specialDoc.exists && specialDoc.data().sauna_capacity_days) || []).slice().sort(),
    cal: {
      defaultClosedDays: Array.isArray(calData.defaultClosedDays) ? calData.defaultClosedDays : [2],
      forceOpen: Array.isArray(calData.forceOpen) ? calData.forceOpen : [],
      forceClosed: Array.isArray(calData.forceClosed) ? calData.forceClosed : [],
    },
  };
}

/** その日に入っている確定済みサウナ予約の予約番号（{ 日付: [予約番号] }・0件の日は載せない）。 */
async function readBooked(db, get, dates) {
  const booked = {};
  for (const date of dates) {
    const snap = await get(db.collection('reservations').where('startDate', '==', date));
    const ids = snap.docs
      .filter(d => {
        const x = d.data();
        return x.status === 'confirmed' && Array.isArray(x.roomIds)
          && x.roomIds.some(r => r === 'sauna' || r === 'sauna_share');
      })
      .map(d => d.data().displayId || d.id)
      .sort();
    if (ids.length > 0) booked[date] = ids;
  }
  return booked;
}

/** 終了コードを返す（0=正常 / 1=止めた）。 */
async function run({ db, serverTimestamp, apply, force, today, log = console.log }) {
  log('Mode:', apply ? '★APPLY（実書込み）' : 'DRY-RUN');
  log('');

  const direct = target => target.get();
  const shown = await readConfig(db, direct);
  const plan = planFutamiDays({ ...shown, today });
  if (plan.next.length > 365) throw new Error(`365件上限を超えた: ${plan.next.length}`);
  const changedDates = [...plan.removed, ...plan.added];
  const booked = await readBooked(db, direct, changedDates);

  log('定休日(曜日番号 0=日):', shown.cal.defaultClosedDays,
    '→', shown.cal.defaultClosedDays.map(n => WD[n]).join('・') + '曜');

  log('');
  log(`■ ${plan.cutover} より前（据え置き・${plan.keep.length}件）`);
  plan.keep.forEach(d => log(`   ${d} (${WD[utcDow(d)]})`));

  log('');
  log(`■ ${plan.cutover} 以降（${plan.upcomingNext.length}件）`);
  for (const d of plan.upcomingNext) {
    const base = `${d.slice(0, 7)}-23`;
    const why = d === base ? '' : `23日(${WD[utcDow(base)]})が土日祝/定休日 → 翌営業日`;
    log(`   ${d} (${WD[utcDow(d)]})  ${plan.added.includes(d) ? '← 増える' : '  変更なし'}  ${why}`);
  }

  const note = d => (booked[d] ? `  ★サウナ予約 ${booked[d].length}件: ${booked[d].join(', ')}` : '');
  log('');
  log(`■ 消える日（${plan.removed.length}件）`);
  plan.removed.forEach(d => log(`   ${d} (${WD[utcDow(d)]})${note(d)}`));
  log(`■ 増える日（${plan.added.length}件）`);
  plan.added.forEach(d => log(`   ${d} (${WD[utcDow(d)]})${note(d)}`));

  log('');
  log(`合計 ${plan.next.length}件 / 消える ${plan.removed.length}件・増える ${plan.added.length}件`);

  const bookedDates = Object.keys(booked);
  if (bookedDates.length > 0) {
    log('');
    log(`⚠️ 動かす日に確定済みのサウナ予約があります（${bookedDates.join(', ')}）。先に運営へ確認してください。`);
  }
  if (!apply) {
    log('');
    log('DRY-RUN のため書き込みませんでした。--apply で反映します。');
    return 0;
  }
  if (bookedDates.length > 0 && !force) {
    log('予約のある日が動くため、書き込まずに終了します。承知のうえで書く時だけ --force を付けてください。');
    return 1;
  }

  // ★3（Firestore 書込みはトランザクション内）に合わせる。handlers/availability.ts の
  //    POST /futamiDays と同じ形（merge + updatedAt）で書く。
  // 表示してから書くまでに職員が休館日や予約を動かしていたら、古い計算のまま上書きしない。
  await db.runTransaction(async tx => {
    const inTx = target => tx.get(target);
    const now = await readConfig(db, inTx);
    const nowBooked = await readBooked(db, inTx, changedDates);
    if (JSON.stringify([now, nowBooked]) !== JSON.stringify([shown, booked])) {
      throw new Error('表示した後にふたみの日・営業カレンダー・予約が変わりました。もう一度やり直してください');
    }
    tx.set(
      db.doc('config/special_days'),
      { sauna_capacity_days: plan.next, updatedAt: serverTimestamp() },
      { merge: true }
    );
  });
  log('✅ 書き込み完了。Functions 側の30秒キャッシュが切れ次第、公開カレンダーへ反映されます。');
  return 0;
}

if (require.main === module) {
  // firebase-admin は functions/node_modules にしか無い。テストから読む時に要らないよう、ここで読む。
  const admin = require('firebase-admin');
  admin.initializeApp({ projectId: 'futami-yoyaku-492607' });
  run({
    db: admin.firestore(),
    serverTimestamp: () => admin.firestore.FieldValue.serverTimestamp(),
    apply: process.argv.includes('--apply'),
    force: process.argv.includes('--force'),
    today: jstToday(),
  }).then(code => process.exit(code)).catch(e => {
    console.error('失敗:', e.message);
    process.exit(1);
  });
}

module.exports = { jstToday, planFutamiDays, run };
