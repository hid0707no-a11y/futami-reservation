/**
 * 公園の連絡先とキャンセル案内（公開画面用の正本）。
 *
 * 2026-08-25 新設（運営要望⑨）。
 * ★サーバ側の正本は functions/src/lib/contact.ts。値は必ず一致させること
 *   （ドリフト検出は functions/tests/contact.test.ts が両方を読んで突合する）。
 *   index.html は Firebase SDK を読まない設計で TS モジュールを import できないため、
 *   同じ値をここに置く形にしている。
 *
 * 2026-08-11 に電話番号（089-986-0522 → 089-986-1559）を画面とメールの3箇所で
 * 同時に直す作業が発生した。キャンセル案内で出現箇所がさらに増えるため集約した。
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.NisshoContact = factory();
}(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  var PARK_TEL = '089-986-1559';
  var PARK_TEL_HOURS = '8:30〜17:30';
  var PARK_EMAIL = 'info@fureai-iyosasaeru.com';
  /** サウナ専用の問い合わせ先（2026-08-25 運営指定）。 */
  var SAUNA_EMAIL = 'futamisunsetsauna11.1@gmail.com';
  /**
   * キャンセルポリシーの掲載先。
   * ★料率はここに持たない＝規約が改定されたときにコードが古い数字を出し続けないため。
   *   （施設ごとに料率が違う：ふれあいの館／みどり・テニス／サウナ）
   */
  var CANCEL_POLICY_URL = 'https://www.fureai-iyosasaeru.com/terms/';

  /**
   * キャンセル・変更のご案内ブロック（HTML文字列）。
   * isSauna = true のときだけサウナ専用アドレスを併記する。
   */
  function cancelGuideHtml(isSauna) {
    var html = '<div class="cancel-guide">';
    html += '<div class="cancel-guide-title">ご予約の変更・キャンセルについて</div>';
    html += '<div class="cancel-guide-body">';
    html += 'お電話またはメールでご連絡ください。<br>';
    html += '<a href="tel:' + PARK_TEL.replace(/-/g, '') + '">' + PARK_TEL + '</a>（' + PARK_TEL_HOURS + '）<br>';
    html += '<a href="mailto:' + PARK_EMAIL + '">' + PARK_EMAIL + '</a>';
    if (isSauna) {
      html += '<br>サウナ専用：<a href="mailto:' + SAUNA_EMAIL + '">' + SAUNA_EMAIL + '</a>';
    }
    html += '<br><a href="' + CANCEL_POLICY_URL + '" target="_blank" rel="noopener noreferrer">キャンセル料について（利用規約）</a>';
    html += '</div></div>';
    return html;
  }

  /**
   * 職員モードの完了画面に出す、お客様への確認メールの結果。
   * mail はサーバの応答 confirmationMail（'sent'｜'failed'｜'skipped'・古いサーバは項目なし）。
   * ★'sent' も「送った」だけで「届いた」ではない（宛先の打ち間違いは分からない）ので、届いたとは書かない。
   */
  function staffMailResultText(mail, hasEmail) {
    if (!hasEmail) return 'メールアドレスが無いため、お客様への確認メールは送っていません。';
    if (mail === 'sent') return 'お客様に予約確認メールを送りました。届かない時はお電話でご連絡ください。';
    if (mail === 'failed' || mail === 'skipped') return '予約は登録済みですが、お客様への確認メールは送れていません。お電話でご連絡ください。';
    return '確認メールの送信手続きをしました。届かない時はお電話でご連絡ください。';
  }

  /**
   * 混雑の制限（429）とサーバの不調（500番台）の時の案内。入力の誤りではないので「入力をご確認ください」と言わない。
   * retryAfterSec は、サーバが返す待ち時間（秒）。無ければ「少し」。
   */
  function busyMessage(retryAfterSec) {
    var wait = retryAfterSec > 0 ? Math.ceil(retryAfterSec) + '秒ほど' : '少し';
    return 'ただいま混み合っています。' + wait
      + '待ってからもう一度お試しいただくか、お電話でご連絡ください（' + PARK_TEL + '・' + PARK_TEL_HOURS + '）。';
  }

  return {
    PARK_TEL: PARK_TEL,
    PARK_TEL_HOURS: PARK_TEL_HOURS,
    PARK_EMAIL: PARK_EMAIL,
    SAUNA_EMAIL: SAUNA_EMAIL,
    CANCEL_POLICY_URL: CANCEL_POLICY_URL,
    cancelGuideHtml: cancelGuideHtml,
    staffMailResultText: staffMailResultText,
    busyMessage: busyMessage,
  };
}));
