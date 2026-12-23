// 予約ハンドラ（updateReservation / cancelReservation）の integration test（emulator）
//
// 2026-06-11 新設（code-review backlog #4/#5/#9/#8、部分的に #36）。
// onRequest ハンドラ本体を **実コードのまま** 呼び出し（auth/cors/rateLimit/mail のみモック）、
// Firestore Emulator に対してトランザクション・status遷移ガード・slot所有権・audit_log を検証する。

process.env.FIRESTORE_EMULATOR_HOST = process.env.FIRESTORE_EMULATOR_HOST || '127.0.0.1:8080';
process.env.GCLOUD_PROJECT = 'futami-yoyaku-492607';
process.env.GOOGLE_CLOUD_PROJECT = 'futami-yoyaku-492607';

// --- 認可・CORS・レート制限・メールはモック（DB ロジックのみ検証） ---
jest.mock('../../src/lib/auth', () => ({
  requireStaffAuth: jest.fn(async (req: any) => { req.auth = { email: 'staff@test' }; return true; }),
  isVerifiedStaffRequest: jest.fn(async () => false),
}));
jest.mock('../../src/lib/cors', () => ({
  setCors: jest.fn(() => false),
  checkOrigin: jest.fn(() => true),
}));
jest.mock('../../src/lib/rateLimit', () => ({
  checkRateLimit: jest.fn(() => true),
}));
jest.mock('../../src/lib/mail', () => ({
  sendCancellationEmail: jest.fn(async () => {}),
  sendStaffNotification: jest.fn(async () => {}),
  sendConfirmationEmail: jest.fn(async () => {}),
  sendMonitorAlert: jest.fn(async () => {}),
  STAFF_EMAIL: 'staff@test',
  MONITOR_NOTIFY_EMAILS: ['staff@test'],
  transporter: null,
}));

import * as admin from 'firebase-admin';
import { clearFirestore } from './helpers/clearFirestore';
import { updateReservation, cancelReservation, changeCampSites, listReservations } from '../../src/handlers/reservation';
import { availability, businessCalendar, futamiDays } from '../../src/handlers/availability';
import { createReservation } from '../../src/handlers/createReservation';

const db = admin.firestore();

/** onRequest ハンドラを実行し、res に書かれた結果を待つ。 */
function invoke(handler: any, req: any): Promise<{ statusCode: number; body: any }> {
  return new Promise((resolve, reject) => {
    const res: any = {
      statusCode: 200,
      headersSent: false,
      // v2 onRequest ラッパが触る EventEmitter 系・ヘッダ系を no-op で満たす
      on: () => res, once: () => res, emit: () => false, removeListener: () => res, removeAllListeners: () => res,
      set: () => res, setHeader: () => res, getHeader: () => undefined, removeHeader: () => res,
      status(c: number) { this.statusCode = c; return this; },
      json(b: any) { resolve({ statusCode: this.statusCode, body: b }); return this; },
      send(b: any) { resolve({ statusCode: this.statusCode, body: b }); return this; },
      end() { resolve({ statusCode: this.statusCode, body: undefined }); return this; },
    };
    if (!req.get) req.get = (h: string) => req.headers?.[String(h).toLowerCase()];
    if (!req.header) req.header = req.get;
    Promise.resolve(handler(req, res)).catch(reject);
  });
}

const clearDb = () => clearFirestore(db);

beforeEach(clearDb);
afterAll(async () => { await admin.app().delete(); });

const mailMocks = jest.requireMock('../../src/lib/mail') as {
  sendConfirmationEmail: jest.Mock; sendStaffNotification: jest.Mock; sendCancellationEmail: jest.Mock;
};
const isStaffMock = (jest.requireMock('../../src/lib/auth') as { isVerifiedStaffRequest: jest.Mock }).isVerifiedStaffRequest;
/** 予約の本文を、冪等キーつき／なしの POST にする。 */
const postReq = (body: any, key?: string): any => ({
  method: 'POST', query: {}, headers: key ? { 'x-idempotency-key': key } : {}, body,
});
const resDoc = async (id: string) => (await db.collection('reservations').doc(id).get()).data() as any;
/** 同時送信のテストの持ち時間。emulator の取り合い待ちだけで3〜4秒かかり、既定の5秒では時々落ちる。 */
const CONCURRENT_TIMEOUT_MS = 20_000;
const countOf = async (name: string) => (await db.collection(name).get()).size;
const auditLogs = async (id: string) =>
  (await db.collection('reservations').doc(id).collection('audit_log').get()).docs.map(d => d.data() as any);

describe('updateReservation（#2/#5/#9）', () => {
  it('存在しない予約は 404', async () => {
    const r = await invoke(updateReservation, { method: 'POST', query: {}, headers: {}, body: { id: 'nope', note: 'x' } });
    expect(r.statusCode).toBe(404);
  });

  it('更新フィールドが無いと 400 no_updatable_fields', async () => {
    await db.collection('reservations').doc('r1').set({ status: 'confirmed' });
    const r = await invoke(updateReservation, { method: 'POST', query: {}, headers: {}, body: { id: 'r1' } });
    expect(r.statusCode).toBe(400);
    expect(r.body.error).toBe('no_updatable_fields');
  });

  it('status=cancelled での更新は 400 use_cancel_endpoint（slot 不整合を防ぐ）', async () => {
    await db.collection('reservations').doc('r2').set({ status: 'confirmed' });
    const r = await invoke(updateReservation, { method: 'POST', query: {}, headers: {}, body: { id: 'r2', status: 'cancelled' } });
    expect(r.statusCode).toBe(400);
    expect(r.body.error).toBe('use_cancel_endpoint');
    // status は書き換わっていない
    const after = await db.collection('reservations').doc('r2').get();
    expect((after.data() as any).status).toBe('confirmed');
  });

  it('cancelled 予約の復活（→confirmed）は 400 revival_not_supported', async () => {
    await db.collection('reservations').doc('r3').set({ status: 'cancelled' });
    const r = await invoke(updateReservation, { method: 'POST', query: {}, headers: {}, body: { id: 'r3', status: 'confirmed' } });
    expect(r.statusCode).toBe(400);
    expect(r.body.error).toBe('revival_not_supported');
  });

  it('正常更新：note/customer をマージ保存し audit_log を tx 内で残す', async () => {
    await db.collection('reservations').doc('r4').set({
      status: 'confirmed', note: 'old', customer: { name: '旧名', phone: '090-0000' },
    });
    const r = await invoke(updateReservation, {
      method: 'POST', query: {}, headers: {},
      body: { id: 'r4', note: '新メモ', customer: { name: '新名' } },
    });
    expect(r.statusCode).toBe(200);
    const after = (await db.collection('reservations').doc('r4').get()).data() as any;
    expect(after.note).toBe('新メモ');
    // customer はマージ（phone が消えない＝#2 データ消失防止）
    expect(after.customer).toEqual({ name: '新名', phone: '090-0000' });
    // audit_log サブコレクションに記録（#9 ★3 準拠）
    const logs = await db.collection('reservations').doc('r4').collection('audit_log').get();
    expect(logs.size).toBe(1);
    expect((logs.docs[0].data() as any).before.customer.name).toBe('旧名');
  });
});

describe('cancelReservation（#4）', () => {
  it('confirmed 予約をキャンセル：status=cancelled・自分の slot を削除', async () => {
    await db.collection('reservations').doc('c1').set({
      status: 'confirmed', slots: ['room_27|2026-07-01|10'], customer: { name: 'A' },
    });
    await db.collection('slots').doc('room_27|2026-07-01|10').set({ reservationId: 'c1' });
    const r = await invoke(cancelReservation, { method: 'POST', query: {}, headers: {}, body: { id: 'c1' } });
    expect(r.statusCode).toBe(200);
    expect(r.body.status).toBe('cancelled');
    const slot = await db.collection('slots').doc('room_27|2026-07-01|10').get();
    expect(slot.exists).toBe(false);

    // 誰が取り消したかが1件残り、もう一度押しても増えない
    const logs = await auditLogs('c1');
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatchObject({
      action: 'cancel', actor: 'staff@test', before: { status: 'confirmed' }, after: { status: 'cancelled' },
    });
    await invoke(cancelReservation, postReq({ id: 'c1' }));
    expect(await auditLogs('c1')).toHaveLength(1);
  });

  // 2026-04-27 以前のキャンプ（shared_slots 方式）。分岐を消すのは、本番に残っていないと確かめてから
  it('旧キャンプ予約：共有枠の使用数を戻し、0になった枠は消す（取り消しの記録も残る）', async () => {
    const shared = db.collection('shared_slots');
    await db.collection('reservations').doc('old1').set({
      status: 'confirmed', isCamp: true, guestCount: 2, customer: { name: 'A' },
      slots: ['camp|2026-07-05|14', 'camp|2026-07-05|15'],
    });
    await shared.doc('camp|2026-07-05|14').set({ used: 3, reservationIds: ['old1', 'other'] });
    await shared.doc('camp|2026-07-05|15').set({ used: 2, reservationIds: ['old1'] });

    expect((await invoke(cancelReservation, postReq({ id: 'old1' }))).statusCode).toBe(200);
    expect((await shared.doc('camp|2026-07-05|14').get()).data()).toMatchObject({ used: 1, reservationIds: ['other'] });
    expect((await shared.doc('camp|2026-07-05|15').get()).exists).toBe(false);
    expect((await auditLogs('old1')).map(l => l.action)).toEqual(['cancel']);
  });

  it('所有権チェック：他予約が再取得した slot は削除しない（#4 二重予約事故防止）', async () => {
    await db.collection('reservations').doc('cA').set({
      status: 'confirmed', slots: ['room_27|2026-07-02|10'], customer: { name: 'A' },
    });
    // slot は既に B が取得し直した状態（reservationId=cB）
    await db.collection('slots').doc('room_27|2026-07-02|10').set({ reservationId: 'cB' });
    const r = await invoke(cancelReservation, { method: 'POST', query: {}, headers: {}, body: { id: 'cA' } });
    expect(r.statusCode).toBe(200);
    // B の slot は消されていない
    const slot = await db.collection('slots').doc('room_27|2026-07-02|10').get();
    expect(slot.exists).toBe(true);
    expect((slot.data() as any).reservationId).toBe('cB');
  });

  it('再キャンセルは冪等（alreadyCancelled=true・slot を触らない）', async () => {
    await db.collection('reservations').doc('c2').set({
      status: 'cancelled', slots: ['room_27|2026-07-03|10'], customer: { name: 'A' },
    });
    // 既に他予約が使っている slot
    await db.collection('slots').doc('room_27|2026-07-03|10').set({ reservationId: 'other' });
    const r = await invoke(cancelReservation, { method: 'POST', query: {}, headers: {}, body: { id: 'c2' } });
    expect(r.statusCode).toBe(200);
    expect(r.body.alreadyCancelled).toBe(true);
    const slot = await db.collection('slots').doc('room_27|2026-07-03|10').get();
    expect(slot.exists).toBe(true); // 触っていない
  });
});

// #36 createReservation の実コードを emulator で叩く（テスト内コピーでなく本物のトランザクションを検証）
const STAY_HOURS = [16,17,18,19,20,21,22,23,0,1,2,3,4,5,6,7,8,9];
const CAMP_HOURS = [14,15,16,17,18,19,20,21,22,23,0,1,2,3,4,5,6,7,8,9,10,11,12];

function addDays(date: string, days: number): string {
  const d = new Date(date + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function nextWeekday(dayOfWeek: number): string {
  const today = new Date(Date.now() + 9 * 60 * 60 * 1000).toISOString().slice(0, 10);
  const d = new Date(today + 'T00:00:00Z');
  let delta = (dayOfWeek - d.getUTCDay() + 7) % 7;
  if (delta < 7) delta += 7;
  d.setUTCDate(d.getUTCDate() + delta);
  return d.toISOString().slice(0, 10);
}

const CLOSED_TUESDAY = nextWeekday(2);
const OPEN_MONDAY = addDays(CLOSED_TUESDAY, -1);
const OPEN_WEDNESDAY = addDays(CLOSED_TUESDAY, 1);
const OPEN_THURSDAY = addDays(CLOSED_TUESDAY, 2);

function fixedSlots(roomId: string, date: string, hours: number[]): string[] {
  return hours.map(hour => roomId + '|' + date + '|' + hour);
}

function overnightSlots(roomIds: string[], start: string, nights: number, hours: number[]): string[] {
  const checkinHour = hours[0];
  return roomIds.flatMap(roomId =>
    Array.from({ length: nights }, (_, night) =>
      hours.map(hour => roomId + '|' + addDays(start, night + (hour < checkinHour ? 1 : 0)) + '|' + hour),
    ).flat(),
  );
}

describe('createReservation 実コード（#36 real-path / #3 突合）', () => {
  const base = (over: any = {}) => ({
    method: 'POST', query: {}, headers: {},
    body: {
      planId: 'day_27_am', roomIds: ['room_27'],
      slots: fixedSlots('room_27', OPEN_WEDNESDAY, [8,9,10,11]),
      startDate: OPEN_WEDNESDAY, endDate: OPEN_WEDNESDAY, nights: 0,
      customer: { name: '山田', phone: '090-0000-0000' },
      ...over,
    },
  });

  it('競合なしの通常予約が成立し slots/reservations に書かれる', async () => {
    const r = await invoke(createReservation, base());
    expect(r.statusCode).toBe(201);
    expect(r.body.status).toBe('confirmed');
    const slot = await db.collection('slots').doc('room_27|' + OPEN_WEDNESDAY + '|8').get();
    expect(slot.exists).toBe(true);
  });

  it('同一 slot の2件目は 409 slot_conflict（実トランザクション）', async () => {
    const first = await invoke(createReservation, base());
    expect(first.statusCode).toBe(201);
    const second = await invoke(createReservation, base());
    expect(second.statusCode).toBe(409);
    expect(second.body.error).toBe('slot_conflict');
    // 2件目で reservations が増えていない（atomic）
    const snap = await db.collection('reservations').get();
    expect(snap.size).toBe(1);
  });

  it('#3 court_* と他カテゴリ混在ペイロードは 400 invalid_roomIds', async () => {
    const r = await invoke(createReservation, base({
      roomIds: ['court_1', 'camp_1'],
      slots: ['court_1|' + OPEN_WEDNESDAY + '|1000', 'camp_1|' + OPEN_WEDNESDAY + '|14'],
    }));
    expect(r.statusCode).toBe(400);
    expect(r.body.error).toBe('invalid_roomIds');
  });

  it('#3 slot の roomId が roomIds 外なら 400 slot_room_mismatch', async () => {
    const r = await invoke(createReservation, base({
      roomIds: ['room_27'], slots: ['court_1|' + OPEN_WEDNESDAY + '|10'],
    }));
    expect(r.statusCode).toBe(400);
    expect(r.body.error).toBe('slot_room_mismatch');
  });
});

// 2026-07-19 セキュリティバッチ：定休日ガード・キャンプ泊数バイパス・サウナ roomIds 強制
describe('createReservation セキュリティバッチ（2026-07-19・real-path）', () => {
  const base = (over: any = {}) => ({
    method: 'POST', query: {}, headers: {},
    body: {
      planId: 'day_27_am', roomIds: ['room_27'],
      slots: fixedSlots('room_27', OPEN_WEDNESDAY, [8,9,10,11]),
      startDate: OPEN_WEDNESDAY, endDate: OPEN_WEDNESDAY, nights: 0,
      customer: { name: '山田', phone: '090-0000-0000' },
      ...over,
    },
  });

  // サウナは公開経路ではメール必須（2026-08-16 運営要望③）。ここで省くと 400
  // email_required_for_sauna が先に返り、ふたみの日ガードや slot 競合の検証に到達しない。
  const SAUNA_CUSTOMER = { name: '山田', phone: '090-0000-0000', email: 'sauna@test.example' };

  it('定休日（火曜）は 400 closed_day で拒否（config 未設定＝既定 defaultClosedDays=[2]）', async () => {
    const r = await invoke(createReservation, base({
      slots: fixedSlots('room_27', CLOSED_TUESDAY, [8,9,10,11]),
      startDate: CLOSED_TUESDAY, endDate: CLOSED_TUESDAY,
    }));
    expect(r.statusCode).toBe(400);
    expect(r.body.error).toBe('closed_day');
    expect(r.body.detail).toBe(CLOSED_TUESDAY);
  });

  it('非定休日（水曜）は通常どおり 201 成立', async () => {
    const r = await invoke(createReservation, base());
    expect(r.statusCode).toBe(201);
    expect(r.body.status).toBe('confirmed');
  });

  it('単日予約でendDateをずらす改ざんはcanonical日程不一致で拒否', async () => {
    const r = await invoke(createReservation, base({
      planId: 'tennis_full', roomIds: ['court_1'],
      slots: ['court_1|' + CLOSED_TUESDAY + '|0800', 'court_1|' + CLOSED_TUESDAY + '|0830'],
      startDate: OPEN_MONDAY, endDate: CLOSED_TUESDAY,
    }));
    expect(r.statusCode).toBe(400);
    expect(r.body.error).toBe('plan_date_mismatch');
  });

  it('宿泊にダミーslotを足して定休日枠を紛れ込ませても完全一致検査で拒否', async () => {
    const r = await invoke(createReservation, base({
      planId: 'stay_27', roomIds: ['room_27'], nights: 1,
      slots: ['room_27|' + OPEN_MONDAY + '|18', 'room_27|' + CLOSED_TUESDAY + '|13'],
      startDate: OPEN_MONDAY, endDate: CLOSED_TUESDAY,
    }));
    expect(r.statusCode).toBe(400);
    expect(r.body.error).toBe('plan_slot_mismatch');
  });

  it('正当な連泊で endDate（チェックアウト翌朝 slot）が定休日でも 201（本物の連泊は endDate 免除）', async () => {
    const r = await invoke(createReservation, base({
      planId: 'stay_27', roomIds: ['room_27'], nights: 1,
      slots: overnightSlots(['room_27'], OPEN_MONDAY, 1, STAY_HOURS),
      startDate: OPEN_MONDAY, endDate: CLOSED_TUESDAY,
    }));
    expect(r.statusCode).toBe(201);
  });

  it('キャンプ4泊はinvalid_nightsで拒否', async () => {
    const r = await invoke(createReservation, base({
      planId: 'camp_stay', roomIds: ['camp_1'], nights: 4,
      slots: overnightSlots(['camp_1'], OPEN_WEDNESDAY, 4, CAMP_HOURS),
      startDate: OPEN_WEDNESDAY, endDate: addDays(OPEN_WEDNESDAY, 4),
    }));
    expect(r.statusCode).toBe(400);
    expect(r.body.error).toBe('invalid_nights');
  });

  it('キャンプ 3泊（正当）は 201 成立', async () => {
    const r = await invoke(createReservation, base({
      planId: 'camp_stay', roomIds: ['camp_1'], nights: 3,
      slots: overnightSlots(['camp_1'], OPEN_WEDNESDAY, 3, CAMP_HOURS),
      startDate: OPEN_WEDNESDAY, endDate: addDays(OPEN_WEDNESDAY, 3),
    }));
    expect(r.statusCode).toBe(201);
  });

  it('サウナ planId にcamp roomIdsを混ぜるとplan_room_mismatch', async () => {
    const r = await invoke(createReservation, base({
      planId: 'plan_sauna_futami', roomIds: ['camp_1'],
      slots: ['camp_1|' + OPEN_WEDNESDAY + '|18'],
      startDate: OPEN_WEDNESDAY, endDate: OPEN_WEDNESDAY,
      guestCount: 4,
    }));
    expect(r.statusCode).toBe(400);
    expect(r.body.error).toBe('plan_room_mismatch');
  });

  it('悪意あるguests文字列は保存前に拒否しreservation/slotを作らない', async () => {
    const r = await invoke(createReservation, base({
      guests: { adult: '<img src=x onerror=alert(1)>', elementary: 0, child: 0 },
    }));
    expect(r.statusCode).toBe(400);
    expect(r.body.error).toBe('invalid_guest_count');
    expect((await db.collection('reservations').get()).size).toBe(0);
    expect((await db.collection('slots').get()).size).toBe(0);
  });

  it('ロッジ旧画面は更新要求、新v2は選択時間だけ保存', async () => {
    const lodge = {
      planId: 'lodge_day', roomIds: ['lodge_a'],
      slots: fixedSlots('lodge_a', OPEN_WEDNESDAY, [10,12]),
      startDate: OPEN_WEDNESDAY, endDate: OPEN_WEDNESDAY, nights: 0,
    };
    const oldResult = await invoke(createReservation, base(lodge));
    expect(oldResult.statusCode).toBe(400);
    expect(oldResult.body.error).toBe('client_update_required');

    const currentResult = await invoke(createReservation, base({ ...lodge, inventoryVersion: 2 }));
    expect(currentResult.statusCode).toBe(201);
    const stored = (await db.collection('reservations').doc(currentResult.body.internalId).get()).data() as any;
    expect(stored.slots).toEqual(lodge.slots);
  });

  const lodgeDay = (date: string, hours: number[]) => ({
    planId: 'lodge_day', roomIds: ['lodge_a'], inventoryVersion: 2,
    slots: fixedSlots('lodge_a', date, hours), startDate: date, endDate: date, nights: 0,
  });
  const lodgeStay = (start: string, nights: number) => ({
    planId: 'lodge_stay', roomIds: ['lodge_a'], nights,
    slots: overnightSlots(['lodge_a'], start, nights, STAY_HOURS),
    startDate: start, endDate: addDays(start, nights),
  });

  // ===== ロッジの二重予約（2026-09-02 修正）=====
  // STAY_HOURS=[16..23,0..9] なので連泊の中日に 10-15時 の slot が無く、lodge_day の
  // [10..15] と1つも重ならない＝slot キーの排他をすり抜けて同じロッジが二重に売れていた。
  it('連泊の中日に lodge_day を入れると 409（宿泊中のロッジを日帰りで売らない）', async () => {
    // lodge_a を OPEN_WEDNESDAY から2泊（中日 = 翌日）
    const stay = await invoke(createReservation, base({
      planId: 'lodge_stay', roomIds: ['lodge_a'],
      slots: overnightSlots(['lodge_a'], OPEN_WEDNESDAY, 2, [16,17,18,19,20,21,22,23,0,1,2,3,4,5,6,7,8,9]),
      startDate: OPEN_WEDNESDAY, endDate: addDays(OPEN_WEDNESDAY, 2), nights: 2,
    }));
    expect(stay.statusCode).toBe(201);

    const midDay = addDays(OPEN_WEDNESDAY, 1);
    // 中日の 10-15時 は宿泊の slot が1つも無いことを確認（穴の前提）
    const storedStay = (await db.collection('reservations').doc(stay.body.internalId).get()).data() as any;
    expect(storedStay.slots.filter((s: string) => s.startsWith('lodge_a|' + midDay + '|')
      && [10,11,12,13,14,15].includes(Number(s.split('|')[2])))).toEqual([]);

    const day = await invoke(createReservation, base({
      planId: 'lodge_day', roomIds: ['lodge_a'], inventoryVersion: 2,
      slots: fixedSlots('lodge_a', midDay, [10,11,12]),
      startDate: midDay, endDate: midDay, nights: 0,
    }));
    expect(day.statusCode).toBe(409);
    expect(day.body.error).toBe('slot_conflict');
    expect((await db.collection('reservations').get()).size).toBe(1);
  });

  it('チェックアウト日の lodge_day は成立する（9時に発つので日中は空く）', async () => {
    const stay = await invoke(createReservation, base({
      planId: 'lodge_stay', roomIds: ['lodge_a'],
      slots: overnightSlots(['lodge_a'], OPEN_WEDNESDAY, 1, [16,17,18,19,20,21,22,23,0,1,2,3,4,5,6,7,8,9]),
      startDate: OPEN_WEDNESDAY, endDate: addDays(OPEN_WEDNESDAY, 1), nights: 1,
    }));
    expect(stay.statusCode).toBe(201);

    const checkoutDay = addDays(OPEN_WEDNESDAY, 1);
    const day = await invoke(createReservation, base({
      planId: 'lodge_day', roomIds: ['lodge_a'], inventoryVersion: 2,
      slots: fixedSlots('lodge_a', checkoutDay, [10,11,12]),
      startDate: checkoutDay, endDate: checkoutDay, nights: 0,
    }));
    expect(day.statusCode).toBe(201);
  });

  it('逆方向：既存の日帰りを跨ぐ連泊も 409（中日に日帰りがある）', async () => {
    const midDay = addDays(OPEN_WEDNESDAY, 1);
    const day = await invoke(createReservation, base({
      planId: 'lodge_day', roomIds: ['lodge_b'], inventoryVersion: 2,
      slots: fixedSlots('lodge_b', midDay, [10,11,12]),
      startDate: midDay, endDate: midDay, nights: 0,
    }));
    expect(day.statusCode).toBe(201);

    const stay = await invoke(createReservation, base({
      planId: 'lodge_stay', roomIds: ['lodge_b'],
      slots: overnightSlots(['lodge_b'], OPEN_WEDNESDAY, 2, [16,17,18,19,20,21,22,23,0,1,2,3,4,5,6,7,8,9]),
      startDate: OPEN_WEDNESDAY, endDate: addDays(OPEN_WEDNESDAY, 2), nights: 2,
    }));
    expect(stay.statusCode).toBe(409);
    expect(stay.body.error).toBe('slot_conflict');
    expect((await db.collection('reservations').get()).size).toBe(1);
  });

  // 2026-12-23：連泊側が中日の10時しか見ておらず、10時を含まない日帰りと二重に取れていた
  it.each([10, 11, 12, 13, 14, 15])('逆方向：中日の日帰りが %i 時の1時間だけでも、2泊は 409', async hour => {
    const midDay = addDays(OPEN_WEDNESDAY, 1);
    expect((await invoke(createReservation, base(lodgeDay(midDay, [hour])))).statusCode).toBe(201);
    const stay = await invoke(createReservation, base(lodgeStay(OPEN_WEDNESDAY, 2)));
    expect(stay.statusCode).toBe(409);
    expect(stay.body.conflicts).toEqual(['lodge_a|' + midDay + '|' + hour]);
    expect(await countOf('reservations')).toBe(1);
  });

  it('日帰り（13〜15時）と2泊を同時に送っても、成立するのは1件だけ', async () => {
    const results = await Promise.all([
      invoke(createReservation, base(lodgeDay(addDays(OPEN_WEDNESDAY, 1), [13, 14, 15]))),
      invoke(createReservation, base(lodgeStay(OPEN_WEDNESDAY, 2))),
    ]);
    expect(results.map(r => r.statusCode).sort()).toEqual([201, 409]);
    expect(await countOf('reservations')).toBe(1);
  }, CONCURRENT_TIMEOUT_MS);

  // 朝に発つ客と夕に来る客が別の予約なら、日中は空いている（空いているのに必ず断っていた）
  it('★入れ替わり日（1泊＋1泊・別の予約）の日帰りは成立する', async () => {
    expect((await invoke(createReservation, base(lodgeStay(OPEN_WEDNESDAY, 1)))).statusCode).toBe(201);
    expect((await invoke(createReservation, base(lodgeStay(OPEN_THURSDAY, 1)))).statusCode).toBe(201);
    const day = await invoke(createReservation, base(lodgeDay(OPEN_THURSDAY, [11, 12])));
    expect(day.statusCode).toBe(201);
    expect(await countOf('reservations')).toBe(3);
  });

  it('空き状況 API の lodgeMidDays は、サーバが日帰りを断る日とそろう（予約IDは出さない）', async () => {
    const stay = await invoke(createReservation, base(lodgeStay(OPEN_WEDNESDAY, 2)));
    await invoke(createReservation, base(lodgeStay(addDays(OPEN_WEDNESDAY, 2), 1))); // 入れ替わり日をもう1つ作る
    const r = await invoke(availability, { method: 'GET', query: {}, headers: {}, body: {} });
    expect(r.body.lodgeMidDays).toEqual(['lodge_a|' + OPEN_THURSDAY]);
    expect(JSON.stringify(r.body)).not.toContain(stay.body.internalId);
    for (const [date, status] of [[OPEN_THURSDAY, 409], [addDays(OPEN_WEDNESDAY, 2), 201]] as const) {
      expect((await invoke(createReservation, base(lodgeDay(date, [13])))).statusCode).toBe(status);
    }
  });

  it('通常サウナはふたみの日に通常inventoryで予約できない', async () => {
    await db.doc('config/special_days').set({ sauna_capacity_days: [OPEN_WEDNESDAY] });
    const r = await invoke(createReservation, base({
      planId: 'sauna_1', roomIds: ['sauna'],
      slots: fixedSlots('sauna', OPEN_WEDNESDAY, [10,11]),
      startDate: OPEN_WEDNESDAY, endDate: OPEN_WEDNESDAY, nights: 0,
      customer: SAUNA_CUSTOMER,
    }));
    expect(r.statusCode).toBe(400);
    expect(r.body.error).toBe('futami_day_requires_shared_sauna');
  });

  it('ふたみの日専用プランは通常日に予約できない', async () => {
    const r = await invoke(createReservation, base({
      planId: 'plan_sauna_futami', roomIds: ['sauna_share'],
      slots: fixedSlots('sauna_share', OPEN_THURSDAY, [10,11]),
      startDate: OPEN_THURSDAY, endDate: OPEN_THURSDAY, nights: 0,
      guestCount: 4,
      customer: SAUNA_CUSTOMER,
    }));
    expect(r.statusCode).toBe(400);
    expect(r.body.error).toBe('not_futami_day');
  });

  it('ふたみの日設定追加前の通常sauna slotがあれば共有saunaは409', async () => {
    await db.doc('config/special_days').set({ sauna_capacity_days: [OPEN_WEDNESDAY] });
    await db.collection('slots').doc('sauna|' + OPEN_WEDNESDAY + '|10').set({
      roomId: 'sauna', date: OPEN_WEDNESDAY, reservationId: 'legacy-regular',
    });
    const r = await invoke(createReservation, base({
      planId: 'plan_sauna_futami', roomIds: ['sauna_share'],
      slots: fixedSlots('sauna_share', OPEN_WEDNESDAY, [10,11]),
      startDate: OPEN_WEDNESDAY, endDate: OPEN_WEDNESDAY, nights: 0,
      guestCount: 4,
      customer: SAUNA_CUSTOMER,
    }));
    expect(r.statusCode).toBe(409);
    expect(r.body.error).toBe('slot_conflict');
  });

  it('ふたみの日設定解除後も既存共有sauna slotがあれば通常saunaは409', async () => {
    await db.collection('slots').doc('sauna_share|' + OPEN_WEDNESDAY + '|10').set({
      roomId: 'sauna_share', date: OPEN_WEDNESDAY, reservationId: 'legacy-special',
    });
    const r = await invoke(createReservation, base({
      planId: 'sauna_1', roomIds: ['sauna'],
      slots: fixedSlots('sauna', OPEN_WEDNESDAY, [10,11]),
      startDate: OPEN_WEDNESDAY, endDate: OPEN_WEDNESDAY, nights: 0,
      customer: SAUNA_CUSTOMER,
    }));
    expect(r.statusCode).toBe(409);
    expect(r.body.error).toBe('slot_conflict');
  });

  // ★2026-08-25 要望⑦で 8:00 開始は受理されなくなったので、旧コロン形式との競合検証は
  //   9:00 起点で行う（旧 08:00 doc 自体は本番に残るが、新規予約がそこへ入る経路は消えた）。
  it('旧テニスdocのコロン形式ともcanonical HHMMが競合する', async () => {
    await db.collection('tennis_slots').doc('court_1|' + OPEN_WEDNESDAY + '|09:00').set({
      roomId: 'court_1', date: OPEN_WEDNESDAY, reservationId: 'legacy-tennis',
    });
    const r = await invoke(createReservation, base({
      planId: 'tennis_full', roomIds: ['court_1'],
      slots: ['court_1|' + OPEN_WEDNESDAY + '|0900', 'court_1|' + OPEN_WEDNESDAY + '|0930'],
      startDate: OPEN_WEDNESDAY, endDate: OPEN_WEDNESDAY, nights: 0,
    }));
    expect(r.statusCode).toBe(409);
    expect(r.body.error).toBe('slot_conflict');
  });

  it('旧staff tennis入力をtennis_full/HHMMへcanonical保存する', async () => {
    const r = await invoke(createReservation, base({
      planId: 'tennis', roomIds: ['court_1'],
      slots: ['court_1|' + OPEN_WEDNESDAY + '|9'],
      startDate: OPEN_WEDNESDAY, endDate: OPEN_WEDNESDAY, nights: 0,
    }));
    expect(r.statusCode).toBe(201);
    const stored = (await db.collection('reservations').doc(r.body.internalId).get()).data() as any;
    expect(stored.planId).toBe('tennis_full');
    expect(stored.slots).toEqual([
      'court_1|' + OPEN_WEDNESDAY + '|0900',
      'court_1|' + OPEN_WEDNESDAY + '|0930',
    ]);
    expect((await db.collection('tennis_slots').doc('court_1|' + OPEN_WEDNESDAY + '|0900').get()).exists)
      .toBe(true);
  });

  // 2026-08-25 要望⑦：公開画面・職員画面だけでなく API 直叩きでも 8:00 を受け付けない
  it('テニスの8:00開始は real-path でも 400 になる', async () => {
    const r = await invoke(createReservation, base({
      planId: 'tennis_full', roomIds: ['court_1'],
      slots: ['court_1|' + OPEN_WEDNESDAY + '|0800', 'court_1|' + OPEN_WEDNESDAY + '|0830'],
      startDate: OPEN_WEDNESDAY, endDate: OPEN_WEDNESDAY, nights: 0,
    }));
    expect(r.statusCode).toBe(400);
    expect(r.body.error).toBe('plan_slot_mismatch');
  });

  it('canonical移行前payloadでも成立済みidempotency応答を先に返す', async () => {
    const key = 'legacy_retry_001';
    await db.collection('idempotency_keys').doc(key).set({
      response: { reservationId: 'F-EXISTING', status: 'confirmed' },
    });
    const req: any = base({
      planId: 'normal_27',
      roomIds: ['room_27'],
      slots: ['room_27|' + OPEN_WEDNESDAY + '|10'],
    });
    req.headers['x-idempotency-key'] = key;
    const r = await invoke(createReservation, req);
    expect(r.statusCode).toBe(200);
    // 中身のハッシュが無い古い記録は、違いを判定しない（contentDiffers を付けない）
    expect(r.body).toEqual({ reservationId: 'F-EXISTING', status: 'confirmed', replayed: true });
  });
});

describe('availability 旧テニスslot正規化', () => {
  it('整数・ゼロ埋め・colon・canonicalをHHMMへ統合し重複排除する', async () => {
    const ids = [
      'court_1|' + OPEN_WEDNESDAY + '|8',
      'court_1|' + OPEN_WEDNESDAY + '|08',
      'court_1|' + OPEN_WEDNESDAY + '|08:30',
      'court_1|' + OPEN_WEDNESDAY + '|0900',
    ];
    await Promise.all(ids.map(id => db.collection('tennis_slots').doc(id).set({
      roomId: 'court_1', date: OPEN_WEDNESDAY,
    })));
    const r = await invoke(availability, {
      method: 'GET', query: { from: OPEN_WEDNESDAY, to: OPEN_WEDNESDAY }, headers: {},
    });
    expect(r.statusCode).toBe(200);
    expect(new Set(r.body.tennisSlots)).toEqual(new Set([
      'court_1|' + OPEN_WEDNESDAY + '|0800',
      'court_1|' + OPEN_WEDNESDAY + '|0830',
      'court_1|' + OPEN_WEDNESDAY + '|0900',
    ]));
  });
});

describe('営業日・特別日config境界', () => {
  it('businessCalendar GETは手動破損データも安全な形へ正規化する', async () => {
    await db.doc('config/business_calendar').set({
      defaultClosedDays: [2, 1.5],
      forceOpen: ['2026-02-30', OPEN_WEDNESDAY],
      forceClosed: ['broken', OPEN_THURSDAY],
      // 2026-08-02 追加：施設単位の停止。契約外の要素は GET でも落とす
      facilityClosed: ['sauna|2026-02-30', `sauna|${OPEN_WEDNESDAY}`, 'nonexistent|2026-09-20'],
    });
    const r = await invoke(businessCalendar, { method: 'GET', query: {}, headers: {}, body: {} });
    expect(r.statusCode).toBe(200);
    expect(r.body).toEqual({
      defaultClosedDays: [2],
      forceOpen: [OPEN_WEDNESDAY],
      forceClosed: [OPEN_THURSDAY],
      facilityClosed: [`sauna|${OPEN_WEDNESDAY}`],
      version: 0, // 版の記録が無い古い doc は 0
    });
  });

  it('businessCalendar POSTは小数曜日と存在しない日付を拒否する', async () => {
    const badDay = await invoke(businessCalendar, {
      method: 'POST', query: {}, headers: {}, body: { defaultClosedDays: [1.5] },
    });
    expect(badDay.statusCode).toBe(400);
    expect(badDay.body.error).toBe('invalid_defaultClosedDays');

    const badDate = await invoke(businessCalendar, {
      method: 'POST', query: {}, headers: {}, body: { forceOpen: ['2026-02-30'] },
    });
    expect(badDate.statusCode).toBe(400);
    expect(badDate.body.error).toBe('invalid_forceOpen');
  });

  it('futamiDays POSTは存在しない日付を書き込まない', async () => {
    const r = await invoke(futamiDays, {
      method: 'POST', query: {}, headers: {}, body: { dates: ['2026-02-30'] },
    });
    expect(r.statusCode).toBe(400);
    expect(r.body.error).toBe('invalid_dates');
    expect((await db.doc('config/special_days').get()).exists).toBe(false);
  });
});


// 2026-07-22 テニス半面（壁打ちコート court_wall）復活の real-path 統合テスト
// 仕様根拠: 2026-07-21 上村さん回答（半面=独立施設・同時間1組まで・1枠240円定額）
describe('tennis_half 復活（court_wall・real-path）', () => {
  const halfBase = (over: any = {}) => ({
    method: 'POST', query: {}, headers: {},
    body: {
      planId: 'tennis_half', roomIds: ['court_wall'],
      slots: ['court_wall|' + OPEN_WEDNESDAY + '|1800', 'court_wall|' + OPEN_WEDNESDAY + '|1830'],
      startDate: OPEN_WEDNESDAY, endDate: OPEN_WEDNESDAY, nights: 0,
      customer: { name: '半面 太郎', phone: '090-1111-2222', isMember: true },
      ...over,
    },
  });
  const fullBase = (over: any = {}) => ({
    method: 'POST', query: {}, headers: {},
    body: {
      planId: 'tennis_full', roomIds: ['court_1'],
      slots: ['court_1|' + OPEN_WEDNESDAY + '|1800', 'court_1|' + OPEN_WEDNESDAY + '|1830'],
      startDate: OPEN_WEDNESDAY, endDate: OPEN_WEDNESDAY, nights: 0,
      customer: { name: '全面 花子', phone: '090-3333-4444', isMember: true },
      ...over,
    },
  });

  it('半面予約が201で成立し、court_wall の tennis_slots とサーバ定額240円が保存される', async () => {
    const r = await invoke(createReservation, halfBase());
    expect(r.statusCode).toBe(201);
    expect(r.body.status).toBe('confirmed');
    expect(r.body.isTennis).toBe(true);
    expect((await db.collection('tennis_slots').doc('court_wall|' + OPEN_WEDNESDAY + '|1800').get()).exists).toBe(true);
    expect((await db.collection('tennis_slots').doc('court_wall|' + OPEN_WEDNESDAY + '|1830').get()).exists).toBe(true);
    const snap = await db.collection('reservations').get();
    expect(snap.size).toBe(1);
    const stored = snap.docs[0].data();
    expect(stored.planId).toBe('tennis_half');
    expect(stored.roomIds).toEqual(['court_wall']);
    // 18時枠＝平日割(8:30-17:00)対象外 → 市民1枠定額240円（人数に依存しない）
    expect(stored.pricing.total).toBe(240);
    expect(stored.pricing.tennis.courtType).toBe('half');
  });

  it('半面と全面(コートA)は同時間帯に併存できる（半面はコートAを塞がない）', async () => {
    const half = await invoke(createReservation, halfBase());
    expect(half.statusCode).toBe(201);
    const full = await invoke(createReservation, fullBase());
    expect(full.statusCode).toBe(201);
    const snap = await db.collection('reservations').get();
    expect(snap.size).toBe(2);
  });

  it('同時間の半面2件目は409 slot_conflict（半面コートは1つしかない）', async () => {
    const first = await invoke(createReservation, halfBase());
    expect(first.statusCode).toBe(201);
    const second = await invoke(createReservation, halfBase({
      customer: { name: '半面 次郎', phone: '090-5555-6666', isMember: false },
    }));
    expect(second.statusCode).toBe(409);
    expect(second.body.error).toBe('slot_conflict');
    const snap = await db.collection('reservations').get();
    expect(snap.size).toBe(1);
  });

  it('半面をコートA〜Eへ直送すると400 plan_room_mismatch（誤案内・在庫毀損の防止）', async () => {
    for (const court of ['court_1', 'court_3', 'court_5']) {
      const r = await invoke(createReservation, halfBase({
        roomIds: [court],
        slots: [court + '|' + OPEN_WEDNESDAY + '|1800', court + '|' + OPEN_WEDNESDAY + '|1830'],
      }));
      expect(r.statusCode).toBe(400);
      expect(r.body.error).toBe('plan_room_mismatch');
    }
  });

  it('半面キャンセルで court_wall の tennis_slots が解放され、再予約できる', async () => {
    const created = await invoke(createReservation, halfBase());
    expect(created.statusCode).toBe(201);
    const internalId = created.body.internalId;
    const cancelled = await invoke(cancelReservation, {
      method: 'POST', query: {}, headers: {}, body: { id: internalId },
    });
    expect(cancelled.statusCode).toBe(200);
    expect((await db.collection('tennis_slots').doc('court_wall|' + OPEN_WEDNESDAY + '|1800').get()).exists).toBe(false);
    const again = await invoke(createReservation, halfBase({
      customer: { name: '半面 三郎', phone: '090-7777-8888', isMember: true },
    }));
    expect(again.statusCode).toBe(201);
  });
});

// ─────────────────────────────────────────────
// サウナはメールアドレス必須（2026-08-16 運営要望③・real-path）
//
// 運営は当日のご案内をメールで送る運用なので、メール無しのサウナ予約が入ると連絡が付かない。
// 画面側（index.html の requireEmail）でも止めているが、API 直叩きでも通らないことをここで担保する。
//
// ★職員入力（staff.html＝電話受付）は対象外。職員画面にメール欄が無く、電話で受けた
//   お客様はメールを持たないことがある。ここまで必須にすると運営が代理入力できなくなる。
// ─────────────────────────────────────────────
describe('createReservation — サウナのメール必須（2026-08-16 運営要望③）', () => {
  const authMock = jest.requireMock('../../src/lib/auth') as { isVerifiedStaffRequest: jest.Mock };
  const asStaff = () => authMock.isVerifiedStaffRequest.mockImplementation(async () => true);
  const asWeb = () => authMock.isVerifiedStaffRequest.mockImplementation(async () => false);
  // 他 describe は web 前提なので、この describe を出るときに必ず戻す
  afterEach(asWeb);

  const saunaBody = (over: any = {}) => ({
    method: 'POST', query: {}, headers: {},
    body: {
      planId: 'sauna_1', roomIds: ['sauna'],
      slots: fixedSlots('sauna', OPEN_WEDNESDAY, [10, 11]),
      startDate: OPEN_WEDNESDAY, endDate: OPEN_WEDNESDAY, nights: 0,
      customer: { name: 'サウナ 太郎', phone: '090-1111-2222' },
      ...over,
    },
  });

  it('公開経路：メール無しのサウナは 400 email_required_for_sauna（在庫も予約も作らない）', async () => {
    const r = await invoke(createReservation, saunaBody());
    expect(r.statusCode).toBe(400);
    expect(r.body.error).toBe('email_required_for_sauna');
    expect((await db.collection('slots').get()).size).toBe(0);
    expect((await db.collection('reservations').get()).size).toBe(0);
  });

  it('公開経路：メール有りのサウナは従来どおり 201', async () => {
    const r = await invoke(createReservation, saunaBody({
      customer: { name: 'サウナ 太郎', phone: '090-1111-2222', email: 'sauna@test.example' },
    }));
    expect(r.statusCode).toBe(201);
  });

  it('公開経路：ふたみの日（plan_sauna_futami / sauna_share）もメール無しは 400', async () => {
    await db.doc('config/special_days').set({ sauna_capacity_days: [OPEN_WEDNESDAY] });
    const r = await invoke(createReservation, saunaBody({
      planId: 'plan_sauna_futami', roomIds: ['sauna_share'],
      slots: fixedSlots('sauna_share', OPEN_WEDNESDAY, [10, 11]),
      guestCount: 4,
    }));
    expect(r.statusCode).toBe(400);
    expect(r.body.error).toBe('email_required_for_sauna');
  });

  it('職員入力（電話受付）はメール無しでも 201＝既存の受付導線を壊さない', async () => {
    asStaff();
    const req = saunaBody({ pricing: null, createdBy: 'staff' });
    req.headers = { authorization: 'Bearer staff' };
    const r = await invoke(createReservation, req);
    expect(r.statusCode).toBe(201);
  });

  it('回帰：サウナ以外はメール無しでも従来どおり 201', async () => {
    const r = await invoke(createReservation, {
      method: 'POST', query: {}, headers: {},
      body: {
        planId: 'day_27_am', roomIds: ['room_27'],
        slots: fixedSlots('room_27', OPEN_WEDNESDAY, [8, 9, 10, 11]),
        startDate: OPEN_WEDNESDAY, endDate: OPEN_WEDNESDAY, nights: 0,
        customer: { name: '山田', phone: '090-0000-0000' },
      },
    });
    expect(r.statusCode).toBe(201);
  });
});

// =====================================================================
// 2026-08-25 運営要望 ③④⑩ の real-path 検証
// =====================================================================
describe('運営要望 2026-08-25（③キャンプ8区画 / ④職員の期間制限免除 / ⑩フリガナ）', () => {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const authMod = require('../../src/lib/auth');
  const asStaff = () => (authMod.isVerifiedStaffRequest as jest.Mock).mockImplementation(async () => true);
  const asWeb = () => (authMod.isVerifiedStaffRequest as jest.Mock).mockImplementation(async () => false);
  afterEach(asWeb);

  const campBody = (sites: string[], nights: number, over: any = {}) => ({
    method: 'POST', query: {}, headers: {},
    body: {
      planId: 'camp_stay',
      roomIds: sites,
      slots: overnightSlots(sites, OPEN_WEDNESDAY, nights, CAMP_HOURS),
      startDate: OPEN_WEDNESDAY,
      endDate: addDays(OPEN_WEDNESDAY, nights),
      nights,
      customer: { name: '山田', phone: '090-0000-0000' },
      ...over,
    },
  });

  // ③ 旧上限は3区画。運営要望で全8区画まで解放した。
  it('③ キャンプ8区画1泊が成立し、8区画ぶんの slot が書かれる', async () => {
    const sites = ['camp_1','camp_2','camp_3','camp_4','camp_5','camp_6','camp_7','camp_8'];
    const r = await invoke(createReservation, campBody(sites, 1));
    expect(r.statusCode).toBe(201);
    const stored = (await db.collection('reservations').doc(r.body.internalId).get()).data() as any;
    expect(stored.roomIds).toHaveLength(8);
    // 1区画1泊 = 23 slot
    expect(stored.slots).toHaveLength(8 * 23);
    expect((await db.collection('slots').doc('camp_8|' + OPEN_WEDNESDAY + '|14').get()).exists).toBe(true);
  });

  it('③ 4区画（旧上限の外側）も成立する', async () => {
    const r = await invoke(createReservation, campBody(['camp_1','camp_2','camp_3','camp_4'], 1));
    expect(r.statusCode).toBe(201);
  });

  it('③ 7区画3泊は冪等キー付きでも成立し、キャンセルもできる（483 slot・トランザクション上限の内側）', async () => {
    const sites = ['camp_1','camp_2','camp_3','camp_4','camp_5','camp_6','camp_7'];
    const req: any = campBody(sites, 3);
    req.headers = { 'x-idempotency-key': 'biggest-camp-1' };
    const r = await invoke(createReservation, req);
    expect(r.statusCode).toBe(201);
    const stored = (await db.collection('reservations').doc(r.body.internalId).get()).data() as any;
    expect(stored.slots).toHaveLength(7 * 23 * 3);
    expect((await invoke(cancelReservation, postReq({ id: r.body.internalId }))).statusCode).toBe(200);
    expect(await countOf('slots')).toBe(0);
  });

  it('③ 8区画3泊(552 slot)は slots 上限で 400 になる（黙って壊れない）', async () => {
    const sites = ['camp_1','camp_2','camp_3','camp_4','camp_5','camp_6','camp_7','camp_8'];
    const r = await invoke(createReservation, campBody(sites, 3));
    expect(r.statusCode).toBe(400);
    expect(r.body.error).toBe('invalid_slots');
  });

  // ④ 職員だけ受付期間の上限を免除する
  const farFuture = addDays(OPEN_WEDNESDAY, 200); // 90日先の上限を超える
  const tennisFar = () => ({
    method: 'POST', query: {}, headers: { authorization: 'Bearer staff' },
    body: {
      planId: 'tennis_full', roomIds: ['court_1'],
      slots: ['court_1|' + farFuture + '|0900', 'court_1|' + farFuture + '|0930'],
      startDate: farFuture, endDate: farFuture, nights: 0,
      customer: { name: '山田', phone: '090-0000-0000' },
    },
  });

  it('④ 公開経路は90日より先を booking_too_far で拒否する', async () => {
    const r = await invoke(createReservation, tennisFar());
    expect(r.statusCode).toBe(400);
    expect(r.body.error).toBe('booking_too_far');
  });

  it('④ 職員（検証済みBearer）は90日より先でも予約できる', async () => {
    asStaff();
    const r = await invoke(createReservation, tennisFar());
    expect(r.statusCode).toBe(201);
  });

  it('④ createdBy 申告だけでは免除されない（Bearer の実検証が必要）', async () => {
    const req: any = tennisFar();
    req.body.createdBy = 'staff';
    const r = await invoke(createReservation, req);
    expect(r.statusCode).toBe(400);
    expect(r.body.error).toBe('booking_too_far');
  });

  // ⑩ フリガナ
  it('⑩ customer.kana が Firestore に保存される', async () => {
    const r = await invoke(createReservation, {
      method: 'POST', query: {}, headers: {},
      body: {
        planId: 'day_27_am', roomIds: ['room_27'],
        slots: fixedSlots('room_27', OPEN_WEDNESDAY, [8, 9, 10, 11]),
        startDate: OPEN_WEDNESDAY, endDate: OPEN_WEDNESDAY, nights: 0,
        customer: { name: '山田 太郎', kana: 'ヤマダ タロウ', phone: '090-0000-0000' },
      },
    });
    expect(r.statusCode).toBe(201);
    const stored = (await db.collection('reservations').doc(r.body.internalId).get()).data() as any;
    expect(stored.customer.kana).toBe('ヤマダ タロウ');
  });

  it('⑩ フリガナ未入力でも従来どおり予約できる', async () => {
    const r = await invoke(createReservation, {
      method: 'POST', query: {}, headers: {},
      body: {
        planId: 'day_27_am', roomIds: ['room_27'],
        slots: fixedSlots('room_27', OPEN_WEDNESDAY, [8, 9, 10, 11]),
        startDate: OPEN_WEDNESDAY, endDate: OPEN_WEDNESDAY, nights: 0,
        customer: { name: '山田 太郎', phone: '090-0000-0000' },
      },
    });
    expect(r.statusCode).toBe(201);
  });

  it('⑩ 改行入りフリガナは 400（メールヘッダ汚染の封じ込め）', async () => {
    const r = await invoke(createReservation, {
      method: 'POST', query: {}, headers: {},
      body: {
        planId: 'day_27_am', roomIds: ['room_27'],
        slots: fixedSlots('room_27', OPEN_WEDNESDAY, [8, 9, 10, 11]),
        startDate: OPEN_WEDNESDAY, endDate: OPEN_WEDNESDAY, nights: 0,
        customer: { name: '山田', kana: 'ヤマダ\nBcc: evil@example.com', phone: '090-0000-0000' },
      },
    });
    expect(r.statusCode).toBe(400);
    expect(r.body.error).toBe('invalid_customer_kana');
  });

  // ⑧ 職員の予約修正（updateReservation は既存だが画面から初めて叩く経路になる）
  it('⑧ 備考・フリガナ・入金ステータスを更新でき audit_log が残る', async () => {
    const created = await invoke(createReservation, {
      method: 'POST', query: {}, headers: {},
      body: {
        planId: 'day_27_am', roomIds: ['room_27'],
        slots: fixedSlots('room_27', OPEN_WEDNESDAY, [8, 9, 10, 11]),
        startDate: OPEN_WEDNESDAY, endDate: OPEN_WEDNESDAY, nights: 0,
        customer: { name: '山田', phone: '090-0000-0000' },
      },
    });
    expect(created.statusCode).toBe(201);
    const id = created.body.internalId;

    const r = await invoke(updateReservation, {
      method: 'POST', query: {}, headers: {},
      body: {
        id,
        note: '当日は15時到着',
        customer: { kana: 'ヤマダ', evil: 'x' },
        payment: { status: 'paid', amount: 99999 },
      },
    });
    expect(r.statusCode).toBe(200);

    const stored = (await db.collection('reservations').doc(id).get()).data() as any;
    expect(stored.note).toBe('当日は15時到着');
    expect(stored.customer.kana).toBe('ヤマダ');
    expect(stored.customer.name).toBe('山田');      // 部分送信でも既存値が残る
    expect(stored.customer.evil).toBeUndefined();   // 検証していないキーは通さない
    expect(stored.payment.status).toBe('paid');
    expect(stored.payment.amount).toBeUndefined();

    const logs = await db.collection('reservations').doc(id).collection('audit_log').get();
    expect(logs.docs.some(d => d.data().action === 'update')).toBe(true);
  });
});

// =====================================================================
// changeCampSites の書込み件数ガード（2026-08-25 要望③のレビュー指摘）
// =====================================================================
describe('changeCampSites：区画の総入れ替えでトランザクション上限を超えない', () => {
  const CAMP_H = [14,15,16,17,18,19,20,21,22,23,0,1,2,3,4,5,6,7,8,9,10,11,12];

  const createCamp = async (sites: string[], nights: number) => {
    const r = await invoke(createReservation, {
      method: 'POST', query: {}, headers: {},
      body: {
        planId: 'camp_stay', roomIds: sites,
        slots: overnightSlots(sites, OPEN_WEDNESDAY, nights, CAMP_H),
        startDate: OPEN_WEDNESDAY, endDate: addDays(OPEN_WEDNESDAY, nights), nights,
        customer: { name: '山田', phone: '090-0000-0000' },
      },
    });
    expect(r.statusCode).toBe(201);
    return r.body.internalId as string;
  };

  // ★これがレビューで見つかった穴。新規slotだけを数えるガードでは 276 ≦ 499 で通ってしまい、
  //   実際には 276削除 + 276新規 + 2 = 554 writes で Firestore が commit ごと失敗し、
  //   職員には原因の分からない internal_error が出ていた。
  it('3泊4区画 → 排他の別4区画は、理由の分かる 400 で止まる（500にしない）', async () => {
    const id = await createCamp(['camp_1','camp_2','camp_3','camp_4'], 3);
    const r = await invoke(changeCampSites, {
      method: 'POST', query: {}, headers: {},
      body: { id, newCampSites: ['camp_5','camp_6','camp_7','camp_8'] },
    });
    expect(r.statusCode).toBe(400);
    expect(r.body.error).toBe('camp_sites_too_many_slots');

    // 元の予約は1件も壊れていない
    const stored = (await db.collection('reservations').doc(id).get()).data() as any;
    expect(stored.roomIds).toEqual(['camp_1','camp_2','camp_3','camp_4']);
    expect(stored.slots).toHaveLength(4 * 23 * 3);
  });

  it('3泊4区画 → 2区画だけ付け替え（重なりあり）は通る', async () => {
    const id = await createCamp(['camp_1','camp_2','camp_3','camp_4'], 3);
    const r = await invoke(changeCampSites, {
      method: 'POST', query: {}, headers: {},
      body: { id, newCampSites: ['camp_1','camp_2','camp_5','camp_6'] },
    });
    expect(r.statusCode).toBe(200);
    const stored = (await db.collection('reservations').doc(id).get()).data() as any;
    expect(stored.roomIds.slice().sort()).toEqual(['camp_1','camp_2','camp_5','camp_6']);

    // 手放した区画の枠は0件・新しい区画は本人の持ち物・空いた区画は別の予約で取れる
    const owners = (await db.collection('slots').get()).docs.map(d => [d.id.split('|')[0], (d.data() as any).reservationId]);
    const count = (site: string) => owners.filter(([room, owner]) => room === site && owner === id).length;
    expect(['camp_1','camp_2','camp_3','camp_4','camp_5','camp_6'].map(count)).toEqual([69, 69, 0, 0, 69, 69]);
    expect(owners).toHaveLength(69 * 4);
    await createCamp(['camp_3', 'camp_4'], 3);
  });

  // 2026-12-23：区画だけ変えて請求額が元のまま残っていた（入れ替えの経路とは金額が食い違う）
  it.each([
    { from: 2, to: 4, nights: 1, before: 1580, after: 3160 },
    { from: 4, to: 1, nights: 1, before: 3160, after: 790 },
    { from: 1, to: 2, nights: 2, before: 1580, after: 3160 },
    { from: 2, to: 2, nights: 1, before: 1580, after: 1580 }, // 場所替えだけなら変わらない
  ])('請求額：$from 区画→$to 区画（$nights 泊）は $before 円→$after 円・履歴にも残る', async ({ from, to, nights, before, after }) => {
    const sites = ['camp_1','camp_2','camp_3','camp_4','camp_5','camp_6','camp_7','camp_8'];
    const id = await createCamp(sites.slice(0, from), nights);
    expect((await resDoc(id)).pricing.total).toBe(before);
    const r = await invoke(changeCampSites, postReq({ id, newCampSites: sites.slice(-to) }));
    expect(r.statusCode).toBe(200);
    const stored = await resDoc(id);
    expect(stored.pricing.total).toBe(after);
    expect(stored.payment).toEqual({ method: 'onsite', status: 'unpaid' }); // 支払いの記録は触らない
    const [log] = await auditLogs(id);
    expect(log).toMatchObject({
      action: 'change_camp_sites',
      before: { sitesCount: from, pricingTotal: before }, after: { sitesCount: to, pricingTotal: after },
    });
  });

  it('請求額：料金を入れていない予約（職員の予約追加）は、区画を増やしても空のまま', async () => {
    const id = await createCamp(['camp_1'], 1);
    await db.collection('reservations').doc(id).update({ pricing: null });
    expect((await invoke(changeCampSites, postReq({ id, newCampSites: ['camp_1', 'camp_2'] }))).statusCode).toBe(200);
    expect((await resDoc(id)).pricing).toBeNull();
    expect((await auditLogs(id))[0]).toMatchObject({ before: { pricingTotal: null }, after: { pricingTotal: null } });
  });

  it('手放す区画の枠が他の予約の持ち物なら 400 で止め、その枠を消さない', async () => {
    const id = await createCamp(['camp_1', 'camp_2'], 1);
    const camp2 = overnightSlots(['camp_2'], OPEN_WEDNESDAY, 1, CAMP_H);
    await Promise.all(camp2.map(key => db.collection('slots').doc(key).update({ reservationId: 'someone-else' })));

    const r = await invoke(changeCampSites, postReq({ id, newCampSites: ['camp_1'] }));
    expect(r.statusCode).toBe(400);
    expect(r.body.error).toBe('camp_slot_owner_mismatch');
    expect(await countOf('slots')).toBe(46);
    expect((await resDoc(id)).roomIds).toEqual(['camp_1', 'camp_2']);
  });

  // 2026-12-23：新規予約・入れ替えは休館日を断るのに、区画の変更だけは増やせていた
  it('★休館日にかかる予約は、区画を増やせない（400 closed_day）。付け替え・減らすは通る', async () => {
    const id = await createCamp(['camp_1', 'camp_2'], 2);
    const change = (newCampSites: string[]) => invoke(changeCampSites, postReq({ id, newCampSites }));
    await db.doc('config/business_calendar').set({ forceClosed: [addDays(OPEN_WEDNESDAY, 1)] }); // 2泊目

    const before = await resDoc(id);
    const grow = await change(['camp_1', 'camp_2', 'camp_3']);
    expect(grow.statusCode).toBe(400);
    expect(grow.body).toEqual({ error: 'closed_day' }); // 日付は付けない＝画面が日付だけを出してしまう
    expect(await resDoc(id)).toEqual(before);
    expect(await countOf('slots')).toBe(2 * 23 * 2);

    expect((await change(['camp_1', 'camp_4'])).statusCode).toBe(200);
    expect((await change(['camp_4'])).statusCode).toBe(200);
  });

  it('帰る日だけが休館なら、区画を増やせる（新規予約と同じ見方）', async () => {
    const id = await createCamp(['camp_1'], 1);
    await db.doc('config/business_calendar').set({ forceClosed: [addDays(OPEN_WEDNESDAY, 1)] });
    expect((await invoke(changeCampSites, postReq({ id, newCampSites: ['camp_1', 'camp_2'] }))).statusCode).toBe(200);
  });

  it('1泊なら8区画の総入れ替えでも通る（368+2 writes）', async () => {
    const id = await createCamp(['camp_1','camp_2','camp_3','camp_4'], 1);
    const r = await invoke(changeCampSites, {
      method: 'POST', query: {}, headers: {},
      body: { id, newCampSites: ['camp_5','camp_6','camp_7','camp_8'] },
    });
    expect(r.statusCode).toBe(200);
  });

  it('9区画以上は入口で 400（区画IDのホワイトリスト前に件数で弾く）', async () => {
    const id = await createCamp(['camp_1'], 1);
    const r = await invoke(changeCampSites, {
      method: 'POST', query: {}, headers: {},
      body: { id, newCampSites: ['camp_1','camp_2','camp_3','camp_4','camp_5','camp_6','camp_7','camp_8','camp_9'] },
    });
    expect(r.statusCode).toBe(400);
    expect(r.body.error).toBe('invalid_camp_sites_count');
  });

  // 2026-08-26 配信後レビューで発見：書込み件数のガードだけだと「今回は通るが出来上がる予約が
  // 552 slot」が作れ、その予約は cancelReservation が 500 writes を超えて永久にキャンセルできない。
  it('3泊3区画 → 8区画（552 slot）は、書込み件数が上限内でも 400（キャンセル不能な予約を作らない）', async () => {
    const id = await createCamp(['camp_1','camp_2','camp_3'], 3);
    const r = await invoke(changeCampSites, {
      method: 'POST', query: {}, headers: {},
      body: { id, newCampSites: ['camp_1','camp_2','camp_3','camp_4','camp_5','camp_6','camp_7','camp_8'] },
    });
    expect(r.statusCode).toBe(400);
    expect(r.body.error).toBe('camp_sites_too_many_slots');
    const stored = (await db.collection('reservations').doc(id).get()).data() as any;
    expect(stored.roomIds).toHaveLength(3);
  });

  it('3泊3区画 → 7区画（483 slot）は通り、その予約はキャンセルもできる', async () => {
    const id = await createCamp(['camp_1','camp_2','camp_3'], 3);
    const r = await invoke(changeCampSites, {
      method: 'POST', query: {}, headers: {},
      body: { id, newCampSites: ['camp_1','camp_2','camp_3','camp_4','camp_5','camp_6','camp_7'] },
    });
    expect(r.statusCode).toBe(200);
    const c = await invoke(cancelReservation, { method: 'POST', query: {}, headers: {}, body: { id } });
    expect(c.statusCode).toBe(200);
    expect(c.body.status).toBe('cancelled');
  });
});

// ============================================================================
// サウナは開始の4時間前で締め切る（2026-09-02 運営要望・西田さん）
//
// 「今14:58です。15:00予約可能になってる状況に気付きました。
//   各枠予約は4時間前まで予約可能の設定にしていただけたらと思います。」
//
// ★時刻に依存する仕様なので Date だけを固定する。タイマー（setTimeout 等）は本物のまま＝
//   Firestore クライアントの再試行を壊さない。
// ★2026-09-09 は水曜（既定定休の火曜ではない）。
// ============================================================================
describe('サウナの予約締切（開始4時間前）', () => {
  const FIXED_WEDNESDAY = '2026-09-09';
  const FAKE_TIMER_OPTS = {
    doNotFake: [
      'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval',
      'setImmediate', 'clearImmediate', 'nextTick', 'queueMicrotask',
      'performance', 'hrtime',
    ] as any,
  };

  const freezeJst = (hhmm: string) => {
    jest.useFakeTimers(FAKE_TIMER_OPTS);
    jest.setSystemTime(new Date(`${FIXED_WEDNESDAY}T${hhmm}:00+09:00`));
  };

  // ★auth モジュールは jest.mock 済み＝Authorization ヘッダを付けても職員にはならない。
  //   免除の検証は必ずこのモックを true にして行う（実際にこれで一度落ちた）。
  const authMockCutoff = jest.requireMock('../../src/lib/auth') as
    { isVerifiedStaffRequest: jest.Mock };
  const asStaffCutoff = () => authMockCutoff.isVerifiedStaffRequest.mockImplementation(async () => true);

  afterEach(() => {
    jest.useRealTimers();
    authMockCutoff.isVerifiedStaffRequest.mockImplementation(async () => false);
  });

  // C 枠 15:00-17:00（slots 15,16）。締切は 11:00。
  const saunaC = (over: any = {}) => ({
    method: 'POST', query: {}, headers: {},
    body: {
      planId: 'sauna_3', roomIds: ['sauna'],
      slots: fixedSlots('sauna', FIXED_WEDNESDAY, [15, 16]),
      startDate: FIXED_WEDNESDAY, endDate: FIXED_WEDNESDAY, nights: 0,
      customer: { name: 'サウナ 太郎', phone: '090-1111-2222', email: 'sauna@test.example' },
      ...over,
    },
  });

  it('★14:58 に 15:00 の枠 → 400 booking_too_soon（在庫も予約も作らない）', async () => {
    freezeJst('14:58');
    const r = await invoke(createReservation, saunaC());
    expect(r.statusCode).toBe(400);
    expect(r.body.error).toBe('booking_too_soon');
    expect((await db.collection('slots').get()).size).toBe(0);
    expect((await db.collection('reservations').get()).size).toBe(0);
  });

  it('ちょうど4時間前（11:00）はまだ 201 で成立する', async () => {
    freezeJst('11:00');
    const r = await invoke(createReservation, saunaC());
    expect(r.statusCode).toBe(201);
  });

  it('1分でも過ぎたら（11:01）400', async () => {
    freezeJst('11:01');
    const r = await invoke(createReservation, saunaC());
    expect(r.body.error).toBe('booking_too_soon');
  });

  it('★職員（検証済み Bearer）は締切の対象外＝電話受付を止めない', async () => {
    freezeJst('14:58');
    asStaffCutoff();
    const req: any = saunaC();
    req.headers = { authorization: 'Bearer staff' };
    const r = await invoke(createReservation, req);
    expect(r.statusCode).toBe(201);
  });

  it('★createdBy 申告だけでは免除されない（Bearer の実検証が必要）', async () => {
    freezeJst('14:58');
    const r = await invoke(createReservation, saunaC({ createdBy: 'staff' }));
    expect(r.statusCode).toBe(400);
    expect(r.body.error).toBe('booking_too_soon');
  });

  it('★D 枠は 17:30 開始＝13:30 まで可（slots の先頭 17 を開始と誤読していないこと）', async () => {
    freezeJst('13:30');
    const r = await invoke(createReservation, saunaC({
      planId: 'sauna_4', slots: fixedSlots('sauna', FIXED_WEDNESDAY, [17, 18, 19]),
    }));
    expect(r.statusCode).toBe(201);
  });

  it('サウナ以外（27畳日帰り 8:00-12:00）は締切の対象外＝当日でも従来どおり通る', async () => {
    freezeJst('09:00');
    const r = await invoke(createReservation, {
      method: 'POST', query: {}, headers: {},
      body: {
        planId: 'day_27_am', roomIds: ['room_27'],
        slots: fixedSlots('room_27', FIXED_WEDNESDAY, [8, 9, 10, 11]),
        startDate: FIXED_WEDNESDAY, endDate: FIXED_WEDNESDAY, nights: 0,
        customer: { name: '山田', phone: '090-0000-0000' },
      },
    });
    expect(r.statusCode).toBe(201);
  });

  // 2026-12-23：開きっぱなしの画面から、もう終わった当日の枠が予約できていた
  const roomAm = {
    planId: 'day_27_am', roomIds: ['room_27'], slots: fixedSlots('room_27', FIXED_WEDNESDAY, [8, 9, 10, 11]),
    startDate: FIXED_WEDNESDAY, endDate: FIXED_WEDNESDAY, nights: 0,
    customer: { name: '山田', phone: '090-0000-0000' },
  };
  const tennis9 = {
    ...roomAm, planId: 'tennis_full', roomIds: ['court_1'],
    slots: ['court_1|' + FIXED_WEDNESDAY + '|0900', 'court_1|' + FIXED_WEDNESDAY + '|0930'],
  };
  it.each([
    ['27畳の午前（〜12:00）', roomAm, '12:00', '11:59'],
    ['テニス（〜10:00）', tennis9, '10:00', '09:59'],
  ])('%s：終わった後は 400 booking_slot_ended・終わる前は従来どおり 201', async (_name, body, ended, open) => {
    freezeJst(ended);
    const r = await invoke(createReservation, postReq(body));
    expect(r.statusCode).toBe(400);
    expect(r.body.error).toBe('booking_slot_ended');
    expect(await countOf('reservations')).toBe(0);
    freezeJst(open);
    expect((await invoke(createReservation, postReq(body))).statusCode).toBe(201);
  });

  it('終わった後でも、職員（電話で受けた分の後入力）は入れられる', async () => {
    freezeJst('20:00');
    asStaffCutoff();
    expect((await invoke(createReservation, postReq(roomAm))).statusCode).toBe(201);
  });

  it('翌日の枠は当日の遅い時刻でも予約できる', async () => {
    freezeJst('23:30');
    const next = addDays(FIXED_WEDNESDAY, 1);
    const r = await invoke(createReservation, saunaC({
      slots: fixedSlots('sauna', next, [15, 16]), startDate: next, endDate: next,
    }));
    expect(r.statusCode).toBe(201);
  });
});

// ============================================================================
// ふたみの日サウナの通知メールに枠名と時間帯を出す（2026-09-23 運営要望・real-path）
//
// 「プラン：貸切サウナ（ふたみの日）」では A〜D のどの枠か読めなかった。
// お客様宛の自動返信メールと管理者宛の予約受付通知メールの両方に、同じプラン名が渡ることを固定する。
// ============================================================================
describe('createReservation — ふたみの日サウナの通知メールのプラン名（2026-09-23 運営要望）', () => {
  const mailMockFutami = jest.requireMock('../../src/lib/mail') as {
    sendConfirmationEmail: jest.Mock;
    sendStaffNotification: jest.Mock;
  };

  beforeEach(() => {
    mailMockFutami.sendConfirmationEmail.mockClear();
    mailMockFutami.sendStaffNotification.mockClear();
  });

  it('D枠の予約：自動返信と予約受付通知の両方が「貸切サウナ D（17:30-19:30）（ふたみの日）」', async () => {
    await db.doc('config/special_days').set({ sauna_capacity_days: [OPEN_WEDNESDAY] });
    const r = await invoke(createReservation, {
      method: 'POST', query: {}, headers: {},
      body: {
        planId: 'plan_sauna_futami', roomIds: ['sauna_share'],
        slots: fixedSlots('sauna_share', OPEN_WEDNESDAY, [17, 18, 19]),
        startDate: OPEN_WEDNESDAY, endDate: OPEN_WEDNESDAY, nights: 0,
        guestCount: 4,
        customer: { name: 'サウナ 太郎', phone: '090-1111-2222', email: 'sauna@test.example' },
      },
    });
    expect(r.statusCode).toBe(201);
    const expected = '貸切サウナ D（17:30-19:30）（ふたみの日）';
    expect(mailMockFutami.sendConfirmationEmail).toHaveBeenCalledTimes(1);
    expect(mailMockFutami.sendConfirmationEmail.mock.calls[0][0].planName).toBe(expected);
    expect(mailMockFutami.sendStaffNotification).toHaveBeenCalledTimes(1);
    expect(mailMockFutami.sendStaffNotification.mock.calls[0][0].planName).toBe(expected);
    expect(mailMockFutami.sendStaffNotification.mock.calls[0][1]).toBe('new');
  });
});

// ============================================================================
// サウナの利用回数（2026-12-03 運営要望・西田さん・real-path）
//
// 予約フォームで「初めて／2回目／3回目以上」を選んでもらい、予約に保存して、
// お客様宛の自動返信メールと管理者宛の予約受付通知メールの両方に出す。
// ★サーバは「無い」を弾かない（古い画面・職員の電話受付）。「おかしい値」だけ弾く。
// ============================================================================
describe('createReservation — サウナの利用回数（2026-12-03 運営要望）', () => {
  const visitMailMock = jest.requireMock('../../src/lib/mail') as {
    sendConfirmationEmail: jest.Mock;
    sendStaffNotification: jest.Mock;
  };
  const visitAuthMock = jest.requireMock('../../src/lib/auth') as { isVerifiedStaffRequest: jest.Mock };
  afterEach(() => visitAuthMock.isVerifiedStaffRequest.mockImplementation(async () => false));

  beforeEach(() => {
    visitMailMock.sendConfirmationEmail.mockClear();
    visitMailMock.sendStaffNotification.mockClear();
  });

  const visitBody = (over: any = {}) => ({
    method: 'POST', query: {}, headers: {},
    body: {
      planId: 'sauna_1', roomIds: ['sauna'],
      slots: fixedSlots('sauna', OPEN_WEDNESDAY, [10, 11]),
      startDate: OPEN_WEDNESDAY, endDate: OPEN_WEDNESDAY, nights: 0,
      guestCount: 4,
      customer: { name: 'サウナ 太郎', phone: '090-1111-2222', email: 'sauna@test.example' },
      ...over,
    },
  });
  const onlyReservation = async () => {
    const snap = await db.collection('reservations').get();
    expect(snap.size).toBe(1);
    return snap.docs[0].data() as any;
  };

  it('通常サウナ：選んだ値が予約に保存され、自動返信と予約受付通知の両方に同じ表記が渡る', async () => {
    const r = await invoke(createReservation, visitBody({ saunaVisit: 'first' }));
    expect(r.statusCode).toBe(201);
    expect((await onlyReservation()).saunaVisit).toBe('first');
    expect(visitMailMock.sendConfirmationEmail).toHaveBeenCalledTimes(1);
    expect(visitMailMock.sendConfirmationEmail.mock.calls[0][0].saunaVisitText).toBe('初めて');
    expect(visitMailMock.sendStaffNotification).toHaveBeenCalledTimes(1);
    expect(visitMailMock.sendStaffNotification.mock.calls[0][0].saunaVisitText).toBe('初めて');
  });

  it('ふたみの日サウナ（plan_sauna_futami / sauna_share）も同じ', async () => {
    await db.doc('config/special_days').set({ sauna_capacity_days: [OPEN_WEDNESDAY] });
    const r = await invoke(createReservation, visitBody({
      planId: 'plan_sauna_futami', roomIds: ['sauna_share'],
      slots: fixedSlots('sauna_share', OPEN_WEDNESDAY, [17, 18, 19]),
      saunaVisit: 'third_plus',
    }));
    expect(r.statusCode).toBe(201);
    expect((await onlyReservation()).saunaVisit).toBe('third_plus');
    expect(visitMailMock.sendConfirmationEmail.mock.calls[0][0].saunaVisitText).toBe('3回目以上');
    expect(visitMailMock.sendStaffNotification.mock.calls[0][0].saunaVisitText).toBe('3回目以上');
  });

  it('利用回数が無いサウナ予約（古い画面）は従来どおり 201＝予約にもメールにも出さない', async () => {
    const r = await invoke(createReservation, visitBody());
    expect(r.statusCode).toBe(201);
    expect('saunaVisit' in (await onlyReservation())).toBe(false);
    expect(visitMailMock.sendConfirmationEmail.mock.calls[0][0].saunaVisitText).toBeUndefined();
    expect(visitMailMock.sendStaffNotification.mock.calls[0][0].saunaVisitText).toBeUndefined();
  });

  it('決まった値以外は 400 invalid_sauna_visit（在庫も予約も作らない）', async () => {
    const r = await invoke(createReservation, visitBody({ saunaVisit: '<script>' }));
    expect(r.statusCode).toBe(400);
    expect(r.body.error).toBe('invalid_sauna_visit');
    expect((await db.collection('slots').get()).size).toBe(0);
    expect((await db.collection('reservations').get()).size).toBe(0);
  });

  it('サウナ以外の予約に付いてきた利用回数は保存しない（メールにも出さない）', async () => {
    const r = await invoke(createReservation, visitBody({
      planId: 'day_27_am', roomIds: ['room_27'],
      slots: fixedSlots('room_27', OPEN_WEDNESDAY, [8, 9, 10, 11]),
      guestCount: undefined,
      saunaVisit: 'second',
    }));
    expect(r.statusCode).toBe(201);
    expect('saunaVisit' in (await onlyReservation())).toBe(false);
    expect(visitMailMock.sendStaffNotification.mock.calls[0][0].saunaVisitText).toBeUndefined();
  });

  it('職員入力（電話受付）：聞けた時は保存され、未確認でも 201', async () => {
    visitAuthMock.isVerifiedStaffRequest.mockImplementation(async () => true);
    const withVisit = visitBody({
      customer: { name: '電話 花子', phone: '090-3333-4444' }, pricing: null, createdBy: 'staff',
      saunaVisit: 'second',
    });
    withVisit.headers = { authorization: 'Bearer staff' } as any;
    const r1 = await invoke(createReservation, withVisit);
    expect(r1.statusCode).toBe(201);
    expect((await onlyReservation()).saunaVisit).toBe('second');

    const noVisit = visitBody({
      slots: fixedSlots('sauna', OPEN_WEDNESDAY, [15, 16]), planId: 'sauna_3',
      customer: { name: '電話 次郎', phone: '090-5555-6666' }, pricing: null, createdBy: 'staff',
    });
    noVisit.headers = { authorization: 'Bearer staff' } as any;
    const r2 = await invoke(createReservation, noVisit);
    expect(r2.statusCode).toBe(201);
  });
});

// ============================================================================
// 2026-12-23 コードレビュー：再送（冪等キー）・応答の中身・保存する項目
//
// それまでキーの保存はメール送信の後だった。メールの待ち（最長で10秒台）の間に再送すると、
// 自分の枠に当たって 409「先ほど他の方が予約」になり、別の枠を取り直して2件になり得た。
// ============================================================================
const RETRY_CUSTOMER = { name: 'テスト 太郎', phone: '090-1111-2222', email: 'taro@test.example' };
const RETRY_ROUTES: [string, any][] = [
  ['通常（27畳の午前）', {
    planId: 'day_27_am', roomIds: ['room_27'], slots: fixedSlots('room_27', OPEN_WEDNESDAY, [8, 9, 10, 11]),
  }],
  ['テニス', {
    planId: 'tennis_full', roomIds: ['court_1'],
    slots: ['court_1|' + OPEN_WEDNESDAY + '|1000', 'court_1|' + OPEN_WEDNESDAY + '|1030'],
  }],
  ['ふたみの日サウナ', {
    planId: 'plan_sauna_futami', roomIds: ['sauna_share'], guestCount: 4,
    slots: fixedSlots('sauna_share', OPEN_WEDNESDAY, [10, 11]),
  }],
].map(([name, over]: any) => [name, {
  startDate: OPEN_WEDNESDAY, endDate: OPEN_WEDNESDAY, nights: 0,
  customer: RETRY_CUSTOMER, guests: { adult: 1, elementary: 0, child: 0 }, note: '', ...over,
}]);
/** ふたみの日サウナの経路に要る設定（27畳・テニスの予約には影響しない）。 */
const setFutamiDay = () => db.doc('config/special_days').set({ sauna_capacity_days: [OPEN_WEDNESDAY] });
const resetMailMocks = () => {
  mailMocks.sendConfirmationEmail.mockReset().mockImplementation(async () => 'sent');
  mailMocks.sendStaffNotification.mockReset().mockImplementation(async () => {});
};
const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

describe.each(RETRY_ROUTES)('同じ冪等キーの再送（実コード・%s）', (_name, body) => {
  beforeEach(async () => { resetMailMocks(); await setFutamiDay(); });
  afterEach(resetMailMocks);
  const KEY = 'retry-key-0001';

  it('201 → 200・同じ予約番号・予約1件・メールは送り直さない', async () => {
    const first = await invoke(createReservation, postReq(body, KEY));
    expect(first.statusCode).toBe(201);
    expect(first.body).toMatchObject({ status: 'confirmed', confirmationMail: 'sent' });
    expect(first.body.total).toBe((await resDoc(first.body.internalId)).pricing.total);

    const again = await invoke(createReservation, postReq(body, KEY));
    expect(again.statusCode).toBe(200);
    expect(again.body).toEqual({ ...first.body, replayed: true });
    expect(await countOf('reservations')).toBe(1);
    expect(mailMocks.sendConfirmationEmail).toHaveBeenCalledTimes(1);
    expect(mailMocks.sendStaffNotification).toHaveBeenCalledTimes(1);

    const stored = (await db.collection('idempotency_keys').doc(KEY).get()).data() as any;
    expect(Object.keys(stored).sort()).toEqual(['bodyHash', 'createdAt', 'expireAt', 'response']);
    expect(stored.response).toEqual(first.body);
  });

  it('★メールを送っている間の再送も 200（自分の枠に当たって 409 にしない）', async () => {
    mailMocks.sendConfirmationEmail.mockImplementation(async () => { await wait(1200); return 'sent'; });
    const pending = invoke(createReservation, postReq(body, KEY));
    while (await countOf('reservations') === 0) await wait(20); // 予約が成立した直後まで待つ
    const again = await invoke(createReservation, postReq(body, KEY));
    expect(again.statusCode).toBe(200);
    // メールの結果はまだ分からないので載せない
    expect('confirmationMail' in again.body).toBe(false);
    const first = await pending;
    expect(first.statusCode).toBe(201);
    expect(again.body.reservationId).toBe(first.body.reservationId);
    expect(mailMocks.sendConfirmationEmail).toHaveBeenCalledTimes(1);
  });

  it('同時に2つ送っても 201 と 200・同じ予約番号・予約1件・メール1回分', async () => {
    const results = await Promise.all([1, 2].map(() => invoke(createReservation, postReq(body, KEY))));
    expect(results.map(r => r.statusCode).sort()).toEqual([200, 201]);
    expect(results[0].body.reservationId).toBe(results[1].body.reservationId);
    expect(await countOf('reservations')).toBe(1);
    expect(mailMocks.sendConfirmationEmail).toHaveBeenCalledTimes(1);
  }, CONCURRENT_TIMEOUT_MS);

  it('同じキーで連絡先・備考を変えた再送：200 のまま contentDiffers。保存は最初の内容', async () => {
    const first = await invoke(createReservation, postReq(body, KEY));
    const changed = { ...body, note: '遅れます', customer: { ...RETRY_CUSTOMER, email: 'other@test.example' } };
    const again = await invoke(createReservation, postReq(changed, KEY));
    expect(again.statusCode).toBe(200);
    expect(again.body).toMatchObject({ reservationId: first.body.reservationId, replayed: true, contentDiffers: true });
    expect(await resDoc(first.body.internalId)).toMatchObject({ note: null, customer: RETRY_CUSTOMER });
    expect(mailMocks.sendConfirmationEmail).toHaveBeenCalledTimes(1);
  });

  it('予約が成立しなければ（枠の競合）キーも残らない＝空いてから同じキーで取り直せる', async () => {
    const [slotKey] = body.slots;
    const blocker = db.collection(body.planId === 'tennis_full' ? 'tennis_slots' : 'slots').doc(slotKey);
    await blocker.set({ reservationId: 'someone-else' });
    expect((await invoke(createReservation, postReq(body, KEY))).statusCode).toBe(409);
    expect(await countOf('idempotency_keys')).toBe(0);
    expect(await countOf('reservations')).toBe(0);
    await blocker.delete();
    expect((await invoke(createReservation, postReq(body, KEY))).statusCode).toBe(201);
  });

  it('★取り消した後の再送：枠が空いていれば新しい予約 201・以後の再送はその予約を返す', async () => {
    const first = await invoke(createReservation, postReq(body, KEY));
    expect((await invoke(cancelReservation, postReq({ id: first.body.internalId }))).statusCode).toBe(200);

    const again = await invoke(createReservation, postReq(body, KEY));
    expect(again.statusCode).toBe(201);
    expect(again.body.internalId).not.toBe(first.body.internalId);
    expect((await resDoc(first.body.internalId)).status).toBe('cancelled');
    expect((await resDoc(again.body.internalId)).status).toBe('confirmed');
    expect(mailMocks.sendConfirmationEmail).toHaveBeenCalledTimes(2);

    const third = await invoke(createReservation, postReq(body, KEY));
    expect(third.statusCode).toBe(200);
    expect(third.body).toEqual({ ...again.body, replayed: true });
  });

  it('★取り消した後の再送：別の人が枠を取っていれば 409（「成立しています」と答えない）', async () => {
    const first = await invoke(createReservation, postReq(body, KEY));
    await invoke(cancelReservation, postReq({ id: first.body.internalId }));
    expect((await invoke(createReservation, postReq(body))).statusCode).toBe(201);
    const again = await invoke(createReservation, postReq(body, KEY));
    expect(again.statusCode).toBe(409);
    expect(again.body.error).toBe('slot_conflict');
    expect(await countOf('reservations')).toBe(2);
  });

  it('キーが無ければ従来どおり（2通目は 409・キーは保存しない）', async () => {
    expect((await invoke(createReservation, postReq(body))).statusCode).toBe(201);
    expect((await invoke(createReservation, postReq(body))).statusCode).toBe(409);
    expect(await countOf('idempotency_keys')).toBe(0);
  });

  it('確認メールが失敗しても予約は 201 で成立し、confirmationMail:failed。再送にも同じ結果', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
    mailMocks.sendConfirmationEmail.mockImplementation(async () => { throw new Error('smtp down'); });
    const first = await invoke(createReservation, postReq(body, KEY));
    expect(first.statusCode).toBe(201);
    expect(first.body.confirmationMail).toBe('failed');
    expect((await invoke(createReservation, postReq(body, KEY))).body.confirmationMail).toBe('failed');
    expect((await resDoc(first.body.internalId)).status).toBe('confirmed');
    jest.restoreAllMocks();
  });
});

describe('createReservation の応答とログ・保存する項目（2026-12-23 レビュー）', () => {
  const [, roomBody] = RETRY_ROUTES[0];
  beforeEach(resetMailMocks);
  afterEach(() => { jest.restoreAllMocks(); resetMailMocks(); isStaffMock.mockImplementation(async () => false); });

  it('total：改ざんした申告でもサーバの金額を返す／料金を計算しない職員の予約追加は null', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
    const web = await invoke(createReservation, postReq({ ...roomBody, pricing: { total: 1 } }));
    expect(web.body.total).toBe(1790);
    isStaffMock.mockImplementation(async () => true);
    const staff = await invoke(createReservation, postReq({
      ...roomBody, planId: 'day_27_pm', slots: fixedSlots('room_27', OPEN_WEDNESDAY, [12, 13, 14, 15, 16]), pricing: null,
    }));
    expect(staff.statusCode).toBe(201);
    expect(staff.body.total).toBeNull();
  });

  it('confirmationMail：送らなかった時は skipped', async () => {
    mailMocks.sendConfirmationEmail.mockImplementation(async () => 'skipped');
    const r = await invoke(createReservation, postReq({ ...roomBody, customer: { name: '山田', phone: '090-0000-0000' } }));
    expect(r.body.confirmationMail).toBe('skipped');
  });

  it('customer は決まった項目だけ保存する（知らない項目は捨てる・今の画面の中身はそのまま残る）', async () => {
    const fromScreen = {
      ...RETRY_CUSTOMER, kana: 'テスト タロウ', zip: '799-3201', address1: '愛媛県伊予市双海町', address2: '', isMember: false,
    };
    const r = await invoke(createReservation, postReq({
      ...roomBody, customer: { ...fromScreen, blob: 'x'.repeat(10000), nested: { a: 1 } },
    }));
    expect(r.statusCode).toBe(201);
    expect((await resDoc(r.body.internalId)).customer).toEqual(fromScreen);
  });

  it('ログに氏名・電話・メールを出さない（予約と取り消し）', async () => {
    const lines: string[] = [];
    for (const m of ['log', 'warn', 'error'] as const) {
      jest.spyOn(console, m).mockImplementation((...args: any[]) => { lines.push(args.map(String).join(' ')); });
    }
    const r = await invoke(createReservation, postReq(roomBody));
    await invoke(cancelReservation, postReq({ id: r.body.internalId }));
    const all = lines.join('\n');
    expect(all).toContain('reservation.create');
    expect(all).toContain('reservation.cancel');
    for (const pii of [RETRY_CUSTOMER.name, RETRY_CUSTOMER.phone, RETRY_CUSTOMER.email]) expect(all).not.toContain(pii);
  });

  it.each([['公開', false], ['職員', true]])('昨日の日付は %s でも 400 booking_in_past（予約も枠も作らない）', async (_n, staff) => {
    isStaffMock.mockImplementation(async () => staff);
    const yesterday = addDays(new Date(Date.now() + 9 * 60 * 60 * 1000).toISOString().slice(0, 10), -1);
    const r = await invoke(createReservation, postReq({
      ...roomBody, slots: fixedSlots('room_27', yesterday, [8, 9, 10, 11]), startDate: yesterday, endDate: yesterday,
    }));
    expect(r.statusCode).toBe(400);
    expect(r.body.error).toBe('booking_in_past');
    expect(await countOf('reservations') + await countOf('slots')).toBe(0);
  });

  it.each([
    ['1名', { guestCount: 1 }], ['9名', { guestCount: 9 }], ['小数', { guestCount: 8.5 }], ['文字列', { guestCount: '4' }],
    ['未指定で adult が9', { guestCount: undefined, guests: { adult: 9, elementary: 0, child: 0 } }],
  ])('ふたみの日サウナの人数は2〜8名：%s は 400 invalid_guest_count', async (_n, over) => {
    await setFutamiDay();
    const [, futami] = RETRY_ROUTES[2];
    const r = await invoke(createReservation, postReq({ ...futami, ...over }));
    expect(r.statusCode).toBe(400);
    expect(r.body.error).toBe('invalid_guest_count');
    expect(await countOf('reservations') + await countOf('slots')).toBe(0);
    expect((await invoke(createReservation, postReq({ ...futami, guestCount: 8 }))).statusCode).toBe(201);
  });
});

describe('listReservations（職員の予約一覧）', () => {
  const list = async (query: any) => {
    const r = await invoke(listReservations, { method: 'GET', query, headers: {}, body: {} });
    expect(r.statusCode).toBe(200);
    expect(r.body.count).toBe(r.body.reservations.length);
    return r.body.reservations.map((x: any) => x.id).sort();
  };
  beforeEach(async () => {
    const at = admin.firestore.Timestamp.fromMillis(1_800_000_000_000);
    const add = (id: string, startDate: string, endDate: string, status = 'confirmed') =>
      db.collection('reservations').doc(id).set({ startDate, endDate, status, updatedAt: at });
    await Promise.all([
      add('stay3', '2027-01-06', '2027-01-09'), add('day', '2027-01-08', '2027-01-08'),
      add('gone', '2027-01-08', '2027-01-08', 'cancelled'), add('later', '2027-02-01', '2027-02-02'),
    ]);
  });

  it('date：連泊をまたぐ日でも出る（開始日 <= 日付 <= 終了日）', async () => {
    expect(await list({ date: '2027-01-08' })).toEqual(['day', 'gone', 'stay3']);
    expect(await list({ date: '2027-01-07' })).toEqual(['stay3']);
  });

  it('from・to は開始日で絞る（両端を含む）', async () => {
    expect(await list({ from: '2027-01-08', to: '2027-02-01' })).toEqual(['day', 'gone', 'later']);
  });

  it('status で絞る・条件なしは全件', async () => {
    expect(await list({ status: 'cancelled' })).toEqual(['gone']);
    expect(await list({})).toHaveLength(4);
  });

  it('応答の形：id と、画面が読む updatedAt（_seconds）が入る', async () => {
    const r = await invoke(listReservations, { method: 'GET', query: { status: 'cancelled' }, headers: {}, body: {} });
    const [item] = JSON.parse(JSON.stringify(r.body.reservations));
    expect(item).toMatchObject({ id: 'gone', startDate: '2027-01-08', updatedAt: { _seconds: 1_800_000_000 } });
  });
});
