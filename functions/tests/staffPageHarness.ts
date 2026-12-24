// 職員画面（staff.html / staff2.html / staff_tennis.html / staff_book.html）を Node だけで動かす小さな道具
// （staffPages.test.ts 用・2026-12-23）
//
// ビルドも jsdom も無いので、画面の「配線」（保存の順番・通信の失敗・ログイン切れ）を、最低限の偽の DOM の上で
// 実物の <script> をそのまま動かして確かめる。見た目は再現しない（innerHTML からは id の付いた要素だけ拾う）。

import * as fs from 'fs';
import * as path from 'path';
import * as vm from 'vm';

const ROOT = path.join(__dirname, '..', '..');

export interface Call {
  name: string; method: string; query: URLSearchParams; body: any; auth: string | undefined;
  /** 冪等キー（X-Idempotency-Key） */
  key: string | undefined;
}
export interface Reply { status?: number; json?: any }

export interface StaffPageOptions {
  /** API の返事。関数名（'listReservations' など）ごと。省略時は空の一覧・火曜定休。 */
  api?: Record<string, (call: Call) => Reply>;
  search?: string;
  /** Firebase の部品を読めなかった時の再現。 */
  noFirebase?: boolean;
  /** 開いた時にログイン済みか（既定は済み）。 */
  loggedOut?: boolean;
}

export async function openStaffPage(file: string, opts: StaffPageOptions = {}) {
  const elements = new Map<string, any>();
  const alerts: string[] = [];
  const confirms: string[] = [];
  const calls: Call[] = [];
  const answers: boolean[] = []; // confirm への答え（空なら OK）
  const timers: (() => void)[] = []; // 定期更新（setInterval）。tick() で1回ぶん進める
  const docListeners: Record<string, (() => void)[]> = {}; // document.addEventListener で登録された関数
  const faults: { match: (c: Call) => boolean; wait?: Promise<void>; drop?: boolean }[] = [];
  const user = { getIdToken: async () => 'token' };
  let onAuth: (u: any) => void = () => {};
  const auth: any = {
    currentUser: null,
    onAuthStateChanged: (cb: any) => { onAuth = cb; },
    signInWithEmailAndPassword: async () => { auth.currentUser = user; },
  };

  const makeElement = (id = '', html0 = ''): any => {
    let html = '';
    let ids: string[] = [];
    const attrs: Record<string, string> = {};
    const style: any = { setProperty() {}, removeProperty() {} };
    if (/display:\s*none/.test(html0)) style.display = 'none';
    const el: any = {
      id, style, value: '', textContent: '', className: '', dataset: {}, disabled: false, options: [],
      classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
      getAttribute: (k: string) => (k in attrs ? attrs[k] : null),
      set src(v: string) { attrs.src = v; }, get src() { return attrs.src || ''; },
      getBoundingClientRect: () => ({ top: 0 }),
      appendChild(child: any) { (el.children = el.children || []).push(child); },
      get innerHTML() { return html; },
      set innerHTML(v: string) {
        ids.forEach(x => elements.delete(x));
        html = String(v);
        ids = register(html);
      },
    };
    return el;
  };
  function register(html: string): string[] {
    const ids: string[] = [];
    for (const m of html.matchAll(/<\w+[^>]*\sid="([^"]+)"[^>]*>/g)) {
      elements.set(m[1], makeElement(m[1], m[0]));
      ids.push(m[1]);
    }
    return ids;
  }

  const page = fs.readFileSync(path.join(ROOT, file), 'utf8');
  register(page.replace(/<script[\s\S]*?<\/script>/g, ''));
  const body = makeElement('body');
  const loadFn = (page.match(/data-load-fn="(\w+)"/) || ['', ''])[1];

  const defaults: Record<string, (call: Call) => Reply> = {
    listReservations: () => ({ json: { reservations: [] } }),
    futamiDays: () => ({ json: { dates: ['2027-01-25'] } }),
    businessCalendar: () => ({ json: { defaultClosedDays: [2], forceOpen: [], forceClosed: [], facilityClosed: [] } }),
  };
  const api = { ...defaults, ...opts.api };
  const NOW = Date.parse('2027-01-09T03:00:00Z'); // UTC でも日本でも 2027年1月9日（土）
  const sandbox: any = {
    console: { log() {}, warn() {}, error() {} },
    setTimeout: (fn: () => void) => setTimeout(fn, 0), clearTimeout, setInterval: (fn: () => void) => { timers.push(fn); },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    location: { search: opts.search || '', reload() {} }, history: { replaceState() {} }, navigator: {},
    alert: (m: string) => { alerts.push(String(m)); },
    confirm: (m: string) => { confirms.push(String(m)); return answers.length ? answers.shift() : true; },
    addEventListener() {}, innerHeight: 800, print() {}, AbortController,
    document: {
      currentScript: { getAttribute: () => loadFn }, body, hidden: false,
      getElementById: (id: string) => elements.get(id) || null,
      createElement: () => makeElement(), querySelectorAll: () => [],
      addEventListener: (type: string, fn: () => void) => { (docListeners[type] = docListeners[type] || []).push(fn); },
    },
    fetch: async (url: string, init: any = {}) => {
      const u = new URL(url);
      const call: Call = {
        name: u.pathname.slice(1), method: init.method || 'GET', query: u.searchParams,
        body: init.body ? JSON.parse(init.body) : undefined, auth: (init.headers || {}).Authorization,
        key: (init.headers || {})['X-Idempotency-Key'],
      };
      calls.push(call);
      const r = (api[call.name] || (() => ({ status: 404, json: {} })))(call);
      const status = r.status || 200;
      const at = faults.findIndex(f => f.match(call));
      const fault = at < 0 ? undefined : faults.splice(at, 1)[0];
      if (fault && fault.wait) await fault.wait;
      if (fault && fault.drop) throw new TypeError('Failed to fetch');
      return { ok: status < 300, status, json: async () => JSON.parse(JSON.stringify(r.json)) };
    },
  };
  sandbox.window = sandbox;
  if (!opts.noFirebase) sandbox.firebase = { initializeApp() {}, auth: () => auth };

  vm.createContext(sandbox);
  const run = (code: string): any => vm.runInContext(code, sandbox);
  run(`Date = class extends Date { constructor(...a) { a.length ? super(...a) : super(${NOW}); } static now() { return ${NOW}; } }`);
  for (const m of page.matchAll(/<script(?:\s+src="([^"?]+)[^"]*"[^>]*)?>([\s\S]*?)<\/script>/g)) {
    if (m[1] && m[1].startsWith('http')) continue;
    run(m[1] ? fs.readFileSync(path.join(ROOT, m[1]), 'utf8') : m[2]);
  }
  const settle = async () => { for (let i = 0; i < 5; i++) await new Promise(r => setTimeout(r, 0)); };
  type Match = string | ((c: Call) => boolean);
  const matcher = (m: Match) => (typeof m === 'string' ? (c: Call) => c.name === m : m);
  if (!opts.noFirebase) onAuth(opts.loggedOut ? null : user);
  await settle();

  return {
    alerts, confirms, calls, answers, auth, user, body, run, settle,
    signIn: (u: any) => onAuth(u),
    el: (id: string) => elements.get(id) || null,
    /** 画面の関数を呼び、終わるまで待つ */
    async act(code: string) { await run(code); await settle(); },
    json: (code: string): any => JSON.parse(run(`JSON.stringify(${code})`) || 'null'),
    /** 30秒・60秒ごとの自動更新を1回ぶん進める */
    async tick() { timers.forEach(fn => fn()); await settle(); },
    /** ブラウザのタブを裏に回す（true）・表に戻す（false） */
    async setHidden(on: boolean) {
      sandbox.document.hidden = on;
      (docListeners.visibilitychange || []).forEach(fn => fn());
      await settle();
    },
    posts: (name: string) => calls.filter(c => c.name === name && c.method === 'POST'),
    /** 当てはまる次の1回だけ、サーバが答えた返事を止めておく。返り値を呼ぶと届く（返事の順番の入れ替わり）。 */
    holdReply(m: Match) {
      let release = () => {};
      faults.push({ match: matcher(m), wait: new Promise<void>(r => { release = r; }) });
      return async () => { release(); await settle(); };
    },
    /** 当てはまる次の1回だけ、サーバには届いて処理されるが、返事が落ちる（途中で切れた通信）。 */
    dropReply(m: Match) { faults.push({ match: matcher(m), drop: true }); },
  };
}
