// 統合テスト共通：emulator の中身を空にする（2026-12-23）
//
// 以前は各テストが削除の失敗を握り潰していた。--project の打ち間違いで前のテストのデータが残り、
// 無関係な62件が落ちて原因が分からなかったことがある（CLAUDE.md「統合テスト…の2つの落とし穴」）。
// 消せなかったら、その場で理由つきで止める。

import type * as admin from 'firebase-admin';

const PROJECT_ID = 'futami-yoyaku-492607';
const HINT = `emulator が動いているか・--project が ${PROJECT_ID} か を確かめてください`;

export async function clearFirestore(db: admin.firestore.Firestore): Promise<void> {
  const host = process.env.FIRESTORE_EMULATOR_HOST || '127.0.0.1:8080';
  let status: number;
  try {
    const res = await fetch(
      `http://${host}/emulator/v1/projects/${PROJECT_ID}/databases/(default)/documents`,
      { method: 'DELETE' },
    );
    status = res.status;
  } catch (e: any) {
    throw new Error(`Firestore emulator につながりません（${host}）。${HINT}。原因: ${e?.message || e}`);
  }
  if (status !== 200) throw new Error(`Firestore emulator を空にできません（HTTP ${status}）。${HINT}`);

  // 別プロジェクトを消していても 200 が返り得るので、テストが使う DB の側から空を確かめる。
  const left = await db.listCollections();
  if (left.length > 0) {
    throw new Error(`消したはずのデータが残っています（${left.map(c => c.id).join(', ')}）。${HINT}`);
  }
}
