// 予約系ハンドラ（list / update / changeCampSites / cancel）
//
// 2026-05-05 新設（/gfu Phase B-1 完全分割）。
// 旧 index.ts:405-736 を集約。createReservation だけは別ファイル（handlers/createReservation.ts）。

import * as admin from 'firebase-admin';
import { onRequest } from 'firebase-functions/v2/https';
import { db } from '../lib/firestore';
import { setCors, checkOrigin } from '../lib/cors';
import { checkRateLimit } from '../lib/rateLimit';
import { requireStaffAuth } from '../lib/auth';
import { audit as auditLog, logMailFailure } from '../lib/logger';
import { formatCustomerAddress, formatPartyText, generateDisplayId } from '../lib/format';
import { MailData, sendCancellationEmail, sendStaffNotification } from '../lib/mail';
import { planLabel, roomLabels, formatTennisTimeRanges } from '../lib/labels';
import { validateUpdateFields } from '../lib/validation';
import {
  businessCalendarFromData,
  findClosedDayInServiceDates,
  findClosedFacilitySlot,
  serviceDatesFromRange,
} from '../lib/businessDays';
import { SERVER_PLAN_PRICING, calculateCampPrice } from '../lib/pricingServer';
import {
  RESERVATION_STATUS,
  ROOM_IDS,
  FIRESTORE_TX_WRITE_LIMIT,
  MAX_SLOTS_PER_RESERVATION,
} from '../constants';

/**
 * changeCampSites が1トランザクションで書くのは「削除する旧slot」＋「新規に確保するslot」＋
 * 「予約doc の update」＋「audit_log の1件」の4種（上限は constants の FIRESTORE_TX_WRITE_LIMIT）。
 * ★**新規slot だけを数えてはいけない**＝区画を総入れ替えすると旧slot の削除が同じ数だけ発生し、
 *   新規側が上限内でも合計で超える。例）3泊4区画（276 slot）を別の4区画へ＝276＋276＋2＝554。
 *   超えると Firestore が commit ごと失敗し、職員には原因の分からない internal_error に見える。
 * ★さらに**出来上がる予約の slot 数**も MAX_SLOTS_PER_RESERVATION に収める（トランザクション内の
 *   2つ目のガード）。3区画3泊(207)→8区画(552 slot) は今回の書込みが 345＋2 で通ってしまうが、
 *   その予約は cancelReservation（全slot削除＋予約doc更新＋audit_log を1トランザクション）が 500 を超えて
 *   **永久にキャンセルできなくなる**（2026-08-26 配信後レビューで発見）。
 * 2026-08-25 要望③で区画上限を 3→8 に広げた際に到達可能になった（旧上限3では最大416）。
 */
const CAMP_SITE_CHANGE_FIXED_WRITES = 2; // 予約doc の update ＋ audit_log

/** 区画数を変えた後のキャンプ料金（単価×区画数×泊数）。 */
function campTotal(siteCount: number, nights: number): number {
  return calculateCampPrice(SERVER_PLAN_PRICING.camp_stay as { basePrice: number }, { siteCount, nights });
}

/** GET /listReservations?date=&status=&from=&to= — スタッフ用予約一覧 */
export const listReservations = onRequest(
  // 全予約を返し、職員画面が30秒ごとに呼ぶ。256MiB ではメモリ不足で落ちることがあった（2026-12-24）
  { region: 'asia-northeast1', cors: false, memory: '512MiB' },
  async (req, res) => {
    if (setCors(req, res)) return;
    if (!checkRateLimit(req, res, 'listReservations')) return;
    if (!(await requireStaffAuth(req, res))) return;

    try {
      const date = req.query.date as string;
      const status = req.query.status as string;
      const from = req.query.from as string;
      const to = req.query.to as string;

      let query: FirebaseFirestore.Query = db.collection('reservations');
      if (status) query = query.where('status', '==', status);
      if (date) {
        query = query.where('startDate', '<=', date).where('endDate', '>=', date);
      } else {
        if (from) query = query.where('startDate', '>=', from);
        if (to) query = query.where('startDate', '<=', to);
      }

      const snap = await query.get();
      const reservations = snap.docs.map(d => ({ id: d.id, ...d.data() }));
      res.status(200).json({ count: reservations.length, reservations });
    } catch (e: any) {
      console.error(e);
      res.status(500).json({ error: 'internal_error' });
    }
  }
);

/** PATCH/POST /updateReservation — ステータス・メモ・customer・payment を部分更新（スタッフ） */
export const updateReservation = onRequest(
  { region: 'asia-northeast1', cors: false },
  async (req, res) => {
    if (setCors(req, res)) return;
    if (!checkRateLimit(req, res, 'updateReservation')) return;
    if (!(await requireStaffAuth(req, res))) return;
    if (!checkOrigin(req, res)) return;
    if (req.method !== 'PATCH' && req.method !== 'POST') {
      res.status(405).json({ error: 'method_not_allowed' });
      return;
    }

    const id = (req.query.id as string) || (req.body?.id as string);
    if (!id) { res.status(400).json({ error: 'id_required' }); return; }

    // #2 入力検証（型・長さ）。検証を通ったフィールドだけ更新対象にする。
    const valid = validateUpdateFields(req.body);
    if (!valid.ok) { res.status(400).json({ error: valid.error }); return; }
    const fields = valid.updates as Record<string, any>;

    try {
      // #5/#9 トランザクション内で存在確認 → 更新 → audit_log を同一 tx で書く（★3 準拠）
      const result = await db.runTransaction(async tx => {
        const resRef = db.collection('reservations').doc(id);
        const resDoc = await tx.get(resRef);
        if (!resDoc.exists) throw { code: 'not_found' };
        const cur = resDoc.data() as any;

        // #2/#5 status 遷移ガード：スロット整合を壊す遷移はこの経路で禁止
        if (fields.status !== undefined && fields.status !== cur.status) {
          // → cancelled は slot 物理削除が必要なので cancelReservation へ誘導
          if (fields.status === RESERVATION_STATUS.CANCELLED) throw { code: 'use_cancel_endpoint' };
          // cancelled からの復活は slot 再取得＋競合検出が必要なため不可（新規予約を作成）
          if (cur.status === RESERVATION_STATUS.CANCELLED) throw { code: 'revival_not_supported' };
        }

        const writes: any = { updatedAt: admin.firestore.FieldValue.serverTimestamp() };
        if (fields.status !== undefined) writes.status = fields.status;
        if (fields.note !== undefined) writes.note = fields.note;
        // #2 customer/payment は部分送信でのフィールド消失を防ぐため既存値とマージ
        if (fields.customer !== undefined) writes.customer = { ...(cur.customer || {}), ...fields.customer };
        if (fields.payment !== undefined) writes.payment = { ...(cur.payment || {}), ...fields.payment };

        tx.update(resRef, writes);

        const after: any = {};
        if (writes.status !== undefined) after.status = writes.status;
        if (writes.note !== undefined) after.note = writes.note;
        if (writes.customer !== undefined) after.customer = writes.customer;
        if (writes.payment !== undefined) after.payment = writes.payment;

        const logRef = resRef.collection('audit_log').doc();
        tx.set(logRef, {
          at: admin.firestore.FieldValue.serverTimestamp(),
          actor: ((req as any).auth?.email) || 'unknown',
          action: 'update',
          before: {
            status: cur.status ?? null, note: cur.note ?? null,
            customer: cur.customer ?? null, payment: cur.payment ?? null,
          },
          after,
        });
        return { updated: Object.keys(writes).filter(k => k !== 'updatedAt') };
      });

      auditLog('reservation.update', { reservationId: id, fields: result.updated }, req);
      res.status(200).json({ id, updated: result.updated });
    } catch (e: any) {
      if (e?.code === 'not_found') { res.status(404).json({ error: 'not_found' }); return; }
      if (e?.code === 'use_cancel_endpoint') {
        res.status(400).json({ error: 'use_cancel_endpoint', detail: 'status=cancelled は cancelReservation を使用してください' });
        return;
      }
      if (e?.code === 'revival_not_supported') {
        res.status(400).json({ error: 'revival_not_supported', detail: 'キャンセル済予約は更新で復活できません。新規予約を作成してください' });
        return;
      }
      console.error(e);
      res.status(500).json({ error: 'internal_error' });
    }
  }
);

/**
 * POST /changeCampSites — キャンプ予約の利用区画を変更
 *  - 旧slots削除 + 新slots作成 + 予約更新を1トランザクションでatomic
 *  - 同期間の他予約と重複する区画は409返却（強制上書き不可・社長指示2026-04-28）
 */
export const changeCampSites = onRequest(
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

    const id = (req.body?.id || '').toString();
    const newCampSites: string[] = Array.isArray(req.body?.newCampSites) ? req.body.newCampSites : [];
    if (!id) { res.status(400).json({ error: 'id_required' }); return; }
    // ★区画数の上限は全区画数（8・2026-08-25 運営要望③で 3 から解放）。正本は constants の ROOM_IDS.CAMPS。
    //   「区画数×泊数」で決まる書込み件数の上限は、トランザクション内の2つのガードで見る。
    const campSiteCount = ROOM_IDS.CAMPS.length;
    if (newCampSites.length === 0 || newCampSites.length > campSiteCount) {
      res.status(400).json({ error: 'invalid_camp_sites_count', detail: `1〜${campSiteCount}区画` });
      return;
    }
    if (!newCampSites.every(c => (ROOM_IDS.CAMPS as readonly string[]).includes(c))) {
      res.status(400).json({ error: 'invalid_camp_site_id' });
      return;
    }
    if (new Set(newCampSites).size !== newCampSites.length) {
      res.status(400).json({ error: 'duplicate_camp_sites' });
      return;
    }

    try {
      const result = await db.runTransaction(async tx => {
        const resRef = db.collection('reservations').doc(id);
        // 施設停止（facilityClosed）の判定に使うカレンダーも同じトランザクションで読む。
        // Firestore は「書込みの前に全ての読取」を要求するので、ここでまとめて取得しておく。
        const [resDoc, calendarDoc] = await Promise.all([
          tx.get(resRef),
          tx.get(db.doc('config/business_calendar')),
        ]);
        if (!resDoc.exists) throw { code: 'not_found' };
        const data = resDoc.data() as any;
        if (data.status !== 'confirmed') throw { code: 'invalid_status', detail: data.status };
        if (!data.isCamp) throw { code: 'not_camp_reservation' };
        const oldRoomIds: string[] = Array.isArray(data.roomIds) ? data.roomIds : [];
        const oldSlots: string[] = Array.isArray(data.slots) ? data.slots : [];
        if (oldSlots.length === 0) throw { code: 'no_slots' };

        const dateHourPairs: { date: string; hour: string }[] = [];
        const dhSet = new Set<string>();
        for (const k of oldSlots) {
          const parts = k.split('|');
          if (parts.length !== 3) continue;
          const dh = `${parts[1]}|${parts[2]}`;
          if (!dhSet.has(dh)) {
            dhSet.add(dh);
            dateHourPairs.push({ date: parts[1], hour: parts[2] });
          }
        }

        const newSlots: string[] = [];
        for (const cid of newCampSites) {
          for (const { date, hour } of dateHourPairs) {
            newSlots.push(`${cid}|${date}|${hour}`);
          }
        }

        // ガード1：変更後の予約そのものが createReservation と同じ上限に収まること。
        // 下の「書込み件数」だけだと、3区画3泊→8区画 のように今回の書込みは通るのに
        // 出来上がる予約が 552 slot になり、その予約は二度とキャンセルできなくなる。
        if (newSlots.length > MAX_SLOTS_PER_RESERVATION) {
          throw {
            code: 'camp_sites_too_many_slots',
            detail: `${newCampSites.length}区画×この予約の泊数は1件の予約として大きすぎます`
              + '（8区画なら2泊まで／7区画なら3泊まで）。区画を減らすか、予約を分けてください。',
          };
        }

        // 停止中のキャンプ区画へ付け替えられないようにする（createReservation と同じ判定）。
        // 判定対象は「新しい」slots だけ＝元の区画が停止されても付け替え自体は妨げない
        // （むしろ停止区画から動かす操作なので通す必要がある）。
        // serviceDates は保存済みの startDate/endDate から復元する。canonical と同じ規約で
        // チェックアウト日を含まないため、「停止日にチェックアウトするだけ」の予約は弾かれない。
        const txCal = businessCalendarFromData(calendarDoc.exists ? calendarDoc.data() : {});
        const serviceDates = serviceDatesFromRange(data.startDate, data.endDate);
        const txClosedFacility = findClosedFacilitySlot(newSlots, txCal, serviceDates);
        if (txClosedFacility) throw { code: 'facility_closed', detail: txClosedFacility };
        // 休館日は区画を増やせない（新規予約・入れ替えと同じ）。減らす・同じ数の付け替えは、
        // 承知で残した予約の整理に要るので通す。★detail は付けない＝画面が日付だけを出してしまう。
        if (newCampSites.length > oldRoomIds.length && findClosedDayInServiceDates(serviceDates, txCal)) {
          throw { code: 'closed_day' };
        }

        const oldSlotSet = new Set(oldSlots);
        const slotsToWrite = newSlots.filter(k => !oldSlotSet.has(k));
        const newSlotSet = new Set(newSlots);
        const slotsToDelete = oldSlots.filter(k => !newSlotSet.has(k));

        // ガード2：この1回の書込み総数（2026-08-25 要望③）。**新規slotだけを数えると足りない**＝
        //   区画を総入れ替えすると旧slotの削除が同数発生し、合計で 500 writes を超える。
        //   ここは集合演算だけで判定しており読取を伴わないので、tx.get より前に置ける
        //   （超える組み合わせで数百件の無駄な読取を走らせないため）。
        const totalWrites = slotsToDelete.length + slotsToWrite.length + CAMP_SITE_CHANGE_FIXED_WRITES;
        if (totalWrites > FIRESTORE_TX_WRITE_LIMIT) {
          throw {
            code: 'camp_sites_too_many_slots',
            detail: '一度に変更できる規模を超えています（変更前の区画と変更後の区画を合わせた数が多すぎます）。'
              + '2回に分けて移動してください（例：まず半分だけ付け替え、次に残りを付け替える）。',
          };
        }

        const newRefs = slotsToWrite.map(k => db.collection('slots').doc(k));
        const deleteRefs = slotsToDelete.map(k => db.collection('slots').doc(k));
        const [newDocs, deleteDocs] = await Promise.all([
          Promise.all(newRefs.map(r => tx.get(r))),
          Promise.all(deleteRefs.map(r => tx.get(r))),
        ]);
        const conflicts: string[] = [];
        newDocs.forEach((d, i) => {
          if (d.exists && (d.data() as any).reservationId !== id) {
            conflicts.push(slotsToWrite[i]);
          }
        });
        if (conflicts.length > 0) throw { code: 'slot_conflict', conflicts };
        // 手放す枠が他の予約の持ち物なら中止する（消すと、その区画がもう一度売れる。rebook と同じ考え）。
        if (deleteDocs.some(d => d.exists && (d.data() as any).reservationId !== id)) {
          throw {
            code: 'camp_slot_owner_mismatch',
            detail: 'この予約の元の区画の記録に食い違いがあります。キャンセルして取り直してください。',
          };
        }

        const now = admin.firestore.FieldValue.serverTimestamp();
        deleteDocs.forEach((d, i) => { if (d.exists) tx.delete(deleteRefs[i]); });

        slotsToWrite.forEach((k, i) => {
          const [roomId, date, hourStr] = k.split('|');
          tx.set(newRefs[i], {
            slotKey: k,
            roomId,
            date,
            hour: parseInt(hourStr, 10),
            reservationId: id,
            createdAt: now,
          });
        });

        // 区画数が変わったら請求額も計算し直す（入れ替えの経路と同じ金額にそろえる）。
        // ★料金を入れていない予約（職員の予約追加＝pricing null）は空のまま。支払いの記録も触らない。
        const oldTotal: number | null = typeof data.pricing?.total === 'number' ? data.pricing.total : null;
        const recalcTotal = oldTotal !== null && newCampSites.length !== oldRoomIds.length;
        const newTotal = recalcTotal
          ? campTotal(newCampSites.length, data.nights || serviceDates.length)
          : oldTotal;
        tx.update(resRef, {
          roomIds: newCampSites,
          slots: newSlots,
          guestCount: newCampSites.length,
          updatedAt: now,
          ...(recalcTotal
            ? { 'pricing.total': newTotal, pricingMismatch: admin.firestore.FieldValue.delete() }
            : {}),
        });

        const logRef = resRef.collection('audit_log').doc();
        tx.set(logRef, {
          at: now,
          actor: ((req as any).auth?.email) || 'unknown',
          action: 'change_camp_sites',
          before: { roomIds: oldRoomIds, sitesCount: oldRoomIds.length, pricingTotal: oldTotal },
          after: { roomIds: newCampSites, sitesCount: newCampSites.length, pricingTotal: newTotal },
        });

        return { newRoomIds: newCampSites, newSlots, total: newTotal };
      });

      auditLog('reservation.change_camp_sites', { reservationId: id, newCampSites }, req);
      res.status(200).json({ id, ...result });
    } catch (e: any) {
      if (e?.code === 'not_found') { res.status(404).json({ error: 'not_found' }); return; }
      if (e?.code === 'invalid_status') { res.status(400).json({ error: 'invalid_status', detail: e.detail }); return; }
      if (e?.code === 'camp_sites_too_many_slots' || e?.code === 'camp_slot_owner_mismatch') {
        res.status(400).json({ error: e.code, detail: e.detail });
        return;
      }
      if (e?.code === 'not_camp_reservation') { res.status(400).json({ error: 'not_camp_reservation' }); return; }
      if (e?.code === 'no_slots') { res.status(400).json({ error: 'no_slots' }); return; }
      if (e?.code === 'closed_day') { res.status(400).json({ error: 'closed_day' }); return; }
      // createReservation と同じ error コード・同じ 400 で返す（画面側の分岐を増やさない）
      if (e?.code === 'facility_closed') { res.status(400).json({ error: 'facility_closed', detail: e.detail }); return; }
      if (e?.code === 'slot_conflict') { res.status(409).json({ error: 'slot_conflict', conflicts: e.conflicts }); return; }
      console.error(e);
      res.status(500).json({ error: 'internal_error' });
    }
  }
);

/** DELETE/POST /cancelReservation — status='cancelled' + slot物理削除 + キャンセルメール */
export const cancelReservation = onRequest(
  { region: 'asia-northeast1', cors: false },
  async (req, res) => {
    if (setCors(req, res)) return;
    if (!checkRateLimit(req, res, 'cancelReservation')) return;
    if (!(await requireStaffAuth(req, res))) return;
    if (!checkOrigin(req, res)) return;
    if (req.method !== 'DELETE' && req.method !== 'POST') {
      res.status(405).json({ error: 'method_not_allowed' });
      return;
    }

    try {
      const id = (req.query.id as string) || (req.body?.id as string);
      if (!id) { res.status(400).json({ error: 'id_required' }); return; }

      let cancelledData: any = null;
      let alreadyCancelled = false;

      await db.runTransaction(async tx => {
        const resRef = db.collection('reservations').doc(id);
        const resDoc = await tx.get(resRef);
        if (!resDoc.exists) throw { code: 'not_found' };

        const data = resDoc.data() as any;
        cancelledData = data;
        // #4 再キャンセルガード（冪等）：既に cancelled なら slot を一切触らず終了
        if (data.status === RESERVATION_STATUS.CANCELLED) { alreadyCancelled = true; return; }
        const slotKeys: string[] = data.slots || [];
        const isCampRes = !!data.isCamp;
        const isTennisRes = !!data.isTennis;
        const seats = data.guestCount || 1;
        // 誰が取り消したかを同じトランザクションで残す（読取は無いので、書込みの所で呼ぶ）。
        const logCancel = () => tx.set(resRef.collection('audit_log').doc(), {
          at: admin.firestore.FieldValue.serverTimestamp(),
          actor: ((req as any).auth?.email) || 'unknown',
          action: 'cancel',
          before: { status: data.status ?? null },
          after: { status: RESERVATION_STATUS.CANCELLED },
        });

        // 旧キャンプ予約（2026-04-27以前・shared_slots方式）の互換維持
        const isLegacySharedCamp = isCampRes && slotKeys.length > 0 && slotKeys[0].startsWith('camp|');
        if (isLegacySharedCamp) {
          const sharedRefs = slotKeys.map(k => db.collection('shared_slots').doc(k));
          const sharedDocs = await Promise.all(sharedRefs.map(r => tx.get(r)));

          tx.update(resRef, {
            status: 'cancelled',
            cancelledAt: admin.firestore.FieldValue.serverTimestamp(),
            updatedAt: admin.firestore.FieldValue.serverTimestamp(),
          });

          logCancel();
          sharedDocs.forEach((d, i) => {
            if (!d.exists) return;
            const cur = d.data() as any;
            const newUsed = Math.max(0, (cur.used || 0) - seats);
            if (newUsed === 0) {
              tx.delete(sharedRefs[i]);
            } else {
              tx.update(sharedRefs[i], {
                used: newUsed,
                reservationIds: admin.firestore.FieldValue.arrayRemove(id),
                updatedAt: admin.firestore.FieldValue.serverTimestamp(),
              });
            }
          });
          return;
        }

        // 通常：slots / tennis_slots を物理削除
        // #4 所有権チェック：slot を読み、reservationId が自予約のものだけ削除する
        // （A をキャンセル→解放→B が同じ slot を取得→A を再キャンセル、で B の slot を消す事故を防ぐ）
        const collection = isTennisRes ? 'tennis_slots' : 'slots';
        const slotRefs = slotKeys.map(key => db.collection(collection).doc(key));
        const slotDocs = await Promise.all(slotRefs.map(r => tx.get(r)));
        tx.update(resRef, {
          status: 'cancelled',
          cancelledAt: admin.firestore.FieldValue.serverTimestamp(),
          updatedAt: admin.firestore.FieldValue.serverTimestamp(),
        });
        logCancel();
        slotDocs.forEach((d, i) => {
          if (d.exists && (d.data() as any).reservationId === id) {
            tx.delete(slotRefs[i]);
          }
        });
      });

      // #4 既にキャンセル済みなら冪等に 200 を返す（メール再送・slot 操作なし）
      if (alreadyCancelled) {
        res.status(200).json({ id, status: 'cancelled', alreadyCancelled: true });
        return;
      }

      // キャンセルメール送信（失敗は構造化ログへ）
      // 2026-05-13: メール表示 ID は displayId 優先（要望#8 のキャンセル経路でも顧客に短縮ID
      // を提示するため）。backfill 前の旧予約も generateDisplayId(id) で同じ規則で fallback。
      const cancelDisplayId = cancelledData?.displayId || generateDisplayId(id);
      if (cancelledData?.customer) {
        const mailData: MailData = {
          planName: planLabel(cancelledData.planId || ''), roomName: roomLabels(cancelledData.roomIds || []),
          planId: cancelledData.planId || '', roomIds: cancelledData.roomIds || [],
          timeText: cancelledData.isTennis ? (formatTennisTimeRanges(cancelledData.slots) || undefined) : undefined,
          startDate: cancelledData.startDate || '', endDate: cancelledData.endDate || '',
          customerName: cancelledData.customer.name || '', customerKana: cancelledData.customer.kana || '', customerPhone: cancelledData.customer.phone || '',
          customerEmail: cancelledData.customer.email || '',
          customerAddress: formatCustomerAddress(cancelledData.customer),
          note: cancelledData.note || '',
          reservationId: cancelDisplayId,
          // 2026-08-03（運営要望④）：キャンセル通知にも人数を載せる。
          // 保存済みドキュメントから復元するので、新規予約時と同じ表記になる。
          partyText: formatPartyText({
            planId: cancelledData.planId,
            roomIds: cancelledData.roomIds,
            // ★職員が公開画面（職員モード）から入れた予約は、人数の持ち方が公開経路と同じ
            //   （入力欄の無いプランも guests.adult=1 が入る）。createdBy='staff' のまま渡すと
            //   「職員入力＝合計人数」の規則に入り、作成時のメールに無かった「人数：1名」が
            //   キャンセルメールにだけ出る（2026-12-03 レビュー指摘）。作成時と同じ見方で組む。
            createdBy: cancelledData.enteredVia === 'public_form' ? 'web' : cancelledData.createdBy,
            isCamp: cancelledData.isCamp,
            guests: cancelledData.guests,
            guestCount: cancelledData.guestCount,
            sportGuestEstimate: cancelledData.pricing?.sportGuestEstimate,
          }) || undefined,
        };
        // #7 メール送信は応答前に await（Gen2 応答後 CPU スロットリング対策）
        await Promise.allSettled([
          sendCancellationEmail(mailData).catch(logMailFailure('cancellation', { reservationId: id, displayId: cancelDisplayId }, req)),
          sendStaffNotification(mailData, 'cancel').catch(logMailFailure('staff', { reservationId: id, displayId: cancelDisplayId, kind: 'cancel' }, req)),
        ]);
      }

      auditLog('reservation.cancel', { reservationId: id, displayId: cancelDisplayId }, req);
      res.status(200).json({ id, status: 'cancelled' });
    } catch (e: any) {
      if (e?.code === 'not_found') {
        res.status(404).json({ error: 'not_found' });
        return;
      }
      console.error(e);
      res.status(500).json({ error: 'internal_error' });
    }
  }
);
