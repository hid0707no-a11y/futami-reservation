// サウナの利用回数（2026-12-03 運営要望・西田さん）
//
// 値と表記の正本はサーバ側 src/lib/saunaVisit.ts。画面（index.html・staff.html）はビルドが無く
// import できないので選択肢を直書きしている。食い違うと「画面で選べるのにサーバが 400 にする」
// 「メールと画面で表記が違う」になるため、両方の HTML を読んでここで突合する。

import * as fs from 'fs';
import * as path from 'path';
import { SAUNA_VISIT_LABELS, isSaunaVisit, saunaVisitLabel } from '../src/lib/saunaVisit';
import { validateReservationBody } from '../src/lib/validation';
import { VALID_ROOM_IDS } from '../src/constants';

const SV_ROOT = path.join(__dirname, '..', '..');
const svIndexHtml = fs.readFileSync(path.join(SV_ROOT, 'index.html'), 'utf8');
const svStaffHtml = fs.readFileSync(path.join(SV_ROOT, 'staff.html'), 'utf8');

/** <select id="..."> の中の option を { value: 表記 } で返す（value が空の先頭行は除く）。 */
function selectOptions(html: string, id: string): Record<string, string> {
  const m = html.match(new RegExp('<select[^>]*id="' + id + '"[^>]*>([\\s\\S]*?)</select>'));
  if (!m) throw new Error('select not found: ' + id);
  const out: Record<string, string> = {};
  const re = /<option value="([^"]*)">([^<]*)<\/option>/g;
  let o: RegExpExecArray | null;
  while ((o = re.exec(m[1])) !== null) {
    if (o[1] !== '') out[o[1]] = o[2];
  }
  return out;
}

describe('利用回数：値と表記', () => {
  it('依頼どおりの3択（初めて／2回目／3回目以上）', () => {
    expect(Object.values(SAUNA_VISIT_LABELS)).toEqual(['初めて', '2回目', '3回目以上']);
  });
  it('決まった値だけを認める', () => {
    expect(isSaunaVisit('first')).toBe(true);
    expect(isSaunaVisit('third_plus')).toBe(true);
    for (const bad of ['', '初めて', 'fourth', 'toString', '__proto__', 1, null, undefined, {}, ['first']]) {
      expect(isSaunaVisit(bad)).toBe(false);
    }
  });
  it('表記：不正な値・未選択は空文字（＝メールでは行ごと出さない）', () => {
    expect(saunaVisitLabel('second')).toBe('2回目');
    expect(saunaVisitLabel(undefined)).toBe('');
    expect(saunaVisitLabel('constructor')).toBe('');
  });
});

describe('利用回数：画面の選択肢がサーバの正本と一致している', () => {
  it('公開画面 index.html（必須・サウナのときだけ表示）', () => {
    expect(selectOptions(svIndexHtml, 'confirm-sauna-visit')).toEqual({ ...SAUNA_VISIT_LABELS });
    // 既定は隠しておく（サウナ以外の予約で空欄の必須項目を見せない）
    expect(svIndexHtml).toMatch(/id="sauna-visit-group" style="display:none"/);
  });
  it('職員画面 staff.html の予約追加（任意）', () => {
    expect(selectOptions(svStaffHtml, 'addSaunaVisit')).toEqual({ ...SAUNA_VISIT_LABELS });
  });
  it('職員画面の詳細表示に使う表記', () => {
    const m = svStaffHtml.match(/const SAUNA_VISIT_LABELS = (\{[^}]*\});/);
    expect(m).not.toBeNull();
    // eslint-disable-next-line no-new-func
    expect(new Function('return ' + (m as RegExpMatchArray)[1])()).toEqual({ ...SAUNA_VISIT_LABELS });
  });
});

describe('利用回数：入力チェック（validateReservationBody）', () => {
  const svNow = new Date('2026-12-03T00:00:00Z');
  const svBody = (over: Record<string, any> = {}) => ({
    planId: 'sauna_1', roomIds: ['sauna'],
    slots: ['sauna|2026-12-09|10', 'sauna|2026-12-09|11'],
    startDate: '2026-12-09', endDate: '2026-12-09',
    customer: { name: 'サウナ 太郎', phone: '090-1111-2222', email: 'sauna@test.example' },
    ...over,
  });
  const check = (over: Record<string, any> = {}) =>
    validateReservationBody(svBody(over), { validRoomIds: VALID_ROOM_IDS, now: svNow });

  it('3つの値はどれも通る', () => {
    for (const v of Object.keys(SAUNA_VISIT_LABELS)) {
      expect(check({ saunaVisit: v })).toEqual({ ok: true });
    }
  });
  it('無い・null・空文字は弾かない（古い画面・職員の電話受付を落とさない）', () => {
    expect(check()).toEqual({ ok: true });
    expect(check({ saunaVisit: null })).toEqual({ ok: true });
    expect(check({ saunaVisit: '' })).toEqual({ ok: true });
  });
  it('決まった値以外は 400 invalid_sauna_visit（自由な文字列をメールに載せない）', () => {
    for (const bad of ['初めて', '<b>x</b>', 'FIRST', 4, true, { a: 1 }, ['first']]) {
      expect(check({ saunaVisit: bad })).toEqual({ ok: false, error: 'invalid_sauna_visit' });
    }
  });
});
