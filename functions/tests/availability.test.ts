// 空き状況レベル判定（2026-08-01 運営要望②）
//
// pricing.test.ts と同じく、フロント側の純粋関数ライブラリを Node から読んで検証する。

// eslint-disable-next-line @typescript-eslint/no-var-requires
const Availability = require('../../assets/js/availability.js');

import { execFileSync } from 'child_process';
import {
  BusinessCalendar,
  businessCalendarFromData,
  findClosedFacilitySlot,
  isFacilitySlotClosed as serverIsFacilitySlotClosed,
} from '../src/lib/businessDays';
import { isBookingSlotEnded } from '../src/lib/bookingCutoff';
import {
  RESERVATION_PLAN_RULES,
  canonicalizeReservation,
  lodgeConflictGroups,
  lodgeConflictKeys,
  lodgeMidDaysFromOwners,
} from '../src/lib/reservationPlans';

const level = (free: number, total: number): string =>
  Availability.dayAvailabilityLevel(free, total);

describe('サウナ（4枠）— 運営要望②の受け入れ条件', () => {
  it('4枠すべて空き → ◎（ok）', () => expect(level(4, 4)).toBe('ok'));
  it('1枠埋まった時点で ○（few）', () => expect(level(3, 4)).toBe('few'));
  it('2枠埋まった時点で △（some）', () => expect(level(2, 4)).toBe('some'));
  it('残り1枠で ▲ 残りわずか（last）', () => expect(level(1, 4)).toBe('last'));
  it('満員で ×（full）', () => expect(level(0, 4)).toBe('full'));

  it('旧実装のバグ（2枠空きでも◎）が再発しないこと', () => {
    expect(level(2, 4)).not.toBe('ok');
  });
});

describe('1プランしかない施設（キャンプ場・6畳日帰り・厨房）', () => {
  it('空きは ◎ のまま（▲に化けない＝判定順の保証）', () => {
    expect(level(1, 1)).toBe('ok');
  });
  it('埋まれば ×', () => expect(level(0, 1)).toBe('full'));
});

describe('2プランの施設（ロッジ・テニス）', () => {
  it('2枠空き → ◎', () => expect(level(2, 2)).toBe('ok'));
  it('残り1枠 → ▲（○より強く出す。few より last を優先）', () => {
    expect(level(1, 2)).toBe('last');
  });
  it('0枠 → ×', () => expect(level(0, 2)).toBe('full'));
});

describe('5プランの施設（27畳・体験学習室・研修室）', () => {
  it.each([
    [5, 'ok'],
    [4, 'few'],
    [3, 'some'],
    [2, 'some'],
    [1, 'last'],
    [0, 'full'],
  ])('空き%i枠 → %s', (free, expected) => {
    expect(level(free as number, 5)).toBe(expected);
  });
});

describe('異常値は「空きあり」と誤認させない（満室側に倒す）', () => {
  it.each([
    ['total=0', 0, 0],
    ['total が負', 1, -1],
    ['free が負', -1, 4],
    ['free が NaN', NaN, 4],
    ['total が NaN', 2, NaN],
    ['free が undefined', undefined, 4],
    ['total が undefined', 2, undefined],
    ['free が null', null, 4],
  ])('%s → full', (_name, free, total) => {
    expect(level(free as any, total as any)).toBe('full');
  });

  it('free が total を超えていても ◎ に丸める（データ不整合で落ちない）', () => {
    expect(level(9, 4)).toBe('ok');
  });
});

describe('levelLabel', () => {
  it('全レベルに日本語ラベルがある', () => {
    expect(Availability.levelLabel('ok')).toBe('空きあり');
    expect(Availability.levelLabel('few')).toBe('やや空きあり');
    expect(Availability.levelLabel('some')).toBe('半分ほど埋まり');
    expect(Availability.levelLabel('last')).toBe('残りわずか');
    expect(Availability.levelLabel('full')).toBe('満室');
    expect(Availability.levelLabel('closed')).toBe('定休日');
    expect(Availability.levelLabel('unknown')).toBe('確認中');
  });

  it('未知のレベルは「確認中」に落とす', () => {
    expect(Availability.levelLabel('nonexistent')).toBe('確認中');
  });

  it('dayAvailabilityLevel が返す全値にラベルが存在する', () => {
    const produced = new Set<string>();
    for (let total = 1; total <= 6; total++) {
      for (let free = 0; free <= total; free++) produced.add(level(free, total));
    }
    produced.forEach(l => {
      expect(Object.prototype.hasOwnProperty.call(Availability.LEVEL_LABELS, l)).toBe(true);
    });
  });
});

// ─────────────────────────────────────────────
// 施設ごとの停止（facilityClosed）— 公開ページ側の純粋関数
// ─────────────────────────────────────────────
//
// 2026-08-02 追加。運営要望「サウナだけをその日は予約不可にしたい」。
// index.html の isSlotFree() / isTennisSlotFree() / getAvailabilityLevel() が
// この関数を呼ぶ（HTML の <script> にロジックを増やさない現場の掟）。
//
// ★このブロックで最も大事なのは末尾のパリティテスト：
//   フロントとサーバで判定がずれると「画面では空きに見えるのに予約すると400」になる。

const frontClosed = (
  facilityClosed: unknown,
  roomId: unknown,
  date: unknown,
  hour?: unknown,
): boolean => Availability.isFacilitySlotClosed(facilityClosed, roomId, date, hour);

/** サウナ A〜D の時（index.html PLANS / functions の reservationPlans.ts と一致） */
const SAUNA_PLANS: Array<[string, number[]]> = [
  ['A 10:00-12:00', [10, 11]],
  ['B 12:30-14:30', [12, 13, 14]],
  ['C 15:00-17:00', [15, 16]],
  ['D 17:30-19:30', [17, 18, 19]],
];
const D = '2026-09-20';

describe('availability.js isFacilitySlotClosed — 終日停止', () => {
  const cal = [`sauna|${D}`];

  it.each(SAUNA_PLANS)('サウナ%sの全時間が止まる', (_name, hours) => {
    for (const h of hours) expect(frontClosed(cal, 'sauna', D, h)).toBe(true);
  });

  it('別日・別施設は止まらない', () => {
    expect(frontClosed(cal, 'sauna', '2026-09-21', 10)).toBe(false);
    expect(frontClosed(cal, 'room_27', D, 10)).toBe(false);
    expect(frontClosed(cal, 'camp_1', D, 14)).toBe(false);
  });

  it('hour 未指定でも終日停止なら true（カレンダーの日セル判定用）', () => {
    expect(frontClosed(cal, 'sauna', D)).toBe(true);
    expect(frontClosed(cal, 'sauna', D, null)).toBe(true);
  });
});

describe('availability.js isFacilitySlotClosed — 時間指定の停止', () => {
  const cal = [`sauna|${D}|10`];

  it('10時だけ止まり12時は空いている', () => {
    expect(frontClosed(cal, 'sauna', D, 10)).toBe(true);
    expect(frontClosed(cal, 'sauna', D, '10')).toBe(true);
    expect(frontClosed(cal, 'sauna', D, 11)).toBe(false);
    expect(frontClosed(cal, 'sauna', D, 12)).toBe(false);
  });

  it('A枠だけがカレンダーから消える（B/C/D は残る）', () => {
    const blocked = SAUNA_PLANS.filter(([, hours]) =>
      hours.some(h => frontClosed(cal, 'sauna', D, h)));
    expect(blocked.map(([name]) => name)).toEqual(['A 10:00-12:00']);
  });

  it('hour 未指定は時間指定の停止に当たらない', () => {
    expect(frontClosed(cal, 'sauna', D)).toBe(false);
    expect(frontClosed(cal, 'sauna', D, null)).toBe(false);
  });

  it('テニスの HHMM キーは先頭2桁を時として扱う', () => {
    const tennis = [`court_1|${D}|8`];
    expect(frontClosed(tennis, 'court_1', D, '0800')).toBe(true);
    expect(frontClosed(tennis, 'court_1', D, '0830')).toBe(true);
    expect(frontClosed(tennis, 'court_1', D, '0900')).toBe(false);
    expect(frontClosed([`court_1|${D}`], 'court_1', D, '2130')).toBe(true);
  });
});

describe('availability.js — サウナ連動（sauna ⇄ sauna_share）', () => {
  // ふたみの日（毎月23日前後）は同じ物理サウナを sauna_share で運用する。
  // 片方の停止指定がもう片方に効かないと、ふたみの日だけ予約できてしまう。
  it('sauna の停止が sauna_share に効く', () => {
    expect(frontClosed([`sauna|${D}`], 'sauna_share', D, 10)).toBe(true);
    expect(frontClosed([`sauna|${D}|15`], 'sauna_share', D, 15)).toBe(true);
    expect(frontClosed([`sauna|${D}|15`], 'sauna_share', D, 16)).toBe(false);
  });

  it('sauna_share の停止が sauna に効く', () => {
    expect(frontClosed([`sauna_share|${D}`], 'sauna', D, 17)).toBe(true);
    expect(frontClosed([`sauna_share|${D}|17`], 'sauna', D, 17)).toBe(true);
    expect(frontClosed([`sauna_share|${D}|17`], 'sauna', D, 18)).toBe(false);
  });

  it('連動はサウナ限定（他施設に波及しない）', () => {
    expect(frontClosed([`room_6_1|${D}`], 'room_6_2', D, 10)).toBe(false);
    expect(frontClosed([`lodge_a|${D}`], 'lodge_b', D, 16)).toBe(false);
    expect(frontClosed([`court_1|${D}`], 'court_2', D, '0800')).toBe(false);
  });
});

describe('availability.js — 導入前と同じ動作に倒す（回帰・防御）', () => {
  it.each([
    ['未設定(undefined)', undefined],
    ['null', null],
    ['空配列', []],
    ['配列でない文字列', `sauna|${D}`],
    ['オブジェクト', { 0: `sauna|${D}` }],
    ['数値', 0],
  ])('facilityClosed が %s なら常に false', (_name, fc) => {
    expect(frontClosed(fc, 'sauna', D, 10)).toBe(false);
    expect(frontClosed(fc, 'sauna', D)).toBe(false);
  });

  it('roomId / date が空なら false', () => {
    expect(frontClosed([`sauna|${D}`], '', D, 10)).toBe(false);
    expect(frontClosed([`sauna|${D}`], 'sauna', '', 10)).toBe(false);
    expect(frontClosed([`sauna|${D}`], null, D, 10)).toBe(false);
  });

  it('壊れた要素は無視し、有効な要素だけが効く', () => {
    const dirty = ['', 'sauna', 123, null, undefined, { a: 1 },
                   `sauna|${D}|99`, `sauna|${D}|abc`, `sauna|${D}|10`];
    expect(() => frontClosed(dirty, 'sauna', D, 10)).not.toThrow();
    expect(frontClosed(dirty, 'sauna', D, 10)).toBe(true);
    expect(frontClosed(dirty, 'sauna', D, 11)).toBe(false);
  });

  it('既存 API を壊していない（dayAvailabilityLevel / levelLabel が健在）', () => {
    expect(typeof Availability.isFacilitySlotClosed).toBe('function');
    expect(level(4, 4)).toBe('ok');
    expect(Availability.levelLabel('full')).toBe('満室');
  });
});

// ─────────────────────────────────────────────
// ★パリティ：assets/js/availability.js ⇄ functions/src/lib/businessDays.ts
// ─────────────────────────────────────────────
//
// 本番の流れ：Firestore の生データ → businessCalendarFromData で正規化 → GET /businessCalendar
//            → index.html が保持 → availability.js が判定
// サーバは同じ正規化済みカレンダーで createReservation を判定する。
// よって「正規化済みカレンダー」に対しては両者が完全一致していなければならない。

/** 生データを本番と同じ経路で正規化し、両実装に同じ入力を与えて突き合わせる */
function parity(rawEntries: unknown[], roomId: string, date: string, hour: unknown): boolean {
  const cal: BusinessCalendar = businessCalendarFromData({ facilityClosed: rawEntries });
  const server = serverIsFacilitySlotClosed(roomId, date, hour as any, cal);
  const front = frontClosed(cal.facilityClosed, roomId, date, hour);
  expect({ where: `${roomId}|${date}|${String(hour)}`, front })
    .toEqual({ where: `${roomId}|${date}|${String(hour)}`, front: server });
  return server;
}

describe('パリティ：フロントとサーバが同じ入力で同じ判定を返す', () => {
  const ENTRY_SETS: Array<[string, unknown[]]> = [
    ['空', []],
    ['sauna 終日', [`sauna|${D}`]],
    ['sauna 10時', [`sauna|${D}|10`]],
    ['sauna B枠(12/13/14)', [`sauna|${D}|12`, `sauna|${D}|13`, `sauna|${D}|14`]],
    ['sauna_share 終日', [`sauna_share|${D}`]],
    ['sauna_share 17時', [`sauna_share|${D}|17`]],
    ['court_1 終日', [`court_1|${D}`]],
    ['court_1 8時', [`court_1|${D}|8`]],
    ['court_wall 終日', [`court_wall|${D}`]],
    ['room_27 終日', [`room_27|${D}`]],
    ['lodge_a 別日', [`lodge_a|2026-09-21`]],
    ['0時/23時', [`room_27|${D}|0`, `room_27|${D}|23`]],
    ['混在', [`sauna|${D}|10`, `court_1|${D}`, `camp_3|2026-09-21|14`]],
    // ↓ 正規化で全部捨てられるはずの生データ（捨て漏れがあれば両者がずれる）
    ['不正のみ', ['', 'sauna', `sauna|2026-02-30`, `sauna|${D}|24`, `sauna|${D}|08`,
                  `nonexistent|${D}`, 123, null, `sauna|${D}|10|x`]],
    ['不正+有効', [`sauna|${D}|08`, `sauna|${D}|24`, `sauna|${D}|17`]],
  ];

  const PROBES: Array<[string, string, unknown]> = [
    ['sauna', D, 10], ['sauna', D, '10'], ['sauna', D, 11], ['sauna', D, 12],
    ['sauna', D, 8], ['sauna', D, 17], ['sauna', D, 19], ['sauna', D, 0], ['sauna', D, 23],
    ['sauna', D, null], ['sauna', D, undefined],
    ['sauna', '2026-09-21', 10], ['sauna', '2026-09-19', 10],
    ['sauna_share', D, 10], ['sauna_share', D, 12], ['sauna_share', D, 17],
    ['sauna_share', D, null],
    ['court_1', D, '0800'], ['court_1', D, '0830'], ['court_1', D, '0900'],
    ['court_1', D, '2130'], ['court_1', D, null],
    ['court_2', D, '0800'], ['court_wall', D, '1800'],
    ['room_27', D, 8], ['room_27', D, 0], ['room_27', D, 23], ['room_27', D, null],
    ['camp_1', D, 14], ['camp_3', '2026-09-21', 14],
    ['lodge_a', D, 16], ['lodge_a', '2026-09-21', 8], ['lodge_b', '2026-09-21', 8],
    ['midori', D, 8], ['room_kitchen', D, 21],
    // 壊れた時間指定
    ['sauna', D, ''], ['sauna', D, '24'], ['sauna', D, '-1'], ['sauna', D, 'abc'],
    ['sauna', D, 8.5], ['sauna', D, true],
  ];

  it.each(ENTRY_SETS)('%s：全プローブでフロント＝サーバ', (_name, entries) => {
    for (const [roomId, date, hour] of PROBES) parity(entries, roomId, date, hour);
  });

  it('プラン単位でも一致：findClosedFacilitySlot ≠ null ⇔ フロントがどれかのスロットを閉じる', () => {
    const cases: Array<[string, unknown[], string[]]> = [
      ['A枠 / sauna 10時停止', [`sauna|${D}|10`], [`sauna|${D}|10`, `sauna|${D}|11`]],
      ['B枠 / sauna 10時停止', [`sauna|${D}|10`], [`sauna|${D}|12`, `sauna|${D}|13`, `sauna|${D}|14`]],
      ['D枠 / sauna 終日停止', [`sauna|${D}`], [`sauna|${D}|17`, `sauna|${D}|18`, `sauna|${D}|19`]],
      ['ふたみの日A枠 / sauna 終日停止', [`sauna|${D}`], [`sauna_share|${D}|10`, `sauna_share|${D}|11`]],
      ['ふたみの日A枠 / sauna 12時停止', [`sauna|${D}|12`], [`sauna_share|${D}|10`, `sauna_share|${D}|11`]],
      ['通常サウナ / sauna_share 終日停止', [`sauna_share|${D}`], [`sauna|${D}|15`, `sauna|${D}|16`]],
      ['テニス30分 / court_1 終日停止', [`court_1|${D}`], [`court_1|${D}|0800`, `court_1|${D}|0830`]],
      ['テニス30分 / court_1 8時停止', [`court_1|${D}|8`], [`court_1|${D}|0830`, `court_1|${D}|0900`]],
      ['テニス30分 / court_1 8時停止・9時枠', [`court_1|${D}|8`], [`court_1|${D}|0900`, `court_1|${D}|0930`]],
      ['連泊 / lodge_a 翌日停止', [`lodge_a|2026-09-21`], [`lodge_a|${D}|16`, `lodge_a|2026-09-21|8`]],
      ['無関係', [`sauna|${D}`], [`room_27|${D}|8`, `room_27|${D}|9`]],
      ['停止なし', [], [`sauna|${D}|10`, `sauna|${D}|11`]],
    ];
    for (const [name, entries, slots] of cases) {
      const cal = businessCalendarFromData({ facilityClosed: entries });
      const server = findClosedFacilitySlot(slots, cal) !== null;
      const front = slots.some(k => {
        const p = k.split('|');
        return frontClosed(cal.facilityClosed, p[0], p[1], p[2]);
      });
      expect({ name, front }).toEqual({ name, front: server });
    }
  });

  it('★安全側の不変条件：サーバが閉じる枠をフロントが開けて見せることは無い', () => {
    // これが破れると「画面では空きに見えるのに予約すると400」が起きる。
    // 正規化を通さない生データ（手動編集・古い保存値）でも成立させる。
    const RAW: unknown[][] = [
      [`sauna|${D}`], [`sauna|${D}|10`], [`sauna|${D}|08`], [`sauna|${D}|0`],
      [`sauna|2026-02-30`], [`nonexistent|${D}`], [`SAUNA|${D}`],
      [`sauna|${D}|10|extra`], ['sauna'], [''], [123 as any], [null as any],
      [`court_1|${D}|8`], [`court_1|${D}`], [`sauna_share|${D}|17`],
    ];
    let serverClosedHits = 0;
    for (const entries of RAW) {
      const cal: BusinessCalendar = {
        defaultClosedDays: [], forceOpen: [], forceClosed: [],
        facilityClosed: entries as string[],
      };
      for (const [roomId, date, hour] of PROBES) {
        const server = serverIsFacilitySlotClosed(roomId, date, hour as any, cal);
        const front = frontClosed(entries, roomId, date, hour);
        if (server) {
          serverClosedHits++;
          expect({ entries, roomId, date, hour, front }).toEqual(
            { entries, roomId, date, hour, front: true });
        }
      }
    }
    // 空振り（サーバが一度も閉じない＝不変条件が素通り）にならないことを保証する
    expect(serverClosedHits).toBeGreaterThan(10);
  });

  // 唯一の非対称：生データのゼロ埋め hour。
  // 契約は「hour はゼロ埋めしない 0〜23」なのでサーバは "08" を捨て、フロントは 8時として読む。
  // ずれる向きは「フロントが余計に閉じる」＝画面から消えるだけで 400 にはならない安全側。
  // かつ本番には到達しない（POST が 400・GET も businessCalendarFromData で落とす）ことを固定する。
  it('生データのゼロ埋め hour "08" は両者で解釈が違うが、本番データには到達しない', () => {
    const raw = [`sauna|${D}|08`];
    const unnormalized: BusinessCalendar = {
      defaultClosedDays: [], forceOpen: [], forceClosed: [], facilityClosed: raw,
    };
    // 生のままだと解釈が割れる（フロントだけが閉じる＝安全側）
    expect(serverIsFacilitySlotClosed('sauna', D, 8, unnormalized)).toBe(false);
    expect(frontClosed(raw, 'sauna', D, 8)).toBe(true);
    // ただし正規化を通すと消えるので、フロントが受け取る値にはそもそも入らない
    const cal = businessCalendarFromData({ facilityClosed: raw });
    expect(cal.facilityClosed).toEqual([]);
    expect(frontClosed(cal.facilityClosed, 'sauna', D, 8)).toBe(false);
    expect(serverIsFacilitySlotClosed('sauna', D, 8, cal)).toBe(false);
  });
});

describe('休館日前日の宿泊はチェックアウト 8:00（2026-10-21 運営要望）', () => {
  // 定休日＝火曜。2026-10-27 は火曜、2026-10-26 は月曜。
  const closedTue = (d: string): boolean => new Date(d + 'T00:00:00Z').getUTCDay() === 2;
  const early = (pt: string, start: string, nights: number, fn: unknown = closedTue) =>
    Availability.earlyCheckoutDate(pt, start, nights, fn);

  it('月曜泊（翌日が休館日）→ チェックアウト日を返す', () => {
    expect(early('stay', '2026-10-26', 1)).toBe('2026-10-27');
  });
  it('ロッジ（stay_simple）も対象', () => {
    expect(early('stay_simple', '2026-10-26', 1)).toBe('2026-10-27');
  });
  it('連泊はチェックアウト日で判定（土曜から3泊→火曜アウト）', () => {
    expect(early('stay', '2026-10-24', 3)).toBe('2026-10-27');
    expect(early('stay', '2026-10-24', 2)).toBeNull();
  });
  it('翌日が営業日なら null', () => {
    expect(early('stay', '2026-10-28', 1)).toBeNull();
  });
  it('キャンプ泊・日帰り・サウナは対象外', () => {
    expect(early('camp', '2026-10-26', 1)).toBeNull();
    expect(early('day_all', '2026-10-26', 1)).toBeNull();
    expect(early('sauna', '2026-10-26', 1)).toBeNull();
  });
  it('臨時休館も渡された判定関数どおりに効く（曜日を決め打ちしない）', () => {
    const forceClosed = (d: string): boolean => d === '2026-12-31';
    expect(early('stay', '2026-12-30', 1, forceClosed)).toBe('2026-12-31');
    expect(early('stay', '2026-10-26', 1, forceClosed)).toBeNull();
  });
  it('月末・年末をまたぐ日付計算', () => {
    const only = (target: string) => (d: string): boolean => d === target;
    expect(early('stay', '2026-10-31', 1, only('2026-11-01'))).toBe('2026-11-01');
    expect(early('stay', '2026-12-31', 1, only('2027-01-01'))).toBe('2027-01-01');
  });
  it('壊れた入力は null（注意書きを出さないだけ・例外を投げない）', () => {
    expect(early('stay', '', 1)).toBeNull();
    expect(early('stay', '2026/10/26', 1)).toBeNull();
    expect(early('stay', '2026-10-26', 0)).toBeNull();
    expect(early('stay', '2026-10-26', 1.5)).toBeNull();
    expect(early('stay', '2026-10-26', 1, null)).toBeNull();
    expect(early('stay', '2026-10-26', 1, () => { throw new Error('x'); })).toBeNull();
  });
  it('お客様向けの文言', () => {
    expect(Availability.EARLY_CHECKOUT_TIME).toBe('8:00');
    expect(Availability.earlyCheckoutMessage('2026-10-27'))
      .toBe('チェックアウト日の10月27日は休館日のため、チェックアウトは午前8:00となります（通常は10:00）。ご了承のうえご予約ください。');
  });
});

// ─────────────────────────────────────────────
// 2026-12-23：確認へ進む前の点検・ロッジの中日・前泊のチェックアウト日
// サーバに同じ判定がある物は、同じ入力で同じ答えになることを突き合わせる。
// ─────────────────────────────────────────────

const hoursOf = (from: number, to: number): number[] =>
  Array.from({ length: to - from + 1 }, (_, i) => from + i);
const slotKeysOf = (room: string, date: string, hours: Array<number | string>): string[] =>
  hours.map(h => `${room}|${date}|${h}`);
const nextDay = (date: string, n: number): string =>
  new Date(Date.parse(date + 'T00:00:00Z') + n * 86400e3).toISOString().slice(0, 10);

describe('枠が終わったかの判定（areSlotsEnded）', () => {
  const day = '2026-12-24';
  const jst = (time: string, date = day): Date => new Date(`${date}T${time}:00+09:00`);

  it('最後の枠の終わりちょうどから「終了」。始まった後・終わる前は終了ではない', () => {
    expect(Availability.areSlotsEnded(day, [8, 9, 10, 11], jst('08:30'))).toBe(false);
    expect(Availability.areSlotsEnded(day, [8, 9, 10, 11], jst('11:59'))).toBe(false);
    expect(Availability.areSlotsEnded(day, [8, 9, 10, 11], jst('12:00'))).toBe(true);
    expect(Availability.areSlotsEnded(day, ['0900', '0930'], jst('09:59'))).toBe(false);
    expect(Availability.areSlotsEnded(day, ['0900', '0930'], jst('10:00'))).toBe(true);
  });

  it('★サーバの isBookingSlotEnded と同じ答え（前日・当日・翌日の30分ごと）', () => {
    const cases: Array<[string, Array<number | string>]> = [
      ['room_27', hoursOf(8, 11)], ['room_27', hoursOf(8, 21)], ['lodge_a', [10]], ['sauna', [12, 13, 14]],
      ['court_1', ['0830', '0900']], ['court_1', ['2100', '2130']],
    ];
    for (const [room, hours] of cases) {
      for (let min = -1440; min <= 2880; min += 30) {
        const now = new Date(jst('00:00').getTime() + min * 60000);
        expect([room, hours, min, Availability.areSlotsEnded(day, hours, now)])
          .toEqual([room, hours, min, isBookingSlotEnded(slotKeysOf(room, day, hours), now)]);
      }
    }
  });

  it('読めない入力では止めない', () => {
    for (const hours of [[], null, ['x'], 'hourly']) {
      expect(Availability.areSlotsEnded(day, hours, jst('23:59'))).toBe(false);
    }
    expect(Availability.areSlotsEnded('', [8], jst('23:59'))).toBe(false);
  });
});

describe('日帰り・サウナを止める理由（bookingBlockReason）', () => {
  const day = '2027-01-15';
  const reason = (over: Record<string, any> = {}) => Availability.bookingBlockReason({
    roomIds: ['room_27'], date: day, hours: [8, 9, 10, 11], now: new Date('2026-12-23T09:00:00+09:00'),
    isSauna: false, isStaff: false, occupied: new Set(), facilityClosed: [], ...over,
  });

  it('空いていれば止めない。別の部屋・別の時間の予約では止めない', () => {
    expect(reason()).toBeNull();
    expect(reason({ occupied: new Set([`room_exp|${day}|8`, `room_27|${day}|12`]) })).toBeNull();
  });
  it('1枠でも埋まっていれば予約済み（選んだ部屋のどれかが埋まっていても同じ）', () => {
    expect(reason({ occupied: new Set([`room_27|${day}|11`]) })).toBe('taken');
    expect(reason({ roomIds: ['room_6_1', 'room_6_2'], occupied: new Set([`room_6_2|${day}|8`]) })).toBe('taken');
  });
  it('サウナは通常（sauna）とふたみの日（sauna_share）のどちらの枠でも予約済み', () => {
    const occupied = new Set([`sauna_share|${day}|10`]);
    expect(reason({ roomIds: ['sauna'], hours: [10, 11], isSauna: true, occupied })).toBe('taken');
    expect(reason({ roomIds: ['sauna_share'], hours: [15, 16], isSauna: true, occupied: new Set([`sauna|${day}|15`]) })).toBe('taken');
  });
  it('受付停止・終了済み。職員は終了済みでは止めないが、停止と予約済みでは止める', () => {
    const facilityClosed = [`room_27|${day}`];
    const ended = new Date(`${day}T12:00:00+09:00`);
    expect(reason({ facilityClosed })).toBe('closed');
    expect(reason({ facilityClosed, isStaff: true })).toBe('closed');
    expect(reason({ now: ended })).toBe('ended');
    expect(reason({ now: ended, isStaff: true })).toBeNull();
    expect(reason({ isStaff: true, occupied: new Set([`room_27|${day}|8`]) })).toBe('taken');
  });
});

describe('時間を選ぶプランで、もう予約できない時間（blockedHours）', () => {
  const day = '2027-01-15';
  const blocked = (over: Record<string, any>) => Availability.blockedHours({
    roomIds: ['court_1'], date: day, hours: [], now: new Date('2026-12-23T09:00:00+09:00'),
    isStaff: false, occupied: new Set(), facilityClosed: [], lodgeMidDays: new Set(), ...over,
  });

  it('テニスは前半・後半どちらの30分が埋まっていても外す。選んだコートのどれかでも同じ', () => {
    const hours = ['0830', '0900', '1000', '2100'];
    expect(blocked({ hours, occupied: new Set([`court_1|${day}|0930`]) })).toEqual(['0900']);
    expect(blocked({ hours, roomIds: ['court_1', 'court_2'], occupied: new Set([`court_2|${day}|2130`]) })).toEqual(['2100']);
    expect(blocked({ hours, occupied: new Set([`court_3|${day}|0900`]) })).toEqual([]);
  });
  it('停止した時間・終わった時間も外す（職員は終わった時間を残す）', () => {
    const now = new Date(`${day}T10:00:00+09:00`);
    expect(blocked({ hours: ['0900', '0930', '1500'], facilityClosed: [`court_1|${day}|15`] })).toEqual(['1500']);
    expect(blocked({ hours: ['0900', '0930', '1500'], now })).toEqual(['0900']); // 0930 は始まっているだけ＝残す
    expect(blocked({ hours: ['0900', '0930', '1500'], now, isStaff: true })).toEqual([]);
  });
  it('ロッジは、連泊の中日なら全部外す', () => {
    const lodge = { roomIds: ['lodge_a'], hours: [10, 13] };
    expect(blocked({ ...lodge, occupied: new Set([`lodge_a|${day}|13`]) })).toEqual([13]);
    expect(blocked({ ...lodge, lodgeMidDays: new Set([`lodge_a|${day}`]) })).toEqual([10, 13]);
    expect(blocked({ ...lodge, lodgeMidDays: new Set([`lodge_b|${day}`]) })).toEqual([]);
  });
});

describe('★ロッジの中日：画面とサーバが同じ答えを出す', () => {
  const START = '2027-01-08';
  /** 連泊1件ぶんの枠（チェックイン16時・翌朝9時台まで） */
  const stay = (room: string, start: string, nights: number): string[] =>
    hoursOf(0, nights - 1).flatMap(n => [
      ...slotKeysOf(room, nextDay(start, n), hoursOf(16, 23)), ...slotKeysOf(room, nextDay(start, n + 1), hoursOf(0, 9)),
    ]);
  const serverBlocks = (plan: string, room: string, start: string, nights: number, owners: Map<string, string>): boolean =>
    lodgeConflictKeys(lodgeConflictGroups(plan, [room], start, nextDay(start, nights)), owners).length > 0;

  it('連泊：日帰りがどの日のどの1時間でも、サーバと一致する', () => {
    const dayHours = RESERVATION_PLAN_RULES.lodge_day.hours as number[];
    for (const nights of [1, 2, 3]) {
      for (let d = 0; d <= nights; d++) {
        for (const hour of dayHours) {
          const key = `lodge_a|${nextDay(START, d)}|${hour}`;
          const front = Availability.isLodgeStayBlocked(new Set([key]), 'lodge_a', START, nights);
          expect([nights, key, front]).toEqual([nights, key, serverBlocks('lodge_stay', 'lodge_a', START, nights, new Map([[key, 'r1']]))]);
          expect(Availability.isLodgeStayBlocked(new Set([key]), 'lodge_b', START, nights)).toBe(false);
        }
      }
    }
  });

  it('ロッジ以外の部屋では何も止めない', () => {
    expect(Availability.isLodgeStayBlocked(new Set(['room_27|2027-01-09|10']), 'room_27', START, 3)).toBe(false);
  });

  it('日帰り：サーバが返す中日の印を見れば、サーバの判定と一致する（入れ替わり日は受けられる）', () => {
    // A棟＝3泊の1件／B棟＝1泊ずつ別の予約が続く
    const owners = new Map<string, string>([
      ...stay('lodge_a', START, 3).map(k => [k, 'r1'] as [string, string]),
      ...stay('lodge_b', START, 1).map(k => [k, 'r2'] as [string, string]),
      ...stay('lodge_b', nextDay(START, 1), 1).map(k => [k, 'r3'] as [string, string]),
    ]);
    const midDays = new Set(lodgeMidDaysFromOwners(owners));
    expect([...midDays]).toEqual(['lodge_a|2027-01-09', 'lodge_a|2027-01-10']);
    for (const room of ['lodge_a', 'lodge_b']) {
      for (let d = -1; d <= 4; d++) {
        const date = nextDay(START, d);
        expect([room, date, Availability.isLodgeMidDay(midDays, room, date)])
          .toEqual([room, date, serverBlocks('lodge_day', room, date, 0, owners)]);
      }
    }
  });

  it('自分の予約の枠から取り出した中日は、サーバが返す印と同じ書き方（職員の変更で印を外すため）', () => {
    for (const nights of [1, 2, 3]) {
      const slots = stay('lodge_b', START, nights);
      expect(Availability.lodgeMidDaysFromSlots(slots))
        .toEqual(lodgeMidDaysFromOwners(new Map(slots.map(k => [k, 'r1'] as [string, string]))));
    }
    expect(Availability.lodgeMidDaysFromSlots(['room_27|2027-01-09|9', 'room_27|2027-01-09|16'])).toEqual([]);
    expect(Availability.lodgeMidDaysFromSlots(undefined)).toEqual([]);
  });

  it('印が無い（古いサーバ）なら、中日ではない扱い', () => {
    expect(Availability.isLodgeMidDay(new Set(), 'lodge_a', '2027-01-09')).toBe(false);
    expect(Availability.isLodgeMidDay(undefined, 'lodge_a', '2027-01-09')).toBe(false);
  });
});

describe('★終日停止とチェックアウト日：画面とサーバ（findClosedFacilitySlot の3引数）が同じ答えを出す', () => {
  const START = '2027-01-08';
  const plans: Array<[string, string]> = [['stay_27', 'room_27'], ['lodge_stay', 'lodge_a'], ['camp_stay', 'camp_1']];

  it.each(plans)('%s：前日〜翌々日の終日・時間指定の停止', (planId, room) => {
    const hours = RESERVATION_PLAN_RULES[planId].hours as number[];
    for (const nights of [1, 2]) {
      const slots = hoursOf(0, nights - 1).flatMap(n =>
        hours.map(h => `${room}|${nextDay(START, h < hours[0] ? n + 1 : n)}|${h}`));
      const result = canonicalizeReservation({
        planId, roomIds: [room], slots, startDate: START, endDate: nextDay(START, nights), nights,
      });
      if (!result.ok) throw new Error(JSON.stringify(result));
      for (let d = -1; d <= nights + 1; d++) {
        for (const suffix of ['', '|8', '|14', '|20']) {
          const entry = `${room}|${nextDay(START, d)}${suffix}`;
          const cal = businessCalendarFromData({ facilityClosed: [entry] });
          const front = slots.some(k => {
            const [r, date, hour] = k.split('|');
            return Availability.isFacilitySlotClosed([entry], r, date, hour, nextDay(START, nights));
          });
          expect([nights, entry, front])
            .toEqual([nights, entry, findClosedFacilitySlot(result.value.slots, cal, result.value.serviceDates) !== null]);
        }
      }
    }
  });
});

describe('サウナの人数の範囲（clampSaunaGuests）', () => {
  it('ふたみの日は2〜8名・通常は1〜8名', () => {
    expect([0, 1, 2, 8, 9].map(n => Availability.clampSaunaGuests(n, true))).toEqual([2, 2, 2, 8, 8]);
    expect([0, 1, 2, 8, 9].map(n => Availability.clampSaunaGuests(n, false))).toEqual([1, 1, 2, 8, 8]);
  });
});

describe('完了画面に出す内容の決め方（readSubmitResult）', () => {
  const A = { body: 'A', view: { name: 'a' }, tries: 1 };
  const B = { body: 'B', view: { name: 'b' }, tries: 1 };
  const read = (status: number, data: any, body: string, sent: any[], isChange = false) =>
    Availability.readSubmitResult(status, data, body, sent, isChange);

  it('新しく成立した時は、今回の内容', () => {
    expect(read(201, {}, 'A', [A])).toEqual({ differs: false, view: A.view });
    expect(read(201, {}, 'B', [A, B])).toEqual({ differs: false, view: B.view });
  });
  it('サーバが「中身が違う」と言ったら、先に送った内容', () => {
    expect(read(200, { replayed: true, contentDiffers: true }, 'B', [A, B])).toEqual({ differs: true, view: A.view });
  });
  it('サーバが「同じ中身の再送」と言ったら、控えに別の内容があっても今回の内容', () => {
    expect(read(200, { replayed: true }, 'B', [A, B])).toEqual({ differs: false, view: B.view });
  });
  it('先に送った内容が2通りあって決められない時は、詳細を出さない', () => {
    const C = { body: 'C', view: { name: 'c' }, tries: 1 };
    expect(read(200, { replayed: true, contentDiffers: true }, 'C', [A, B, C])).toEqual({ differs: true, view: null });
  });
  it('古いサーバ（replayed なしの 200）：今回の中身を前にも送っていたら、詳細を出さない', () => {
    expect(read(200, {}, 'B', [A, B])).toEqual({ differs: true, view: A.view }); // A→B＝成立したのは A
    expect(read(200, {}, 'A', [{ ...A, tries: 2 }, B])).toEqual({ differs: true, view: null }); // A→B→A
    expect(read(200, {}, 'B', [A, { ...B, tries: 2 }])).toEqual({ differs: true, view: null }); // A→B→B
    // 今のサーバは「中身が違う」と言い切るので、今までどおり決められる
    expect(read(200, { replayed: true, contentDiffers: true }, 'A', [{ ...A, tries: 2 }, B])).toEqual({ differs: true, view: B.view });
  });
  it('変更モードの 200 は再送ではない', () => {
    expect(read(200, {}, 'B', [A, B], true)).toEqual({ differs: false, view: B.view });
  });
});

// ─────────────────────────────────────────────
// 2026-12-23（2回目）：公園の今・受付終了・部屋の選び方の案内
// ─────────────────────────────────────────────

describe('公園の今（jstNow）と締切は、端末の時間帯で変わらない', () => {
  it('日付の境目と、0時からの分', () => {
    expect(Availability.jstNow(new Date('2026-12-31T15:00:00Z'))).toEqual({ date: '2027-01-01', year: 2027, month: 0, minutes: 0 });
    expect(Availability.jstNow(new Date('2026-12-31T14:59:00Z'))).toEqual({ date: '2026-12-31', year: 2026, month: 11, minutes: 1439 });
  });

  it('本物の Node を別の時間帯で動かしても、同じ答え', () => {
    // process.env.TZ はテストの中で変えても効かないので、別プロセスで見る
    const code = `
      const a = require(${JSON.stringify(require.resolve('../../assets/js/availability.js'))});
      const at = s => new Date(s);
      console.log(JSON.stringify([
        a.jstNow(at('2026-12-24T01:00:00+09:00')),
        a.isSaunaLeadTimeClosed([15, 16], '2026-12-24', at('2026-12-24T11:00:00+09:00')),
        a.isSaunaLeadTimeClosed([15, 16], '2026-12-24', at('2026-12-24T11:01:00+09:00')),
      ]))`;
    for (const TZ of ['America/New_York', 'Europe/London', 'Asia/Shanghai', 'Asia/Tokyo']) {
      const out = execFileSync(process.execPath, ['-e', code], { env: { ...process.env, TZ }, encoding: 'utf8' });
      expect([TZ, JSON.parse(out)]).toEqual([TZ, [{ date: '2026-12-24', year: 2026, month: 11, minutes: 60 }, false, true]]);
    }
  });
});

describe('当日の開始が過ぎたか（areStartsPassed）', () => {
  it('時間が決まっているプランは1つでも、時間を選ぶプランは全部過ぎたら受けられない', () => {
    const passed = (starts: any, minutes: number, pick: boolean) => Availability.areStartsPassed(starts, minutes, pick);
    expect(passed([8, 9, 10, 11], 8 * 60 + 29, false)).toBe(false); // 8時の枠は 8:30 開始
    expect(passed([8, 9, 10, 11], 8 * 60 + 30, false)).toBe(true);
    expect(passed([10, 15], 10 * 60, true)).toBe(false);
    expect(passed([10, 15], 15 * 60, true)).toBe(true);
    expect(passed(['0830', '2100'], 20 * 60 + 59, true)).toBe(false);
    expect(passed(['0830', '2100'], 21 * 60, true)).toBe(true);
    for (const starts of [[], null, 'hourly']) expect(passed(starts, 1439, true)).toBe(false);
  });
});

describe('枠が実際に始まる分（slotStartMinutes）', () => {
  it('8時の枠だけ 8:30。ほかの時と、テニスの HHMM はそのまま', () => {
    expect([0, 7, 8, '8', 9, 21].map(Availability.slotStartMinutes)).toEqual([0, 420, 510, 510, 540, 1260]);
    expect(['0830', '0900', '2130'].map(Availability.slotStartMinutes)).toEqual([510, 540, 1290]);
  });
});

describe('検索の定員（planCapacity / planCapacityText）', () => {
  const caps: Record<string, number | null> = { a: 3, b: 3, big: 20, court_wall: null };
  const capacityOf = (id: string) => caps[id];
  const cap = (plan: any) => Availability.planCapacity(plan, capacityOf);
  const text = (plan: any, guests: number) => Availability.planCapacityText(plan, capacityOf, guests);

  it('全室パックは決まった定員・まとめて取れるプランは合計・それ以外は一番大きい部屋', () => {
    expect(cap({ rooms: ['a', 'b'], maxCapacity: 52 })).toBe(52);
    expect(cap({ rooms: ['a', 'b'], allowMultiSelect: true })).toBe(6);
    expect(cap({ rooms: ['a', 'b'], planType: 'camp' })).toBe(6);
    expect(cap({ rooms: ['a', 'b'] })).toBe(3); // 1室だけ選ぶプラン（6畳日帰り・ロッジ）
    expect(cap({ rooms: ['court_wall'] })).toBe(0);
  });
  it('空いている部屋を渡すと、まとめて取れるプランはその部屋だけで足す', () => {
    const free = (plan: any, rooms: string[]) => Availability.planCapacity(plan, capacityOf, rooms);
    expect(free({ rooms: ['a', 'b'], allowMultiSelect: true }, ['b'])).toBe(3);
    expect(free({ rooms: ['a', 'b'], planType: 'camp' }, [])).toBe(0);
    expect(free({ rooms: ['a', 'b'], maxCapacity: 52 }, ['a', 'b'])).toBe(52);
    expect(free({ rooms: ['a', 'b'] }, ['b'])).toBe(3);
  });
  it('まとめて取れるプランは、1室ぶんと必要な室数も書く', () => {
    expect(text({ rooms: ['big'] }, 5)).toBe('定員20名');
    expect(text({ rooms: ['a', 'b'], maxCapacity: 52 }, 40)).toBe('定員52名');
    expect(text({ rooms: ['a', 'b'], allowMultiSelect: true }, 3)).toBe('定員 1室3名（全2室で6名）');
    expect(text({ rooms: ['a', 'b'], planType: 'camp' }, 4)).toBe('定員 1区画3名（全2区画で6名）／4名なら2区画以上をお選びください');
  });
  it('室数が足りない時の案内（roomShortageText）', () => {
    const short = (selected: number, guests: number) => Availability.roomShortageText('6畳', 3, selected, 4, guests);
    expect([short(1, 3), short(2, 6), short(4, 12)]).toEqual(['', '', '']);
    expect(short(1, 4)).toBe('6畳は1室3名までです（合計4名）。あと1室を、上の「部屋を選択」で追加してください。');
    expect(short(1, 12)).toContain('あと3室を');
    expect(short(4, 13)).toBe('6畳は全4室で12名までです（合計13名）。人数を減らすか、ほかの宿泊プランをお選びください。');
  });
});

describe('部屋カードを押した時の動き（roomCardAction）', () => {
  const action = (multi: boolean, free: boolean, selected: boolean) => Availability.roomCardAction(multi, free, selected);
  it('複数選択：空きは足す/外す。埋まっている部屋は、選択中の時だけ外せる', () => {
    expect(action(true, true, false)).toBe('toggleRoomMulti');
    expect(action(true, true, true)).toBe('toggleRoomMulti');
    expect(action(true, false, true)).toBe('toggleRoomMulti');
    expect(action(true, false, false)).toBe('');
  });
  it('1室だけ選ぶ：空いている別の部屋へだけ移れる', () => {
    expect(action(false, true, false)).toBe('changeRoom');
    expect(action(false, false, false)).toBe('');
    expect(action(false, false, true)).toBe('');
  });
});

describe('泊数の案内（nightsNotice）', () => {
  const notice = (o: any) => Availability.nightsNotice({ lowered: false, who: '', others: [], ...o });
  it('0泊・1泊・複数泊・上限いっぱい', () => {
    expect(notice({ free: 0 })).toBe('この日は空きがありません。別の日をお選びください。');
    expect(notice({ free: 0, who: 'お選びの部屋', others: ['3号室'] })).toBe('お選びの部屋は、この日は空きがありません。3号室なら空いています。');
    expect(notice({ free: 1 })).toBe('この日程は最大 1泊まで予約可能です');
    expect(notice({ free: 3, who: 'お選びの2室', others: ['5号室', '6号室'], lowered: true }))
      .toBe('泊数を 3泊に変更しました。お選びの2室は最大 3泊まで予約可能です。5号室・6号室なら続けて泊まれます');
    expect(notice({ free: 14 })).toBe('');
  });
});

