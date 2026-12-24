// 空き照会・カレンダー系ハンドラ（availability / futamiDays / businessCalendar）
//
// 2026-05-05 新設（/gfu Phase B-1 完全分割）。
// 旧 index.ts の 3 ハンドラを集約。businessCalendar の60秒キャッシュもこのファイル内に閉じる。

import * as admin from 'firebase-admin';
import { onRequest } from 'firebase-functions/v2/https';
import { db } from '../lib/firestore';
import { setCors, checkOrigin } from '../lib/cors';
import { checkRateLimit } from '../lib/rateLimit';
import { requireStaffAuth } from '../lib/auth';
import { audit as auditLog } from '../lib/logger';
import { SHARED_SLOT_CAPACITY, getFutamiDays, _clearFutamiDaysCache } from '../lib/futamiDays';
import {
  BusinessCalendar,
  FORCE_DATES_MAX,
  businessCalendarFromData,
  calendarVersionFromData,
  isRealIsoDate,
  isValidFacilityClosedList,
  jstToday,
} from '../lib/businessDays';
import { addedEntries } from '../lib/facilityImpact';
import { lodgeMidDaysFromOwners } from '../lib/reservationPlans';
import { findAffectedReservations } from '../services/calendarImpact';

// ─────────────────────────────────────────────
// 休館・停止設定の dry-run（2026-08-02 追加）
// ─────────────────────────────────────────────
//
// 2026-09-24 に臨時休業日を追加した際、その日に既に入っていた有料予約が取り残された
// （画面からは消えたのに予約自体は生きていた）。保存前に「この設定にすると矛盾する
// 既存予約」を返し、スタッフ画面で確認させるための読取専用モード。
// 判定の中身は lib/facilityImpact.ts（純粋関数）と services/calendarImpact.ts（Firestore 読取）。
// このハンドラが持つのは入力検証とレスポンス整形だけ。

/** 設定を変えた職員（requireStaffAuth 通過後の req から取る）。誰が変えたかを後から追うため。 */
const staffActor = (req: any): string => req.auth?.email || 'unknown';

/**
 * from / to のクエリを検証する。未指定・空文字は ''（絞らない）、不正な値は null。
 * 不正な値のまま検索すると 200 で0件＝「全部空き」に見える応答になる。
 */
function parseDateQuery(value: unknown): string | null {
  if (value === undefined || value === '') return '';
  return isRealIsoDate(value) ? value : null;
}

/** GET /availability?from=&to= — 占有スロット・shared_slots・tennis_slots を返す（公開） */
// ★枠は1万件を超え、過ぎた日の分も残って増え続ける。256MiB では続けて呼ばれた時にメモリ不足で落ち、
//   お客様の画面が「確認中」のままになっていた（2026-12-24・直近10日で約6%が 500/503）。
//   上限を上げ、使う項目だけを読む（select）。項目を足す時は select にも足すこと。
export const availability = onRequest(
  { region: 'asia-northeast1', cors: false, memory: '512MiB' },
  async (req, res) => {
    if (setCors(req, res)) return;
    if (!checkRateLimit(req, res, 'availability')) return;
    try {
      const from = parseDateQuery(req.query.from);
      const to = parseDateQuery(req.query.to);
      if (from === null || to === null || (from && to && from > to)) {
        res.status(400).json({ error: 'invalid_date' });
        return;
      }

      let query: FirebaseFirestore.Query = db.collection('slots');
      if (from) query = query.where('date', '>=', from);
      if (to) query = query.where('date', '<=', to);
      const snap = await query.select('reservationId').get();
      const occupiedSlots = snap.docs.map(d => d.id);
      // ロッジ連泊の中日は10〜15時の枠が在庫に無く、画面だけでは日帰りが「空き」に見える。
      // ★返すのは部屋と日付だけ。誰の予約か（予約ID）は公開の応答に載せない。
      const lodgeMidDays = lodgeMidDaysFromOwners(
        new Map(snap.docs.map(d => [d.id, String(d.data().reservationId ?? '')])));

      // shared_slots（ふたみの日サウナ）
      let sharedQuery: FirebaseFirestore.Query = db.collection('shared_slots');
      if (from) sharedQuery = sharedQuery.where('date', '>=', from);
      if (to) sharedQuery = sharedQuery.where('date', '<=', to);
      const sharedSnap = await sharedQuery.get();
      const sharedSlots: any = {};
      sharedSnap.docs.forEach(d => {
        const data = d.data();
        sharedSlots[d.id] = {
          capacity: data.capacity || SHARED_SLOT_CAPACITY,
          used: data.used || 0,
          remaining: (data.capacity || SHARED_SLOT_CAPACITY) - (data.used || 0),
        };
      });

      // tennis_slots（テニス30分単位）
      let tennisQuery: FirebaseFirestore.Query = db.collection('tennis_slots');
      if (from) tennisQuery = tennisQuery.where('date', '>=', from);
      if (to) tennisQuery = tennisQuery.where('date', '<=', to);
      const tennisSnap = await tennisQuery.select().get(); // 使うのは枠の名前（doc id）だけ
      const tennisSlotSet = new Set<string>();
      tennisSnap.docs.forEach(d => {
        const id = d.id;
        const [courtId, date, time] = id.split('|');
        // staff旧形式（整数時）は公開画面が使う30分HHMMキーへ展開して返す。
        // 新規書込みはcreateReservation側でHHMMへcanonicalizeする。
        if (courtId && date && /^(?:0?[8-9]|1[0-9]|2[01])$/.test(time || '')) {
          const hour = String(Number(time)).padStart(2, '0');
          tennisSlotSet.add(`${courtId}|${date}|${hour}00`);
          tennisSlotSet.add(`${courtId}|${date}|${hour}30`);
        } else if (courtId && date && /^(?:0?[8-9]|1[0-9]|2[01]):(?:00|30)$/.test(time || '')) {
          const [hour, minute] = time.split(':');
          tennisSlotSet.add(`${courtId}|${date}|${String(Number(hour)).padStart(2, '0')}${minute}`);
        } else {
          tennisSlotSet.add(id);
        }
      });
      const tennisSlots = Array.from(tennisSlotSet);

      res.status(200).json({
        generatedAt: new Date().toISOString(),
        count: occupiedSlots.length,
        occupiedSlots,
        sharedSlots,
        tennisSlots,
        lodgeMidDays,
      });
    } catch (e: any) {
      console.error(e);
      res.status(500).json({ error: 'internal_error' });
    }
  }
);

/** GET / POST /futamiDays — ふたみの日リストの取得 / 更新（POST はスタッフ認証必須） */
export const futamiDays = onRequest(
  { region: 'asia-northeast1', cors: false },
  async (req, res) => {
    if (setCors(req, res)) return;
    if (!checkRateLimit(req, res, 'futamiDays')) return;
    try {
      if (req.method === 'POST' || req.method === 'PATCH') {
        if (!(await requireStaffAuth(req, res))) return;
        if (!checkOrigin(req, res)) return;
        // 既定値を入れない：本文なし・キー名違いが空配列に化けると、ふたみの日を全部消して 200 を返す。
        // 全消しは空配列をわざわざ送った時だけ。
        const dates: unknown = req.body?.dates;
        // #10 businessCalendar と同基準で全要素を検証（型・YYYY-MM-DD・365件上限）
        if (!Array.isArray(dates) || dates.length > FORCE_DATES_MAX
            || !dates.every(isRealIsoDate)) {
          res.status(400).json({ error: 'invalid_dates' });
          return;
        }
        // #13 config 書込みもトランザクションで包む（★3 文言準拠・bare .set() を残さない）
        await db.runTransaction(async tx => {
          tx.set(
            db.doc('config/special_days'),
            { sauna_capacity_days: dates, updatedAt: admin.firestore.FieldValue.serverTimestamp() },
            { merge: true }
          );
        });
        _clearFutamiDaysCache();
        auditLog('futami_days.update', { actor: staffActor(req), dates }, req);
        res.status(200).json({ ok: true, count: dates.length });
        return;
      }
      const set = await getFutamiDays();
      res.status(200).json({ dates: Array.from(set).sort() });
    } catch (e: any) {
      console.error(e);
      res.status(500).json({ error: 'internal_error' });
    }
  }
);

/** 未送信（undefined / null）は「変更しない」。それ以外は必ず検証に通す。 */
const isSent = (value: unknown): boolean => value !== undefined && value !== null;

/**
 * POST /businessCalendar の入力検証。問題があれば 400 の本文、無ければ null。
 * ★配列でない値を黙って無視しない＝休業が登録されていないのに 200 が返り、成功に見える。
 */
function calendarInputError(body: any): { error: string; detail?: string } | null {
  const { defaultClosedDays, forceOpen, forceClosed, facilityClosed, baseVersion, dryRun } = body;
  if (isSent(defaultClosedDays) && !(Array.isArray(defaultClosedDays)
      && defaultClosedDays.every((d: any) => Number.isInteger(d) && d >= 0 && d <= 6))) {
    return { error: 'invalid_defaultClosedDays' };
  }
  for (const [name, value] of [['forceOpen', forceOpen], ['forceClosed', forceClosed]] as const) {
    if (!isSent(value)) continue;
    if (!Array.isArray(value) || !value.every(isRealIsoDate)) return { error: `invalid_${name}` };
    if (value.length > FORCE_DATES_MAX) {
      return { error: `invalid_${name}`, detail: `${FORCE_DATES_MAX}件まで` };
    }
  }
  if (isSent(facilityClosed) && !isValidFacilityClosedList(facilityClosed)) {
    return { error: 'invalid_facilityClosed' };
  }
  if (isSent(baseVersion) && !Number.isInteger(baseVersion)) return { error: 'invalid_baseVersion' };
  // "true" を「確認ではない」と読むと、確認のつもりの要求が本当に保存される。
  if (isSent(dryRun) && typeof dryRun !== 'boolean') return { error: 'invalid_dryRun' };
  return null;
}

const CALENDAR_FIELDS = ['defaultClosedDays', 'forceOpen', 'forceClosed', 'facilityClosed'] as const;

/** 送られてきた項目だけを、source から取り出す。 */
function pickSentFields(body: any, source: any): Partial<BusinessCalendar> {
  return Object.fromEntries(CALENDAR_FIELDS.filter(key => isSent(body[key])).map(key => [key, source[key]]));
}

/** 送られてきた項目だけを差し替えたカレンダー（送られていない項目は今のまま）。 */
function mergedCalendar(stored: any, body: any): BusinessCalendar {
  return businessCalendarFromData({ ...(stored || {}), ...pickSentFields(body, body) });
}

/**
 * GET / POST /businessCalendar — 営業カレンダー（GET公開・60秒キャッシュ／POSTはスタッフ認証必須）
 *
 * 版（version）の約束：
 *   GET  … 今の版を返す（版の無い doc は 0）。?fresh=1 で60秒の控えを通さない。
 *   POST … baseVersion があり今の版と違えば 409 calendar_changed（何も書かない）。
 *          無ければ従来どおり保存する（開きっぱなしの古い画面を締め出さない）。
 *          応答に保存後の中身と新しい版を載せる＝画面が控えの古い GET を読み直さなくて済む。
 */
let _calendarCache: { data: any; expiresAt: number } | null = null;
const CALENDAR_CACHE_TTL_MS = 60 * 1000;

export const businessCalendar = onRequest(
  { region: 'asia-northeast1', cors: false },
  async (req, res) => {
    if (setCors(req, res)) return;
    if (!checkRateLimit(req, res, 'default')) return;
    try {
      if (req.method === 'POST' || req.method === 'PATCH') {
        if (!(await requireStaffAuth(req, res))) return;
        if (!checkOrigin(req, res)) return;
        const body = req.body || {};
        const inputError = calendarInputError(body);
        if (inputError) { res.status(400).json(inputError); return; }
        const { forceClosed, facilityClosed, baseVersion, dryRun } = body;

        // dryRun：一切書き込まず、この設定にすると矛盾する既存予約だけを返す。
        //
        // ★forceClosed も facilityClosed も「現行 config との差分＝今回追加されるぶん」だけを見る。
        // staff2 は保存のたびに CAL_SETTINGS 全体を送ってくるため、送信配列を丸ごと判定すると
        // 過去に承知のうえで残した停止が1件でもある限り以後すべての操作で同じ警告が出続け、
        // 職員が確認ダイアログを読まなくなる（警告の形骸化）。
        // 特別営業日の削除と定休曜日の追加は「足した分」が無いので、変更前後のカレンダーを比べて拾う。
        // baseVersion はここでは見ない＝保存の時に 409 で止まる。
        if (dryRun === true) {
          const currentDoc = await db.doc('config/business_calendar').get();
          const currentData = currentDoc.exists ? currentDoc.data() : {};
          const currentCal = businessCalendarFromData(currentData);
          const { affected, count, truncated } = await findAffectedReservations(
            db,
            addedEntries(forceClosed, currentCal.forceClosed),
            addedEntries(facilityClosed, currentCal.facilityClosed),
            { before: currentCal, after: mergedCalendar(currentData, body), today: jstToday() });
          // truncated は立った時だけ返す（既存クライアントのレスポンス形を変えない）
          res.status(200).json({ dryRun: true, affected, count, ...(truncated ? { truncated } : {}) });
          return;
        }

        const updates: any = {
          updatedAt: admin.firestore.FieldValue.serverTimestamp(), ...pickSentFields(body, body),
        };
        // #13 config 書込みもトランザクションで包む（★3 文言準拠）
        const result = await db.runTransaction(async tx => {
          const ref = db.doc('config/business_calendar');
          const doc = await tx.get(ref);
          const stored = doc.exists ? doc.data() : {};
          const currentVersion = calendarVersionFromData(stored);
          if (isSent(baseVersion) && baseVersion !== currentVersion) return null;
          const version = currentVersion + 1;
          tx.set(ref, { ...updates, version }, { merge: true });
          return {
            saved: { ...mergedCalendar(stored, body), version },
            before: pickSentFields(body, businessCalendarFromData(stored)),
          };
        });
        if (!result) { res.status(409).json({ error: 'calendar_changed' }); return; }
        const { saved, before } = result;
        _calendarCache = null;
        // before＝間違って消した設定を、ログから元に戻せるように残す。
        auditLog('calendar.update', { actor: staffActor(req), ...updates, before, version: saved.version }, req);
        res.status(200).json({ ok: true, ...saved });
        return;
      }
      // GET（公開・60秒キャッシュ）
      // レスポンスには facilityClosed（施設単位の停止）も含まれる。
      // businessCalendarFromData が正規化して必ず配列で返すので、未設定でも [] になる。
      const now = Date.now();
      // 控えはインスタンスごと＝別のインスタンスで保存した直後は古い。職員の読み直しは fresh=1 で通さない。
      const fresh = req.query.fresh === '1';
      if (!fresh && _calendarCache && _calendarCache.expiresAt > now) {
        res.status(200).json(_calendarCache.data);
        return;
      }
      const doc = await db.doc('config/business_calendar').get();
      // GETも保存データをそのまま返さず、予約確定側と同じ正規化を通す。
      // 手動編集や過去データに壊れた値があっても、各HTMLへ不正な営業日設定を伝播させない。
      const stored = doc.exists ? doc.data() : {};
      const data = { ...businessCalendarFromData(stored), version: calendarVersionFromData(stored) };
      _calendarCache = { data, expiresAt: now + CALENDAR_CACHE_TTL_MS };
      res.status(200).json(data);
    } catch (e: any) {
      console.error(e);
      res.status(500).json({ error: 'internal_error' });
    }
  }
);
