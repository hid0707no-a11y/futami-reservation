// slot キーの相互参照（在庫の二重確保を防ぐための「別の鍵」）
//
// 2026-12-03：createReservation.ts の中にあった2つの関数を、予約の変更（rebookReservation）
// でも同じ判定を使うためここへ移した。中身は1文字も変えていない。

export function legacyTennisKeysForCanonicalSlots(slots: string[]): string[] {
  const keys = new Set<string>();
  for (const slot of slots) {
    const [roomId, date, time] = slot.split('|');
    if (!roomId || !date || !/^\d{4}$/.test(time || '')) continue;
    const hourPadded = time.slice(0, 2);
    const hour = String(Number(hourPadded));
    const minute = time.slice(2);
    // 旧staff整数時（8/08）は1時間占有、旧colon形式は30分docとして照合する。
    keys.add(`${roomId}|${date}|${hour}`);
    keys.add(`${roomId}|${date}|${hourPadded}`);
    keys.add(`${roomId}|${date}|${hour}:${minute}`);
    keys.add(`${roomId}|${date}|${hourPadded}:${minute}`);
  }
  return Array.from(keys);
}

export function alternateSaunaKeys(slots: string[], targetRoomId: 'sauna' | 'sauna_share'): string[] {
  return slots.map(key => {
    const [, date, hour] = key.split('|');
    return `${targetRoomId}|${date}|${hour}`;
  });
}

/**
 * 読み取った枠の doc から「枠キー → 予約ID」を作る。taken が false の枠（空き・自分の枠）は入れない。
 * 新規予約と入れ替えで同じ持ち主の見方をするため、ここに1つだけ置く。
 */
export function slotOwnersFromDocs(
  keys: readonly string[],
  docs: readonly any[],
  taken: (doc: any) => boolean = doc => doc.exists,
): Map<string, string> {
  const owners = new Map<string, string>();
  keys.forEach((key, i) => {
    if (taken(docs[i])) owners.set(key, String(docs[i].data()?.reservationId ?? ''));
  });
  return owners;
}
