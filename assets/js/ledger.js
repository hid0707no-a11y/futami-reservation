// ふたみ予約システム 月俯瞰台帳（staff2.html）のセル表記 純粋関数ライブラリ
//
// 2026-08-16 新設（運営要望①②）。
//   ① 1泊2日で「1」が両日に出るのをやめ、チェックイン日／チェックアウト日を区別する
//   ② 日帰り（日中）利用を宿泊と別の見た目にする
//
// ★なぜ「1」が両日に出ていたか（バグではない）
//   宿泊の在庫枠は 16:00〜翌9:00（reservationPlans.ts の STAY_HOURS）。翌朝の 0〜9時が
//   チェックアウト日の slot として実在するため、月俯瞰は「その日も部屋が埋まっている」と
//   正直に数えていた。数えること自体は正しく、表記だけが用途（日別の受入件数）と噛み合って
//   いなかった。
//
// ★「2」の正体
//   1部屋＝1行なので、同じ行の同じ日に2件並ぶのは「朝出る組＋夕方入る組」しかない
//   （6畳は日帰り 8-21時 とチェックアウト 0-9時 が 8,9時でぶつかるため併存できない）。
//   単純に「1」を消すと件数は正しくなるが、朝に出る組が台帳から消えて清掃・鍵の段取りが
//   読めなくなる。よって IN / 泊 / OUT に振り替える。
//
// ★意味は「色」でなく「文字」に載せる
//   この台帳は 2026-08-06 に「印刷すると色が薄くて読めない」で一度直している
//   （ブラウザが背景色を刷らない）。色だけに意味を持たせると、プリンタ設定次第で
//   意味ごと消える。IN / OUT / 日 / 泊 は文字で出す。
//
// 設計方針は pricing.js / availability.js と同一：
//  - 状態（グローバル変数）に依存しない純粋関数のみを置く
//  - ブラウザでは window.NisshoLedger 経由でアクセス
//  - Node/jest では module.exports 経由でアクセス
//
// テスト：functions/tests/ledger.test.ts

(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.NisshoLedger = factory();
  }
})(
  typeof globalThis !== 'undefined' ? globalThis
    : typeof self !== 'undefined' ? self
    : typeof window !== 'undefined' ? window
    : this,
  function () {

  // ─────────────────────────────────────────
  // プラン分類
  // ─────────────────────────────────────────
  //
  // 正本は functions/src/lib/reservationPlans.ts の RESERVATION_PLAN_RULES。
  // 向こうで kind:'overnight' のものが STAY、それ以外が DAY。プランを増やしたら
  // こちらにも足すこと（★足し忘れたプランは「予」と出る＝マスが空になったり、
  //   誤った IN/OUT が出ることはない）。

  var STAY_PLAN_IDS = [
    'stay_6', 'stay_27', 'stay_exp', 'stay_all', // ふれあいの館
    'camp_stay',                                  // キャンプ場
    'lodge_stay',                                 // ロッジ
  ];

  var DAY_PLAN_IDS = [
    'day_6_all',
    'day_27_am', 'day_27_pm', 'day_27_eve', 'day_27_daytime', 'day_27_all',
    'day_exp_am', 'day_exp_pm', 'day_exp_eve', 'day_exp_daytime', 'day_exp_all',
    'day_train_am', 'day_train_pm', 'day_train_eve', 'day_train_daytime', 'day_train_all',
    'day_kitchen',
    'lodge_day',
    'midori_am', 'midori_pm', 'midori_day', 'midori_eve',
    'sauna_1', 'sauna_2', 'sauna_3', 'sauna_4', 'plan_sauna_futami',
    'tennis', 'tennis_full', 'tennis_half', // 月俯瞰に行は無いが分類は揃えておく
  ];

  function toSet(list) {
    var set = {};
    for (var i = 0; i < list.length; i++) set[list[i]] = true;
    return set;
  }
  var STAY_SET = toSet(STAY_PLAN_IDS);
  var DAY_SET = toSet(DAY_PLAN_IDS);

  function isStayPlan(planId) {
    return typeof planId === 'string' && STAY_SET[planId] === true;
  }
  function isDayPlan(planId) {
    return typeof planId === 'string' && DAY_SET[planId] === true;
  }

  /**
   * 予約一覧の札の種類。roomCategory はその部屋の分類（staff2.html の ROOMS の category）。
   * ★ふれあいの館とロッジは宿泊と日帰りの両方が入るので、部屋だけ見ると日帰りまで「宿泊」になる。
   *   サウナ・みどりの広場は isDayPlan も true だが、分類は部屋のまま（日帰りの札にしない）。
   */
  function reservationCategory(planId, roomCategory) {
    var mixed = roomCategory === 'stay' || roomCategory === 'outdoor';
    return mixed && isDayPlan(planId) ? 'day' : roomCategory;
  }

  // ─────────────────────────────────────────
  // 1予約が「その日に何であるか」
  // ─────────────────────────────────────────
  //
  //   'in'    チェックイン日（その日から泊まり始める）
  //   'mid'   中日（前日から続いていて、翌日も泊まる）
  //   'out'   チェックアウト日（その日の朝に出る）
  //   'day'   日帰り利用
  //   'other' 分類できないプラン（＝従来どおり数で扱う）
  //
  // ★判定は startDate / endDate だけを見る。nights は使わない。
  //   旧クライアントは日帰りにも nights=1 / endDate=翌日 を送っていた時期があり、
  //   canonical 化前に保存された予約は nights の値が当てにならない。planId で
  //   宿泊/日帰りを決め、日付は startDate/endDate で決めるのが最も安全。
  function reservationRoleOnDate(reservation, date) {
    var planId = reservation && reservation.planId;
    var startDate = reservation && reservation.startDate;
    var endDate = reservation && reservation.endDate;

    if (isDayPlan(planId)) return 'day';
    if (!isStayPlan(planId)) return 'other';
    if (typeof startDate !== 'string' || typeof date !== 'string') return 'other';

    // startDate を先に見る。endDate === startDate の壊れた/旧データでも
    // 「OUT だけの予約」にはならない（＝件数が消えない）。
    if (date === startDate) return 'in';
    if (typeof endDate === 'string' && date === endDate) return 'out';
    if (typeof endDate === 'string' && date > startDate && date < endDate) return 'mid';
    return 'other';
  }

  // ─────────────────────────────────────────
  // セル1つぶんの集計
  // ─────────────────────────────────────────
  function ledgerCellMarks(reservations, date) {
    var marks = { in: 0, mid: 0, out: 0, day: 0, other: 0 };
    var list = Array.isArray(reservations) ? reservations : [];
    for (var i = 0; i < list.length; i++) {
      marks[reservationRoleOnDate(list[i], date)] += 1;
    }
    return marks;
  }

  /**
   * 実際にその日「利用がある」件数。
   * OUT（朝に出るだけ）は含めない＝チェックアウト日は新しい宿泊を受けられるため、
   * 満室色で塗ると空きを見落とす。
   */
  function activeCount(marks) {
    return marks.in + marks.mid + marks.day + marks.other;
  }

  /** その日に何かしら触れている総件数（詳細ポップアップを開けるかの判定に使う）。 */
  function totalCount(marks) {
    return activeCount(marks) + marks.out;
  }

  /**
   * その日に実際に埋まっている「施設の数」。
   *
   * ★キャンプ場のように複数施設を1行へ集約している行では、予約の「件数」と
   *   埋まった「区画数」が一致しない。1組が8区画すべてを貸切った日は件数1なので、
   *   件数で色を決めると満室の日が薄い色（空きあり）に見える。
   *   2026-08-25 に区画上限を 3→8 へ広げた（要望③）ことで実際に起こりうるようになった。
   *
   * OUT（その日の朝に出るだけ）は数えない＝ledgerCellLevel の従来の考え方（チェックアウト日は
   * 新しい宿泊を受けられる）をそのまま踏襲する。
   * roomIds を持たない旧データは 1 施設として数える（0件にして空きに見せない）。
   */
  function ledgerActiveUnits(reservations, date) {
    var seen = {};
    var count = 0;
    var list = Array.isArray(reservations) ? reservations : [];
    for (var i = 0; i < list.length; i++) {
      var r = list[i];
      if (reservationRoleOnDate(r, date) === 'out') continue;
      var rooms = (r && Array.isArray(r.roomIds)) ? r.roomIds : [];
      if (rooms.length === 0) { count += 1; continue; }
      for (var j = 0; j < rooms.length; j++) {
        var key = String(rooms[j]);
        if (!seen[key]) { seen[key] = true; count += 1; }
      }
    }
    return count;
  }

  // ─────────────────────────────────────────
  // 表示する行（上から時系列：朝に出る → 日中 → 泊まる）
  // ─────────────────────────────────────────
  //
  // 返り値: [{ text: 'out', kind: 'out' }, { text: 'IN', kind: 'in' }, ...]
  //   kind は staff2.html 側の CSS クラス（.mark-out / .mark-day / .mark-mid / .mark-in）に対応。
  //
  // 件数は2件以上のときだけ添える（キャンプ場は8区画を1行に集約しているため
  // 「IN3」「out2」が出る。1部屋1行の部屋では常に1件なので数字は出ない）。
  //
  // other（分類できない昔のプラン）は「予」。文字を出さないと、氏名を非表示にした時に
  // 色だけの空のマスになり、何の印か読めない（2026-12-23）。
  //
  // other を除いて最大3行。物理的にそれ以上は起きない：
  //   部屋   … 宿泊の中日は 0-9時と16-23時を占有するので日帰りと併存できない → 最大2行
  //   ロッジ … 日帰りが10-15時なので out(0-9) + 日(10-15) + IN(16-) の3行が最大
  //   キャンプ… 日帰りプランが無いので out + 泊 + IN の3行が最大
  function ledgerCellLines(marks) {
    var lines = [];
    function push(kind, label, count) {
      if (count <= 0) return;
      lines.push({ kind: kind, text: count > 1 ? label + count : label });
    }
    push('out', 'out', marks.out);
    push('day', '日', marks.day);
    push('mid', '泊', marks.mid);
    push('in', 'IN', marks.in);
    push('other', '予', marks.other);
    return lines;
  }

  // ─────────────────────────────────────────
  // セルの色レベル
  // ─────────────────────────────────────────
  //
  //   'empty'    予約なし
  //   'out-only' その日は朝に出るだけ（＝新しい宿泊は受けられる）
  //   'some'     一部予約
  //   'many'     多め
  //   'full'     満
  //
  // capacity … その行が代表している施設の数（キャンプ場は8区画で1行）。
  //   省略・1以下なら1部屋1行とみなし、従来の月俯瞰と同じしきい値（見慣れた色を変えない）。
  //
  // ★複数施設をまとめた行に1部屋1行のしきい値を当てると「満」が早すぎる。
  //   キャンプ場は8区画あるので4件で赤「満」になり、半分空いているのに運営が
  //   予約を断りかねない（2026-08-17 のレビュー指摘）。埋まった区画の数を
  //   区画数と比べて決める：全部埋まって初めて「満」、半分を超えたら「多め」。
  //
  // activeUnits … 実際に埋まっている施設の数（ledgerActiveUnits の返り値）。
  //   capacity > 1 の行でだけ使う。省略時は従来どおり「予約件数」で判定する
  //   （呼び出し元を一度に直さなくても壊れないため）。
  //   ★1予約が複数区画を取るキャンプ場では、件数と埋まった区画数が一致しない。
  //     ここを件数のままにすると、1組が8区画を貸切った日が「空きあり」に見える。
  function ledgerCellLevel(marks, capacity, activeUnits) {
    var active = activeCount(marks);
    if (active === 0) return marks.out > 0 ? 'out-only' : 'empty';
    var cap = (typeof capacity === 'number' && capacity > 1) ? capacity : 0;
    if (cap === 0) {
      if (active === 1) return 'some';
      if (active <= 3) return 'many';
      return 'full';
    }
    var filled = (typeof activeUnits === 'number' && activeUnits > 0) ? activeUnits : active;
    if (filled >= cap) return 'full';
    if (filled * 2 >= cap) return 'many';
    return 'some';
  }

  // ─────────────────────────────────────────
  // マスに出す予約者名（2026-12-03 運営要望・10月16日③）
  // ─────────────────────────────────────────
  //
  // 紙の名簿と同じく、マスを見れば「誰の予約か」が分かるようにする。
  // ★マスは A4横31日で幅 約8mm（全角4文字ぶん）。フルネームは入らないので、
  //   お名前の最初のかたまり（姓）を全角4文字ぶんまで出す。全員ぶんのフルネームは
  //   マスを押した時の一覧と、マウスを載せた時の説明に出す（画面側の仕事）。
  // ★法人格（株式会社 など）が先頭にあると4文字がそれで埋まるので、先頭の法人格だけ外す。

  var NAME_LEADING_CORP = /^(株式会社|有限会社|合同会社|合資会社|一般社団法人|公益社団法人|一般財団法人|公益財団法人|社会福祉法人|医療法人|学校法人|特定非営利活動法人|NPO法人|（株）|\(株\)|㈱|（有）|\(有\)|㈲)[\s　]*/;

  // 半角（英数字・半角カナ）は 0.5、それ以外は 1 として幅を数える
  function nameCharUnits(ch) {
    return /[ -~｡-ﾟ]/.test(ch) ? 0.5 : 1;
  }

  /**
   * マスに出す短い名前。
   * maxUnits … 全角で何文字ぶんまで出すか（省略時 4）。
   * 名前が無い・文字列でない時は ''（呼び出し側が「？」などに置き換える）。
   */
  function ledgerShortName(name, maxUnits) {
    if (typeof name !== 'string') return '';
    var s = name.replace(/[\s　]+/g, ' ').replace(/^ | $/g, '');
    if (!s) return '';
    var stripped = s.replace(NAME_LEADING_CORP, '');
    if (stripped) s = stripped;               // 法人格だけの名前はそのまま使う
    var first = s.split(' ')[0] || s;
    var limit = (typeof maxUnits === 'number' && maxUnits > 0) ? maxUnits : 4;
    var chars = Array.from(first);
    var out = '';
    var used = 0;
    for (var i = 0; i < chars.length; i++) {
      var u = nameCharUnits(chars[i]);
      if (used + u > limit) break;
      out += chars[i];
      used += u;
    }
    return out;
  }

  // その日のいちばん早い時刻（並べ替え用）。その日に slot が無ければ 99。
  function firstHourOnDate(reservation, date) {
    var slots = (reservation && Array.isArray(reservation.slots)) ? reservation.slots : [];
    var min = 99;
    for (var i = 0; i < slots.length; i++) {
      var p = String(slots[i]).split('|');
      if (p.length !== 3 || p[1] !== date) continue;
      var h = parseInt(p[2], 10);
      if (!isNaN(h) && h < min) min = h;
    }
    return min;
  }

  /**
   * マス1つぶんの名前の行。
   *
   * 返り値: [{ kind: 'in'|'mid'|'day'|'other', prefix: 'A', text: '山田', full: '山田 太郎' }, ...]
   *
   * ★朝に出るだけの予約（out）は名前を出さない＝前の日のマスに名前があり、
   *   同じマスに「これから入る組」の名前と並ぶと、どちらが今夜の客か読み違える。
   * ★並びはその日の時刻順（サウナの A→D、研修室の午前→夜間）。
   *
   * options.maxUnits … 全角で何文字ぶんまで（既定 4）
   * options.prefixOf … (reservation, date) => 'A' のような枠の印を返す関数（サウナ用・任意）。
   *                     印がある行は、その1文字ぶん名前を短くする。
   */
  function ledgerNameLines(reservations, date, options) {
    var opts = options || {};
    var limit = (typeof opts.maxUnits === 'number' && opts.maxUnits > 0) ? opts.maxUnits : 4;
    var list = Array.isArray(reservations) ? reservations : [];
    var rows = [];
    for (var i = 0; i < list.length; i++) {
      var r = list[i];
      var kind = reservationRoleOnDate(r, date);
      if (kind === 'out') continue;
      var full = (r && r.customer && typeof r.customer.name === 'string') ? r.customer.name : '';
      var prefix = '';
      if (typeof opts.prefixOf === 'function') {
        var p = opts.prefixOf(r, date);
        if (typeof p === 'string') prefix = p;
      }
      var text = ledgerShortName(full, prefix ? Math.max(1, limit - 1) : limit);
      rows.push({
        kind: kind,
        prefix: prefix,
        text: text || '？',
        full: full.replace(/[\s　]+/g, ' ').replace(/^ | $/g, ''),
        _hour: firstHourOnDate(r, date),
        _i: i,
      });
    }
    rows.sort(function (a, b) { return (a._hour - b._hour) || (a._i - b._i); });
    for (var j = 0; j < rows.length; j++) { delete rows[j]._hour; delete rows[j]._i; }
    return rows;
  }

  // ─────────────────────────────────────────
  // 印刷：A4横1枚に収め、余った高さは行へ配る（2026-12-03「印刷すると下にだいぶ余白がある」）
  // ─────────────────────────────────────────
  //
  // 紙の高さは決まっているので、表の高さを「行ごとの中身の行数」から見積もり、
  //   ・余る月 … 表を紙の下まで広げる（余りは施設の行へ配られる）
  //   ・足りない月 … 表だけを縮める（2枚目に流さない。名簿は1枚で見渡せることに意味がある）
  // を決める。数字は staff2.html の @media print と対（2026-12-03 に印刷の状態で実測）。
  // ★@media print の文字の大きさ・行の高さを変えたら、ここの数字も測り直す。
  var PRINT_LAYOUT = {
    pageHeight: 733,     // A4横・余白8mm の中身 194mm（96dpi）
    headHeight: 51,      // 見出し 29 ＋ 凡例1行 22
    slack: 22,           // 凡例が2行に折れる環境（文字の幅が広い端末）のための余り
    theadHeight: 38.5,   // 日付の行（日・曜日・休 の3段）
    buildingHeight: 20.5,
    rowMin: 22,          // 施設の行の最低の高さ
    rowFillMax: 46,      // 行を広げる時の上限（約12mm）。カテゴリで絞った数行を紙いっぱいに伸ばさない
    markLine: 10.7,      // IN / 泊 / out / 日 の1行
    markLineTight: 8.2,  // 3行以上の時
    nameLine: 8.7,       // 名前の1行
    nameLinePrefixed: 9.7, // 枠の印（A〜D）付きの名前の1行
    stopLine: 9.5,       // 「停」の1行（停止のある日に予約が入っているマス）
    cellPad: 3,          // マスの上下の余白＋罫線
    minZoom: 0.6,
  };

  /**
   * 行1つの印刷時の高さ（px）。cells = [{ marks: 2, names: 1, prefixed: false, stop: false }, ...]
   * その行のマスのうち、いちばん背の高いマスで決まる。
   */
  function ledgerPrintRowHeight(cells) {
    var L = PRINT_LAYOUT;
    var max = L.rowMin;
    var list = Array.isArray(cells) ? cells : [];
    for (var i = 0; i < list.length; i++) {
      var c = list[i] || {};
      var marks = c.marks > 0 ? c.marks : 0;
      var names = c.names > 0 ? c.names : 0;
      if (!marks && !names) continue;
      var h = L.cellPad
        + marks * (marks >= 3 ? L.markLineTight : L.markLine)
        + names * (c.prefixed ? L.nameLinePrefixed : L.nameLine)
        + (c.stop ? L.stopLine : 0);
      if (h > max) max = h;
    }
    return max;
  }

  /**
   * 表を紙1枚に合わせる。返り値 { zoom, tableHeightPx }
   *   zoom … 1 ならそのまま。1未満なら表をその倍率に縮める。
   *   tableHeightPx … 0 なら高さ指定なし。正の数ならその高さまで表を広げる。
   */
  function ledgerPrintFit(rowHeights, buildingCount) {
    var L = PRINT_LAYOUT;
    var rows = Array.isArray(rowHeights) ? rowHeights : [];
    var sum = 0;
    for (var i = 0; i < rows.length; i++) sum += (rows[i] > 0 ? rows[i] : L.rowMin);
    var fixed = L.theadHeight + (buildingCount > 0 ? buildingCount : 0) * L.buildingHeight + 1;
    var natural = fixed + sum;
    var avail = L.pageHeight - L.headHeight - L.slack;
    if (natural > avail) {
      var z = Math.floor((avail / natural) * 1000) / 1000;
      return { zoom: Math.max(L.minZoom, z), tableHeightPx: 0 };
    }
    var cap = fixed + rows.length * L.rowFillMax;
    return { zoom: 1, tableHeightPx: Math.round(Math.max(natural, Math.min(avail, cap))) };
  }

  return {
    PRINT_LAYOUT: PRINT_LAYOUT,
    ledgerPrintRowHeight: ledgerPrintRowHeight,
    ledgerPrintFit: ledgerPrintFit,
    ledgerShortName: ledgerShortName,
    ledgerNameLines: ledgerNameLines,
    STAY_PLAN_IDS: STAY_PLAN_IDS,
    DAY_PLAN_IDS: DAY_PLAN_IDS,
    isStayPlan: isStayPlan,
    isDayPlan: isDayPlan,
    reservationCategory: reservationCategory,
    reservationRoleOnDate: reservationRoleOnDate,
    ledgerCellMarks: ledgerCellMarks,
    ledgerCellLines: ledgerCellLines,
    ledgerCellLevel: ledgerCellLevel,
    ledgerActiveUnits: ledgerActiveUnits,
    activeCount: activeCount,
    totalCount: totalCount,
  };
});
