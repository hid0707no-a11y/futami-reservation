#!/usr/bin/env node
/**
 * デプロイ前に functions/.env へ必須の行が揃っているかを確かめる（firebase.json の predeploy）。
 *
 * firebase は .env を使うデプロイで、いま本番に入っている環境変数を引き継がない。
 * 行が1つ欠けた端末からデプロイすると、その機能（サウナ担当への通知など）が静かに止まる。
 *
 * ★値は絶対に表示しない。出すのは欠けているキーの名前だけ。
 */

const fs = require('fs');
const path = require('path');

// 欠けると「予約は通るのに通知・控えだけが止まる」もの。既定値のある STAFF_EMAIL と
// 過渡期の STAFF_ALLOWLIST は入れない。
const REQUIRED_KEYS = [
  'SMTP_USER',
  'SMTP_PASS',
  'SAUNA_NOTIFY_EMAILS',
  'SHEETS_SYNC_ID',
  'DISCORD_WEBHOOK_URL',
];

/** .env の本文から「中身の入っているキー」の名前だけを返す（値は返さない）。 */
function filledKeys(text) {
  const keys = new Set();
  for (const line of String(text).split(/\r\n?|\n/)) {
    const m = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$/);
    if (!m) continue;
    const value = m[2].trim();
    const empty = value === '' || value.startsWith('#') || /^(""|'')\s*(#.*)?$/.test(value);
    // firebase は同じキーが2度あれば後の行を使う
    if (empty) keys.delete(m[1]); else keys.add(m[1]);
  }
  return keys;
}

/** 欠けている必須キーの名前。 */
function missingKeys(texts) {
  const filled = new Set();
  for (const text of texts) for (const key of filledKeys(text)) filled.add(key);
  return REQUIRED_KEYS.filter(key => !filled.has(key));
}

function main() {
  const dir = process.env.RESOURCE_DIR || path.resolve(__dirname, '..', 'functions');
  // firebase が読むのは .env と .env.<プロジェクトID>
  const names = ['.env'];
  if (process.env.GCLOUD_PROJECT) names.push(`.env.${process.env.GCLOUD_PROJECT}`);
  const files = names.map(name => path.join(dir, name)).filter(file => fs.existsSync(file));
  if (files.length === 0) {
    console.error('❌ functions/.env がありません。デプロイ用の端末から .env を移してからデプロイしてください。');
    process.exit(1);
  }
  const missing = missingKeys(files.map(file => fs.readFileSync(file, 'utf8')));
  if (missing.length > 0) {
    console.error('❌ functions/.env に必須の行がありません（または空です）: ' + missing.join(', '));
    console.error('   このままデプロイすると、本番の設定が消えて通知や同期が静かに止まります。');
    process.exit(1);
  }
  console.log(`✅ functions/.env の必須キー ${REQUIRED_KEYS.length}件を確認`);
}

if (require.main === module) main();

module.exports = { REQUIRED_KEYS, filledKeys, missingKeys };
