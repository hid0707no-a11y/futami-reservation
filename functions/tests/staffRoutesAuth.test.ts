// 職員専用ルートの認可の配線（2026-12-23）
//
// auth.test.ts は requireStaffAuth そのものを、統合テストは「通った後」を見る。
// ハンドラが requireStaffAuth を呼んでいるかは誰も見ておらず、1行落ちると顧客一覧が無認証で読める。
// ここでは requireStaffAuth を「401 を書いて false を返す」代役にし、
// 全ルートが 401 で止まることと、DB に1回も触れないことを確かめる。

jest.mock('../src/lib/auth', () => ({
  requireStaffAuth: jest.fn(async (_req: any, res: any) => {
    res.status(401).json({ error: 'unauthorized' });
    return false;
  }),
  isVerifiedStaffRequest: jest.fn(async () => false),
}));
jest.mock('../src/lib/firestore', () => ({
  db: { collection: jest.fn(), doc: jest.fn(), runTransaction: jest.fn(), batch: jest.fn() },
}));
jest.mock('../src/lib/rateLimit', () => ({
  checkRateLimit: jest.fn(() => true),
  startRateLimitCleanup: jest.fn(),
}));
jest.mock('../src/lib/mail', () => ({
  sendCancellationEmail: jest.fn(), sendStaffNotification: jest.fn(),
  sendConfirmationEmail: jest.fn(), sendMonitorAlert: jest.fn(),
}));
jest.mock('../src/services/sheetsSync', () => ({ syncReservationsToSheets: jest.fn() }));

import * as entry from '../src/index';
import { requireStaffAuth } from '../src/lib/auth';
import { db } from '../src/lib/firestore';
import { checkRateLimit } from '../src/lib/rateLimit';
import { syncReservationsToSheets } from '../src/services/sheetsSync';

const mockedStaffGate = requireStaffAuth as unknown as jest.Mock;
const dbMocks = Object.values(db as any) as jest.Mock[];

/** [関数名, 職員専用になるメソッド]。職員専用のルートを足したらここにも足す。 */
const STAFF_ROUTES: [string, string][] = [
  ['listAuditLog', 'GET'],
  ['triggerSyncToSheets', 'POST'],
  ['futamiDays', 'POST'],
  ['futamiDays', 'PATCH'],
  ['businessCalendar', 'POST'],
  ['businessCalendar', 'PATCH'],
  ['listReservations', 'GET'],
  ['updateReservation', 'PATCH'],
  ['changeCampSites', 'POST'],
  ['cancelReservation', 'DELETE'],
  ['cancelReservation', 'POST'],
  ['rebookReservation', 'POST'],
];
/** 誰でも呼べる関数（GET の futamiDays / businessCalendar はお客様の画面が使う）。 */
const PUBLIC_ROUTES = ['health', 'availability', 'createReservation'];
/** 時刻で動く関数（URL から呼べない）。 */
const SCHEDULED = ['staffHealthMonitor', 'dailySyncToSheets'];

function call(name: string, method: string, headers: any = {}): Promise<{ statusCode: number; body: any }> {
  return new Promise((resolve, reject) => {
    const res: any = {
      statusCode: 200, headersSent: false,
      on: () => res, once: () => res, emit: () => false, removeListener: () => res,
      set: () => res, setHeader: () => res, getHeader: () => undefined, removeHeader: () => res,
      status(c: number) { this.statusCode = c; return this; },
      json(b: any) { resolve({ statusCode: this.statusCode, body: b }); return this; },
      send(b: any) { resolve({ statusCode: this.statusCode, body: b }); return this; },
      end() { resolve({ statusCode: this.statusCode, body: undefined }); return this; },
    };
    const req: any = {
      method, headers, query: { id: 'r1' }, params: {}, path: '/',
      body: { id: 'r1', reservationId: 'r1', dates: [], forceClosed: [], roomIds: ['camp_1'] },
    };
    req.get = req.header = (h: string) => headers[String(h).toLowerCase()];
    Promise.resolve((entry as any)[name](req, res)).catch(reject);
  });
}

beforeEach(() => jest.clearAllMocks());

describe('職員専用ルートは、認証に落ちたら 401 で止まり DB に触れない', () => {
  it.each(STAFF_ROUTES)('%s (%s)', async (name, method) => {
    const r = await call(name, method);
    expect(r).toEqual({ statusCode: 401, body: { error: 'unauthorized' } });
    expect(mockedStaffGate).toHaveBeenCalledTimes(1);
    for (const fn of dbMocks) expect(fn).not.toHaveBeenCalled();
    expect(syncReservationsToSheets).not.toHaveBeenCalled();
  });

  it('★index.ts が出す関数は、必ず「職員専用・公開・定時」のどれかに載っている（足し忘れの検出）', () => {
    const known = new Set([...STAFF_ROUTES.map(([name]) => name), ...PUBLIC_ROUTES, ...SCHEDULED]);
    expect(Object.keys(entry).filter(name => !known.has(name))).toEqual([]);
  });
});

describe('triggerSyncToSheets — 認証のほかの入口も他のルートと揃える', () => {
  beforeEach(() => {
    mockedStaffGate.mockImplementationOnce(async () => true);
    (syncReservationsToSheets as jest.Mock).mockResolvedValue({ synced: 1, cancelled: 0 });
  });

  it('GET では同期を走らせない（405）', async () => {
    const r = await call('triggerSyncToSheets', 'GET');
    expect(r.statusCode).toBe(405);
    expect(syncReservationsToSheets).not.toHaveBeenCalled();
  });

  it('許可していないサイトからの POST は 403', async () => {
    const r = await call('triggerSyncToSheets', 'POST', { origin: 'https://evil.com' });
    expect(r.statusCode).toBe(403);
    expect(syncReservationsToSheets).not.toHaveBeenCalled();
  });

  it('回数制限に掛かったら走らせない', async () => {
    (checkRateLimit as jest.Mock).mockImplementationOnce((_req: any, res: any) => {
      res.status(429).json({ error: 'rate_limit_exceeded' });
      return false;
    });
    expect((await call('triggerSyncToSheets', 'POST')).statusCode).toBe(429);
    expect(syncReservationsToSheets).not.toHaveBeenCalled();
  });

  it('POST なら従来どおり同期して結果を返す', async () => {
    const r = await call('triggerSyncToSheets', 'POST');
    expect(r).toEqual({ statusCode: 200, body: { ok: true, synced: 1, cancelled: 0 } });
  });
});
