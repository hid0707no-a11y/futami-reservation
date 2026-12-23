// 公開画面 index.html の通し（2026-12-23 の見直しで直した所を固定する）
//
// 判定そのものは availability.test.ts が見る。ここで見るのは「画面がその判定を本当に通しているか」と、
// 409・通信断・送信中のように、実物の画面で手では再現しにくい流れ。

import * as fs from 'fs';
import * as path from 'path';
import { openPublicPage, PageOptions } from './publicPageHarness';
import { canonicalizeReservation } from '../src/lib/reservationPlans';
import { validateReservationBody } from '../src/lib/validation';
import { VALID_ROOM_IDS } from '../src/constants';

const PP_ROOT = path.join(__dirname, '..', '..');
const ppRead = (file: string): string => fs.readFileSync(path.join(PP_ROOT, file), 'utf8');
const publicIndexHtml = ppRead('index.html');
const ppPricing = JSON.parse(ppRead('docs/pricing.json'));

const FRI = '2027-01-08';
const SAT = '2027-01-09';
const SUN = '2027-01-10';
const FUTAMI = '2027-01-25';
const TODAY = '2026-12-23';

const keys = (room: string, date: string, hours: number[]) => hours.map(h => `${room}|${date}|${h}`);
const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => from + i);
const conflict = { status: 409, json: { error: 'slot_conflict', conflicts: [] } };
const networkError = () => { throw new TypeError('Failed to fetch'); };

describe('サウナ：日付を変えて「通常日⇄ふたみの日」が変わったら描き直す', () => {
  const NORMAL = '13,200円 /グループ';
  const PER_HEAD = '2,300円 /人（ふたみの日）';

  it('通常日 → ふたみの日：料金行・案内・人数欄がふたみの日になり、1名は2名に上がる', async () => {
    const p = await openPublicPage();
    p.pick('fg_sauna', FRI, 'sauna_1');
    p.run('stepBookingGuests(-1)');
    expect(p.state('guests')).toBe(1);
    expect(p.text('room-booking-content')).toContain(NORMAL);
    p.setDate(FUTAMI);
    const text = p.text('room-booking-content');
    expect(text).toContain(PER_HEAD);
    expect(text).toContain('Futami Special Day');
    expect(text).toContain('ご利用人数（2〜8名）');
    expect(text).not.toContain(NORMAL);
    expect(p.text('booking-guest-count')).toBe('2');
    expect(p.text('booking-price-summary')).toContain('4,600円');
    expect(p.el('booking-date').value).toBe(FUTAMI);
    expect(p.el('booking-date').min).toBe(TODAY); // 描き直しても日付欄の範囲は付いたまま
  });

  it('ふたみの日 → 通常日：グループ料金に戻り、案内が消える', async () => {
    const p = await openPublicPage();
    p.pick('fg_sauna', FUTAMI, 'sauna_1');
    p.setDate(FRI);
    const text = p.text('room-booking-content');
    expect(text).toContain(NORMAL);
    expect(text).not.toContain('Futami Special Day');
    expect(text).toContain('ご利用人数（8名まで）');
    expect(p.text('booking-price-summary')).toContain('13,200円');
  });

  it('通常日どうしでは1名のまま（下限2名はふたみの日だけ・2026-08-03 の事故の再発防止）', async () => {
    const p = await openPublicPage();
    p.pick('fg_sauna', FRI, 'sauna_1');
    p.run('stepBookingGuests(-1)');
    p.setDate(SAT);
    expect(p.state('guests')).toBe(1);
  });

  it('完売のふたみの日から空いている日へ変えると、確定へ進むボタンが戻る', async () => {
    const p = await openPublicPage({ futamiDays: [FUTAMI, FRI], occupied: keys('sauna_share', FUTAMI, [10, 11]) });
    p.pick('fg_sauna', FRI, 'sauna_1');
    p.setDate(FUTAMI);
    expect(p.el('confirm-btn').disabled).toBe(true);
    p.setDate(FRI);
    expect(p.el('confirm-btn').disabled).toBe(false);
  });

  it('予約した直後のふたみの日の枠は、続けて予約する画面でも満室になる', async () => {
    const p = await openPublicPage();
    p.pick('fg_sauna', FUTAMI, 'sauna_1');
    p.toReview();
    await p.submit();
    expect(p.screen()).toBe('screen-done');
    expect(p.level('sauna_1', FUTAMI)).toBe('none');
    expect(p.level('sauna_2', FUTAMI)).toBe('ok');
  });
});

describe('サウナ：予約の後にふたみの日が動いて、逆の名前の枠が残っている日も満室', () => {
  it.each([
    ['ふたみの日に、通常の貸切の枠', FUTAMI, 'sauna'],
    ['通常日に、ふたみの日の枠', FRI, 'sauna_share'],
  ])('%s', async (_, date, room) => {
    const p = await openPublicPage({ occupied: keys(room, date, [10, 11]) });
    expect([p.level('sauna_1', date), p.level('sauna_2', date), p.dayLevel('fg_sauna', date)]).toEqual(['none', 'ok', 'few']);
    expect(p.search(date, 2)).not.toContain('sauna_1');
    p.run(`showMonthlyCalendar('fg_sauna'); selectDateFromCalendar('${date}')`);
    expect(p.html('plan-list-fg_sauna')).not.toContain("selectPlan('sauna_1')");
    p.run("selectPlan('sauna_1'); proceedToConfirm()"); // 一覧を通らずに開いても進めない
    expect(p.screen()).toBe('screen-room-booking');
    if (date === FUTAMI) expect(p.el('confirm-btn').disabled).toBe(true);
  });
});

describe('確認へ進む前に、空きと締切を見直す', () => {
  const tryDate = async (opts: PageOptions, facility: string, plan: string, date: string) => {
    const p = await openPublicPage(opts);
    p.pick(facility, FRI, plan);
    p.setDate(date);
    p.run('proceedToConfirm()');
    return p;
  };

  it('予約済みの日に変えたら進めない', async () => {
    const p = await tryDate({ occupied: keys('room_27', SAT, [8]) }, 'fg_fureai_day_27', 'day_27_am', SAT);
    expect(p.screen()).toBe('screen-room-booking');
    expect(p.alerts.join()).toContain('すでに予約が入っています');
  });

  it('当日のもう終わった時間帯には進めない', async () => {
    const p = await tryDate({ now: `${TODAY}T18:00:00+09:00` }, 'fg_midori', 'midori_am', TODAY);
    expect(p.screen()).toBe('screen-room-booking');
    expect(p.alerts.join()).toContain('すでに終了しています');
  });

  it('始まっているが終わっていない通しプランは、これまでどおり進める（扱いは運営に確認中）', async () => {
    const p = await tryDate({ now: `${TODAY}T13:00:00+09:00` }, 'fg_fureai_day_27', 'day_27_all', TODAY);
    expect(p.screen()).toBe('screen-confirm');
  });

  it('別の部屋が埋まっているだけなら進める', async () => {
    const p = await openPublicPage({ occupied: keys('room_6_1', SAT, [8]) });
    p.pick('fg_fureai_day_6', SAT, 'day_6_all');
    expect(p.state('selectedRoomId')).toBe('room_6_2');
    p.run('proceedToConfirm()');
    expect(p.screen()).toBe('screen-confirm');
  });

  it('サウナの4時間前を過ぎた当日は、日付を選んだ時点で知らせて日付を空にする', async () => {
    const p = await tryDate({ now: `${TODAY}T14:58:00+09:00` }, 'fg_sauna', 'sauna_3', TODAY);
    expect(p.alerts[0]).toContain('4時間前まで');
    expect(p.state('selectedDate')).toBe('');
    expect(p.screen()).toBe('screen-room-booking');
  });

  it('サウナの日付を手で打つ途中（一瞬だけ過去の日になる）では、締切の警告を出さず日付も消さない', async () => {
    const p = await openPublicPage({ now: `${TODAY}T09:00:00+09:00` });
    p.pick('fg_sauna', SAT, 'sauna_3');
    p.setDate('2026-12-02');
    expect(p.alerts).toEqual([]);
    expect(p.state('selectedDate')).toBe('2026-12-02');
    p.run('proceedToConfirm()');
    expect(p.screen()).toBe('screen-room-booking'); // 過去の日のまま、確認へは進めない
  });

  it('画面を開いたまま締切を過ぎた時も、確認へは進めない', async () => {
    const p = await openPublicPage({ now: `${TODAY}T10:59:00+09:00` });
    p.pick('fg_sauna', TODAY, 'sauna_3');
    p.server.now = `${TODAY}T11:01:00+09:00`;
    p.run('proceedToConfirm()');
    expect(p.screen()).toBe('screen-room-booking');
    expect(p.alerts.join()).toContain('4時間前まで');
  });

  it('職員は締切・終了では止まらないが、予約済みなら止まる', async () => {
    const staff = {};
    const sauna = await tryDate({ staff, now: `${TODAY}T14:58:00+09:00` }, 'fg_sauna', 'sauna_3', TODAY);
    expect(sauna.screen()).toBe('screen-confirm');
    const ended = await tryDate({ staff, now: `${TODAY}T18:00:00+09:00` }, 'fg_midori', 'midori_am', TODAY);
    expect(ended.screen()).toBe('screen-confirm');
    const taken = await tryDate({ staff, occupied: keys('midori', SAT, [8]) }, 'fg_midori', 'midori_am', SAT);
    expect(taken.screen()).toBe('screen-room-booking');
  });

  it('送信の時点で終わっていた時は、サーバの断り（booking_slot_ended）を同じ文で出す', async () => {
    const p = await openPublicPage({ reply: () => ({ status: 400, json: { error: 'booking_slot_ended' } }) });
    p.pick('fg_midori', FRI, 'midori_am');
    p.toReview();
    await p.submit();
    expect(p.alerts).toEqual(['ご指定の時間帯はすでに終了しています。別の日時をお選びください。']);
    expect(p.screen()).toBe('screen-review');
  });

  it('テニスは、選んだ後に終わった時間だけを外して知らせる', async () => {
    const p = await openPublicPage({ now: `${TODAY}T09:00:00+09:00` });
    p.pick('fg_tennis', TODAY, 'tennis_full');
    p.run("toggleHour('0930', null, true); toggleHour('1500', null, true)");
    p.server.now = `${TODAY}T10:30:00+09:00`;
    p.run('proceedToConfirm()');
    expect(p.state('selectedHours')).toEqual(['1500']);
    expect(p.alerts.join()).toContain('09:30〜10:30');
    expect(p.screen()).toBe('screen-room-booking');
    p.run('proceedToConfirm()');
    expect(p.screen()).toBe('screen-confirm');
  });
});

describe('409 のあと戻った画面は、今の空きで描き直す', () => {
  it('日帰り：プラン一覧が満室になり、そのまま進もうとしても止まる', async () => {
    const p = await openPublicPage({ reply: () => conflict });
    p.pick('fg_fureai_day_27', FRI, 'day_27_am');
    p.toReview();
    p.server.occupied = keys('room_27', FRI, [8, 9, 10, 11]);
    await p.submit();
    expect(p.alerts.join()).toContain('他の方が予約されました');
    p.run('goBack(); goBack()');
    expect(p.screen()).toBe('screen-room-booking');
    p.run('proceedToConfirm()');
    expect(p.screen()).toBe('screen-room-booking');
    p.run('goBack()');
    expect(p.screen()).toBe('screen-plan-select');
    expect(p.html('plan-list-fg_fureai_day_27')).not.toContain("selectPlan('day_27_am')");
    expect(p.html('plan-list-fg_fureai_day_27')).toContain("selectPlan('day_27_pm')");
  });

  it('テニス：埋まった時間が選択から外れ、押せない表示になる（残りの選択は残る）', async () => {
    const p = await openPublicPage({ reply: () => conflict });
    p.pick('fg_tennis', FRI, 'tennis_full');
    p.run("toggleHour('0900', null, true); toggleHour('1500', null, true)");
    p.toReview();
    p.server.tennis = [`court_1|${FRI}|0900`, `court_1|${FRI}|0930`];
    await p.submit();
    p.run('goBack(); goBack()');
    expect(p.state('selectedHours')).toEqual(['1500']);
    expect(p.alerts[p.alerts.length - 1]).toContain('09:00〜10:00 は予約できなくなったため、選択から外しました。');
    expect(p.html('hourly-grid')).toContain("unavailable\" onclick=\"toggleHour('0900', this, false)");
    expect(p.html('hourly-grid')).toContain("selected\" onclick=\"toggleHour('1500', this, true)");
  });

  it('サウナ：特別日の取り直しを待つ間も、失敗した後も、ふたみの日の料金のまま。確認へは進めない', async () => {
    const p = await openPublicPage({ reply: () => conflict });
    p.pick('fg_sauna', FUTAMI, 'sauna_1');
    p.toReview();
    p.hold('/futamiDays');
    const sending = p.submit();
    await p.settle();
    p.run('goBack(); goBack()');
    const stillFutami = (reason: string) => {
      expect(p.text('room-booking-content')).toContain('2,300円 /人（ふたみの日）');
      expect(p.text('booking-price-summary')).toContain('4,600円');
      p.run('proceedToConfirm()');
      expect(p.screen()).toBe('screen-room-booking');
      expect(p.alerts[p.alerts.length - 1]).toContain(reason);
    };
    stillFutami('最新の空き状況を確認できていません');
    p.elapse();
    await sending;
    stillFutami('サウナの特別日情報を確認できていません');
  });

  it('取り直しの返事が1本来なくても戻れる。時間切れの後は、別の日で確定できる', async () => {
    for (const part of ['/futamiDays', '/businessCalendar', 'availability-']) {
      let answer: any = conflict;
      const p = await openPublicPage({ reply: () => answer });
      p.pick('fg_fureai_day_27', FRI, 'day_27_am');
      p.toReview();
      const release = p.hold(part);
      const sending = p.submit();
      await p.settle();
      expect(p.posts).toHaveLength(1);
      expect(p.el('confirm-submit-btn').disabled).toBe(true); // 待つ間に、確定だけは押させない
      p.run('goBack()');
      expect([part, p.screen()]).toEqual([part, 'screen-confirm']);
      p.elapse();
      await sending;
      expect(p.el('confirm-submit-btn').disabled).toBe(false);
      expect(p.el('stale-data-banner').style.display).toBe('block');
      expect(p.el('stale-data-banner').style.cssText).not.toContain('top:0'); // 上に出すと「戻る」が押せない
      if (part !== '/futamiDays') continue; // 空き・営業日が分からない間は、日帰りも進めない（今までどおり）
      expect([p.level('day_27_am', SAT), p.level('sauna_1', SAT)]).toEqual(['ok', 'unknown']);
      release();
      answer = { status: 201, json: { reservationId: 'F-TEST01' } };
      p.run('goBack()');
      p.setDate(SAT);
      p.toReview();
      await p.submit();
      expect(p.screen()).toBe('screen-done');
    }
  });

  it('取り直しより先に予約画面へ戻っていても、届いた空きが反映される', async () => {
    const p = await openPublicPage({ reply: () => conflict });
    p.pick('fg_tennis', FRI, 'tennis_full');
    p.run("toggleHour('0900', null, true); toggleHour('1500', null, true)");
    p.toReview();
    p.server.tennis = [`court_1|${FRI}|0900`, `court_1|${FRI}|0930`];
    const release = p.hold('availability-');
    const sending = p.submit();
    await p.settle();
    p.run('goBack(); goBack()');
    expect(p.screen()).toBe('screen-room-booking');
    expect(p.state('selectedHours')).toEqual(['0900', '1500']); // まだ届いていない
    release();
    await sending;
    expect(p.state('selectedHours')).toEqual(['1500']);
    expect(p.html('hourly-grid')).toContain("unavailable\" onclick=\"toggleHour('0900', this, false)");
  });

  it('戻るでの描き直しは、選んだ内容と厨房の同意を消さず、履歴も増やさない', async () => {
    const p = await openPublicPage();
    p.pick('fg_fureai_day_kitchen', FRI, 'day_kitchen');
    p.el('consent-check').checked = true;
    p.run('toggleConsentBtn(); proceedToConfirm()');
    const depth = p.state('screenHistory').length;
    p.run('goBack()');
    expect(p.el('consent-check').checked).toBe(true);
    expect(p.el('confirm-btn').disabled).toBe(false);
    expect(p.el('booking-date').value).toBe(FRI);
    expect(p.state('screenHistory')).toHaveLength(depth - 1);
  });
});

describe('最終確認した内容だけが送られる', () => {
  it('「戻って修正」は履歴を積まない＝上の「戻る」で直す前の最終確認画面へ行かない', async () => {
    expect(publicIndexHtml).toMatch(/onclick="goBack\(\)">戻って修正</);
    expect(publicIndexHtml).not.toContain("navigate('screen-confirm')\">");
    const p = await openPublicPage();
    p.pick('fg_midori', FRI, 'midori_am');
    p.toReview();
    p.run('goBack()');
    expect(p.screen()).toBe('screen-confirm');
    p.run('goBack()');
    expect(p.screen()).toBe('screen-room-booking');
  });

  it('送信の直前にも入力を検査する（宿泊で住所が空なら送らない）', async () => {
    const p = await openPublicPage();
    p.pick('fg_fureai_stay', FRI, 'stay_27');
    p.toReview();
    p.el('confirm-address2').value = '';
    await p.submit();
    expect(p.posts).toHaveLength(0);
    expect(p.alerts.join()).toContain('番地・建物名');
  });

  it('職員モードでは、サウナのメールと利用回数が空でも送れる（従来どおり）', async () => {
    const p = await openPublicPage({ staff: {} });
    p.pick('fg_sauna', FRI, 'sauna_1');
    p.toReview({ email: '', email2: '', 'sauna-visit': '' });
    await p.submit();
    expect(p.posts).toHaveLength(1);
  });

  it('送信中は「戻る」が効かず、完了画面は送った内容で出る', async () => {
    let answer: (v: any) => void = () => {};
    const p = await openPublicPage({ reply: () => new Promise(resolve => { answer = resolve; }) });
    p.pick('fg_fureai_day_27', FRI, 'day_27_am');
    p.toReview();
    const sending = p.submit();
    await p.settle();
    p.run('goBack(); goBack()');
    expect(p.screen()).toBe('screen-review');
    p.run(`state.selectedDate = '${SAT}'; state.timeStr = '別の日'; state.totalPrice = 1; state.selectedRoomId = 'room_exp'`);
    answer({ status: 201, json: { reservationId: 'F-TEST01' } });
    await sending;
    expect(p.text('done-summary')).toContain('1月8日(金) 8:30-12:00');
    expect(p.text('done-summary')).toContain('1号室【27畳・大部屋】');
    expect(p.text('done-summary')).toContain('1,790円');
    p.run('goBack()');
    expect(p.screen()).toBe('screen-top'); // 送信が終われば戻れる
  });
});

describe('完了画面', () => {
  const doneRooms = async (facility: string, plan: string, choose: string) => {
    const p = await openPublicPage();
    p.pick(facility, FRI, plan);
    p.run(choose);
    p.toReview();
    const review = p.html('booking-summary');
    await p.submit();
    expect(p.screen()).toBe('screen-done');
    const row = (html: string) => (html.match(/summary-label">(部屋|区画|コート)<\/span><span class="summary-value">([^<]*)</) || []).slice(1);
    expect(row(p.html('done-summary'))).toEqual(row(review)); // 確認画面と同じ書き方
    return row(p.html('done-summary'));
  };

  it('選んだ部屋・区画・コートが全部出る', async () => {
    expect(await doneRooms('fg_fureai_stay', 'stay_27', '')).toEqual(['部屋', '1号室【27畳・大部屋】']);
    expect(await doneRooms('fg_fureai_stay', 'stay_6', "toggleRoomMulti('room_6_2')"))
      .toEqual(['部屋', '2号室【6畳】・3号室【6畳】（2室）']);
    expect(await doneRooms('fg_fureai_stay', 'stay_all', '')).toEqual(['部屋', '全6部屋（6畳×4＋27畳＋体験学習室）']);
    expect(await doneRooms('fg_camp', 'camp_stay', "toggleCampSite('camp_3'); toggleCampSite('camp_1')"))
      .toEqual(['区画', '①・③']);
    expect(await doneRooms('fg_tennis', 'tennis_full', "toggleRoomMulti('court_2'); toggleHour('0900', null, true)"))
      .toEqual(['コート', 'テニスコートA・テニスコートB（2コート）']);
  });

  it('端末への保存が使えなくても予約番号が出る（お客様の控えを端末に残さない）', async () => {
    expect(publicIndexHtml).not.toContain('futami_bookings');
    const p = await openPublicPage(); // localStorage に触ると例外になる
    p.pick('fg_midori', FRI, 'midori_am');
    p.toReview();
    await p.submit();
    expect(p.screen()).toBe('screen-done');
    expect(p.text('done-booking-id')).toBe('予約番号: F-TEST01');
    expect(p.alerts).toEqual([]);
  });

  it('描画の途中で失敗しても完了画面と予約番号は出る', async () => {
    const p = await openPublicPage();
    p.pick('fg_midori', FRI, 'midori_am');
    p.toReview();
    p.run("NisshoContact.cancelGuideHtml = function () { throw new Error('x'); }");
    await p.submit();
    expect(p.screen()).toBe('screen-done');
    expect(p.text('done-booking-id')).toBe('予約番号: F-TEST01');
  });

  it('戻るとトップへ行く（済んだ予約の確定ボタンへ戻らない）', async () => {
    const p = await openPublicPage();
    p.pick('fg_midori', FRI, 'midori_am');
    p.toReview();
    await p.submit();
    p.run('goBack()');
    expect(p.screen()).toBe('screen-top');
  });

  it('金額はサーバの total を出し、返さない古いサーバ・null なら画面の計算額を出す', async () => {
    const total = async (json: any) => {
      const p = await openPublicPage({ reply: () => ({ status: 201, json: { reservationId: 'F-TEST01', ...json } }) });
      p.pick('fg_midori', FRI, 'midori_am');
      p.toReview();
      await p.submit();
      return p.text('done-summary');
    };
    expect(await total({ total: 2200 })).toContain('合計金額 2,200円');
    expect(await total({})).toContain('合計金額 1,890円');
    expect(await total({ total: null })).toContain('合計金額 1,890円');
  });

  it('職員モード：確認メールの結果を、サーバの応答どおりに書く', async () => {
    const desc = async (json: any, email = 'a@example.com') => {
      const p = await openPublicPage({ staff: {}, reply: () => ({ status: 201, json: { reservationId: 'F-TEST01', ...json } }) });
      p.pick('fg_midori', FRI, 'midori_am');
      p.toReview({ email, email2: email });
      await p.submit();
      return p.run("document.querySelector('#screen-done .done-desc').textContent");
    };
    expect(await desc({ confirmationMail: 'sent' })).toContain('予約確認メールを送りました');
    expect(await desc({ confirmationMail: 'failed' })).toContain('確認メールは送れていません');
    expect(await desc({})).toContain('送信手続きをしました');
    expect(await desc({ confirmationMail: 'skipped' }, '')).toContain('メールアドレスが無いため');
  });
});

describe('通信断のあとの送り直し', () => {
  const FIRST_DONE = { reservationId: 'F-FIRST1', total: 4600 };
  /** 2名で送って通信断 → 8名・別の電話に直して送り直す（3件目以降は普通に成立） */
  const resend = async (second: any) => {
    const replies = [null, second];
    const p = await openPublicPage({
      reply: (_, nth) => (nth === 1 ? networkError() : replies[nth - 1] || { status: 201, json: { reservationId: 'F-TEST01' } }),
    });
    p.pick('fg_sauna', FUTAMI, 'sauna_1');
    p.toReview();
    await p.submit();
    expect(p.screen()).toBe('screen-review');
    p.run('goBack(); goBack(); stepBookingGuests(6)');
    p.toReview({ phone: '090-1111-2222' });
    await p.submit();
    expect(p.posts[1].key).toBe(p.posts[0].key); // キーを捨てると自分の枠に 409 で当たる
    return p;
  };

  it('変更が反映されていない時は、そう知らせて1回目の内容で描く', async () => {
    const p = await resend({ status: 200, json: { ...FIRST_DONE, replayed: true, contentDiffers: true } });
    expect(p.screen()).toBe('screen-done');
    const notice = '先ほどの内容で予約は成立しています（予約番号F-FIRST1）。変更した所は反映されていません。変更は公園へお電話ください。';
    expect(p.text('done-notice')).toBe(notice);
    expect(p.el('done-notice').style.display).toBe('block');
    expect(p.alerts).toContain(notice);
    expect(p.text('done-summary')).toContain('090-0000-0000');
    expect(p.text('done-summary')).toContain('4,600円');
    expect(p.text('done-summary')).not.toContain('090-1111-2222');
  });

  it('replayed を返さない古いサーバでも、200 と手元の控えで見分ける', async () => {
    const p = await resend({ status: 200, json: { reservationId: 'F-FIRST1' } });
    expect(p.text('done-notice')).toContain('変更した所は反映されていません');
    expect(p.text('done-summary')).toContain('4,600円');
  });

  it('古いサーバで通信断を2回はさみ、どれが成立したか分からない時は、番号と案内だけ出す', async () => {
    const [A, B] = ['090-0000-0000', '090-1111-2222'];
    for (const third of [A, B]) {
      const p = await openPublicPage({
        reply: (_, nth) => (nth < 3 ? networkError() : { status: 200, json: { reservationId: 'F-FIRST1' } }),
      });
      p.pick('fg_midori', FRI, 'midori_am');
      for (const phone of [A, B, third]) {
        p.toReview({ phone });
        await p.submit();
        p.run('if (state.screenHistory.length > 1) goBack()');
      }
      expect(p.text('done-booking-id')).toBe('予約番号: F-FIRST1');
      expect(p.text('done-notice')).toContain('先ほどの内容で予約は成立しています');
      expect([third, p.text('done-summary')]).toEqual([third, '']);
    }
  });

  it('1回目が届いていなければ（201）、直した内容で普通に完了する', async () => {
    const p = await resend({ status: 201, json: { reservationId: 'F-TEST01', total: 18400 } });
    expect(p.el('done-notice').style.display).toBe('none');
    expect(p.text('done-summary')).toContain('18,400円');
    expect(p.text('done-summary')).toContain('090-1111-2222');
  });

  it('同じ内容の送り直しでは、何も変えずに完了する', async () => {
    const p = await openPublicPage({
      reply: (_, nth) => (nth === 1 ? networkError() : { status: 200, json: { ...FIRST_DONE, replayed: true } }),
    });
    p.pick('fg_sauna', FUTAMI, 'sauna_1');
    p.toReview();
    await p.submit();
    await p.submit();
    expect(p.el('done-notice').style.display).toBe('none');
    expect(p.text('done-summary')).toContain('4,600円');
  });

  it('部屋を外して選び直し、順番だけが変わった時もキーを捨てない（捨てると自分の枠に 409 で当たる）', async () => {
    const p = await openPublicPage({
      reply: (_, nth) => (nth === 1 ? networkError() : { status: 200, json: { ...FIRST_DONE, replayed: true } }),
    });
    p.pick('fg_fureai_stay', FRI, 'stay_6');
    p.run("toggleRoomMulti('room_6_2')");
    p.toReview();
    await p.submit();
    p.run("goBack(); goBack(); toggleRoomMulti('room_6_1'); toggleRoomMulti('room_6_1')");
    p.toReview();
    await p.submit();
    expect(p.posts.map(x => x.body.roomIds)).toEqual([['room_6_1', 'room_6_2'], ['room_6_2', 'room_6_1']]);
    expect(p.posts[1].key).toBe(p.posts[0].key);
    expect(p.el('done-notice').style.display).toBe('none');
  });

  it('次の予約では、前の案内が消える', async () => {
    const p = await resend({ status: 200, json: { ...FIRST_DONE, replayed: true, contentDiffers: true } });
    p.run('startNextBooking()');
    p.pick('fg_midori', FRI, 'midori_am');
    p.toReview();
    await p.submit();
    expect(p.posts[2].key).not.toBe(p.posts[0].key);
    expect(p.el('done-notice').style.display).toBe('none');
    expect(p.text('done-summary')).toContain('1,890円');
  });

  it('職員の変更モードは成功がいつも 200 なので、送り直しの扱いにしない', async () => {
    const change = {
      id: 'abc', planId: 'midori_am', slots: keys('midori', FRI, range(8, 11)), customer: { name: '試験 太郎' }, residentKnown: true,
    };
    const p = await openPublicPage({
      staff: { change }, reply: (_, nth) => (nth === 1 ? networkError() : { status: 200, json: { reservationId: 'F-CHG001', total: 1890 } }),
    });
    p.pick('fg_midori', FRI, 'midori_am');
    p.toReview();
    await p.submit();
    p.run('goBack()');
    p.toReview({ phone: '090-1111-2222' });
    await p.submit();
    expect(p.posts[1].url).toContain('/rebookReservation');
    expect(p.el('done-notice').style.display).toBe('none');
    expect(p.text('done-summary')).toContain('090-1111-2222');
    expect(p.done).toEqual([{ changed: true, reservationId: 'F-CHG001' }]);
    expect(p.run('STAFF.change')).toBeNull(); // 続けて入れる予約は新規になる
  });
});

describe('ロッジ', () => {
  it('連泊の中日：日帰りは全時間が押せず、プランも満室', async () => {
    const both = ['lodge_a', 'lodge_b'];
    const p = await openPublicPage({
      occupied: both.flatMap(r => [...keys(r, SAT, [...range(0, 9), ...range(16, 23)])]),
      lodgeMidDays: both.map(r => `${r}|${SAT}`),
    });
    expect(p.level('lodge_day', SAT)).toBe('none');
    p.pick('fg_lodge', SAT, 'lodge_day');
    expect(p.html('hourly-grid').match(/unavailable/g)).toHaveLength(6);
  });

  it('入れ替わり日（中日の印が無い日）と、印を返さない古いサーバでは今までどおり空き', async () => {
    const occupied = keys('lodge_a', SAT, [...range(0, 9), ...range(16, 23)]);
    for (const lodgeMidDays of [[], undefined]) {
      const p = await openPublicPage({ occupied, lodgeMidDays });
      expect(p.level('lodge_day', SAT)).toBe('ok');
    }
  });

  it('連泊：中日に日帰りが1時間でもあれば、その手前までの泊数になる', async () => {
    const p = await openPublicPage({ occupied: keys('lodge_a', SAT, [13]) });
    p.pick('fg_lodge', FRI, 'lodge_stay');
    expect(p.state('selectedRoomId')).toBe('lodge_a');
    expect(p.run('getMaxNights()')).toBe(1);
    p.run("state.selectedNights = 2; proceedToConfirm()"); // 画面の上限をすり抜けても確認で止まる
    expect(p.screen()).toBe('screen-room-booking');
  });

  it('自分で2泊取った直後は、中日の日帰りが選べない', async () => {
    const p = await openPublicPage();
    p.pick('fg_lodge', FRI, 'lodge_stay');
    p.run('stepNights(1)');
    p.toReview();
    await p.submit();
    expect(p.run(`isPlanAvailableForRoom(PLANS.find(x => x.id === 'lodge_day'), 'lodge_a', '${SAT}')`)).toBe(false);
  });

  it('職員の変更：自分の連泊の中日は塞がって見えない', async () => {
    const slots = [
      ...keys('lodge_a', FRI, range(16, 23)), ...keys('lodge_a', SAT, [...range(0, 9), ...range(16, 23)]),
      ...keys('lodge_a', SUN, range(0, 9)),
    ];
    const change = { id: 'abc', planId: 'lodge_stay', slots, customer: {} };
    const p = await openPublicPage({ staff: { change }, occupied: slots, lodgeMidDays: [`lodge_a|${SAT}`] });
    expect(p.run(`isPlanAvailableForRoom(PLANS.find(x => x.id === 'lodge_day'), 'lodge_a', '${SAT}')`)).toBe(true);
  });

  it('日帰りは1時間でも空いていれば空き。全部埋まると満室、全部過ぎると受付終了', async () => {
    const both = (hours: number[]) => [...keys('lodge_a', SAT, hours), ...keys('lodge_b', SAT, hours)];
    expect((await openPublicPage({ occupied: both([10]) })).level('lodge_day', SAT)).toBe('ok');
    expect((await openPublicPage({ occupied: both(range(10, 15)) })).level('lodge_day', SAT)).toBe('none');
    expect((await openPublicPage({ now: `${TODAY}T10:05:00+09:00` })).level('lodge_day', TODAY)).toBe('ok');
    expect((await openPublicPage({ now: `${TODAY}T15:05:00+09:00` })).level('lodge_day', TODAY)).toBe('too_soon');
  });

  it('泊数が自動で下がった時、料金行も下がった後の泊数になり、変えたことを知らせる', async () => {
    const p = await openPublicPage({ occupied: keys('lodge_a', '2027-01-16', [16]) });
    p.pick('fg_lodge', FRI, 'lodge_stay');
    p.run('stepNights(1); stepNights(1)');
    expect(p.text('stay-price-info')).toContain('3泊 = 14,160円');
    p.setDate('2027-01-15');
    expect(p.text('stay-price-info')).toContain('1泊 = 4,720円');
    expect(p.text('booking-price-summary')).toContain('4,720円');
    expect(p.text('nights-warning')).toContain('泊数を 1泊に変更しました');
  });
});

describe('施設の終日停止は、その日の朝にチェックアウトするだけの前泊を止めない', () => {
  it('ふれあいの館・ロッジ・キャンプとも前泊は空き、当日の泊まりは満室', async () => {
    const camps = range(1, 8).map(n => `camp_${n}|${SAT}`);
    const p = await openPublicPage({ facilityClosed: [`room_27|${SAT}`, `lodge_a|${SAT}`, `lodge_b|${SAT}`, ...camps] });
    for (const plan of ['stay_27', 'lodge_stay', 'camp_stay']) {
      expect([plan, p.level(plan, FRI)]).toEqual([plan, 'ok']);
      expect([plan, p.level(plan, SAT)]).toEqual([plan, 'none']);
    }
    expect(p.level('day_27_am', SAT)).toBe('none');
    p.pick('fg_fureai_stay', FRI, 'stay_27');
    expect(p.run('getMaxNights()')).toBe(1); // 2泊目は停止日の夜にかかる
    p.toReview();
    expect(p.screen()).toBe('screen-review');
  });

  it('チェックアウト日の朝だけの停止（時間指定）は、これまでどおり止まる', async () => {
    const p = await openPublicPage({ facilityClosed: [`room_27|${SAT}|8`] });
    expect(p.level('stay_27', FRI)).toBe('none');
  });

  it('チェックイン日の朝だけの停止では、その夜からの宿泊を断らない。夜の停止なら断る', async () => {
    const closed = ['room_27|FRI|8', 'lodge_a|FRI|9', 'camp_1|FRI|12'].map(k => k.replace('FRI', FRI));
    const p = await openPublicPage({ facilityClosed: closed });
    const cases = [['fg_fureai_stay', 'stay_27'], ['fg_lodge', 'lodge_stay'], ['fg_camp', 'camp_stay']];
    for (const [facility, plan] of cases) {
      p.pick(facility, FRI, plan);
      if (plan === 'camp_stay') p.run("toggleCampSite('camp_1')");
      p.run('proceedToConfirm()');
      expect([plan, p.alerts, p.state('selectedDate'), p.screen()]).toEqual([plan, [], FRI, 'screen-confirm']);
    }
    const night = await openPublicPage({ facilityClosed: [`room_27|${FRI}|20`] });
    night.pick('fg_fureai_stay', FRI, 'stay_27');
    expect(night.state('selectedDate')).toBe('');
    expect(night.alerts[0]).toContain('受付を停止しています');
  });
});

describe('選んだ後に日付を変えて埋まった部屋・区画は、押せば外せる。別の部屋を足せば、それだけが外れる', () => {
  it('キャンプ区画', async () => {
    const p = await openPublicPage({ occupied: keys('camp_1', SAT, [14]) });
    p.pick('fg_camp', FRI, 'camp_stay');
    p.run("toggleCampSite('camp_1'); toggleCampSite('camp_2')");
    p.setDate(SAT);
    expect(p.html('room-picker')).toContain("toggleCampSite('camp_1')");
    p.run("toggleCampSite('camp_3')");
    expect(p.state('selectedCampSites')).toEqual(['camp_2', 'camp_3']);
    expect(p.html('room-booking-content')).not.toContain("toggleCampSite('camp_1')"); // 選んでいない予約済みは押せない
  });

  it('6畳の部屋（他の選択は残る）', async () => {
    const p = await openPublicPage({ occupied: keys('room_6_1', SAT, [16]) });
    p.pick('fg_fureai_stay', FRI, 'stay_6');
    p.run("toggleRoomMulti('room_6_2')");
    p.setDate(SAT);
    expect(p.html('room-picker')).toContain("toggleRoomMulti('room_6_1')");
    p.run("toggleRoomMulti('room_6_3')");
    expect(p.state('selectedRoomIds')).toEqual(['room_6_2', 'room_6_3']);
  });

  it('1室だけ選んでいた時は、案内された部屋を押すと入れ替わり、確認へ進める', async () => {
    const p = await openPublicPage({ occupied: keys('room_6_1', SAT, [16]) });
    p.pick('fg_fureai_stay', FRI, 'stay_6');
    p.setDate(SAT);
    expect(p.text('nights-warning')).toBe('お選びの部屋は、この日は空きがありません。3号室・5号室・6号室なら空いています。');
    p.run("toggleRoomMulti('room_6_2')");
    expect([p.state('selectedRoomIds'), p.state('selectedRoomId')]).toEqual([['room_6_2'], 'room_6_2']);
    expect(p.text('nights-warning')).not.toContain('空きがありません');
    p.run('proceedToConfirm()');
    expect(p.screen()).toBe('screen-confirm');
  });
});

describe('職員モード：ログインが切れていたら送らず、入り直せばそのまま送れる', () => {
  it('入力は残り、案内は「画面を閉じて」と言わない（ログイン画面は同じ画面に重なって出る）', async () => {
    const p = await openPublicPage({ staff: {} });
    p.pick('fg_fureai_stay', FRI, 'stay_27');
    p.toReview();
    p.run("okHeader = parent.getAuthHeader; parent.getAuthHeader = async () => { throw { code: 'login_expired' }; }");
    await p.submit();
    expect(p.posts).toHaveLength(0);
    expect(p.alerts).toHaveLength(1);
    expect(p.alerts[0]).toContain('まだ送られていません');
    expect(p.alerts[0]).not.toContain('閉じて');
    p.run('parent.getAuthHeader = okHeader');
    await p.submit();
    expect(p.posts).toHaveLength(1);
    expect(p.screen()).toBe('screen-done');
  });
});

describe('職員の変更モード：元の人数・オプション', () => {
  const stay4 = {
    id: 'abc', planId: 'stay_27', slots: [], customer: { isMember: false }, residentKnown: true,
    guests: { adult: 2, elementary: 1, child: 1 },
  };

  it('同じ種類のプランなら元の人数が入り、その人数で送られる', async () => {
    const p = await openPublicPage({ staff: { change: stay4 } });
    p.pick('fg_fureai_stay', FRI, 'stay_27');
    expect(p.text('guests-adult')).toBe('2');
    p.toReview();
    await p.submit();
    expect(p.posts[0].body.guests).toEqual({ adult: 2, elementary: 1, child: 1 });
    expect(p.posts[0].body.pricing.total).toBe(9430 + 1580 * 2 + 1050 + 790);
  });

  it('変更画面を開いた時点の版を付けて送る。その後に変わっていたら、開き直すよう案内する', async () => {
    const baseUpdatedAt = { _seconds: 1798000000, _nanoseconds: 123000000 };
    const send = async (change: any) => {
      const p = await openPublicPage({ staff: { change }, reply: () => ({ status: 400, json: { error: 'reservation_changed' } }) });
      p.pick('fg_fureai_stay', FRI, 'stay_27');
      p.toReview();
      await p.submit();
      return p;
    };
    const p = await send({ ...stay4, baseUpdatedAt });
    expect(p.posts[0].body.baseUpdatedAt).toEqual(baseUpdatedAt);
    expect(p.alerts).toHaveLength(1);
    expect(p.alerts[0]).toContain('変更画面を開いた後に内容が変わっています');
    expect(p.screen()).toBe('screen-review');
    expect((await send(stay4)).posts[0].body).not.toHaveProperty('baseUpdatedAt'); // 古い staff_book.html
    const fresh = await openPublicPage({ staff: {} }); // 新規の予約には付けない
    fresh.pick('fg_midori', FRI, 'midori_am');
    fresh.toReview();
    await fresh.submit();
    expect(fresh.posts[0].body).not.toHaveProperty('baseUpdatedAt');
  });

  it('違う種類のプランでは画面の既定値のまま', async () => {
    const p = await openPublicPage({ staff: { change: stay4 } });
    p.pick('fg_sauna', FRI, 'sauna_1');
    expect(p.state('guests')).toBe(2);
    expect(p.state('saunaTowels')).toBe(0);
  });

  it('ふたみの日サウナから通常サウナへ：人数とオプションが入る（日付検索から選んでも同じ）', async () => {
    const change = {
      id: 'abc', planId: 'plan_sauna_futami', slots: [], customer: {},
      guestCount: 5, saunaOptions: { towels: 3, tarpTent: 1, ice20kg: 2 },
    };
    const p = await openPublicPage({ staff: { change } });
    p.run(`document.getElementById('search-date').value = '${FRI}'; searchByDate(); selectPlanFromSearch('sauna_2')`);
    expect(p.text('booking-guest-count')).toBe('5');
    expect(p.text('booking-price-summary')).toContain((13200 + 550 * 3 + 1100 + 4400 * 2).toLocaleString());
  });

  it('帯の案内が、市民／市外を引き継いだかどうかで変わる', async () => {
    const known = await openPublicPage({ staff: { change: stay4 } });
    expect(known.text('staff-mode-banner')).toContain('市民／市外は元の予約のまま入っています');
    expect(known.state('isResident')).toBe(false);
    const unknown = await openPublicPage({ staff: { change: { ...stay4, residentKnown: false } } });
    expect(unknown.text('staff-mode-banner')).toContain('市民／市外は未確認です。必ず選んでください');
  });
});

describe('サーバへ送る中身', () => {
  it('みどりの広場だけ学生区分を付ける', async () => {
    const p = await openPublicPage();
    p.pick('fg_midori', FRI, 'midori_eve');
    p.run('toggleStudent(true)');
    p.toReview();
    await p.submit();
    expect(p.posts[0].body.pricing).toMatchObject({ isStudent: true, total: 1580 });
    p.pick('fg_fureai_day_27', FRI, 'day_27_am');
    p.toReview();
    await p.submit();
    expect(p.posts[1].body.pricing).not.toHaveProperty('isStudent');
  });

  it('画面が作る中身は、サーバの検査をそのまま通る', async () => {
    const cases: Array<[string, string, string]> = [
      ['fg_fureai_stay', 'stay_all', 'stepNights(1)'],
      ['fg_camp', 'camp_stay', "for (let i = 1; i <= 8; i++) toggleCampSite('camp_' + i); stepNights(1); stepNights(1)"],
      ['fg_lodge', 'lodge_day', 'toggleHour(13, null, true)'],
      ['fg_sauna', 'sauna_2', ''],
      ['fg_midori', 'midori_eve', 'toggleStudent(true); stepMidoriLighting(1)'],
    ];
    for (const [facility, plan, choose] of cases) {
      const p = await openPublicPage();
      p.pick(facility, FRI, plan);
      p.run(choose);
      p.toReview();
      await p.submit();
      expect(canonicalizeReservation(p.posts[0].body)).toMatchObject({ ok: true });
      expect(validateReservationBody(p.posts[0].body, { validRoomIds: VALID_ROOM_IDS, now: new Date(p.server.now) })).toEqual({ ok: true });
      expect(p.posts[0].body.slots.length).toBeLessThanOrEqual(498);
    }
  });
});

describe('古い availability.js・contact.js を掴んだ端末でも、画面が落ちない', () => {
  it('新しい関数が無くても、予約の流れは最後まで通る', async () => {
    const p = await openPublicPage({
      dropFunctions: [
        'bookingBlockReason', 'blockedHours', 'isLodgeMidDay', 'isLodgeStayBlocked', 'lodgeMidDaysFromSlots',
        'clampSaunaGuests', 'bookingRoomSummary', 'readSubmitResult', 'replayNotice', 'staffChangeDefaults',
        'staffChangeNotes', 'staffMailResultText',
        'jstNow', 'areStartsPassed', 'planCapacity', 'planCapacityText', 'roomShortageText', 'roomCardAction',
        'nightsNotice', 'busyMessage', 'slotStartMinutes', 'isRoomTaken',
      ],
      lodgeMidDays: [`lodge_a|${SAT}`],
    });
    for (const [facility, plan, choose] of [
      ['fg_sauna', 'sauna_1', 'stepBookingGuests(1)'], ['fg_lodge', 'lodge_day', 'toggleHour(10, null, true)'],
      ['fg_lodge', 'lodge_stay', 'stepNights(1)'], ['fg_tennis', 'tennis_full', "toggleHour('0900', null, true)"],
    ]) {
      p.pick(facility, FRI, plan);
      p.run(choose);
      p.toReview();
      await p.submit();
      expect(p.screen()).toBe('screen-done');
      expect(p.text('done-summary')).toContain('部屋');
    }
    expect(p.alerts).toEqual([]);
  });
});

// ─────────────────────────────────────────────
// 2026-12-23（2回目）：検索・カレンダー・部屋カード・泊数・料金行・送信の断り
// ─────────────────────────────────────────────

const nextDate = (date: string, n = 1): string =>
  new Date(Date.parse(date + 'T00:00:00Z') + n * 86400e3).toISOString().slice(0, 10);
const COURTS = ['court_1', 'court_2', 'court_3', 'court_4', 'court_5'];
/** テニスの30分枠 0830〜2130 を全部（except の枠だけ空ける） */
const courtFull = (rooms: string[], date: string, except: string[] = []): string[] =>
  rooms.flatMap(room => range(17, 43)
    .map(i => String(Math.floor(i / 2)).padStart(2, '0') + (i % 2 ? '30' : '00'))
    .filter(time => !except.includes(time))
    .map(time => `${room}|${date}|${time}`));

describe('日付検索', () => {
  it('人数で絞る時、まとめて取れるプランは合計の定員で見る（団体に全室貸切・6畳・キャンプが出る）', async () => {
    const p = await openPublicPage();
    const plans = (guests: number) => p.search(FRI, guests);
    expect(plans(5)).toEqual(expect.arrayContaining(['stay_6', 'stay_27', 'stay_all', 'camp_stay']));
    expect(plans(12)).toContain('stay_6');
    expect(plans(13)).not.toContain('stay_6');
    expect(plans(21)).toEqual(expect.arrayContaining(['stay_all', 'camp_stay', 'tennis_full', 'tennis_half']));
    expect(plans(21)).not.toContain('stay_27');
  });

  it('1室に入りきらない人数なら、何室要るかを書く', async () => {
    const p = await openPublicPage();
    p.search(FRI, 5);
    const text = p.text('date-search-results');
    expect(text).toContain('定員 1室3名（全4室で12名）／5名なら2室以上をお選びください');
    expect(text).toContain('定員52名');
    p.search(FRI, 2);
    expect(p.text('date-search-results')).not.toContain('以上をお選びください');
  });

  it('空いている部屋だけでは入りきらない日は、6畳・キャンプを候補に出さない', async () => {
    const taken = [
      ...['room_6_1', 'room_6_2', 'room_6_3'].flatMap(room => keys(room, FRI, [16])),
      ...range(1, 7).flatMap(n => keys(`camp_${n}`, FRI, [14])),
    ];
    const p = await openPublicPage({ occupied: taken });
    expect(p.search(FRI, 3)).toEqual(expect.arrayContaining(['stay_6', 'camp_stay']));
    expect(p.search(FRI, 4)).not.toContain('stay_6');
    expect(p.search(FRI, 4)).toContain('camp_stay');
    expect(p.search(FRI, 9)).not.toContain('camp_stay');
    expect(p.search(SAT, 9)).toEqual(expect.arrayContaining(['stay_6', 'camp_stay'])); // 全室空いている日
  });

  it('検索の後に施設カレンダーで別の日を見ても、結果のカードは見出しの日で開く', async () => {
    const p = await openPublicPage();
    p.search(FRI, 2);
    p.run(`navigate('screen-top'); showFacilityList(); showMonthlyCalendar('fg_midori'); selectDateFromCalendar('${SAT}')`);
    p.run("navigate('screen-top'); navigate('screen-date-search')");
    expect(p.text('date-search-results')).toContain('1月8日(金) の空きプラン');
    p.run("selectPlanFromSearch('midori_am')");
    expect(p.state('selectedDate')).toBe(FRI);
  });

  it('日付か人数を変えたら、前の条件の結果は消える', async () => {
    expect(publicIndexHtml).toMatch(/id="search-date" onchange="clearSearchResults\(\)"/);
    const p = await openPublicPage();
    for (const change of ['clearSearchResults()', 'stepGuests(1)']) {
      expect(p.search(FRI, 2)).toContain('midori_am');
      p.run(change);
      expect(p.html('date-search-results')).toBe('');
      p.run('refreshAvailabilityView()'); // 空きを取り直しても、消した結果は戻らない
      expect(p.html('date-search-results')).toBe('');
    }
    p.search(FRI, 1);
    p.run('stepGuests(-1)'); // 1名より下がらない＝条件は変わっていない
    expect(p.html('date-search-results')).toContain('midori_am');
  });

  it('409 の後は、施設カレンダーを通って予約していても、検索結果が今の空きになる', async () => {
    const p = await openPublicPage({ reply: () => conflict });
    expect(p.search(FRI, 2)).toContain('midori_am');
    p.pick('fg_midori', FRI, 'midori_am');
    p.toReview();
    p.server.occupied = keys('midori', FRI, [8]);
    await p.submit();
    expect(p.html('date-search-results')).toContain('midori_pm');
    expect(p.html('date-search-results')).not.toContain("selectPlanFromSearch('midori_am')");
  });

  it('サウナも、枠を選び直すたびに検索の人数で始まる', async () => {
    const p = await openPublicPage();
    p.search(FUTAMI, 2);
    p.run("selectPlanFromSearch('sauna_2'); stepBookingGuests(2)");
    expect(p.text('booking-price-summary')).toContain('9,200円');
    p.run("goBack(); selectPlanFromSearch('sauna_3')");
    expect(p.text('booking-guest-count')).toBe('2');
    expect(p.text('booking-price-summary')).toContain('4,600円');
  });

  it('宿泊は、検索の人数で始まる（日帰りは人数を送らないので1のまま）', async () => {
    const p = await openPublicPage();
    p.search(FRI, 5);
    p.run("selectPlanFromSearch('stay_27')");
    expect(p.text('guests-adult')).toBe('5');
    expect(p.text('booking-price-summary')).toContain((9430 + 1580 * 5).toLocaleString());
    p.run("selectPlanFromSearch('day_27_am')");
    expect(p.state('guestsAdult')).toBe(1);
  });

  it('6畳：人数が多ければ、開いた時から足りない室数を知らせ、足りたら消える', async () => {
    const p = await openPublicPage();
    p.search(FRI, 7);
    p.run("selectPlanFromSearch('stay_6')");
    expect(p.el('capacity-warning').style.display).toBe('block');
    expect(p.text('capacity-warning')).toContain('6畳は1室3名までです（合計7名）。あと2室を');
    p.run("toggleRoomMulti('room_6_2')");
    expect(p.text('capacity-warning')).toContain('あと1室を');
    p.run("toggleRoomMulti('room_6_3')");
    expect(p.el('capacity-warning').style.display).toBe('none');
    p.run("stepAgeGroup('adult', 6)");
    expect(p.text('capacity-warning')).toContain('全4室で12名まで');
  });

  it('90日までの施設は、その先の日付では押せない（日付欄の上限は、一番長い宿泊に合わせる）', async () => {
    const p = await openPublicPage();
    expect(p.el('search-date').max).toBe('2027-12-23');
    const plans = p.search('2027-06-10', 2);
    expect(plans).toEqual(expect.arrayContaining(['stay_27', 'day_27_am']));
    for (const plan of ['sauna_1', 'tennis_full', 'midori_am', 'camp_stay', 'lodge_stay']) expect(plans).not.toContain(plan);
    expect(p.text('date-search-results')).toContain('受付期間外');
  });

  it('カテゴリのタブは、施設一覧のタブと同じ幅の直しが当たる（狭い画面ではみ出さない）', () => {
    expect(publicIndexHtml).toContain('#facility-tabs, #search-tabs { grid-template-columns: repeat(3, minmax(0, 1fr)) !important; }');
    expect(publicIndexHtml).toContain('#facility-tabs .tab, #search-tabs .tab {');
    expect(publicIndexHtml).not.toMatch(/style="[^"]*white-space:\s*nowrap[^"]*" onclick="filterSearchResults/); // 直書きは CSS に勝つ
  });
});

describe('受付期間（宿泊・日帰り365日／ほか90日）', () => {
  // 12月23日の90日先・365日先は、片方が定休日の火曜なので、1日ずらした日で見る
  const now = '2026-12-24T09:00:00+09:00';
  const LAST = '2027-03-24';

  it('月カレンダー：上限日は押せて、翌日は「-」で押せない', async () => {
    const p = await openPublicPage({ now });
    p.run("showMonthlyCalendar('fg_camp'); calNavMonth(1); calNavMonth(1); calNavMonth(1)");
    const cal = p.html('monthly-calendar-content');
    expect(cal).toContain(`selectDateFromCalendar('${LAST}')`);
    expect(cal).not.toContain(`selectDateFromCalendar('${nextDate(LAST)}')`);
    expect(cal).toContain('</span>受付終了・受付期間外</span>');
    expect(p.dayLevel('fg_camp', nextDate(LAST))).toBe('too_far');
    expect(p.dayLevel('fg_fureai_stay', nextDate(LAST))).toBe('ok');
  });

  it('月送りは、受付の最終日がある月で止まる（1月31日も最終日の5月1日まで進める）', async () => {
    const lastMonth = async (today: string, facility: string, opts: PageOptions = {}) => {
      const p = await openPublicPage({ now: `${today}T09:00:00+09:00`, ...opts });
      p.run(`showMonthlyCalendar('${facility}')`);
      for (let i = 0; i < 60; i++) {
        if (/onclick="calNavMonth\(1\)" disabled/.test(p.html('monthly-calendar-content'))) return p.run("calState.year + '-' + (calState.month + 1)");
        p.run('calNavMonth(1)');
      }
      return '止まらない';
    };
    expect(await lastMonth('2027-01-31', 'fg_tennis')).toBe('2027-5');
    for (const [today, sport, stay] of [
      ['2026-12-23', '2027-3', '2027-12'], ['2026-12-31', '2027-3', '2027-12'],
      ['2027-01-30', '2027-4', '2028-1'], ['2027-02-01', '2027-5', '2028-2'],
    ]) {
      expect([today, await lastMonth(today, 'fg_tennis'), await lastMonth(today, 'fg_fureai_stay')]).toEqual([today, sport, stay]);
    }
    expect(await lastMonth('2026-12-23', 'fg_tennis', { staff: {} })).toBe('2029-12'); // 職員は3年先まで
  });

  it('上限を超えた日付を手で打っても、確認へは進めない。職員は90日の先も進める', async () => {
    const p = await openPublicPage({ now });
    p.pick('fg_camp', FRI, 'camp_stay');
    p.run("toggleCampSite('camp_1')");
    p.setDate(nextDate(LAST));
    p.run('proceedToConfirm()');
    expect(p.screen()).toBe('screen-room-booking');
    expect(p.alerts).toEqual(['ご予約可能期間を超えています。日付をご確認ください。']);
    p.setDate(LAST);
    p.run('proceedToConfirm()');
    expect(p.screen()).toBe('screen-confirm');

    const staff = await openPublicPage({ now, staff: {} });
    expect(staff.level('camp_stay', nextDate(LAST))).toBe('ok');
  });

  it('★サーバと同じ日で切れる（全プランの全部屋で、上限日は受けて翌日は booking_too_far）', async () => {
    const p = await openPublicPage({ now });
    expect(p.run("getMaxBookingDate('stay')")).toBe('2027-12-24');
    expect(p.run("getMaxBookingDate('sport')")).toBe(LAST);
    const server = (room: string, date: string) => {
      const r = validateReservationBody({
        planId: 'x', roomIds: [room], slots: [`${room}|${date}|10`], startDate: date, endDate: date,
        customer: { name: '試験 太郎', phone: '090-0000-0000' },
      }, { validRoomIds: VALID_ROOM_IDS, now: new Date(now) });
      return r.ok ? 'ok' : r.error;
    };
    const plans = JSON.parse(p.run('JSON.stringify(PLANS)')) as Array<{ id: string; category: string; rooms: string[] }>;
    const rooms = plans.flatMap(plan => plan.rooms.map(room => [plan.id, plan.category, room]));
    expect(rooms.length).toBeGreaterThan(30);
    for (const [id, category, room] of [...rooms, ['plan_sauna_futami', 'sauna', 'sauna_share']]) {
      const last = p.run(`getMaxBookingDate('${category}')`);
      expect([id, room, server(room, last), server(room, nextDate(last))]).toEqual([id, room, 'ok', 'booking_too_far']);
    }
  });
});

describe('「満室」「完売」「定休日」と言うのは、本当にそうの時だけ', () => {
  it('当日の受付が終わっただけの日は、満室ではなく受付終了', async () => {
    const at = (time: string, opts: PageOptions = {}) => openPublicPage({ now: `${TODAY}T${time}:00+09:00`, ...opts });
    const late = await at('14:58');
    expect(late.dayLevel('fg_sauna', TODAY)).toBe('ended');
    late.run("showMonthlyCalendar('fg_sauna')");
    expect(late.html('monthly-calendar-content')).toMatch(/cal-date">23<\/span><span class="cal-status cal-status-closed">-</);
    expect((await at('08:35')).dayLevel('fg_fureai_day_6', TODAY)).toBe('ended');
    expect((await at('17:05')).dayLevel('fg_fureai_stay', TODAY)).toBe('ended'); // チェックイン16時を過ぎた
    expect((await at('21:45')).dayLevel('fg_tennis', TODAY)).toBe('ended');
  });

  it('8:30 開始のプランは、8:29 までは空き・8:30 から受付終了', async () => {
    const early = JSON.parse((await openPublicPage()).run(
      "JSON.stringify(PLANS.filter(x => Array.isArray(x.slots) && x.slots[0] === 8).map(x => [x.id, x.timeRange]))")) as string[][];
    expect(early).toHaveLength(13);
    for (const [, timeRange] of early) expect(timeRange).toMatch(/^8:30/);
    for (const [time, expected] of [['08:00', 'ok'], ['08:29', 'ok'], ['08:30', 'too_soon']]) {
      const p = await openPublicPage({ now: `${TODAY}T${time}:00+09:00` });
      expect(early.map(([id]) => [time, id, p.level(id, TODAY)])).toEqual(early.map(([id]) => [time, id, expected]));
    }
  });

  it('予約で埋まった日は満室のまま。1つでも予約で埋まったプランがあれば「受付終了」とは言わない', async () => {
    const p = await openPublicPage({ occupied: keys('sauna', FRI, range(10, 19)) });
    expect(p.dayLevel('fg_sauna', FRI)).toBe('full');
    const q = await openPublicPage({ now: `${TODAY}T12:05:00+09:00`, occupied: keys('room_27', TODAY, range(17, 21)) });
    expect(q.level('day_27_pm', TODAY)).toBe('too_soon');
    expect(q.level('day_27_eve', TODAY)).toBe('none');
    expect(q.dayLevel('fg_fureai_day_27', TODAY)).toBe('full');
  });

  it('ふたみの日のカード：締切を過ぎただけなら「完売」と出さない', async () => {
    const card = async (opts: PageOptions, date: string) => {
      const p = await openPublicPage({ futamiDays: [date], ...opts });
      return p.run(`renderPlanCard(PLANS.find(x => x.id === 'sauna_3'), '${date}')`);
    };
    const closed = await card({ now: `${TODAY}T14:58:00+09:00` }, TODAY);
    expect(closed).toContain('受付終了');
    expect(closed).not.toContain('完売');
    expect(closed).not.toContain('selectPlan(');
    expect(await card({ occupied: keys('sauna_share', FRI, [15, 16]) }, FRI)).toContain('完売');
  });

  it('営業カレンダーが取れていない間は、臨時営業の火曜を定休日と言い切らない', async () => {
    const TUE = '2027-01-05';
    const p = await openPublicPage({ failCalendar: true });
    expect([p.level('stay_27', TUE), p.level('stay_27', FRI)]).toEqual(['unknown', 'unknown']);
    expect([p.dayLevel('fg_sauna', TUE), p.dayLevel('fg_sauna', FRI)]).toEqual(['unknown', 'unknown']);
    p.run("showPlanSelectWithDate('fg_fureai_stay', '2027-01-08'); selectPlan('stay_27')");
    p.setDate(TUE);
    expect(p.alerts).toEqual([]);
    p.run('proceedToConfirm()'); // 予約は最後の関門で止まる
    expect(p.screen()).toBe('screen-room-booking');
    expect(p.alerts.join()).toContain('営業日情報を確認できていません');

    const loaded = await openPublicPage({ forceOpen: [TUE] });
    expect(loaded.level('stay_27', TUE)).toBe('ok');
    expect(loaded.level('stay_27', '2027-01-12')).toBe('closed');
  });
});

describe('テニスの空き（プラン一覧・カレンダー・検索）', () => {
  it('1時間枠が1つも取れない日は満室。1枠でも取れれば空き', async () => {
    const level = async (opts: PageOptions) => (await openPublicPage(opts)).level('tennis_full', FRI);
    expect(await level({ tennis: courtFull(COURTS, FRI) })).toBe('none');
    expect(await level({ tennis: courtFull(COURTS, FRI, ['0900', '0930']) })).toBe('ok');
    expect(await level({ tennis: courtFull(COURTS, FRI, ['0900']) })).toBe('none'); // 30分だけでは1枠にならない
    expect(await level({ tennis: courtFull(COURTS.slice(1), FRI) })).toBe('few');
    expect(await level({ facilityClosed: COURTS.map(c => `${c}|${FRI}`) })).toBe('none');
  });

  it('半面コートも同じ。全面の予約には影響されない', async () => {
    const p = await openPublicPage({ tennis: courtFull(COURTS, FRI) });
    expect(p.level('tennis_half', FRI)).toBe('ok');
    const q = await openPublicPage({ tennis: courtFull(['court_wall'], FRI) });
    expect([q.level('tennis_half', FRI), q.level('tennis_full', FRI)]).toEqual(['none', 'ok']);
  });

  it('時間の表は今までと同じ26枠（8:30〜9:30 から 21:00〜22:00 まで）', async () => {
    const p = await openPublicPage();
    p.pick('fg_tennis', FRI, 'tennis_full');
    const labels = Array.from(p.html('hourly-grid').matchAll(/>([^<]+)<\/div>/g)).map(m => m[1]);
    expect(labels).toHaveLength(26);
    expect([labels[0], labels[1], labels[25]]).toEqual(['08:30〜09:30', '09:00〜10:00', '21:00〜22:00']);
  });
});

describe('部屋カード', () => {
  /** 部屋カード1枚の HTML（部屋の正式名で探す） */
  const cardOf = (html: string, name: string): string =>
    html.split('<div class="room-card').find(c => c.includes(name)) || '';

  it('埋まっている部屋は押せない＝選んである部屋が消えない', async () => {
    const p = await openPublicPage({ occupied: keys('room_6_1', FRI, [16]) });
    p.pick('fg_fureai_stay', FRI, 'stay_6');
    p.run("toggleRoomMulti('room_6_3')");
    const booked = cardOf(p.html('room-picker'), '2号室');
    expect(booked).not.toContain('onclick');
    expect(booked).toContain('aria-disabled="true"');
    expect(booked).toContain('この日は空きがありません');
    expect(cardOf(p.html('room-picker'), '6号室')).toContain("toggleRoomMulti('room_6_4')");
    expect(p.state('selectedRoomIds')).toEqual(['room_6_2', 'room_6_3']);
  });

  it('1部屋だけ選ぶプラン：日付を変えて選んだ部屋が埋まっても、ほかの部屋へ移れる', async () => {
    const p = await openPublicPage({ occupied: keys('room_6_1', SAT, [8]) });
    p.pick('fg_fureai_day_6', FRI, 'day_6_all');
    p.setDate(SAT);
    expect(cardOf(p.html('room-picker'), '2号室')).toContain('この日は空きがありません');
    expect(cardOf(p.html('room-picker'), '3号室')).toContain("changeRoom('room_6_2')");
    p.run("changeRoom('room_6_2'); proceedToConfirm()");
    expect(p.screen()).toBe('screen-confirm');
  });

  it('日付を変えたら、キャンプの区画の空きも描き直す', async () => {
    const p = await openPublicPage({ occupied: keys('camp_1', '2027-01-15', [14]) });
    p.pick('fg_camp', FRI, 'camp_stay');
    expect(p.html('room-booking-content')).toContain("toggleCampSite('camp_1')");
    p.setDate('2027-01-15');
    expect(p.html('room-picker')).not.toContain("toggleCampSite('camp_1')");
    expect(p.html('room-picker')).toContain("toggleCampSite('camp_2')");
  });

  it('日付を変えても、厨房の同意と人数の入力は消えない', async () => {
    const p = await openPublicPage();
    p.pick('fg_fureai_day_kitchen', FRI, 'day_kitchen');
    p.el('consent-check').checked = true;
    p.run('toggleConsentBtn()');
    p.setDate(SAT);
    expect(p.el('consent-check').checked).toBe(true);
    expect(p.el('confirm-btn').disabled).toBe(false);
  });

  it('泊数を増やすと、その泊数では取れない部屋が押せなくなる', async () => {
    const p = await openPublicPage({ occupied: keys('lodge_b', SAT, [16]) });
    p.pick('fg_lodge', FRI, 'lodge_stay');
    expect(cardOf(p.html('room-picker'), 'ロッジB')).toContain("changeRoom('lodge_b')");
    p.run('stepNights(1)');
    expect(cardOf(p.html('room-picker'), 'ロッジB')).toContain('2泊では空きがありません');
    expect(cardOf(p.html('room-picker'), 'ロッジB')).not.toContain('onclick');
  });
});

describe('泊数の案内', () => {
  it('選んだ部屋の次の日が埋まっている時は、続けて泊まれる部屋を知らせる', async () => {
    const p = await openPublicPage({ occupied: keys('room_6_1', SAT, [16]) });
    p.pick('fg_fureai_stay', FRI, 'stay_6');
    expect(p.text('nights-warning')).toBe('お選びの部屋は最大 1泊まで予約可能です。3号室・5号室・6号室なら続けて泊まれます');
    p.run("toggleRoomMulti('room_6_2')");
    expect(p.text('nights-warning')).toBe('お選びの2室は最大 1泊まで予約可能です。5号室・6号室なら続けて泊まれます');
    p.run("toggleRoomMulti('room_6_1')"); // 2号室を外すと、残りの部屋で延ばせる
    p.run('stepNights(1)');
    expect(p.state('selectedNights')).toBe(2);
  });

  it('どの部屋も同じ日まで（定休日の手前）なら、ほかの部屋は勧めない', async () => {
    const p = await openPublicPage();
    p.pick('fg_fureai_stay', FRI, 'stay_6');
    expect(p.text('nights-warning')).toBe('お選びの部屋は最大 4泊まで予約可能です'); // 1月12日（火）が定休日
    p.pick('fg_fureai_stay', FRI, 'stay_27');
    expect(p.text('nights-warning')).toBe('この日程は最大 4泊まで予約可能です');
  });

  it('1泊目から埋まっている日は「1泊まで予約可能」と言わない', async () => {
    const p = await openPublicPage({ occupied: [...keys('room_27', SAT, [16]), ...keys('lodge_a', SAT, [16])] });
    p.pick('fg_fureai_stay', FRI, 'stay_27');
    p.setDate(SAT);
    expect(p.text('nights-warning')).toBe('この日は空きがありません。別の日をお選びください。');
    expect(p.state('selectedNights')).toBe(1);
    p.pick('fg_lodge', FRI, 'lodge_stay');
    p.setDate(SAT);
    expect(p.text('nights-warning')).toBe('お選びの部屋は、この日は空きがありません。ロッジBなら空いています。');
  });

  it('キャンプ：区画を選ぶ前は、①の空きで泊数を決めない', async () => {
    const p = await openPublicPage({ occupied: keys('camp_1', FRI, [14]) });
    p.pick('fg_camp', FRI, 'camp_stay');
    expect(p.text('nights-warning')).toBe('この日程は最大 3泊まで予約可能です');
    expect(p.text('nights-max')).toBe('3');
    p.run("stepNights(1); stepNights(1); for (let i = 2; i <= 8; i++) toggleCampSite('camp_' + i)");
    expect(p.text('nights-warning')).toBe('お選びの7区画は最大 3泊まで予約可能です');
  });

  it('キャンプ：区画を選ぶ前でも、全区画が埋まっている日は「最大3泊」と言わない', async () => {
    const full = (date: string) => range(1, 8).flatMap(n => keys(`camp_${n}`, date, [14]));
    const second = await openPublicPage({ occupied: full(SAT) }); // 2泊目が全区画埋まっている
    second.pick('fg_camp', FRI, 'camp_stay');
    expect(second.text('nights-warning')).toBe('この日程は最大 1泊まで予約可能です');
    expect(second.text('nights-max')).toBe('1');
    const first = await openPublicPage({ occupied: full(FRI) }); // 1泊目から全区画埋まっている
    first.pick('fg_camp', FRI, 'camp_stay');
    expect(first.text('nights-warning')).toBe('この日は空きがありません。別の日をお選びください。');
  });
});

describe('時間を選んだ後に、コート・部屋を変える', () => {
  it('コートを足しても選んだ時間は残る。足したコートで空いていない時間だけ外して知らせる', async () => {
    const p = await openPublicPage({ tennis: [`court_2|${FRI}|0930`] });
    p.pick('fg_tennis', FRI, 'tennis_full');
    p.run("toggleHour('0900', null, true); toggleHour('1500', null, true)");
    p.run("toggleRoomMulti('court_3')");
    expect(p.state('selectedHours')).toEqual(['0900', '1500']);
    expect(p.alerts).toEqual([]);
    p.run("toggleRoomMulti('court_2')");
    expect(p.state('selectedHours')).toEqual(['1500']);
    expect(p.alerts).toEqual(['09:00〜10:00 は、お選びの3コートでは空いていないため、選択から外しました。']);
    expect(p.html('hourly-grid')).toContain("selected\" onclick=\"toggleHour('1500', this, true)");
  });

  it('ロッジ日帰りの棟を変えた時も同じ', async () => {
    const p = await openPublicPage({ occupied: keys('lodge_b', FRI, [10]) });
    p.pick('fg_lodge', FRI, 'lodge_day');
    p.run("toggleHour(10, null, true); toggleHour(13, null, true); changeRoom('lodge_b')");
    expect(p.state('selectedHours')).toEqual([13]);
    expect(p.alerts).toEqual(['10:00 は、お選びの部屋では空いていないため、選択から外しました。']);
  });

  it('日付を変えた時は、今までどおり空になる', async () => {
    const p = await openPublicPage();
    p.pick('fg_tennis', FRI, 'tennis_full');
    p.run("toggleHour('0900', null, true)");
    p.setDate(SAT);
    expect(p.state('selectedHours')).toEqual([]);
    expect(p.alerts).toEqual([]);
  });
});

describe('料金の表示', () => {
  it('みどりの広場：料金の行と学生料金の案内が、4プランとも料金表と一致する', async () => {
    const p = await openPublicPage();
    for (const band of ['am', 'pm', 'day', 'eve']) {
      const spec = ppPricing.midori[band];
      const yen = (n: number) => n.toLocaleString() + '円';
      p.pick('fg_midori', FRI, 'midori_' + band);
      expect(p.text('room-booking-content')).toContain(`市民${yen(spec.studentResident)}／市外${yen(spec.studentNonResident)}`);
      const shown = (resident: boolean, student: boolean) => {
        p.run(`toggleResident(${resident}); toggleStudent(${student})`);
        expect(p.text('booking-price-summary')).toContain(p.text('plan-price')); // 照明なしなら合計と同じ
        return p.text('plan-price');
      };
      expect([shown(true, false), shown(false, false), shown(false, true), shown(true, true)])
        .toEqual([spec.resident, spec.nonResident, spec.studentNonResident, spec.studentResident].map(yen));
      p.run('state.isResident = true; state.isStudent = false');
    }
    expect(publicIndexHtml).not.toMatch(/市民¥[\d,]+／市外¥/); // 案内に金額を直書きしない
  });

  it('学生の区分は、プランを選び直す・続けて予約すると一般に戻る。テニスに「（学生）」と出ない', async () => {
    const p = await openPublicPage();
    const total = () => p.text('booking-price-summary');
    const studentAm = () => { p.pick('fg_midori', FRI, 'midori_am'); p.run('toggleStudent(true)'); };
    studentAm();
    p.run("goBack(); selectPlan('midori_pm')");
    expect([p.text('student-status'), total()]).toEqual(['一般', expect.stringContaining(ppPricing.midori.pm.resident.toLocaleString())]);

    studentAm();
    p.toReview();
    await p.submit();
    expect(p.posts[0].body.pricing.isStudent).toBe(true);
    p.run('startNextBooking()');
    p.pick('fg_tennis', FRI, 'tennis_full');
    p.run("toggleHour('0900', null, true); proceedToConfirm()");
    expect(p.text('booking-summary')).toContain('利用者区分 伊予市民');
    expect(p.text('booking-summary')).not.toContain('学生');

    studentAm();
    p.search(FRI, 2);
    p.run("selectPlanFromSearch('midori_eve')");
    expect(p.text('student-status')).toBe('一般');
  });

  it('みどりの夜間：料金の行は照明を除いた額で、そう書いてある', async () => {
    const p = await openPublicPage();
    p.pick('fg_midori', FRI, 'midori_eve');
    p.run('stepMidoriLighting(1)');
    expect(p.text('plan-price')).toBe('2,730円');
    expect(p.text('room-booking-content')).toContain('（夜間照明を除く）');
    expect(p.text('booking-price-summary')).toContain('4,620円');
  });

  it('テニスの照明：確認画面の行にコート数を掛ける（使用料＋照明料＝合計）。送る値は1面分のまま', async () => {
    const p = await openPublicPage();
    p.pick('fg_tennis', FRI, 'tennis_full');
    p.run("toggleLighting(true); toggleHour('1700', null, true); toggleHour('1800', null, true)");
    p.run("toggleRoomMulti('court_2'); toggleRoomMulti('court_3')");
    p.toReview();
    expect(p.text('booking-summary')).toContain('630円 × 2時間 × 3面 (3,780円)');
    expect(p.state('totalPrice')).toBe(630 * 2 * 3 + 3780);
    await p.submit();
    expect(p.posts[0].body.pricing).toMatchObject({ total: 7560, tennis: { lightingFee: 1260 } });

    p.pick('fg_tennis', FRI, 'tennis_half');
    p.run("toggleLighting(true); toggleHour('1800', null, true); proceedToConfirm()");
    expect(p.text('booking-summary')).toContain('630円 × 1時間 (630円)');
  });

  it('サウナのオプション：単価はプラン定義だけにあり、料金表と一致する', async () => {
    expect(publicIndexHtml).not.toMatch(/\*\s*(550|1100|4400)\b/);
    const p = await openPublicPage();
    const { towel, tarpTent, ice } = ppPricing.sauna.options;
    for (const id of ['sauna_1', 'sauna_2', 'sauna_3', 'sauna_4']) {
      const extras = JSON.parse(p.run(`JSON.stringify(PLANS.find(x => x.id === '${id}').extras)`));
      expect(extras.map((ex: any) => [ex.id, ex.price]))
        .toEqual([['towel', towel.price], ['tarp_tent', tarpTent.price], ['ice', ice.price]]);
    }
    p.pick('fg_sauna', FRI, 'sauna_1');
    p.run("stepExtra('towel', 3); stepExtra('tarp_tent', 1); stepExtra('ice', 2)");
    p.toReview();
    await p.submit();
    const options = 3 * towel.price + tarpTent.price + 2 * ice.price;
    expect(p.posts[0].body.pricing).toMatchObject({ optionFee: options, total: 13200 + options });
    p.pick('fg_midori', FRI, 'midori_am'); // オプションの無いプランは0
    p.toReview();
    await p.submit();
    expect(p.posts[1].body.pricing.optionFee).toBe(0);
  });
});

describe('お客様情報の入力', () => {
  it('メールの形が違えば、最終確認へ進む前に知らせる。式はサーバと同じ', async () => {
    const expr = (source: string) => (source.match(/const EMAIL_RE = (.+);/) || [])[1];
    expect(expr(publicIndexHtml)).toBeTruthy();
    expect(expr(publicIndexHtml)).toBe(expr(ppRead('functions/src/lib/validation.ts')));
    const p = await openPublicPage();
    p.pick('fg_midori', FRI, 'midori_am');
    p.toReview({ email: 'abc', email2: 'abc' });
    expect(p.screen()).toBe('screen-confirm');
    expect(p.alerts).toEqual(['メールアドレスの形式をご確認ください（例：example@mail.com）。']);
    p.toReview();
    expect(p.screen()).toBe('screen-review');
  });

  it('メールの確認欄だけに入れた時も、一致しないと知らせて止める（メール無しで予約させない）', async () => {
    const p = await openPublicPage();
    p.pick('fg_midori', FRI, 'midori_am');
    p.toReview({ email: '', email2: 'a@example.com' });
    expect(p.screen()).toBe('screen-confirm');
    expect(p.alerts).toEqual(['メールアドレスが一致しません。もう一度ご確認ください。']);
    p.toReview({ email: '', email2: '' });
    expect(p.screen()).toBe('screen-review');
  });

  describe('郵便番号の検索', () => {
    const address = { address1: '試験県', address2: '試験市', address3: '試験町' };
    const lookup = async (facility: string, plan: string) => {
      const p = await openPublicPage({ address });
      p.pick(facility, FRI, plan);
      p.run('proceedToConfirm()');
      p.el('confirm-zip').value = '0000000';
      const release = p.hold('zipcloud');
      const looking = p.run('lookupAddress()');
      return { p, finish: async () => { release(); await looking; } };
    };

    it('返事が来たら住所を入れる', async () => {
      const { p, finish } = await lookup('fg_fureai_stay', 'stay_27');
      await finish();
      expect(p.el('confirm-address1').value).toBe('試験県試験市試験町');
      expect(p.text('zip-status')).toContain('住所を入力しました');
    });

    it('待つ間に手で入れた住所は書き換えない＝最終確認に出した住所が送られる', async () => {
      const { p, finish } = await lookup('fg_fureai_stay', 'stay_27');
      p.fill({ address1: '手で入れた住所' });
      await finish();
      expect(p.el('zip-status').style.display).toBe('none');
      p.run('showReview()');
      expect(p.text('review-summary')).toContain('手で入れた住所');
      await p.submit();
      expect(p.posts[0].body.customer.address1).toBe('手で入れた住所');
    });

    it('住所を空のまま最終確認へ進んだ後に返事が来ても、書き足さない', async () => {
      const { p, finish } = await lookup('fg_midori', 'midori_am');
      p.fill({ address1: '', address2: '' });
      p.run('showReview()');
      await finish();
      await p.submit();
      expect(p.posts[0].body.customer.address1).toBe('');
    });

    it('返事が来なければ、時間切れで手入力を案内する', async () => {
      const { p } = await lookup('fg_midori', 'midori_am');
      p.elapse();
      await p.settle();
      expect(p.text('zip-status')).toContain('直接ご記入ください');
      expect(p.el('zip-lookup-btn').disabled).toBe(false);
    });
  });

  it('備考と団体名を上限まで入れても、サーバの備考の上限（500字）を超えない', async () => {
    const max = (id: string) => Number((publicIndexHtml.match(new RegExp(`id="${id}"[^>]*maxlength="(\\d+)"`)) || [])[1]);
    const p = await openPublicPage();
    p.pick('fg_midori', FRI, 'midori_am');
    p.run(`state.groupName = 'あ'.repeat(${max('group-name-input')})`);
    p.toReview({ note: 'い'.repeat(max('confirm-note')) });
    await p.submit();
    expect(p.posts[0].body.note.length).toBeGreaterThan(400);
    expect(p.posts[0].body.note.length).toBeLessThanOrEqual(500);
  });

  it('団体名を確認画面と最終確認に出す（記号はそのまま文字として）', async () => {
    const p = await openPublicPage();
    p.pick('fg_midori', FRI, 'midori_am');
    p.run("state.groupName = ' <b>試験</b>クラブ '");
    p.toReview();
    expect(p.html('review-summary')).toContain('団体名</span><span class="summary-value">&lt;b&gt;試験&lt;/b&gt;クラブ</span>');
    const none = await openPublicPage();
    none.pick('fg_midori', FRI, 'midori_am');
    none.run('proceedToConfirm()');
    expect(none.html('booking-summary')).not.toContain('団体名');
  });
});

describe('送信を断られた時の案内', () => {
  const send = async (replies: any[]) => {
    const p = await openPublicPage({ reply: (_, nth) => (replies[nth - 1] === null ? networkError() : replies[nth - 1]) });
    p.pick('fg_midori', FRI, 'midori_am');
    p.toReview();
    await p.submit();
    return p;
  };
  const DONE = { status: 201, json: { reservationId: 'F-TEST01' } };

  it('混雑の制限（429）：待つ秒数と電話番号を出す。キーは残す', async () => {
    const p = await send([{ status: 429, json: { error: 'rate_limit_exceeded', retryAfter: 37 } }, DONE]);
    expect(p.alerts).toEqual(['ただいま混み合っています。37秒ほど待ってからもう一度お試しいただくか、お電話でご連絡ください（089-986-1559・8:30〜17:30）。']);
    await p.submit();
    expect(p.posts[1].key).toBe(p.posts[0].key);
    expect(p.screen()).toBe('screen-done');
  });

  it('サーバの不調（500番台・本文が JSON でない時も）：入力の誤りと言わず、キーを残す', async () => {
    for (const json of [{ error: 'internal_error' }, () => { throw new SyntaxError('x'); }]) {
      const p = await send([{ status: 503, json }, { status: 200, json: { reservationId: 'F-FIRST1', replayed: true } }]);
      expect(p.alerts).toHaveLength(1);
      expect(p.alerts[0]).toContain('混み合っています。少し待ってから');
      expect(p.alerts[0]).not.toContain('入力内容');
      await p.submit();
      expect(p.posts[1].key).toBe(p.posts[0].key); // 応答だけ失敗していても、二重にならない
      expect(p.text('done-booking-id')).toContain('F-FIRST1');
    }
  });

  it('429 で断られた中身は、古いサーバでの「先に成立した内容」に数えない', async () => {
    const p = await send([{ status: 429, json: {} }, null, { status: 200, json: { reservationId: 'F-SECOND' } }]);
    p.run('goBack()');
    p.toReview({ phone: '090-1111-2222' });
    await p.submit(); // 通信断（サーバでは成立）
    await p.submit();
    expect(p.el('done-notice').style.display).toBe('none');
    expect(p.text('done-summary')).toContain('090-1111-2222');
  });

  it('入力の誤り（400）は今までどおり。次の送信では新しいキーになる', async () => {
    const p = await send([{ status: 400, json: { error: 'invalid_customer_zip' } }, DONE]);
    expect(p.alerts).toEqual(['郵便番号の入力をご確認ください（10文字以内）。']);
    await p.submit();
    expect(p.posts[1].key).not.toBe(p.posts[0].key);
  });

  it('予約の作成でサーバが返す断りの番号には、全部に案内文がある', () => {
    const codes = (file: string, until?: string): string[] => {
      const source = ppRead('functions/src/' + file).split(until || '\0')[0].replace(/^\s*\/\/.*$/gm, '');
      return Array.from(source.matchAll(/(?:error|code): '([a-z][A-Za-z0-9_]+)'/g)).map(m => m[1]);
    };
    const all = new Set([
      ...codes('lib/validation.ts', 'export function validateUpdate'), ...codes('lib/reservationPlans.ts'),
      ...codes('handlers/createReservation.ts'), ...codes('lib/cors.ts'),
    ]);
    expect(all.size).toBeGreaterThan(30);
    // 409・500番台は番号でなく状態で見る。405 はこの画面からは起きない
    for (const code of ['slot_conflict', 'internal_error', 'method_not_allowed']) all.delete(code);
    const table = publicIndexHtml.slice(publicIndexHtml.indexOf('const msg = {'), publicIndexHtml.indexOf('}[code];'));
    expect([...all].filter(code => !new RegExp(`\\b${code}:`).test(table))).toEqual([]);
  });
});

describe('画面の移動', () => {
  it('施設一覧を開き直すと、タブも「すべて」に戻る', async () => {
    const p = await openPublicPage();
    p.run("showFacilityList(); filterFacilities('sauna', document.querySelectorAll('#facility-tabs .tab')[4])");
    expect(p.activeTabs()).toEqual(['sauna']);
    p.run("navigate('screen-top'); showFacilityList()");
    expect(p.activeTabs()).toEqual(['all']);
    expect(p.html('facility-list').match(/facility-card/g)).toHaveLength(11);
    expect(publicIndexHtml).not.toContain("querySelectorAll('.tab')"); // 日付検索のタブまで消さない
  });

  it('同じ画面の描き直しでは、履歴を積まず先頭へも戻らない', async () => {
    const p = await openPublicPage();
    p.run('var scrolled = 0; window.scrollTo = () => { scrolled++; }');
    p.pick('fg_camp', FRI, 'camp_stay');
    const before = [p.state('screenHistory').length, p.run('scrolled')];
    p.run("for (let i = 1; i <= 8; i++) toggleCampSite('camp_' + i)");
    expect([p.state('screenHistory').length, p.run('scrolled')]).toEqual(before);
    p.run('proceedToConfirm(); goBack()');
    expect(p.screen()).toBe('screen-room-booking');
    p.run('goBack()');
    expect(p.screen()).toBe('screen-plan-select');
  });
});

describe('端末の時間帯が日本でなくても、公園の「今日」で動く', () => {
  it.each([-5, 0, 9, 13])('UTC%i の端末', async utcOffset => {
    const p = await openPublicPage({ utcOffset, now: '2027-01-01T01:00:00+09:00' }); // 米国ではまだ前年の大みそか
    expect(p.el('search-date').min).toBe('2027-01-01');
    expect(p.run("getMaxBookingDate('sport')")).toBe('2027-04-01');
    p.run("showMonthlyCalendar('fg_sauna')");
    expect(p.html('monthly-calendar-content')).toContain('2027年1月');
    expect(p.level('sauna_1', '2027-01-01')).toBe('ok');
    p.server.now = '2027-01-01T14:58:00+09:00';
    expect(p.level('sauna_3', '2027-01-01')).toBe('too_soon');
    expect(p.level('lodge_day', '2027-01-01')).toBe('ok');
    expect(p.run("isTennisSlotFree('court_1', '2027-01-01', '1430')")).toBe(false);
    expect(p.run("isTennisSlotFree('court_1', '2027-01-01', '1500')")).toBe(true);
  });
});

describe('pricing.js が取得できなかった時', () => {
  it('再読み込みの案内（今あるバナー）を出す', async () => {
    const p = await openPublicPage({ missingScripts: ['assets/js/pricing.js'] });
    expect(p.el('stale-data-banner').style.display).toBe('block');
    expect(p.el('stale-data-banner').textContent).toContain('ページを再読み込みしてください');
  });
});

describe('availability.js が取得できなかった時', () => {
  it('施設カードを押すと、落ちずにカレンダーが「確認中」で開く', async () => {
    const p = await openPublicPage({ missingScripts: ['assets/js/availability.js'] });
    p.run("showFacilityList(); showMonthlyCalendar('fg_sauna')");
    expect(p.screen()).toBe('screen-monthly-calendar');
    expect(p.dayLevel('fg_sauna', FRI)).toBe('unknown');
    expect(p.search(FRI, 2)).toContain('stay_27'); // 日付検索からは今までどおり進める
  });

  it('availability.js の関数は、必ず有無を確かめてから呼ぶ', () => {
    const script = publicIndexHtml.slice(publicIndexHtml.indexOf('const ROOMS = ['));
    let calls = 0;
    for (const fn of script.split(/\n(?=(?:async )?function )/)) {
      for (const m of fn.matchAll(/NisshoAvailability\.(\w+)\(/g)) {
        calls++;
        expect([m[1], fn.includes(`typeof NisshoAvailability.${m[1]} `)]).toEqual([m[1], true]);
      }
    }
    expect(calls).toBeGreaterThan(3);
  });
});
