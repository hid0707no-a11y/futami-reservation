// hooks/pre-commit・commit-msg の実走（2026-12-23）
//
// このリポジトリは public で、commit した中身はそのまま公開される。フックは「書いてある」だけでは
// 効いているか分からない（日本語名の CSV が黙って素通りしていた）ので、空のリポジトリで本当に走らせる。
// 値はどれも架空。検査に自分が掛からないよう、文字列はここで組み立てる。

import { spawn, spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const HOOKS_DIR = path.resolve(__dirname, '../../hooks');
const FAKE_TOKEN = 'ghp_' + 'a1B2'.repeat(9);
const FAKE_PRIVATE_KEY = '-----BEGIN ' + 'PRIVATE KEY-----';
const FAKE_GMAIL = 'fake.person@' + 'gmail.com';
const FAKE_PHONE = ['090', '9876', '5432'];

jest.setTimeout(30_000);   // git と node を何度も起動するので、混んだ CI では既定の5秒を超え得る

let repo: string;
// git のフックの中から jest を動かしても、外側のリポジトリを触らないように GIT_* を落とす
const cleanEnv = Object.fromEntries(
  Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_'))) as NodeJS.ProcessEnv;

function run(cmd: string, args: string[]) {
  const r = spawnSync(cmd, args, { cwd: repo, env: cleanEnv, encoding: 'utf8' });
  return { code: r.status, out: `${r.stdout}${r.stderr}` };
}

/** ファイルを1つステージしてフックを走らせ、元に戻す。 */
function preCommit(file: string, body: string | Buffer, afterStage?: () => void) {
  const full = path.join(repo, file);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  const original = fs.existsSync(full) ? fs.readFileSync(full) : null;
  fs.writeFileSync(full, body);
  run('git', ['add', '-A']);
  if (afterStage) afterStage();
  const result = run('/bin/sh', ['hooks/pre-commit']);
  run('git', ['reset', '-q']);
  if (original) fs.writeFileSync(full, original);
  else if (fs.existsSync(full)) fs.unlinkSync(full);
  return result;
}

beforeAll(() => {
  repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'futami-hooks-')));
  fs.cpSync(HOOKS_DIR, path.join(repo, 'hooks'), { recursive: true });
  run('git', ['init', '-q']);
  run('git', ['add', '-A']);
  const first = run('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.com',
    '-c', 'core.hooksPath=/dev/null', 'commit', '-q', '-m', 'first']);
  if (first.code !== 0) throw new Error(first.out);
});
afterAll(() => { fs.rmSync(repo, { recursive: true, force: true }); });

describe('pre-commit', () => {
  it.each([
    ['お客様の Gmail', 'docs/list.csv', FAKE_GMAIL],
    ['日本語のファイル名', 'docs/予約一覧.csv', FAKE_PHONE.join('-')],
    ['空白入りのファイル名', 'docs/my list.csv', FAKE_PHONE.join('-')],
    ['空白区切りの電話', 'docs/list.csv', FAKE_PHONE.join(' ')],
    ['全角空白区切りの電話', 'docs/list.csv', FAKE_PHONE.join('\u3000')],
    ['固定電話（区切りなし）', 'docs/list.csv', '氏名,' + '089986' + '1234,メモ'],
    ['国番号つき', 'docs/list.csv', '+81' + FAKE_PHONE.join('').slice(1)],
    ['カレンダーの書き出し(.ics)', 'docs/basic.ics', 'DESCRIPTION:' + FAKE_PHONE.join('-')],
  ])('個人情報を止める：%s', (_name, file, body) => {
    const r = preCommit(file, body + '\n');
    expect(r.code).toBe(1);
    expect(r.out).toContain('個人情報らしき文字列');
    expect(r.out).not.toContain(body);
  });

  it('Shift_JIS の CSV（Excel の既定）でも止まる', () => {
    const body = Buffer.concat([Buffer.from([0x8e, 0x52, 0x93, 0x63]), Buffer.from(`,${FAKE_PHONE.join('-')}\n`)]);
    expect(preCommit('docs/list.csv', body).code).toBe(1);
  });

  it.each([
    ['GitHub のトークン', 'functions/src/lib/x.ts', `const a = '${FAKE_TOKEN}';`],
    ['Google の秘密鍵', 'docs/sa.json', `{"private_key":"${FAKE_PRIVATE_KEY}"}`],
    ['OAuth の秘密', 'docs/x.md', 'GOCSPX-' + 'Ab1_'.repeat(7)],
    ['API キー', 'docs/x.md', 'AIza' + 'Xy9-_'.repeat(7)],
    ['Discord の webhook', 'docs/x.md', 'https://discord.com/api/webhooks/1234567890/' + 'abCD_-'.repeat(11)],
  ])('秘密を止める：%s', (_name, file, body) => {
    const r = preCommit(file, body + '\n');
    expect(r.code).toBe(1);
    expect(r.out).toContain('possible credential leak');
  });

  it('★ステージした後に手元だけ消しても止まる（commit されるのはステージした中身）', () => {
    const file = path.join(repo, 'docs/x.md');
    expect(preCommit('docs/x.md', FAKE_TOKEN + '\n', () => fs.writeFileSync(file, 'clean\n')).code).toBe(1);
    expect(preCommit('docs/x.md', FAKE_TOKEN + '\n', () => fs.unlinkSync(file)).code).toBe(1);
  });

  it('★ほかのコミットやテストが同時に走っていても、黙って素通りしない', async () => {
    const file = path.join(repo, 'docs/list.csv');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, FAKE_PHONE.join('-') + '\n');
    run('git', ['add', '-A']);
    const codes = await Promise.all(Array.from({ length: 12 }, () => new Promise<number | null>(done => {
      spawn('/bin/sh', ['hooks/pre-commit'], { cwd: repo, env: cleanEnv, stdio: 'ignore' }).on('close', done);
    })));
    run('git', ['reset', '-q']);
    fs.unlinkSync(file);
    expect(codes).toEqual(Array(12).fill(1));
  });

  it.each([['空', ''], ['壊れた式', '('.repeat(3)]])('検査の式が%sの時は、通さずに止める', (_name, rules) => {
    for (const name of ['secret_patterns.txt', 'pii_patterns.txt']) {
      const list = path.join(repo, 'hooks', name);
      const kept = fs.readFileSync(list);
      const r = preCommit('docs/x.md', 'ふつうの文章\n', () => fs.writeFileSync(list, rules + '\n'));
      fs.writeFileSync(list, kept);
      expect(r.code).toBe(1);
      expect(r.out).toContain(`${name} の式が空か壊れています`);
    }
  });

  it('構文の壊れた js を止める', () => {
    expect(preCommit('assets/js/x.js', 'function ( {\n').code).toBe(1);
  });

  it.each([
    ['ふつうの文章（日本語名）', 'docs/お知らせ.md', '本日は休館日です'],
    ['公園の代表番号', 'docs/x.html', '<a href="tel:0899861559">089-986-1559</a>'],
    ['許可済みのダミー', 'docs/x.md', '090-1234-5678 a@example.com'],
    ['公開用の Firebase apiKey', 'assets/js/x.js', 'var k = "AIzaSyDS4b-ukVqd1iiMo7DeRIB2tzKwrt-or10";'],
    ['電話ではない数字の並び', 'docs/x.md', '20270109123456 1703300000 00899861234567'],
  ])('問題の無いものは通す：%s', (_name, file, body) => {
    expect(preCommit(file, body + '\n')).toEqual({ code: 0, out: '' });
  });

  it('許可リストには、1件の完全一致だけ足せる（ドメインごとは止める）', () => {
    const allow = fs.readFileSync(path.join(HOOKS_DIR, 'pii_allowlist.txt'), 'utf8');
    const add = (line: string) => preCommit('hooks/pii_allowlist.txt', allow.trimEnd() + '\n' + line + '\n').code;
    expect(add('@yahoo\\.co\\.jp')).toBe(1);
    expect(add('^.*@yahoo\\.co\\.jp$')).toBe(1);
    expect(add('^one\\.person@example\\.net$')).toBe(0);
  });
});

describe('commit-msg', () => {
  const commitMsg = (message: string) => {
    fs.writeFileSync(path.join(repo, '.git/TEST_MSG'), message);
    return run('/bin/sh', ['hooks/commit-msg', '.git/TEST_MSG']).code;
  };

  it('許可リストを変えるコミットは [pii-allow] が要る。変えなければ要らない', () => {
    expect(commitMsg('docs')).toBe(0);
    fs.appendFileSync(path.join(repo, 'hooks/pii_allowlist.txt'), '# memo\n');
    run('git', ['add', '-A']);
    expect(commitMsg('allow')).toBe(1);
    expect(commitMsg('allow [pii-allow]')).toBe(0);
  });
});
