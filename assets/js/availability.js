// ふたみ予約システム 空き状況レベル判定 純粋関数ライブラリ
//
// 2026-08-01 新設（運営要望②「2枠埋まっても◎のまま」への対応）。
// index.html の getDayAvailability() に inline で書かれていた閾値を切り出し、
// Jest テストの対象にする（★崩壊防止ルール2「HTML の <script> は触らない」に準拠）。
//
// 設計方針は pricing.js と同一：
//  - 状態（グローバル変数）に依存しない純粋関数のみを置く
//  - ブラウザでは window.NisshoAvailability 経由でアクセス
//  - Node/jest では module.exports 経由でアクセス
//
// テスト：functions/tests/availability.test.ts

(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.NisshoAvailability = factory();
  }
})(
  typeof globalThis !== 'undefined' ? globalThis
    : typeof self !== 'undefined' ? self
    : typeof window !== 'undefined' ? window
    : this,
  function () {

  // ─────────────────────────────────────────
  // 公園の今（日本時間・2026-12-23）
  // ─────────────────────────────────────────
  // 端末の時刻のままだと、海外の端末や時間帯の設定違いで「今日」がずれ、サーバ（JST）と答えが食い違う。
  // minutes＝0時からの分、month は Date と同じ 0〜11。
  function jstNow(now) {
    var d = new Date((now || new Date()).getTime() + 9 * 3600000);
    return {
      date: d.toISOString().slice(0, 10), year: d.getUTCFullYear(), month: d.getUTCMonth(),
      minutes: d.getUTCHours() * 60 + d.getUTCMinutes(),
    };
  }

  // ─────────────────────────────────────────
  // 日単位の空き状況レベル
  // ─────────────────────────────────────────
  //
  // freeCount: その日に予約できる枠（プラン）の数
  // total    : その施設グループの全枠数
  //
  // 返り値と記号の対応（index.html の renderMonthlyCalendar が描画）：
  //   'ok'   ◎ 空きあり     （全枠空き）
  //   'few'  ○ やや空きあり （1枠だけ埋まっている）
  //   'some' △ 半分ほど埋まり
  //   'last' ▲ 残りわずか   （残り1枠）
  //   'full' ×  満室
  //
  // サウナ（4枠）での結果 = 4枠空き◎ / 3枠○ / 2枠△ / 1枠▲ / 0枠× 。
  // 旧実装は「空き ≧ 全体の50%なら◎」だったため、4枠のサウナは2枠空きでも◎に
  // なり、○が構造上一度も出なかった（運営要望②の原因）。
  //
  // ★判定順が仕様：freeCount === total を freeCount === 1 より先に見ることで、
  //   1プランしかない施設（キャンプ場・6畳日帰り・厨房）は従来どおり ◎/× の2値に保たれる。
  //   逆にすると「1枠だけの施設が空いている」状態が常に▲になる。
  function dayAvailabilityLevel(freeCount, total) {
    var free = Number(freeCount);
    var all = Number(total);
    // 壊れた入力は「空きあり」と誤認させない側（満室）に倒す
    if (!isFinite(free) || !isFinite(all) || all <= 0) return 'full';
    if (free <= 0) return 'full';
    if (free >= all) return 'ok';
    if (free === 1) return 'last';
    if (free === all - 1) return 'few';
    return 'some';
  }

  // ─────────────────────────────────────────
  // 施設ごとの停止（facilityClosed）
  // ─────────────────────────────────────────
  //
  // 2026-08-02 新設。運営要望「サウナだけをその日は予約不可にしたい」への対応。
  // 従来の営業カレンダー（forceClosed）は日付単位・全施設一斉でしか閉じられず、
  // 代わりにダミー予約で塞いだ結果、運営宛メールの大量送信と行政報告スプシへの
  // 架空売上計上が起きていた。
  //
  // facilityClosed の要素は次の2形式のみ（config/business_calendar が持つ）：
  //   "roomId|YYYY-MM-DD"        … その施設をその日は終日停止
  //   "roomId|YYYY-MM-DD|hour"   … その施設のその時間だけ停止（hour はゼロ埋めしない文字列）
  // 例: "sauna|2026-09-20"  /  "sauna|2026-09-20|10"
  //
  // ★サウナ連動ルール（忘れると穴になる）
  //   サウナは通常日が roomId=sauna、毎月23日前後の「ふたみの日」だけ roomId=sauna_share を
  //   使う（同じ物理サウナ）。よって sauna の停止指定は sauna_share にも効き、その逆も効く。
  //   サーバ側 createReservation.ts の alternateSaunaKeys と同じ思想。
  var SAUNA_ROOM_IDS = ['sauna', 'sauna_share'];

  // 同じ物理施設として扱う roomId 群を返す
  function relatedRoomIds(roomId) {
    if (roomId === 'sauna' || roomId === 'sauna_share') return SAUNA_ROOM_IDS;
    return [roomId];
  }

  // 時間部分を「ゼロ埋めしない時（0〜23）の文字列」に正規化する。
  // 受け付ける形：10 / '10' / '08'（旧staff整数時）/ '0830'（テニスのHHMM。先頭2桁を時とみなす）
  //               / '8:30'（旧colon形式）
  // 判定できないもの（null・空・範囲外）は null を返す＝「時間指定なし」扱い。
  function normalizeHourPart(value) {
    if (value === null || value === undefined) return null;
    var s = String(value).trim();
    if (s === '') return null;
    if (/^\d{4}$/.test(s)) {
      s = s.slice(0, 2);            // テニス HHMM（0830 → 08）
    } else if (s.indexOf(':') >= 0) {
      s = s.split(':')[0];          // 8:30 → 8
    }
    if (!/^\d{1,2}$/.test(s)) return null;
    var h = Number(s);
    if (!isFinite(h) || h < 0 || h > 23) return null;
    return String(h);               // ゼロ埋めしない（slots コレクションのキーと同形式）
  }

  // roomId・date・hour の枠が停止中か
  //  - facilityClosed が未設定／空配列なら常に false（＝導入前と完全に同じ動作）
  //  - 壊れた要素（形式違い・時が範囲外）は黙って無視する
  //  - hour を渡さない場合は「終日停止」だけを見る（時間指定の停止では閉じない）
  //  - checkoutDate（宿泊系だけ渡す）と同じ日には終日停止を当てない＝朝に出るだけの前泊は受けられる。
  //    時間指定の停止は当てる。サーバの findClosedFacilitySlot（serviceDates 付き）と同じ決まり。
  function isFacilitySlotClosed(facilityClosed, roomId, date, hour, checkoutDate) {
    if (!Array.isArray(facilityClosed) || facilityClosed.length === 0) return false;
    if (!roomId || !date) return false;
    var rooms = relatedRoomIds(String(roomId));
    var targetHour = normalizeHourPart(hour);
    for (var i = 0; i < facilityClosed.length; i++) {
      var entry = facilityClosed[i];
      if (typeof entry !== 'string') continue;
      var parts = entry.split('|');
      if (parts.length < 2 || parts.length > 3) continue;
      if (parts[1] !== date) continue;
      if (rooms.indexOf(parts[0]) < 0) continue;
      if (parts.length === 2) {                        // 終日停止
        if (checkoutDate && date === checkoutDate) continue;
        return true;
      }
      var closedHour = normalizeHourPart(parts[2]);
      if (closedHour === null) continue;               // 壊れた時間指定は無視
      if (targetHour !== null && closedHour === targetHour) return true;
    }
    return false;
  }

  // プラン単位の停止判定（hours のいずれか1つでも停止していれば true）
  //
  // 2026-08-02 追加。この規則はもともと index.html の <script> 内に
  // `plan.slots.some(h => isFacilitySlotClosed(...))` として書かれていた。
  // 「プランを構成する時間のうち1つでも止まっていればプランごと予約不可」は
  // 在庫規則そのものなので、テスト可能な純粋関数としてこちらへ移設した。
  //
  // 想定利用：ふたみの日サウナ（1予約で枠を丸ごと占有する）のように、
  // 個々の時間を利用者が選べないプラン。
  //
  //  - hours が配列でない／空配列のときは「終日停止」だけを見る。
  //    時間を利用者が選ぶプラン（テニス・ロッジ日帰り）を1枠の停止で
  //    日付ごと弾いてしまわないため（その場合は枠単位の isFacilitySlotClosed が担当）。
  //  - facilityClosed が未設定／空なら常に false（＝導入前と完全に同じ動作）
  function isPlanFacilityClosed(facilityClosed, roomId, date, hours) {
    if (!Array.isArray(facilityClosed) || facilityClosed.length === 0) return false;
    if (!roomId || !date) return false;
    if (!Array.isArray(hours) || hours.length === 0) {
      return isFacilitySlotClosed(facilityClosed, roomId, date, null);
    }
    for (var i = 0; i < hours.length; i++) {
      if (isFacilitySlotClosed(facilityClosed, roomId, date, hours[i])) return true;
    }
    return false;
  }

  // 凡例・バッジ用の日本語ラベル（記号は index.html 側が持つ）
  var LEVEL_LABELS = {
    ok: '空きあり',
    few: 'やや空きあり',
    some: '半分ほど埋まり',
    last: '残りわずか',
    full: '満室',
    ended: '受付終了',
    too_far: '受付期間外',
    closed: '定休日',
    unknown: '確認中',
  };

  function levelLabel(level) {
    return LEVEL_LABELS[level] || LEVEL_LABELS.unknown;
  }


  /* ================================================================
     サウナの予約締切（2026-09-02 運営要望・西田さん）
     「各枠予約は4時間前まで予約可能の設定にしていただけたら」
     ── 14:58 に 15:00 開始の C 枠が予約可能だった、という報告から。

     ★枠の開始時刻は slots の先頭「時」と一致しない。
       A 10:00-12:00 → slots [10,11]     開始 10:00
       B 12:30-14:30 → slots [12,13,14]  開始 12:30 ← 先頭の時は 12
       C 15:00-17:00 → slots [15,16]     開始 15:00
       D 17:30-19:30 → slots [17,18,19]  開始 17:30 ← 先頭の時は 17
     先頭の時をそのまま開始時刻に使うと B と D が 30 分早く締まる。
     ★ふたみの日（plan_sauna_futami / sauna_share）も同じ4枠の時間帯なので同じ表で当たる。
     ================================================================ */

  // 開始の何分前で締め切るか。運営要望は4時間。
  var SAUNA_LEAD_MINUTES = 240;

  // slots の先頭の「時」→ その枠が実際に始まる「0時からの分」
  var SAUNA_SLOT_START_MIN = { 10: 600, 12: 750, 15: 900, 17: 1050 };

  // 枠の開始（0時からの分）。表に無ければ先頭の時ちょうどとみなす。
  function saunaStartMinutes(slots) {
    if (!slots || !slots.length) return null;
    var h = slots[0];
    return Object.prototype.hasOwnProperty.call(SAUNA_SLOT_START_MIN, h)
      ? SAUNA_SLOT_START_MIN[h] : h * 60;
  }

  // 締切を過ぎているか。date='YYYY-MM-DD'、now=Date。★公園の時刻（JST）で見る（サーバと同じ）。
  // 「4時間前まで予約可能」なので、ちょうど4時間前は可・1分でも過ぎたら不可。
  function isSaunaLeadTimeClosed(slots, date, now, leadMinutes) {
    if (!date || typeof date !== 'string') return false;
    var startMin = saunaStartMinutes(slots);
    if (startMin === null) return false;
    var lead = (typeof leadMinutes === 'number') ? leadMinutes : SAUNA_LEAD_MINUTES;
    var midnight = Date.parse(date + 'T00:00:00+09:00');
    if (isNaN(midnight)) return false;
    return (now || new Date()).getTime() > midnight + (startMin - lead) * 60000;
  }

  /* ================================================================
     休館日前日の宿泊はチェックアウトが 8:00（2026-10-21 運営要望）
     「休館日前日の宿泊の場合、翌日のチェックアウトは午前8:00になる」
     ── これまで画面に注意書きが無く、該当する予約には職員が個別に確認メールを送っていた。

     ★見るのは「チェックアウト日（開始日＋泊数）」だけ。中日に休館日は来ない
       （連泊の途中に休館日がある予約は index.html の定休日ガードとサーバが弾く）。
     ★対象は planType 'stay'（ふれあいの館）と 'stay_simple'（ロッジ）だけ。
       キャンプ泊（翌13:00）は対象外（2026-10-21 社長確認）。
     ★休館日の判定は index.html の isClosedDay（定休日＋臨時休館＋臨時営業）を受け取る。
       ここで曜日を決め打ちしない＝臨時休館・臨時営業も同じ1本で効く。
     ================================================================ */

  var EARLY_CHECKOUT_TIME = '8:00';
  var EARLY_CHECKOUT_PLAN_TYPES = ['stay', 'stay_simple'];

  function addDaysIso(dateStr, n) {
    var p = String(dateStr).split('-');
    var d = new Date(Date.UTC(+p[0], +p[1] - 1, +p[2]));
    d.setUTCDate(d.getUTCDate() + n);
    return d.toISOString().slice(0, 10);
  }

  // 休館日前日の宿泊なら、そのチェックアウト日（'YYYY-MM-DD'）を返す。該当しなければ null。
  // isClosedDay(dateStr) が無い・例外を投げる時は null（注意書きを出さないだけで予約は止めない）。
  function earlyCheckoutDate(planType, startDate, nights, isClosedDay) {
    if (EARLY_CHECKOUT_PLAN_TYPES.indexOf(planType) < 0) return null;
    if (typeof startDate !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(startDate)) return null;
    var n = Number(nights);
    if (!isFinite(n) || n < 1 || Math.floor(n) !== n) return null;
    if (typeof isClosedDay !== 'function') return null;
    var checkout = addDaysIso(startDate, n);
    try {
      return isClosedDay(checkout) ? checkout : null;
    } catch (e) {
      return null;
    }
  }

  // お客様に見せる注意書き。checkoutDate は earlyCheckoutDate の返り値。
  function earlyCheckoutMessage(checkoutDate) {
    var p = String(checkoutDate).split('-');
    var md = (+p[1]) + '月' + (+p[2]) + '日';
    return 'チェックアウト日の' + md + 'は休館日のため、チェックアウトは午前' + EARLY_CHECKOUT_TIME
      + 'となります（通常は10:00）。ご了承のうえご予約ください。';
  }

  /* ================================================================
     当日の「受付終了」（2026-12-23）
     時刻のせいで受けられない日まで「満室」と出していた（予約が1件も無くても×）。
     ================================================================ */

  // 枠（整数の時／テニスの HHMM）が実際に始まる「0時からの分」。
  // ★8時の枠を当日に使うのは、8:30 開始のプランだけ（宿泊の8時は翌朝の枠）。
  //   8:00 開始とみなすと、始まる30分前に「受付終了」になる。
  function slotStartMinutes(hour) {
    var s = String(hour);
    if (/^\d{4}$/.test(s)) return Number(s.slice(0, 2)) * 60 + Number(s.slice(2));
    return Number(s) === 8 ? 510 : Number(s) * 60;
  }

  // starts＝その日に使う枠、nowMinutes＝公園の今（0時からの分）。
  // canPickHour＝時間を選ぶプランは、1枠でも残っていれば受けられる。
  function areStartsPassed(starts, nowMinutes, canPickHour) {
    if (!Array.isArray(starts) || starts.length === 0) return false;
    var passed = starts.filter(function (h) { return slotStartMinutes(h) <= nowMinutes; }).length;
    return canPickHour ? passed === starts.length : passed > 0;
  }

  /* ================================================================
     部屋の選び方の案内（2026-12-23）
     capacityOf(roomId) は、その部屋の定員を返す関数。
     ================================================================ */

  function canCombineRooms(plan) { return plan.planType === 'camp' || !!plan.allowMultiSelect; }

  function largestRoom(plan, capacityOf) {
    return Math.max.apply(null, plan.rooms.map(function (rid) { return capacityOf(rid) || 0; }));
  }

  // 日付検索の人数で絞る時の定員。何室もまとめて取れるプランは合計で見る
  // （1室の定員で絞ると、団体が人数を入れて探すほど全室貸切・6畳・キャンプが消える）。
  // freeRooms（任意）＝その日に空いている部屋。渡すと、まとめて取れるプランはその部屋だけで足す。
  function planCapacity(plan, capacityOf, freeRooms) {
    if (plan.maxCapacity) return plan.maxCapacity;
    if (!canCombineRooms(plan)) return largestRoom(plan, capacityOf);
    return (freeRooms || plan.rooms).reduce(function (sum, rid) { return sum + (capacityOf(rid) || 0); }, 0);
  }

  // 検索結果の定員の行。合計だけだと1室で足りると読めるので、1室ぶんと必要な室数も書く。
  function planCapacityText(plan, capacityOf, guests) {
    var total = planCapacity(plan, capacityOf);
    if (plan.maxCapacity || !canCombineRooms(plan)) return '定員' + total + '名';
    var unit = plan.planType === 'camp' ? '区画' : '室';
    var per = largestRoom(plan, capacityOf);
    return '定員 1' + unit + per + '名（全' + plan.rooms.length + unit + 'で' + total + '名）'
      + (guests > per ? '／' + guests + '名なら' + Math.ceil(guests / per) + unit + '以上をお選びください' : '');
  }

  // 選んだ室数に人数が入りきらない時の案内。足りていれば ''。
  function roomShortageText(label, perRoom, selectedCount, roomCount, guests) {
    if (guests <= perRoom * selectedCount) return '';
    if (guests > perRoom * roomCount) {
      return label + 'は全' + roomCount + '室で' + (perRoom * roomCount) + '名までです（合計' + guests + '名）。人数を減らすか、ほかの宿泊プランをお選びください。';
    }
    return label + 'は1室' + perRoom + '名までです（合計' + guests + '名）。あと'
      + (Math.ceil(guests / perRoom) - selectedCount) + '室を、上の「部屋を選択」で追加してください。';
  }

  // 部屋カードを押した時に呼ぶ関数の名前。'' なら押せない。
  // ★選んだ後に埋まった部屋は、外せるようにしておく（changeRoom だと他の選択が全部消える）。
  function roomCardAction(isMulti, free, selected) {
    if (isMulti) return free || selected ? 'toggleRoomMulti' : '';
    return free && !selected ? 'changeRoom' : '';
  }

  // 泊数の欄の下の案内。出さないなら ''。
  // o: { free: 続けて泊まれる泊数（0＝1泊目から空きなし）, lowered: 泊数を自動で下げたか,
  //      who: 'お選びの部屋' 等（部屋を選ばないプランは ''）, others: もっと長く泊まれる部屋の名前 }
  function nightsNotice(o) {
    var others = (o.others || []).join('・');
    if (o.free < 1) {
      return (o.who ? o.who + 'は、' : '') + 'この日は空きがありません。'
        + (others ? others + 'なら空いています。' : '別の日をお選びください。');
    }
    if (o.free >= 14) return '';
    return (o.lowered ? '泊数を ' + o.free + '泊に変更しました。' : '')
      + (o.who || 'この日程') + 'は最大 ' + o.free + '泊まで予約可能です'
      + (others ? '。' + others + 'なら続けて泊まれます' : '');
  }

  /* ================================================================
     確認へ進む前の最終点検（2026-12-23）
     プラン一覧を通らない道（日付欄で日を変える・開きっぱなしの画面）では空きを見直しておらず、
     予約済みの枠や、もう終わった時間帯のまま確定まで進めた。
     ★始まった後・終わる前の枠は止めない（受けるかどうかは運営に確認中）。
     ================================================================ */

  // 枠（1時間枠＝整数の時／テニスの30分枠＝HHMM）が終わる「0時からの分」
  function slotEndMinutes(hour) {
    var s = String(hour);
    if (/^\d{4}$/.test(s)) return Number(s.slice(0, 2)) * 60 + Number(s.slice(2)) + 30;
    if (/^\d{1,2}$/.test(s)) return (Number(s) + 1) * 60;
    return null;
  }

  // その日の枠が全部終わっているか（最後の枠の終わり <= 今）。サーバ＝bookingCutoff.ts の isBookingSlotEnded。
  // ★公園の時刻（JST）で見る＝サーバと同じ答えにするため。
  function areSlotsEnded(date, hours, now) {
    var midnight = Date.parse(date + 'T00:00:00+09:00');
    if (isNaN(midnight) || !Array.isArray(hours) || hours.length === 0) return false;
    var last = null;
    for (var i = 0; i < hours.length; i++) {
      var end = slotEndMinutes(hours[i]);
      if (end === null) return false; // 読めない枠があれば止めない（形式の検査はサーバの仕事）
      if (last === null || end > last) last = end;
    }
    return midnight + last * 60000 <= (now || new Date()).getTime();
  }

  // その部屋の hours のどれかに予約があるか。occupied は 'roomId|日付|時' の Set。
  // ★通常の貸切（sauna）とふたみの日（sauna_share）は枠の名前が違うが、同じサウナ。
  //   予約の後にふたみの日が動くと、画面の今の種別と違う名前の枠が残る。
  function isRoomTaken(occupied, roomId, date, hours) {
    return relatedRoomIds(roomId).some(function (id) {
      return hours.some(function (h) { return occupied.has(id + '|' + date + '|' + h); });
    });
  }

  // 日帰り・サウナ（時間が決まっているプラン）を止める理由。止めないなら null。
  // opts: { roomIds, date, hours, now, isSauna, isStaff, occupied:Set, facilityClosed }
  // 返り値: 'closed'（受付停止）／'too_soon'（サウナの4時間前）／'ended'（終了済み）／'taken'（予約済み）
  // ★職員は too_soon と ended で止めない（電話で受けた分を後から入れる。サーバも免除）。
  function bookingBlockReason(opts) {
    var rooms = opts.roomIds || [];
    var hours = Array.isArray(opts.hours) ? opts.hours : [];
    if (!opts.date || rooms.length === 0 || hours.length === 0) return null;
    for (var i = 0; i < rooms.length; i++) {
      if (isPlanFacilityClosed(opts.facilityClosed, rooms[i], opts.date, hours)) return 'closed';
    }
    if (!opts.isStaff) {
      if (opts.isSauna && isSaunaLeadTimeClosed(hours, opts.date, opts.now)) return 'too_soon';
      if (areSlotsEnded(opts.date, hours, opts.now)) return 'ended';
    }
    return rooms.some(function (id) { return isRoomTaken(opts.occupied, id, opts.date, hours); }) ? 'taken' : null;
  }

  // 時間を選ぶプラン（テニス・ロッジ日帰り）で、選んだ時間のうちもう予約できないもの。
  // opts: { roomIds, date, hours, now, isStaff, occupied:Set, facilityClosed, lodgeMidDays:Set }
  function blockedHours(opts) {
    return (opts.hours || []).filter(function (hour) {
      // テニスの1時間枠は30分枠2つ（0900 → 0900・0930）
      var keys = [hour];
      if (typeof hour === 'string' && /^\d{4}$/.test(hour)) {
        var half = Number(hour.slice(0, 2)) * 60 + Number(hour.slice(2)) + 30;
        keys.push(('0' + Math.floor(half / 60)).slice(-2) + ('0' + (half % 60)).slice(-2));
      }
      if (!opts.isStaff && areSlotsEnded(opts.date, keys, opts.now)) return true;
      return opts.roomIds.some(function (roomId) {
        if (isLodgeMidDay(opts.lodgeMidDays, roomId, opts.date)) return true;
        return keys.some(function (key) {
          return opts.occupied.has(roomId + '|' + opts.date + '|' + key)
            || isFacilitySlotClosed(opts.facilityClosed, roomId, opts.date, key);
        });
      });
    });
  }

  /* ================================================================
     ロッジ連泊の中日（2026-12-23）
     連泊の中日は、朝9時までと夕方16時からの枠しか持たない＝日中（10〜15時）は在庫では空きに見える。
     判定の正本はサーバの reservationPlans.ts（lodgeConflictGroups / lodgeMidDaysFromOwners）。
     ================================================================ */

  var LODGE_ROOM_IDS = ['lodge_a', 'lodge_b'];
  var LODGE_DAY_HOURS = [10, 11, 12, 13, 14, 15]; // ロッジ日帰りの時間

  // その日が誰かの連泊の中日か＝日帰りは全時間不可。midDays は /availability の lodgeMidDays の Set。
  function isLodgeMidDay(midDays, roomId, date) {
    return !!(midDays && typeof midDays.has === 'function' && midDays.has(roomId + '|' + date));
  }

  // 連泊（nights 泊）の中日に、ほかの日帰りが1時間でも入っているか
  function isLodgeStayBlocked(occupied, roomId, startDate, nights) {
    if (LODGE_ROOM_IDS.indexOf(roomId) < 0) return false;
    for (var n = 1; n < nights; n++) {
      var date = addDaysIso(startDate, n);
      for (var i = 0; i < LODGE_DAY_HOURS.length; i++) {
        if (occupied.has(roomId + '|' + date + '|' + LODGE_DAY_HOURS[i])) return true;
      }
    }
    return false;
  }

  // 1件の予約の枠から、その予約の中日を取り出す（'lodge_a|2027-01-09' の配列）。
  // 自分の予約の印を外す時（職員の変更）と、取った直後に印を足す時に使う。
  function lodgeMidDaysFromSlots(slotKeys) {
    var keys = Array.isArray(slotKeys) ? slotKeys : [];
    var days = [];
    keys.forEach(function (key) {
      var m = /^(lodge_[ab]\|\d{4}-\d{2}-\d{2})\|9$/.exec(String(key));
      if (m && keys.indexOf(m[1] + '|16') >= 0) days.push(m[1]);
    });
    return days;
  }

  /* ================================================================
     サウナの人数・部屋名（2026-12-23）
     ================================================================ */

  // サウナの人数を範囲に収める。ふたみの日は2〜8名、通常は1〜8名。
  // ★下限2名は、ふたみの日だけ（2026-08-03 に通常サウナの1名まで2名へ書き換えた事故があった）。
  function clampSaunaGuests(guests, isFutami) {
    var min = isFutami ? 2 : 1;
    return Math.max(min, Math.min(8, Number(guests) || min));
  }

  // 確認画面と完了画面に出す「部屋」の行。素の文字列を返す（HTML にする側で esc を通す）。
  // sel: { roomId, roomIds, campSites }、nameOf(roomId) は部屋の正式名を返す関数。
  function bookingRoomSummary(plan, sel, nameOf) {
    if (plan.requiresAllRooms) return { label: '部屋', value: '全6部屋（6畳×4＋27畳＋体験学習室）' };
    if (plan.planType === 'camp') {
      return {
        label: '区画',
        value: sel.campSites.slice().sort().map(function (rid) {
          return '①②③④⑤⑥⑦⑧'.charAt(Number(rid.split('_')[1]) - 1);
        }).join('・'),
      };
    }
    if (plan.allowMultiSelect && Array.isArray(sel.roomIds) && sel.roomIds.length > 1) {
      var isTennis = plan.id.indexOf('tennis') === 0;
      return {
        label: isTennis ? 'コート' : '部屋',
        value: sel.roomIds.map(nameOf).join('・') + '（' + sel.roomIds.length + (isTennis ? 'コート' : '室') + '）',
      };
    }
    return { label: '部屋', value: nameOf(sel.roomId) };
  }

  /* ================================================================
     送信の結果の読み方（2026-12-23）
     通信が切れたあとの送り直しでは、サーバは1回目の応答をそのまま返す。送り直す前に人数や連絡先を
     変えていても反映されないのに、画面は変えた後の内容で「予約ありがとうございます」と出していた。
     ================================================================ */

  // status・data＝サーバの応答／body＝今回送った中身／
  // sent＝同じキーで送った中身の控え [{ body, view, tries }]（tries＝今回を含めて送った回数）
  // 返り値: { differs, view }  view＝完了画面に出す内容。どれが成立したか決められない時は null。
  function readSubmitResult(status, data, body, sent, isChange) {
    var others = sent.filter(function (s) { return s.body !== body; });
    var mine = sent.filter(function (s) { return s.body === body; })[0];
    var differs = false;
    if (!isChange) { // 変更モード（/rebookReservation）は成功がいつも 200 なので、送り直しの印にしない
      // replayed を返さない古いサーバは、200（新規は201）と手元の控えで見分ける
      differs = data.replayed === true ? data.contentDiffers === true : (status === 200 && others.length > 0);
    }
    if (!differs) return { differs: false, view: mine ? mine.view : null };
    // 古いサーバは「どれが成立したか」を返さない。今回の中身を前にも送っていたら、その時に成立したかもしれない
    var unsure = data.replayed !== true && !!mine && mine.tries > 1;
    return { differs: true, view: others.length === 1 && !unsure ? others[0].view : null };
  }

  function replayNotice(reservationId, isStaff) {
    return '先ほどの内容で予約は成立しています（予約番号' + reservationId + '）。変更した所は反映されていません。'
      + (isStaff ? '変更は職員画面の予約の詳細から行ってください。' : '変更は公園へお電話ください。');
  }

  /* ================================================================
     職員の変更モード：元の予約から引き継ぐ初期値と、帯の案内（2026-12-23）
     ================================================================ */

  function intInRange(value, min, max) {
    return (typeof value === 'number' && isFinite(value) && Math.floor(value) === value && value >= min)
      ? Math.min(max, value) : null;
  }

  // 元と同じ種類のプランを選んだ時だけ、画面の state に入れる初期値を返す。
  // 元の予約に記録が無い項目は返さない（＝画面の既定値のまま）。
  function staffChangeDefaults(change, fromPlanType, plan) {
    var out = {};
    if (!change || !plan || !fromPlanType || fromPlanType !== plan.planType) return out;
    var put = function (name, value) { if (value !== null) out[name] = value; };
    var g = change.guests;
    if (plan.planType === 'stay' && g && typeof g === 'object') {
      // 送信の項目名は elementary＝小学生・child＝小学生未満
      var adult = intInRange(g.adult, 0, 99), child = intInRange(g.elementary, 0, 99), infant = intInRange(g.child, 0, 99);
      if ((adult || 0) + (child || 0) + (infant || 0) > 0) {
        out.guestsAdult = adult || 0; out.guestsChild = child || 0; out.guestsInfant = infant || 0;
      }
    }
    if (plan.planType === 'sauna') {
      put('guests', intInRange(change.guestCount, 1, 8));
      var o = change.saunaOptions || {};
      put('saunaTowels', intInRange(o.towels, 0, 8));
      put('saunaTarpTent', intInRange(o.tarpTent, 0, 1));
      put('saunaIce', intInRange(o.ice20kg, 0, 5));
    }
    if (plan.guestEstimateMax) put('sportGuestCount', intInRange(change.sportGuestEstimate, 0, plan.guestEstimateMax));
    return out;
  }

  // 帯に出す「引き継がれるもの・されないもの」。実際の動きと食い違わせない。
  function staffChangeNotes(change) {
    // 古い staff_book.html は人数・オプションを渡してこない
    var hasGuests = !!change && ['guests', 'guestCount', 'saunaOptions', 'sportGuestEstimate']
      .some(function (k) { return change[k] !== undefined; });
    var notes = [hasGuests
      ? '※ 人数・サウナのオプションは、元と同じ種類のプランを選ぶと元の予約の値が入ります。泊数・部屋（コート）・時間帯・夜間照明・学生の区分は引き継がれません。'
      : '※ 人数・オプションは引き継がれません。'];
    // 職員画面の予約追加は合計だけを聞くので、変更画面では全員が「中学生以上」で入る
    if (change && change.guestsDetailed === false) {
      notes.push('※ 人数は合計だけ入っています。小学生・小学生未満がいないか確かめてください。');
    }
    notes.push(change && change.residentKnown === true
      ? '※ 市民／市外は元の予約のまま入っています。'
      : '※ 市民／市外は未確認です。必ず選んでください。');
    notes.push('※ この画面で選んだ内容で保存されます（料金もその内容で計算し直します）。');
    return notes;
  }

  return {
    jstNow: jstNow,
    slotStartMinutes: slotStartMinutes,
    areStartsPassed: areStartsPassed,
    planCapacity: planCapacity,
    planCapacityText: planCapacityText,
    roomShortageText: roomShortageText,
    roomCardAction: roomCardAction,
    nightsNotice: nightsNotice,
    dayAvailabilityLevel: dayAvailabilityLevel,
    levelLabel: levelLabel,
    LEVEL_LABELS: LEVEL_LABELS,
    isFacilitySlotClosed: isFacilitySlotClosed,
    isPlanFacilityClosed: isPlanFacilityClosed,
    SAUNA_LEAD_MINUTES: SAUNA_LEAD_MINUTES,
    SAUNA_SLOT_START_MIN: SAUNA_SLOT_START_MIN,
    saunaStartMinutes: saunaStartMinutes,
    isSaunaLeadTimeClosed: isSaunaLeadTimeClosed,
    EARLY_CHECKOUT_TIME: EARLY_CHECKOUT_TIME,
    earlyCheckoutDate: earlyCheckoutDate,
    earlyCheckoutMessage: earlyCheckoutMessage,
    areSlotsEnded: areSlotsEnded,
    isRoomTaken: isRoomTaken,
    bookingBlockReason: bookingBlockReason,
    blockedHours: blockedHours,
    isLodgeMidDay: isLodgeMidDay,
    isLodgeStayBlocked: isLodgeStayBlocked,
    lodgeMidDaysFromSlots: lodgeMidDaysFromSlots,
    clampSaunaGuests: clampSaunaGuests,
    bookingRoomSummary: bookingRoomSummary,
    readSubmitResult: readSubmitResult,
    replayNotice: replayNotice,
    staffChangeDefaults: staffChangeDefaults,
    staffChangeNotes: staffChangeNotes,
  };
});
