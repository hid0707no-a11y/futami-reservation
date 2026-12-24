// 予約の入れ替え（rebookReservation）と、職員が公開画面から入れる予約の integration test（emulator）
//
// 2026-12-03 新設（運営要望・水流さん）。
//   ① 運営者は予約受付期間の制限なく予約できる（公開画面の職員モードからも）
//   ② 予約内容の変更を、キャンセルして入れ直さずにできる（日時・施設・プラン・人数）
// onRequest ハンドラ本体を実コードのまま呼ぶ（auth/cors/rateLimit/mail のみモック）。
//
// ★見るのは「在庫（slots / tennis_slots）が正しく付け替わるか」と「失敗した時に何も変わらないか」。
//   変更に失敗して元の枠だけ消える、元の枠が残って二重に埋まる、が実害になる。

process.env.FIRESTORE_EMULATOR_HOST = process.env.FIRESTORE_EMULATOR_HOST || '127.0.0.1:8080';
process.env.GCLOUD_PROJECT = 'futami-yoyaku-492607';
process.env.GOOGLE_CLOUD_PROJECT = 'futami-yoyaku-492607';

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
import { cancelReservation, updateReservation } from '../../src/handlers/reservation';
import { createReservation } from '../../src/handlers/createReservation';
import { rebookReservation } from '../../src/handlers/rebookReservation';

const db = admin.firestore();
const authMock = jest.requireMock('../../src/lib/auth') as {
  requireStaffAuth: jest.Mock; isVerifiedStaffRequest: jest.Mock;
};
const mailMock = jest.requireMock('../../src/lib/mail') as {
  sendConfirmationEmail: jest.Mock; sendStaffNotification: jest.Mock; sendCancellationEmail: jest.Mock;
};

function invoke(handler: any, req: any): Promise<{ statusCode: number; body: any }> {
  return new Promise((resolve, reject) => {
    const res: any = {
      statusCode: 200,
      headersSent: false,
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

beforeEach(async () => {
  await clearDb();
  authMock.isVerifiedStaffRequest.mockImplementation(async () => false);
  mailMock.sendConfirmationEmail.mockClear();
  mailMock.sendStaffNotification.mockClear();
  mailMock.sendCancellationEmail.mockClear();
});
afterAll(async () => { await admin.app().delete(); });

const STAY_HOURS = [16, 17, 18, 19, 20, 21, 22, 23, 0, 1, 2, 3, 4, 5, 6, 7, 8, 9];
const CAMP_HOURS = [14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12];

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
const TUE = nextWeekday(2);            // 定休日
const WED = addDays(TUE, 1);
const THU = addDays(TUE, 2);
const FRI = addDays(TUE, 3);
const SAT = addDays(TUE, 4);

const fixed = (roomId: string, date: string, hours: number[]) => hours.map(h => roomId + '|' + date + '|' + h);
function overnight(roomIds: string[], start: string, nights: number, hours: number[]): string[] {
  const checkin = hours[0];
  return roomIds.flatMap(roomId =>
    Array.from({ length: nights }, (_, n) =>
      hours.map(h => roomId + '|' + addDays(start, n + (h < checkin ? 1 : 0)) + '|' + h)).flat());
}
const tennis = (court: string, date: string, starts: string[]) =>
  starts.flatMap(s => [court + '|' + date + '|' + s, court + '|' + date + '|' + s.slice(0, 2) + '30']);

const CUSTOMER = { name: 'テスト 太郎', kana: 'テスト タロウ', phone: '090-1111-2222', email: 'taro@test.example' };
const post = (body: any, headers: any = {}) => ({ method: 'POST', query: {}, headers, body });

const saunaA = (date: string, over: any = {}) => ({
  planId: 'sauna_1', roomIds: ['sauna'], slots: fixed('sauna', date, [10, 11]),
  startDate: date, endDate: date, nights: 0, guestCount: 4, customer: CUSTOMER, ...over,
});
const saunaC = (date: string, over: any = {}) => ({
  planId: 'sauna_3', roomIds: ['sauna'], slots: fixed('sauna', date, [15, 16]),
  startDate: date, endDate: date, nights: 0, guestCount: 6, customer: CUSTOMER, ...over,
});

/** 公開経路で1件作り、内部IDと予約番号を返す。 */
async function createWeb(body: any): Promise<{ id: string; displayId: string }> {
  const r = await invoke(createReservation, post(body));
  expect(r.statusCode).toBe(201);
  return { id: r.body.internalId, displayId: r.body.reservationId };
}
const rebook = (id: string, body: any) => invoke(rebookReservation, post({ id, ...body }));
const getRes = async (id: string) => (await db.collection('reservations').doc(id).get()).data() as any;
async function slotOwners(collection: 'slots' | 'tennis_slots'): Promise<Record<string, string>> {
  const snap = await db.collection(collection).get();
  const out: Record<string, string> = {};
  snap.forEach(d => { out[d.id] = (d.data() as any).reservationId; });
  return out;
}
const ownedBy = (keys: string[], id: string) => Object.fromEntries(keys.map(k => [k, id]));

// ============================================================================
describe('rebookReservation — 日時・枠・人数をキャンセルせずに変える（運営要望②）', () => {
  it('サウナ：水曜A枠4名 → 木曜C枠6名。予約番号は同じまま、元の枠は空き、新しい枠だけが埋まる', async () => {
    const a = await createWeb(saunaA(WED));
    const before = await getRes(a.id);
    mailMock.sendConfirmationEmail.mockClear();
    mailMock.sendStaffNotification.mockClear();

    const r = await rebook(a.id, saunaC(THU));
    expect(r.statusCode).toBe(200);
    expect(r.body).toMatchObject({ reservationId: a.displayId, internalId: a.id, status: 'confirmed', changed: true });

    expect((await db.collection('reservations').get()).size).toBe(1); // 予約は増えない
    expect(await slotOwners('slots')).toEqual(ownedBy(fixed('sauna', THU, [15, 16]), a.id));
    const after = await getRes(a.id);
    expect(after).toMatchObject({
      planId: 'sauna_3', roomIds: ['sauna'], startDate: THU, endDate: THU, nights: 0,
      guestCount: 6, status: 'confirmed', displayId: a.displayId, createdBy: 'web', rebookCount: 1,
    });
    expect(after.slots).toEqual(fixed('sauna', THU, [15, 16]));
    expect(after.createdAt.toMillis()).toBe(before.createdAt.toMillis()); // 作成日時は変えない
    expect(after.payment).toEqual(before.payment);

    // お客様・運営のどちらにもメールは送らない（変更の連絡は運営が直接する）
    expect(mailMock.sendConfirmationEmail).not.toHaveBeenCalled();
    expect(mailMock.sendStaffNotification).not.toHaveBeenCalled();
    expect(mailMock.sendCancellationEmail).not.toHaveBeenCalled();

    // 履歴に「変更」が1件残る（誰が・前と後）
    const logs = await db.collection('reservations').doc(a.id).collection('audit_log').get();
    expect(logs.size).toBe(1);
    expect(logs.docs[0].data()).toMatchObject({
      action: 'rebook', actor: 'staff@test',
      before: { planId: 'sauna_1', startDate: WED, slotsCount: 2 },
      after: { planId: 'sauna_3', startDate: THU, slotsCount: 2 },
    });
  });

  it('同じ日・同じ枠のまま人数だけ変える（自分の枠は「空き」として数える）', async () => {
    const a = await createWeb(saunaA(WED));
    const r = await rebook(a.id, saunaA(WED, { guestCount: 7 }));
    expect(r.statusCode).toBe(200);
    expect((await getRes(a.id)).guestCount).toBe(7);
    expect(await slotOwners('slots')).toEqual(ownedBy(fixed('sauna', WED, [10, 11]), a.id));
  });

  it('宿泊：2泊を1日うしろへずらす（重なる1泊ぶんの枠を持ったまま付け替わる）', async () => {
    const stay = (start: string) => ({
      planId: 'stay_27', roomIds: ['room_27'], nights: 2,
      slots: overnight(['room_27'], start, 2, STAY_HOURS),
      startDate: start, endDate: addDays(start, 2),
      customer: { ...CUSTOMER, zip: '799-3201', address1: '愛媛県伊予市双海町', address2: '1-1' },
      guests: { adult: 3, elementary: 1, child: 0 },
    });
    const a = await createWeb(stay(WED));
    const r = await rebook(a.id, stay(THU));
    expect(r.statusCode).toBe(200);
    const want = overnight(['room_27'], THU, 2, STAY_HOURS);
    expect(await slotOwners('slots')).toEqual(ownedBy(want, a.id));
    expect(await getRes(a.id)).toMatchObject({ startDate: THU, endDate: SAT, nights: 2 });
  });

  it('他の予約が入っている枠へは動かせない（409）。元の予約は1文字も変わらない', async () => {
    const a = await createWeb(saunaA(WED));
    const other = await createWeb(saunaC(THU, { customer: { ...CUSTOMER, name: '別の 花子' } }));
    const beforeDoc = await getRes(a.id);
    const beforeSlots = await slotOwners('slots');

    const r = await rebook(a.id, saunaC(THU));
    expect(r.statusCode).toBe(409);
    expect(r.body.error).toBe('slot_conflict');
    expect(await slotOwners('slots')).toEqual(beforeSlots);
    expect(await getRes(a.id)).toEqual(beforeDoc);
    expect((await getRes(other.id)).status).toBe('confirmed');
  });

  it('通常サウナ ⇄ ふたみの日サウナ：フラグ・施設・人数の持ち方ごと入れ替わる', async () => {
    await db.doc('config/special_days').set({ sauna_capacity_days: [THU] });
    const a = await createWeb(saunaA(WED));

    // 通常の水曜A → ふたみの日（木曜）のD枠
    const toFutami = await rebook(a.id, {
      planId: 'plan_sauna_futami', roomIds: ['sauna_share'],
      slots: fixed('sauna_share', THU, [17, 18, 19]),
      startDate: THU, endDate: THU, nights: 0, guestCount: 5, customer: CUSTOMER,
    });
    expect(toFutami.statusCode).toBe(200);
    expect(await getRes(a.id)).toMatchObject({
      planId: 'plan_sauna_futami', roomIds: ['sauna_share'], isFutamiDay: true, guestCount: 5,
    });
    expect(await slotOwners('slots')).toEqual(ownedBy(fixed('sauna_share', THU, [17, 18, 19]), a.id));

    // ふたみの日に通常サウナのまま動かそうとすると、新規予約と同じ理由で止まる
    const wrong = await rebook(a.id, saunaA(THU));
    expect(wrong.statusCode).toBe(400);
    expect(wrong.body.error).toBe('futami_day_requires_shared_sauna');

    // ふたみの日 → 通常の金曜C枠。ふたみの日の印は消える
    const back = await rebook(a.id, saunaC(FRI));
    expect(back.statusCode).toBe(200);
    const doc = await getRes(a.id);
    expect(doc).toMatchObject({ planId: 'sauna_3', roomIds: ['sauna'], guestCount: 6 });
    expect('isFutamiDay' in doc).toBe(false);
    expect(await slotOwners('slots')).toEqual(ownedBy(fixed('sauna', FRI, [15, 16]), a.id));
  });

  it('通常サウナの移動先に、同じ時間のふたみ共有枠（sauna_share）があれば 409', async () => {
    const a = await createWeb(saunaA(WED));
    await db.collection('slots').doc('sauna_share|' + THU + '|10').set({ reservationId: 'someone-else' });
    const r = await rebook(a.id, saunaA(THU));
    expect(r.statusCode).toBe(409);
    expect(await getRes(a.id)).toMatchObject({ startDate: WED });
  });

  it('テニス → 別の時間 → 日帰りの部屋：在庫の置き場（tennis_slots ⇄ slots）ごと付け替わる', async () => {
    const t = (date: string, starts: string[]) => ({
      planId: 'tennis_full', roomIds: ['court_2'], slots: tennis('court_2', date, starts),
      startDate: date, endDate: date, nights: 0, customer: CUSTOMER,
    });
    const a = await createWeb(t(WED, ['0900', '1000']));
    expect(Object.keys(await slotOwners('tennis_slots')).length).toBe(4);

    const moved = await rebook(a.id, t(THU, ['1300']));
    expect(moved.statusCode).toBe(200);
    expect(await slotOwners('tennis_slots')).toEqual(ownedBy(tennis('court_2', THU, ['1300']), a.id));
    expect((await getRes(a.id)).isTennis).toBe(true);

    const toRoom = await rebook(a.id, {
      planId: 'day_27_am', roomIds: ['room_27'], slots: fixed('room_27', FRI, [8, 9, 10, 11]),
      startDate: FRI, endDate: FRI, nights: 0, customer: CUSTOMER,
    });
    expect(toRoom.statusCode).toBe(200);
    expect(await slotOwners('tennis_slots')).toEqual({});
    expect(await slotOwners('slots')).toEqual(ownedBy(fixed('room_27', FRI, [8, 9, 10, 11]), a.id));
    const doc = await getRes(a.id);
    expect(doc.planId).toBe('day_27_am');
    expect('isTennis' in doc).toBe(false);
  });

  it('キャンプ：2区画1泊 → 別の日の3区画2泊。区画数（guestCount）も連動する', async () => {
    const camp = (sites: string[], start: string, nights: number) => ({
      planId: 'camp_stay', roomIds: sites, nights,
      slots: overnight(sites, start, nights, CAMP_HOURS),
      startDate: start, endDate: addDays(start, nights),
      customer: { ...CUSTOMER, zip: '799-3201', address1: '愛媛県伊予市双海町', address2: '1-1' },
    });
    const a = await createWeb(camp(['camp_1', 'camp_2'], WED, 1));
    const r = await rebook(a.id, camp(['camp_3', 'camp_4', 'camp_5'], THU, 2));
    expect(r.statusCode).toBe(200);
    expect(r.body).toMatchObject({ isCamp: true, sites: 3 });
    expect(await getRes(a.id)).toMatchObject({ isCamp: true, guestCount: 3, nights: 2, startDate: THU });
    expect(await slotOwners('slots')).toEqual(
      ownedBy(overnight(['camp_3', 'camp_4', 'camp_5'], THU, 2, CAMP_HOURS), a.id));
  });

  it('変更したあとの予約は、ふつうにキャンセルできる（枠が全部空く）', async () => {
    const a = await createWeb(saunaA(WED));
    expect((await rebook(a.id, saunaC(THU))).statusCode).toBe(200);
    const c = await invoke(cancelReservation, post({ id: a.id }));
    expect(c.statusCode).toBe(200);
    expect(await slotOwners('slots')).toEqual({});
    expect((await getRes(a.id)).status).toBe('cancelled');
  });
});

// ============================================================================
describe('rebookReservation — 止める場面（何も変えずに理由を返す）', () => {
  it('予約IDが無い 400 ／ 存在しない予約 404', async () => {
    expect((await invoke(rebookReservation, post(saunaA(WED)))).body.error).toBe('id_required');
    const r = await rebook('nope', saunaA(WED));
    expect(r.statusCode).toBe(404);
  });

  it('キャンセル済みの予約は変更できない（400 invalid_status）', async () => {
    const a = await createWeb(saunaA(WED));
    await invoke(cancelReservation, post({ id: a.id }));
    const r = await rebook(a.id, saunaC(THU));
    expect(r.statusCode).toBe(400);
    expect(r.body.error).toBe('invalid_status');
    expect(await slotOwners('slots')).toEqual({});
  });

  it('定休日（火曜）へは動かせない（400 closed_day）。元の枠はそのまま', async () => {
    const a = await createWeb(saunaA(WED));
    const r = await rebook(a.id, saunaA(TUE));
    expect(r.statusCode).toBe(400);
    expect(r.body.error).toBe('closed_day');
    expect(await slotOwners('slots')).toEqual(ownedBy(fixed('sauna', WED, [10, 11]), a.id));
  });

  it('過去の日付へは動かせない（職員でも booking_in_past）', async () => {
    const a = await createWeb(saunaA(WED));
    const r = await rebook(a.id, saunaA('2020-01-08'));
    expect(r.statusCode).toBe(400);
    expect(r.body.error).toBe('booking_in_past');
  });

  it('プランと枠が食い違う内容は、新規予約と同じ検証で弾く', async () => {
    const a = await createWeb(saunaA(WED));
    const r = await rebook(a.id, saunaA(THU, { slots: fixed('sauna', THU, [10, 11, 12]) }));
    expect(r.statusCode).toBe(400);
    expect(r.body.error).toBe('plan_slot_mismatch');
  });

  it('元の枠の持ち主が別の予約になっていたら中止する（黙って枠を残さない）', async () => {
    const a = await createWeb(saunaA(WED));
    await db.collection('slots').doc('sauna|' + WED + '|10').update({ reservationId: 'someone-else' });
    const before = await slotOwners('slots');
    const r = await rebook(a.id, saunaC(THU));
    expect(r.statusCode).toBe(400);
    expect(r.body.error).toBe('rebook_slot_owner_mismatch');
    expect(await slotOwners('slots')).toEqual(before);
    expect(await getRes(a.id)).toMatchObject({ startDate: WED, planId: 'sauna_1' });
  });

  it('一度に付け替える枠が多すぎる時は、理由の分かる 400（change_too_large）', async () => {
    const sites = ['camp_1', 'camp_2', 'camp_3', 'camp_4', 'camp_5', 'camp_6', 'camp_7', 'camp_8'];
    const camp = (start: string) => ({
      planId: 'camp_stay', roomIds: sites, nights: 2,
      slots: overnight(sites, start, 2, CAMP_HOURS),
      startDate: start, endDate: addDays(start, 2),
      customer: { ...CUSTOMER, zip: '799-3201', address1: '愛媛県伊予市双海町', address2: '1-1' },
    });
    const a = await createWeb(camp(WED));          // 368 slot
    const far = addDays(WED, 14);                  // まったく重ならない2週間後（368 削除＋368 新規＞500）
    const r = await rebook(a.id, camp(far));
    expect(r.statusCode).toBe(400);
    expect(r.body.error).toBe('change_too_large');
    expect(Object.keys(await slotOwners('slots')).length).toBe(368);
    expect(await getRes(a.id)).toMatchObject({ startDate: WED });

    // 1日ずらすだけなら重なりが大きいので通る（184 削除＋184 新規）
    const near = await rebook(a.id, camp(THU));
    expect(near.statusCode).toBe(200);
    expect(await slotOwners('slots')).toEqual(ownedBy(overnight(sites, THU, 2, CAMP_HOURS), a.id));
  });
});

// ============================================================================
describe('運営要望①：運営者は予約受付期間の制限なく予約・変更できる', () => {
  /** 公開画面の上限（サウナ等は90日）を超える、定休日でない日。 */
  const FAR = (() => { let d = addDays(WED, 196); return d; })(); // 28週後の水曜

  it('変更：90日より先の日付へ動かせる', async () => {
    const a = await createWeb(saunaA(WED));
    const r = await rebook(a.id, saunaA(FAR));
    expect(r.statusCode).toBe(200);
    expect((await getRes(a.id)).startDate).toBe(FAR);
  });

  it('新規：職員が公開画面（職員モード）から入れると、期間の上限なし＋料金は公開経路と同じ計算', async () => {
    authMock.isVerifiedStaffRequest.mockImplementation(async () => true);
    const r = await invoke(createReservation, post(
      saunaA(FAR, { viaPublicForm: true, customer: { ...CUSTOMER, isMember: false } }),
      { authorization: 'Bearer staff' }));
    expect(r.statusCode).toBe(201);
    const doc = await getRes(r.body.internalId);
    expect(doc).toMatchObject({ createdBy: 'staff', enteredVia: 'public_form', startDate: FAR });
    expect(doc.pricing).not.toBeNull();
    expect(doc.pricing.total).toBeGreaterThan(0);
  });

  it('新規：職員画面の予約追加（従来の経路）は今までどおり＝期間の上限なし・料金は空のまま', async () => {
    authMock.isVerifiedStaffRequest.mockImplementation(async () => true);
    const r = await invoke(createReservation, post(
      saunaA(FAR, { pricing: null, createdBy: 'staff' }), { authorization: 'Bearer staff' }));
    expect(r.statusCode).toBe(201);
    const doc = await getRes(r.body.internalId);
    expect(doc.createdBy).toBe('staff');
    expect(doc.pricing).toBeNull();
    expect('enteredVia' in doc).toBe(false);
  });

  it('お客様（公開経路）は現状のまま：viaPublicForm を付けても 90日より先は booking_too_far', async () => {
    const r = await invoke(createReservation, post(saunaA(FAR, { viaPublicForm: true, createdBy: 'staff' })));
    expect(r.statusCode).toBe(400);
    expect(r.body.error).toBe('booking_too_far');
    expect((await db.collection('reservations').get()).size).toBe(0);
  });
});

// ============================================================================
describe('rebookReservation — 料金と利用回数の持ち越し', () => {
  it('公開画面の職員モードから変更した時は料金を計算し直す／それ以外の入力では空にする', async () => {
    const a = await createWeb(saunaA(WED));
    expect((await getRes(a.id)).pricing.total).toBeGreaterThan(0);

    const viaForm = await rebook(a.id, saunaC(THU, { viaPublicForm: true }));
    expect(viaForm.statusCode).toBe(200);
    expect((await getRes(a.id)).pricing.total).toBeGreaterThan(0);

    const plain = await rebook(a.id, saunaA(FRI));
    expect(plain.statusCode).toBe(200);
    expect((await getRes(a.id)).pricing).toBeNull();
  });

  it('利用回数：サウナのまま変えれば保存され、サウナ以外へ変えれば消える', async () => {
    const a = await createWeb(saunaA(WED, { saunaVisit: 'first' }));
    await rebook(a.id, saunaC(THU, { saunaVisit: 'second' }));
    expect((await getRes(a.id)).saunaVisit).toBe('second');

    await rebook(a.id, {
      planId: 'day_27_am', roomIds: ['room_27'], slots: fixed('room_27', FRI, [8, 9, 10, 11]),
      startDate: FRI, endDate: FRI, nights: 0, customer: CUSTOMER, saunaVisit: 'second',
    });
    const doc = await getRes(a.id);
    expect('saunaVisit' in doc).toBe(false);
    expect('guestCount' in doc).toBe(false);
  });
});

// ============================================================================
// 2026-12-03 レビュー指摘：職員モードで入れた予約は、人数の持ち方が公開経路と同じ。
// createdBy='staff' のままキャンセルメールを組むと、作成時に無かった「人数：1名」が出る。
// ============================================================================
describe('職員モードで入れた・入れ替えた予約のキャンセルメール（人数表記が作成時と同じ）', () => {
  const dayRoom = (date: string, over: any = {}) => ({
    planId: 'day_27_am', roomIds: ['room_27'], slots: fixed('room_27', date, [8, 9, 10, 11]),
    startDate: date, endDate: date, nights: 0, customer: CUSTOMER,
    guests: { adult: 1, elementary: 0, child: 0 }, // 公開画面は入力欄の無いプランでも adult=1 を送る
    ...over,
  });

  it('新規（職員モード）：作成メールにもキャンセルメールにも「人数：1名」を出さない', async () => {
    authMock.isVerifiedStaffRequest.mockImplementation(async () => true);
    const r = await invoke(createReservation, post(dayRoom(WED, { viaPublicForm: true }), { authorization: 'Bearer staff' }));
    expect(r.statusCode).toBe(201);
    expect(mailMock.sendStaffNotification.mock.calls[0][0].partyText).toBeUndefined();

    const c = await invoke(cancelReservation, post({ id: r.body.internalId }));
    expect(c.statusCode).toBe(200);
    expect(mailMock.sendCancellationEmail.mock.calls[0][0].partyText).toBeUndefined();
  });

  it('従来の職員画面の予約追加（合計人数を入れる経路）は今までどおり「人数：3名」', async () => {
    authMock.isVerifiedStaffRequest.mockImplementation(async () => true);
    const r = await invoke(createReservation, post(
      dayRoom(WED, { guests: { adult: 3, elementary: 0, child: 0 }, pricing: null, createdBy: 'staff' }),
      { authorization: 'Bearer staff' }));
    expect(r.statusCode).toBe(201);
    const c = await invoke(cancelReservation, post({ id: r.body.internalId }));
    expect(c.statusCode).toBe(200);
    expect(mailMock.sendCancellationEmail.mock.calls[0][0].partyText).toBe('人数：3名');
  });

  it('入れ替え：職員画面の予約追加で入れた予約を職員モードで変更すると、以後は公開経路と同じ見方になる', async () => {
    authMock.isVerifiedStaffRequest.mockImplementation(async () => true);
    const r = await invoke(createReservation, post(
      dayRoom(WED, { guests: { adult: 3, elementary: 0, child: 0 }, pricing: null, createdBy: 'staff' }),
      { authorization: 'Bearer staff' }));
    const id = r.body.internalId;
    expect((await rebook(id, dayRoom(THU, { viaPublicForm: true }))).statusCode).toBe(200);
    expect(await getRes(id)).toMatchObject({ createdBy: 'staff', enteredVia: 'public_form' });

    const c = await invoke(cancelReservation, post({ id }));
    expect(c.statusCode).toBe(200);
    expect(mailMock.sendCancellationEmail.mock.calls[0][0].partyText).toBeUndefined();
  });

  it('入れ替え：職員モード以外の入力で変更した時は印を消す', async () => {
    authMock.isVerifiedStaffRequest.mockImplementation(async () => true);
    const r = await invoke(createReservation, post(dayRoom(WED, { viaPublicForm: true }), { authorization: 'Bearer staff' }));
    const id = r.body.internalId;
    expect((await rebook(id, dayRoom(THU))).statusCode).toBe(200);
    expect('enteredVia' in (await getRes(id))).toBe(false);
  });
});

// ============================================================================
// 2026-12-23 コードレビュー
// ============================================================================
const ADDRESSED = { ...CUSTOMER, zip: '799-3201', address1: '愛媛県伊予市双海町', address2: '1-1' };
const lodgeDayB = (room: string, date: string, hours: number[], over: any = {}) => ({
  planId: 'lodge_day', roomIds: [room], inventoryVersion: 2, slots: fixed(room, date, hours),
  startDate: date, endDate: date, nights: 0, customer: CUSTOMER, ...over,
});
const lodgeStayB = (room: string, start: string, nights: number) => ({
  planId: 'lodge_stay', roomIds: [room], nights, slots: overnight([room], start, nights, STAY_HOURS),
  startDate: start, endDate: addDays(start, nights), customer: ADDRESSED,
});
const stay27 = (start: string, over: any = {}) => ({
  planId: 'stay_27', roomIds: ['room_27'], nights: 1, slots: overnight(['room_27'], start, 1, STAY_HOURS),
  startDate: start, endDate: addDays(start, 1), customer: ADDRESSED, ...over,
});
const rebookLog = async (id: string) =>
  (await db.collection('reservations').doc(id).collection('audit_log').get()).docs.map(d => d.data() as any)[0];

describe('rebookReservation — ロッジの連泊の中日（新規予約と同じ判定）', () => {
  it('★中日に13時だけの日帰りがある部屋へ、2泊を動かすと 409', async () => {
    await createWeb(lodgeDayB('lodge_a', THU, [13]));
    const a = await createWeb(lodgeStayB('lodge_b', WED, 2));
    const r = await rebook(a.id, lodgeStayB('lodge_a', WED, 2));
    expect(r.statusCode).toBe(409);
    expect(r.body.conflicts).toEqual(['lodge_a|' + THU + '|13']);
    expect((await getRes(a.id)).roomIds).toEqual(['lodge_b']);
  });

  it('日帰りを他人の連泊の中日へ動かすと 409・入れ替わり日へなら成立する', async () => {
    await createWeb(lodgeStayB('lodge_a', WED, 2));   // 中日＝木曜・金曜の朝に発つ
    await createWeb(lodgeStayB('lodge_a', FRI, 1));   // 金曜の夕に別の客が来る
    const a = await createWeb(lodgeDayB('lodge_b', WED, [11]));
    expect((await rebook(a.id, lodgeDayB('lodge_a', THU, [11]))).statusCode).toBe(409);
    expect((await rebook(a.id, lodgeDayB('lodge_a', FRI, [11]))).statusCode).toBe(200);
  });
});

describe('rebookReservation — 人数・お客様情報・履歴・金額', () => {
  it('★人数の入力欄が無いプラン（ロッジ日帰り）は、時間だけ変えても元の人数が残る', async () => {
    const a = await createWeb(lodgeDayB('lodge_a', WED, [10], { guests: { adult: 5, elementary: 0, child: 0 } }));
    // 画面は入力欄が無いプランでも既定値の1名を必ず送ってくる
    const r = await rebook(a.id, lodgeDayB('lodge_a', WED, [14], {
      guests: { adult: 1, elementary: 0, child: 0 }, viaPublicForm: true,
    }));
    expect(r.statusCode).toBe(200);
    expect((await getRes(a.id)).guests).toEqual({ adult: 5, elementary: 0, child: 0 });
  });

  it('宿泊は画面で入れた人数が入る／元の人数が無ければ画面の値', async () => {
    const a = await createWeb(stay27(WED, { guests: { adult: 4, elementary: 0, child: 0 } }));
    await rebook(a.id, stay27(THU, { guests: { adult: 2, elementary: 1, child: 0 }, viaPublicForm: true }));
    expect((await getRes(a.id)).guests).toEqual({ adult: 2, elementary: 1, child: 0 });

    const b = await createWeb(lodgeDayB('lodge_a', WED, [10]));
    await rebook(b.id, lodgeDayB('lodge_a', WED, [11], { guests: { adult: 1, elementary: 0, child: 0 } }));
    expect((await getRes(b.id)).guests).toEqual({ adult: 1, elementary: 0, child: 0 });
  });

  it('★変更履歴に、人数・お客様情報・備考・金額の前と後が残る（無い値は null）', async () => {
    const a = await createWeb(stay27(WED, { guests: { adult: 4, elementary: 0, child: 0 }, note: '前の備考' }));
    const r = await rebook(a.id, stay27(WED, {
      guests: { adult: 2, elementary: 0, child: 0 }, viaPublicForm: true, note: '',
      customer: { ...ADDRESSED, phone: '090-3333-4444' },
    }));
    expect(r.statusCode).toBe(200);
    const log = await rebookLog(a.id);
    expect(log.before).toMatchObject({
      guests: { adult: 4 }, customer: { phone: '090-1111-2222' }, note: '前の備考', guestCount: null, saunaVisit: null,
    });
    expect(log.after).toMatchObject({
      guests: { adult: 2 }, customer: { phone: '090-3333-4444' }, note: null, guestCount: null, saunaVisit: null,
    });
    expect(log.before.pricingTotal).toBeGreaterThan(log.after.pricingTotal);
    expect(log.after.pricingTotal).toBe((await getRes(a.id)).pricing.total);
    expect(r.body.total).toBe(log.after.pricingTotal);
  });

  it('customer は決まった項目だけ保存し、Cloud Logging には氏名・電話を流さない', async () => {
    const a = await createWeb(saunaA(WED));
    const lines: string[] = [];
    const spy = jest.spyOn(console, 'log').mockImplementation((...args: any[]) => { lines.push(args.map(String).join(' ')); });
    const r = await rebook(a.id, saunaC(THU, { customer: { ...CUSTOMER, evil: 'x', isMember: false } }));
    spy.mockRestore();
    expect(r.statusCode).toBe(200);
    expect(r.body.total).toBeNull(); // 区分の分からない入力では料金を計算しない
    expect((await getRes(a.id)).customer).toEqual({ ...CUSTOMER, isMember: false });
    expect(lines.join('\n')).toContain('reservation.rebook');
    expect(lines.join('\n')).not.toContain(CUSTOMER.name);
    expect(lines.join('\n')).not.toContain(CUSTOMER.phone);
  });

  it('申告額とサーバ計算が食い違えば、新規予約と同じ pricing.mismatch のログが1件出る', async () => {
    const a = await createWeb(saunaA(WED));
    const spy = jest.spyOn(console, 'error').mockImplementation(() => {});
    const r = await rebook(a.id, saunaC(THU, { viaPublicForm: true, pricing: { total: 9999 } }));
    const logs = spy.mock.calls.map(c => String(c[0])).filter(l => l.includes('pricing.mismatch'));
    spy.mockRestore();
    expect(logs).toHaveLength(1);
    expect(JSON.parse(logs[0])).toMatchObject({ severity: 'WARNING', claimedTotal: 9999, computedTotal: r.body.total });
    expect((await getRes(a.id)).pricingMismatch.claimedTotal).toBe(9999);
  });
});

// 変更画面を開いている間に直したお客様情報が、入れ替えの確定で古い値に戻っていた。
// 戻った先が訂正前のメールアドレスだと、キャンセルメールが別の人に届く。
describe('rebookReservation — 開いた後に変わった予約は上書きしない（baseUpdatedAt）', () => {
  /** 画面が持つ控え＝listReservations の応答（JSON）の updatedAt そのまま。 */
  const openedAt = async (id: string) => JSON.parse(JSON.stringify((await getRes(id)).updatedAt));
  const fixEmail = (id: string) =>
    invoke(updateReservation, post({ id, customer: { email: 'right@test.example' } }));

  it('★開いた後にメールを直していたら 400 reservation_changed。予約も枠も履歴も変わらない', async () => {
    const a = await createWeb(saunaA(WED));
    const baseUpdatedAt = await openedAt(a.id);
    expect((await fixEmail(a.id)).statusCode).toBe(200);
    const before = await getRes(a.id);

    const r = await rebook(a.id, saunaC(THU, { baseUpdatedAt }));
    expect(r.statusCode).toBe(400);
    expect(r.body).toEqual({ error: 'reservation_changed' });
    expect(await getRes(a.id)).toEqual(before);
    expect(before.customer.email).toBe('right@test.example');
    expect(await slotOwners('slots')).toEqual(ownedBy(fixed('sauna', WED, [10, 11]), a.id));
    const logs = await db.collection('reservations').doc(a.id).collection('audit_log').get();
    expect(logs.docs.map(d => d.data().action)).toEqual(['update']);
  });

  it('開き直した控えなら 200。続けてもう一度変える時は、また新しい控えが要る', async () => {
    const a = await createWeb(saunaA(WED));
    await fixEmail(a.id);
    const baseUpdatedAt = await openedAt(a.id);
    expect((await rebook(a.id, saunaC(THU, { baseUpdatedAt }))).statusCode).toBe(200);
    expect((await getRes(a.id)).baseUpdatedAt).toBeUndefined(); // 照合用の項目は保存しない
    expect((await rebook(a.id, saunaA(FRI, { baseUpdatedAt }))).body.error).toBe('reservation_changed');
    expect((await rebook(a.id, saunaA(FRI, { baseUpdatedAt: await openedAt(a.id) }))).statusCode).toBe(200);
  });

  // 保存の返事だけが届かなかった時。1回目の内容は保存されているので、2回目は何も変えない。
  it('同じ変更を同じ控えで送り直すと 400。1回目の内容と履歴がそのまま残る', async () => {
    const a = await createWeb(saunaA(WED));
    const body = saunaC(THU, { baseUpdatedAt: await openedAt(a.id) });
    expect((await rebook(a.id, body)).statusCode).toBe(200);
    const saved = await getRes(a.id);
    const again = await rebook(a.id, body);
    expect(again.statusCode).toBe(400);
    expect(again.body).toEqual({ error: 'reservation_changed' });
    expect(await getRes(a.id)).toEqual(saved);
    expect((await db.collection('reservations').doc(a.id).collection('audit_log').get()).size).toBe(1);
  });

  it.each([['項目なし', undefined], ['null', null]])('古い画面（%s）は従来どおり 200', async (_n, baseUpdatedAt) => {
    const a = await createWeb(saunaA(WED));
    await fixEmail(a.id);
    expect((await rebook(a.id, saunaC(THU, { baseUpdatedAt }))).statusCode).toBe(200);
  });

  it.each([['空のオブジェクト', {}], ['文字列', '2027-01-01']])('形のおかしい控え（%s）は上書きしない側に倒す', async (_n, baseUpdatedAt) => {
    const a = await createWeb(saunaA(WED));
    expect((await rebook(a.id, saunaC(THU, { baseUpdatedAt }))).body.error).toBe('reservation_changed');
    await db.collection('reservations').doc(a.id).update({ updatedAt: admin.firestore.FieldValue.delete() });
    expect((await rebook(a.id, saunaC(THU, { baseUpdatedAt }))).body.error).toBe('reservation_changed');
  });

  it('取り消された予約は、控えが古くても従来どおり invalid_status', async () => {
    const a = await createWeb(saunaA(WED));
    const baseUpdatedAt = await openedAt(a.id);
    await invoke(cancelReservation, post({ id: a.id }));
    expect((await rebook(a.id, saunaC(THU, { baseUpdatedAt }))).body.error).toBe('invalid_status');
  });
});

describe('rebookReservation — 止める場面（2026-12-23 追加）', () => {
  it('枠の記録（slots）が無い予約は 400。元の枠はそのまま', async () => {
    const a = await createWeb(saunaA(WED));
    await db.collection('reservations').doc(a.id).update({ slots: admin.firestore.FieldValue.delete() });
    const r = await rebook(a.id, saunaA(THU));
    expect(r.statusCode).toBe(400);
    expect(r.body.error).toBe('rebook_not_supported');
    expect(await slotOwners('slots')).toEqual(ownedBy(fixed('sauna', WED, [10, 11]), a.id));
  });

  it.each([
    ['1名', { guestCount: 1 }], ['9名', { guestCount: 9 }], ['小数', { guestCount: 8.5 }], ['文字列', { guestCount: '4' }],
    ['未指定で adult が9', { guestCount: undefined, guests: { adult: 9, elementary: 0, child: 0 } }],
  ])('ふたみの日サウナの人数は2〜8名：%s は 400・何も変わらない', async (_n, over) => {
    await db.doc('config/special_days').set({ sauna_capacity_days: [THU] });
    const a = await createWeb(saunaA(WED));
    const r = await rebook(a.id, {
      planId: 'plan_sauna_futami', roomIds: ['sauna_share'], slots: fixed('sauna_share', THU, [17, 18, 19]),
      startDate: THU, endDate: THU, nights: 0, customer: CUSTOMER, ...over,
    });
    expect(r.statusCode).toBe(400);
    expect(r.body.error).toBe('invalid_guest_count');
    expect(await slotOwners('slots')).toEqual(ownedBy(fixed('sauna', WED, [10, 11]), a.id));
  });
});
