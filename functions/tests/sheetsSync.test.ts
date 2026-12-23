// services/sheetsSync のテスト（2026-05-05 新設・2026-12-23 に書込みの順番と範囲を追加）
//
// 毎晩のスプシ同期は googleapis を偽物にして、「どのタブの・どの範囲へ・どの順番で」書くかを固定する。
// 行の中身（reservationToRow / rowToArray）は tests/sheets.test.ts で見ている。

const mockValuesUpdate = jest.fn();
const mockValuesClear = jest.fn();
const mockSpreadsheetsGet = jest.fn();
jest.mock('googleapis', () => ({
  google: {
    auth: { GoogleAuth: class { async getClient() { return {}; } } },
    sheets: () => ({ spreadsheets: { get: mockSpreadsheetsGet, values: { update: mockValuesUpdate, clear: mockValuesClear } } }),
  },
}));

import { SHEET_HEADERS } from '../src/lib/sheets';

/** SHEETS_SYNC_ID はモジュール読込時に読まれるので、入れてから読み直す。 */
async function loadWithSheetId() {
  process.env.SHEETS_SYNC_ID = 'dummy-sheet-id';
  jest.resetModules();
  return (await import('../src/services/sheetsSync')).syncReservationsToSheets;
}

function dbWith(statuses: string[]): any {
  const docs = statuses.map((status, i) => ({ id: 'r' + i, data: () => ({ status, displayId: 'F-00000' + i }) }));
  const get = jest.fn(async () => ({ forEach: (fn: any) => docs.forEach(fn) }));
  return { collection: jest.fn(() => ({ orderBy: jest.fn(() => ({ get })) })) };
}

describe('スプシへの書込み（順番と範囲）', () => {
  const originalSheetId = process.env.SHEETS_SYNC_ID;
  /** 呼ばれた順の [操作, 範囲]。 */
  let calls: [string, string][];
  /** 各タブの行数。書くと必要な行まで広がり、表の外から消そうとすると失敗する。 */
  let gridRows: Record<string, number>;

  beforeEach(() => {
    calls = [];
    gridRows = { reservations: 1000, cancelled: 1000, meta: 1000 };
    mockValuesUpdate.mockReset().mockImplementation(async (p: any) => {
      calls.push(['update', p.range]);
      const tab = p.range.split('!')[0];
      gridRows[tab] = Math.max(gridRows[tab], p.requestBody.values.length);
    });
    mockValuesClear.mockReset().mockImplementation(async (p: any) => {
      calls.push(['clear', p.range]);
      const [, tab, firstRow] = p.range.match(/^(\w+)!A(\d+):/);
      if (Number(firstRow) > gridRows[tab]) throw new Error(`Range (${p.range}) exceeds grid limits`);
    });
    mockSpreadsheetsGet.mockReset().mockImplementation(async () => ({
      data: { sheets: Object.entries(gridRows).map(([title, rowCount]) => ({ properties: { title, gridProperties: { rowCount } } })) },
    }));
    jest.spyOn(console, 'log').mockImplementation(() => { /* noop */ });
  });
  afterEach(() => {
    jest.restoreAllMocks();
    if (originalSheetId === undefined) delete process.env.SHEETS_SYNC_ID;
    else process.env.SHEETS_SYNC_ID = originalSheetId;
  });

  it('★各タブとも「上書き → 余った行だけ消す」の順。消す範囲は書いた行の次から AA 列まで（meta は B 列まで）', async () => {
    const sync = await loadWithSheetId();
    // 見出し1行＋確定2件＝3行、見出し1行＋取消1件＝2行、meta は6行
    const result = await sync(dbWith(['confirmed', 'cancelled', 'confirmed']));
    expect(calls).toEqual([
      ['update', 'reservations!A1'], ['clear', 'reservations!A4:AA'],
      ['update', 'cancelled!A1'], ['clear', 'cancelled!A3:AA'],
      ['update', 'meta!A1'], ['clear', 'meta!A7:B'],
    ]);
    expect(result).toEqual({ synced: 2, cancelled: 1 });
  });

  it('取り消しだけが cancelled タブに入り、どちらも1行目は見出し', async () => {
    const sync = await loadWithSheetId();
    await sync(dbWith(['confirmed', 'cancelled', 'confirmed']));
    const valuesOf = (tab: string) => mockValuesUpdate.mock.calls
      .map(([p]) => p).find(p => p.range === `${tab}!A1`).requestBody.values;
    expect(valuesOf('reservations').map((r: any[]) => r[0])).toEqual([SHEET_HEADERS[0], 'r0', 'r2']);
    expect(valuesOf('cancelled').map((r: any[]) => r[0])).toEqual([SHEET_HEADERS[0], 'r1']);
    expect(valuesOf('reservations')[0]).toEqual(SHEET_HEADERS);
    // 監視（healthMonitor の Check 7）が meta!B2 の時刻を読む
    expect(Number.isFinite(Date.parse(valuesOf('meta')[1][1]))).toBe(true);
  });

  it('★上書きに失敗したら消さない（前の晩の控えが残る）', async () => {
    const sync = await loadWithSheetId();
    mockValuesUpdate.mockReset().mockRejectedValue(new Error('quota'));
    await expect(sync(dbWith(['confirmed']))).rejects.toThrow('quota');
    expect(mockValuesClear).not.toHaveBeenCalled();
  });

  it('★行がちょうど埋まったタブでは消す命令を出さず、取消と meta まで書く', async () => {
    const sync = await loadWithSheetId();
    gridRows.reservations = 2; // 見出し1行＋確定2件＝3行。書くと3行ちょうどに広がり、4行目は無い
    const result = await sync(dbWith(['confirmed', 'cancelled', 'confirmed']));
    expect(calls).toEqual([
      ['update', 'reservations!A1'],
      ['update', 'cancelled!A1'], ['clear', 'cancelled!A3:AA'],
      ['update', 'meta!A1'], ['clear', 'meta!A7:B'],
    ]);
    expect(result).toEqual({ synced: 2, cancelled: 1 });
  });

  it.each([
    ['応答に行数が無い', async () => ({ data: {} })],
    ['行数の問い合わせが失敗した', async () => { throw new Error('unavailable'); }],
  ])('行数が分からない時（%s）は、今までどおり消しに行く', async (_name, get) => {
    const sync = await loadWithSheetId();
    jest.spyOn(console, 'warn').mockImplementation(() => { /* noop */ });
    mockSpreadsheetsGet.mockReset().mockImplementation(get);
    await sync(dbWith(['confirmed']));
    expect(calls.filter(([op]) => op === 'clear').map(([, range]) => range))
      .toEqual(['reservations!A3:AA', 'cancelled!A2:AA', 'meta!A7:B']);
  });
});

describe('services/sheetsSync — 未設定の時', () => {
  it('SHEETS_SYNC_ID 未設定は本番では throw（#30 静かな同期停止を防ぐ）', async () => {
    const orig = process.env.SHEETS_SYNC_ID;
    const origSkip = process.env.ALLOW_SHEETS_SKIP;
    delete process.env.SHEETS_SYNC_ID;
    delete process.env.ALLOW_SHEETS_SKIP;
    jest.resetModules();
    const { syncReservationsToSheets: reloaded } = await import('../src/services/sheetsSync');
    const fakeDb: any = { collection: jest.fn(() => { throw new Error('should not be called'); }) };
    await expect(reloaded(fakeDb)).rejects.toThrow(/SHEETS_SYNC_ID/);
    expect(fakeDb.collection).not.toHaveBeenCalled();
    if (orig !== undefined) process.env.SHEETS_SYNC_ID = orig;
    if (origSkip !== undefined) process.env.ALLOW_SHEETS_SKIP = origSkip;
  });

  it('ALLOW_SHEETS_SKIP=1 なら未設定でも明示スキップ（{synced:0,cancelled:0}）', async () => {
    const orig = process.env.SHEETS_SYNC_ID;
    const origSkip = process.env.ALLOW_SHEETS_SKIP;
    delete process.env.SHEETS_SYNC_ID;
    process.env.ALLOW_SHEETS_SKIP = '1';
    jest.resetModules();
    const { syncReservationsToSheets: reloaded } = await import('../src/services/sheetsSync');
    const fakeDb: any = { collection: jest.fn(() => { throw new Error('should not be called'); }) };
    const result = await reloaded(fakeDb);
    expect(result).toEqual({ synced: 0, cancelled: 0 });
    expect(fakeDb.collection).not.toHaveBeenCalled();
    if (orig !== undefined) process.env.SHEETS_SYNC_ID = orig;
    if (origSkip !== undefined) process.env.ALLOW_SHEETS_SKIP = origSkip; else delete process.env.ALLOW_SHEETS_SKIP;
  });
});
