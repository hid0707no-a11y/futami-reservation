// ふたみ予約システム スタッフ画面 共通認証ブートストラップ
//
// 2026-05-05 新設（/gfu Phase B-2）。
// staff.html / staff2.html / staff_tennis.html に重複していた Firebase auth init・onAuthStateChanged・
// getAuthHeader・doLogin/doLogout・API_BASE を1ファイルに集約する。
//
// 使い方（HTML側）：
//   <script src="https://www.gstatic.com/firebasejs/10.12.0/firebase-app-compat.js"></script>
//   <script src="https://www.gstatic.com/firebasejs/10.12.0/firebase-auth-compat.js"></script>
//   <script src="assets/js/auth-bootstrap.js" data-load-fn="loadData"></script>
//
// ログイン成功時に呼び出す関数名を data-load-fn 属性で指定（HTMLファイルごとに違う・後方の <script> で定義される）。
//
// 公開：window._fbAuth / window._fbUser / window.API_BASE / window.getAuthHeader / window.staffFetch /
//       window.isLoginExpired / window.doLogin / window.doLogout
//
// ★Firebase apiKey はクライアント公開前提の値（漏洩リスクなし）。Firestore rules deny-all で書込みは Functions 経由のみ。

// 自身の <script> タグから設定を読み取る（onAuthStateChanged コールバックでは取得できないので同期で確保）
var _AUTH_BOOTSTRAP_SCRIPT = document.currentScript;
var _AUTH_BOOTSTRAP_LOAD_FN = _AUTH_BOOTSTRAP_SCRIPT ? _AUTH_BOOTSTRAP_SCRIPT.getAttribute('data-load-fn') : null;

var _fbAuth = null;
var _fbUser = null;
var API_BASE = 'https://asia-northeast1-futami-yoyaku-492607.cloudfunctions.net';

// 共通エスケープ（2026-07-19 セキュリティバッチで staff 3画面のローカル実装を集約）。
// 旧実装（textNode 経由）は引用符を素通しし、href="tel:..." 等の属性文脈で
// " onclick=... による属性脱出XSSが成立していた。テキスト・属性の両文脈で安全な5文字エスケープに統一。
// ⚠️ インライン onclick の JS 文字列へ顧客データを渡すのは引き続き禁止
// （エンティティは属性デコード後に JS 解釈されるため防げない）。ハンドラには id だけ渡すこと。
function escapeHtml(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// ログイン画面は消さずに隠すだけにする。要素を取り除くと、ログインが切れた時に出し直せない（2026-12-23）。
function _showLogin(message) {
  var ov = document.getElementById('login-overlay');
  if (ov) ov.style.display = 'flex';
  var err = document.getElementById('login-error');
  if (err) err.textContent = message || '';
}

function _afterLogin(user) {
  _fbUser = user;
  var ov = document.getElementById('login-overlay');
  if (ov) ov.style.display = 'none';
  // 要素を残すので、入力したパスワードがページに残らないように消す
  var pass = document.getElementById('login-pass');
  if (pass) pass.value = '';
  var err = document.getElementById('login-error');
  if (err) err.textContent = '';
  if (!_AUTH_BOOTSTRAP_LOAD_FN) return;
  var tryCount = 0;
  (function tryLoad() {
    var fn = window[_AUTH_BOOTSTRAP_LOAD_FN];
    if (typeof fn === 'function') {
      fn();
    } else if (++tryCount < 50) {
      setTimeout(tryLoad, 100);
    }
  })();
}

// ログイン画面を出し直し、呼び出し元へ投げるエラーを返す。通信エラーと見分けるための印つき。
// ★_fbUser も空にする＝残すと画面の定期更新が 401 を繰り返し、ログインに失敗した理由を毎回この文で上書きする。
//   入り直せば _afterLogin が入れ直す。
function _loginExpired() {
  _fbUser = null;
  _showLogin('ログインが切れています。もう一度ログインしてください');
  var e = new Error('login expired');
  e.code = 'login_expired';
  return e;
}
function isLoginExpired(e) {
  return !!e && e.code === 'login_expired';
}

// ★ログイン情報が無ければ、空のヘッダーを返さずに止める。無しで送ると、サーバは
//   「お客様の予約」として受け付けてしまう（職員の予約追加・予約画面の職員モード）。
async function getAuthHeader() {
  if (!_fbUser) throw _loginExpired();
  var token;
  try {
    token = await _fbUser.getIdToken();
  } catch (e) {
    // 電波が無いだけならログインは生きている
    if (e && e.code === 'auth/network-request-failed') throw e;
    throw _loginExpired();
  }
  return { 'Authorization': 'Bearer ' + token };
}

// 職員用の API を呼ぶ。path は '/listReservations?…' の形。
// ★ログイン切れとして扱うのは 401 だけ。429（混雑）や 500 まで含めると誤案内になる。
async function staffFetch(path, init) {
  var opts = Object.assign({}, init);
  opts.headers = Object.assign({}, opts.headers, await getAuthHeader());
  var res = await fetch(API_BASE + path, opts);
  if (res.status === 401) throw _loginExpired();
  return res;
}

// ログインできなかった理由。電波や回数の制限まで「パスワードが違う」と出すと、直しようのない所を疑わせる。
function _loginErrorText(code) {
  if (code === 'auth/network-request-failed') return 'ログインできませんでした。通信を確認して、もう一度お試しください';
  if (code === 'auth/too-many-requests') return 'ログインの失敗が続いたため、一時的に止まっています。しばらく待ってからお試しください';
  return 'ログイン失敗: メールアドレスまたはパスワードが正しくありません';
}

function doLogin() {
  var email = document.getElementById('login-email').value;
  var pass = document.getElementById('login-pass').value;
  var err = document.getElementById('login-error');
  _fbAuth.signInWithEmailAndPassword(email, pass).then(function() {
    // 同じ人が入り直した時は onAuthStateChanged が鳴らないので、ここでも閉じる
    var ov = document.getElementById('login-overlay');
    if (ov && ov.style.display !== 'none' && _fbAuth.currentUser) _afterLogin(_fbAuth.currentUser);
  }).catch(function(e) {
    err.textContent = _loginErrorText(e && e.code);
  });
}

function doLogout() {
  _fbAuth.signOut().then(function() { location.reload(); });
}

// Firebase の部品（gstatic.com）を読めないと、ログイン画面も出ず理由も分からないので、画面全体に出す。
function _showAuthLoadError() {
  var box = document.createElement('div');
  box.style.cssText = 'position:fixed;top:0;left:0;width:100%;height:100%;background:#fff;color:#111827;z-index:100000;'
    + 'display:flex;flex-direction:column;align-items:center;justify-content:center;gap:16px;padding:24px;'
    + 'text-align:center;font-size:16px;font-weight:700;line-height:1.8;box-sizing:border-box;';
  box.textContent = 'ログインの部品を読み込めませんでした。通信を確認して、この画面を開き直してください。';
  var btn = document.createElement('button');
  btn.textContent = '開き直す';
  btn.style.cssText = 'padding:12px 24px;border:1px solid #6b7280;border-radius:8px;background:#fff;color:#111827;font-size:16px;font-weight:700;cursor:pointer;';
  btn.onclick = function() { location.reload(); };
  box.appendChild(btn);
  document.body.appendChild(box);
}

if (typeof firebase !== 'undefined' && typeof firebase.auth === 'function') {
  firebase.initializeApp({
    apiKey: "AIzaSyDS4b-ukVqd1iiMo7DeRIB2tzKwrt-or10",
    authDomain: "futami-yoyaku-492607.firebaseapp.com",
    projectId: "futami-yoyaku-492607"
  });
  _fbAuth = firebase.auth();
  // ★見張りは本文を読み終えてから始める。「未ログイン」の知らせがログイン欄より先に届くと、
  //   出す相手がまだ無く、「予約を読み込んでいます…」のまま入れなくなる（回線が遅い初回に起きる）。
  var _watchAuth = function() {
    _fbAuth.onAuthStateChanged(function(user) {
      if (user) { _afterLogin(user); return; }
      _fbUser = null;
      // ログイン切れの案内を出した直後なら、その文を消さない
      var err = document.getElementById('login-error');
      _showLogin(err ? err.textContent : '');
    });
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', _watchAuth);
  else _watchAuth();
} else if (document.body) {
  _showAuthLoadError();
} else {
  document.addEventListener('DOMContentLoaded', _showAuthLoadError); // この JS は head で読まれる
}
