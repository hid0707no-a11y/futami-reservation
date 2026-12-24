// 冪等性キー管理のユニットテスト（mock Firestore）
// 2026-05-05 新設（/gfu Phase A-2 拡張）
// 2026-12-23：キーの保存が予約のトランザクションの中へ移り、中身のハッシュで「違う内容の再送」を見分ける。
//   予約と一緒に保存される・同時送信でも1件、の確認は integration（reservationHandlers）側。

import {
  appendConfirmationMail,
  checkIdempotency,
  idempotencyKeyOf,
  idempotencyTicket,
  readReplayInTx,
  reservationBodyHash,
  writeKeyInTx,
} from '../src/lib/idempotency';

// 軽量 Firestore モック
function makeMockDb(initialData: Record<string, any> = {}) {
  const store: Record<string, any> = { ...initialData };
  const snapOf = (path: string) => ({ exists: store[path] !== undefined, data: () => store[path] });
  const db: any = {
    collection: jest.fn((collName: string) => ({
      doc: jest.fn((id: string) => ({
        path: `${collName}/${id}`,
        get: jest.fn(async () => snapOf(`${collName}/${id}`)),
      })),
    })),
    runTransaction: jest.fn(async (fn: any) => fn(db._tx)),
    _store: store,
  };
  db._tx = {
    get: jest.fn(async (ref: any) => snapOf(ref.path)),
    set: jest.fn((ref: any, data: any) => { store[ref.path] = data; }),
    update: jest.fn((ref: any, data: any) => { Object.assign(store[ref.path], data); }),
  };
  return db;
}

function makeRes() {
  return {
    statusCode: 0,
    bodyJson: null as any,
    status(c: number) { this.statusCode = c; return this; },
    json(b: any) { this.bodyJson = b; return this; },
  };
}

const withKey = (key: unknown) => ({ headers: { 'x-idempotency-key': key } });
const check = async (db: any, req: any, bodyHash = 'hash-a') => {
  const res = makeRes();
  return { proceed: await checkIdempotency(idempotencyTicket(db, req, bodyHash), res), res };
};

describe('idempotencyKeyOf — 使えるキーだけを通す（#15）', () => {
  it.each([
    ['ヘッダなし', { headers: {} }],
    ['headers 自体が無い', {}],
    ['65文字以上', withKey('x'.repeat(65))],
    ['8文字未満', withKey('abc')],
    ['文字列でない', withKey(123)],
    ['"/" を含む（doc(key) のパス事故・500 の回避）', withKey('evil/../path')],
  ])('%s は null（＝冪等性なしの通常処理・Firestore に触れない）', async (_name, req) => {
    expect(idempotencyKeyOf(req)).toBeNull();
    const db = makeMockDb();
    expect((await check(db, req)).proceed).toBe(true);
    expect(db.collection).not.toHaveBeenCalled();
  });

  it('正しい形のキーはそのまま返す', () => {
    expect(idempotencyKeyOf(withKey('new-key-123'))).toBe('new-key-123');
  });
});

describe('checkIdempotency — 再送には保存済みの応答を返す', () => {
  const RESPONSE = { reservationId: 'F-CACHED', status: 'confirmed', total: 1580 };

  it('未知のキーは true（新規処理を続行）', async () => {
    const db = makeMockDb();
    expect((await check(db, withKey('new-key-123'))).proceed).toBe(true);
    expect(db.collection).toHaveBeenCalledWith('idempotency_keys');
  });

  it('同じキー＋同じ中身 → 200・保存済みの応答＋replayed', async () => {
    const db = makeMockDb({ 'idempotency_keys/existing-key': { response: RESPONSE, bodyHash: 'hash-a' } });
    const { proceed, res } = await check(db, withKey('existing-key'));
    expect(proceed).toBe(false);
    expect(res.statusCode).toBe(200);
    expect(res.bodyJson).toEqual({ ...RESPONSE, replayed: true });
  });

  it('★同じキー＋違う中身 → 200 のまま contentDiffers で知らせる（409 にはしない）', async () => {
    const db = makeMockDb({ 'idempotency_keys/existing-key': { response: RESPONSE, bodyHash: 'hash-OTHER' } });
    const { proceed, res } = await check(db, withKey('existing-key'));
    expect(proceed).toBe(false);
    expect(res.statusCode).toBe(200);
    expect(res.bodyJson).toEqual({ ...RESPONSE, replayed: true, contentDiffers: true });
  });

  it('中身のハッシュが無い古い記録は、違いを判定せず replayed だけ', async () => {
    const db = makeMockDb({ 'idempotency_keys/existing-key': { response: RESPONSE } });
    expect((await check(db, withKey('existing-key'))).res.bodyJson).toEqual({ ...RESPONSE, replayed: true });
  });

  it.each([
    ['取り消し済みなら、控えが無いのと同じ（新規として進む）', { status: 'cancelled' }, true],
    ['成立中なら、保存済みの応答', { status: 'confirmed' }, false],
    ['見つからない時は、従来どおり保存済みの応答', undefined, false],
  ])('★控えの指す予約が%s', async (_name, reservation, proceeds) => {
    const response = { ...RESPONSE, internalId: 'r1' };
    const db = makeMockDb({
      'idempotency_keys/existing-key': { response, bodyHash: 'hash-a' },
      ...(reservation ? { 'reservations/r1': reservation } : {}),
    });
    const ticket = idempotencyTicket(db, withKey('existing-key'), 'hash-a');
    expect((await check(db, withKey('existing-key'))).proceed).toBe(proceeds);
    expect(await readReplayInTx(db._tx, ticket)).toEqual(proceeds ? null : { ...response, replayed: true });
  });

  it('response の無い記録は duplicate_request', async () => {
    const db = makeMockDb({ 'idempotency_keys/key-without-response': {} });
    const { proceed, res } = await check(db, withKey('key-without-response'));
    expect(proceed).toBe(false);
    expect(res.bodyJson).toEqual({ error: 'duplicate_request' });
  });
});

describe('トランザクション内の読み書き', () => {
  it('書いたキーは、次のトランザクションの読取で保存済みの応答として返る（24時間 TTL）', async () => {
    const db = makeMockDb();
    const ticket = idempotencyTicket(db, withKey('save-key-1'), 'hash-a');
    expect(await readReplayInTx(db._tx, ticket)).toBeNull();

    const before = Date.now();
    writeKeyInTx(db._tx, ticket, { reservationId: 'r1', status: 'confirmed' });
    const stored = db._store['idempotency_keys/save-key-1'];
    expect(stored).toMatchObject({ response: { reservationId: 'r1', status: 'confirmed' }, bodyHash: 'hash-a' });
    const ttlMs = stored.expireAt.getTime() - before;
    expect(ttlMs).toBeGreaterThan(23 * 60 * 60 * 1000);
    expect(ttlMs).toBeLessThan(25 * 60 * 60 * 1000);

    expect(await readReplayInTx(db._tx, ticket)).toEqual({ reservationId: 'r1', status: 'confirmed', replayed: true });
  });

  it('キーが無いリクエストでは何も読まず・何も書かない', async () => {
    const db = makeMockDb();
    const ticket = idempotencyTicket(db, { headers: {} }, 'hash-a');
    expect(ticket).toBeNull();
    expect(await readReplayInTx(db._tx, ticket)).toBeNull();
    writeKeyInTx(db._tx, ticket, { reservationId: 'r1' });
    await appendConfirmationMail(db, ticket, 'sent');
    expect(db._tx.get).not.toHaveBeenCalled();
    expect(db._tx.set).not.toHaveBeenCalled();
    expect(db.runTransaction).not.toHaveBeenCalled();
  });

  it('メールの結果は response.confirmationMail だけへ追記する（ほかの項目を消さない）', async () => {
    const db = makeMockDb({ 'idempotency_keys/save-key-1': { response: { reservationId: 'r1' } } });
    await appendConfirmationMail(db, idempotencyTicket(db, withKey('save-key-1'), 'h'), 'failed');
    expect(db._tx.update.mock.calls[0][1]).toEqual({ 'response.confirmationMail': 'failed' });
  });
});

describe('reservationBodyHash — 予約の中身の違いを見分ける', () => {
  const body = () => ({
    planId: 'stay_6', roomIds: ['room_6_1', 'room_6_2'], slots: ['room_6_1|2027-01-06|16', 'room_6_2|2027-01-06|16'],
    startDate: '2027-01-06', endDate: '2027-01-07', nights: 1,
    customer: { name: '山田', phone: '090-0000-0000', email: 'y@example.com', isMember: true },
    guests: { adult: 2, elementary: 0, child: 0 }, note: '',
    pricing: { total: 5470, saunaOptions: { towels: 1 } },
  }) as any;
  const base = reservationBodyHash(body());

  it('同じ中身なら、項目や部屋の並び順・null と未指定の違いでは変わらない', () => {
    const b = body();
    const reordered = {
      ...Object.fromEntries(Object.entries(b).reverse()),
      roomIds: b.roomIds.slice().reverse(), slots: b.slots.slice().reverse(),
      customer: { isMember: true, email: 'y@example.com', phone: '090-0000-0000', name: '山田' },
      saunaVisit: null,
    };
    expect(reservationBodyHash(reordered)).toBe(base);
  });

  it.each([
    ['人数', (b: any) => { b.guests.adult = 6; }],
    ['メール', (b: any) => { b.customer.email = 'z@example.com'; }],
    ['市民区分', (b: any) => { b.customer.isMember = false; }],
    ['備考', (b: any) => { b.note = '遅れます'; }],
    ['オプション', (b: any) => { b.pricing.saunaOptions.towels = 2; }],
    ['部屋', (b: any) => { b.roomIds = ['room_6_1']; }],
    ['泊数', (b: any) => { b.nights = 2; }],
  ])('%s が違えば変わる', (_name, change) => {
    const b = body();
    change(b);
    expect(reservationBodyHash(b)).not.toBe(base);
  });
});
