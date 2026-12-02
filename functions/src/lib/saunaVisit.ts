// サウナの「利用回数」（2026-12-03 運営要望・西田さん）
//
// 当日の説明・案内を効率化するため、予約時に「初めて／2回目／3回目以上」を選んでもらう。
// 保存する値（キー）と人向けの表記をここ1箇所に持つ＝サーバ側の正本。
// 画面側の選択肢は index.html の <select id="confirm-sauna-visit"> と staff.html の
// <select id="addSaunaVisit">。ビルドが無く import できないので値と表記を直書きしており、
// tests/saunaVisit.test.ts が両方の HTML を読んでこの表と突合する（ドリフト検出）。
//
// ★サーバは「値がおかしい」ものだけ弾き、「無い」ものは弾かない（validation.ts）。
//   配信直後は古い画面（キャッシュ・開いたままのタブ）から項目なしの予約が届く。
//   それを 400 にすると、これまで成立していた予約を新たに落とすことになる
//   （2026-08-03 の通常サウナ人数と同じ判断）。必須かどうかは画面が担保する。

export const SAUNA_VISIT_LABELS = {
  first: '初めて',
  second: '2回目',
  third_plus: '3回目以上',
} as const;

export type SaunaVisit = keyof typeof SAUNA_VISIT_LABELS;

export function isSaunaVisit(value: unknown): value is SaunaVisit {
  return typeof value === 'string'
    && Object.prototype.hasOwnProperty.call(SAUNA_VISIT_LABELS, value);
}

/** 人向けの表記。未選択・不正な値は空文字（＝メールでは行ごと出さない）。 */
export function saunaVisitLabel(value: unknown): string {
  return isSaunaVisit(value) ? SAUNA_VISIT_LABELS[value] : '';
}
