// 冪等性キー（X-Idempotency-Key）管理
//
// 2026-05-05 新設（/gfu Phase B-1 部分切出し）。
// 旧 index.ts:158-185 を集約。
//
// 仕組み：
//  1. クライアントが X-Idempotency-Key ヘッダで一意のキーを送る
//  2. 予約と **同じトランザクション** の最初で Firestore /idempotency_keys/{key} を読む
//  3. 既存ドキュメントあり → 保存済みのレスポンスを返す（二重予約防止・メールは送り直さない）
//     ただし、その予約が取り消し済みなら「なし」と同じ（4 へ）
//  4. なし → 予約と一緒にキーを書く（24時間TTL）
//
// 制約：rateLimit がインメモリでインスタンス間共有されない問題があるが、ここは
// Firestore 永続化なので最終防衛線として全インスタンス・全リトライに対して有効。
//
// 2026-06-11 強化（backlog #15）：キーの文字種・長さを KEY_RE で検証
//   （'/'混入による doc(key) 例外→500 を回避・推測耐性）
// 2026-12-23：キーの保存を予約のトランザクションの中へ移した。
//   それまではメール送信（最長で10秒台）の後に保存しており、その間の再送が自分の枠に当たって
//   409「先ほど他の方が予約」になっていた。
// 2026-12-23：予約の中身のハッシュを一緒に保存し、同じキーで中身が違う再送を見分ける。
//   ★409 にはしない＝古い画面が 409 を「他の方が予約」と出し、お客様が別の枠を取り直してしまう。

import { createHash } from 'crypto';
import * as admin from 'firebase-admin';
import { RESERVATION_STATUS } from '../constants';

// #15: idempotency キーの許容文字種・長さ（Firestore doc ID 安全 + 推測耐性）
const KEY_RE = /^[A-Za-z0-9_-]{8,64}$/;
const TTL_MS = 24 * 60 * 60 * 1000;

/** リクエストの冪等キー。無い・不正な形なら null（＝冪等性なしの通常処理）。 */
export function idempotencyKeyOf(req: any): string | null {
  const key = req.headers?.['x-idempotency-key'];
  return typeof key === 'string' && KEY_RE.test(key) ? key : null;
}

/** キーの並び順に左右されない JSON（undefined・null の項目は「無い」と同じに扱う）。 */
function stableJson(value: any): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort()
      .filter(k => value[k] !== undefined && value[k] !== null)
      .map(k => `${JSON.stringify(k)}:${stableJson(value[k])}`).join(',')}}`;
  }
  return JSON.stringify(value ?? null);
}

/**
 * 予約の中身（お客様が画面で変えられる項目）のハッシュ。
 * roomIds・slots は選んだ順番が変わっても同じ予約なので並べ替えてから見る。
 */
export function reservationBodyHash(body: any): string {
  const sorted = (v: any) => (Array.isArray(v) ? v.map(String).sort() : v);
  const {
    planId, startDate, endDate, nights, customer, guests, guestCount, note, saunaVisit, pricing,
  } = body || {};
  return createHash('sha256').update(stableJson({
    planId, startDate, endDate, nights, customer, guests, guestCount, note, saunaVisit, pricing,
    roomIds: sorted(body?.roomIds), slots: sorted(body?.slots),
  })).digest('hex');
}

/** 1リクエスト分の冪等キー（保存先と中身のハッシュ）。キーが無いリクエストでは null。 */
export interface IdempotencyTicket {
  ref: admin.firestore.DocumentReference;
  /** 控えが指す予約の、今の状態を見るための置き場。 */
  reservations: admin.firestore.CollectionReference;
  bodyHash: string;
}

export function idempotencyTicket(
  db: admin.firestore.Firestore,
  req: any,
  bodyHash: string,
): IdempotencyTicket | null {
  const key = idempotencyKeyOf(req);
  return key
    ? { ref: db.collection('idempotency_keys').doc(key), reservations: db.collection('reservations'), bodyHash }
    : null;
}

/**
 * キーの控えを読む。控えの予約が取り消し済みなら null（＝控え無しと同じ）。
 * 通信が切れた後に電話で取り消した人の再送へ「成立しています」と返すと、予約が無いまま来園される。
 */
async function readStoredKey(
  ticket: IdempotencyTicket,
  read: (ref: admin.firestore.DocumentReference) => Promise<admin.firestore.DocumentSnapshot>,
): Promise<any | null> {
  const doc = await read(ticket.ref);
  if (!doc.exists) return null;
  const stored = doc.data() as any;
  const id = stored.response?.internalId;
  if (!id) return stored;
  const reservation = await read(ticket.reservations.doc(id));
  return reservation.data()?.status === RESERVATION_STATUS.CANCELLED ? null : stored;
}

/** 保存済みの記録から、再送への応答を組み立てる。bodyHash の無い古い記録は中身の違いを判定しない。 */
function replayResponse(stored: any, bodyHash: string): any {
  if (!stored?.response) return { error: 'duplicate_request' };
  const contentDiffers = typeof stored.bodyHash === 'string' && stored.bodyHash !== bodyHash;
  return { ...stored.response, replayed: true, ...(contentDiffers ? { contentDiffers: true } : {}) };
}

/**
 * 冪等性キーをチェックし、既処理ならキャッシュレスポンスを返して early return を促す。
 * 二重予約を防ぐ本体はトランザクション内の readReplayInTx。ここは、canonical 化や営業日の検査で
 * 止まる前に「もう成立している」と答えるための入口（古い形の payload の再送を含む）。
 *
 * 戻り値：
 *  - true  = 新規 / キーなし（呼出側は通常処理を続行）
 *  - false = 既処理（res に保存済みレスポンスを書き込み済・呼出側は早期 return）
 */
export async function checkIdempotency(ticket: IdempotencyTicket | null, res: any): Promise<boolean> {
  if (!ticket) return true;
  const stored = await readStoredKey(ticket, ref => ref.get());
  if (!stored) return true;
  res.status(200).json(replayResponse(stored, ticket.bodyHash));
  return false;
}

/**
 * 予約のトランザクションの **最初** に呼ぶ（Firestore は書込みの前に全ての読取が要る）。
 * 既に成立していれば返すべき応答、無ければ null。
 */
export async function readReplayInTx(
  tx: admin.firestore.Transaction,
  ticket: IdempotencyTicket | null,
): Promise<any | null> {
  if (!ticket) return null;
  const stored = await readStoredKey(ticket, ref => tx.get(ref));
  return stored ? replayResponse(stored, ticket.bodyHash) : null;
}

/** 予約と同じトランザクションでキーを書く（予約が失敗すればキーも残らない）。 */
export function writeKeyInTx(
  tx: admin.firestore.Transaction,
  ticket: IdempotencyTicket | null,
  response: any,
): void {
  if (!ticket) return;
  tx.set(ticket.ref, {
    response,
    bodyHash: ticket.bodyHash,
    createdAt: admin.firestore.FieldValue.serverTimestamp(),
    expireAt: new Date(Date.now() + TTL_MS),
  });
}

/**
 * 確認メールの結果を、保存済みの応答へ追記する（再送にも同じ結果を返すため）。
 * 予約はもう成立しているので、失敗しても呼出側で握りつぶしてログだけ残すこと。
 */
export async function appendConfirmationMail(
  db: admin.firestore.Firestore,
  ticket: IdempotencyTicket | null,
  confirmationMail: string,
): Promise<void> {
  if (!ticket) return;
  await db.runTransaction(async tx => {
    tx.update(ticket.ref, { 'response.confirmationMail': confirmationMail });
  });
}
