// 月俯瞰台帳のセル表記（2026-08-16 運営要望①②）
//
// availability.test.ts / pricing.test.ts と同じく、フロント側の純粋関数ライブラリを
// Node から読んで検証する。

// eslint-disable-next-line @typescript-eslint/no-var-requires
const Ledger = require('../../assets/js/ledger.js');

interface Res {
  planId?: string;
  startDate?: string;
  endDate?: string;
  roomIds?: string[];
}

const stay = (planId: string, startDate: string, endDate: string): Res =>
  ({ planId, startDate, endDate });
const day = (planId: string, date: string): Res =>
  ({ planId, startDate: date, endDate: date });

const role = (r: Res, date: string): string => Ledger.reservationRoleOnDate(r, date);
const marks = (list: Res[], date: string) => Ledger.ledgerCellMarks(list, date);
const lineTexts = (list: Res[], date: string): string[] =>
  Ledger.ledgerCellLines(marks(list, date)).map((l: any) => l.text);
const level = (list: Res[], date: string): string => Ledger.ledgerCellLevel(marks(list, date));

describe('運営要望① — 1泊2日は「1」が両日に出ない', () => {
  const oneNight = stay('stay_6', '2026-08-01', '2026-08-02');

  it('チェックイン日は IN', () => {
    expect(role(oneNight, '2026-08-01')).toBe('in');
    expect(lineTexts([oneNight], '2026-08-01')).toEqual(['IN']);
  });

  it('チェックアウト日は OUT（数字の「1」は出ない）', () => {
    expect(role(oneNight, '2026-08-02')).toBe('out');
    expect(lineTexts([oneNight], '2026-08-02')).toEqual(['out']);
  });

  it('チェックアウト日は「利用がある日」として数えない（＝新しい宿泊を受けられる）', () => {
    expect(Ledger.activeCount(marks([oneNight], '2026-08-02'))).toBe(0);
    expect(level([oneNight], '2026-08-02')).toBe('out-only');
  });

  it('連泊の中日は 泊', () => {
    const twoNights = stay('stay_27', '2026-08-01', '2026-08-03');
    expect(role(twoNights, '2026-08-01')).toBe('in');
    expect(role(twoNights, '2026-08-02')).toBe('mid');
    expect(role(twoNights, '2026-08-03')).toBe('out');
    expect(lineTexts([twoNights], '2026-08-02')).toEqual(['泊']);
  });
});

describe('要望①の本丸 — 現行台帳の「2」の正体（朝OUT＋夕方IN）', () => {
  // 1部屋＝1行なので、同じ行の同じ日に2件並ぶのは「出る組＋入る組」しかない。
  // 従来はここが「2」と表示され、2組が泊まっているように読めていた。
  const leaving = stay('stay_6', '2026-08-01', '2026-08-02');
  const arriving = stay('stay_6', '2026-08-02', '2026-08-03');
  const cell = [leaving, arriving];

  it('上から時系列（朝出る → 夕方入る）で2段になる', () => {
    expect(lineTexts(cell, '2026-08-02')).toEqual(['out', 'IN']);
  });

  it('その日の受入件数は1件として数える（旧表示の 2 は二重計上だった）', () => {
    expect(Ledger.activeCount(marks(cell, '2026-08-02'))).toBe(1);
    expect(level(cell, '2026-08-02')).toBe('some');
  });

  it('総件数（詳細ポップアップを開けるか）は2件のまま', () => {
    expect(Ledger.totalCount(marks(cell, '2026-08-02'))).toBe(2);
  });
});

describe('運営要望② — 日帰りは数字でなく「日」', () => {
  it('ふれあいの館の日帰りプランは day', () => {
    expect(role(day('day_6_all', '2026-08-05'), '2026-08-05')).toBe('day');
    expect(role(day('day_27_pm', '2026-08-05'), '2026-08-05')).toBe('day');
    expect(role(day('day_exp_am', '2026-08-05'), '2026-08-05')).toBe('day');
    expect(lineTexts([day('day_6_all', '2026-08-05')], '2026-08-05')).toEqual(['日']);
  });

  it('ロッジ日帰りも day（ロッジ行は宿泊と日帰りが混ざる）', () => {
    expect(role(day('lodge_day', '2026-08-05'), '2026-08-05')).toBe('day');
  });

  it('同じ日に日帰りが複数入れば件数を添える（27畳の午前＋午後＋夜間）', () => {
    const list = [day('day_27_am', '2026-08-05'), day('day_27_pm', '2026-08-05'), day('day_27_eve', '2026-08-05')];
    expect(lineTexts(list, '2026-08-05')).toEqual(['日3']);
    expect(level(list, '2026-08-05')).toBe('many');
  });

  it('宿泊と日帰りが同じ日に並ぶ（ロッジ：朝OUT → 日帰り → 夕方IN）', () => {
    const list = [
      stay('lodge_stay', '2026-08-04', '2026-08-05'),
      day('lodge_day', '2026-08-05'),
      stay('lodge_stay', '2026-08-05', '2026-08-06'),
    ];
    expect(lineTexts(list, '2026-08-05')).toEqual(['out', '日', 'IN']);
  });
});

describe('キャンプ場（8区画を1行に集約）— 件数が消えない', () => {
  it('複数区画のチェックインは IN3 のように件数を添える', () => {
    const list = [
      stay('camp_stay', '2026-08-10', '2026-08-11'),
      stay('camp_stay', '2026-08-10', '2026-08-11'),
      stay('camp_stay', '2026-08-10', '2026-08-12'),
    ];
    expect(lineTexts(list, '2026-08-10')).toEqual(['IN3']);
    expect(lineTexts(list, '2026-08-11')).toEqual(['out2', '泊']);
  });

  it('4件以上は従来どおり満（full）色', () => {
    const list = Array.from({ length: 4 }, () => stay('camp_stay', '2026-08-10', '2026-08-11'));
    expect(level(list, '2026-08-10')).toBe('full');
  });
});

describe('色レベルのしきい値は従来の月俯瞰と同じ', () => {
  const on = (n: number) => Array.from({ length: n }, () => day('day_6_all', '2026-08-05'));
  it('0件 → empty', () => expect(level([], '2026-08-05')).toBe('empty'));
  it('1件 → some', () => expect(level(on(1), '2026-08-05')).toBe('some'));
  it('2件 → many', () => expect(level(on(2), '2026-08-05')).toBe('many'));
  it('3件 → many', () => expect(level(on(3), '2026-08-05')).toBe('many'));
  it('4件 → full', () => expect(level(on(4), '2026-08-05')).toBe('full'));
});

describe('予約一覧の札（部屋の分類だけで決めない）', () => {
  const cat = Ledger.reservationCategory;
  it('ふれあいの館とロッジの日帰りは「日帰り」、宿泊はそのまま', () => {
    expect([cat('day_27_am', 'stay'), cat('lodge_day', 'outdoor')]).toEqual(['day', 'day']);
    expect([cat('stay_27', 'stay'), cat('lodge_stay', 'outdoor'), cat('camp_stay', 'outdoor')]).toEqual(['stay', 'outdoor', 'outdoor']);
  });
  it('サウナ・みどりの広場・研修室は、部屋の分類のまま', () => {
    expect([cat('sauna_1', 'sauna'), cat('midori_am', 'sport'), cat('day_train_am', 'day')]).toEqual(['sauna', 'sport', 'day']);
    expect(cat('unknown_plan', 'stay')).toBe('stay');
  });
});

describe('壊れた・古いデータで台帳が消えないこと（安全側フォールバック）', () => {
  it('分類できない予約も「予」と出る（氏名を非表示にしても、色だけの空のマスにならない）', () => {
    const old: Res = { planId: 'brand_new_plan_2027', startDate: '2026-08-01', endDate: '2026-08-01' };
    expect(lineTexts([old], '2026-08-01')).toEqual(['予']);
    expect(lineTexts([old, old, stay('stay_6', '2026-08-01', '2026-08-02')], '2026-08-01')).toEqual(['IN', '予2']);
  });

  it('知らない planId は other＝従来どおり件数として残る', () => {
    expect(role({ planId: 'brand_new_plan_2027', startDate: '2026-08-01', endDate: '2026-08-01' }, '2026-08-01'))
      .toBe('other');
    expect(Ledger.activeCount(marks([{ planId: 'brand_new_plan_2027', startDate: '2026-08-01', endDate: '2026-08-01' }], '2026-08-01')))
      .toBe(1);
  });

  it('planId が無い予約も消えない（other として数える）', () => {
    expect(role({ startDate: '2026-08-01', endDate: '2026-08-02' } as Res, '2026-08-01')).toBe('other');
  });

  it('宿泊なのに endDate === startDate の旧データは IN 扱い（OUTだけの幽霊にしない）', () => {
    expect(role(stay('stay_6', '2026-08-01', '2026-08-01'), '2026-08-01')).toBe('in');
  });

  it('範囲外の日付は other（呼び出し側の occupancy マップと食い違っても壊れない）', () => {
    expect(role(stay('stay_6', '2026-08-01', '2026-08-02'), '2026-08-09')).toBe('other');
  });

  it('reservations が配列でなくても落ちない', () => {
    expect(Ledger.ledgerCellMarks(null, '2026-08-01')).toEqual({ in: 0, mid: 0, out: 0, day: 0, other: 0 });
  });
});

describe('複数施設をまとめた行の色（capacity・2026-08-17 レビュー指摘）', () => {
  // キャンプ場は camp_1〜camp_8 の8区画を1行に集約している。1部屋1行のしきい値
  // （4件以上＝満）をそのまま当てると、半分空いている日が赤「満」になり、
  // 運営が予約を断りかねない。
  const campers = (n: number, date: string): Res[] =>
    Array.from({ length: n }, () => stay('camp_stay', date, '2026-08-11'));
  const campLevel = (n: number): string =>
    Ledger.ledgerCellLevel(marks(campers(n, '2026-08-10'), '2026-08-10'), 8);

  it('8区画中4件は「多め」であって「満」ではない', () => {
    expect(campLevel(4)).toBe('many');
  });

  it('半分に満たなければ「一部予約」', () => {
    expect(campLevel(1)).toBe('some');
    expect(campLevel(3)).toBe('some');
  });

  it('全区画が埋まって初めて「満」', () => {
    expect(campLevel(7)).toBe('many');
    expect(campLevel(8)).toBe('full');
  });

  it('capacity 省略・1 は従来どおり（1部屋1行の見慣れた色を変えない）', () => {
    const one = stay('stay_6', '2026-08-10', '2026-08-11');
    expect(level([one], '2026-08-10')).toBe('some');
    expect(Ledger.ledgerCellLevel(marks([one], '2026-08-10'), 1)).toBe('some');
    // 旧しきい値（2〜3件＝多め / 4件以上＝満）も維持
    expect(Ledger.ledgerCellLevel({ in: 2, mid: 0, out: 0, day: 0, other: 0 })).toBe('many');
    expect(Ledger.ledgerCellLevel({ in: 4, mid: 0, out: 0, day: 0, other: 0 })).toBe('full');
  });

  it('capacity を渡してもチェックアウトだけの日は out-only のまま', () => {
    const leaving = stay('camp_stay', '2026-08-09', '2026-08-10');
    expect(Ledger.ledgerCellLevel(marks([leaving], '2026-08-10'), 8)).toBe('out-only');
  });
});

// 2026-08-25 要望③：キャンプの区画上限を 3→8 へ解放したことで、
// 「1予約が複数区画を取る」形が日常的に起こる。件数で色を決めると満室が空きに見える。
describe('複数区画を1予約で取る日の色（要望③・2026-08-25）', () => {
  const campWith = (rooms: string[], date: string): Res =>
    ({ planId: 'camp_stay', startDate: date, endDate: '2026-08-11', roomIds: rooms });
  const allEight = ['camp_1', 'camp_2', 'camp_3', 'camp_4', 'camp_5', 'camp_6', 'camp_7', 'camp_8'];

  it('1組が8区画すべてを取った日は「満」（件数1でも空きに見せない）', () => {
    const list = [campWith(allEight, '2026-08-10')];
    const m = marks(list, '2026-08-10');
    // 従来どおり件数で判定すると「一部予約」に見えてしまう＝これが直した問題
    expect(Ledger.ledgerCellLevel(m, 8)).toBe('some');
    // 埋まった区画数を渡せば「満」
    const units = Ledger.ledgerActiveUnits(list, '2026-08-10');
    expect(units).toBe(8);
    expect(Ledger.ledgerCellLevel(m, 8, units)).toBe('full');
  });

  it('2組で 5区画 + 3区画 なら満（重複なし）', () => {
    const list = [
      campWith(['camp_1', 'camp_2', 'camp_3', 'camp_4', 'camp_5'], '2026-08-10'),
      campWith(['camp_6', 'camp_7', 'camp_8'], '2026-08-10'),
    ];
    expect(Ledger.ledgerActiveUnits(list, '2026-08-10')).toBe(8);
    expect(Ledger.ledgerCellLevel(marks(list, '2026-08-10'), 8, Ledger.ledgerActiveUnits(list, '2026-08-10'))).toBe('full');
  });

  it('4区画なら「多め」、3区画なら「一部予約」', () => {
    const four = [campWith(['camp_1', 'camp_2', 'camp_3', 'camp_4'], '2026-08-10')];
    expect(Ledger.ledgerCellLevel(marks(four, '2026-08-10'), 8, Ledger.ledgerActiveUnits(four, '2026-08-10'))).toBe('many');
    const three = [campWith(['camp_1', 'camp_2', 'camp_3'], '2026-08-10')];
    expect(Ledger.ledgerCellLevel(marks(three, '2026-08-10'), 8, Ledger.ledgerActiveUnits(three, '2026-08-10'))).toBe('some');
  });

  it('チェックアウトだけの区画は埋まっていないものとして数える', () => {
    const leaving: Res = { planId: 'camp_stay', startDate: '2026-08-09', endDate: '2026-08-10', roomIds: allEight };
    expect(Ledger.ledgerActiveUnits([leaving], '2026-08-10')).toBe(0);
    expect(Ledger.ledgerCellLevel(marks([leaving], '2026-08-10'), 8, 0)).toBe('out-only');
  });

  it('roomIds を持たない旧データは1件として数える（0件にして空きに見せない）', () => {
    const legacy = stay('camp_stay', '2026-08-10', '2026-08-11');
    expect(Ledger.ledgerActiveUnits([legacy], '2026-08-10')).toBe(1);
  });

  it('1部屋1行（capacity=1）は activeUnits を渡しても従来どおり', () => {
    const one: Res = { planId: 'stay_6', startDate: '2026-08-10', endDate: '2026-08-11', roomIds: ['room_6_1'] };
    expect(Ledger.ledgerCellLevel(marks([one], '2026-08-10'), 1, 1)).toBe('some');
  });
});

describe('プラン分類がサーバ側カタログと食い違っていないこと', () => {
  // functions/src/lib/reservationPlans.ts の kind:'overnight' が STAY、それ以外が DAY。
  // 片方に足し忘れると台帳の IN/OUT がその施設だけ出なくなるため、ここで固定する。
  const { RESERVATION_PLAN_RULES } = require('../src/lib/reservationPlans');

  it('サーバの overnight プランは全て STAY_PLAN_IDS に載っている', () => {
    const overnight = Object.keys(RESERVATION_PLAN_RULES)
      .filter(id => RESERVATION_PLAN_RULES[id].kind === 'overnight');
    expect(overnight.sort()).toEqual([...Ledger.STAY_PLAN_IDS].sort());
  });

  it('サーバの非overnightプランは全て DAY_PLAN_IDS に載っている', () => {
    const others = Object.keys(RESERVATION_PLAN_RULES)
      .filter(id => RESERVATION_PLAN_RULES[id].kind !== 'overnight');
    for (const id of others) {
      expect(Ledger.isDayPlan(id)).toBe(true);
    }
  });

  it('同じ planId が STAY と DAY の両方に入っていない', () => {
    for (const id of Ledger.STAY_PLAN_IDS) {
      expect(Ledger.isDayPlan(id)).toBe(false);
    }
  });
});

// ─────────────────────────────────────────────────────────────
// 予約者名（2026-12-03 運営要望「月俯瞰のそれぞれの施設に予約者名を表記させたい」）
// ─────────────────────────────────────────────────────────────

describe('予約者名 — マスに出す短い名前', () => {
  const short = (name: unknown, max?: number): string => Ledger.ledgerShortName(name, max);

  it('姓と名の間が空いていれば姓だけ', () => {
    expect(short('山田 太郎')).toBe('山田');
    expect(short('長谷川　太郎')).toBe('長谷川');   // 全角の空白
    expect(short('  田中   花子 ')).toBe('田中');   // 前後・連続の空白
  });

  it('空白の無い長い名前は全角4文字ぶんで切る', () => {
    expect(short('愛媛大学サイクリング部')).toBe('愛媛大学');
    expect(short('長宗我部元親')).toBe('長宗我部');
  });

  it('法人格は外す（どの団体も「株式会社」になって見分けが付かなくなるため）', () => {
    expect(short('株式会社日昇')).toBe('日昇');
    expect(short('（株）伊予観光')).toBe('伊予観光');
    expect(short('一般社団法人 双海まちづくり協議会')).toBe('双海まち');
  });

  it('法人格しか書かれていない名前は消さずにそのまま切る', () => {
    expect(short('株式会社')).toBe('株式会社');
  });

  it('半角（英数字・半角カナ）は2文字で全角1文字ぶん', () => {
    expect(short('ﾔﾏﾀﾞ ﾀﾛｳ')).toBe('ﾔﾏﾀﾞ');
    expect(short('Yamadataro Ichiro')).toBe('Yamadata');
    expect(short('Smith John')).toBe('Smith');
  });

  it('文字数の上限を変えられる', () => {
    expect(short('愛媛大学サイクリング部', 3)).toBe('愛媛大');
    expect(short('愛媛大学サイクリング部', 0)).toBe('愛媛大学');   // 0 や負の数は既定の4
  });

  it('名前が無い・文字列でない時は空（落ちない）', () => {
    expect(short('')).toBe('');
    expect(short('   ')).toBe('');
    expect(short(undefined)).toBe('');
    expect(short(null)).toBe('');
    expect(short(12345)).toBe('');
  });
});

describe('予約者名 — マス1つぶんの名前の行', () => {
  const named = (planId: string, startDate: string, endDate: string, name: any, slots?: string[]) =>
    ({ planId, startDate, endDate, slots: slots || [], customer: { name } });
  const names = (list: any[], date: string, options?: any) => Ledger.ledgerNameLines(list, date, options);

  it('泊まる日（IN・連泊中）には名前が出る', () => {
    const r = named('stay_6', '2026-12-05', '2026-12-07', '山田 太郎');
    expect(names([r], '2026-12-05')).toEqual([{ kind: 'in', prefix: '', text: '山田', full: '山田 太郎' }]);
    expect(names([r], '2026-12-06')).toEqual([{ kind: 'mid', prefix: '', text: '山田', full: '山田 太郎' }]);
  });

  it('朝に出るだけの日は名前を出さない（今夜の客と読み違えないため）', () => {
    const leaving = named('stay_6', '2026-12-05', '2026-12-06', '山田 太郎');
    const arriving = named('stay_6', '2026-12-06', '2026-12-07', '長谷川 太郎');
    expect(names([leaving], '2026-12-06')).toEqual([]);
    expect(names([leaving, arriving], '2026-12-06').map((l: any) => l.text)).toEqual(['長谷川']);
  });

  it('同じ日に複数ある時は時刻の早い順（入力の順ではない）', () => {
    const eve = named('day_train_eve', '2026-12-10', '2026-12-10', '渡辺', ['room_train|2026-12-10|18']);
    const am = named('day_train_am', '2026-12-10', '2026-12-10', '伊予市役所', ['room_train|2026-12-10|9', 'room_train|2026-12-10|10']);
    const pm = named('day_train_pm', '2026-12-10', '2026-12-10', '山本 一郎', ['room_train|2026-12-10|13']);
    expect(names([eve, am, pm], '2026-12-10').map((l: any) => l.text)).toEqual(['伊予市役', '山本', '渡辺']);
  });

  it('時刻が分からない予約は入力の順のまま後ろに並ぶ', () => {
    const a = named('day_kitchen', '2026-12-10', '2026-12-10', '甲');
    const b = named('day_kitchen', '2026-12-10', '2026-12-10', '乙');
    const c = named('day_kitchen', '2026-12-10', '2026-12-10', '丙', ['room_kitchen|2026-12-10|10']);
    expect(names([a, b, c], '2026-12-10').map((l: any) => l.text)).toEqual(['丙', '甲', '乙']);
  });

  it('枠の印（サウナの A〜D）を付けられる。印の1文字ぶん名前は短くなる', () => {
    const r = named('sauna_2', '2026-12-12', '2026-12-12', '長宗我部 元親', ['sauna|2026-12-12|12']);
    const lines = names([r], '2026-12-12', { prefixOf: () => 'B' });
    expect(lines).toEqual([{ kind: 'day', prefix: 'B', text: '長宗我', full: '長宗我部 元親' }]);
  });

  it('枠の印が取れない予約（空文字・文字列以外）は印なしで4文字', () => {
    const r = named('sauna_2', '2026-12-12', '2026-12-12', '長宗我部 元親');
    expect(names([r], '2026-12-12', { prefixOf: () => '' })[0]).toMatchObject({ prefix: '', text: '長宗我部' });
    expect(names([r], '2026-12-12', { prefixOf: () => undefined })[0]).toMatchObject({ prefix: '', text: '長宗我部' });
  });

  it('名前の無い予約も行は出す（「？」）＝予約があること自体は消さない', () => {
    const noName = { planId: 'stay_6', startDate: '2026-12-05', endDate: '2026-12-06' };
    const blank = named('stay_6', '2026-12-05', '2026-12-06', '   ');
    const lines = names([noName, blank], '2026-12-05');
    expect(lines.map((l: any) => l.text)).toEqual(['？', '？']);
    expect(lines.map((l: any) => l.full)).toEqual(['', '']);
  });

  it('壊れた入力でも落ちない', () => {
    expect(names(undefined as any, '2026-12-05')).toEqual([]);
    expect(names([null, undefined, {}], '2026-12-05').length).toBeGreaterThanOrEqual(0);
  });

  it('並べ替え用の内部の値を外へ漏らさない', () => {
    const r = named('stay_6', '2026-12-05', '2026-12-06', '高橋');
    expect(Object.keys(names([r], '2026-12-05')[0]).sort()).toEqual(['full', 'kind', 'prefix', 'text']);
  });
});

// ─────────────────────────────────────────────────────────────
// 印刷（2026-12-03 運営要望「予約簿一覧を印刷すると下にだいぶ余白がある」）
// ─────────────────────────────────────────────────────────────

describe('印刷 — 行の高さの見積もり', () => {
  const L = Ledger.PRINT_LAYOUT;
  const rowH = (cells: any): number => Ledger.ledgerPrintRowHeight(cells);

  it('何も入っていない行は最低の高さ', () => {
    expect(rowH([])).toBe(L.rowMin);
    expect(rowH([{ marks: 0, names: 0 }, {}])).toBe(L.rowMin);
    expect(rowH(undefined)).toBe(L.rowMin);
  });

  it('行の高さは、いちばん背の高いマスで決まる', () => {
    const low = { marks: 1, names: 1 };
    const high = { marks: 2, names: 2 };
    expect(rowH([low, high, low])).toBe(rowH([high]));
    expect(rowH([high])).toBeGreaterThan(rowH([low]));
  });

  it('記号が3行以上のマスは詰めた行の高さで数える', () => {
    expect(rowH([{ marks: 3, names: 0 }])).toBeCloseTo(L.cellPad + 3 * L.markLineTight, 5);
    expect(rowH([{ marks: 2, names: 1 }])).toBeCloseTo(L.cellPad + 2 * L.markLine + L.nameLine, 5);
  });

  it('枠の印付きの名前（サウナ）は1行が少し高い', () => {
    const plain = rowH([{ marks: 0, names: 4 }]);
    const prefixed = rowH([{ marks: 0, names: 4, prefixed: true }]);
    expect(prefixed).toBeCloseTo(L.cellPad + 4 * L.nameLinePrefixed, 5);
    expect(prefixed).toBeGreaterThan(plain);
  });

  it('停止のある日に予約が入っているマスは「停」の1行ぶん高い', () => {
    const cell = { marks: 2, names: 1 };
    expect(rowH([{ ...cell, stop: true }])).toBeCloseTo(rowH([cell]) + L.stopLine, 5);
  });
});

describe('印刷 — 紙1枚に合わせる', () => {
  const L = Ledger.PRINT_LAYOUT;
  const avail = L.pageHeight - L.headHeight - L.slack;
  const fit = (rows: any, buildings: number) => Ledger.ledgerPrintFit(rows, buildings);
  const fixed = (buildings: number) => L.theadHeight + buildings * L.buildingHeight + 1;

  it('ふだんの月（全カテゴリ・20行）は縮めずに紙の下まで広げる＝下の余白を埋める', () => {
    const rows = new Array(20).fill(L.rowMin);
    const r = fit(rows, 5);
    expect(r.zoom).toBe(1);
    expect(r.tableHeightPx).toBe(Math.round(avail));
  });

  it('カテゴリで絞った数行は、行を伸ばしすぎない（上限あり）', () => {
    const rows = new Array(3).fill(L.rowMin);
    const r = fit(rows, 1);
    expect(r.zoom).toBe(1);
    expect(r.tableHeightPx).toBe(Math.round(fixed(1) + 3 * L.rowFillMax));
    expect(r.tableHeightPx).toBeLessThan(avail);
  });

  it('予約が詰まって1枚に収まらない月は、広げずに表を縮める', () => {
    const rows = new Array(20).fill(40);
    const r = fit(rows, 5);
    expect(r.tableHeightPx).toBe(0);
    expect(r.zoom).toBeLessThan(1);
    // 縮めた後は使える高さに収まる
    expect((fixed(5) + 20 * 40) * r.zoom).toBeLessThanOrEqual(avail);
  });

  it('縮める倍率には下限がある（読めない大きさにしない）', () => {
    const r = fit(new Array(20).fill(200), 5);
    expect(r.zoom).toBe(L.minZoom);
  });

  it('ちょうど収まる月は縮めも広げもしない', () => {
    const rows = [avail - fixed(0)];
    expect(fit(rows, 0)).toEqual({ zoom: 1, tableHeightPx: Math.round(avail) });
  });

  it('壊れた入力でも落ちない', () => {
    expect(fit(undefined, 0).zoom).toBe(1);
    expect(fit([NaN, -5, 0], 1).zoom).toBe(1);
  });
});

describe('月俯瞰の画面（staff2.html）と ledger.js のつながり', () => {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const fs = require('fs');
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const path = require('path');
  const html: string = fs.readFileSync(path.join(__dirname, '../../staff2.html'), 'utf8');

  it('キャンプは区画①〜⑧がそれぞれ行になっている', () => {
    for (let n = 1; n <= 8; n++) {
      expect(html).toMatch(new RegExp(`\\{ id: 'camp_${n}', name: 'キャンプ区画[①-⑧]', building: 'アウトドア'`));
    }
  });

  it('区画を持たない古いキャンプ予約の行を残している（その月にある時だけ出す）', () => {
    expect(html).toMatch(/\{ id: 'camp', name: 'キャンプ場（区画なし）'[^}]*legacyOnly: true \}/);
  });

  it('区画の id を「camp」へまとめ直していない（まとめると区画の行が空白になる）', () => {
    const m = html.match(/function facilityRowId\(roomId\) \{([\s\S]*?)\n\}/);
    expect(m).not.toBeNull();
    expect(m![1]).toContain("'sauna_share'");
    expect(m![1]).not.toContain('camp');
  });

  it('ledger.js を版つきで読み込んでいる（古い ledger.js が残った端末で名前が出ないのを防ぐ）', () => {
    expect(html).toMatch(/<script src="assets\/js\/ledger\.js\?v=\d{8}"><\/script>/);
  });

  it('名前と印刷の関数を画面が呼んでいる', () => {
    for (const fn of ['ledgerNameLines', 'ledgerPrintRowHeight', 'ledgerPrintFit']) {
      expect(html).toContain('NisshoLedger.' + fn);
      expect(typeof Ledger[fn]).toBe('function');
    }
  });

  it('停止のある日も、予約の IN・out・名前を消さずに「停」を足す（紙で今夜の組が分かるように）', () => {
    expect(html).toContain(`'<span class="cell-stack"><span class="stop-mark">停</span>' + content.label + '</span>'`);
    expect(html).toContain('printCells.push({ ...content.print, stop: true });');
    expect(html).toMatch(/\.month-table \.stop-mark \{ font-size: 8\.5px !important/);
  });

  it('印刷の表の幅を倍率で割っていない（割ると右端の日付が紙から切れる）', () => {
    expect(html).toContain('zoom: var(--print-zoom, 1);');
    expect(html).not.toMatch(/width:\s*calc\(100% \/ var\(--print-zoom/);
  });
});
