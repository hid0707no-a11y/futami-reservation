// 予約の日時・施設・プラン・人数を、キャンセルせずに入れ替える（2026-12-03 運営要望②・水流さん）
//
// それまで職員が直せたのは備考・お客様情報（updateReservation）とキャンプの区画（changeCampSites）
// だけで、日付や時間・施設・プランを変えるには「キャンセル → 新規で取り直し」しか無かった
// （予約番号が変わり、お客様にキャンセルメールも飛ぶ）。
//
// ここでは「新しい内容の予約」を createReservation と同じ検証に通したうえで、
//   元の slot の解放 ／ 新しい slot の確保 ／ 予約doc の書き換え ／ audit_log
// を1トランザクションで行う（★3）。予約番号（displayId）・作成日時・作成者・支払いの記録は変えない。
//
// ★職員専用（requireStaffAuth）。公開経路からは呼べない。
// ★検証は createReservation と同じ関数を使う（validateReservationBody → canonicalizeReservation →
//   定休日・施設停止・ふたみの日）。受付期間の上限だけは職員として免除する。
// ★「自分の slot」は空きとして数える＝1泊ずらす・同じ日のまま人数だけ変える、が通る。
//   他の予約の slot に当たれば従来どおり 409 slot_conflict。
// ★お客様へのメールは送らない（変更の連絡は運営が直接する。送るかどうかは別途の判断）。

import * as admin from 'firebase-admin';
import { onRequest } from 'firebase-functions/v2/https';
import { db } from '../lib/firestore';
import { setCors, checkOrigin } from '../lib/cors';
import { checkRateLimit } from '../lib/rateLimit';
import { requireStaffAuth } from '../lib/auth';
import { audit as auditLog } from '../lib/logger';
import { partyPlanKind } from '../lib/format';
import { sanitizeCustomer, validateReservationBody } from '../lib/validation';
import { VALID_ROOM_IDS, FIRESTORE_TX_WRITE_LIMIT } from '../constants';
import {
  businessCalendarFromData,
  findClosedDayInServiceDates,
  findClosedFacilitySlot,
} from '../lib/businessDays';
import { canonicalizeReservation, lodgeConflictGroups, lodgeConflictKeys } from '../lib/reservationPlans';
import { isSaunaReservation } from '../lib/notifyRecipients';
import { computeServerPricing } from '../lib/pricingServer';
import { isSaunaVisit } from '../lib/saunaVisit';
import { legacyTennisKeysForCanonicalSlots, alternateSaunaKeys, slotOwnersFromDocs } from '../lib/slotKeys';
import { isTennisPayload, logPricingMismatch } from './createReservation';

/** 予約doc の update と audit_log の2件（slot 以外に必ず発生する書込み）。 */
const REBOOK_FIXED_WRITES = 2;

/**
 * 画面に人数の入力欄があるプランか（宿泊とサウナだけ）。
 * 無いプランでも画面は既定値の「1名」を必ず送ってくるので、そのまま保存すると元の人数が消える。
 */
function hasGuestInput(planId: string): boolean {
  return ['stay', 'sauna'].includes(partyPlanKind(planId));
}

/** 画面へ返す 400 系（createReservation と同じコードはそのまま使い、画面側の分岐を増やさない）。 */
const BAD_REQUEST_CODES = new Set([
  'closed_day', 'facility_closed', 'not_futami_day', 'futami_day_requires_shared_sauna',
  'invalid_status', 'rebook_not_supported', 'change_too_large', 'rebook_slot_owner_mismatch',
  'reservation_changed',
]);

/**
 * 画面が変更を始めた時の控え（listReservations の updatedAt＝{_seconds,_nanoseconds}）が、今の予約と同じか。
 * 形のおかしい控えは「違う」に倒す＝上書きするより、開き直してもらう方が安全。
 */
function isSameUpdatedAt(base: any, updatedAt: unknown): boolean {
  return updatedAt instanceof admin.firestore.Timestamp
    && base._seconds === updatedAt.seconds && base._nanoseconds === updatedAt.nanoseconds;
}

/** POST /rebookReservation { id, …createReservation と同じ予約内容 } */
export const rebookReservation = onRequest(
  { region: 'asia-northeast1', cors: false },
  async (req, res) => {
    if (setCors(req, res)) return;
    if (!checkRateLimit(req, res, 'updateReservation')) return;
    if (!(await requireStaffAuth(req, res))) return;
    if (!checkOrigin(req, res)) return;
    if (req.method !== 'POST') {
      res.status(405).json({ error: 'method_not_allowed' });
      return;
    }

    try {
      const body = req.body || {};
      const id = body.id;
      if (typeof id !== 'string' || id.length === 0 || id.length > 100 || id.includes('/')) {
        res.status(400).json({ error: 'id_required' });
        return;
      }

      // 新しい内容を、新規予約と同じ入力チェックに通す（職員＝受付期間の上限だけ免除）。
      const valid = validateReservationBody(body, { validRoomIds: VALID_ROOM_IDS, isStaff: true });
      if (!valid.ok) {
        res.status(400).json(valid.detail ? { error: valid.error, detail: valid.detail } : { error: valid.error });
        return;
      }
      const canonicalResult = canonicalizeReservation(body);
      if (!canonicalResult.ok) {
        res.status(400).json(canonicalResult.detail
          ? { error: canonicalResult.error, detail: canonicalResult.detail }
          : { error: canonicalResult.error });
        return;
      }
      const canonical = canonicalResult.value;
      const { planId, roomIds, slots, startDate, endDate } = canonical;
      const { guests, note, guestCount } = body;
      const customer = sanitizeCustomer(body.customer);

      const isTennis = canonical.kind === 'tennis' && isTennisPayload(roomIds);
      const isFutamiSauna = canonical.kind === 'futami_sauna';
      const isRegularSauna = /^sauna_[1-4]$/.test(planId);
      const isCamp = canonical.kind === 'overnight' && planId === 'camp_stay';
      const nights = (isTennis || isFutamiSauna) ? 0 : canonical.nights;

      let futamiSeats: number | null = null;
      if (isFutamiSauna) {
        if (roomIds.length !== 1 || roomIds[0] !== 'sauna_share') {
          res.status(400).json({ error: 'invalid_roomIds', detail: 'ふたみの日サウナは sauna_share のみ' });
          return;
        }
        const seats = guestCount ?? guests?.adult ?? 2;
        if (!Number.isSafeInteger(seats) || seats < 2 || seats > 8) {
          res.status(400).json({ error: 'invalid_guest_count', detail: '2〜8人' });
          return;
        }
        futamiSeats = seats;
      }
      const saunaSeats = isRegularSauna
        && Number.isSafeInteger(guestCount) && guestCount >= 1 && guestCount <= 8
        ? guestCount as number
        : null;
      const saunaVisit = isSaunaReservation({ planId, roomIds }) && isSaunaVisit(body.saunaVisit)
        ? body.saunaVisit
        : null;

      // 料金：公開画面の職員モード（市民/市外・人数・オプションの入力欄がある）から来た時だけ計算する。
      // それ以外（区分の分からない入力）は createReservation の職員経路と同じく null のままにする。
      const pricingResult = body.viaPublicForm === true
        ? computeServerPricing(canonical, {
          guests,
          isResident: customer.isMember === true,
          declaredPricing: body.pricing,
          guestCount,
        })
        : null;
      const serverPricing = pricingResult?.pricing ?? null;
      const pricingMismatch = pricingResult?.mismatch ?? null;
      logPricingMismatch({ planId, startDate, reservationId: id, via: 'rebook' }, pricingMismatch);

      const newCollection = isTennis ? 'tennis_slots' : 'slots';

      const result = await db.runTransaction(async tx => {
        const resRef = db.collection('reservations').doc(id);
        // Firestore は「書込みの前に全ての読取」＝カレンダー・ふたみの日もここで読む。
        const [resDoc, calendarDoc, specialDaysDoc] = await Promise.all([
          tx.get(resRef),
          tx.get(db.doc('config/business_calendar')),
          tx.get(db.doc('config/special_days')),
        ]);
        if (!resDoc.exists) throw { code: 'not_found' };
        const cur = resDoc.data() as any;
        if (cur.status !== 'confirmed') throw { code: 'invalid_status', detail: cur.status };
        // お客様情報は画面の控えで丸ごと上書きする＝開いた後に直された分（メールの訂正など）を消さない。
        // ★409 にしない（画面が 409 を「他の方が予約」と出す）。控えを送らない古い画面は従来どおり通す。
        if (body.baseUpdatedAt != null && !isSameUpdatedAt(body.baseUpdatedAt, cur.updatedAt)) {
          throw { code: 'reservation_changed' };
        }
        const oldSlots: string[] = Array.isArray(cur.slots) ? cur.slots : [];
        // 枠の記録が無いと「消す枠は0件」のまま成功し、元の枠が埋まったまま残る。
        if (oldSlots.length === 0) {
          throw { code: 'rebook_not_supported', detail: '枠の記録が無い予約のため、キャンセルして取り直してください' };
        }
        // 旧キャンプ予約（2026-04-27以前・shared_slots 方式）は在庫の持ち方が違うので対象外。
        if (cur.isCamp && oldSlots[0].startsWith('camp|')) {
          throw { code: 'rebook_not_supported', detail: '古い形式のキャンプ予約は、キャンセルして取り直してください' };
        }
        const oldCollection = cur.isTennis ? 'tennis_slots' : 'slots';

        // 新しい日程への検証（createReservation のトランザクション内と同じ判定）。
        const txCal = businessCalendarFromData(calendarDoc.exists ? calendarDoc.data() : {});
        const txClosedDay = findClosedDayInServiceDates(canonical.serviceDates, txCal);
        if (txClosedDay) throw { code: 'closed_day', detail: txClosedDay };
        const txClosedFacility = findClosedFacilitySlot(slots, txCal, canonical.serviceDates);
        if (txClosedFacility) throw { code: 'facility_closed', detail: txClosedFacility };
        if (isFutamiSauna || isRegularSauna) {
          const txFutamiDates: string[] = specialDaysDoc.exists
            && Array.isArray((specialDaysDoc.data() as any)?.sauna_capacity_days)
            ? (specialDaysDoc.data() as any).sauna_capacity_days
            : [];
          const isSpecialDate = txFutamiDates.includes(startDate);
          if (isRegularSauna && isSpecialDate) throw { code: 'futami_day_requires_shared_sauna', detail: startDate };
          if (isFutamiSauna && !isSpecialDate) throw { code: 'not_futami_day', detail: startDate };
        }

        // どの slot を消し、どの slot を新しく取るか（集合演算だけ・読取の前に規模を判定する）。
        const sameCollection = oldCollection === newCollection;
        const newSet = new Set(slots);
        const oldSet = new Set(oldSlots);
        const slotsToDelete = sameCollection ? oldSlots.filter(k => !newSet.has(k)) : oldSlots.slice();
        const slotsToAdd = sameCollection ? slots.filter(k => !oldSet.has(k)) : slots.slice();
        // ★1回のトランザクションは 500 writes まで。新旧が重ならない大きな予約どうしの入れ替えは
        //   超え得るので、原因の分かる 400 を返す（黙って internal_error にしない・2026-08-25 の教訓）。
        if (slotsToDelete.length + slotsToAdd.length + REBOOK_FIXED_WRITES > FIRESTORE_TX_WRITE_LIMIT) {
          throw {
            code: 'change_too_large',
            detail: '一度に変更できる規模を超えています。キャンセルして取り直すか、区画・泊数を分けて変更してください。',
          };
        }

        const own = (d: any) => d.exists && (d.data() as any).reservationId === id;

        // 読取：新しい slot ／ 相互占有の鍵（テニス旧形式・サウナの通常⇄ふたみ・ロッジの中日）／消す slot
        const newRefs = slots.map((key: string) => db.collection(newCollection).doc(key));
        const altKeys = isTennis
          ? legacyTennisKeysForCanonicalSlots(slots)
          : isFutamiSauna
            ? alternateSaunaKeys(slots, 'sauna')
            : isRegularSauna ? alternateSaunaKeys(slots, 'sauna_share') : [];
        const altRefs = altKeys.map(key => db.collection(newCollection).doc(key));
        const lodgeGroups = isTennis ? [] : lodgeConflictGroups(planId, roomIds, startDate, endDate);
        const lodgeKeys = Array.from(new Set(lodgeGroups.flat()));
        const lodgeRefs = lodgeKeys.map(key => db.collection('slots').doc(key));
        const deleteRefs = slotsToDelete.map(key => db.collection(oldCollection).doc(key));
        const [newDocs, altDocs, lodgeDocs, deleteDocs] = await Promise.all([
          Promise.all(newRefs.map(ref => tx.get(ref))),
          Promise.all(altRefs.map(ref => tx.get(ref))),
          Promise.all(lodgeRefs.map(ref => tx.get(ref))),
          Promise.all(deleteRefs.map(ref => tx.get(ref))),
        ]);

        // 競合：他の予約が持っている slot だけを数える（自分の slot は「空く／持ち続ける」ので除く）。
        const takenByOther = (d: any) => d.exists && !own(d);
        const conflicts = [
          ...newDocs.map((d, i) => (takenByOther(d) ? slots[i] : null)),
          ...altDocs.map((d, i) => (takenByOther(d) ? altKeys[i] : null)),
          ...lodgeConflictKeys(lodgeGroups, slotOwnersFromDocs(lodgeKeys, lodgeDocs, takenByOther)),
        ].filter((x): x is string => x !== null);
        if (conflicts.length > 0) throw { code: 'slot_conflict', conflicts };

        // ★消す slot が「他の予約のもの」になっていたら中止する（データの食い違い）。
        //   黙って残すと、動かしたはずの元の枠が埋まったままになる。運営に見える形で止める。
        const foreign = slotsToDelete.filter((_, i) => takenByOther(deleteDocs[i]));
        if (foreign.length > 0) {
          throw {
            code: 'rebook_slot_owner_mismatch',
            detail: 'この予約の元の枠の記録に食い違いがあります。キャンセルして取り直してください。',
          };
        }

        // ── ここから書込み ──
        const now = admin.firestore.FieldValue.serverTimestamp();
        const del = admin.firestore.FieldValue.delete();
        deleteDocs.forEach((d, i) => { if (own(d)) tx.delete(deleteRefs[i]); });
        newDocs.forEach((d, i) => {
          if (d.exists) return; // 自分の slot をそのまま持ち続ける（他人の slot は上で 409 済み）
          const key = slots[i];
          const [roomId, date, timeStr] = key.split('|');
          tx.set(newRefs[i], isTennis
            ? { slotKey: key, roomId, date, time: timeStr, reservationId: id, createdAt: now }
            : {
              slotKey: key, roomId: isFutamiSauna ? 'sauna_share' : roomId, date,
              hour: parseInt(timeStr, 10), reservationId: id, createdAt: now,
            });
        });

        const before = {
          planId: cur.planId ?? null, roomIds: Array.isArray(cur.roomIds) ? cur.roomIds : [],
          startDate: cur.startDate ?? null, endDate: cur.endDate ?? null,
          nights: cur.nights ?? 0, slotsCount: oldSlots.length,
        };
        const after = { planId, roomIds, startDate, endDate, nights, slotsCount: slots.length };
        const newGuests = hasGuestInput(planId) ? guests ?? null : cur.guests ?? guests ?? null;
        const newGuestCount: number | null = isFutamiSauna ? futamiSeats : isCamp ? roomIds.length : saunaSeats;

        tx.update(resRef, {
          planId, roomIds, slots, startDate, endDate, nights,
          customer, guests: newGuests,
          guestCount: newGuestCount ?? del,
          isTennis: isTennis ? true : del,
          isFutamiDay: isFutamiSauna ? true : del,
          isCamp: isCamp ? true : del,
          saunaVisit: saunaVisit ?? del,
          pricing: serverPricing,
          pricingMismatch: pricingMismatch ?? del,
          // 人数（guests）の持ち方がどちらの画面の形かを残す＝キャンセルメールの人数表記がこれを見る。
          enteredVia: body.viaPublicForm === true ? 'public_form' : del,
          note: note || null,
          updatedAt: now,
          rebookedAt: now,
          rebookCount: admin.firestore.FieldValue.increment(1),
        });

        tx.set(resRef.collection('audit_log').doc(), {
          at: now,
          actor: ((req as any).auth?.email) || 'unknown',
          action: 'rebook',
          // 書き換える項目は前の値も残す（後から戻せるように）。
          // ★undefined を書くと Firestore が例外を出すので、無い値は必ず null にする。
          before: {
            ...before,
            customer: cur.customer ?? null, guests: cur.guests ?? null, guestCount: cur.guestCount ?? null,
            note: cur.note ?? null, saunaVisit: cur.saunaVisit ?? null, pricingTotal: cur.pricing?.total ?? null,
          },
          after: {
            ...after,
            customer, guests: newGuests, guestCount: newGuestCount,
            note: note || null, saunaVisit, pricingTotal: serverPricing?.total ?? null,
          },
        });

        return {
          displayId: cur.displayId || ('F-' + id.substring(0, 6).toUpperCase()),
          before, after, // ★Cloud Logging へ渡す分。氏名・電話の入った audit_log の中身は返さない
        };
      });

      auditLog('reservation.rebook', {
        reservationId: id, displayId: result.displayId, before: result.before, after: result.after,
      }, req);
      res.status(200).json({
        reservationId: result.displayId, internalId: id, status: 'confirmed', changed: true,
        total: serverPricing?.total ?? null,
        ...(isTennis ? { isTennis: true } : {}),
        ...(isFutamiSauna ? { isFutamiDay: true, seats: futamiSeats } : {}),
        ...(isCamp ? { isCamp: true, sites: roomIds.length } : {}),
      });
    } catch (e: any) {
      if (e?.code === 'not_found') { res.status(404).json({ error: 'not_found' }); return; }
      if (e?.code === 'slot_conflict') {
        res.status(409).json({ error: 'slot_conflict', conflicts: e.conflicts });
        return;
      }
      if (e?.code && BAD_REQUEST_CODES.has(e.code)) {
        res.status(400).json(e.detail ? { error: e.code, detail: e.detail } : { error: e.code });
        return;
      }
      console.error(e);
      res.status(500).json({ error: 'internal_error' });
    }
  }
);
