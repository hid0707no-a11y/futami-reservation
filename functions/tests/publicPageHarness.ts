// 公開画面 index.html を Node だけで動かす小さな道具（publicPage.test.ts 用・2026-12-23）
//
// jsdom を入れずに、画面の「配線」（どのボタンがどの判定を通るか）を通しで確かめるためのもの。
// index.html の <script> と assets/js を、最低限の偽の DOM の上でそのまま実行する。
// ・innerHTML に入れた HTML からは id の付いた要素だけを取り出す（見た目は再現しない）
// ・ボタンを押す代わりに、onclick に書いてある関数を run() で呼ぶ
// ・時刻は now で固定し、端末の時間帯は日本時間に固定する（CI は UTC で動くため。utcOffset で海外の端末にできる）

import * as fs from 'fs';
import * as path from 'path';
import * as vm from 'vm';

const REPO_ROOT = path.join(__dirname, '..', '..');

/** json が関数なら、その場で呼ぶ（throw すると「本文が JSON でない」になる）。 */
export interface Reply { status: number; json: any }

export interface PageOptions {
  now?: string;
  occupied?: string[];
  tennis?: string[];
  lodgeMidDays?: string[];
  facilityClosed?: string[];
  futamiDays?: string[];
  /** 予約の送信への返事。throw すると通信断になる。省略時は 201。 */
  reply?: (body: any, nth: number) => Reply | Promise<Reply>;
  /** 職員モード（親ページあり）で開く。change は staff_book.html が渡す変更前の予約。 */
  staff?: { change?: any };
  /** NisshoAvailability / NisshoContact から外す関数名（古いキャッシュの再現）。 */
  dropFunctions?: string[];
  /** 取得に失敗したことにする外部 JS（'assets/js/availability.js' など）。 */
  missingScripts?: string[];
  /** 営業カレンダーの取得だけ失敗させる。 */
  failCalendar?: boolean;
  /** 郵便番号の検索の返事（zipcloud の results の1件目）。 */
  address?: { address1: string; address2: string; address3: string };
  /** 臨時営業日（forceOpen）。 */
  forceOpen?: string[];
  /** 端末の時間帯（UTC との差・時間）。省略時は日本の 9。 */
  utcOffset?: number;
  localStorage?: any;
}

/** テストを走らせる機械の時間帯に関係なく、決めた時間帯（既定は日本）で動く Date。now は __now() から取る。 */
const zonedDate = (hours: number): string => `(function () {
  const Real = Date, OFF = ${hours} * 3600e3;
  const ZONE = '${hours < 0 ? '-' : '+'}${String(Math.abs(hours)).padStart(2, '0')}:00';
  class ZonedDate extends Real {
    constructor(...a) {
      if (a.length === 0) super(__now());
      else if (a.length === 1) super(typeof a[0] === 'string' && /T[\\d:.]+$/.test(a[0]) ? a[0] + ZONE : a[0]);
      else super(Real.UTC(...a) - OFF);
    }
    static now() { return __now(); }
    _local() { return new Real(this.getTime() + OFF); }
    getFullYear() { return this._local().getUTCFullYear(); }
    getMonth() { return this._local().getUTCMonth(); }
    getDate() { return this._local().getUTCDate(); }
    getDay() { return this._local().getUTCDay(); }
    getHours() { return this._local().getUTCHours(); }
    getMinutes() { return this._local().getUTCMinutes(); }
    setDate(v) { const d = this._local(); d.setUTCDate(v); return this.setTime(d.getTime() - OFF); }
    setMinutes(v) { const d = this._local(); d.setUTCMinutes(v); return this.setTime(d.getTime() - OFF); }
  }
  Date = ZonedDate;
})()`;

const attr = (tag: string, name: string): string | null => {
  const m = tag.match(new RegExp(`\\s${name}="([^"]*)"`));
  return m ? m[1] : null;
};
const plainText = (html: string): string => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();

export async function openPublicPage(opts: PageOptions = {}) {
  const elements = new Map<string, any>();
  const alerts: string[] = [];
  const posts: Array<{ url: string; key: string; body: any }> = [];
  const done: any[] = [];
  const server = {
    now: opts.now || '2026-12-23T09:00:00+09:00',
    occupied: opts.occupied || [],
    tennis: opts.tennis || [],
    lodgeMidDays: opts.lodgeMidDays,
    facilityClosed: opts.facilityClosed || [],
    /** これを含む URL の取得は、gate が開くか、画面が打ち切るまで返事をしない（hold で入れる） */
    held: null as null | { part: string; gate: Promise<void> },
  };
  const timers = new Map<any, () => void>();

  const makeElement = (tag = '<div>', text = ''): any => {
    const classes = new Set((attr(tag, 'class') || '').split(/\s+/).filter(Boolean));
    let html = '';
    let children: string[] = [];
    const el: any = {
      id: attr(tag, 'id') || '', value: attr(tag, 'value') || '', textContent: text,
      style: { display: /display:\s*none/.test(attr(tag, 'style') || '') ? 'none' : '' }, dataset: {},
      disabled: /\sdisabled/.test(tag), checked: /\schecked/.test(tag),
      classList: {
        add: (c: string) => classes.add(c), remove: (c: string) => classes.delete(c),
        contains: (c: string) => classes.has(c),
      },
      // 泊数の注意書きを「泊数の欄の直後」へ差し込む処理のためだけの親要素
      closest: () => ({
        nextElementSibling: null,
        after: (added: any) => { elements.set(added.id, added); (el.siblings || []).push(added.id); },
      }),
      querySelector: (sel: string) => {
        const m = sel.match(/^\[id\^="([^"]+)"\]$/);
        return m ? Array.from(elements.values()).find(e => e.id.startsWith(m[1])) || null : null;
      },
      options: [] as Array<{ value: string; textContent: string }>,
      get selectedIndex() { return el.options.findIndex((o: any) => o.value === el.value); },
      get innerHTML() { return html; },
      set innerHTML(v: string) {
        children.forEach(id => elements.delete(id));
        html = String(v);
        children = register(html);
        children.forEach(id => { elements.get(id).siblings = children; });
      },
    };
    return el;
  };
  function register(html: string): string[] {
    const ids: string[] = [];
    for (const m of html.matchAll(/<\w+[^>]*\sid="([^"]+)"[^>]*>([^<]*)/g)) {
      elements.set(m[1], makeElement(m[0].slice(0, m[0].indexOf('>') + 1), m[2]));
      ids.push(m[1]);
    }
    return ids;
  }

  const page = fs.readFileSync(path.join(REPO_ROOT, 'index.html'), 'utf8');
  register(page.replace(/<script[\s\S]*?<\/script>/g, ''));
  const visit = elements.get('confirm-sauna-visit');
  const visitHtml = (page.match(/<select[^>]*id="confirm-sauna-visit"[^>]*>([\s\S]*?)<\/select>/) || ['', ''])[1];
  visit.options = Array.from(visitHtml.matchAll(/<option value="([^"]*)">([^<]*)</g))
    .map(m => ({ value: m[1], textContent: m[2] }));

  const onReady: Array<() => void> = [];
  const screens = () => Array.from(elements.values()).filter(e => e.classList.contains('screen'));
  const response = (r: Reply) => ({ ok: r.status >= 200 && r.status < 300, status: r.status, json: async () => (typeof r.json === 'function' ? r.json() : r.json) });
  // 施設一覧のタブ（id が無いので別に持つ）
  const tabs = Array.from(page.matchAll(/<div class="tab[^"]*" data-category="([^"]+)"[^>]*>/g)).map(m => {
    const tab = makeElement(m[0]);
    tab.dataset.category = m[1];
    return tab;
  });
  const sandbox: any = {
    __now: () => Date.parse(server.now),
    console: { log() {}, warn() {}, error() {} },
    setTimeout: (fn: () => void, ms: number) => {
      const id = setTimeout(() => { timers.delete(id); fn(); }, ms);
      timers.set(id, fn);
      return id;
    },
    clearTimeout: (id: any) => { timers.delete(id); clearTimeout(id); },
    AbortController,
    location: { search: opts.staff ? '?staff=1' : '' },
    alert: (m: string) => { alerts.push(String(m)); },
    scrollTo() {},
    document: {
      documentElement: makeElement(), body: { appendChild: (e: any) => elements.set(e.id, e) },
      createElement: () => makeElement(),
      addEventListener: (_: string, fn: () => void) => onReady.push(fn),
      getElementById: (id: string) => elements.get(id) || null,
      querySelectorAll: (sel: string) => (sel === '.screen' ? screens() : sel === '#facility-tabs .tab' ? tabs : []),
      querySelector: (sel: string) => {
        if (!elements.has(sel)) elements.set(sel, makeElement());
        return elements.get(sel);
      },
    },
    fetch: async (url: string, init?: any) => {
      if (init && init.method === 'POST') {
        const body = JSON.parse(init.body);
        posts.push({ url, key: init.headers['X-Idempotency-Key'], body });
        return response(await (opts.reply
          ? opts.reply(body, posts.length)
          : { status: 201, json: { reservationId: 'F-TEST01', status: 'confirmed' } }));
      }
      if (server.held && url.includes(server.held.part)) {
        await Promise.race([server.held.gate, new Promise((_, reject) => {
          if (init && init.signal) init.signal.addEventListener('abort', () => reject(new Error('aborted')));
        })]);
      }
      if (url.includes('zipcloud')) return response({ status: 200, json: { results: opts.address ? [opts.address] : null } });
      if (url.includes('/futamiDays')) return response({ status: 200, json: { dates: opts.futamiDays || ['2027-01-25'] } });
      if (url.includes('/businessCalendar')) {
        if (opts.failCalendar) return response({ status: 500, json: {} });
        return response({ status: 200, json: { defaultClosedDays: [2], forceOpen: opts.forceOpen || [], forceClosed: [], facilityClosed: server.facilityClosed } });
      }
      return response({
        status: 200,
        json: {
          occupiedSlots: server.occupied, tennisSlots: server.tennis, sharedSlots: {},
          ...(server.lodgeMidDays ? { lodgeMidDays: server.lodgeMidDays } : {}),
        },
      });
    },
  };
  sandbox.window = sandbox;
  sandbox.parent = opts.staff ? {
    getAuthHeader: async () => ({ Authorization: 'Bearer test' }),
    onStaffBookingDone: (info: any) => { done.push(info); },
    __futamiStaffChange: opts.staff.change || null,
  } : sandbox;
  Object.defineProperty(sandbox, 'localStorage', {
    get() { if (opts.localStorage) return opts.localStorage; throw new Error('SecurityError'); },
  });

  vm.createContext(sandbox);
  const run = (code: string): any => vm.runInContext(code, sandbox);
  run(zonedDate(opts.utcOffset ?? 9));
  for (const m of page.matchAll(/<script(?:\s+src="([^"?]+)[^"]*")?>([\s\S]*?)<\/script>/g)) {
    if (m[1] && (opts.missingScripts || []).includes(m[1])) continue;
    run(m[1] ? fs.readFileSync(path.join(REPO_ROOT, m[1]), 'utf8') : m[2]);
    if (m[1]) {
      for (const name of opts.dropFunctions || []) {
        run(`[globalThis.NisshoAvailability, globalThis.NisshoContact].forEach(l => { if (l) delete l[${JSON.stringify(name)}]; })`);
      }
    }
  }
  onReady.forEach(fn => fn());
  const settle = () => new Promise(resolve => setTimeout(resolve, 0));
  await settle();

  const api = {
    server, alerts, posts, done, run, settle,
    el: (id: string) => elements.get(id) || null,
    html: (id: string): string => (elements.get(id) ? elements.get(id).innerHTML : ''),
    text: (id: string): string => (elements.get(id) ? plainText(elements.get(id).innerHTML || String(elements.get(id).textContent)) : ''),
    state: (name: string) => run(`JSON.parse(JSON.stringify(state.${name} === undefined ? null : state.${name}))`),
    screen: (): string => (screens().find(e => e.classList.contains('active')) || { id: '' }).id,
    /** part を含む URL の取得に、返り値の関数を呼ぶまで返事をしない */
    hold(part: string): () => void {
      let release: () => void = () => {};
      server.held = { part, gate: new Promise<void>(resolve => { release = resolve; }) };
      return () => { server.held = null; release(); };
    },
    /** 画面が待っている時間切れを、待たずに今すぐ起こす */
    elapse() {
      for (const [id, fn] of Array.from(timers)) { clearTimeout(id); timers.delete(id); fn(); }
    },
    /** 施設一覧で選択中になっているタブの data-category */
    activeTabs: (): string[] => tabs.filter(t => t.classList.contains('active')).map(t => t.dataset.category),
    /** 月カレンダーの1日の段階 */
    dayLevel: (facility: string, date: string): string =>
      run(`getDayAvailability(FACILITY_GROUPS.find(g => g.id === '${facility}'), '${date}')`),
    /** 日付検索の結果のうち、押せるプラン */
    search(date: string, guests: number): string[] {
      elements.get('search-date').value = date;
      run(`state.searchGuests = ${guests}; searchByDate()`);
      return Array.from(api.html('date-search-results').matchAll(/selectPlanFromSearch\('([^']+)'\)/g)).map(m => m[1]);
    },
    level: (planId: string, date: string): string =>
      run(`getAvailabilityLevel(PLANS.find(p => p.id === '${planId}'), '${date}')`),
    /** 施設一覧 → 月カレンダー → プラン選択、まで進めて予約画面を開く */
    pick(facility: string, date: string, planId: string) {
      run(`showFacilityList(); showMonthlyCalendar('${facility}'); selectDateFromCalendar('${date}'); selectPlan('${planId}')`);
    },
    setDate(date: string) {
      elements.get('booking-date').value = date;
      run('onBookingDateChange()');
    },
    fill(over: Record<string, string> = {}) {
      const values: Record<string, string> = {
        name: '試験 太郎', phone: '090-0000-0000', email: 'a@example.com', email2: 'a@example.com',
        address1: '愛媛県伊予市', address2: '1-1', ...over,
      };
      if (run("state.selectedPlan.planType === 'sauna'")) values['sauna-visit'] = values['sauna-visit'] ?? 'first';
      Object.entries(values).forEach(([k, v]) => { elements.get('confirm-' + k).value = v; });
    },
    /** 予約画面 → お客様情報 → 最終確認 */
    toReview(over?: Record<string, string>) {
      run('proceedToConfirm()');
      api.fill(over);
      run('showReview()');
    },
    submit: (): Promise<void> => run('submitBooking()'),
  };
  return api;
}
