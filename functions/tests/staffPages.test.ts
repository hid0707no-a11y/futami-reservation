// 職員画面の動き（保存の順番・ほかの端末とのぶつかり・ログイン切れ）を、実物の <script> を動かして確かめる（2026-12-23）
//
// 判定の中身は staffView.test.ts / ledger.test.ts。ここは「画面がそれをどう使うか」だけを見る。

import * as fs from 'fs';
import * as path from 'path';
import * as vm from 'vm';
import { Call, openStaffPage } from './staffPageHarness';

const pageText = (f: string): string => fs.readFileSync(path.join(__dirname, '../..', f), 'utf8');

/** サーバの /businessCalendar の代わり。server.cal を書き換えると「ほかの端末が保存した」ことになる。 */
function calendarServer(over: Record<string, any> = {}) {
  const server: any = {
    cal: { defaultClosedDays: [2], forceOpen: [], forceClosed: [], facilityClosed: [], version: 3, ...over },
    dryRun: { dryRun: true, count: 0, affected: [] },
    old: false,      // 版も保存後の中身も返さない、前のサーバ
    stale: null,     // GET がこの古い中身を返す（別インスタンスの控え）
  };
  const handler = (c: Call) => {
    const { version, ...plain } = server.cal;
    if (c.method === 'GET') return { json: server.stale || (server.old ? plain : server.cal) };
    if (c.body.dryRun) return { json: server.dryRun };
    if (!server.old && c.body.baseVersion !== undefined && c.body.baseVersion !== version) {
      return { status: 409, json: { error: 'calendar_changed' } };
    }
    const { baseVersion, ...sent } = c.body;
    server.cal = { ...server.cal, ...sent, version: version + 1 };
    return { json: server.old ? { ok: true } : { ok: true, ...server.cal } };
  };
  return { server, api: { businessCalendar: handler } };
}

/** 予約1件（listReservations の形）。日付ごとの時で枠を作る。 */
const reservation = (id: string, planId: string, roomIds: string[], days: Record<string, (string | number)[]>, over: any = {}) => {
  const dates = Object.keys(days);
  return {
    id, planId, roomIds, startDate: dates[0], endDate: dates[dates.length - 1], nights: dates.length - 1, status: 'confirmed',
    customer: { name: id }, slots: roomIds.flatMap(r => dates.flatMap(d => days[d].map(h => `${r}|${d}|${h}`))), ...over,
  };
};
const from = (a: number, b: number): number[] => Array.from({ length: b - a + 1 }, (_, i) => a + i);
const tennis = (id: string, court: string, times: string[], date = '2027-01-14') =>
  reservation(id, 'tennis_full', [court], { [date]: times }, { isTennis: true });
/** 書き換えられる予約の一覧。server.list を変えると「ほかの端末が変えた」ことになる。 */
const listServer = (list: any[]) => {
  const server = { list };
  return { server, api: { listReservations: () => ({ json: { reservations: server.list } }) } };
};
const plain = (html: string): string => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();

const saves = (page: any) => page.posts('businessCalendar').filter((c: Call) => !c.body.dryRun).map((c: Call) => c.body);
const stop = (page: any, room: string, date: string) => {
  page.el('facilityStopRoom').value = room;
  page.el('facilityStopDate').value = date;
  return page.act('addFacilityStop()');
};

describe('休館・休止設定：ほかの端末の変更を黙って消さない', () => {
  it('開いている間に別の端末が休業日を足したら、保存せずに読み直し、もう一度の操作で両方残る', async () => {
    const { server, api } = calendarServer();
    const page = await openStaffPage('staff2.html', { api });
    await page.act('openCalendarSettings()');
    server.cal = { ...server.cal, forceClosed: ['2027-01-20'], version: 4 };

    await stop(page, 'midori', '2027-01-22');
    expect(server.cal).toMatchObject({ forceClosed: ['2027-01-20'], facilityClosed: [], version: 4 });
    expect(page.alerts).toHaveLength(1);
    expect(page.alerts[0]).toContain('保存していません');
    expect(page.json('CAL_SETTINGS').forceClosed).toEqual(['2027-01-20']);

    await stop(page, 'midori', '2027-01-22');
    expect(server.cal).toMatchObject({ forceClosed: ['2027-01-20'], facilityClosed: ['midori|2027-01-22'] });
    expect(page.alerts[1]).toContain('予約できないようにしました');
  });

  it('続けて保存しても、自分の前の保存とはぶつからない', async () => {
    const { server, api } = calendarServer();
    const page = await openStaffPage('staff2.html', { api });
    await page.act('openCalendarSettings()');
    await stop(page, 'midori', '2027-01-22');
    await stop(page, 'lodge_a', '2027-01-23');
    expect(saves(page).map((b: any) => b.baseVersion)).toEqual([3, 4]);
    expect(server.cal.facilityClosed).toEqual(['midori|2027-01-22', 'lodge_a|2027-01-23']);
  });

  it('設定の読み取りは、サーバの60秒の控えを通さない', async () => {
    const page = await openStaffPage('staff2.html', { api: calendarServer().api });
    await page.act('openCalendarSettings()');
    const gets = page.calls.filter(c => c.name === 'businessCalendar' && c.method === 'GET');
    expect(gets.length).toBeGreaterThan(1);
    for (const g of gets) expect(g.query.get('fresh')).toBe('1');
  });

  it('前のサーバ（版を返さない）でも今までどおり保存できる。確認の返事が古くても、次の保存で停止を消さない', async () => {
    const { server, api } = calendarServer();
    server.old = true;
    const page = await openStaffPage('staff2.html', { api });
    await page.act('openCalendarSettings()');
    server.stale = { defaultClosedDays: [2], forceOpen: [], forceClosed: [], facilityClosed: [] };
    await stop(page, 'midori', '2027-01-22');
    expect(page.alerts[0]).toContain('停止を保存できませんでした');
    page.el('addForceClosed').value = '2027-01-28';
    await page.act("addForceDate('forceClosed')");
    expect(server.cal).toMatchObject({ facilityClosed: ['midori|2027-01-22'], forceClosed: ['2027-01-28'] });
    for (const b of saves(page)) expect(b).not.toHaveProperty('baseVersion');
  });

  it('設定画面を開いている間は、60秒ごとの更新が編集中の内容を差し替えない', async () => {
    const { server, api } = calendarServer();
    const page = await openStaffPage('staff2.html', { api });
    await page.act('openCalendarSettings()');
    server.cal = { ...server.cal, forceClosed: ['2027-01-20'], version: 4 };
    await page.act('loadData()');
    expect(page.json('CAL_SETTINGS').version).toBe(3);
  });
});

describe('休館・休止設定：返事が落ちる・遅れる・2度押し', () => {
  const isSave = (c: Call) => c.name === 'businessCalendar' && c.method === 'POST' && !c.body.dryRun;
  const isRead = (c: Call) => c.name === 'businessCalendar' && c.method === 'GET';
  const open = async (over: Record<string, any> = {}) => {
    const { server, api } = calendarServer(over);
    const page = await openStaffPage('staff2.html', { api });
    await page.act('openCalendarSettings()');
    return { server, page };
  };
  const close = (page: any, date: string) => { page.el('addForceClosed').value = date; return page.act("addForceDate('forceClosed')"); };

  it('保存は届いたが返事だけ落ちたら、読み直して「保存できた」として扱う', async () => {
    const { server, page } = await open();
    page.dropReply(isSave);
    await close(page, '2027-01-28');
    expect(server.cal.forceClosed).toEqual(['2027-01-28']);
    expect(page.json('CAL_SETTINGS')).toMatchObject({ forceClosed: ['2027-01-28'], version: 4 });
    expect(page.alerts).toEqual([]);
  });

  it('サーバに入っていなければ、そう伝えて今の設定を出す', async () => {
    const { server, api } = calendarServer();
    const failing = (c: Call) => (isSave(c) ? { status: 500, json: {} } : api.businessCalendar(c));
    const page = await openStaffPage('staff2.html', { api: { businessCalendar: failing } });
    await page.act('openCalendarSettings()');
    await close(page, '2027-01-28');
    expect(server.cal.forceClosed).toEqual([]);
    expect(page.json('CAL_SETTINGS').forceClosed).toEqual([]);
    expect(page.alerts).toEqual(['保存できていません。今の設定を読み直しました']);
    expect(page.el('calModalBody').innerHTML).toContain('addForceClosed');
  });

  it('読み直しも届かなければ「確認できません」と出し、編集欄を出さない', async () => {
    const { page } = await open();
    page.dropReply(isSave);
    page.dropReply(isRead);
    await close(page, '2027-01-28');
    expect(page.alerts).toEqual(['保存できたか確認できません。開き直して確かめてください']);
    expect(page.el('calModalBody').innerHTML).toContain('再試行');
    expect(page.el('addForceClosed')).toBeNull();
  });

  it('前のサーバ（版を返さない）の古い返事を「保存できていない」と読まず、画面の正にもしない', async () => {
    const { server, page } = await open({ facilityClosed: ['midori|2027-01-22'] });
    server.old = true;
    server.stale = { defaultClosedDays: [2], forceOpen: [], forceClosed: [], facilityClosed: [] };
    page.dropReply(isSave);
    await close(page, '2027-01-28');
    expect(page.alerts[0]).toContain('確認できません');
    expect(page.json('CAL_SETTINGS').facilityClosed).toEqual(['midori|2027-01-22']);
  });

  it('追加を2度押ししても、保存は1回・案内は1つ。保存中と分かるようにする', async () => {
    const { server, page } = await open();
    page.el('facilityStopRoom').value = 'midori';
    page.el('facilityStopDate').value = '2027-01-22';
    page.run('addFacilityStop(); addFacilityStop()');
    expect(page.el('calBusy').style.display).toBe('');
    await page.settle();
    await page.settle();
    expect(page.el('calBusy').style.display).toBe('none');
    expect(saves(page)).toHaveLength(1);
    expect(server.cal.facilityClosed).toEqual(['midori|2027-01-22']);
    expect(page.alerts).toHaveLength(1);
    expect(page.alerts[0]).toContain('予約できないようにしました');
  });

  it.each([
    ['✕（臨時休業日）', "removeForceDate('forceClosed', '2027-01-27')", "removeForceDate('forceClosed', '2027-01-28')"],
    ['定休曜日', 'toggleClosedDay(2)', 'toggleClosedDay(3)'],
    ['停止の解除', 'removeFacilityStop(0)', 'removeFacilityStop(1)'],
    ['過去の停止の片付け', 'removePastFacilityStops()', 'removePastFacilityStops()'],
  ])('%s：前の保存が終わるまで、次の操作を受けない（自分の保存を「ほかの端末」と言わない）', async (_n, first, second) => {
    const { page } = await open({
      forceClosed: ['2027-01-27', '2027-01-28'], facilityClosed: ['midori|2027-01-22', 'lodge_a|2027-01-23', 'midori|2027-01-02'],
    });
    page.run(`${first}; ${second}`);
    await page.settle();
    await page.settle();
    expect(saves(page)).toHaveLength(1);
    expect(page.alerts.join()).not.toContain('ほかの端末');
  });

  it('保存より前に読まれた古い設定が後から届いても、保存した休館日を表から消さない', async () => {
    const { page } = await open();
    await page.act('closeCalendarModal()');
    const release = page.holdReply('listReservations'); // 設定は古い版で読み終え、一覧の返事だけ遅い
    page.run('loadData()');
    await page.settle();
    await page.act('openCalendarSettings()');
    await close(page, '2027-01-28');
    await page.act('closeCalendarModal()');
    await release();
    expect(page.json('CAL_SETTINGS')).toMatchObject({ forceClosed: ['2027-01-28'], version: 4 });
    expect(page.el('syncIndicator').textContent).toContain('最終同期');
  });

  it('設定画面を開いて閉じただけでも、背後の表に最新の停止が出る', async () => {
    const { server, page } = await open();
    await page.act('closeCalendarModal()');
    expect(page.el('monthTable').innerHTML).not.toContain('cell-stop');
    server.cal = { ...server.cal, facilityClosed: ['midori|2027-01-22'], version: 4 };
    await page.act('openCalendarSettings()');
    await page.act('closeCalendarModal()');
    expect(page.el('monthTable').innerHTML).toContain('cell-stop');
  });
});

describe('月俯瞰のポップアップ（staff2.html）：開いている間に変わった予約', () => {
  const day = (id: string, over: any = {}) => reservation(id, 'midori_am', ['midori'], { '2027-01-14': [8, 9, 10, 11] }, over);
  const openCell = async (list: any[]) => {
    const { server, api } = listServer(list);
    const page = await openStaffPage('staff2.html', { api });
    await page.act("showCellDetail('midori', '2027-01-14', 'みどりの広場')");
    return { server, page, text: () => plain(page.el('popupBody').innerHTML) };
  };

  it('変わっていれば描き直して知らせ、同じなら触らない', async () => {
    const { server, page, text } = await openCell([day('AAAAAA1')]);
    page.el('popupBody').innerHTML = '見ている途中';
    await page.act('loadData()');
    expect(text()).toBe('見ている途中');
    server.list = [day('AAAAAA1', { customer: { name: '直した名前' } })];
    await page.act('loadData()');
    expect(text()).toMatch(/^ほかの端末で変更されました 直した名前/);
  });
  it('取り消されたら中身を消して知らせる。別の日へ動いただけなら「取り消し」と言わない', async () => {
    const { server, page, text } = await openCell([day('AAAAAA1')]);
    server.list = [];
    await page.act('loadData()');
    expect(text()).toBe('この予約は取り消されました');
    const moved = await openCell([day('AAAAAA1')]);
    moved.server.list = [reservation('AAAAAA1', 'midori_am', ['midori'], { '2027-01-20': [8, 9, 10, 11] })];
    await moved.page.act('loadData()');
    expect(moved.text()).toBe('ほかの端末で変更されました');
  });
});

describe('月俯瞰の表（staff2.html）', () => {
  const stay = (d1: string, d2: string) => reservation('STAYAA1', 'stay_6', ['room_6_1'], { [d1]: from(16, 23), [d2]: from(0, 9) });
  const board = async (list: any[]) => {
    const page = await openStaffPage('staff2.html', { api: listServer(list).api });
    const row = (name: string): string[] => page.el('monthTable').innerHTML.split('<tr').find((x: string) => x.includes(name)).split('<td').slice(2);
    return { page, row };
  };

  it('休館日は、予約が残っていても休館の色にする。out・IN・名前と、押せる動きは残す', async () => {
    const { row } = await board([stay('2027-01-18', '2027-01-19')]); // 火曜の朝に出る
    expect(row('2号室')[18]).toMatch(/class="cell-closed has-res".*onclick="showCellDetail\('room_6_1','2027-01-19'.*mark-out/);
    expect(row('2号室')[17]).toContain('class="cell-some"');
    const tue = await board([stay('2027-01-19', '2027-01-20')]);
    expect(tue.row('2号室')[18]).toMatch(/class="cell-closed has-res".*mark-in.*STAY/);
    expect(tue.row('2号室')[19]).toContain('class="cell-out-only"');
  });

  it('今日の見出しだけに印を付ける。印は画面だけで、紙には出さない', async () => {
    const { page } = await board([]);
    const heads = Array.from(page.el('monthTable').innerHTML.matchAll(/<th class="([^"]*)">(\d+)/g)) as string[][];
    expect(heads).toHaveLength(31);
    expect(heads.filter(m => /\btoday\b/.test(m[1])).map(m => m[1] + '/' + m[2])).toEqual(['weekend-sat today/9']);
    await page.act('changeMonth(1)');
    expect(page.el('monthTable').innerHTML).not.toMatch(/<th class="[^"]*today/);
    expect(pageText('staff2.html')).toMatch(/@media screen \{ \.month-table thead th\.today \{/);
  });

  it('ポップアップの電話番号は押してかけられる。番号が無ければリンクを出さない', async () => {
    const day = (id: string, h: number[], phone?: string) => reservation(id, 'midori_am', ['midori'], { '2027-01-14': h }, { customer: { name: id, phone } });
    const { page } = await board([day('AAAAAA1', [8, 9, 10, 11], '000-"1'), day('BBBBBB1', [17, 18])]);
    await page.act("showCellDetail('midori', '2027-01-14', 'みどりの広場')");
    const html: string = page.el('popupBody').innerHTML;
    expect(html.match(/<a /g)).toHaveLength(1);
    expect(html).toContain('<a href="tel:000-&quot;1">000-&quot;1</a>');
  });
});

describe('印刷した紙に、いつの内容かを残す', () => {
  it.each(['staff2.html', 'staff_tennis.html'])('%s：最後に読めた時刻を出す。読めていない時はそう添える。画面には出さない', async file => {
    let status = 200;
    const page = await openStaffPage(file, { api: { listReservations: () => ({ status, json: { reservations: [] } }) } });
    const lastSync = new Date('2027-01-09T03:00:00Z');
    const stamp = `1月9日 ${lastSync.getHours()}時${String(lastSync.getMinutes()).padStart(2, '0')}分 時点`;
    expect(page.el('printStamp').textContent).toBe(stamp);
    status = 500;
    await page.act('loadData()');
    expect(page.el('printStamp').textContent).toBe(stamp + '（最新を確認できていません）');
    const css = pageText(file).split('</style>')[0];
    expect(css).toMatch(/\n\.print-stamp \{ display: none; \}[\s\S]*@media print \{[\s\S]*\n  \.print-stamp \{ display: block;/);
  });
});

describe('休館・休止設定：日の足し方', () => {
  const open = async (over: Record<string, any>) => {
    const { server, api } = calendarServer(over);
    const page = await openStaffPage('staff2.html', { api });
    await page.act('openCalendarSettings()');
    const range = (field: string, from: string, to: string) => {
      const p = field === 'forceOpen' ? 'rangeOpen' : 'rangeClosed';
      page.el(p + 'From').value = from;
      page.el(p + 'To').value = to;
      return page.act(`addForceRange('${field}')`);
    };
    return { server, page, range };
  };

  it('期間一括休業は、期間内の特別営業日も閉める。特別営業日の登録は残す', async () => {
    const { server, page, range } = await open({ forceOpen: ['2027-02-23'] });
    await range('forceClosed', '2027-02-22', '2027-02-26');
    expect(server.cal.forceClosed).toEqual(['2027-02-22', '2027-02-23', '2027-02-24', '2027-02-25', '2027-02-26']);
    expect(server.cal.forceOpen).toEqual(['2027-02-23']);
    expect(page.alerts[0]).toContain('5日を休館にしました');
    expect(page.alerts[0]).toContain('特別営業日だった日も休館にしました：2027年2月23日(火)');
  });

  it('365日を超える・過ぎた日付は、送る前に止める', async () => {
    const { page, range } = await open({});
    await range('forceClosed', '2027-03-01', '2028-06-30');
    await range('forceClosed', '2026-12-30', '2027-01-20');
    await stop(page, 'sauna', '2026-01-25');
    expect(page.posts('businessCalendar')).toHaveLength(0);
    expect(page.alerts[0]).toContain('365日分まで');
    expect(page.alerts[1]).toContain('過ぎた日付');
    expect(page.alerts[2]).toContain('過ぎた日付');
  });

  it('臨時休業日を特別営業日にする時は聞く。OK なら外して営業、キャンセルなら何も変えない', async () => {
    const { server, page } = await open({ forceClosed: ['2027-02-24'] });
    const add = () => { page.el('addForceOpen').value = '2027-02-24'; return page.act("addForceDate('forceOpen')"); };
    page.answers.push(false);
    await add();
    expect(server.cal).toMatchObject({ forceClosed: ['2027-02-24'], forceOpen: [], version: 3 });
    await add();
    expect(server.cal).toMatchObject({ forceClosed: [], forceOpen: ['2027-02-24'] });
    expect(page.confirms[1]).toContain('臨時休業日から外して、営業にしますか');
  });

  it('予約が多くて全部は確認できなかった時は、0件でも聞く。やめれば保存しない', async () => {
    const { server, api } = calendarServer();
    server.dryRun = { dryRun: true, count: 0, affected: [], truncated: true };
    const page = await openStaffPage('staff2.html', { api });
    await page.act('openCalendarSettings()');
    page.answers.push(false);
    page.el('addForceClosed').value = '2027-01-28';
    await page.act("addForceDate('forceClosed')");
    expect(page.confirms[0]).toContain('全部は確認できていません');
    expect(saves(page)).toHaveLength(0);
  });
});

describe('ログインが切れた時', () => {
  const overlay = (page: any) => page.el('login-overlay').style.display;

  it.each(['staff.html', 'staff2.html', 'staff_tennis.html', 'staff_book.html'])('%s：入ったあとに切れたら、ログイン画面をもう一度出す', async file => {
    const page = await openStaffPage(file);
    expect(overlay(page)).toBe('none');
    page.signIn(null);
    expect(overlay(page)).toBe('flex');
    expect(page.run('_fbUser')).toBeNull();
    page.el('login-pass').value = 'typed';
    page.signIn(page.user);
    expect(overlay(page)).toBe('none');
    expect(page.el('login-pass').value).toBe(''); // 残した画面に、入力したパスワードを残さない
  });

  it.each([['staff.html', 'loadGcalData'], ['staff2.html', 'loadData'], ['staff_tennis.html', 'loadData']])(
    '%s：401 だけをログイン切れとして扱う（429・500 では出さない）', async (file, load) => {
      let status = 200;
      const page = await openStaffPage(file, { api: { listReservations: () => ({ status, json: { reservations: [] } }) } });
      for (status of [429, 500]) {
        await page.act(`${load}()`);
        expect(overlay(page)).toBe('none');
      }
      status = 401;
      await page.act(`${load}()`);
      expect(overlay(page)).toBe('flex');
      expect(page.el('login-error').textContent).toContain('ログインが切れています');
      // 同じ人が入り直した時は onAuthStateChanged が鳴らない。それでも閉じて、読み直す
      status = 200;
      await page.act('doLogin()');
      expect(overlay(page)).toBe('none');
      expect(page.run('LOAD_FAILED')).toBe(false);
    });

  it.each(['staff.html', 'staff2.html', 'staff_tennis.html'])('%s：切れた後は定期更新を止め、入り直せなかった理由を消さない。入り直せば再開する', async file => {
    let status = 200;
    const page = await openStaffPage(file, { api: { listReservations: () => ({ status, json: { reservations: [] } }) } });
    const reads = () => page.calls.filter(c => c.name === 'listReservations').length;
    await page.tick();
    expect(reads()).toBe(2); // 開いた時と、定期更新
    status = 401;
    await page.tick();
    const signIn = page.auth.signInWithEmailAndPassword;
    const error = () => page.el('login-error').textContent;
    const fail = async (code: string) => {
      page.auth.signInWithEmailAndPassword = async () => { throw Object.assign(new Error('x'), { code }); };
      await page.act('doLogin()');
      await page.tick();
      return error();
    };
    expect(await fail('auth/network-request-failed')).toContain('通信を確認して');
    expect(await fail('auth/too-many-requests')).toContain('しばらく待って');
    expect(await fail('auth/invalid-credential')).toContain('パスワードが正しくありません');
    expect(reads()).toBe(3);
    status = 200;
    page.auth.signInWithEmailAndPassword = signIn;
    await page.act('doLogin()');
    await page.tick();
    expect(reads()).toBe(5);
    expect(overlay(page)).toBe('none');
  });

  it('ログイン情報を取れない時は送らない。電波が無いだけなら、ログイン切れと言わない', async () => {
    const page = await openStaffPage('staff.html');
    const tryAuth = async (code: string) => {
      page.user.getIdToken = async () => { throw Object.assign(new Error('x'), { code }); };
      return page.run('getAuthHeader().then(() => "ok", e => isLoginExpired(e) ? "expired" : e.code)');
    };
    expect(await tryAuth('auth/network-request-failed')).toBe('auth/network-request-failed');
    expect(overlay(page)).toBe('none');
    expect(await tryAuth('auth/user-token-expired')).toBe('expired');
    expect(overlay(page)).toBe('flex');
    expect(page.run('_fbUser')).toBeNull();
  });

  it('ログインの部品（Firebase）を読めない時は、画面全体に理由を出す', async () => {
    for (const file of ['staff.html', 'staff2.html', 'staff_tennis.html', 'staff_book.html']) {
      const page = await openStaffPage(file, { noFirebase: true });
      expect(page.body.children[0].textContent).toContain('ログインの部品を読み込めませんでした');
    }
  });

  it('予約画面（職員）は、入り直しても枠を開き直さない（入力中の内容が消えるため）', async () => {
    let reads = 0;
    const page = await openStaffPage('staff_book.html', {
      search: '?change=abc',
      api: { listReservations: () => { reads++; return { json: { reservations: [{ id: 'abc', status: 'confirmed' }] } }; } },
    });
    expect(page.el('bookFrame').src).toBe('index.html?staff=1');
    page.signIn(null);
    page.signIn(page.user);
    await page.settle();
    expect(reads).toBe(1);
  });

  it('予約画面（職員）は、ログイン直後に2回呼ばれても枠を1度しか開かない', async () => {
    const page = await openStaffPage('staff_book.html', {
      search: '?change=abc', loggedOut: true,
      api: { listReservations: () => ({ json: { reservations: [{ id: 'abc', status: 'confirmed' }] } }) },
    });
    let opened = 0;
    const frame = page.el('bookFrame');
    let src: string | null = null;
    Object.defineProperty(frame, 'src', { get: () => src || '', set: (v: string) => { src = v; opened++; } });
    frame.getAttribute = () => src;
    page.signIn(page.user);
    page.signIn(page.user);
    await page.settle();
    expect(opened).toBe(1);
  });

  it('予約の変更：職員画面の予約追加で入れたサウナ（guestCount なし）は、聞いた人数を渡す', async () => {
    const handedOver = async (over: any) => {
      const reservation = { id: 'abc', status: 'confirmed', planId: 'sauna_1', guests: { adult: 5 }, ...over };
      const page = await openStaffPage('staff_book.html', {
        search: '?change=abc', api: { listReservations: () => ({ json: { reservations: [reservation] } }) },
      });
      return page.json('__futamiStaffChange').guestCount;
    };
    expect(await handedOver({ createdBy: 'staff' })).toBe(5);
    expect(await handedOver({ createdBy: 'staff', guestCount: 3 })).toBe(3);
    // 予約画面から入れた分の guests は、画面の既定値（1名）なので人数として渡さない
    expect(await handedOver({ createdBy: 'staff', enteredVia: 'public_form' })).toBeNull();
    expect(await handedOver({ createdBy: 'web' })).toBeNull();
  });

  it('予約の変更：職員画面の予約追加で入れた予約だけ「人数の内訳を聞いていない」と渡す', async () => {
    const handedOver = async (over: any) => {
      const page = await openStaffPage('staff_book.html', {
        search: '?change=abc', api: { listReservations: () => ({ json: { reservations: [{ id: 'abc', status: 'confirmed', ...over }] } }) },
      });
      return page.json('__futamiStaffChange').guestsDetailed;
    };
    expect(await handedOver({ createdBy: 'staff' })).toBe(false);
    expect(await handedOver({ createdBy: 'staff', enteredVia: 'public_form' })).toBe(true);
    expect(await handedOver({ createdBy: 'web' })).toBe(true);
  });

  it('予約の変更：読んだ時点の版（updatedAt）をそのまま渡す。無い古い予約は null', async () => {
    const handedOver = async (over: any) => {
      const page = await openStaffPage('staff_book.html', {
        search: '?change=abc', api: { listReservations: () => ({ json: { reservations: [{ id: 'abc', status: 'confirmed', ...over }] } }) },
      });
      return page.json('__futamiStaffChange').baseUpdatedAt;
    };
    const updatedAt = { _seconds: 1799000000, _nanoseconds: 123456000 };
    expect(await handedOver({ updatedAt })).toEqual(updatedAt);
    for (const bad of [{}, { updatedAt: null }, { updatedAt: '2027-01-09' }]) expect(await handedOver(bad)).toBeNull();
  });

  it('共通の JS を直したら、4つの画面とも同じ版で読む', () => {
    const versions = ['staff.html', 'staff2.html', 'staff_tennis.html', 'staff_book.html']
      .map(f => (pageText(f).match(/auth-bootstrap\.js\?v=(\d{8})/) || [])[1]);
    expect(new Set(versions).size).toBe(1);
    expect(Number(versions[0])).toBeGreaterThanOrEqual(20261223);
  });
});

describe('別のタブから戻った時', () => {
  const midori = reservation('BACKAA1', 'midori_am', ['midori'], { '2027-01-09': [8, 9, 10, 11] }, { customer: { name: '裏の客' } });
  const court = { ...tennis('BACKAA1', 'court_1', ['0900', '0930'], '2027-01-09'), customer: midori.customer };
  it.each([['staff.html', 'matrixBody', midori], ['staff2.html', 'monthTable', midori], ['staff_tennis.html', 'tennisTable', court]])(
    '%s：裏にいる間は読まず、戻ったらすぐ読み直して、その間に入った予約を表に出す', async (file, table, booked) => {
      const { server, api } = listServer([]);
      const page = await openStaffPage(file, { api });
      const reads = () => page.calls.filter(c => c.name === 'listReservations').length;
      await page.setHidden(true);
      server.list = [booked];
      await page.tick();
      expect(reads()).toBe(1);
      expect(page.el(table).innerHTML).not.toContain('裏の客');
      await page.setHidden(false);
      expect(reads()).toBe(2);
      expect(page.el(table).innerHTML).toContain('裏の客');
    });
});

describe('予約追加フォーム（staff.html）', () => {
  const choose = async (page: any, room: string, date: string, planId?: string) => {
    await page.act('openAddForm()');
    page.el('addRoom').value = room;
    page.el('addDate').value = date;
    await page.act('onRoomChange()');
    if (planId) await page.act(`selectPlan('${planId}')`);
  };
  const fill = (page: any, over: Record<string, string> = {}) => {
    const values: Record<string, string> = { addName: '試験 太郎', addPhone: '090-0000-0000', addCount: '1', ...over };
    Object.entries(values).forEach(([id, v]) => { page.el(id).value = v; });
  };
  const created = { createReservation: () => ({ status: 201, json: { reservationId: 'F-TEST01', internalId: 'x' } }) };
  const card = (page: any, planId: string): string =>
    (page.el('planCards').innerHTML.split('class="plan-card').find((c: string) => c.includes(`data-plan-id="${planId}"`)) || '')
      .replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');

  it('ふたみの日のサウナは料金と人数を出し、2〜8名でなければ送らない。ふつうの日には残さない', async () => {
    const page = await openStaffPage('staff.html', { api: created });
    await choose(page, 'sauna', '2027-01-25', 'sauna_2');
    expect(card(page, 'sauna_2')).toContain('1名2,300円（2〜8名）');
    expect(card(page, 'sauna_2')).not.toContain('13,200円');
    expect([page.el('addCount').min, page.el('addCount').max]).toEqual([2, 8]);
    fill(page);
    await page.act('submitReservation()');
    expect(page.posts('createReservation')).toHaveLength(0);
    expect(page.el('toast').textContent).toContain('2〜8名');
    fill(page, { addCount: '4' });
    await page.act('submitReservation()');
    expect(page.posts('createReservation')[0].body).toMatchObject({ planId: 'plan_sauna_futami', roomIds: ['sauna_share'], guestCount: 4 });

    await choose(page, 'sauna', '2027-01-24');
    expect(card(page, 'sauna_2')).toContain('13,200円');
    expect([page.el('addCount').min, page.el('addCount').max]).toEqual([1, 150]);
  });

  it.each(['0', '', '-5', '1.5', '151'])('人数が「%s」なら、1名に直さず止めて知らせる', async addCount => {
    const page = await openStaffPage('staff.html', { api: created });
    await choose(page, 'room_27', '2027-01-14', 'stay_27');
    fill(page, { addCount });
    await page.act('submitReservation()');
    expect(page.posts('createReservation')).toHaveLength(0);
    expect(page.el('toast').textContent).toBe('人数を確かめてください（1〜150名）');
    fill(page, { addCount: '150' });
    await page.act('submitReservation()');
    expect(page.posts('createReservation')[0].body.guests.adult).toBe(150);
  });
  it.each([['room_27', 'stay_27', false], ['sauna', 'sauna_1', true]])('サーバが人数で断った時、ふたみの日の話はサウナだけに添える（%s）', async (room, planId, futami) => {
    const page = await openStaffPage('staff.html', { api: { createReservation: () => ({ status: 400, json: { error: 'invalid_guest_count' } }) } });
    await choose(page, room, '2027-01-14', planId);
    fill(page);
    await page.act('submitReservation()');
    expect(page.el('toast').textContent).toBe('人数を確かめてください' + (futami ? '（ふたみの日のサウナは2〜8名です）' : ''));
  });

  it('登録できたら予約番号も出す（電話中に読み上げるので、消えるまでを長くする）', async () => {
    const page = await openStaffPage('staff.html', { api: created });
    page.run('var SHOWN = null, realToast = showToast; showToast = (m, ms) => { SHOWN = ms; realToast(m, ms); }; 0');
    await choose(page, 'room_27', '2027-01-14', 'stay_27');
    fill(page);
    await page.act('submitReservation()');
    expect(page.el('toast').textContent).toBe('2027年1月14日（木） 1号室（大部屋・27畳）\n試験 太郎さんの予約を登録しました\n予約番号 F-TEST01');
    expect(page.run('SHOWN')).toBeGreaterThanOrEqual(15000);
  });

  it('一覧の読み直しが遅くても、登録した施設・時間・番号をすぐ出す。後から届いても、次の予約の番号を書き換えない', async () => {
    let n = 0;
    const page = await openStaffPage('staff.html', {
      api: { createReservation: () => ({ status: 201, json: { reservationId: `F-TEST0${++n}`, internalId: `x${n}` } }) },
    });
    const book = async (hour: number) => {
      await choose(page, 'court_1', '2027-01-14', 'tennis_full');
      await page.act(`toggleHourSlot(${hour})`);
      fill(page);
      page.run('submitReservation()');
      await page.settle();
    };
    const done = (time: string, no: string) => `2027年1月14日（木） コートA ${time}\n試験 太郎さんの予約を登録しました\n予約番号 ${no}`;
    const release = page.holdReply('listReservations');
    await book(9);
    expect(page.el('toast').textContent).toBe(done('9:00 〜 10:00', 'F-TEST01'));
    await book(14);
    expect(page.el('toast').textContent).toBe(done('14:00 〜 15:00', 'F-TEST02'));
    await release();
    expect(page.el('toast').textContent).toBe(done('14:00 〜 15:00', 'F-TEST02'));
  });

  it('日帰りのカードに利用時間を出す。名前に時間が入っているプラン・泊まりには重ねない', async () => {
    const page = await openStaffPage('staff.html');
    await choose(page, 'room_27', '2027-01-14');
    expect(card(page, 'day_27_am')).toContain('日帰り午前（27畳） 8:30〜12:00 1,790円');
    expect(card(page, 'stay_27')).toContain('宿泊（27畳） 9,430円');
    await choose(page, 'midori', '2027-01-14');
    expect(card(page, 'midori_am').match(/8:30〜12:00/g)).toHaveLength(1);
    await choose(page, 'sauna', '2027-01-14');
    expect(card(page, 'sauna_1')).toContain('A 10:00-12:00 13,200円');
  });

  it('見せていない料金のまま登録しない（開いた時に、ふたみの日の情報がまだ無かった）', async () => {
    const page = await openStaffPage('staff.html', { api: created });
    await page.act('FUTAMI_DAYS = new Set(); 0');
    await choose(page, 'sauna', '2027-01-25', 'sauna_1');
    fill(page, { addCount: '4' });
    await page.act("FUTAMI_DAYS = new Set(['2027-01-25']); submitReservation()");
    expect(page.posts('createReservation')).toHaveLength(0);
    expect(card(page, 'sauna_1')).toContain('1名2,300円');
  });

  it('更新に失敗している間は、サウナの料金を断定しない。前に読めた「ふたみの日」は出し続け、回復後は選び直しになる', async () => {
    let status = 200;
    const page = await openStaffPage('staff.html', { api: { ...created, listReservations: () => ({ status, json: { reservations: [] } }) } });
    status = 500;
    await page.act('loadGcalData()');
    await choose(page, 'sauna', '2027-01-25');
    expect(card(page, 'sauna_1')).toContain('1名2,300円');
    await choose(page, 'sauna', '2027-01-24', 'sauna_1');
    expect(card(page, 'sauna_1')).toContain('料金は確認できません（ふたみの日かどうかを読み込めていません）');
    expect(card(page, 'sauna_1')).not.toContain('13,200円');
    fill(page);
    status = 200;
    await page.act('loadGcalData()');
    await page.act('submitReservation()');
    expect(page.posts('createReservation')).toHaveLength(0);
    expect(card(page, 'sauna_1')).toContain('13,200円');
    await page.act("selectPlan('sauna_1')");
    await page.act('submitReservation()');
    expect(page.posts('createReservation')).toHaveLength(1);
  });

  it('登録できたか分からない間は、閉じる前に聞く。やめれば同じキーで送り直せる。閉じたら、送った日の表を読み直す', async () => {
    const page = await openStaffPage('staff.html', { api: created });
    await choose(page, 'room_27', '2027-01-14', 'stay_27');
    fill(page);
    page.dropReply('createReservation');
    await page.act('submitReservation()');
    page.answers.push(false);
    await page.act('closeAddForm()');
    expect(page.confirms[0]).toContain('先ほどの送信が登録できたか、まだ分かっていません');
    await page.act('submitReservation()');
    const keys = page.posts('createReservation').map((c: any) => c.key);
    expect(keys[0]).toBeTruthy();
    expect(keys[1]).toBe(keys[0]);
    expect(page.confirms).toHaveLength(1); // 登録できて閉じる時は聞かない

    await choose(page, 'room_27', '2027-01-20', 'stay_27');
    fill(page);
    page.dropReply('createReservation');
    await page.act('submitReservation()');
    const reads = () => page.calls.filter(c => c.name === 'listReservations').length;
    const before = reads();
    page.el('addDate').value = '2027-01-14'; // 送らずに日付だけ変えて閉じる
    await page.act('closeAddForm()');
    expect(reads()).toBe(before + 1);
    expect(page.el('toast').textContent).toBe('2027年1月20日（水）の表で、登録されていないか確かめてください');
    expect(page.el('headerDate').innerHTML).toContain('1月20日');

    // 日付を直して送り直した時は、どちらの日に入ったか分からない → 両方を案内する
    await choose(page, 'room_27', '2027-01-14', 'stay_27');
    fill(page);
    page.dropReply('createReservation');
    await page.act('submitReservation()');
    page.el('addDate').value = '2027-01-20';
    await page.act('onRoomChange()');
    await page.act("selectPlan('stay_27')");
    page.dropReply('createReservation');
    await page.act('submitReservation()');
    await page.act('closeAddForm()');
    expect(page.el('toast').textContent).toBe('2027年1月14日（木）と2027年1月20日（水）の表で、登録されていないか確かめてください');
  });

  it('送信中に閉じていても、登録できたか分からなければフォームをもう一度出す', async () => {
    const page = await openStaffPage('staff.html', { api: created });
    await choose(page, 'room_27', '2027-01-14', 'stay_27');
    fill(page);
    const shown: string[] = [];
    page.el('addModal').classList = { add: () => shown.push('open'), remove: () => shown.push('close') };
    page.dropReply('createReservation');
    page.run('submitReservation(); closeAddForm()');
    await page.settle();
    expect(shown).toEqual(['close', 'open']);
  });

  it('時間を選ぶ前は「空き」と出さない：終日休止・満室は選べず、ほかは「時間を選ぶと確認します」', async () => {
    const allDay = from(9, 21).flatMap(h => [`${String(h).padStart(2, '0')}00`, `${String(h).padStart(2, '0')}30`]);
    const page = await openStaffPage('staff.html', {
      api: {
        ...listServer([tennis('FULLAA1', 'court_2', allDay)]).api,
        businessCalendar: () => ({ json: { defaultClosedDays: [2], forceOpen: [], forceClosed: [], facilityClosed: ['court_3|2027-01-14'] } }),
      },
    });
    await choose(page, 'court_1', '2027-01-14', 'tennis_full');
    const rooms = () => plain(page.el('roomAssignCards').innerHTML);
    expect(rooms()).toMatch(/コートA 時間を選ぶと確認します .*コートB × 満室 .*コートC × 休止中 .*コートD 時間を選ぶと確認します/);
    expect(rooms()).not.toContain('○ 空き');
    expect(page.el('roomAssignCards').innerHTML).not.toMatch(/selectRoom\('court_[23]'\)/);
    await page.act('toggleHourSlot(10)');
    expect(rooms()).toMatch(/コートA ○ 空き .*コートB × 埋まり .*コートC × 休止中/);
  });

  it('住所検索：閉じて次の予約を開いた後・手で入れた後に届いた住所は入れない', async () => {
    const page = await openStaffPage('staff.html', {
      api: { 'api/search': () => ({ json: { results: [{ address1: '愛媛県', address2: '伊予市', address3: '双海町' }] } }) },
    });
    const search = async () => {
      page.el('addZip').value = '7991471';
      const release = page.holdReply('api/search');
      page.run('lookupAddAddress()');
      await page.settle();
      return release;
    };
    await page.act('openAddForm()');
    let release = await search();
    await page.act('closeAddForm(); openAddForm()');
    await release();
    expect(page.el('addAddress1').value).toBe('');
    release = await search();
    page.el('addAddress1').value = '手で入れた住所';
    await release();
    expect(page.el('addAddress1').value).toBe('手で入れた住所');
    page.el('addAddress1').value = '';
    await (await search())();
    expect(page.el('addAddress1').value).toBe('愛媛県伊予市双海町');
  });

  it('電話番号が空なら、送る前に止める', async () => {
    const page = await openStaffPage('staff.html', { api: created });
    await choose(page, 'room_27', '2027-01-14', 'stay_27');
    fill(page, { addPhone: ' ' });
    await page.act('submitReservation()');
    expect(page.posts('createReservation')).toHaveLength(0);
    expect(page.el('toast').textContent).toBe('電話番号を入力してください');
  });

  it('1年より先は年を読ませて確認する。止めはしない', async () => {
    const page = await openStaffPage('staff.html', { api: created });
    await choose(page, 'room_27', '2072-01-31', 'stay_27');
    fill(page);
    page.answers.push(false);
    await page.act('submitReservation()');
    expect(page.confirms[0]).toContain('2072年1月31日');
    expect(page.posts('createReservation')).toHaveLength(0);
    await page.act('submitReservation()');
    expect(page.posts('createReservation')).toHaveLength(1);
    expect(page.el('headerDate').innerHTML).toContain('2072年');
  });

  it('一覧の更新中でもサウナを登録できる。更新が失敗したら、ふたみの日の情報は使わない', async () => {
    let status = 200;
    const page = await openStaffPage('staff.html', {
      api: { listReservations: () => ({ status, json: { reservations: [] } }) },
    });
    page.run('loadGcalData()');
    expect(page.run('FUTAMI_DAYS_LOADED')).toBe(true);
    await page.settle();
    status = 500;
    await page.act('loadGcalData()');
    expect(page.run('FUTAMI_DAYS_LOADED')).toBe(false);
  });

  it('全室貸切は、選んでいない部屋が埋まっていても不可。前の組が朝に出るだけなら可', async () => {
    const slots = (room: string, d1: string, d2: string) =>
      [16, 17, 18, 19, 20, 21, 22, 23].map(h => `${room}|${d1}|${h}`).concat([0, 1, 2, 3, 4, 5, 6, 7, 8, 9].map(h => `${room}|${d2}|${h}`));
    const stay = {
      id: 'aaaaaa1', planId: 'stay_6', roomIds: ['room_6_2'], startDate: '2027-01-14', endDate: '2027-01-15', nights: 1,
      slots: slots('room_6_2', '2027-01-14', '2027-01-15'), status: 'confirmed', customer: { name: '試験' },
    };
    const page = await openStaffPage('staff.html', { api: { listReservations: () => ({ json: { reservations: [stay] } }) } });
    await choose(page, 'room_6_1', '2027-01-14');
    expect(card(page, 'stay_all')).toContain('× 埋まり（3号室）');
    expect(card(page, 'stay_6')).toContain('○ 空き');
    await choose(page, 'room_6_1', '2027-01-15');
    expect(card(page, 'stay_all')).toContain('○ 空き');
  });

  it('全室貸切では1部屋を選ばせず、6部屋ぜんぶを押さえると出す。送るのも6部屋。ほかのプランに戻せば選べる', async () => {
    const page = await openStaffPage('staff.html', { api: created });
    await choose(page, 'room_6_1', '2027-01-14', 'stay_all');
    const rooms = page.el('roomAssignCards');
    expect(plain(rooms.innerHTML)).toBe('6部屋すべてを押さえます（1号室・2号室・3号室・5号室・6号室・体験学習室）');
    expect(rooms.innerHTML).not.toContain('selectRoom');
    await page.act("selectPlan('stay_6')");
    expect(rooms.innerHTML).toContain("selectRoom('room_6_2')");
    await page.act("selectPlan('stay_all')");
    fill(page);
    await page.act('submitReservation()');
    expect(page.posts('createReservation')[0].body.roomIds.slice().sort()).toEqual(['room_27', 'room_6_1', 'room_6_2', 'room_6_3', 'room_6_4', 'room_exp']);
  });

  it('休館日・休止中の部屋は「空き」と出さない。時間の一覧からも休止の時間を外す', async () => {
    const page = await openStaffPage('staff.html', {
      api: {
        businessCalendar: () => ({
          json: { defaultClosedDays: [2], forceOpen: [], forceClosed: [], facilityClosed: ['room_27|2027-01-14', 'court_2|2027-01-14|10'] },
        }),
      },
    });
    await choose(page, 'room_27', '2027-01-12');
    expect(card(page, 'stay_27')).toContain('× 休館日');
    await choose(page, 'room_27', '2027-01-14');
    expect(card(page, 'stay_27')).toContain('× 休止中');
    // 停止の前の日に泊まり、停止日の朝に出るだけの予約は受けられる（サーバと同じ）
    await choose(page, 'room_27', '2027-01-13');
    expect(card(page, 'stay_27')).toContain('○ 空き');

    // コートを替えたら、そのコートの空きで時間を作り直し、使えない時間は外して知らせる
    await choose(page, 'court_1', '2027-01-14', 'tennis_full');
    await page.act('toggleHourSlot(10); toggleHourSlot(11)');
    await page.act("selectRoom('court_2')");
    expect(page.json('selectedHourSlots')).toEqual([11]);
    expect(page.el('toast').textContent).toContain('10:00');
    expect(page.el('hourSlots').innerHTML).toMatch(/hour-chip disabled" data-hour="10" onclick=""/);
  });
});

describe('日別の表（staff.html）', () => {
  const band = (page: any): string => (page.el('dayBand').style.display === 'none' ? '' : page.el('dayBand').textContent);
  const show = (page: any, d: string) => page.act(`jumpToDate('${d}')`);

  it('休館日は帯を出し、空きに数えない。残っている予約は隠さない', async () => {
    const res = {
      id: 'aaaaaa1', planId: 'day_27_am', roomIds: ['room_27'], startDate: '2027-01-12', endDate: '2027-01-12', nights: 0,
      slots: [8, 9, 10, 11].map(h => `room_27|2027-01-12|${h}`), status: 'confirmed', customer: { name: '残りの客' },
    };
    const page = await openStaffPage('staff.html', { api: { listReservations: () => ({ json: { reservations: [res] } }) } });
    await show(page, '2027-01-12');
    expect(band(page)).toContain('休館日です（定休日）');
    expect(page.el('statAvailable').textContent).toBe(0);
    expect(page.el('statReservations').textContent).toBe(1);
    expect(page.el('matrixBody').innerHTML).toContain('残りの客');
    await show(page, '2027-01-13');
    expect(band(page)).toBe('');
    expect(page.el('statAvailable').textContent).toBeGreaterThan(300);
  });

  it('休館日の設定を読めない時は「確認できません」と出す。前に読めていた休館日は休館のまま', async () => {
    let status = 500;
    const page = await openStaffPage('staff.html', {
      api: { businessCalendar: () => ({ status, json: { defaultClosedDays: [2], forceOpen: [], forceClosed: [], facilityClosed: [] } }) },
    });
    expect(band(page)).toContain('確認できません');
    status = 200;
    await page.act('loadGcalData()');
    expect(band(page)).toBe('');
    status = 500;
    await page.act('loadGcalData()');
    await show(page, '2027-01-12');
    expect(band(page)).toContain('休館日です');
  });
});

describe('日別の表：受付していない時間', () => {
  it('サウナ8時・キャンプ午前・ロッジ朝は灰色で、空きに数えない。テニス8時台（8:30〜受付）と、入っている予約はそのまま', async () => {
    const night = reservation('CAMPCA1', 'camp_stay', ['camp_1'], { '2027-01-13': from(14, 23), '2027-01-14': from(0, 12) }, { isCamp: true });
    const page = await openStaffPage('staff.html', { api: listServer([night]).api });
    await page.act("jumpToDate('2027-01-14')");
    const cells = (name: string): string => { // 8時から順に。灰＝受付なし・空＝空き・予＝予約
      const row: string = page.el('matrixBody').innerHTML.split('<tr').find((x: string) => x.includes(name));
      return Array.from(row.matchAll(/<div class="(cell available|cell closed|block-cell)/g))
        .map(m => ({ 'cell available': '空', 'cell closed': '灰', 'block-cell': '予' } as any)[m[1]]).join('');
    };
    expect(cells('サンセットサウナ')).toBe('灰灰空空空空空空空空空空灰灰');
    expect(cells('キャンプ区画②')).toBe('灰灰灰灰灰灰空空空空空空空空');
    expect(cells('キャンプ区画①')).toBe('予予予予予灰空空空空空空空空');
    expect(cells('ロッジA')).toBe('灰灰空空空空空空空空空空空空');
    for (const name of ['コートA', '半面コート', '2号室', 'みどりの広場']) expect([name, cells(name)]).toEqual([name, '空'.repeat(14)]);
    const free = (page.el('matrixBody').innerHTML.match(/cell available/g) || []).length;
    expect(page.el('statAvailable').textContent).toBe(free);
  });
});

describe('予約番号の検索（staff.html）', () => {
  it('部屋を全部と、利用期間を出す（3部屋で1件の予約を、1部屋の予約に見せない）', async () => {
    const three = reservation('SEARCH1', 'stay_6', ['room_6_1', 'room_6_2', 'room_6_3'], { '2027-01-14': from(16, 23), '2027-01-15': from(0, 9) });
    const page = await openStaffPage('staff.html', { api: listServer([three, tennis('TENNIS1', 'court_1', ['0900', '0930'])]).api });
    const search = async (q: string) => { await page.act(`searchByDisplayId('${q}')`); return plain(page.el('displayIdResults').innerHTML); };
    const found = await search('f-search');
    expect(found).toContain('F-SEARCH SEARCH1 / 2027年1月14日（木）〜1月15日（金）・1泊');
    expect(found).toContain('2号室（6畳）・3号室（6畳）・5号室（6畳）（3部屋で1件の予約）');
    expect(found).not.toContain('TENNIS1');
    expect(await search('F-TENNIS')).toContain('2027年1月14日（木） コートA');
    await page.act("closeSearchAndShowDetail('SEARCH1_room_6_1')");
    expect(page.json('DETAIL_SHOWN').origId).toBe('SEARCH1');
  });
});

describe('日別の表：1時間のマスに2件入るテニス（8:30〜・9:30〜）', () => {
  it('3件続いても、どの予約も表に出て、それぞれの詳細を開ける', async () => {
    const list = [tennis('XXXXXX1', 'court_1', ['0930', '1000']), tennis('WWWWWW1', 'court_1', ['0830', '0900']), tennis('YYYYYY1', 'court_1', ['1030', '1100'])];
    const page = await openStaffPage('staff.html', { api: listServer(list).api });
    await page.act("jumpToDate('2027-01-14')");
    const rowHtml: string = page.el('matrixBody').innerHTML.split('<tr').find((x: string) => x.includes('コートA'));
    const cells = Array.from(rowHtml.matchAll(/<td[^>]*>(.*?)<\/td>/g))
      .map(m => Array.from(m[1].matchAll(/showDetail\('(\w)/g)).map(x => x[1]).join('+')); // 予約IDの頭文字
    expect(cells.slice(0, 5)).toEqual(['W', 'W+X', 'X+Y', 'Y', '']);
    expect(rowHtml.match(/XXXXXX1<\/span>/g)).toHaveLength(2);
  });
});

describe('予約の詳細（staff.html）', () => {
  const night = (d1: string, d2: string) => ({ [d1]: from(16, 23), [d2]: from(0, 9) });
  const stay = (over: any = {}, d1 = '2027-01-14', d2 = '2027-01-15') => reservation('STAYAA1', 'stay_6', ['room_6_1'], night(d1, d2), over);
  const camp = (sites: string[]) => reservation('CAMPCA1', 'camp_stay', sites, { '2027-01-14': from(14, 23), '2027-01-15': from(0, 12) }, { isCamp: true });
  const openDetail = async (list: any[], id: string, api: any = {}) => {
    const { server, api: listApi } = listServer(list);
    const page = await openStaffPage('staff.html', { api: { ...listApi, ...api } });
    await page.act(`showDetail('${id}')`);
    return { server, page };
  };
  const ok = () => ({ json: { ok: true } });

  it('開いている間に中身が変わったら描き直して知らせ、同じなら触らない（開いている履歴を消さない）', async () => {
    const { server, page } = await openDetail([stay()], 'STAYAA1');
    page.el('auditLogArea').innerHTML = '履歴を見ている途中';
    await page.act('loadGcalData()');
    expect(page.el('auditLogArea').innerHTML).toBe('履歴を見ている途中');
    server.list = [stay({}, '2027-01-20', '2027-01-21')];
    await page.act('loadGcalData()');
    expect(page.el('detailContent').innerHTML).toContain('2027年1月20日（水）〜1月21日（木）');
    expect(page.el('toast').textContent).toBe('ほかの端末で変更されました');
  });
  it('部屋が入れ替わって行のIDが変わっても、同じ予約を引き直す。取り消されたら閉じて知らせる', async () => {
    const two = reservation('STAYAA1', 'stay_6', ['room_6_1', 'room_6_2'], night('2027-01-14', '2027-01-15'));
    const { server, page } = await openDetail([two], 'STAYAA1_room_6_2');
    server.list = [stay()];
    await page.act('loadGcalData()');
    expect(page.el('detailTitle').textContent).toContain('2号室');
    server.list = [];
    await page.act('loadGcalData()');
    expect(page.json('DETAIL_SHOWN')).toBeNull();
    expect(page.el('toast').textContent).toBe('この予約は取り消されました');
  });
  it('自分で保存した変更を「ほかの端末で変更」と言わない', async () => {
    const { server, page } = await openDetail([stay()], 'STAYAA1', {
      updateReservation: (c: Call) => { server.list = [stay({ note: c.body.note })]; return ok(); },
    });
    await page.act("openEditModal('STAYAA1')");
    page.el('editNote').value = '遅れて到着'; page.el('editName').value = '試験'; page.el('editPhone').value = '0';
    await page.act('saveEdit()');
    expect(page.el('toast').textContent).toBe('保存しました');
  });

  it('泊まりの終わりの時刻に「翌」を付ける。2泊以上は「最終日の」。日帰りには付けない', async () => {
    const nights2 = reservation('STAYBB2', 'stay_6', ['room_6_2'], { '2027-01-14': from(16, 23), '2027-01-15': [...from(0, 9), ...from(16, 23)], '2027-01-16': from(0, 9) });
    const list = [stay(), nights2, camp(['camp_1']), tennis('TENNIS1', 'court_1', ['0900', '0930'])];
    const { page } = await openDetail(list, 'STAYAA1');
    const time = async (id: string) => {
      await page.act(`showDetail('${id}')`);
      return (plain(page.el('detailContent').innerHTML).match(/ 時間 (.*?) (?:区画数|人数)/) || [])[1];
    };
    expect(await time('STAYAA1')).toBe('16:00 〜 翌10:00');
    expect(await time('STAYBB2')).toBe('16:00 〜 最終日の10:00');
    expect(await time('CAMPCA1')).toBe('14:00 〜 翌13:00');
    expect(await time('TENNIS1')).toBe('09:00 〜 10:00');
  });

  it('利用日でない予約のチェックインは、日付を見せて聞く。やめれば付けない。当日・朝に出る日・取り消しでは聞かない', async () => {
    const today = '2027-01-09'; // 画面の「今日」（staffPageHarness）
    const { page } = await openDetail([
      stay({}, '2027-02-20', '2027-02-21'), reservation('TODAYA1', 'stay_6', ['room_6_2'], night(today, '2027-01-10')),
      reservation('LEAVEA1', 'stay_6', ['room_6_3'], night('2027-01-08', today)),
    ], 'STAYAA1');
    page.run('var MARKS = null; localStorage.setItem = (k, v) => { MARKS = v; }; localStorage.getItem = () => MARKS; 0');
    expect(plain(page.el('detailContent').innerHTML)).toContain('チェックインの印はこの端末だけに残ります');
    page.answers.push(false);
    await page.act("toggleCheckin('STAYAA1')");
    expect(page.confirms).toEqual(['利用日は2027年2月20日（土）です。チェックインにしますか？']);
    expect(page.run('MARKS')).toBeNull();
    await page.act("toggleCheckin('STAYAA1')");
    expect(page.confirms).toHaveLength(2);
    for (const id of ['STAYAA1', 'TODAYA1', 'LEAVEA1']) await page.act(`toggleCheckin('${id}')`); // 1つ目は取り消し
    expect(page.confirms).toHaveLength(2);
    expect(Object.keys(JSON.parse(page.run('MARKS')))).toEqual(['TODAYA1|room_6_2', 'LEAVEA1|room_6_3']);
  });

  it('取り消しの確認に、予約番号と利用時間を出す。返事だけ落ちたら、断定せずに表を読み直す', async () => {
    const list = [tennis('TENNIS1', 'court_1', ['0900', '0930', '1400', '1430'])];
    const { server, page } = await openDetail(list, 'TENNIS1', { cancelReservation: () => { server.list = []; return ok(); } });
    page.dropReply('cancelReservation');
    page.run('var TOASTS = [], realToast = showToast; showToast = (m, ms) => { TOASTS.push(m); realToast(m, ms); }; 0');
    await page.act("cancelReservationApi('TENNIS1')");
    expect(page.confirms[0]).toContain('予約番号：F-TENNIS');
    expect(page.confirms[0]).toContain('時間：09:00 〜 10:00、14:00 〜 15:00');
    expect(page.json('TOASTS')).toEqual(['取り消せたか確認できません。表を読み直します', 'この予約は取り消されました']);
    expect(page.el('matrixBody').innerHTML).not.toContain('TENNIS1');
  });

  it('修正・区画変更・取り消しを2度押ししても、送るのは1回', async () => {
    const { page } = await openDetail([camp(['camp_1'])], 'CAMPCA1', { updateReservation: ok, changeCampSites: ok, cancelReservation: ok });
    await page.act("openEditModal('CAMPCA1')");
    page.el('editNote').value = '備考'; page.el('editName').value = '試験'; page.el('editPhone').value = '0';
    page.run('saveEdit(); saveEdit()');
    expect(page.el('editSaveBtn').disabled).toBe(true);
    await page.settle();
    await page.act("openCampChangeModal('CAMPCA1', 'camp_1', '2027-01-14', 1); toggleCampChangeSite('camp_4')");
    page.run('saveCampChange(); saveCampChange()');
    await page.settle();
    page.run("showDetail('CAMPCA1'); cancelReservationApi('CAMPCA1'); cancelReservationApi('CAMPCA1')");
    await page.settle();
    for (const name of ['updateReservation', 'changeCampSites', 'cancelReservation']) expect([name, page.posts(name).length]).toEqual([name, 1]);
    expect(page.confirms).toHaveLength(1);
  });
  it('保存を待つ間に開いた、別の予約の修正画面は閉じない', async () => {
    const { page } = await openDetail([stay(), tennis('TENNIS1', 'court_1', ['0900', '0930'])], 'STAYAA1', { updateReservation: ok });
    await page.act("openEditModal('STAYAA1')");
    page.el('editNote').value = '備考'; page.el('editName').value = '試験'; page.el('editPhone').value = '0';
    const release = page.holdReply('updateReservation');
    page.run('saveEdit()');
    await page.settle();
    await page.act("closeEditModal(); closeDetail(); showDetail('TENNIS1'); openEditModal('TENNIS1')");
    page.el('editNote').value = '打ちかけ';
    await release();
    expect(page.json('_editContext').id).toBe('TENNIS1');
    expect(page.el('editNote').value).toBe('打ちかけ');
    expect(page.json('DETAIL_SHOWN').origId).toBe('TENNIS1');
  });

  describe('キャンプの区画変更', () => {
    const openChange = async (facilityClosed: string[], reply: any = ok()) => {
      const { page } = await openDetail([camp(['camp_1'])], 'CAMPCA1', {
        businessCalendar: () => ({ json: { defaultClosedDays: [2], forceOpen: [], forceClosed: [], facilityClosed } }),
        changeCampSites: () => reply,
      });
      await page.act("openCampChangeModal('CAMPCA1', 'camp_1', '2027-01-14', 1)");
      return { page, html: (): string => page.el('campChangeContent').innerHTML };
    };
    it('休止中の区画は選べない。チェックアウト日だけの停止は選べる。対象期間は開始〜終了で出す', async () => {
      const { html } = await openChange(['camp_2|2027-01-14', 'camp_3|2027-01-15', 'camp_4|2027-01-15|9']);
      expect(plain(html())).toMatch(/区画① 選択中 区画② 休止中 区画③ 空き 区画④ 休止中 区画⑤ 空き/);
      expect(html()).not.toMatch(/toggleCampChangeSite\('camp_[24]'\)/);
      expect(html()).toContain("toggleCampChangeSite('camp_3')");
      expect(plain(html())).toContain('対象期間：2027年1月14日（木）〜1月15日（金）・1泊');
    });
    it.each([
      ['変わる', 790, 1580, '区画を変更しました。請求額：790円 → 1,580円'],
      ['変わらない', 790, 790, '区画を変更しました'],
      ['計算しない予約', null, null, '区画を変更しました'],
      ['金額を返さない前のサーバ', 790, undefined, '区画を変更しました'],
    ])('請求額が%s時の知らせ。返事を待つ間に一覧が更新されても、変更前の金額を出す', async (_n, before, total, text) => {
      const priced = (sum: any, sites: string[]) => ({ ...camp(sites), pricing: sum === null ? null : { total: sum } });
      const { server, page } = await openDetail([priced(before, ['camp_1'])], 'CAMPCA1', {
        changeCampSites: () => { server.list = [priced(total === undefined ? before : total, ['camp_1', 'camp_2'])]; return { json: { id: 'CAMPCA1', total } }; },
      });
      await page.act("closeDetail(); openCampChangeModal('CAMPCA1', 'camp_1', '2027-01-14', 1); toggleCampChangeSite('camp_2')");
      const release = page.holdReply('changeCampSites');
      page.run('saveCampChange()');
      await page.settle();
      await page.act('loadGcalData()');
      await release();
      expect(page.el('toast').textContent).toBe(text);
    });
    it.each([
      [{ error: 'facility_closed', detail: 'camp_5|2027-01-14|14' }, '休止設定で止まっています'],
      [{ error: 'closed_day' }, '休館日に設定されています'],
      [{ error: 'camp_sites_too_many_slots', detail: '区画を減らしてください' }, '区画を減らしてください'],
      [{ error: 'slot_conflict', conflicts: ['camp_5|2027-01-14|14', 'camp_5|2027-01-14|15'] }, '他予約と重複しています：区画⑤'],
    ])('保存できない理由を、記号でなく日本語で出す %#', async (json, text) => {
      const { page } = await openChange([], { status: 400, json });
      await page.act("toggleCampChangeSite('camp_5')");
      await page.act('saveCampChange()');
      expect(page.el('toast').textContent).toContain(text);
      expect(page.el('toast').textContent).not.toContain('|');
    });
  });
});

describe('テニスの表（staff_tennis.html）', () => {
  const show = async (list: any[], api: any = {}) => {
    const { server, api: listApi } = listServer(list);
    const page = await openStaffPage('staff_tennis.html', { api: { ...listApi, ...api } });
    await page.act("showDetail('TENNIS1')");
    return { server, page, text: () => plain(page.el('popupBody').innerHTML) };
  };

  it('詳細を開いている間に時間が変わったら描き直して知らせ、取り消しの確認にも新しい時間と予約番号を出す', async () => {
    const { server, page, text } = await show([tennis('TENNIS1', 'court_1', ['0900', '0930'])]);
    page.el('popupBody').innerHTML = '見ている途中';
    await page.act('loadData()');
    expect(text()).toBe('見ている途中');
    server.list = [tennis('TENNIS1', 'court_1', ['1400', '1430'])];
    await page.act('loadData()');
    expect(text()).toMatch(/^ほかの端末で変更されました Aコート 14:00 〜 15:00/);
    page.answers.push(false);
    await page.act("cancelReservation('TENNIS1')");
    expect(page.confirms[0]).toContain('予約番号：F-TENNIS');
    expect(page.confirms[0]).toContain('時間：14:00 〜 15:00');
  });

  it('取り消しは届いたが返事だけ落ちたら、失敗と断定せずに読み直す', async () => {
    const { server, page, text } = await show([tennis('TENNIS1', 'court_1', ['0900', '0930'])], {
      cancelReservation: () => { server.list = []; return { json: { ok: true } }; },
    });
    page.dropReply('cancelReservation');
    await page.act("cancelReservation('TENNIS1')");
    expect(page.alerts).toEqual(['取り消せたか確認できません。表を読み直します']);
    expect(page.el('tennisTable').innerHTML).not.toContain('TENNIS1');
    expect(text()).toBe('この予約は取り消されました');
  });

  it('詳細を開いている間にほかの施設へ変更されたら、「取り消されました」と言わない', async () => {
    const { server, page, text } = await show([tennis('TENNIS1', 'court_1', ['0900', '0930'])]);
    server.list = [reservation('TENNIS1', 'stay_6', ['room_6_1'], { '2027-01-14': from(16, 23), '2027-01-15': from(0, 9) })];
    await page.tick();
    expect(text()).toBe('この予約はほかの施設に変更されました。「📋 詳細」の画面で確かめてください');
    const gone = await show([tennis('TENNIS1', 'court_1', ['0900', '0930'])]);
    gone.server.list = [tennis('TENNIS1', 'court_1', ['0900', '0930'])].map(r => ({ ...r, status: 'cancelled' }));
    await gone.page.tick();
    expect(gone.text()).toBe('この予約は取り消されました');
  });

  it('古い設定の返事が後から届いても、休館日が表から消えない。サーバの60秒の控えも通さない', async () => {
    const { server, api } = calendarServer();
    const page = await openStaffPage('staff_tennis.html', { api });
    const release = page.holdReply('businessCalendar');
    page.run('loadData()');
    await page.settle();
    server.cal = { ...server.cal, forceClosed: ['2027-01-28'], version: 4 };
    await page.act('loadData()');
    await release();
    expect(page.json('BUSINESS_CAL').forceClosed).toEqual(['2027-01-28']);
    for (const c of page.calls.filter(x => x.name === 'businessCalendar')) expect(c.query.get('fresh')).toBe('1');
  });

  it('定休日でも、予約が残っているコートは帯で隠さない', async () => {
    const res = {
      id: 'aaaaaa1', planId: 'tennis_full', roomIds: ['court_1'], startDate: '2027-01-12', endDate: '2027-01-12',
      slots: ['court_1|2027-01-12|0900', 'court_1|2027-01-12|0930'], status: 'confirmed', isTennis: true, customer: { name: '残り客' },
    };
    const page = await openStaffPage('staff_tennis.html', { api: { listReservations: () => ({ json: { reservations: [res] } }) } });
    const html: string = page.el('tennisTable').innerHTML;
    expect(html).toContain('残り客');
    expect(html.match(/定 休 日/g)).toHaveLength(4 * 6 - 1); // 火曜4日×6コートのうち、残っている1コートだけマスごと
    expect(html).toContain('<td class="closed-cell" style="border-left:2px solid #b45309;">休</td>');
  });

  it('紙：背景が刷られなくても予約が読める。見出しに年月を残し、同期の札は出さない', () => {
    const print = (pageText('staff_tennis.html').match(/@media print \{\n  \/\* 見出し[\s\S]*?\n\}/) || [''])[0];
    const booked = (print.match(/\.tennis-table \.booked \{([^}]*)\}/) || ['', ''])[1];
    expect(booked).toMatch(/color: #000/);
    expect(booked).toMatch(/border: 1\.5px solid #000/);
    expect(booked).toMatch(/print-color-adjust: exact/);
    expect(print).toMatch(/\.booked \.cont \{ display: inline; \}/);
    expect(print).toMatch(/#syncIndicator[^{]*\{ display: none !important; \}/);
    expect(print).not.toMatch(/\.header \{[^}]*display: none/);
  });
});

describe('ログイン欄（auth-bootstrap.js）', () => {
  it('★「未ログイン」の知らせがログイン欄より先に来ても取りこぼさない（本文を読み終えてから見張る）', () => {
    const src = pageText('assets/js/auth-bootstrap.js');
    const boot = (readyState: string) => {
      const waiting: (() => void)[] = [];
      let watching = 0;
      const auth = { onAuthStateChanged: () => { watching++; } };
      const document: any = {
        readyState, body: {}, currentScript: null, getElementById: () => null, querySelector: () => null,
        addEventListener: (name: string, cb: () => void) => { if (name === 'DOMContentLoaded') waiting.push(cb); },
      };
      const sandbox: any = { document, console, firebase: { initializeApp() {}, auth: () => auth } };
      sandbox.window = sandbox;
      vm.runInNewContext(src, sandbox);
      return { now: () => watching, ready: () => waiting.forEach(cb => cb()) };
    };
    const early = boot('loading');
    expect(early.now()).toBe(0);
    early.ready();
    expect(early.now()).toBe(1);
    expect(boot('complete').now()).toBe(1);
  });
});
