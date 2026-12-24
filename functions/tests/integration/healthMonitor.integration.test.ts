// services/healthMonitor.ts の Firestore Emulator integration test
//
// 2026-05-05 新設（/gfu Phase A-2 拡張・5周目延長）。
// 実 Firestore（エミュレータ）に対して runStaffHealthCheck を実行し、
//   - config/business_calendar が存在しない → failures に積まれる
//   - reservations / tennis_slots クエリが投げられる
// を検証する。
//
// 前提：Firestore Emulator が localhost:8080 で起動中であること。
//   $ export PATH="/opt/homebrew/opt/openjdk/bin:$PATH"
//   $ firebase emulators:start --only firestore --project futami-yoyaku-492607
//
// 実行：
//   $ FIRESTORE_EMULATOR_HOST=127.0.0.1:8080 npx jest tests/integration/

// 環境変数を最初にセット（admin.initializeApp() より前）
process.env.FIRESTORE_EMULATOR_HOST = process.env.FIRESTORE_EMULATOR_HOST || '127.0.0.1:8080';
process.env.GCLOUD_PROJECT = 'futami-yoyaku-492607';
process.env.GOOGLE_CLOUD_PROJECT = 'futami-yoyaku-492607';

jest.mock('../../src/lib/mail', () => ({
  isSmtpConfigured: jest.fn(),
  isDiscordConfigured: jest.fn(),
  verifyDiscordConnection: jest.fn(),
  verifySmtpConnection: jest.fn(),
  sendMonitorAlert: jest.fn(),
}));

import * as admin from 'firebase-admin';
import {
  isDiscordConfigured,
  isSmtpConfigured,
  sendMonitorAlert,
  verifyDiscordConnection,
  verifySmtpConnection,
} from '../../src/lib/mail';

if (!admin.apps.length) {
  admin.initializeApp({ projectId: 'futami-yoyaku-492607' });
}
const db = admin.firestore();

import { runStaffHealthCheck } from '../../src/services/healthMonitor';
import { clearFirestore } from './helpers/clearFirestore';

describe('healthMonitor integration (emulator)', () => {
  beforeEach(async () => {
    jest.clearAllMocks();
    (isSmtpConfigured as jest.Mock).mockReturnValue(true);
    (isDiscordConfigured as jest.Mock).mockReturnValue(true);
    (verifyDiscordConnection as jest.Mock).mockResolvedValue(undefined);
    (verifySmtpConnection as jest.Mock).mockResolvedValue(undefined);
    (sendMonitorAlert as jest.Mock).mockResolvedValue(undefined);
    process.env.SAUNA_NOTIFY_EMAILS = 'sauna-a@example.com,sauna-b@example.com';
    await clearFirestore(db);
  });
  afterAll(() => { delete process.env.SAUNA_NOTIFY_EMAILS; });

  it('config/business_calendar が無い時は INFO ログ + 通知（中身検証）', async () => {
    // 直接の return は void だが、console.log が出力されることを確認
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => { /* noop */ });
    await runStaffHealthCheck(db);
    const auditCalls = logSpy.mock.calls.filter(c => typeof c[0] === 'string' && c[0].includes('monitor.staff_health'));
    expect(auditCalls.length).toBeGreaterThanOrEqual(1);
    const entry = JSON.parse(auditCalls[0][0]);
    expect(entry.action).toBe('monitor.staff_health');
    expect(entry.checks).toBeDefined();
    // business_calendar が無いので false
    expect(entry.checks.firestore_business_calendar).toBe(false);
    // reservations / tennis_slots は空でも true（クエリ自体は通る）
    expect(entry.checks.firestore_reservations).toBe(true);
    expect(entry.checks.firestore_tennis_slots).toBe(true);
    expect(sendMonitorAlert).toHaveBeenCalledWith(
      expect.any(String),
      expect.any(String),
      { useSmtp: true },
    );
    logSpy.mockRestore();
  }, 15000);

  it('SMTP verify失敗時はSMTPを再試行せずDiscord経路だけで通知', async () => {
    (verifySmtpConnection as jest.Mock).mockRejectedValue(new Error('smtp auth failed'));
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => { /* noop */ });
    await runStaffHealthCheck(db);
    expect(sendMonitorAlert).toHaveBeenCalledWith(
      expect.any(String),
      expect.stringContaining('SMTP verify 失敗'),
      { useSmtp: false },
    );
    logSpy.mockRestore();
  }, 15000);

  it('Discord webhook到達確認失敗はSMTP経路で通知内容に載せる', async () => {
    (verifyDiscordConnection as jest.Mock).mockRejectedValue(new Error('discord_verify_http_404'));
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => { /* noop */ });
    await runStaffHealthCheck(db);
    expect(sendMonitorAlert).toHaveBeenCalledWith(
      expect.any(String),
      expect.stringContaining('Discord webhook 到達確認失敗'),
      { useSmtp: true },
    );
    logSpy.mockRestore();
  }, 15000);

  it('config/business_calendar をセットすると ok', async () => {
    await db.doc('config/business_calendar').set({
      defaultClosedDays: [2],
      forceOpen: [],
      forceClosed: [],
    });
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => { /* noop */ });
    await runStaffHealthCheck(db);
    const auditCalls = logSpy.mock.calls.filter(c => typeof c[0] === 'string' && c[0].includes('monitor.staff_health'));
    const entry = JSON.parse(auditCalls[0][0]);
    expect(entry.checks.firestore_business_calendar).toBe(true);
    logSpy.mockRestore();
  }, 15000);

  it('★祝日の表の期限のお知らせは、画面とサーバの両方を直すよう書く', async () => {
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => { /* noop */ });
    // Date だけを進める（タイマーを止めると Firestore の通信が固まる）
    jest.useFakeTimers({
      now: new Date('2027-10-01T09:00:00+09:00'),
      doNotFake: [
        'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval',
        'setImmediate', 'clearImmediate', 'nextTick', 'queueMicrotask', 'performance', 'hrtime',
      ],
    });
    try {
      await runStaffHealthCheck(db);
    } finally {
      jest.useRealTimers();
      logSpy.mockRestore();
    }
    const line = (sendMonitorAlert as jest.Mock).mock.calls[0][1].split('\n').find((l: string) => l.includes('祝日'));
    for (const word of ['index.html', 'functions/src/constants.ts', 'HOLIDAY_TABLE_END', 'HOLIDAY_WARN_FROM', 'デプロイ']) {
      expect(line).toContain(word);
    }
  }, 15000);

  it('★サウナ担当の通知先が0件なら知らせる。設定があれば黙り、宛先はどこにも出さない', async () => {
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => { /* noop */ });
    const alertBody = () => (sendMonitorAlert as jest.Mock).mock.calls.map(c => c[1]).join('\n');
    const checksOf = () => logSpy.mock.calls.map(c => c[0])
      .filter(l => typeof l === 'string' && l.includes('monitor.staff_health')).map(l => JSON.parse(l)).pop();

    await runStaffHealthCheck(db);
    expect(checksOf().checks.sauna_notify_recipients).toBe(true);
    expect(alertBody()).not.toContain('SAUNA_NOTIFY_EMAILS');
    expect(alertBody() + JSON.stringify(logSpy.mock.calls)).not.toContain('sauna-a@example.com');

    for (const value of [undefined, '', ' , ']) {
      (sendMonitorAlert as jest.Mock).mockClear();
      if (value === undefined) delete process.env.SAUNA_NOTIFY_EMAILS;
      else process.env.SAUNA_NOTIFY_EMAILS = value;
      await runStaffHealthCheck(db);
      expect(checksOf().checks.sauna_notify_recipients).toBe(false);
      expect(alertBody()).toContain('SAUNA_NOTIFY_EMAILS が 0件');
    }
    logSpy.mockRestore();
  }, 15000);
});

afterAll(async () => {
  await admin.app().delete();
});
