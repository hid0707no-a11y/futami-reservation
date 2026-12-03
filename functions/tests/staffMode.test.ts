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
  it('期間の上限を外すのは STAFF の時だけ（お客様は 365日／90日 のまま）', () => {
    expect(smIndex).toContain("const fwdMonths = STAFF ? 36 : ((fg.category === 'stay' || fg.category === 'day') ? 12 : 3);");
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
