// 職員モード（2026-12-03 運営要望・水流さん①②）の配線が外れていないことを見張る。
//
// 職員画面 staff_book.html が、公開画面 index.html?staff=1 を同じオリジンの iframe で開き、
// index.html は親ページの getAuthHeader() を借りて「職員として」送信する。
// 画面の動きそのものはブラウザで確かめる類のものなので、ここでは「静かに壊れると事故になる線」だけを固定する。

import * as fs from 'fs';
import * as path from 'path';

const SM_ROOT = path.join(__dirname, '..', '..');
const smRead = (f: string) => fs.readFileSync(path.join(SM_ROOT, f), 'utf8');
const smIndex = smRead('index.html');
const smBook = smRead('staff_book.html');
const smStaff = smRead('staff.html');

describe('公開画面 index.html：お客様の画面を職員モードにしない', () => {
  it('Firebase の SDK を読まない設計のまま（ログイン情報は親ページから借りる・#24）', () => {
    expect(smIndex).not.toMatch(/<script[^>]+firebasejs/);
    expect(smIndex).not.toMatch(/auth-bootstrap\.js/);
  });
  it('職員モードの判定は ?staff=1 ＋ 同じオリジンの親ページに getAuthHeader がある時だけ', () => {
    const m = smIndex.match(/const STAFF = \(function \(\) \{([\s\S]*?)\}\)\(\);/);
    expect(m).not.toBeNull();
    const body = (m as RegExpMatchArray)[1];
    expect(body).toContain('staff=1');
    expect(body).toContain('window.parent === window');
    expect(body).toContain("typeof window.parent.getAuthHeader !== 'function'");
    expect(body).toMatch(/catch \(e\) \{\s*return null;/); // 別オリジンの親（公式サイトの埋め込み）は null
  });
  it('職員モードでログイン情報が取れない時は送らない（お客様の予約として作らない）', () => {
    expect(smIndex).toContain("if (!authH || !authH.Authorization) throw { code: 'staff_auth_missing' };");
  });
  it('期間の上限を外すのは STAFF の時だけ（お客様は 365日／90日 のまま。月送りも同じ関数で止める）', () => {
    expect(smIndex).toMatch(/const isNextDisabled = [^\n]*getMaxBookingDate\(fg\.category\)/);
    expect(smIndex).toMatch(/if \(STAFF\) \{\s*days = 1095;[^\n]*\n\s*\} else if \(category === 'stay' \|\| category === 'day'\) \{\s*days = 365;/);
  });
  it('変更モードの送り先は /rebookReservation、予約IDを付ける', () => {
    expect(smIndex).toContain("endpoint = '/rebookReservation';");
    expect(smIndex).toContain('payload.id = STAFF.change.id;');
  });
});

describe('職員の入れ物 staff_book.html', () => {
  it('職員ログイン（auth-bootstrap）を持ち、ログイン後に予約画面を枠内へ出す', () => {
    expect(smBook).toMatch(/auth-bootstrap\.js\?v=\d+" data-load-fn="initStaffBook"/);
    expect(smBook).toContain("frame.src = 'index.html?staff=1';");
    expect(smBook).toContain('id="login-overlay"');
  });
  it("CSP の frame-src に 'self' がある（無いと予約画面が枠内に出ない）", () => {
    expect(smBook).toMatch(/frame-src 'self'/);
  });
  it('URL に載せるのは予約の内部ID（英数字）だけ', () => {
    expect(smBook).toContain('change=([A-Za-z0-9_-]{1,100})');
  });
});

describe('職員画面 staff.html の入口', () => {
  it('ヘッダーに「予約画面で入力」、予約の詳細に「日時・施設・プランを変更」がある', () => {
    expect(smStaff).toContain('href="staff_book.html"');
    expect(smStaff).toContain("location.href='staff_book.html?change=${encodeURIComponent(_editId)}'");
  });
});

// 変更モードの初期値（2026-12-23）。引き継がないまま確定すると、日付を1日ずらしただけで
// 4名の宿泊が1名・1名分の料金で保存されていた。
describe('変更モード：元の予約から引き継ぐ初期値（staffChangeDefaults）', () => {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const SmAvailability = require('../../assets/js/availability.js');
  const defaults = (change: any, from: string | undefined, plan: any) =>
    SmAvailability.staffChangeDefaults(change, from, plan);

  it('宿泊：送信の項目名（elementary＝小学生・child＝小学生未満）を取り違えない', () => {
    expect(defaults({ guests: { adult: 2, elementary: 1, child: 3 } }, 'stay', { planType: 'stay' }))
      .toEqual({ guestsAdult: 2, guestsChild: 1, guestsInfant: 3 });
  });
  it('サウナ：人数とオプション。範囲を超えた値は上限に収める', () => {
    const change = { guestCount: 5, saunaOptions: { towels: 99, tarpTent: 1, ice20kg: 2 } };
    expect(defaults(change, 'sauna', { planType: 'sauna' }))
      .toEqual({ guests: 5, saunaTowels: 8, saunaTarpTent: 1, saunaIce: 2 });
  });
  it('テニス・みどり：利用予定人数（人数欄のあるプランだけ）', () => {
    expect(defaults({ sportGuestEstimate: 12 }, 'hourly', { planType: 'hourly', guestEstimateMax: 10 })).toEqual({ sportGuestCount: 10 });
    expect(defaults({ sportGuestEstimate: 12 }, 'hourly', { planType: 'hourly' })).toEqual({});
  });
  it('種類が違う・記録が無い・壊れている時は何も入れない（画面の既定値のまま）', () => {
    const stay = { planType: 'stay' };
    expect(defaults({ guests: { adult: 4 } }, 'sauna', stay)).toEqual({});
    expect(defaults({ guests: { adult: 4 } }, undefined, stay)).toEqual({});
    for (const guests of [null, undefined, {}, { adult: 0 }, { adult: '4' }, { adult: -1 }, 4]) {
      expect(defaults({ guests }, 'stay', stay)).toEqual({});
    }
    expect(defaults({ guestCount: null, saunaOptions: null }, 'sauna', { planType: 'sauna' })).toEqual({});
  });
  it('帯の案内は、渡された項目と市民／市外の状態に合わせる', () => {
    const notes = (change: any): string => SmAvailability.staffChangeNotes(change).join('');
    expect(notes({ guests: null, guestCount: null, residentKnown: true })).toContain('元の予約の値が入ります');
    expect(notes({ guests: null })).toContain('泊数・部屋（コート）・時間帯・夜間照明・学生の区分は引き継がれません。');
    expect(notes({ residentKnown: true })).toContain('人数・オプションは引き継がれません'); // 古い staff_book.html
    expect(notes({ residentKnown: true })).toContain('市民／市外は元の予約のまま入っています');
    expect(notes({ residentKnown: false })).toContain('市民／市外は未確認です。必ず選んでください');
    // 内訳を聞いていない予約（guestsDetailed:false）だけ。項目を渡さない古い staff_book.html では出さない
    const onlyTotal = '※ 人数は合計だけ入っています。小学生・小学生未満がいないか確かめてください。';
    expect(notes({ guests: { adult: 5 }, guestsDetailed: false })).toContain(onlyTotal);
    for (const guestsDetailed of [true, undefined]) {
      expect(notes({ guests: { adult: 5 }, guestsDetailed })).not.toContain('合計だけ');
    }
  });
});
