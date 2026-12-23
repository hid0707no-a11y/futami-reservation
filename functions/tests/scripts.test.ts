// scripts/ の運用スクリプト（2026-12-23）
//   ・set_futami_days … 予約のある日を黙って動かさない・過ぎた日を書き換えない
//   ・check_functions_env … .env の行が欠けた端末からのデプロイを止める（値は出さない）
//   ・実行済みの移行 … 再実行で必ず止まる
// 本番にはつながない（DB は下の偽物）。

import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const SCRIPTS_DIR = path.resolve(__dirname, '../../scripts');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const futami = require('../../scripts/set_futami_days_20260817.js');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const envCheck = require('../../scripts/check_functions_env.js');

const CAL = { defaultClosedDays: [2], forceOpen: [], forceClosed: [] };
const inMonth = (dates: string[], month: string) => dates.filter(d => d.startsWith(month));

describe('set_futami_days: planFutamiDays', () => {
  it('ルールどおりなら 23日、土日祝・定休日なら翌営業日になる', () => {
    const { next } = futami.planFutamiDays({ current: [], cal: CAL, today: '2026-12-01' });
    expect(inMonth(next, '2026-12')).toEqual(['2026-12-23']);
    expect(inMonth(next, '2027-01')).toEqual(['2027-01-25']);   // 23日は土曜
    expect(inMonth(next, '2027-02')).toEqual(['2027-02-24']);   // 23日は火曜で祝日
  });

  it('同じ月に2日あれば、消える方が removed に必ず出る', () => {
    const plan = futami.planFutamiDays({
      current: ['2027-01-20', '2027-01-25', '2027-01-29'], cal: CAL, today: '2026-12-01',
    });
    expect(inMonth(plan.removed, '2027-01')).toEqual(['2027-01-20', '2027-01-29']);
    expect(inMonth(plan.added, '2027-01')).toEqual([]);
  });

  it('過ぎた日は、今のルールと違っていても書き換えない', () => {
    const plan = futami.planFutamiDays({ current: ['2026-11-20'], cal: CAL, today: '2026-12-01' });
    expect(plan.next).toContain('2026-11-20');
    expect(inMonth(plan.next, '2026-11')).toEqual(['2026-11-20']);
  });

  it('今月のふたみの日が済んでいれば、休館日が増えても今月2日目を足さない', () => {
    const plan = futami.planFutamiDays({
      current: ['2027-01-22'], cal: CAL, today: '2027-01-24',   // 計算上は 1/25 になる
    });
    expect(inMonth(plan.next, '2027-01')).toEqual(['2027-01-22']);
  });

  it('計算上の日が過ぎている月は、残っている予定を消さない', () => {
    const plan = futami.planFutamiDays({
      current: ['2027-01-29'], cal: CAL, today: '2027-01-27',
    });
    expect(inMonth(plan.next, '2027-01')).toEqual(['2027-01-29']);
    expect(plan.removed).toEqual([]);
  });

  it('10月より前は、日付を過去に戻しても触らない', () => {
    const plan = futami.planFutamiDays({ current: ['2026-09-23'], cal: CAL, today: '2026-08-17' });
    expect(plan.cutover).toBe('2026-10-01');
    expect(plan.removed).toEqual([]);
  });
});

describe('set_futami_days: run', () => {
  /** config 2件と reservations だけの偽DB。 */
  function fakeDb(docs: Record<string, any>, reservations: any[]) {
    const writes: any[] = [];
    const snapOf = (data: any) => ({ exists: data !== undefined, data: () => data });
    const db: any = {
      writes,
      doc: (p: string) => ({ path: p, get: async () => snapOf(docs[p]) }),
      collection: () => ({
        where: (_f: string, _op: string, date: string) => ({
          get: async () => ({
            docs: reservations.filter(r => r.startDate === date)
              .map((r, i) => ({ id: 'id' + i, data: () => r })),
          }),
        }),
      }),
      runTransaction: async (fn: any) => fn({
        get: (target: any) => target.get(),
        set: (ref: any, data: any) => { writes.push({ path: ref.path, data }); },
      }),
    };
    return db;
  }
  const sauna = (startDate: string, over: any = {}) =>
    ({ startDate, status: 'confirmed', roomIds: ['sauna_share'], displayId: 'F-AAA111', ...over });
  const call = async (db: any, over: any = {}) => {
    const lines: string[] = [];
    const code = await futami.run({
      db, serverTimestamp: () => 'now', apply: true, force: false, today: '2026-12-01',
      log: (...a: any[]) => { lines.push(a.join(' ')); }, ...over,
    });
    return { code, out: lines.join('\n') };
  };
  const special = (days: string[]) => ({
    'config/special_days': { sauna_capacity_days: days },
    'config/business_calendar': CAL,
  });

  it('予約のある日が消えるなら、予約番号を出して書き込まずに止まる', async () => {
    const db = fakeDb(special(['2027-01-20', '2027-01-25']), [sauna('2027-01-20')]);
    const r = await call(db);
    expect(r.code).toBe(1);
    expect(r.out).toContain('2027-01-20');
    expect(r.out).toContain('F-AAA111');
    expect(db.writes).toEqual([]);
  });

  it('増える日に通常のサウナ予約がある時も止まる', async () => {
    const db = fakeDb(special([]), [sauna('2027-01-25', { roomIds: ['sauna'] })]);
    expect((await call(db)).code).toBe(1);
    expect(db.writes).toEqual([]);
  });

  it('--force があれば書く。キャンセル済み・サウナ以外の予約では止まらない', async () => {
    const forced = fakeDb(special(['2027-01-20']), [sauna('2027-01-20')]);
    expect((await call(forced, { force: true })).code).toBe(0);
    expect(forced.writes).toHaveLength(1);

    const harmless = fakeDb(special(['2027-01-20']), [
      sauna('2027-01-20', { status: 'cancelled' }), sauna('2027-01-20', { roomIds: ['room_27'] }),
    ]);
    expect((await call(harmless)).code).toBe(0);
    expect(harmless.writes[0].path).toBe('config/special_days');
    expect(harmless.writes[0].data.sauna_capacity_days).toContain('2027-01-25');
    expect(harmless.writes[0].data.sauna_capacity_days).not.toContain('2027-01-20');
  });

  it('既定（--apply なし）は書き込まない', async () => {
    const db = fakeDb(special(['2027-01-20']), []);
    expect((await call(db, { apply: false })).code).toBe(0);
    expect(db.writes).toEqual([]);
  });

  it('表示した後に営業カレンダーが変わっていたら書かない', async () => {
    const docs: any = special(['2027-01-20']);
    const db = fakeDb(docs, []);
    const original = db.runTransaction;
    db.runTransaction = async (fn: any) => {
      docs['config/business_calendar'] = { ...CAL, forceClosed: ['2027-01-25'] };
      return original(fn);
    };
    await expect(call(db)).rejects.toThrow(/もう一度/);
    expect(db.writes).toEqual([]);
  });
});

describe('check_functions_env（デプロイ前の .env 確認）', () => {
  const FULL = envCheck.REQUIRED_KEYS.map((k: string) => `${k}=dummy-value`).join('\n');

  it('全部揃っていれば欠けは無い（export・引用符・コメントつきでも読む）', () => {
    expect(envCheck.missingKeys([FULL])).toEqual([]);
    expect(envCheck.filledKeys('# memo\nexport A="x y"\nB = z # memo\n')).toEqual(new Set(['A', 'B']));
  });

  it('行が無い・空・コメントアウトは欠けとして名前を返す', () => {
    const without = FULL.replace(/^SAUNA_NOTIFY_EMAILS=.*$/m, '');
    expect(envCheck.missingKeys([without])).toEqual(['SAUNA_NOTIFY_EMAILS']);
    expect(envCheck.missingKeys([FULL.replace(/^SMTP_PASS=.*$/m, 'SMTP_PASS=')])).toEqual(['SMTP_PASS']);
    expect(envCheck.missingKeys([FULL.replace(/^SMTP_PASS=.*$/m, 'SMTP_PASS=""')])).toEqual(['SMTP_PASS']);
    expect(envCheck.missingKeys([FULL.replace(/^SMTP_PASS=/m, '# SMTP_PASS=')])).toEqual(['SMTP_PASS']);
  });

  it('実行すると、欠けていれば失敗で終わり、値は出さない', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'futami-env-'));
    const runCheck = () => {
      try {
        const out = execFileSync(process.execPath, [path.join(SCRIPTS_DIR, 'check_functions_env.js')],
          { env: { RESOURCE_DIR: dir }, encoding: 'utf8', stdio: 'pipe' });
        return { code: 0, out };
      } catch (e: any) {
        return { code: e.status, out: String(e.stdout) + String(e.stderr) };
      }
    };
    try {
      expect(runCheck().code).toBe(1);                       // .env が無い
      fs.writeFileSync(path.join(dir, '.env'), FULL.replace(/^SAUNA_NOTIFY_EMAILS=.*$/m, ''));
      const missing = runCheck();
      expect(missing.code).toBe(1);
      expect(missing.out).toContain('SAUNA_NOTIFY_EMAILS');
      expect(missing.out).not.toContain('dummy-value');
      fs.writeFileSync(path.join(dir, '.env'), FULL);
      const ok = runCheck();
      expect(ok.code).toBe(0);
      expect(ok.out).not.toContain('dummy-value');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('firebase.json の predeploy に入っている', () => {
    const conf = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../../firebase.json'), 'utf8'));
    expect(conf.functions[0].predeploy[0]).toContain('scripts/check_functions_env.js');
  });
});

describe('実行済みのキャンプ移行は再実行で止まる', () => {
  // 実行はしない（本番の予約を書き換えるスクリプトなので、止まる位置だけを読んで確かめる）。
  it.each([
    'migrate_camp_to_individual_sites_20260428.js',
    'patch_camp_migration_20260426.js',
  ])('%s は firebase-admin を読む前に終了する', name => {
    const code = fs.readFileSync(path.join(SCRIPTS_DIR, name), 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    const statements = code.split('\n').map(l => l.trim()).filter(l => l && !l.startsWith('#!'));
    expect(statements[0]).toMatch(/^console\.error\(/);
    expect(statements[1]).toBe('process.exit(1);');
  });
});
