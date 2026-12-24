// 職員画面（staff.html / staff2.html / staff_tennis.html）の判定（2026-12-23）
//
// ledger.test.ts と同じく、画面側の純粋関数ライブラリを Node から読んで検証する。
// 後半は、ビルドの無い HTML の中の「外れると事故になる線」を文字で固定する。

import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { FORCE_DATES_MAX, businessCalendarFromData, findClosedFacilitySlot, isClosedDay } from '../src/lib/businessDays';
import { formatPartyText, generateDisplayId } from '../src/lib/format';
import { futamiSaunaPlanLabel, planLabel } from '../src/lib/labels';
import { canonicalizeReservation, RESERVATION_PLAN_RULES } from '../src/lib/reservationPlans';

const SV_PATH = path.join(__dirname, '../../assets/js/staff-view.js');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const SV = require('../../assets/js/staff-view.js');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const Availability = require('../../assets/js/availability.js');

const readRoot = (f: string): string => fs.readFileSync(path.join(__dirname, '../..', f), 'utf8');
const staffHtml = readRoot('staff.html');
const staff2Html = readRoot('staff2.html');
const tennisHtml = readRoot('staff_tennis.html');
const bookHtml = readRoot('staff_book.html');

const hoursOf = (planId: string): number[] => (RESERVATION_PLAN_RULES[planId].hours || []).slice();

interface Rec {
  id: string; _origId: string; roomId: string; date: string; name: string;
  checkedIn: boolean; hoursByDate: Record<string, number[]>;
}

// 予約1件（部屋ごとに1行）。枠は本番と同じ規則で作る。
function booking(
  planId: string, roomIds: string[], start: string,
  o: { nights?: number; hours?: number[]; id?: string; name?: string; noSlots?: boolean } = {},
): Rec[] {
  const id = o.id || `${planId}_${start}_${roomIds.join('+')}`;
  const hours = o.hours || hoursOf(planId);
  const slots: string[] = [];
  for (let n = 0; n < (o.nights || 1); n++) {
    slots.push(...SV.planSlotKeys(hours, roomIds, SV.addDays(start, n), planId.startsWith('tennis')));
  }
  const raw = { slots: o.noSlots ? undefined : slots, startDate: start, nights: o.nights || 0 };
  return roomIds.map(r => ({
    id: roomIds.length > 1 ? `${id}_${r}` : id,
    _origId: id,
    roomId: r === 'sauna_share' ? 'sauna' : r,
    date: start,
    name: o.name || id,
    checkedIn: false,
    hoursByDate: SV.hoursByDate(raw, r === 'sauna_share' ? 'sauna' : r, hours),
  }));
}

// 表の1行（8〜21時）を文字にする：.＝空き ←＝朝に出るだけ 泊＝連泊の中日 ■＝その日の予約
const row = (list: Rec[], roomId: string, ds: string): string => {
  const day = SV.roomDay(list, roomId, ds);
  let s = '';
  for (let h = 8; h <= 21; h++) s += !day[h] ? '.' : day[h].carryover ? '←' : day[h].staying ? '泊' : '■';
  return s;
};

describe('日別の表：連泊（2日目以降が空きに見えない）', () => {
  const list = booking('stay_6', ['room_6_1'], '2027-02-10', { nights: 3 });

  it('初日は16時から', () => expect(row(list, 'room_6_1', '2027-02-10')).toBe('........■■■■■■'));
  it.each(['2027-02-11', '2027-02-12'])('中日 %s は1日まるごと滞在中（枠の無い10〜15時も空きにしない）', ds => {
    expect(row(list, 'room_6_1', ds)).toBe('泊泊泊泊泊泊泊泊泊泊泊泊泊泊');
  });
  it('出る日は朝8・9時だけ', () => expect(row(list, 'room_6_1', '2027-02-13')).toBe('←←............'));
  it('その翌日は空く', () => expect(row(list, 'room_6_1', '2027-02-14')).toBe('..............'));

  it('キャンプの出る日は12時まで残る', () => {
    expect(row(booking('camp_stay', ['camp_2'], '2027-02-10'), 'camp_2', '2027-02-11')).toBe('←←←←←.........');
  });
  it('中日の10〜15時に別の予約があれば、滞在中で隠さず出す', () => {
    const lodge = booking('lodge_stay', ['lodge_a'], '2027-02-10', { nights: 2 });
    const dayUse = booking('lodge_day', ['lodge_a'], '2027-02-11', { hours: [13, 14] });
    for (const both of [[...lodge, ...dayUse], [...dayUse, ...lodge]]) {
      expect(row(both, 'lodge_a', '2027-02-11')).toBe('泊泊泊泊泊■■泊泊泊泊泊泊泊');
    }
  });
});

describe('日別の表：日帰りが翌日に「前泊」として出ない（翌日の本物の予約を隠さない）', () => {
  it('テニスは2日続きでも、それぞれの日の予約だけが出る', () => {
    const sat = booking('tennis_full', ['court_1'], '2027-01-09', { hours: [9, 10], name: '土曜' });
    const sun = booking('tennis_full', ['court_1'], '2027-01-10', { hours: [9, 10], name: '日曜' });
    const day = SV.roomDay([...sat, ...sun], 'court_1', '2027-01-10');
    expect(day[9]).toMatchObject({ carryover: false, record: { name: '日曜' } });
    expect(row(sat, 'court_1', '2027-01-10')).toBe('..............');
  });
  it('ロッジ日帰り・ふたみの日の共有サウナ・通常サウナの翌日は空く', () => {
    const list = [
      ...booking('lodge_day', ['lodge_a'], '2027-01-09', { hours: [10, 11, 12] }),
      ...booking('plan_sauna_futami', ['sauna_share'], '2027-01-09', { hours: [10, 11] }),
      ...booking('sauna_1', ['sauna'], '2027-01-09'),
    ];
    expect(row(list, 'lodge_a', '2027-01-10')).toBe('..............');
    expect(row(list, 'sauna', '2027-01-10')).toBe('..............');
    expect(row(list, 'sauna', '2027-01-09')).toBe('..■■..........');
  });
  it('1時間のマスに2件入っても、どちらも残す（早い方が先・一覧の並び順で変わらない）', () => {
    const [w, x, y] = [['W', 8, 9], ['X', 9, 10], ['Y', 10, 11]].map(([id, ...hours]) =>
      booking('tennis_full', ['court_1'], '2027-01-14', { id: id as string, hours: hours as number[] })[0]);
    const cells = (list: Rec[]) => {
      const day = SV.roomDay(list, 'court_1', '2027-01-14');
      return [8, 9, 10, 11].map(h => [day[h], ...day[h].also].map((i: any) => i.record.id).join('+'));
    };
    for (const list of [[w, x, y], [y, x, w], [x, w, y], [y, w, x]]) expect(cells(list)).toEqual(['W', 'W+X', 'X+Y', 'Y']);
  });
  it('枠の時刻は 9 / 0930 / 9:30 のどれでも読む', () => {
    const h = (raw: string) => SV.hoursByDate({ slots: [`court_1|2027-01-09|${raw}`] }, 'court_1', []);
    for (const raw of ['9', '0930', '9:30', '0900']) expect(h(raw)).toEqual({ '2027-01-09': [9] });
    expect(h('99')).toEqual({});
  });
});

describe('枠の記録が無い古い予約も、表から消さない', () => {
  it('宿泊はプランの時間から組み立てる', () => {
    const list = booking('stay_6', ['room_6_1'], '2027-02-10', { nights: 2, noSlots: true });
    expect(row(list, 'room_6_1', '2027-02-11')).toBe('泊泊泊泊泊泊泊泊泊泊泊泊泊泊');
    expect(row(list, 'room_6_1', '2027-02-12')).toBe('←←............');
  });
  it('日帰りに nights が入っていても、翌日には出さない', () => {
    const list = booking('day_27_am', ['room_27'], '2027-02-10', { nights: 1, noSlots: true });
    expect(row(list, 'room_27', '2027-02-10')).toBe('■■■■..........');
    expect(row(list, 'room_27', '2027-02-11')).toBe('..............');
  });
});

describe('予約追加の空き判定（送る枠と同じ規則で見る）', () => {
  const conflict = (list: Rec[], room: string, ds: string, planId: string, hours?: number[]): boolean =>
    SV.conflictingRooms(list, [room], ds, hours || hoursOf(planId)).length > 0;

  it.each([
    ['stay_6', 'room_6_1'], ['camp_stay', 'camp_2'], ['lodge_stay', 'lodge_a'],
  ])('①前の組が朝に出るだけの日は、今夜の %s を入れられる', (planId, room) => {
    const list = booking(planId, [room], '2027-02-10');
    expect(conflict(list, room, '2027-02-11', planId)).toBe(false);
  });
  it('②当日の午前だけ日帰りが入っている部屋は、今夜の宿泊を入れられる', () => {
    expect(conflict(booking('day_27_am', ['room_27'], '2027-01-09'), 'room_27', '2027-01-09', 'stay_27')).toBe(false);
  });
  it('③翌朝が埋まっている部屋の宿泊は入れられない', () => {
    expect(conflict(booking('day_exp_am', ['room_exp'], '2027-01-10'), 'room_exp', '2027-01-09', 'stay_exp')).toBe(true);
  });
  it('④同じ夜は入れられない。連泊の2日目の夜も同じ', () => {
    const list = booking('stay_6', ['room_6_1'], '2027-02-10', { nights: 2 });
    expect(conflict(list, 'room_6_1', '2027-02-10', 'stay_6')).toBe(true);
    expect(conflict(list, 'room_6_1', '2027-02-11', 'stay_6')).toBe(true);
    expect(conflict(list, 'room_6_1', '2027-02-12', 'stay_6')).toBe(false);
  });
  it('前の晩から朝に出る部屋の午前の日帰りは入れられない', () => {
    expect(conflict(booking('stay_27', ['room_27'], '2027-01-08'), 'room_27', '2027-01-09', 'day_27_am')).toBe(true);
    expect(conflict(booking('stay_27', ['room_27'], '2027-01-08'), 'room_27', '2027-01-09', 'day_27_pm')).toBe(false);
  });
  it('ロッジの日帰りは、連泊の中日には入れられない（入れ替わりの日には入れられる）', () => {
    const two = booking('lodge_stay', ['lodge_a'], '2027-02-10', { nights: 2 });
    expect(conflict(two, 'lodge_a', '2027-02-11', 'lodge_day', [13])).toBe(true);
    const swap = [...booking('lodge_stay', ['lodge_a'], '2027-02-10'), ...booking('lodge_stay', ['lodge_a'], '2027-02-11')];
    expect(conflict(swap, 'lodge_a', '2027-02-11', 'lodge_day', [13])).toBe(false);
  });
  it('埋まっている部屋だけを返す・日付が空なら空配列', () => {
    const list = booking('stay_6', ['room_6_2'], '2027-02-10');
    expect(SV.conflictingRooms(list, ['room_6_1', 'room_6_2'], '2027-02-10', hoursOf('stay_all'))).toEqual(['room_6_2']);
    expect(SV.conflictingRooms(list, ['room_6_2'], '', hoursOf('stay_6'))).toEqual([]);
  });
  it('ふたみの日の共有サウナは、通常のサウナの行とぶつかる', () => {
    const list = booking('plan_sauna_futami', ['sauna_share'], '2027-01-23', { hours: [10, 11] });
    expect(conflict(list, 'sauna', '2027-01-23', 'sauna_1')).toBe(true);
    expect(conflict(list, 'sauna', '2027-01-23', 'sauna_2')).toBe(false);
  });
});

describe('職員画面のプランで作る枠を、サーバがそのまま受ける', () => {
  const m = staffHtml.match(/const PLANS = (\[[\s\S]*?\n\]);/);
  // eslint-disable-next-line no-new-func
  const plans: any[] = m ? new Function('return ' + m[1])() : [];

  it('PLANS を読めている', () => expect(plans.length).toBeGreaterThan(30));
  it.each(plans.filter(p => p.id !== '__gcal__').map(p => [p.id, p]))('%s', (_id, p: any) => {
    const hours: number[] = p.slots === 'hourly' ? p.allowedHours : p.slots;
    const roomIds: string[] = p.id === 'stay_all' ? p.rooms : [p.rooms[0]];
    const start = '2027-01-09';
    const overnight = SV.isOvernightHours(hours);
    const result = canonicalizeReservation({
      inventoryVersion: 2,
      planId: p.id, roomIds, startDate: start,
      endDate: overnight ? SV.addDays(start, 1) : start,
      nights: overnight ? 1 : 0,
      slots: SV.planSlotKeys(hours, roomIds, start, /^tennis_/.test(p.id)),
    });
    expect(result).toMatchObject({ ok: true });
  });
});

describe('キャンプの区画変更：ほかの予約に取られている区画', () => {
  const mine = booking('camp_stay', ['camp_1'], '2027-02-05', { id: 'me' });

  it('①同じ日の1泊は埋まり', () => {
    expect(SV.campSitesTakenByOthers([...mine, ...booking('camp_stay', ['camp_3'], '2027-02-05')], 'me')).toEqual(['camp_3']);
  });
  it('②前の晩の組が昼に出る区画は空き。翌日から入る組の区画も空き', () => {
    const others = [...booking('camp_stay', ['camp_5'], '2027-02-04'), ...booking('camp_stay', ['camp_6'], '2027-02-06')];
    expect(SV.campSitesTakenByOthers([...mine, ...others], 'me')).toEqual([]);
  });
  it('③ほかの組の2泊目に当たる区画は埋まり', () => {
    expect(SV.campSitesTakenByOthers([...mine, ...booking('camp_stay', ['camp_7'], '2027-02-04', { nights: 2 })], 'me')).toEqual(['camp_7']);
  });
  it.each([1, 2])('複数区画（%i泊）でも、自分の区画は埋まりに入らない', nights => {
    const list = [
      ...booking('camp_stay', ['camp_2', 'camp_4'], '2027-02-05', { id: 'me', nights }),
      ...booking('camp_stay', ['camp_3'], '2027-02-05'),
    ];
    expect(SV.campSitesTakenByOthers(list, 'me')).toEqual(['camp_3']);
  });
});

describe('キャンプの区画変更：休止中の区画', () => {
  const NIGHTS = 2;
  const mine = booking('camp_stay', ['camp_1'], '2027-02-05', { id: 'me', nights: NIGHTS });
  const sites = ['camp_1', 'camp_2', 'camp_3'];

  it.each([
    ['camp_2|2027-02-05', true], ['camp_2|2027-02-06', true], ['camp_2|2027-02-07', false], ['camp_2|2027-02-07|9', true],
    ['camp_2|2027-02-07|15', false], ['camp_2|2027-02-08', false],
  ])('%s → %s（サーバと同じ。朝に出るだけの日の終日停止は当てない）', (entry, stopped) => {
    const isStopped = (room: string, date: string, hour: number, checkout: string) =>
      Availability.isFacilitySlotClosed([entry], room, date, hour, checkout);
    expect(SV.campSitesStopped(mine, 'me', sites, isStopped, '2027-02-07')).toEqual(stopped ? ['camp_2'] : []);
    const slots = [0, 1].flatMap(n => SV.planSlotKeys(hoursOf('camp_stay'), ['camp_2'], SV.addDays('2027-02-05', n)));
    const server = findClosedFacilitySlot(slots, businessCalendarFromData({ facilityClosed: [entry] }), ['2027-02-05', '2027-02-06']);
    expect(server !== null).toBe(stopped);
  });
});

describe('予約追加：時間を選ぶ前の部屋・ふたみの日が分からない時', () => {
  const HOURS = [9, 10, 11];
  const full = booking('tennis_full', ['court_2'], '2027-01-14', { hours: HOURS });
  const state = (entries: string[], room = 'court_1', list: Rec[] = full) => SV.roomBeforeHours(list, room, '2027-01-14', HOURS,
    (r: string, d: string, h?: number) => Availability.isFacilitySlotClosed(entries, r, d, h));

  it('休止・満室・時間を選ぶまで分からない、の3通り', () => {
    expect(state([])).toBe('choose');
    expect(state([], 'court_2')).toBe('full');
    expect(state(['court_1|2027-01-14'])).toBe('stopped');
    expect(state(HOURS.map(h => `court_1|2027-01-14|${h}`))).toBe('stopped');
    expect(state(['court_1|2027-01-14|9'])).toBe('choose');
    // 予約と休止で、空いている時間が1つも残らない
    expect(state(['court_1|2027-01-14|9'], 'court_1', booking('tennis_full', ['court_1'], '2027-01-14', { hours: [10, 11] }))).toBe('full');
  });
  it('ふたみの日：読めていない日は「分からない」。前に読めた一覧にある日はそのまま', () => {
    const days = new Set(['2027-01-25']);
    expect([true, false].map(loaded => SV.futamiState(days, loaded, '2027-01-25'))).toEqual([true, true]);
    expect([true, false].map(loaded => SV.futamiState(days, loaded, '2027-01-24'))).toEqual([false, null]);
  });
});

describe('端末の時刻帯で答えが変わらない', () => {
  // ★画面の判定が toISOString で日付を切っていて、日本の端末では必ず1日前を見ていた（区画変更）
  const script = `
    const SV = require(${JSON.stringify(SV_PATH)});
    const CAMP = ${JSON.stringify(hoursOf('camp_stay'))};
    const rec = (id, room, start) => ({ id, roomId: room, date: start,
      hoursByDate: SV.hoursByDate({ slots: SV.planSlotKeys(CAMP, [room], start) }, room, CAMP) });
    const list = [rec('me', 'camp_1', '2027-02-05'), rec('a', 'camp_3', '2027-02-05'), rec('b', 'camp_5', '2027-02-04')];
    console.log(JSON.stringify([new Date(2027, 0, 1).getTimezoneOffset(), SV.campSitesTakenByOthers(list, 'me'),
      SV.addDays('2027-02-28', 1), SV.dateLabel('2027-01-30'), SV.periodLabel('2026-12-31', '2027-01-01', true, 1)]));`;

  it.each([['Asia/Tokyo', -540], ['UTC', 0], ['America/Los_Angeles', 480]])('%s', (tz, offset) => {
    const out = JSON.parse(execFileSync(process.execPath, ['-e', script], { env: { ...process.env, TZ: tz as string } }).toString());
    expect(out).toEqual([offset, ['camp_3'], '2027-03-01', '2027年1月30日（土）', '2026年12月31日（木）〜2027年1月1日（金）・1泊']);
  });
});

describe('表を出してよいか', () => {
  it.each([
    [false, false, 'loading'], [false, true, 'failed'], [true, true, 'stale'], [true, false, 'ok'],
  ])('読めた内容あり=%s・直近失敗=%s → %s', (hasData, failed, want) => {
    expect(SV.boardState({ hasData, failed })).toBe(want);
  });
  it('赤い帯はいつの内容かを出す（日をまたいだら日付も）', () => {
    const at = new Date(2027, 0, 9, 8, 5);
    expect(SV.staleNotice(at, new Date(2027, 0, 9, 9, 0))).toContain('下の表は 8時05分 の内容です');
    expect(SV.staleNotice(at, new Date(2027, 0, 10, 9, 0))).toContain('下の表は 1月9日 8時05分 の内容です');
  });
  it('印刷した紙に残す時刻', () => {
    expect(SV.printStamp(new Date(2026, 11, 23, 20, 5), false)).toBe('12月23日 20時05分 時点');
    expect(SV.printStamp(new Date(2026, 11, 23, 20, 43), true)).toBe('12月23日 20時43分 時点（最新を確認できていません）');
  });
  it('あとから始めた読み込みが表に出たら、遅れて届いた古い返事は捨てる', () => {
    expect(SV.isNewerLoad(1, 2)).toBe(false);
    expect(SV.isNewerLoad(3, 2)).toBe(true);
    // 前の返事が先に届いたら使う（返事が更新の間隔より遅い回線でも、表が止まらない）
    expect(SV.isNewerLoad(1, 0)).toBe(true);
  });
});

describe('詳細とキャンセルの確認文', () => {
  it('予約番号：記録があればそれ、無い古い予約はサーバの採番と同じ形で補う', () => {
    expect(SV.displayIdOf({ id: 'abC12xyz', displayId: 'F-ZZZZZZ' })).toBe('F-ZZZZZZ');
    expect(SV.displayIdOf({ id: 'abC12xyz' })).toBe(generateDisplayId('abC12xyz'));
    expect(SV.displayIdOf({})).toBe('');
  });

  it('利用日：宿泊は泊数つき・日帰りは1日・終了日の無い古い予約は泊数から', () => {
    expect(SV.periodLabel('2027-02-10', '2027-02-12', true, 2)).toBe('2027年2月10日（水）〜2月12日（金）・2泊');
    expect(SV.periodLabel('2027-02-10', '2027-02-11', false, 1)).toBe('2027年2月10日（水）');
    expect(SV.periodLabel('2027-02-10', undefined, true, 2)).toBe('2027年2月10日（水）〜2月12日（金）・2泊');
  });
  it('部屋：複数なら「何部屋で1件か」を出す', () => {
    expect(SV.roomsLabel(['2号室'], '部屋')).toBe('2号室');
    expect(SV.roomsLabel(['2号室', '3号室'], '部屋')).toBe('2号室・3号室（2部屋で1件の予約）');
    expect([['camp_1', 'camp_2'], ['court_1'], ['room_27'], ['lodge_a']].map(x => SV.roomUnit(x))).toEqual(['区画', '面', '部屋', '部屋']);
  });

  const base = { name: '試験 太郎', startDate: '2027-02-10', endDate: '2027-02-12', overnight: true, nights: 2 };
  it('1部屋・メールあり', () => {
    const text: string = SV.cancelConfirmText({ ...base, roomNames: ['2号室'], unit: '部屋', hasEmail: true });
    expect(text).toContain('試験 太郎さんの予約を取り消します');
    expect(text).toContain('利用日：2027年2月10日（水）〜2月12日（金）・2泊');
    expect(text).toContain('施設：2号室\n');
    expect(text).toContain('キャンセルのメールが自動で届きます');
    expect(text).toContain('元に戻せません');
    expect(text).toContain('「日時・施設・プランを変更」');
  });
  it('複数部屋・メールなし', () => {
    const text: string = SV.cancelConfirmText({ ...base, roomNames: ['2号室', '3号室', '5号室'], unit: '部屋', hasEmail: false });
    expect(text).toContain('施設：2号室・3号室・5号室（3部屋すべて取り消し）');
    expect(text).toContain('メールは届きません');
    expect(text).not.toContain('自動で届きます');
  });
  it('予約番号と利用時間を出す（同じ日で時間だけ変わった予約に気づける）。無ければ行ごと出さない', () => {
    const text: string = SV.cancelConfirmText({ ...base, displayId: 'F-TEST01', timeText: '14:00 〜 15:00', roomNames: ['コートA'], unit: '面' });
    expect(text).toMatch(/\n予約番号：F-TEST01\n利用日：[^\n]+\n時間：14:00 〜 15:00\n施設：/);
    expect(SV.cancelConfirmText({ ...base, roomNames: ['2号室'] })).not.toMatch(/予約番号|時間：/);
  });
  it('氏名の無い予約でも文が壊れない', () => {
    expect(SV.cancelConfirmText({ ...base, name: '', roomNames: ['2号室'], hasEmail: false })).toMatch(/^この予約を取り消します/);
  });
});

describe('チェックインの印', () => {
  const a = booking('stay_6', ['room_6_1', 'room_6_2'], '2027-01-09', { id: 'A', name: '変更後' });
  const DAY = 24 * 60 * 60 * 1000;

  it('印は予約ID＋部屋に付く＝同じ予約の別の部屋には付かない。元の配列は書き換えない', () => {
    const out = SV.applyCheckins(a, { [SV.checkinKey(a[0])]: 1 });
    expect(out.map((r: Rec) => r.checkedIn)).toEqual([true, false]);
    expect(a[0].checkedIn).toBe(false);
  });
  it('予約の中身は常に今の一覧から：取り消し済みは出ない・別の端末の変更が出る', () => {
    const marks = { [SV.checkinKey(a[0])]: 1, '消えた予約|room_27': 1 };
    const out = SV.applyCheckins(a, marks);
    expect(out).toHaveLength(2);
    expect(out[0].name).toBe('変更後');
  });
  it('60日より古い印だけ捨てる', () => {
    const now = 100 * DAY;
    expect(SV.pruneCheckins({ old: now - 61 * DAY, keep: now - 60 * DAY }, now, 60)).toEqual({ keep: now - 60 * DAY });
  });
  it('壊れた控えでも落ちない（前の版の「予約の配列」も受け付けない）', () => {
    for (const bad of [null, '', '{', '[{"id":"x"}]', '"x"', '{"a":"文字"}']) expect(SV.parseCheckins(bad)).toEqual({});
    expect(SV.parseCheckins('{"a":5}')).toEqual({ a: 5 });
  });
});

describe('予約追加の再送（冪等キー）', () => {
  let n = 0;
  const makeKey = () => `key${++n}`;
  const payload = (over: Record<string, unknown> = {}) => ({
    planId: 'stay_27', roomIds: ['room_27'], slots: ['x'], startDate: '2027-01-09', endDate: '2027-01-10',
    customer: { name: '試験', phone: '000' }, guests: { adult: 1 }, note: '', ...over,
  });
  const fp = (over?: Record<string, unknown>) => SV.bookingFingerprint(payload(over));

  it('指紋は、日付だけでなく氏名・人数・備考の違いでも変わる', () => {
    expect(fp()).toBe(fp());
    for (const over of [{ startDate: '2027-01-30' }, { customer: { name: '別人', phone: '000' } }, { guests: { adult: 2 } }, { note: 'a' }]) {
      expect(fp(over)).not.toBe(fp());
    }
  });
  it('通信断・5xx のあとは同じキー。400・409・混雑制限なら新しいキー', () => {
    const first = SV.nextAttempt(null, fp(), makeKey);
    for (const status of [0, 500, 503]) {
      expect(SV.nextAttempt(SV.attemptAfterFailure(first, status), fp(), makeKey).key).toBe(first.key);
    }
    for (const status of [400, 409, 429]) {
      expect(SV.attemptAfterFailure(first, status)).toBeNull();
    }
    expect(SV.nextAttempt(null, fp(), makeKey).key).not.toBe(first.key);
  });
  it('登録できたか分からない送信が残っている間は、あとで400になってもキーを捨てない', () => {
    const first = SV.nextAttempt(null, fp(), makeKey);
    const second = SV.nextAttempt(SV.attemptAfterFailure(first, 0), fp({ note: '長すぎる備考' }), makeKey);
    expect(SV.attemptAfterFailure(second, 400)).toMatchObject({ key: first.key });
  });

  const resent = (over?: Record<string, unknown>) =>
    SV.nextAttempt(SV.attemptAfterFailure(SV.nextAttempt(null, fp(), makeKey), 0), fp(over), makeKey);
  it('同じ中身の再送は、登録済みの控えが返っても成功と扱う', () => {
    expect(SV.attemptResult(201, {}, resent())).toBe('created');
    expect(SV.attemptResult(200, {}, resent())).toBe('created');
    expect(SV.attemptResult(200, { replayed: true }, resent())).toBe('created');
  });
  it('中身を直した再送に、直す前の予約が返ったら成功と言わない（今のサーバ・前のサーバの両方）', () => {
    expect(SV.attemptResult(200, { replayed: true, contentDiffers: true }, resent({ note: 'b' }))).toBe('previous');
    expect(SV.attemptResult(200, {}, resent({ note: 'b' }))).toBe('previous');
    expect(SV.attemptResult(201, {}, resent({ note: 'b' }))).toBe('created'); // 1回目は届いていなかった
  });
});

describe('その日の件数（部屋の数でなく予約の数）', () => {
  const three = booking('stay_6', ['room_6_1', 'room_6_2', 'room_6_3'], '2027-01-09', { id: 'A', nights: 2 });
  const day = booking('day_27_am', ['room_27'], '2027-01-10', { id: 'B' });

  it('3部屋で1件の予約は1件。連泊の2日目も数え、朝に出るだけの日は数えない', () => {
    expect(SV.dayStats([...three, ...day], '2027-01-09').reservations).toBe(1);
    expect(SV.dayStats([...three, ...day], '2027-01-10').reservations).toBe(2);
    expect(SV.dayStats([...three, ...day], '2027-01-11').reservations).toBe(0);
  });
  it('チェックイン済みは、その予約の全部の部屋に印が付いた時だけ1件', () => {
    const marked = (n: number) => three.map((r, i) => ({ ...r, checkedIn: i < n }));
    expect([0, 1, 2, 3].map(n => SV.dayStats(marked(n), '2027-01-09').checkedIn)).toEqual([0, 0, 0, 1]);
  });
});

describe('休館日・施設の停止', () => {
  const cal = businessCalendarFromData({
    defaultClosedDays: [2], forceOpen: ['2027-01-19', '2027-01-20'], forceClosed: ['2027-01-15', '2027-01-20'],
  });
  it.each([
    ['定休日', '2027-01-12', true], ['臨時休業日', '2027-01-15', true], ['特別営業日', '2027-01-19', false],
    ['両方に入った日は休館', '2027-01-20', true], ['ふつうの日', '2027-01-13', false],
  ])('%s（サーバと同じ答え）', (_n, ds, want) => {
    expect(SV.isClosedDay(cal, ds)).toBe(want);
    expect(isClosedDay(ds as string, cal)).toBe(want);
  });
  it('読めていない日を営業日と断定しない', () => {
    expect(SV.dayNotice(null, false, '2027-01-13').state).toBe('unknown');
    expect(SV.dayNotice(null, false, '2027-01-13').text).toMatch(/休館日か、休止中の施設があるか確認できません/); // 休止も読めていない
    expect(SV.dayNotice(cal, false, '2027-01-13').state).toBe('unknown');
    expect(SV.dayNotice(cal, false, '2027-01-12').state).toBe('closed');
    expect(SV.dayNotice(cal, true, '2027-01-13')).toEqual({ state: 'open', text: '' });
    expect(SV.dayNotice(cal, true, '2027-01-15').text).toContain('臨時休業日');
  });
  it('プランに当たる停止の判定が、サーバの受付と一致する（朝に出るだけの日の終日停止は当てない）', () => {
    const cases: Array<[string, string, string]> = [
      ['stay_27', 'room_27', 'room_27|2027-01-13'], ['stay_27', 'room_27', 'room_27|2027-01-14'], ['stay_27', 'room_27', 'room_27|2027-01-14|8'],
      ['day_27_am', 'room_27', 'room_27|2027-01-13'], ['day_27_am', 'room_27', 'room_27|2027-01-13|14'],
      ['sauna_1', 'sauna', 'sauna_share|2027-01-13'], ['camp_stay', 'camp_1', 'camp_1|2027-01-14|12'],
    ];
    const seen = new Set<boolean>();
    for (const [planId, room, entry] of cases) {
      const hours = hoursOf(planId);
      const server = findClosedFacilitySlot(
        SV.planSlotKeys(hours, [room], '2027-01-13'), businessCalendarFromData({ facilityClosed: [entry] }), ['2027-01-13']) !== null;
      const stopped = (r: string, d: string, h: number, out: string) => Availability.isFacilitySlotClosed([entry], r, d, h, out);
      expect([entry, SV.stoppedRooms(stopped, [room], '2027-01-13', hours).length > 0]).toEqual([entry, server]);
      seen.add(server);
    }
    expect(seen.size).toBe(2);
  });
  it('テニスの帯：予約が残っている日は、定休日でも終日停止でもマスごとに描く', () => {
    expect([SV.courtRowMode(true, false, true), SV.courtRowMode(false, true, true), SV.courtRowMode(true, true, true)])
      .toEqual(['cells', 'cells', 'cells']);
    expect([SV.courtRowMode(true, true, false), SV.courtRowMode(false, true, false), SV.courtRowMode(false, false, false)])
      .toEqual(['closed', 'stopped', 'cells']);
  });
});

describe('時間の表記（在庫の「時」から作らない）', () => {
  const plain = (s: string) => s.replace(/\s/g, '').replace(/-/g, '〜');
  const indexHtml = readRoot('index.html');
  const fixed = Object.keys(RESERVATION_PLAN_RULES).filter(id => /^(day|midori|sauna)_/.test(id));

  it.each(fixed)('%s は、お客様の画面の時間と同じ', id => {
    const at = indexHtml.indexOf(`id: '${id}'`);
    const official = (indexHtml.slice(at).match(/timeRange: '([^']+)'/) || ['', '?'])[1];
    expect(plain(SV.planTimeLabel(id, hoursOf(id)).replace(/^[A-D] /, ''))).toBe(plain(official));
  });
  it.each(fixed.filter(id => /^(midori|sauna)_/.test(id)))('%s は、お客様へのメールの表記にも入っている', id => {
    expect(plain(planLabel(id))).toContain(plain(SV.planTimeLabel(id).replace(/^[A-D] /, '')));
  });
  it.each(['sauna_1', 'sauna_2', 'sauna_3', 'sauna_4'])('ふたみの日の %s 枠は、押さえている時間から決める', id => {
    const hours = hoursOf(id);
    const label: string = SV.planTimeLabel('plan_sauna_futami', hours.slice().reverse());
    expect(label).toBe(SV.planTimeLabel(id));
    const mail = futamiSaunaPlanLabel(hours.map(h => `sauna_share|2027-01-25|${h}`));
    expect(mail).toContain(`${label.slice(0, 1)}（${label.slice(2)}）`);
  });
  it('時間が決まっていないプランは空（呼ぶ側が枠から作る）', () => {
    for (const id of ['stay_6', 'camp_stay', 'lodge_day', 'tennis_full', 'unknown', undefined]) expect(SV.planTimeLabel(id, [10, 11])).toBe('');
    expect(SV.planTimeLabel('plan_sauna_futami', [10])).toBe('');
  });
  it('飛び飛びの枠を一続きに見せない', () => {
    expect(SV.hourRanges([14, 10])).toBe('10:00 〜 11:00、14:00 〜 15:00');
    expect(SV.hourRanges([10, 11, 12])).toBe('10:00 〜 13:00');
    expect(SV.hourRanges([])).toBe('');
    expect(SV.tennisRanges(['1500', '0900', '0930', '0930', '1530'])).toBe('09:00 〜 10:00、15:00 〜 16:00');
    expect(SV.tennisRanges(['0830'])).toBe('08:30 〜 09:00');
    expect(SV.tennisRanges(['壊れた値', undefined])).toBe('');
  });
});

describe('人数の表記が、お客様へのメール（format.ts）と同じ規則', () => {
  const G = (adult: any, elementary: any = 0, child: any = 0) => ({ adult, elementary, child });
  const mailText = (r: any) => formatPartyText({
    planId: r.planId, roomIds: r.roomIds, guests: r.guests, guestCount: r.guestCount,
    createdBy: r.enteredVia === 'public_form' ? 'web' : r.createdBy, sportGuestEstimate: r.pricing?.sportGuestEstimate,
  });
  const screenText = (r: any): string => {
    const { sites, people } = SV.partyInfo(r);
    return [sites && `区画数：${sites}区画`,
      people && (people.startsWith('目安') ? `ご利用予定人数（目安）：${people.slice(2)}` : `人数：${people}`)].filter(Boolean).join('\n');
  };

  it('プラン×入れ方×人数の全部の組み合わせで一致する', () => {
    const plans: Array<[string, string[]]> = [
      ['stay_6', ['room_6_1']], ['stay_all', ['room_27']], ['camp_stay', ['camp_1', 'camp_2', 'camp_3']], ['sauna_1', ['sauna']],
      ['plan_sauna_futami', ['sauna_share']], ['midori_am', ['midori']], ['tennis_full', ['court_1']], ['day_train_am', ['room_train']],
      ['lodge_day', ['lodge_a']], ['unknown', []],
    ];
    const guests = [undefined, null, G(1), G(0), G(2, 1), G(2, 1, 3), G(151), G('3'), G(1.5), G(100, 51)];
    const counts = [undefined, null, 1, 5, 9, 0, '4'];
    const ways = [{ createdBy: 'web' }, { createdBy: 'staff' }, { createdBy: 'staff', enteredVia: 'public_form' }, {}];
    let checked = 0;
    for (const [planId, roomIds] of plans) for (const g of guests) for (const guestCount of counts) for (const way of ways) {
      for (const sportGuestEstimate of [undefined, 0, 30]) {
        const r = { planId, roomIds, guests: g, guestCount, ...way, pricing: { total: 1, sportGuestEstimate } };
        expect({ r, text: screenText(r) }).toEqual({ r, text: mailText(r) });
        checked++;
      }
    }
    expect(checked).toBe(10 * 10 * 7 * 4 * 3);
  });
  it('聞いていないプランの adult:1 を「1名」と出さない', () => {
    for (const planId of ['midori_am', 'day_train_am', 'lodge_day', 'tennis_full']) {
      expect(SV.partyInfo({ planId, createdBy: 'web', guests: G(1) }).people).toBe('');
    }
  });
  it('区画IDを持たない古いキャンプの guestCount を「区画」とも「名」とも出さない', () => {
    expect(SV.partyInfo({ planId: 'camp_stay', isCamp: true, roomIds: ['camp'], guestCount: 3, createdBy: 'web', guests: G(1) }))
      .toEqual({ sites: 0, people: '' });
  });
  it('詳細の人数：「変更」で入れ替えた後も、残してある元の人数を出す（1名だけは既定値と見分けられない）', () => {
    const rebooked = { planId: 'lodge_day', createdBy: 'staff', enteredVia: 'public_form' };
    expect(SV.partyInfo({ ...rebooked, guests: G(5) }).people).toBe('');
    expect(SV.peopleText({ ...rebooked, guests: G(5) })).toBe('5名');
    expect(SV.peopleText({ ...rebooked, createdBy: 'web', guests: G(2, 1, 1) })).toBe('4名');
    expect(SV.peopleText({ ...rebooked, guests: G(1) })).toBe('聞いていません');
    expect(SV.peopleText({ planId: 'stay_6', createdBy: 'web', guests: G(2) })).toBe('中学生以上2名');
    for (const guests of [undefined, null, 'x', G('3'), G(151), G(100, 51)]) {
      expect(SV.peopleText({ ...rebooked, guests })).toBe('聞いていません');
    }
    expect(staffHtml).toContain('peopleText: SV.peopleText(r)');
    expect(staffHtml).toContain('escapeHtml(res.peopleText)');
  });
});

describe('金額の食い違い・先の日付', () => {
  it('画面の金額と違う時だけ1行出す。数でない値は出さない', () => {
    const r = (claimedTotal: any, over = {}) => ({ pricing: { total: 1000 }, pricingMismatch: { claimedTotal, computedTotal: 1000 }, ...over });
    expect(SV.pricingNote(r(5000))).toBe('お客様の画面では5,000円と出ていました');
    expect(SV.pricingNote(r(5000, { enteredVia: 'public_form' }))).toBe('職員が入力した画面では5,000円と出ていました');
    for (const bad of [1000, '<b>5000</b>', NaN, Infinity, null, undefined]) expect(SV.pricingNote(r(bad))).toBe('');
    expect(SV.pricingNote({ pricing: { total: 1000 } })).toBe('');
  });
  it('1年より先（366日〜）だけ、年を読ませる', () => {
    const at = (n: number) => SV.farFutureText(SV.addDays('2027-01-09', n), '2027-01-09');
    expect([at(0), at(364), at(365)]).toEqual(['', '', '']);
    expect(at(366)).toContain('2028年1月10日');
  });
});

describe('エラーの日本語', () => {
  it('サーバの入力チェックが返すコードは、全部日本語になる', () => {
    const src = ['validation', 'reservationPlans'].map(f => readRoot(`functions/src/lib/${f}.ts`)).join('\n').replace(/^\s*(\/\/|\*).*$/gm, '');
    const codes = Array.from(new Set(Array.from(src.matchAll(/error: '([a-zA-Z_]+)'/g)).map(m => m[1])));
    expect(codes.length).toBeGreaterThan(25);
    for (const code of [...codes, 'closed_day', 'facility_closed', 'futami_day_requires_shared_sauna', 'not_futami_day']) {
      expect([code, SV.apiErrorText(code)]).toEqual([code, expect.stringMatching(/[ぁ-ん]/)]);
    }
  });
  it('知らないコードは空（画面がコードをそのまま出す）', () => {
    for (const code of ['brand_new_error', 'constructor', undefined, null]) expect(SV.apiErrorText(code)).toBe('');
  });
  it('入力欄の長さの上限が、サーバの上限と同じ', () => {
    for (const [id, max] of [['addName', 50], ['addKana', 50], ['addPhone', 20], ['addNote', 500], ['addAddress1', 100], ['addAddress2', 100]]) {
      expect((staffHtml.match(new RegExp(`id="${id}"[^>]*maxlength="(\\d+)"`)) || [])[1]).toBe(String(max));
    }
  });
  it('人数の上限が、サーバの上限と同じ。空欄・0・小数・上限超えは 0（受けない）', () => {
    const max = Number((readRoot('functions/src/lib/validation.ts').match(/const MAX_GUESTS = (\d+);/) || [])[1]);
    expect(SV.GUESTS_MAX).toBe(max);
    expect((staffHtml.match(/id="addCount" min="1" max="(\d+)"/) || [])[1]).toBe(String(max));
    expect(['1', '8', String(max)].map(SV.guestsFromInput)).toEqual([1, 8, max]);
    for (const bad of ['', ' ', '0', '-5', '1.5', 'abc', String(max + 1), undefined]) expect(SV.guestsFromInput(bad)).toBe(0);
  });
  it('ふたみの日の料金表示が、料金表（docs/pricing.json）と同じ', () => {
    const price: number = JSON.parse(readRoot('docs/pricing.json')).sauna.futamiDay.price;
    expect((staffHtml.match(/const FUTAMI_SAUNA = \{ price: '([^']+)'/) || [])[1]).toBe(`1名${price.toLocaleString('en-US')}円（2〜8名）`);
  });
});

describe('変更履歴', () => {
  const nameOf = {
    plan: (id: string) => `<${id}>`, room: (id: string) => id, visit: (v: string) => v || '',
    payment: (v: string) => ({ paid: 'お支払い済み', unpaid: '未払い' } as any)[v] || '記録しない',
  };
  const lines = (log: any): string[] => SV.auditLines(log, nameOf);
  const stay = { planId: 'stay_6', roomIds: ['room_6_1'], startDate: '2027-02-10', endDate: '2027-02-11', nights: 1 };
  const full = {
    customer: { name: '試験', phone: '000' }, guests: { adult: 2, elementary: 0, child: 0 }, guestCount: null,
    note: null, saunaVisit: null, pricingTotal: 2310,
  };

  it('入れ替え：変わった所だけを、前 → 後で出す', () => {
    const out = lines({
      action: 'rebook', before: { ...stay, ...full },
      after: { ...stay, ...full, startDate: '2027-02-17', endDate: '2027-02-19', nights: 2, note: '遅れて到着',
        customer: { name: '試験', phone: '111' }, guests: { adult: 3, elementary: 0, child: 0 }, pricingTotal: 4620 },
    });
    expect(out).toEqual([
      '日時・施設・プランの変更：2027年2月10日（水）〜2月11日（木）・1泊 <stay_6> → 2027年2月17日（水）〜2月19日（金）・2泊 <stay_6>',
      '人数：中学生以上2名 → 中学生以上3名', '電話番号：000 → 111', '備考：なし → 遅れて到着', '請求金額：2,310円 → 4,620円',
    ]);
  });
  it('日付・施設・プランが同じ入れ替え（時間だけの変更など）は、「同じ → 同じ」と出さない', () => {
    const court = { planId: 'tennis_full', roomIds: ['court_1'], startDate: '2027-05-10', endDate: '2027-05-10', nights: 0 };
    expect(lines({ action: 'rebook', before: court, after: court })).toEqual([
      '日時・施設・プランの変更：2027年5月10日（月） <tennis_full>（日付・施設・プランは同じです。時間を変えたかどうかは、この履歴に残っていません）',
    ]);
    expect(lines({ action: 'rebook', before: court, after: { ...court, roomIds: ['court_2'] } })[0]).not.toContain('同じです');
    expect(lines({ action: 'rebook', before: { ...court, slotsCount: 2 }, after: { ...court, slotsCount: 4 } })[0])
      .toContain('同じです。利用時間の長さが変わっています）');
    // 時間を選べないプラン（宿泊など）で人数だけ変えた時は、時間の話をしない
    expect(lines({ action: 'rebook', before: { ...stay, ...full }, after: { ...stay, ...full, guests: { adult: 3 } } })[0])
      .toMatch(/（日付・施設・プランは同じです）$/);
  });
  it('前の版の履歴（項目が無い）は、「なし」から変わったと書かない', () => {
    expect(lines({ action: 'rebook', before: stay, after: { ...stay, startDate: '2027-02-17', endDate: '2027-02-18' } })).toHaveLength(1);
    expect(lines({ action: 'change_camp_sites', before: { roomIds: ['camp_1'] }, after: { roomIds: ['camp_2'] } })).toEqual(['区画の変更：camp_1 → camp_2']);
  });
  it('内容の修正・取り消し・知らない種類', () => {
    expect(lines({
      action: 'update', before: { status: 'confirmed', note: 'a', customer: full.customer, payment: { status: 'unpaid' } },
      after: { payment: { status: 'paid' } },
    })).toEqual(['お支払い：未払い → お支払い済み']);
    expect(lines({ action: 'cancel', before: { status: 'confirmed' }, after: { status: 'cancelled' } })).toEqual(['予約を取り消し']);
    expect(lines({ action: 'new_action', before: null, after: null })).toEqual(['new_action']);
    const same = { roomIds: ['camp_1'], pricingTotal: 790 };
    expect(lines({ action: 'change_camp_sites', before: same, after: same })).toEqual(['区画の変更（変わった項目なし）']);
  });
});

describe('臨時休業日・特別営業日に足す日', () => {
  const T = '2027-01-09';
  const cal = (over = {}) => ({ defaultClosedDays: [2], forceOpen: [], forceClosed: [], ...over });
  const add = (c: any, field: string, from: string, to: string, single = false) => SV.forceDatesToAdd(c, field, from, to, T, single);

  it('一括休業：定休日は飛ばす。ただし特別営業日になっている定休曜日は閉める。登録済みは足さない', () => {
    expect(add(cal(), 'forceClosed', '2027-02-22', '2027-02-26').dates).toEqual(['2027-02-22', '2027-02-24', '2027-02-25', '2027-02-26']);
    expect(add(cal({ forceOpen: ['2027-02-23'], forceClosed: ['2027-02-24'] }), 'forceClosed', '2027-02-22', '2027-02-26'))
      .toMatchObject({ dates: ['2027-02-22', '2027-02-23', '2027-02-25', '2027-02-26'], wasOpen: ['2027-02-23'] });
  });
  it('一括営業：定休日だけ。臨時休業日に入っている日は知らせる', () => {
    expect(add(cal({ forceClosed: ['2027-02-23', '2027-02-24'] }), 'forceOpen', '2027-02-15', '2027-02-28'))
      .toMatchObject({ dates: ['2027-02-16', '2027-02-23'], inClosed: ['2027-02-23'] });
  });
  it('日付1つなら曜日を問わない', () => {
    expect(add(cal(), 'forceClosed', '2027-02-23', '2027-02-23', true).dates).toEqual(['2027-02-23']);
    expect(add(cal(), 'forceOpen', '2027-02-24', '2027-02-24', true).dates).toEqual(['2027-02-24']);
  });
  it('過ぎた日・逆さの期間・365日を超える登録は止める。今日と、ちょうど365日は通す', () => {
    expect(add(cal(), 'forceClosed', '2027-01-08', '2027-01-20').error).toContain('過ぎた日付');
    expect(add(cal(), 'forceClosed', T, T, true).error).toBe('');
    expect(add(cal(), 'forceClosed', '2027-02-02', '2027-02-01').error).toContain('期間を正しく');
    const none = cal({ defaultClosedDays: [] });
    expect(SV.FORCE_DATES_MAX).toBe(FORCE_DATES_MAX);
    expect(add(none, 'forceClosed', T, SV.addDays(T, 364))).toMatchObject({ error: '' });
    expect(add(none, 'forceClosed', T, SV.addDays(T, 365)).error).toContain('365日分まで');
  });
  it('保存が届いたかの照合：並び順と版は見ない。1つでも違えば届いていない', () => {
    const sent = cal({ forceClosed: ['2027-01-28', '2027-01-27'], facilityClosed: ['midori|2027-01-22'], version: 3 });
    expect(SV.sameCalendar(sent, { ...sent, forceClosed: ['2027-01-27', '2027-01-28'], version: 4 })).toBe(true);
    for (const diff of [{ defaultClosedDays: [] }, { forceOpen: ['2027-01-26'] }, { forceClosed: ['2027-01-28'] }, { facilityClosed: undefined }]) {
      expect([diff, SV.sameCalendar(sent, { ...sent, ...diff })]).toEqual([diff, false]);
    }
  });
  it('遅れて届いた古い版を見分ける。版を返さないサーバでは捨てない', () => {
    const older = (next?: number, current?: number) => SV.isOlderCalendar({ version: next }, { version: current });
    expect([older(3, 4), older(4, 4), older(5, 4), older(undefined, 4), older(3, undefined)]).toEqual([true, false, false, false, false]);
  });
  it('保存前の確認：矛盾の件数と、確認しきれなかったこと', () => {
    expect(SV.calendarConflictText({ count: 0, affected: [] })).toBe('');
    expect(SV.calendarConflictText({ count: 0, affected: [], truncated: true })).toContain('全部は確認できていません');
    const some = SV.calendarConflictText({ count: 6, affected: ['A', 'B', 'C', 'D', 'E', 'F'].map(x => ({ displayId: x })), truncated: true });
    expect(some).toContain('予約6件と矛盾します（予約番号 A、B、C、D、E ほか）');
    expect(some).toContain('全部は確認できていません');
  });
});

// ─────────────────────────────────────────
// 画面とのつながり
// ─────────────────────────────────────────
const fnBody = (html: string, name: string): string => {
  const m = html.match(new RegExp(`\\n(?:async )?function ${name}\\([^)]*\\) \\{([\\s\\S]*?)\\n\\}`));
  if (!m) throw new Error(`${name} が見つからない`);
  return m[1];
};

describe('staff.html とのつながり', () => {
  it('表の描き直しが、予約追加の日付欄に触らない（30秒ごとの更新で違う日に戻る）', () => {
    expect(fnBody(staffHtml, 'render')).not.toContain("'addDate'");
  });
  it('予約追加を開く時は、日付を入れてから空きを判定する', () => {
    const body = fnBody(staffHtml, 'openAddForm');
    const setDate = body.indexOf("getElementById('addDate').value =");
    const judge = body.indexOf('onRoomChange();');
    expect(setDate).toBeGreaterThan(-1);
    expect(judge).toBeGreaterThan(setDate);
  });
  it('画面から通信する先が、CSP の connect-src に全部入っている', () => {
    const csp = (staffHtml.match(/connect-src ([^;]+);/) as RegExpMatchArray)[1];
    const hosts = Array.from(staffHtml.matchAll(/fetch\('(https:\/\/[^/']+)/g)).map(x => x[1]);
    expect(hosts.length).toBeGreaterThan(0);
    for (const h of hosts) expect(csp.split(' ')).toContain(h);
  });
  it('予約そのものを端末に書かない（書くのはチェックインの印だけ）。古い控えは起動時に消す', () => {
    const writes = Array.from(staffHtml.matchAll(/localStorage\.setItem\((\w+)/g)).map(x => x[1]);
    expect(writes).toEqual(['CHECKIN_KEY']);
    expect(staffHtml).toMatch(/const CHECKIN_KEY = 'futami_checkin_v1';/);
    expect(staffHtml).toMatch(/const STORAGE_KEY = 'futami_reservations_v3';/);
    expect(staffHtml).toContain('localStorage.removeItem(STORAGE_KEY)');
  });
  it('登録中はボタンを止め、冪等キーを付けて送る', () => {
    const body = fnBody(staffHtml, 'submitReservation');
    expect(body).toMatch(/^\s*if \(ADD_SUBMITTING\) return;/);
    expect(body).toContain("'X-Idempotency-Key': attempt.key");
    expect(body).toMatch(/finally \{\s*setAddSubmitting\(false\);/);
  });
  it('案内を出す時に、前の表示のタイマーを止める', () => {
    expect(fnBody(staffHtml, 'showToast')).toContain('clearTimeout(toastTimer);');
  });
});

describe('3つの職員画面に共通する線', () => {
  it.each([
    ['staff.html', staffHtml, 'loadGcalData'], ['staff2.html', staff2Html, 'loadData'], ['staff_tennis.html', tennisHtml, 'loadData'],
  ])('%s：読めていない時は表を描く前に戻る・古い返事を捨てる', (_f, html, loadFn) => {
    expect(html).toMatch(/<script src="assets\/js\/staff-view\.js\?v=\d{8}"><\/script>/);
    const render = fnBody(html, 'render');
    const guard = render.search(/if \((?:message|boardMessage) !== null\) \{[\s\S]*?return;/);
    expect(guard).toBeGreaterThan(-1);
    expect(guard).toBeLessThan(render.indexOf('<th'));
    const load = fnBody(html, loadFn);
    expect(load).toContain('const seq = ++LOAD_SEQ;');
    expect(load).toMatch(/LOAD_FAILED = true;[\s\S]*render\(\);/);
  });
  it.each([['staff2.html', staff2Html], ['staff_tennis.html', tennisHtml]])('%s：印刷ボタンは読めているかを確かめてから刷る', (_f, html) => {
    expect(html).toContain('onclick="printBoard()"');
    expect(html).not.toContain('onclick="window.print()"');
  });
  it('予約の変更画面へ、人数とオプションを渡す（渡さないと変更のたびに既定値へ戻る）', () => {
    for (const key of ['guests:', 'guestCount:', 'saunaOptions:', 'sportGuestEstimate:']) expect(bookHtml).toContain(key);
  });
});
