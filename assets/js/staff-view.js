// ふたみ予約システム 職員画面（staff.html / staff2.html / staff_tennis.html）の判定 純粋関数ライブラリ
//
// 2026-12-23 新設。画面の中に散っていた「その日その部屋は埋まっているか」「表を出してよいか」
// 「キャンセルの確認文」を1か所に集めた。同じ判定が画面の中に3つ4つあり、片方だけ直って
// 満室の部屋が空きに見える・空いている部屋を登録できない、が起きていたため。
//
// ★占有は「予約の開始日」でなく「枠（slots）に付いた日付」で決める。
//   開始日から逆算すると、連泊の2日目以降が表から消え、テニスやロッジ日帰りが翌日に
//   「前泊」として出て、翌日の本物の予約を隠す。
//
// 設計方針は ledger.js / availability.js と同じ：
//  - 状態（グローバル変数・DOM・現在時刻）に依存しない純粋関数だけを置く
//  - ブラウザでは window.NisshoStaffView、Node/jest では module.exports
//  - 日付は文字列（YYYY-MM-DD）のまま扱い、足し引きは UTC で行う（端末の時刻帯で1日ずれない）
//
// テスト：functions/tests/staffView.test.ts

(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.NisshoStaffView = factory();
  }
})(
  typeof globalThis !== 'undefined' ? globalThis
    : typeof self !== 'undefined' ? self
    : typeof window !== 'undefined' ? window
    : this,
  function () {

  var DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
  var DAY_MS = 24 * 60 * 60 * 1000;

  // ─────────────────────────────────────────
  // 日付
  // ─────────────────────────────────────────
  function addDays(ds, days) {
    if (!DATE_RE.test(ds || '')) return '';
    return new Date(Date.parse(ds + 'T00:00:00Z') + days * DAY_MS).toISOString().slice(0, 10);
  }

  function diffDays(from, to) {
    if (!DATE_RE.test(from || '') || !DATE_RE.test(to || '')) return 0;
    return Math.round((Date.parse(to + 'T00:00:00Z') - Date.parse(from + 'T00:00:00Z')) / DAY_MS);
  }

  /** '2027-02-10' → '2027年2月10日（水）'。noYear なら年を付けない。 */
  function dateLabel(ds, noYear) {
    if (!DATE_RE.test(ds || '')) return ds || '';
    var p = ds.split('-').map(Number);
    var dow = '日月火水木金土'.charAt(new Date(ds + 'T00:00:00Z').getUTCDay());
    return (noYear ? '' : p[0] + '年') + p[1] + '月' + p[2] + '日（' + dow + '）';
  }

  // ─────────────────────────────────────────
  // 枠
  // ─────────────────────────────────────────
  // ふたみの日の共有サウナ（sauna_share）は、表では通常のサウナと同じ行。
  function roomKey(roomId) {
    return roomId === 'sauna_share' ? 'sauna' : roomId;
  }

  // 枠の3つ目は 9 / 0930 / 9:30 の3通りが残っている。1時間のマスに丸める。
  function slotHour(raw) {
    var hour = /^\d{4}$/.test(raw) ? parseInt(raw.slice(0, 2), 10) : parseInt(raw, 10);
    return hour >= 0 && hour <= 23 ? hour : null;
  }

  // 0時をまたぐ並び（16,17,…,23,0,1,…）を泊まりのプランとみなす。createReservation の枠と同じ見方。
  function isOvernightHours(hours) {
    return Array.isArray(hours) && hours.indexOf(0) !== -1;
  }

  /**
   * プランの時間の並びを、実際の日付つきの枠に直す。
   * 泊まりは「先頭（チェックインの時刻）より前の時刻＝翌朝」。
   * ★空きの判定と送信の両方がこれを使う＝画面が見た枠と、サーバが取る枠がずれない。
   */
  function planTargets(planHours, ds) {
    if (!Array.isArray(planHours) || !DATE_RE.test(ds || '')) return [];
    var overnight = isOvernightHours(planHours);
    var nextDay = addDays(ds, 1);
    return planHours.map(function (h) {
      return { date: overnight && h < planHours[0] ? nextDay : ds, hour: h };
    });
  }

  /** createReservation に送る枠のキー。テニスは30分枠2つに割る。 */
  function planSlotKeys(planHours, roomIds, ds, isTennis) {
    var keys = [];
    (roomIds || []).forEach(function (roomId) {
      planTargets(planHours, ds).forEach(function (t) {
        var base = roomId + '|' + t.date + '|';
        if (isTennis) {
          var hh = (t.hour < 10 ? '0' : '') + t.hour;
          keys.push(base + hh + '00', base + hh + '30');
        } else {
          keys.push(base + t.hour);
        }
      });
    });
    return keys;
  }

  /**
   * 予約1件が、ある部屋で押さえている時間を日付ごとにまとめる。{ '2027-02-10': [16,…,23], … }
   * reservation: { slots, startDate, nights }
   * ★枠の記録が無い古い予約は、プランの時間（planHours）から組み立てる＝表から消さない。
   */
  function hoursByDate(reservation, roomId, planHours) {
    var r = reservation || {};
    var sets = {};
    var add = function (date, hour) {
      if (!sets[date]) sets[date] = {};
      sets[date][hour] = true;
    };
    (Array.isArray(r.slots) ? r.slots : []).forEach(function (k) {
      var parts = String(k).split('|');
      if (parts.length !== 3 || roomKey(parts[0]) !== roomId) return;
      var hour = slotHour(parts[2]);
      if (hour !== null) add(parts[1], hour);
    });
    if (Object.keys(sets).length === 0) {
      var nights = isOvernightHours(planHours) ? Math.max(1, Number(r.nights) || 1) : 1;
      for (var n = 0; n < nights; n++) {
        planTargets(planHours, addDays(r.startDate, n)).forEach(function (t) { add(t.date, t.hour); });
      }
    }
    var out = {};
    Object.keys(sets).forEach(function (date) {
      out[date] = Object.keys(sets[date]).map(Number).sort(function (a, b) { return a - b; });
    });
    return out;
  }

  // ─────────────────────────────────────────
  // その日その部屋の占有
  // ─────────────────────────────────────────
  //
  // records は staff.html の convertApiReservation が作る「予約×部屋」の1行。使うのは
  //   { roomId, date（開始日）, hoursByDate }
  //
  // 返り値 { 時: { record, carryover, staying, also } }
  //   carryover … 前の日からの宿泊が、その日の朝に出るだけ（夕方からは次の組が泊まれる）
  //   staying   … 連泊の中日。朝も夜もいるので、枠の無い10〜15時も「滞在中」で埋める
  //               （ロッジ日帰りはこの時間に売れてしまう。サーバも中日は受けない）
  //   also      … 同じ時にいる、ほかの予約（同じ形の配列）。テニスは 8:30〜9:30 と 9:30〜10:30 のように
  //               1時間のマスに2件入る。上書きすると、間に挟まれた予約が表から消える。
  function presence(rec, ds) {
    var hours = rec.hoursByDate && rec.hoursByDate[ds];
    if (!hours || hours.length === 0) return null;
    var first = hours[0];
    var last = hours[hours.length - 1];
    var continued = rec.date < ds;
    return {
      hours: hours, first: first, last: last,
      staying: continued && first <= 9 && last >= 16,
      carryover: continued && last <= 12,
    };
  }

  function roomDay(records, roomId, ds) {
    var map = {};
    var present = [];
    (records || []).forEach(function (rec) {
      var p = rec.roomId === roomId ? presence(rec, ds) : null;
      if (p) present.push({ record: rec, p: p });
    });
    // 早く始まる方を先に＝一覧の並び順で、表に出る予約が変わらないようにする
    present.sort(function (a, b) {
      return a.p.first - b.p.first || (String(a.record.id) < String(b.record.id) ? -1 : 1);
    });
    present.forEach(function (x) {
      x.p.hours.forEach(function (h) {
        var info = { record: x.record, carryover: x.p.carryover, staying: x.p.staying, also: [] };
        if (map[h]) map[h].also.push(info);
        else map[h] = info;
      });
    });
    // 枠のある予約を隠さないよう、空いている時間だけを後から埋める
    present.forEach(function (x) {
      if (!x.p.staying) return;
      for (var h = x.p.first; h <= x.p.last; h++) {
        if (!map[h]) map[h] = { record: x.record, carryover: false, staying: true, also: [] };
      }
    });
    return map;
  }

  /**
   * その日にそのプランを入れると、ほかの予約とぶつかる部屋を返す（無ければ空配列）。
   * 朝に出るだけの部屋や、午前だけ日帰りが入っている部屋の「今夜の宿泊」はぶつからない。
   * 逆に、翌朝が埋まっている部屋の宿泊はぶつかる。
   */
  function conflictingRooms(records, roomIds, ds, planHours) {
    var targets = planTargets(planHours, ds);
    return (roomIds || []).filter(function (roomId) {
      var days = {};
      return targets.some(function (t) {
        if (!days[t.date]) days[t.date] = roomDay(records, roomKey(roomId), t.date);
        return !!days[t.date][t.hour];
      });
    });
  }

  /**
   * 時間を選ぶプラン（テニス・ロッジ日帰り）で、まだ時間を選んでいない時の部屋の状態。
   *   'stopped' 受付の時間がぜんぶ休止 ／ 'full' ぜんぶふさがっている ／ 'choose' 時間を選ぶまで分からない
   * ★選んだ時間が無いまま空きを見ると、満室や休止中の部屋まで「空き」になる。
   */
  function roomBeforeHours(records, roomId, ds, allowedHours, isStopped) {
    var stopped = function (h) { return isStopped(roomId, ds, h); };
    if (isStopped(roomId, ds) || allowedHours.every(stopped)) return 'stopped';
    var day = roomDay(records, roomKey(roomId), ds);
    return allowedHours.every(function (h) { return !!day[h] || stopped(h); }) ? 'full' : 'choose';
  }

  /**
   * その部屋に、その日の予約を入れられる時の一覧。日別の表で、受けていない時間を「空き」に見せない。
   * 泊まりは当日の分だけ。テニスは null（＝見分けない）＝8:30 から受けるが、職員の予約追加は
   * 1時間単位で 8時台を選べない。プランの時間から決めると、受けられる 8:30 まで「受けていない」に見える。
   */
  function receivableHours(plans, roomId) {
    if (/^court_/.test(roomId)) return null;
    var hours = {};
    plans.forEach(function (p) {
      if (p.rooms.indexOf(roomId) === -1) return;
      var list = p.slots === 'hourly' ? p.allowedHours : p.slots;
      list.forEach(function (h) { if (!isOvernightHours(list) || h >= list[0]) hours[h] = true; });
    });
    return Object.keys(hours).map(Number);
  }

  function originalId(rec) {
    return rec._origId || rec.id;
  }

  /**
   * その日の予約件数とチェックイン済みの件数。朝に出るだけの組は数えない。
   * ★行は部屋ごとに割れているので、元の予約IDで数える（3部屋で1件の予約を「3」にしない）。
   *   チェックインの印は部屋ごとに付くので、その予約の全部屋に付いた時だけ1件と数える。
   */
  function dayStats(records, ds) {
    var ids = {};
    var waiting = {};
    (records || []).forEach(function (rec) {
      var p = presence(rec, ds);
      if (p && !p.carryover) ids[originalId(rec)] = true;
      if (!rec.checkedIn) waiting[originalId(rec)] = true;
    });
    var list = Object.keys(ids);
    return { reservations: list.length, checkedIn: list.filter(function (id) { return !waiting[id]; }).length };
  }

  /**
   * キャンプの区画変更で、ほかの予約に取られている区画（camp_N）を返す。
   * 自分の予約が押さえている「日付＋時」と同じ枠を、ほかの予約が持っているかで決める
   * （サーバの changeCampSites と同じ）。複数区画の予約は行が区画ごとに割れるので、元のIDで見分ける。
   */
  function campSitesTakenByOthers(records, ownId) {
    var own = ownDateHours(records, ownId);
    var taken = {};
    (records || []).forEach(function (rec) {
      if (originalId(rec) === ownId || !/^camp_/.test(rec.roomId || '')) return;
      eachDateHour(rec, function (date, h) { if (own[date + '|' + h]) taken[rec.roomId] = true; });
    });
    return Object.keys(taken).sort();
  }

  /**
   * キャンプの区画変更で、休止設定に当たる区画を返す。見る「日付＋時」は campSitesTakenByOthers と同じ。
   * isStopped は stoppedRooms と同じ関数。checkoutDate（朝に出る日）の終日停止は当てない（サーバと同じ）。
   */
  function campSitesStopped(records, ownId, siteIds, isStopped, checkoutDate) {
    var own = Object.keys(ownDateHours(records, ownId)).map(function (k) { return k.split('|'); });
    return siteIds.filter(function (site) {
      return own.some(function (x) { return isStopped(site, x[0], Number(x[1]), checkoutDate); });
    });
  }

  function eachDateHour(rec, fn) {
    var byDate = rec.hoursByDate || {};
    Object.keys(byDate).forEach(function (date) {
      byDate[date].forEach(function (h) { fn(date, h); });
    });
  }

  // その予約が押さえている「日付|時」の集まり（全区画ぶん）
  function ownDateHours(records, ownId) {
    var own = {};
    (records || []).forEach(function (rec) {
      if (originalId(rec) === ownId) eachDateHour(rec, function (date, h) { own[date + '|' + h] = true; });
    });
    return own;
  }

  // ─────────────────────────────────────────
  // 表を出してよいか
  // ─────────────────────────────────────────
  //
  //   'loading' まだ一度も読めていない（読み込み中）  → 表の代わりに「読み込み中」
  //   'failed'  一度も読めないまま失敗した            → 表の代わりに「読み込めていません」
  //   'stale'   前に読めた内容はあるが、直近は失敗    → 表は残し、いつの内容かを赤い帯で出す
  //   'ok'
  // ★読めていない表を出すと、全部屋が「空き」に見えて電話の返事を誤る。
  function boardState(s) {
    if (s && s.hasData) return s.failed ? 'stale' : 'ok';
    return s && s.failed ? 'failed' : 'loading';
  }

  /** 赤い帯の文。同じ日なら時刻だけ、日をまたいでいれば日付も出す。 */
  function staleNotice(lastSync, now) {
    var sameDay = lastSync.getFullYear() === now.getFullYear()
      && lastSync.getMonth() === now.getMonth() && lastSync.getDate() === now.getDate();
    return '最新の予約を読み込めていません。下の表は '
      + (sameDay ? '' : (lastSync.getMonth() + 1) + '月' + lastSync.getDate() + '日 ')
      + clockText(lastSync) + ' の内容です。';
  }

  /** 印刷した紙に残す、いつの内容か。'12月23日 20時43分 時点' */
  function printStamp(lastSync, stale) {
    return (lastSync.getMonth() + 1) + '月' + lastSync.getDate() + '日 ' + clockText(lastSync) + ' 時点'
      + (stale ? '（最新を確認できていません）' : '');
  }

  function clockText(d) {
    return d.getHours() + '時' + ('0' + d.getMinutes()).slice(-2) + '分';
  }

  /**
   * 読み込みの返事を採用してよいか。あとから始めた読み込みがもう表に出ていれば、
   * 遅れて届いた古い返事は捨てる（取り消した予約が表に戻るため）。
   */
  function isNewerLoad(seq, appliedSeq) {
    return seq > appliedSeq;
  }

  // ─────────────────────────────────────────
  // 予約の中身を文字にする
  // ─────────────────────────────────────────
  /** 泊まりの予約の泊数。終了日の記録が無い・開始日と同じ古い予約は、泊数の記録から。 */
  function stayNights(startDate, endDate, nights) {
    var n = diffDays(startDate, endDate);
    return n >= 1 ? n : Math.max(1, Number(nights) || 1);
  }

  /** 予約番号。displayId を持たない古い予約は、内部IDの先頭6文字で代替する。 */
  function displayIdOf(r) {
    return r.displayId || (r.id ? 'F-' + String(r.id).slice(0, 6).toUpperCase() : '');
  }

  /** '2027年2月10日（水）〜2月12日（金）・2泊' ／ 日帰りは '2027年2月10日（水）' */
  function periodLabel(startDate, endDate, overnight, nights) {
    if (!overnight) return dateLabel(startDate);
    var n = stayNights(startDate, endDate, nights);
    var end = addDays(startDate, n);
    var sameYear = end.slice(0, 4) === String(startDate).slice(0, 4);
    return dateLabel(startDate) + '〜' + dateLabel(end, sameYear) + '・' + n + '泊';
  }

  function roomUnit(roomIds) {
    var all = function (re) { return roomIds.length > 0 && roomIds.every(function (id) { return re.test(id); }); };
    if (all(/^camp_/)) return '区画';
    if (all(/^court_/)) return '面';
    return '部屋';
  }

  /** '2号室・3号室（2部屋で1件の予約）' ／ 1部屋なら名前だけ */
  function roomsLabel(roomNames, unit, suffix) {
    if (roomNames.length <= 1) return roomNames[0] || '';
    return roomNames.join('・') + '（' + roomNames.length + unit + (suffix || 'で1件の予約') + '）';
  }

  /**
   * キャンセルの確認文。キャンセルは1部屋だけでなく予約全体に効き、元に戻せず、
   * メールアドレスがあればお客様へ自動で通知が飛ぶ。押す前に全部読めるようにする。
   */
  function cancelConfirmText(o) {
    var lines = [(o.name ? o.name + 'さんの予約' : 'この予約') + 'を取り消します。', ''];
    if (o.displayId) lines.push('予約番号：' + o.displayId);
    lines.push('利用日：' + periodLabel(o.startDate, o.endDate, o.overnight, o.nights));
    // 日付が同じで時間だけ変わった予約（テニスなど）に、ここで気づけるようにする
    if (o.timeText) lines.push('時間：' + o.timeText);
    lines.push('施設：' + roomsLabel(o.roomNames || [], o.unit || '部屋', 'すべて取り消し'));
    lines.push(o.hasEmail
      ? 'お客様へ：キャンセルのメールが自動で届きます'
      : 'お客様へ：メールアドレスが無いため、メールは届きません（電話などでお知らせください）');
    lines.push('');
    lines.push('取り消した予約は元に戻せません。');
    lines.push('一部だけ減らす・日時を変える時は、取り消さずに'
      + (o.changeWhere || '予約の詳細') + 'の「日時・施設・プランを変更」を使ってください。');
    lines.push('');
    lines.push('予約を全部取り消す時だけ「OK」を押してください。');
    return lines.join('\n');
  }

  // ─────────────────────────────────────────
  // チェックインの印（この端末だけの記録）
  // ─────────────────────────────────────────
  //
  // ★端末に残すのは「予約の内部ID＋部屋 → 付けた時刻」だけ。予約そのものは残さない。
  //   予約ごと残すと、取り消しや別の端末での変更が、開き直すまで表に出なくなる。
  function checkinKey(rec) {
    return originalId(rec) + '|' + rec.roomId;
  }

  /** その予約の利用日か（泊まりは朝に出る日も）。ちがう日のチェックインは、押す前に確かめる。 */
  function isUsedOn(rec, ds) {
    return !!(rec.hoursByDate && rec.hoursByDate[ds]);
  }

  function parseCheckins(text) {
    var out = {};
    var data = null;
    try { data = JSON.parse(text || '{}'); } catch (e) { return out; }
    if (!data || typeof data !== 'object' || Array.isArray(data)) return out;
    Object.keys(data).forEach(function (k) {
      if (typeof data[k] === 'number' && isFinite(data[k])) out[k] = data[k];
    });
    return out;
  }

  function pruneCheckins(marks, nowMs, days) {
    var out = {};
    Object.keys(marks).forEach(function (k) {
      if (nowMs - marks[k] <= days * DAY_MS) out[k] = marks[k];
    });
    return out;
  }

  /** サーバから来た予約に、この端末の印を重ねる。元の配列は書き換えない。 */
  function applyCheckins(records, marks) {
    return (records || []).map(function (rec) {
      if (!Object.prototype.hasOwnProperty.call(marks, checkinKey(rec))) return rec;
      return Object.assign({}, rec, { checkedIn: true });
    });
  }

  // ─────────────────────────────────────────
  // 予約追加の再送（冪等キー）
  // ─────────────────────────────────────────
  //
  // 返事が届かなかった送信は「登録できたか分からない」。同じキーで送り直せば、サーバは
  // 登録済みならその予約を返し、まだなら新しく登録する＝自分の予約と重複しない。
  // ★中身を直して送り直す時もキーは替えない。替えると、先の送信が届いていた場合に自分の枠と
  //   ぶつかって「他の予約と重複」と出る（別の枠で取り直されて2件になる）。その代わり、
  //   返ってきたのが「直す前の内容」の予約なら成功と言わず、そのことを伝える。

  /** 送る中身の指紋。氏名や人数だけ直した場合も「違う中身」と分かるように全部入れる。 */
  function bookingFingerprint(p) {
    return JSON.stringify([p.planId, p.roomIds, p.slots, p.startDate, p.endDate,
      p.customer, p.guests, p.guestCount, p.saunaVisit, p.note]);
  }

  /** 次の送信に使う { key, sent }。sent はこのキーで送った指紋（新しいものが最後）。 */
  function nextAttempt(attempt, fingerprint, makeKey) {
    if (!attempt || !attempt.key) return { key: makeKey(), sent: [fingerprint] };
    return { key: attempt.key, sent: attempt.sent.concat([fingerprint]), uncertain: !!attempt.uncertain };
  }

  /**
   * 送信が成功しなかった時に、次へ持ち越す中身。登録できたか分からない送信（通信断＝status 0・5xx）が
   * 残っている間だけ同じキーを使い続け、確かに登録されていない失敗（400・409 など）だけなら捨てる。
   */
  function attemptAfterFailure(attempt, status) {
    var uncertain = !!attempt.uncertain || !status || status >= 500;
    return uncertain ? { key: attempt.key, sent: attempt.sent, uncertain: true } : null;
  }

  /**
   * 成功の返事が、今送った内容の予約か。
   *   'created'  今の内容で登録できた（同じ内容の再送で、登録済みの予約が返った時も含む）
   *   'previous' 返ってきたのは、直す前に送った内容の予約
   * サーバが contentDiffers を返せばそれに従う。返さない版でも、200＝登録済みの控え、201＝新規。
   */
  function attemptResult(status, body, attempt) {
    var b = body || {};
    if (b.contentDiffers === true) return 'previous';
    if (b.replayed === true || status !== 200) return 'created';
    var last = attempt.sent[attempt.sent.length - 1];
    return attempt.sent.some(function (fp) { return fp !== last; }) ? 'previous' : 'created';
  }

  // ─────────────────────────────────────────
  // 休館日・施設の停止
  // ─────────────────────────────────────────
  /** 公園ぜんぶの休館日か。サーバの businessDays.ts isClosedDay と同じ順で見る（臨時休業が最優先）。 */
  function isClosedDay(cal, ds) {
    if (!cal || !DATE_RE.test(ds || '')) return false;
    if ((cal.forceClosed || []).indexOf(ds) !== -1) return true;
    if ((cal.forceOpen || []).indexOf(ds) !== -1) return false;
    return (cal.defaultClosedDays || [2]).indexOf(new Date(ds + 'T00:00:00Z').getUTCDay()) !== -1;
  }

  /**
   * 日別の表の上に出す知らせ。{ state: 'open' | 'closed' | 'unknown', text }
   * ★カレンダーを読めていない日を「営業日」と断定しない。前に読めた内容で休館と分かる日は休館と出す。
   */
  function dayNotice(cal, loaded, ds) {
    if (isClosedDay(cal, ds)) {
      var why = (cal.forceClosed || []).indexOf(ds) !== -1 ? '臨時休業日' : '定休日';
      return { state: 'closed', text: 'この日は休館日です（' + why + '）。新しい予約は入れられません' };
    }
    if (!loaded) return { state: 'unknown', text: 'この日が休館日か、休止中の施設があるか確認できません（設定を読み込めていません）' };
    return { state: 'open', text: '' };
  }

  /**
   * その日が「ふたみの日」か。true / false / null（読めていないので分からない＝料金を断定しない）。
   * days は前に読めた一覧。そこに入っている日は、直近の読み込みに失敗していても true のまま。
   */
  function futamiState(days, loaded, ds) {
    if (days.has(ds)) return true;
    return loaded ? false : null;
  }

  /**
   * 施設の停止に当たる部屋を返す。isStopped は availability.js の isFacilitySlotClosed を包んだ関数
   * (roomId, date, hour, checkoutDate) => boolean。
   * ★終日停止は、朝に出るだけの日には当てない（サーバの findClosedFacilitySlot と同じ）。
   */
  function stoppedRooms(isStopped, roomIds, ds, planHours) {
    var targets = planTargets(planHours, ds);
    var checkout = isOvernightHours(planHours) ? addDays(ds, 1) : '';
    return (roomIds || []).filter(function (roomId) {
      return targets.some(function (t) { return isStopped(roomId, t.date, t.hour, checkout); });
    });
  }

  /**
   * テニスの表で、1コート1日ぶんをどう描くか。
   *   'closed' 定休日の帯 ／ 'stopped' 休止の帯 ／ 'cells' マスごと
   * ★予約が残っている日は必ずマスごとに描く。帯でまとめると、生きている予約が表から消える。
   */
  function courtRowMode(isClosed, isStoppedAllDay, hasReservation) {
    if (hasReservation) return 'cells';
    return isClosed ? 'closed' : isStoppedAllDay ? 'stopped' : 'cells';
  }

  // ─────────────────────────────────────────
  // 時間の表記
  // ─────────────────────────────────────────
  //
  // ★在庫の「時」から時刻を作らない。サウナB枠の在庫は 12・13・14 時、みどり午前は 8〜11 時だが、
  //   実際の利用は 12:30-14:30 と 8:30〜12:00。正本は index.html の PLANS と functions の labels.ts。
  var SAUNA_SLOTS = [
    { id: 'sauna_1', label: 'A 10:00-12:00', hours: [10, 11] },
    { id: 'sauna_2', label: 'B 12:30-14:30', hours: [12, 13, 14] },
    { id: 'sauna_3', label: 'C 15:00-17:00', hours: [15, 16] },
    { id: 'sauna_4', label: 'D 17:30-19:30', hours: [17, 18, 19] },
  ];
  // ふれあいの館の日帰り（day_〜）と、みどりの広場（midori_〜）の時間帯。どちらも 8:30 開始。
  var BAND_TIMES = {
    am: '8:30〜12:00', pm: '12:00〜17:00', eve: '17:00〜22:00',
    daytime: '8:30〜17:00', day: '8:30〜17:00', all: '8:30〜22:00', kitchen: '8:30〜22:00',
  };

  /** 時間帯が決まっているプランの表記。決まっていないプラン（宿泊・テニスなど）は ''。 */
  function planTimeLabel(planId, hours) {
    var id = String(planId || '');
    var key = (hours || []).slice().sort(function (a, b) { return a - b; }).join(',');
    for (var i = 0; i < SAUNA_SLOTS.length; i++) {
      // ふたみの日は planId に枠が無いので、押さえている時間から決める
      if (SAUNA_SLOTS[i].id === id || (id === 'plan_sauna_futami' && SAUNA_SLOTS[i].hours.join(',') === key)) {
        return SAUNA_SLOTS[i].label;
      }
    }
    var m = /^(?:day|midori)_(?:.*_)?([a-z]+)$/.exec(id);
    return (m && BAND_TIMES[m[1]]) || '';
  }

  /** 分の並びを「10:00 〜 11:00、14:00 〜 15:00」に。飛び飛びの枠を一続きに見せない。 */
  function timeRanges(minutes, step) {
    var two = function (n) { return ('0' + n).slice(-2); };
    var label = function (m) {
      var h = Math.floor(m / 60);
      return (step === 30 ? two(h) : h) + ':' + two(m % 60);
    };
    var list = minutes.filter(function (m, i) { return minutes.indexOf(m) === i; })
      .sort(function (a, b) { return a - b; });
    var out = [];
    for (var i = 0; i < list.length; i++) {
      var start = list[i];
      while (list[i + 1] === list[i] + step) i++;
      out.push(label(start) + ' 〜 ' + label(list[i] + step));
    }
    return out.join('、');
  }

  /** 1時間の枠（ロッジ日帰りなど）：[10, 14] → '10:00 〜 11:00、14:00 〜 15:00' */
  function hourRanges(hours) {
    return timeRanges((hours || []).map(function (h) { return h * 60; }), 60);
  }

  /** テニスの30分の枠：['0900', '0930'] → '09:00 〜 10:00' */
  function tennisRanges(times) {
    return timeRanges((times || []).filter(function (t) { return /^\d{2}[03]0$/.test(t); })
      .map(function (t) { return Number(t.slice(0, 2)) * 60 + Number(t.slice(2)); }), 30);
  }

  // ─────────────────────────────────────────
  // 人数・金額・エラーの文
  // ─────────────────────────────────────────
  //
  // ★人数の規則の正本は functions/src/lib/format.ts の formatPeopleLine（tests で突き合わせている）。
  //   guests を無条件に人数として出さない＝入力欄の無いプランでも adult:1 が必ず送られてくるため、
  //   聞いてもいない「1名」が全部の予約に付く。
  var GUESTS_MAX = 150; // サーバ validation.ts の MAX_GUESTS と同じ

  function countUpTo(value, max) {
    return typeof value === 'number' && isFinite(value) && Math.floor(value) === value && value >= 1 && value <= max
      ? value : 0;
  }

  /**
   * 予約（API の形のまま）の { sites, people }。
   *   sites … キャンプの区画数。区画IDを持たない古い予約は意味が違いうるので 0
   *   people … '5名' ／ '中学生以上2名／小学生1名（計3名）' ／ '目安10名' ／ ''（聞いていない・記録が無い）
   */
  function partyInfo(r) {
    var res = r || {};
    var id = String(res.planId || '');
    var sites = (Array.isArray(res.roomIds) ? res.roomIds : [])
      .filter(function (x) { return /^camp_[1-8]$/.test(x); }).length;
    var out = { sites: sites, people: '' };

    var seats = /^sauna_[1-4]$|^plan_sauna_futami$/.test(id) ? countUpTo(res.guestCount, 8) : 0;
    if (seats) { out.people = seats + '名'; return out; }

    var g = res.guests && typeof res.guests === 'object' ? res.guests : {};
    var parts = [['adult', '中学生以上'], ['elementary', '小学生'], ['child', '小学生未満']]
      .map(function (x) { return { label: x[1], n: countUpTo(g[x[0]], GUESTS_MAX) }; })
      .filter(function (x) { return x.n > 0; });
    var total = parts.reduce(function (sum, x) { return sum + x.n; }, 0);
    var known = total >= 1 && total <= GUESTS_MAX;
    // 職員画面の予約追加は、どのプランでも人数を1つ聞く。予約画面（職員モード）から入れた分はお客様と同じ形。
    if (known && res.createdBy === 'staff' && res.enteredVia !== 'public_form') {
      out.people = total + '名';
    } else if (known && /^stay_/.test(id)) {
      out.people = parts.map(function (x) { return x.label + x.n + '名'; }).join('／')
        + (parts.length > 1 ? '（計' + total + '名）' : '');
    } else {
      var estimate = countUpTo(res.pricing && res.pricing.sportGuestEstimate, GUESTS_MAX);
      if (estimate) out.people = '目安' + estimate + '名';
    }
    return out;
  }

  /**
   * 予約の詳細に出す人数。partyInfo で分からない時も、「変更」で施設や時間を入れ替えた予約には
   * 元の人数が guests に残っている（サーバの rebookReservation）ので、それを出す。
   * ★入力欄の無いプランに画面が付ける既定値は必ず1名＝2名以上なら人が入れた数。1名は見分けられないので出さない。
   */
  function peopleText(r) {
    var people = partyInfo(r).people;
    if (people) return people;
    var g = r && r.guests && typeof r.guests === 'object' ? r.guests : {};
    var total = countUpTo(g.adult, GUESTS_MAX) + countUpTo(g.elementary, GUESTS_MAX) + countUpTo(g.child, GUESTS_MAX);
    return total >= 2 && total <= GUESTS_MAX ? total + '名' : '聞いていません';
  }

  /** 予約追加の人数欄の文字 → 人数。空欄・0・小数・上限超えは 0（＝受けない。黙って1名にしない）。 */
  function guestsFromInput(text) {
    return countUpTo(Number(text), GUESTS_MAX);
  }

  function yen(n) {
    return Math.round(n).toLocaleString('en-US') + '円';
  }

  /** 区画を変更した後の案内。区画数が変わるとサーバが請求額を計算し直すので、変わった時は両方出す。 */
  function campChangedText(totalBefore, totalAfter) {
    var changed = typeof totalBefore === 'number' && typeof totalAfter === 'number' && totalBefore !== totalAfter;
    return '区画を変更しました' + (changed ? '。請求額：' + yen(totalBefore) + ' → ' + yen(totalAfter) : '');
  }

  /**
   * 入力した時の画面の金額と、サーバの計算が食い違った予約に添える1行（無ければ ''）。
   * ★claimedTotal は画面から送られてきた値。有限の数の時だけ使う。
   */
  function pricingNote(r) {
    var m = (r && r.pricingMismatch) || {};
    if (typeof m.claimedTotal !== 'number' || !isFinite(m.claimedTotal)) return '';
    if (r.pricing && r.pricing.total === m.claimedTotal) return '';
    return (r.enteredVia === 'public_form' ? '職員が入力した画面' : 'お客様の画面') + 'では'
      + yen(m.claimedTotal) + 'と出ていました';
  }

  /** 1年より先の日付なら、年を読ませる確認文。それ以外は ''（職員に期間の上限は無い＝止めはしない）。 */
  function farFutureText(ds, today) {
    return diffDays(today, ds) > 365 ? '1年より先の日付です。\n' + dateLabel(ds) + ' でよいですか？' : '';
  }

  var RELOAD_HINT = '画面が古い可能性があります。この画面を開き直してから、もう一度お試しください';
  // 職員には掛からない決まり。これが返った＝サーバが職員と認めていない。
  var STAFF_LOGIN_HINT = 'ログインが切れている可能性があります。一度ログアウトして入り直してから、もう一度登録してください';
  // サーバのエラーコード → 職員向けの日本語（予約追加・内容の修正・区画の変更で共通）。
  // ★ここに無いコードは、画面にコードのまま出す（新しいエラーを握り潰さないため）。
  var API_ERRORS = {
    facility_closed: 'この施設・時間は休止設定で止まっています。先に『休館・休止設定』で解除してください',
    closed_day: 'この日は休館日に設定されています',
    booking_in_past: '過ぎた日付では予約できません。日付を確かめてください',
    futami_day_requires_shared_sauna: 'この日は「ふたみの日」です。画面を開き直してから、もう一度お試しください',
    not_futami_day: 'この日は「ふたみの日」ではありません。画面を開き直してから、もう一度お試しください',
    invalid_customer_name: 'お名前は50文字以内で入力してください',
    invalid_customer_kana: 'フリガナは50文字以内で入力してください',
    invalid_customer_phone: '電話番号を20文字以内で入力してください',
    invalid_customer_email: 'メールアドレスの形式を確認してください',
    invalid_customer_zip: '郵便番号は10文字以内で入力してください',
    invalid_customer_address1: '住所は100文字以内で入力してください',
    invalid_customer_address2: '番地・建物名は100文字以内で入力してください',
    invalid_note: '備考は500文字以内で入力してください',
    invalid_guest_count: '人数を確かめてください',
    invalid_sauna_visit: '利用回数を選び直してください',
    invalid_date_format: '日付を確かめてください',
    invalid_date_range: '日付を確かめてください',
    no_updatable_fields: '変更された項目がありません',
    not_found: 'この予約は見つかりませんでした（既に削除済みの可能性）',
    email_required_for_sauna: STAFF_LOGIN_HINT,
    booking_too_far: STAFF_LOGIN_HINT,
    booking_too_soon: STAFF_LOGIN_HINT,
    booking_slot_ended: STAFF_LOGIN_HINT,
  };
  ['invalid_planId', 'invalid_roomIds', 'invalid_roomId', 'invalid_slots', 'invalid_slot_format', 'slot_room_mismatch',
    'duplicate_slot', 'slot_date_out_of_range', 'invalid_pricing_total', 'invalid_sport_guest_estimate',
    'invalid_is_student', 'all_rooms_required', 'client_update_required', 'duplicate_roomId', 'invalid_nights',
    'plan_date_mismatch', 'plan_room_mismatch', 'plan_slot_mismatch', 'invalid_status', 'invalid_customer',
    'invalid_customer_isMember', 'invalid_payment', 'invalid_payment_method', 'invalid_payment_status',
  ].forEach(function (code) { API_ERRORS[code] = RELOAD_HINT; });

  /** エラーコードの日本語。表に無ければ ''。 */
  function apiErrorText(code) {
    return typeof code === 'string' && Object.prototype.hasOwnProperty.call(API_ERRORS, code) ? API_ERRORS[code] : '';
  }

  // ─────────────────────────────────────────
  // 変更履歴（listAuditLog）
  // ─────────────────────────────────────────
  var CUSTOMER_LABELS = {
    name: 'お名前', kana: 'フリガナ', phone: '電話番号', email: 'メール',
    zip: '郵便番号', address1: '住所', address2: '番地・建物名', isMember: '市民区分',
  };

  /**
   * 履歴1件を、変わった項目だけの文にする（配列）。
   * nameOf = { plan, room, visit, payment }（IDや値 → 表示名の関数）。
   * ★前の版の履歴には項目が無い。無い項目は「空から変わった」と書かずに飛ばす。
   */
  function auditLines(log, nameOf) {
    var b = (log && log.before) || {};
    var a = (log && log.after) || {};
    var lines = [];
    var add = function (label, from, to) {
      if (from !== to) lines.push(label + '：' + (from || 'なし') + ' → ' + (to || 'なし'));
    };
    var both = function (key) { return b[key] !== undefined && a[key] !== undefined; };
    var rooms = function (x) { return (Array.isArray(x.roomIds) ? x.roomIds : []).map(nameOf.room).join('・'); };
    var total = function (x) { return typeof x.pricingTotal === 'number' ? yen(x.pricingTotal) : '計算なし'; };

    if (log.action === 'cancel') return ['予約を取り消し'];
    if (log.action === 'change_camp_sites') add('区画の変更', rooms(b), rooms(a));
    if (log.action === 'rebook') {
      var when = function (x) { return periodLabel(x.startDate, x.endDate, x.nights > 0, x.nights) + ' ' + nameOf.plan(x.planId); };
      // 履歴に時間は残っていない。時間だけの変更を「同じ → 同じ」と出すと、変わっていないと読める。
      // 時間を選べるプランの時だけ断る（宿泊などは、時間が変わったかもしれないと読めてしまう）。
      var timeNote = both('slotsCount') && b.slotsCount !== a.slotsCount ? '利用時間の長さが変わっています'
        : /^(tennis_|lodge_day$|plan_sauna_futami$)/.test(a.planId || '') ? '時間を変えたかどうかは、この履歴に残っていません' : '';
      lines.push('日時・施設・プランの変更：' + (when(b) === when(a) && rooms(b) === rooms(a)
        ? when(a) + '（日付・施設・プランは同じです' + (timeNote ? '。' + timeNote : '') + '）'
        : when(b) + ' → ' + when(a)));
      add('施設', rooms(b), rooms(a));
      if (both('guests')) add('人数', partyInfo(b).people, partyInfo(a).people);
      if (both('saunaVisit')) add('利用回数', nameOf.visit(b.saunaVisit), nameOf.visit(a.saunaVisit));
    }
    if (both('customer')) {
      Object.keys(CUSTOMER_LABELS).forEach(function (key) {
        var val = function (c) {
          var v = c ? c[key] : '';
          return key === 'isMember' ? (v === true ? '市民' : '市外・未確認') : String(v == null ? '' : v);
        };
        add(CUSTOMER_LABELS[key], val(b.customer), val(a.customer));
      });
    }
    if (both('note')) add('備考', b.note || '', a.note || '');
    if (both('payment')) add('お支払い', nameOf.payment((b.payment || {}).status), nameOf.payment((a.payment || {}).status));
    if (both('pricingTotal')) add('請求金額', total(b), total(a));
    if (lines.length > 0) return lines;
    var unchanged = { update: '内容の修正（変わった項目なし）', change_camp_sites: '区画の変更（変わった項目なし）' };
    return [Object.prototype.hasOwnProperty.call(unchanged, log.action) ? unchanged[log.action] : String(log.action || '')];
  }

  // ─────────────────────────────────────────
  // 休館・休止設定（staff2.html）
  // ─────────────────────────────────────────
  var FORCE_DATES_MAX = 365; // サーバ businessDays.ts と同じ（臨時休業日・特別営業日それぞれ）

  /**
   * 臨時休業日（forceClosed）・特別営業日（forceOpen）に足す日を決める。
   * single … 日付1つの追加（曜日を問わない）。期間の一括では、休業は営業している日だけ、営業は定休日だけを足す。
   * 返り値 { error, dates, wasOpen, inClosed }
   *   wasOpen  … 休業にする日のうち、特別営業日に入っている日（定休曜日でも、この日は営業しているので閉める）
   *   inClosed … 営業にしたい日のうち、臨時休業日に入っている日（外さないと休館のまま）
   */
  function forceDatesToAdd(cal, field, from, to, today, single) {
    var out = { error: '', dates: [], wasOpen: [], inClosed: [] };
    if (!DATE_RE.test(from || '') || !DATE_RE.test(to || '') || from > to) {
      out.error = single ? '日付を選んでください' : '期間を正しく指定してください';
      return out;
    }
    if (from < today) {
      out.error = (single ? '過ぎた日付です' : '開始日が過ぎた日付です') + '（' + dateLabel(from) + '）。日付を確かめてください';
      return out;
    }
    var has = function (list, d) { return (list || []).indexOf(d) !== -1; };
    var registered = cal[field] || [];
    for (var d = from; d <= to; d = addDays(d, 1)) {
      var closedDow = isClosedDay({ defaultClosedDays: cal.defaultClosedDays }, d);
      var isForcedOpen = has(cal.forceOpen, d);
      if (field === 'forceOpen') {
        if (!single && !closedDow) continue;
        if (has(cal.forceClosed, d)) out.inClosed.push(d);
      } else {
        if (!single && closedDow && !isForcedOpen) continue;
        if (isForcedOpen && !has(registered, d)) out.wasOpen.push(d);
      }
      if (!has(registered, d)) out.dates.push(d);
      if (registered.length + out.dates.length > FORCE_DATES_MAX) {
        out.error = '登録は' + FORCE_DATES_MAX + '日分までです（今' + registered.length + '日）。期間を短くするか、要らない日を外してください';
        return out;
      }
    }
    return out;
  }

  /** 設定の中身が同じか（並び順と版は見ない）。返事の届かなかった保存が、届いていたかを確かめるのに使う。 */
  function sameCalendar(a, b) {
    var text = function (list) {
      return (list || []).filter(function (v, i, all) { return all.indexOf(v) === i; }).sort().join(',');
    };
    return ['defaultClosedDays', 'forceOpen', 'forceClosed', 'facilityClosed'].every(function (key) {
      return text(a[key]) === text(b[key]);
    });
  }

  /** 届いた設定が、画面の控えより古い版か。版を返さないサーバでは分からないので false（届いた方を使う）。 */
  function isOlderCalendar(next, current) {
    return typeof next.version === 'number' && typeof current.version === 'number' && next.version < current.version;
  }

  /** 保存前チェック（dryRun）の返事 → 確認の文。聞かずに進めてよい時は ''。 */
  function calendarConflictText(result) {
    var count = Number(result && result.count) || 0;
    var partial = !!result && result.truncated === true;
    if (count === 0) {
      return partial ? '予約が多く、すでに入っている予約の全部は確認できていません。\n続けますか？' : '';
    }
    var ids = (Array.isArray(result.affected) ? result.affected : []).slice(0, 5)
      .map(function (a) { return a && a.displayId ? String(a.displayId) : ''; }).filter(Boolean).join('、');
    return 'この設定にすると、すでに入っている予約' + count + '件と矛盾します（予約番号 '
      + (ids || '不明') + (count > 5 ? ' ほか' : '') + '）。\n'
      + (partial ? '予約が多く、全部は確認できていません（ほかにもあるかもしれません）。\n' : '')
      + '続けますか？';
  }

  return {
    addDays: addDays,
    dateLabel: dateLabel,
    isOvernightHours: isOvernightHours,
    planSlotKeys: planSlotKeys,
    hoursByDate: hoursByDate,
    roomDay: roomDay,
    conflictingRooms: conflictingRooms,
    roomBeforeHours: roomBeforeHours,
    receivableHours: receivableHours,
    dayStats: dayStats,
    isClosedDay: isClosedDay,
    dayNotice: dayNotice,
    futamiState: futamiState,
    stoppedRooms: stoppedRooms,
    courtRowMode: courtRowMode,
    SAUNA_SLOTS: SAUNA_SLOTS,
    planTimeLabel: planTimeLabel,
    hourRanges: hourRanges,
    tennisRanges: tennisRanges,
    partyInfo: partyInfo,
    peopleText: peopleText,
    GUESTS_MAX: GUESTS_MAX,
    guestsFromInput: guestsFromInput,
    campChangedText: campChangedText,
    pricingNote: pricingNote,
    farFutureText: farFutureText,
    apiErrorText: apiErrorText,
    auditLines: auditLines,
    FORCE_DATES_MAX: FORCE_DATES_MAX,
    forceDatesToAdd: forceDatesToAdd,
    sameCalendar: sameCalendar,
    isOlderCalendar: isOlderCalendar,
    calendarConflictText: calendarConflictText,
    campSitesTakenByOthers: campSitesTakenByOthers,
    campSitesStopped: campSitesStopped,
    boardState: boardState,
    staleNotice: staleNotice,
    printStamp: printStamp,
    isNewerLoad: isNewerLoad,
    stayNights: stayNights,
    displayIdOf: displayIdOf,
    periodLabel: periodLabel,
    roomUnit: roomUnit,
    roomsLabel: roomsLabel,
    cancelConfirmText: cancelConfirmText,
    checkinKey: checkinKey,
    isUsedOn: isUsedOn,
    parseCheckins: parseCheckins,
    pruneCheckins: pruneCheckins,
    applyCheckins: applyCheckins,
    bookingFingerprint: bookingFingerprint,
    nextAttempt: nextAttempt,
    attemptAfterFailure: attemptAfterFailure,
    attemptResult: attemptResult,
  };
});
