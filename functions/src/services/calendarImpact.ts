// 休館・停止設定の dry-run で「矛盾する既存予約」を Firestore から拾うサービス
//
// 2026-08-02 新設（元は handlers/availability.ts に直書き）。
// 判定そのものは lib/facilityImpact.ts の純粋関数が持ち、このファイルは
// 「どの範囲を読むか」「どこで打ち切るか」だけを受け持つ。一切書込みをしない読取専用。

import * as admin from 'firebase-admin';
import { BusinessCalendar } from '../lib/businessDays';
import { RESERVATION_STATUS } from '../constants';
import {
  AffectedReservation,
  CalendarChange,
  DRY_RUN_AFFECTED_LIMIT,
  DRY_RUN_SCAN_LIMIT,
  judgedDateRange,
  mergeDateRanges,
  newlyClosedDateRange,
  reservationHitsClosedSettings,
  reservationHitsNewlyClosedDay,
  scanRangeForJudgedDates,
  toAffectedReservation,
  toReservationLike,
} from '../lib/facilityImpact';

export interface AffectedReservationsResult {
  affected: AffectedReservation[];
  count: number;
  /** 読み取り上限に当たって全件は見ていない（＝件数が過少かもしれない）ことを職員へ伝える */
  truncated: boolean;
}

/**
 * これから保存しようとしている設定と矛盾する confirmed 予約を洗い出す。
 *
 * added〜 はどちらも「**今回追加されるぶんだけ**」を渡すこと（現行 config との差分）。
 * 送信された全件を渡すと、過去に承知で残した停止のせいで毎回同じ警告が出て形骸化する。
 * change は定休曜日の追加・特別営業日の削除で新しく休みになる日を拾うための変更前後のカレンダー。
 *
 * ── 走査範囲 ──
 * reservations を全件走査すると「追加」1クリックごとにコレクション全量を読むことになり、
 * 予約が積み上がるほど遅くなりタイムアウトへ近づく。判定対象日の min/max から範囲を出して絞る。
 *   ・絞り込みは **startDate の範囲だけ**（status を where に足すと複合インデックスが要る）。
 *     status=confirmed の判定はメモリ側で行う。
 *   ・宿泊予約は endDate だけが判定対象日にかかることがあるので、min から
 *     RESERVATION_LOOKBACK_DAYS ぶん手前まで遡って読む。
 *   ・startDate を持たない壊れたドキュメントは範囲クエリの対象外になる（Firestore の仕様）。
 *     createReservation は必ず startDate を書くので本番データでは発生しない。
 *   ・定休曜日の追加は終わりの日が無いので、上限なしで読む。
 *   ・読み取り件数には DRY_RUN_SCAN_LIMIT の安全上限を掛け、当たったら truncated を返す。
 */
export async function findAffectedReservations(
  db: admin.firestore.Firestore,
  addedForceClosed: string[],
  addedFacilityClosed: string[],
  change: CalendarChange,
): Promise<AffectedReservationsResult> {
  const range = mergeDateRanges(
    judgedDateRange(addedForceClosed, addedFacilityClosed), newlyClosedDateRange(change));
  if (!range) return { affected: [], count: 0, truncated: false };

  const closedDaySet = new Set(addedForceClosed);
  // 施設停止の判定は createReservation と同じ関数を使う（サウナ連動も同じ挙動になる）。
  const probeCal: BusinessCalendar = {
    defaultClosedDays: [], forceOpen: [], forceClosed: [], facilityClosed: addedFacilityClosed,
  };

  const { from, to } = scanRangeForJudgedDates(range);
  let query: admin.firestore.Query = db.collection('reservations').where('startDate', '>=', from);
  if (to !== null) query = query.where('startDate', '<=', to);
  const snap = await query.limit(DRY_RUN_SCAN_LIMIT).get();
  const truncated = snap.size >= DRY_RUN_SCAN_LIMIT;

  const affected: AffectedReservation[] = [];
  let count = 0;
  for (const doc of snap.docs) {
    const reservation = toReservationLike(doc.id, doc.data());
    if (reservation.status !== RESERVATION_STATUS.CONFIRMED) continue;
    if (!reservationHitsClosedSettings(reservation, closedDaySet, probeCal)
        && !reservationHitsNewlyClosedDay(reservation, change)) continue;
    count++;
    if (affected.length < DRY_RUN_AFFECTED_LIMIT) affected.push(toAffectedReservation(reservation));
  }
  return { affected, count, truncated };
}
