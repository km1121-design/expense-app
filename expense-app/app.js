"use strict";

/* =========================================================================
 * 経費申請アプリ
 *
 * 機能は「レシートのAI読み取り → 申請 → スプレッドシートへ蓄積」と
 * 「月ごとの一覧（申請者は自分の分、管理者は全体）」、管理者向けの
 * 「アカウント・事業部の管理」だけ。承認フローはなく、申請はそのまま計上される。
 *
 * 設定（WebアプリURL）とログイン状態は localStorage に置く。
 * ========================================================================= */

const CONFIG_KEY = "expense-app:config";
const SESSION_KEY = "expense-app:session";
// 利用コードを端末に覚えておく。ログインが切れても自動で入り直す（毎回入力しない）。
// 「ログアウト」で消す。コードが違う（再発行された）と分かったときも消す。
const CODE_KEY = "expense-app:code";
const CACHE_KEY = "expense-lite:months"; // 一覧キャッシュ（月ごと）。旧名のまま（変えると一度キャッシュが消える）

const CATEGORIES = ["交通費", "交際費", "会議費", "消耗品費", "通信費", "宿泊費", "水道光熱費", "システム利用料", "その他"];
const PAY_ADVANCE = "立替"; // スタッフが払い、本人へ精算する（スタッフの申請は常にこれ）
const PAY_COMPANY = "会社払い"; // 会社のカード・引き落とし（管理者だけが付けられる）
const GROUP_KEYS = { month: "月", department: "事業部", applicant: "申請者", category: "費目" };

const state = {
  endpoint: "",
  session: null, // { token, user: { username, displayName, role, department } }
  departments: [],
  months: {}, // 月ごとの一覧。キーは "2026-11"、全期間は "all"
  loadGen: 0, // 月の切り替えの世代番号（遅れて届いた古い応答で上書きしないため）
  failedKey: "", // 取得に失敗した月（キャッシュが無いときの表示用）
  image: null, // { base64, mime } 申請時にドライブへ保存する画像
  analyzing: 0, // 解析の世代番号（古い解析結果で上書きしないため）
  loginMode: "code", // "code" = 利用コード / "password" = IDとパスワード（管理者用）/ "setup" = 最初の管理者の作成
  users: [], // アカウント画面の利用者一覧（管理者のみ）
  editing: "", // 事業部を編集中の利用者（username）
  filters: { depts: new Set(), people: new Set(), cats: new Set(), pays: new Set(), marks: new Set() }, // 絞り込み（事業部名・申請者ID・費目・支払区分・要確認の印。空 = 絞らない）
  recurring: null, // 定期経費（管理者のみ。アカウント画面を開いたときに読む）
  recurringEdit: "", // 編集中の定期経費の登録ID
  reading: false, // AIが読み取り中（申請ボタンを止める）
  split: null, // 光熱費を等分したときの、割る前の内容（元に戻すため）
  templates: [], // よく使う申請（自分の分。起動時に bootstrap で受け取る）
  quickEdit: false, // よく使う申請の編集中（✕で消せる）
  mode: "", // 入力の始め方: "photo" / "manual" / "template"
  datesMode: false, // 日付を複数選んでまとめて申請する
  dates: new Set(), // 選んだ日付（yyyy-MM-dd）
  calMonth: "", // カレンダーに出している月（yyyy-MM）
  sending: false, // 申請を送信中
  pending: null, // 送信中（または失敗した）申請のID。同じ内容の送り直しでは同じIDを使う
  narrowSig: "", // 絞り込みの選択肢を作り直す必要があるかの判定用
};

const $ = (s) => document.querySelector(s);
const yen = (n) => "¥" + Number(n || 0).toLocaleString("ja-JP");
const esc = (s) =>
  String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const isAdmin = () => !!(state.session && state.session.user && state.session.user.role === "admin");
const isRejected = (r) => r.status === "rejected";

function today() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/* ---------- 保存 ---------- */
function readJson(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : fallback;
  } catch {
    return fallback;
  }
}
function writeJson(key, value) {
  try {
    if (value == null) localStorage.removeItem(key);
    else localStorage.setItem(key, JSON.stringify(value));
  } catch {
    /* 容量超過などは無視（キャッシュなので失っても困らない） */
  }
}

/* ---------- 通信 ---------- */
class AuthError extends Error {}

/** Apps Script はエラー時にHTMLを返すことがあるので、読める日本語にする */
async function readJsonResponse(res) {
  const text = await res.text();
  try {
    return JSON.parse(text);
  } catch {
    if (/accounts\.google\.com|ServiceLogin/i.test(text.slice(0, 400))) {
      throw new Error("Googleのログイン画面が返されました。デプロイの公開範囲を『全員』にしてください");
    }
    throw new Error(`サーバーの応答を読み取れませんでした（HTTP ${res.status}）。URLが /exec か確認してください`);
  }
}

/** CORS のプリフライトを避けるため text/plain で送る（application/json にしないこと） */
async function api(payload) {
  const body = { ...payload };
  if (state.session && body.token === undefined) body.token = state.session.token;
  const res = await fetch(state.endpoint, {
    method: "POST",
    headers: { "Content-Type": "text/plain;charset=utf-8" },
    body: JSON.stringify(body),
  });
  const data = await readJsonResponse(res);
  if (!data.ok) {
    if (String(data.error).includes("unauthorized")) throw new AuthError("unauthorized");
    throw new Error(data.error || "エラーが発生しました");
  }
  // サーバーが新しいトークンを返したとき（有効期間の更新・自分のコードの再発行）は差し替える
  if (data.token && state.session && RENEW_ACTIONS.includes(body.action)) {
    state.session.token = data.token;
    writeJson(SESSION_KEY, state.session);
  }
  return data;
}
const RENEW_ACTIONS = ["bootstrap", "issueAccessCode", "upsertUser"];

function normalize(r) {
  return {
    id: String(r.id || ""),
    date: String(r.date || "").slice(0, 10),
    applicant: String(r.applicant || ""),
    applicantId: String(r.applicantId || ""),
    department: String(r.department || ""),
    category: String(r.category || ""),
    vendor: String(r.vendor || ""),
    description: String(r.description || ""),
    amount: Number(r.amount) || 0,
    status: String(r.status || ""),
    imageUrl: String(r.imageUrl || ""),
    imageFileId: String(r.imageFileId || ""),
    month: String(r.date || "").slice(0, 7), // 「月ごと」の並べ替え用
    createdAt: String(r.createdAt || ""),
    payment: r.payment === PAY_COMPANY ? PAY_COMPANY : PAY_ADVANCE, // 空（古い行）は立替
    recurringId: String(r.recurringId || ""),
    estimated: !!r.estimated, // ドル払いなど、目安の金額で計上したもの
  };
}

/* ---------- 領収書の画像 ---------- */
/** ドライブのファイルID。行に無ければ、領収書URL（…/d/<ID>/view）から取る */
const fileIdOf = (r) => r.imageFileId || ((r.imageUrl.match(/\/d\/([^/?#]+)/) || [])[1] || "");
/**
 * ドライブが作る縮小画像。「リンクを知っている人は閲覧可」にしてあるので、ログインなしで読める
 * （共有を外すと開けなくなり、一覧では 🧾 に置き換わる）。
 */
const thumbUrl = (id, width) => "https://drive.google.com/thumbnail?id=" + encodeURIComponent(id) + "&sz=w" + width;

/* ---------- 月ごとの一覧 ---------- */
const monthKey = () => $("#month").value || "all";
const inMonth = (r, key) => key === "all" || r.date.startsWith(key);

/** 端末に残すのは直近3か月だけ（全期間は残さない） */
function persistMonths() {
  if (!state.session) return;
  const months = {};
  Object.keys(state.months)
    .filter((k) => k !== "all")
    .sort()
    .reverse()
    .slice(0, 3)
    .forEach((k) => (months[k] = state.months[k]));
  writeJson(CACHE_KEY, { user: state.session.user.username, months });
}

/** 古いバックエンドは月を絞らず全期間を返すので、受け取ったあとで手元でも絞る */
function setMonth(key, records) {
  state.months[key] = records.map(normalize).filter((r) => inMonth(r, key));
}

async function fetchMonth(key) {
  const month = key === "all" ? "" : key;
  let data;
  try {
    data = await api({ action: "list", month });
  } catch (err) {
    // 月ごとの取得に未対応の古いバックエンドでは、起動用の取得で代用する
    if (!/unknown action/i.test(err.message)) throw err;
    data = await api({ action: "bootstrap", month });
  }
  setMonth(key, data.records || []);
}

/** 月を切り替えたとき。キャッシュがあれば先に描き、そのあと最新を取りに行く */
async function loadMonth() {
  const key = monthKey();
  const gen = ++state.loadGen;
  state.failedKey = "";
  render();
  try {
    await fetchMonth(key);
    persistMonths();
    if (gen === state.loadGen) render();
  } catch (err) {
    if (err instanceof AuthError) return showLogin("ログインの有効期限が切れました");
    if (gen !== state.loadGen) return;
    if (!state.months[key]) state.failedKey = key;
    render();
    toast("一覧を取得できませんでした: " + err.message);
  }
}

/** 申請したものを、載るべき月のキャッシュへ加える（一覧を取り直さない） */
function addToMonths(rec) {
  Object.keys(state.months).forEach((k) => {
    if (inMonth(rec, k)) state.months[k] = [rec, ...state.months[k].filter((x) => x.id !== rec.id)];
  });
}

/* ---------- ホーム画面のアプリとして使う ---------- */
/** ホーム画面のアイコンから、全画面で開いているか */
const isStandalone = () =>
  navigator.standalone === true || !!(window.matchMedia && window.matchMedia("(display-mode: standalone)").matches);
// iPad は Mac と名乗るので、タッチの有無で見分ける
const isIos = () => /iPhone|iPad|iPod/.test(navigator.userAgent) || (/Mac/.test(navigator.userAgent) && navigator.maxTouchPoints > 1);
const INSTALL_HIDE_KEY = "expense-app:installHidden";
let installPrompt = null; // Android の Chrome が渡してくる「インストール」の呼び出し口

function renderInstall() {
  const phone = isIos() || /Android/.test(navigator.userAgent);
  $("#installBar").hidden = !phone || isStandalone() || !!readJson(INSTALL_HIDE_KEY, false);
}

async function openInstall() {
  if (installPrompt) {
    const p = installPrompt;
    installPrompt = null; // 1回しか使えない
    p.prompt();
    return;
  }
  // Android はブラウザと記憶が共通なので、ログイン情報のコピーは要らない
  $("#insIos").hidden = $("#insNote").hidden = !isIos();
  $("#insAndroid").hidden = isIos();
  $("#insMsg").textContent = "";
  $("#installDlg").showModal();
}

/** この端末のログイン情報（案内文のリンクと同じ形）。IDとパスワードで入った人は接続先だけになる */
function loginLink(code) {
  return (
    location.origin + location.pathname + "#api=" + encodeURIComponent(state.endpoint) + (code ? "&code=" + encodeURIComponent(code) : "")
  );
}

async function onInstallCopy() {
  try {
    await navigator.clipboard.writeText(loginLink(savedCode()));
    $("#insMsg").textContent = savedCode() ? "✓ コピーしました" : "✓ 接続先をコピーしました。アプリではIDとパスワードで入ってください";
  } catch {
    $("#installDlg").close();
    prompt("この内容をコピーしてください", loginLink(savedCode()));
  }
}

/** 案内文（またはリンクだけ）から、接続先と利用コードを取り出す */
function parseInvite(text) {
  const m = String(text || "").match(/#(\S*(?:api|code)=\S+)/);
  if (!m) return null;
  const q = new URLSearchParams(m[1]);
  const api = q.get("api") || "";
  return /^https:\/\//.test(api) ? { api, code: q.get("code") || "" } : null;
}

// アプリとして開くと再読み込みの手段が無く、何日も前の画面のまま残る。
// しばらく離れてから戻ったとき、入力の途中でなければ開き直す（新しい版と最新の一覧になる）
const STALE_MS = 30 * 60 * 1000;
let hiddenAt = 0;
function onVisibility() {
  if (document.hidden) return void (hiddenAt = Date.now());
  const away = hiddenAt ? Date.now() - hiddenAt : 0;
  hiddenAt = 0;
  if (!isStandalone() || away < STALE_MS || !state.session || $("#appView").hidden) return;
  const busy =
    state.sending || !$("#applyFields").hidden || document.querySelector("dialog[open]") ||
    ["#issued", "#addUserForm", "#recForm"].some((s) => !$(s).hidden) || state.editing || $("#deptName").value;
  if (!busy) location.reload();
}

/* ---------- 画面の切り替え ---------- */
function toast(msg) {
  const t = $("#toast");
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => (t.hidden = true), 3000);
}

function showLogin(message) {
  $("#appView").hidden = true;
  $("#userBox").hidden = true;
  $("#loginView").hidden = false;
  // URLが未設定のとき、または失敗したとき（URL違いの可能性）は接続先も直せるようにする
  const byInvite = state.loginMode === "invite";
  $("#endpointRow").hidden = byInvite || (!!state.endpoint && !message);
  $("#endpoint").value = state.endpoint;
  $("#endpoint").required = !byInvite;
  $("#inviteRow").hidden = !byInvite;
  $("#inviteText").required = byInvite;
  $("#inviteModeBtn").hidden = state.loginMode === "setup";
  $("#inviteModeBtn").textContent = byInvite ? "利用コードを手で入力する" : "案内文を貼り付けてログイン";
  const mode = state.loginMode;
  const byCode = mode === "code";
  const setup = mode === "setup"; // まだ管理者がいない（初回）
  $("#codeRow").hidden = !byCode;
  $("#pwRows").hidden = byCode || byInvite;
  $("#nameRow").hidden = !setup;
  $("#loginCode").required = byCode;
  $("#loginId").required = $("#loginPw").required = !byCode && !byInvite;
  $("#setupName").required = setup;
  $("#loginTitle").textContent = setup ? "最初の管理者を作る" : "ログイン";
  $("#loginSubmit").textContent = setup ? "管理者を作成" : "ログイン";
  $("#loginModeBtn").hidden = setup || byInvite;
  $("#loginModeBtn").textContent = byCode ? "IDとパスワードでログイン（管理者）" : "利用コードでログイン";
  $("#loginErr").textContent = message || "";
  const saved = savedCode();
  if (byCode && saved && !$("#loginCode").value) $("#loginCode").value = saved;
  // ログインが切れただけなら、覚えている利用コードで自動で入り直す（1回だけ）
  if (byCode && saved && /有効期限/.test(message || "") && !state.autoLogin) {
    state.autoLogin = true;
    $("#loginErr").textContent = "ログインし直しています…";
    login().finally(() => (state.autoLogin = false));
  }
}

function showApp() {
  const u = state.session.user;
  $("#loginView").hidden = true;
  $("#appView").hidden = false;
  $("#userBox").hidden = false;
  $("#userName").textContent = `${u.displayName}${isAdmin() ? "（管理者）" : ""}`;
  $("#accountsTab").hidden = !isAdmin();
  document.body.classList.toggle("is-admin", isAdmin()); // PCの表に申請者の列を出すか
  if (!isAdmin() && !$('[data-panel="accounts"]').hidden) switchTab("apply");
  fillDepartments();
  updateSubmit();
  renderQuick();
  renderInstall();
  render();
}

function switchTab(name) {
  document.querySelectorAll(".tab").forEach((b) => b.classList.toggle("is-active", b.dataset.tab === name));
  document.body.classList.toggle("on-list", name === "list"); // PCでは一覧だけ横幅を広く使う
  window.scrollTo(0, 0);
  document.querySelectorAll("[data-panel]").forEach((p) => (p.hidden = p.dataset.panel !== name));
  if (name === "accounts") {
    loadUsers();
    loadRecurring();
  }
}

/** 利用者の事業部は複数持てる（シートには「人材,BAR」で入っている） */
function splitDepts(v) {
  return [...new Set(String(v || "").split(/[,、]/).map((d) => d.trim()).filter(Boolean))];
}

/* ---------- 申請フォームの選択肢（ボタンで選ぶ） ---------- */
/** ボタン型の選択肢を描く。押したものだけ is-on になり、値は隠し入力へ入る */
function renderChips(box, input, values, labelOf) {
  const cur = $(input).value;
  $(box).innerHTML = values
    .map(
      (v) =>
        `<button type="button" class="chip${v === cur ? " is-on" : ""}" role="radio" aria-checked="${v === cur}" data-v="${esc(v)}">${esc(labelOf ? labelOf(v) : v)}</button>`
    )
    .join("");
}
function setChip(box, input, v) {
  $(input).value = v;
  $(box)
    .querySelectorAll(".chip")
    .forEach((c) => {
      const on = c.dataset.v === v;
      c.classList.toggle("is-on", on);
      c.setAttribute("aria-checked", on);
    });
  $(box).closest(".field").classList.remove("is-missing");
}
const renderCategoryChips = () => renderChips("#catChips", "#fCategory", CATEGORIES);
const setCategory = (v) => {
  setChip("#catChips", "#fCategory", CATEGORIES.includes(v) ? v : "");
  renderSplit();
};
const lastDeptKey = () => "expense-app:lastDept:" + ((state.session && state.session.user.username) || "");

/**
 * 申請の事業部。自分に割り当てられた事業部から選ぶ（未割り当てなら全事業部から）。
 * 1つしかない人には欄を出さない（自動で入る）。複数ある人は、前回選んだものが最初から入る。
 */
function fillDepartments() {
  const mine = splitDepts(state.session && state.session.user.department);
  const list = mine.length ? mine : ["", ...state.departments];
  let initial = mine[0] || "";
  try {
    const last = localStorage.getItem(lastDeptKey());
    if (last != null && list.includes(last)) initial = last;
  } catch {
    /* 端末に保存できない環境では先頭のまま */
  }
  $("#fDept").value = initial;
  renderChips("#deptChips", "#fDept", list, (d) => d || "（未設定）");
  $("#deptField").hidden = mine.length === 1;
  // 支払区分は管理者だけが選ぶ（スタッフは常に立替なので、欄を出さない）
  $("#fPayment").value = PAY_ADVANCE;
  renderChips("#payChips", "#fPayment", [PAY_ADVANCE, PAY_COMPANY]);
  $("#payField").hidden = !isAdmin();
}

/* ---------- 光熱費の等分（住人と会社で割り、会社負担分だけを計上する） ---------- */
const SPLIT_CATEGORY = "水道光熱費";
const SPLIT_DEPT = "GoonerHouse";
const SPLIT_PEOPLE = 4; // 住人3名 + 会社。住人の人数が変わったらここを直す

function renderSplit() {
  const s = state.split;
  $("#splitBar").hidden = !s && !(isAdmin() && $("#fCategory").value === SPLIT_CATEGORY);
  $("#splitMsg").hidden = !s;
  $("#splitMsg").textContent = s ? `全体 ${yen(s.amount)} の1/${SPLIT_PEOPLE}（会社負担分）にしました` : "";
  $("#splitBtn").textContent = s ? "元に戻す" : `🏠 ${SPLIT_PEOPLE}等分して会社負担分にする`;
}

/** 事業部・支払区分をまとめて入れる。自分の割り当てに無い事業部も選べるように出す */
function setDeptAndPayment(dept, payment, extra) {
  fillDepartments();
  if (extra && !$(`#deptChips [data-v="${extra}"]`)) {
    const list = [...document.querySelectorAll("#deptChips .chip")].map((c) => c.dataset.v);
    renderChips("#deptChips", "#fDept", [...list, extra], (d) => d || "（未設定）");
    $("#deptField").hidden = false;
  }
  setChip("#deptChips", "#fDept", dept);
  setChip("#payChips", "#fPayment", payment);
}

function applySplit() {
  const amount = Math.round(Number($("#fAmount").value) || 0);
  if (amount < SPLIT_PEOPLE) {
    toast("先に、全体の金額を入れてください");
    $("#fAmount").focus();
    return;
  }
  state.split = { amount, desc: $("#fDesc").value, dept: $("#fDept").value, payment: $("#fPayment").value };
  $("#fAmount").value = Math.floor(amount / SPLIT_PEOPLE); // 住人の額は切り上げ、端数は会社側で調整する
  const note = `全体${amount.toLocaleString("ja-JP")}円の1/${SPLIT_PEOPLE}を会社負担`;
  const desc = state.split.desc.trim();
  $("#fDesc").value = desc ? desc.slice(0, $("#fDesc").maxLength - note.length - 1) + "｜" + note : note;
  const dept = state.departments.includes(SPLIT_DEPT) ? SPLIT_DEPT : state.split.dept;
  setDeptAndPayment(dept, PAY_COMPANY, dept);
  renderSplit();
  updateSubmit();
}

/** 等分する前の内容に戻す（写真を替えたとき・読み取りの結果が届いたときも、割った額が残らないように呼ぶ） */
function undoSplit() {
  const s = state.split;
  if (!s) return;
  state.split = null;
  $("#fAmount").value = s.amount;
  $("#fDesc").value = s.desc;
  setDeptAndPayment(s.dept, s.payment);
  renderSplit();
  updateSubmit();
}

/** 事業部のチェックボックス群。マスタから消えた事業部も、付いていれば外せるように出す */
function deptChecks(name, selected) {
  const all = [...state.departments, ...selected.filter((d) => !state.departments.includes(d))];
  return (
    '<div class="checkList">' +
    all
      .map(
        (d) =>
          `<label><input type="checkbox" name="${name}" value="${esc(d)}"${selected.includes(d) ? " checked" : ""} />${esc(d)}</label>`
      )
      .join("") +
    "</div>"
  );
}
const checkedValues = (root, name) =>
  [...root.querySelectorAll(`input[name="${name}"]:checked`)].map((i) => i.value);

/* ---------- 起動・同期 ---------- */
async function sync() {
  // status + ログイン中のユーザー + 一覧 を1往復で取得する
  const key = monthKey();
  const data = await api({ action: "bootstrap", month: key === "all" ? "" : key });
  if (!data.authEnabled) {
    state.session = null;
    writeJson(SESSION_KEY, null);
    state.loginMode = "setup";
    showLogin("まだ管理者がいません。最初の管理者を作成してください");
    return;
  }
  if (!data.user) {
    // ログインが切れていた（30日使わなかった・コードの再発行など）。
    // 利用コードを覚えていれば、showLogin がそのまま入り直す
    state.session = null;
    writeJson(SESSION_KEY, null);
    showLogin(savedCode() ? "ログインの有効期限が切れました" : "");
    return;
  }
  state.session.user = data.user;
  writeJson(SESSION_KEY, state.session);
  state.departments = data.departments || [];
  setMonth(key, data.records || []);
  persistMonths();
  if (Array.isArray(data.templates)) setTemplates(data.templates); // 読めなかったとき（null）は手元の分のまま
  showApp();
}

async function start() {
  state.endpoint = (readJson(CONFIG_KEY, {}) || {}).endpoint || "";
  state.session = readJson(SESSION_KEY, null);
  renderCategoryChips();
  $("#fDate").value = today();
  // PCでは集計の内訳を最初から開いておく（スマホでは合計だけ見せて、内訳は畳む）
  state.wideScreen = window.matchMedia && window.matchMedia("(min-width: 1100px)").matches;
  $("#month").value = today().slice(0, 7);

  // 案内リンク（…/#api=<URL>&code=<利用コード>）から開いたとき。
  // URLの # 以降はサーバーへ送られない。履歴に残さないよう読んだらすぐ消す。
  const invite = new URLSearchParams(location.hash.slice(1));
  if (invite.get("api") || invite.get("code")) {
    history.replaceState(null, "", location.pathname + location.search);
    if (invite.get("api")) {
      state.endpoint = invite.get("api");
      writeJson(CONFIG_KEY, { ...(readJson(CONFIG_KEY, {}) || {}), endpoint: state.endpoint });
    }
    if (invite.get("code") && state.endpoint) {
      // 別の人のログインが残っていても、案内されたコードで入り直す
      state.session = null;
      writeJson(SESSION_KEY, null);
      writeJson(CACHE_KEY, null);
      state.loginMode = "code";
      showLogin("");
      $("#loginCode").value = invite.get("code");
      return login();
    }
  }

  if (state.endpoint && !state.session && savedCode()) {
    // ログインは切れているが、利用コードを覚えている → そのまま入る
    state.loginMode = "code";
    showLogin("");
    return login();
  }
  if (!state.endpoint) state.loginMode = "invite"; // 初めて開いた端末（ホーム画面のアプリの初回など）
  if (!state.endpoint || !state.session) return showLogin("");

  // 通信の前に前回の一覧を描く（白い画面を見せない）
  state.templates = readJson(templatesKey(), []) || []; // よく使う申請も、通信の前に出す
  const cache = readJson(CACHE_KEY, null);
  if (cache && cache.user === state.session.user.username && cache.months) {
    // 古い版が残したキャッシュは項目が足りないので、今の形へ作り直す
    Object.keys(cache.months).forEach((k) => (state.months[k] = (cache.months[k] || []).map(normalize)));
    if (state.months[monthKey()]) showApp();
  }
  try {
    await sync();
  } catch (err) {
    if (err instanceof AuthError) return showLogin("ログインの有効期限が切れました");
    if (state.months[monthKey()]) toast("最新の一覧を取得できませんでした: " + err.message);
    else showLogin(err.message);
  }
}

/* ---------- ログイン ---------- */
function onLogin(e) {
  e.preventDefault();
  if (state.loginMode === "invite") return loginByInvite();
  if (!$("#endpointRow").hidden) {
    state.endpoint = $("#endpoint").value.trim();
    writeJson(CONFIG_KEY, { ...(readJson(CONFIG_KEY, {}) || {}), endpoint: state.endpoint });
  }
  return login();
}

function loginByInvite() {
  const inv = parseInvite($("#inviteText").value);
  if (!inv) {
    $("#loginErr").textContent = "ログイン用のリンクが見つかりません。案内文をリンクまで全部コピーして、貼り付けてください";
    return;
  }
  $("#inviteText").value = "";
  state.endpoint = inv.api;
  writeJson(CONFIG_KEY, { ...(readJson(CONFIG_KEY, {}) || {}), endpoint: state.endpoint });
  // コードが無い（管理者がIDとパスワードで入っていた端末からのコピー）なら、続きを入力してもらう
  state.loginMode = inv.code ? "code" : "password";
  showLogin("");
  if (!inv.code) return;
  $("#loginCode").value = inv.code;
  return login();
}

async function login() {
  const btn = $("#loginForm .btn");
  btn.disabled = true;
  $("#loginErr").textContent = "";
  try {
    const mode = state.loginMode;
    const data =
      mode === "code"
        ? await api({ action: "loginCode", code: $("#loginCode").value })
        : mode === "setup"
          ? await api({
              action: "setup",
              displayName: $("#setupName").value.trim(),
              username: $("#loginId").value.trim(),
              password: $("#loginPw").value,
            })
          : await api({ action: "login", username: $("#loginId").value.trim(), password: $("#loginPw").value });
    state.session = { token: data.token, user: data.user };
    writeJson(SESSION_KEY, state.session);
    if (mode === "code") saveCode($("#loginCode").value.trim());
    $("#loginPw").value = "";
    $("#loginCode").value = "";
    await sync();
  } catch (err) {
    // 覚えていたコードが通らない（再発行・無効化）なら忘れる。通信の失敗では消さない
    if (state.loginMode === "code" && /利用コードが違います|無効化/.test(err.message)) {
      saveCode(null);
      $("#loginCode").value = "";
    }
    // 管理者がまだ一人もいない（初回）。作成の画面へ切り替える
    if (/初期設定/.test(err.message)) {
      state.loginMode = "setup";
      return showLogin("まだ管理者がいません。最初の管理者を作成してください");
    }
    showLogin(
      /unknown action/.test(err.message)
        ? "サーバーが利用コードに未対応です（バックエンドの更新待ち）。管理者はIDとパスワードでログインできます"
        : err.message
    );
  } finally {
    btn.disabled = false;
  }
}

function toggleLoginMode() {
  state.loginMode = state.loginMode === "code" ? "password" : "code";
  showLogin("");
}

function toggleInviteMode() {
  state.loginMode = state.loginMode === "invite" ? "code" : "invite";
  showLogin("");
}

function logout() {
  state.session = null;
  state.users = [];
  state.templates = [];
  state.recurring = null;
  $("#issued").hidden = true;
  state.months = {};
  writeJson(SESSION_KEY, null);
  writeJson(CACHE_KEY, null);
  saveCode(null); // ログアウトしたら、覚えている利用コードも消す（自動で入り直さない）
  $("#loginCode").value = "";
  showLogin("");
}

function savedCode() {
  try {
    return localStorage.getItem(CODE_KEY) || "";
  } catch (e) {
    return "";
  }
}

function saveCode(code) {
  try {
    if (code) localStorage.setItem(CODE_KEY, code);
    else localStorage.removeItem(CODE_KEY);
  } catch (e) {
    // 保存できない端末（プライベートブラウズ等）では毎回入力になる
  }
}

/* ---------- レシート画像 → AI読み取り ---------- */
/** 1回のデコードで、ドライブ保存兼AI解析用（長辺1600px）の JPEG を作る */
function shrink(file) {
  return new Promise((resolve) => {
    const img = new Image();
    const url = URL.createObjectURL(file);
    img.onload = () => {
      const scale = Math.min(1, 1600 / Math.max(img.width, img.height));
      const canvas = document.createElement("canvas");
      canvas.width = Math.round(img.width * scale);
      canvas.height = Math.round(img.height * scale);
      canvas.getContext("2d").drawImage(img, 0, 0, canvas.width, canvas.height);
      URL.revokeObjectURL(url);
      resolve(canvas.toDataURL("image/jpeg", 0.85));
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      resolve(null);
    };
    img.src = url;
  });
}

function setAiMsg(text, kind) {
  const msg = $("#aiMsg");
  msg.textContent = text;
  msg.classList.toggle("is-reading", kind === "reading");
  msg.classList.toggle("is-warn", kind === "warn");
}

async function onPhoto(e) {
  const input = e.target;
  const file = input.files[0];
  input.value = ""; // 同じ写真を選び直しても反応するように
  if (!file) return;
  const gen = ++state.analyzing;
  undoSplit();
  const dataUrl = await shrink(file);
  if (gen !== state.analyzing) return;
  if (!dataUrl) {
    state.image = null;
    $("#photoHint").hidden = true;
    $("#shotDone").hidden = false;
    $("#preview").removeAttribute("src");
    setAiMsg("画像を読み込めませんでした。別の写真にしてください", "warn");
    return;
  }
  state.image = { base64: dataUrl.split(",")[1], mime: "image/jpeg" };
  $("#preview").src = dataUrl;
  $("#photoHint").hidden = true;
  $("#shotDone").hidden = false;
  openFields("photo");

  setAiMsg("AIで読み取り中…", "reading");
  state.reading = true;
  updateSubmit();
  try {
    const data = await api({ action: "analyzeReceipt", imageBase64: state.image.base64, imageMime: state.image.mime });
    if (gen !== state.analyzing) return; // 別の画像に差し替えられた
    const f = data.fields || {};
    undoSplit();
    if (f.date) $("#fDate").value = f.date;
    if (f.amount) $("#fAmount").value = f.amount;
    if (f.category && CATEGORIES.includes(f.category)) setCategory(f.category);
    if (f.vendor) $("#fVendor").value = f.vendor;
    if (f.description) $("#fDesc").value = f.description;
    const missing = [!f.date && "日付", !f.amount && "金額"].filter(Boolean);
    if (missing.length) setAiMsg(`${missing.join("・")}を読み取れませんでした。入力してください`, "warn");
    else setAiMsg("✓ 読み取りました。確認して申請してください");
  } catch (err) {
    if (gen !== state.analyzing) return;
    if (err instanceof AuthError) return showLogin("ログインの有効期限が切れました");
    setAiMsg("AIで読み取れませんでした。手で入力すれば申請できます（" + err.message + "）", "warn");
  } finally {
    if (gen === state.analyzing) {
      state.reading = false;
      updateSubmit();
    }
  }
}

/** 申請ボタン: 読み取り中・送信中は押せない。金額が入っていれば、その金額を出す */
function updateSubmit() {
  const btn = $("#submitBtn");
  const amount = Math.round(Number($("#fAmount").value) || 0);
  const days = state.datesMode ? state.dates.size : 1;
  btn.disabled = state.reading || state.sending || days === 0;
  btn.textContent = state.sending
    ? "送信中…"
    : state.reading
      ? "読み取り中…"
      : days === 0
        ? "日付を選んでください"
        : days > 1
          ? `${days}日分を申請する（${yen(amount * days)}）`
          : amount > 0
            ? `申請する（${yen(amount)}）`
            : "申請する";
}

function resetForm() {
  state.analyzing++;
  state.pending = null;
  state.image = null;
  state.reading = false;
  state.split = null;
  $("#applyForm").reset();
  $("#preview").removeAttribute("src");
  $("#shotDone").hidden = true;
  $("#photoHint").hidden = false;
  $("#applyFields").hidden = true; // 次のレシートは、また「撮る」から
  $("#manualBtn").hidden = false;
  $("#tplBar").hidden = true;
  $(".shot").hidden = false;
  state.mode = "";
  setDatesMode(false);
  setAiMsg("");
  $("#fDate").value = today();
  setCategory("");
  fillDepartments();
  updateSubmit();
  renderQuick();
}

/* ---------- 入力の始め方（写真・写真なし・よく使う申請） ---------- */
function openFields(mode) {
  state.mode = mode;
  $("#applyFields").hidden = false;
  $("#quick").hidden = true;
  $("#multiDateBtn").hidden = mode !== "manual"; // 領収書の写真は1日分なので、まとめて申請は写真なしのときだけ
  $("#saveTplRow").hidden = mode === "template"; // よく使う申請から始めたときは、もう登録済み
}

function openManual() {
  $("#manualBtn").hidden = true;
  openFields("manual");
  $("#fAmount").focus();
}

/** よく使う申請から始める: 内容を入れ、日付は今日を選んだカレンダーにする */
function startTemplate(id) {
  const t = state.templates.find((x) => x.id === id);
  if (!t) return;
  $(".shot").hidden = true;
  $("#tplBar").hidden = false;
  $("#tplName").textContent = t.name;
  openFields("template");
  $("#fAmount").value = t.amount;
  $("#fVendor").value = t.vendor;
  $("#fDesc").value = t.description;
  setCategory(t.category);
  const depts = [...$("#deptChips").querySelectorAll(".chip")].map((c) => c.dataset.v);
  if (t.department && depts.includes(t.department)) setChip("#deptChips", "#fDept", t.department);
  setDatesMode(true);
  updateSubmit();
  window.scrollTo(0, 0);
}

/** よく使う申請のボタン（写真・入力を始める前だけ出す） */
function renderQuick() {
  const box = $("#quick");
  const list = state.templates || [];
  if (!list.length) state.quickEdit = false;
  box.hidden = !list.length || !$("#applyFields").hidden;
  $("#quickEdit").textContent = state.quickEdit ? "完了" : "編集";
  $("#quickList").innerHTML = list
    .map(
      (t) =>
        `<button type="button" class="quickItem" data-tpl="${esc(t.id)}">` +
        `<span aria-hidden="true">${t.category === "交通費" ? "🚃" : "⭐"}</span>` +
        `<span class="quickItem__name">${esc(t.name)}</span>` +
        `<span class="quickItem__amt">${yen(t.amount)}</span>` +
        (state.quickEdit ? '<span class="quickItem__del">✕ 消す</span>' : "") +
        "</button>"
    )
    .join("");
}

const templatesKey = () => "expense-app:templates:" + ((state.session && state.session.user.username) || "");
function setTemplates(list) {
  state.templates = list || [];
  writeJson(templatesKey(), state.templates); // 次に開いたとき、通信を待たずに出す
  renderQuick();
}

async function onQuickClick(e) {
  const item = e.target.closest("[data-tpl]");
  if (!item) return;
  const t = state.templates.find((x) => x.id === item.dataset.tpl);
  if (!t) return;
  if (!state.quickEdit) return startTemplate(t.id);
  if (!confirm(`「${t.name}」をよく使う申請から消しますか？`)) return;
  try {
    const data = await api({ action: "deleteTemplate", id: t.id });
    setTemplates(data.templates);
    toast("消しました");
  } catch (err) {
    if (err instanceof AuthError) return showLogin("ログインの有効期限が切れました");
    toast("消せませんでした: " + err.message);
  }
}

/* ---------- 日付を複数選ぶ ---------- */
function setDatesMode(on) {
  state.datesMode = on;
  $("#dateField").hidden = on;
  $("#fDate").required = !on; // 隠した必須項目があると、ブラウザが送信を止めてしまう
  $("#datesField").hidden = !on;
  if (on) {
    state.dates = new Set([$("#fDate").value || today()]);
    state.calMonth = [...state.dates][0].slice(0, 7);
    $("#multiDateBtn").hidden = true;
    renderCal();
  } else {
    state.dates = new Set();
  }
  updateSubmit();
}

function renderCal() {
  const [y, m] = state.calMonth.split("-").map(Number);
  const first = new Date(y, m - 1, 1);
  const days = new Date(y, m, 0).getDate();
  const t = today();
  const p = (n) => String(n).padStart(2, "0");
  const cells = [];
  for (let i = 0; i < first.getDay(); i++) cells.push("<span></span>");
  for (let d = 1; d <= days; d++) {
    const ds = `${y}-${p(m)}-${p(d)}`;
    cells.push(
      `<button type="button" class="cal__day${state.dates.has(ds) ? " is-on" : ""}${ds === t ? " is-today" : ""}" ` +
        `data-day="${ds}" aria-pressed="${state.dates.has(ds)}"${ds > t ? " disabled" : ""}>${d}</button>`
    );
  }
  const n = state.dates.size;
  $("#cal").innerHTML =
    `<div class="cal__head"><button type="button" class="icon-btn" data-cal="-1" aria-label="前の月">‹</button>` +
    `<span>${y}年${m}月</span>` +
    `<button type="button" class="icon-btn" data-cal="1" aria-label="次の月"${state.calMonth >= t.slice(0, 7) ? " disabled" : ""}>›</button></div>` +
    '<div class="cal__grid">' +
    ["日", "月", "火", "水", "木", "金", "土"].map((w) => `<span class="cal__dow">${w}</span>`).join("") +
    cells.join("") +
    "</div>" +
    `<div class="cal__foot"><span>${n ? `${n}日選択中` : "日付をタップして選んでください"}</span>` +
    (n ? '<button type="button" class="link" data-cal-clear="1">選び直す</button>' : "") +
    "</div>";
}

function onCalClick(e) {
  const day = e.target.closest("[data-day]");
  const nav = e.target.closest("[data-cal]");
  if (day) {
    const v = day.dataset.day;
    if (state.dates.has(v)) state.dates.delete(v);
    else state.dates.add(v);
  } else if (nav) {
    const [y, m] = state.calMonth.split("-").map(Number);
    const d = new Date(y, m - 1 + Number(nav.dataset.cal), 1);
    state.calMonth = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
  } else if (e.target.closest("[data-cal-clear]")) {
    state.dates = new Set();
  } else return;
  renderCal();
  updateSubmit();
}

/** 申請のあと「よく使う申請に登録する」に印があれば登録する（失敗しても申請は済んでいる） */
async function saveTemplateFrom(record) {
  try {
    const data = await api({
      action: "saveTemplate",
      template: {
        category: record.category,
        vendor: record.vendor,
        amount: record.amount,
        description: record.description,
        department: record.department,
      },
    });
    setTemplates(data.templates);
    return true;
  } catch (err) {
    toast("よく使う申請に登録できませんでした: " + err.message);
    return false;
  }
}

/**
 * 申請のID。電波が悪くて「失敗」と出ても、サーバーには保存されていることがある。同じ内容を
 * 送り直すときは同じIDにして、サーバーが二重に計上しないようにする（内容を変えたら別の申請）。
 */
function submissionIds(content, n) {
  const sig = JSON.stringify([content, state.analyzing]); // 写真を選び直すと analyzing が変わる
  if (!state.pending || state.pending.sig !== sig) {
    const base = "e" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
    state.pending = {
      sig,
      createdAt: new Date().toISOString(),
      ids: Array.from({ length: n }, (_, i) => (n > 1 ? `${base}-${i + 1}` : base)),
    };
  }
  return state.pending;
}

function rememberDept(dept) {
  try {
    localStorage.setItem(lastDeptKey(), dept); // 次回の事業部の初期値
  } catch {
    /* 保存できなくても申請はできている */
  }
}

/** まとめて申請（1日1件）。古いバックエンドなら1件ずつ送る */
async function submitMany(base, wantTpl) {
  const dates = [...state.dates].sort();
  const { ids, createdAt } = submissionIds([base, dates], dates.length);
  const records = dates.map((d, i) => ({ ...base, id: ids[i], createdAt, date: d }));
  state.sending = true;
  updateSubmit();
  try {
    let saved;
    try {
      saved = (await api({ action: "createMany", records })).records;
    } catch (err) {
      if (!/unknown action/i.test(err.message)) throw err;
      saved = [];
      for (const r of records) saved.push((await api({ action: "create", record: r })).record || r);
    }
    if (!state.split) rememberDept(base.department);
    saved.forEach((r) => addToMonths(normalize(r)));
    persistMonths();
    const tplOk = wantTpl && (await saveTemplateFrom(base));
    state.sending = false;
    resetForm();
    render();
    window.scrollTo(0, 0);
    toast(`✓ ${saved.length}日分を申請しました（${yen(base.amount * saved.length)}）${tplOk ? "。よく使う申請に登録しました" : ""}`);
  } catch (err) {
    if (err instanceof AuthError) return showLogin("ログインの有効期限が切れました。もう一度ログインして申請してください");
    toast("申請できませんでした。内容は残っているので、もう一度押してください: " + err.message);
  } finally {
    state.sending = false;
    updateSubmit();
  }
}

/* ---------- 申請 ---------- */
async function onSubmit(e) {
  e.preventDefault();
  if (!$("#fCategory").value) {
    // 費目はボタンで選ぶので、ブラウザの必須チェックが効かない。ここで止める
    $("#catChips").closest(".field").classList.add("is-missing");
    $("#catChips").scrollIntoView({ behavior: "smooth", block: "center" });
    return toast("費目を選んでください");
  }
  const wantTpl = $("#saveTpl").checked && state.mode !== "template";
  if (state.datesMode) {
    return submitMany(
      {
        amount: Math.round(Number($("#fAmount").value) || 0),
        category: $("#fCategory").value,
        department: $("#fDept").value,
        vendor: $("#fVendor").value.trim(),
        description: $("#fDesc").value.trim(),
        payment: $("#fPayment").value || PAY_ADVANCE,
      },
      wantTpl
    );
  }
  const content = {
    date: $("#fDate").value,
    amount: Math.round(Number($("#fAmount").value) || 0),
    category: $("#fCategory").value,
    department: $("#fDept").value,
    vendor: $("#fVendor").value.trim(),
    description: $("#fDesc").value.trim(),
    payment: $("#fPayment").value || PAY_ADVANCE,
  };
  const { ids, createdAt } = submissionIds(content, 1);
  const record = { id: ids[0], createdAt, ...content };
  if (state.image) {
    record.imageBase64 = state.image.base64;
    record.imageMime = state.image.mime;
  }
  state.sending = true;
  updateSubmit();
  try {
    const data = await api({ action: "create", record });
    if (!state.split) rememberDept(record.department);
    // 保存済みのレコードが返るので、一覧を取り直さずにそのまま加える
    addToMonths(normalize(data.record || record));
    persistMonths();
    const tplOk = wantTpl && (await saveTemplateFrom(record));
    state.sending = false;
    resetForm();
    render();
    window.scrollTo(0, 0); // 続けて次のレシートを撮れるように
    toast(`✓ 申請しました（${yen(record.amount)}）${tplOk ? "。よく使う申請に登録しました" : ""}`);
  } catch (err) {
    if (err instanceof AuthError) return showLogin("ログインの有効期限が切れました。もう一度ログインして申請してください");
    toast("申請できませんでした。内容は残っているので、もう一度押してください: " + err.message);
  } finally {
    state.sending = false;
    updateSubmit();
  }
}

/** 申請画面の下に出す「今月の自分の申請」。申請が記録されたことをその場で確かめられる */
function renderMine() {
  const recs = state.months[today().slice(0, 7)];
  const me = state.session && state.session.user.username;
  const box = $("#mineSummary");
  if (!recs || !me) return (box.hidden = true);
  const mine = recs.filter((r) => r.applicantId === me && !isRejected(r));
  box.innerHTML =
    `<span>今月のあなたの申請 <b>${mine.length}件　${yen(mine.reduce((s, r) => s + r.amount, 0))}</b></span>` +
    "<span>一覧で見る ›</span>";
  box.hidden = false;
}

/* ---------- 一覧 ---------- */
function sortRecords(list, key) {
  const byDate = (a, b) => b.date.localeCompare(a.date) || b.createdAt.localeCompare(a.createdAt);
  if (key === "amount") return list.sort((a, b) => b.amount - a.amount || byDate(a, b));
  if (key === "month") return list.sort(byDate); // 月は新しい順（日付順にすれば月もまとまる）
  if (!GROUP_KEYS[key]) return list.sort(byDate);
  // グループごと：小計の大きい順、グループ内は日付の新しい順
  const totals = {};
  list.forEach((r) => {
    if (!isRejected(r)) totals[r[key]] = (totals[r[key]] || 0) + r.amount;
  });
  return list.sort(
    (a, b) =>
      (totals[b[key]] || 0) - (totals[a[key]] || 0) ||
      a[key].localeCompare(b[key], "ja") ||
      byDate(a, b)
  );
}

/** 領収書が要るのに付いていない申請（定期経費は自動計上で、もともと画像が無いので数えない） */
const lacksReceipt = (r) => !r.recurringId && !fileIdOf(r) && !r.imageUrl;
const MARKS = { nofile: lacksReceipt, estimated: (r) => r.estimated };

/** 絞り込みに合うか。except に挙げた条件は見ない（集計の各内訳は、自分以外の条件で絞る） */
function passes(r, except) {
  const { depts, people, cats, pays, marks } = state.filters;
  return (
    (except === "mark" || [...marks].every((m) => MARKS[m](r))) &&
    (except === "pay" || !isAdmin() || !pays.size || pays.has(r.payment)) &&
    (except === "dept" || !depts.size || depts.has(r.department)) &&
    (except === "person" || !isAdmin() || !people.size || people.has(r.applicantId)) &&
    (except === "cat" || !cats.size || cats.has(r.category))
  );
}

function render() {
  renderMine();
  $("#allMonthsBtn").classList.toggle("is-on", !$("#month").value);
  const month = $("#month").value;
  const key = $("#sortKey").value;
  const me = state.session ? state.session.user.username : "";
  const recs = state.months[monthKey()];
  if (!recs) {
    // まだ取得できていない月（取得に失敗したときは、その旨を出す）
    const failed = state.failedKey === monthKey();
    $("#total").textContent = failed ? "" : "読み込み中…";
    $("#rows").innerHTML = `<li class="empty">${failed ? "取得できませんでした。↻ を押してください" : "読み込み中…"}</li>`;
    $("#summary").hidden = true;
    $("#totalClear").hidden = true;
    return;
  }
  renderNarrow(recs);
  const { depts, people, cats, pays, marks } = state.filters;
  const narrowed = depts.size > 0 || cats.size > 0 || marks.size > 0 || (isAdmin() && (people.size > 0 || pays.size > 0));
  const list = sortRecords(recs.filter((r) => passes(r)), key);
  renderSummary(recs, list);
  $("#totalClear").hidden = !narrowed;
  $("#csvBtn").hidden = !isAdmin();
  state.shown = list; // 領収書の拡大表示が、いま並んでいる順に前後へ移るために持つ
  const sum = (rs) => rs.reduce((s, r) => s + (isRejected(r) ? 0 : r.amount), 0);
  $("#total").textContent = `${month ? month.replace("-", "年") + "月" : "全期間"}　${
    list.filter((r) => !isRejected(r)).length
  }件　合計 ${yen(sum(list))}${narrowed ? "（絞り込み中）" : isAdmin() ? "（全員分）" : ""}`;

  if (!list.length) {
    $("#rows").innerHTML = `<li class="empty">${narrowed ? "条件に合う申請はありません" : "この月の申請はありません"}</li>`;
    return;
  }
  // PCでは表の見出し（スマホでは隠れる）
  const html = [
    '<li class="list__head" aria-hidden="true"><span>領収書</span><span>日付</span><span>支払先・摘要</span>' +
      '<span class="h-person">申請者</span><span>事業部</span><span>費目</span><span>金額</span><span></span></li>',
  ];
  let current = null;
  list.forEach((r) => {
    if (GROUP_KEYS[key] && r[key] !== current) {
      current = r[key];
      const group = list.filter((x) => x[key] === current);
      const label = key === "month" ? (current ? current.replace("-", "年") + "月" : "（日付なし）") : current || "（未設定）";
      html.push(
        `<li class="group"><span>${esc(label)}　${group.filter((x) => !isRejected(x)).length}件</span>` +
          `<span>${yen(sum(group))}</span></li>`
      );
    }
    const canEdit = isAdmin() || r.applicantId === me;
    const fid = fileIdOf(r);
    // 日付・申請者・事業部・費目は、スマホでは1行に並べ、PCでは表の列になる（CSSで切り替え）。
    // 申請者は管理者にだけ出す（一般ユーザーは自分の分しか見ないため）
    const meta =
      `<span class="m-date">${esc(r.date.slice(5).replace("-", "/"))}</span>` +
      (isAdmin() ? `<span class="m-person">${esc(r.applicant)}</span>` : "") +
      `<span class="m-dept">${esc(r.department || "（未設定）")}</span>` +
      `<span class="m-cat"><span class="tag" data-cat="${esc(r.category)}">${esc(r.category || "（なし）")}</span></span>`;
    // 印（スマホでは日付などの後ろ、PCでは支払先の下に出る）。会社払い・未確定は管理者にだけ出す
    const badges = [
      isRejected(r) && '<span class="flag">却下</span>',
      isAdmin() && r.payment === PAY_COMPANY && `<span class="badge">${r.recurringId ? "会社払い・定期" : "会社払い"}</span>`,
      isAdmin() &&
        r.estimated &&
        `<button type="button" class="badge badge--warn" data-edit="${esc(r.id)}" title="カードの明細の金額に直す">金額未確定・直す</button>`,
    ].filter(Boolean);
    const flags = badges.length ? `<span class="m-flag">${badges.join("")}</span>` : "";
    html.push(
      `<li class="item exp${isRejected(r) ? " is-rejected" : ""}">` +
        (fid
          ? `<button type="button" class="thumb" data-view="${esc(r.id)}" aria-label="領収書を拡大">` +
            `<img src="${esc(thumbUrl(fid, 160))}" alt="領収書" loading="lazy" referrerpolicy="no-referrer" /></button>`
          : r.imageUrl
            ? `<a class="thumb-none" href="${esc(r.imageUrl)}" target="_blank" rel="noopener" title="領収書を開く">🧾</a>`
            : '<span class="thumb-none" title="領収書なし">なし</span>') +
        `<div class="item__title">${esc(r.vendor || r.category || "（支払先なし）")}` +
        `${r.description ? `<small>${esc(r.description)}</small>` : ""}</div>` +
        `<div class="item__meta">${meta}${flags}</div>` +
        `<div class="item__side">${yen(r.amount)}</div>` +
        `<div class="acts">${canEdit ? `<button type="button" class="link" data-edit="${esc(r.id)}" aria-label="${esc(r.vendor || r.category)} ${yen(r.amount)} を編集">編集</button>` : ""}</div>` +
        `</li>`
    );
  });
  $("#rows").innerHTML = html.join("");
}

/* ---------- 集計（合計・件数・内訳の棒） ---------- */
/**
 * 一覧の上（PCでは左）に出す。合計・件数は絞り込んだ後の値。内訳の棒は、その内訳以外の
 * 条件で絞った値にする（「事業部別」を見ながら事業部を2つ3つ選び足せるように）。
 * 棒を押すと、その条件で絞り込む（もう一度押すと外れる）。計算は手元だけで、通信は増えない。
 */
function renderSummary(recs, list) {
  const box = $("#summary");
  const live = (rs) => rs.filter((r) => !isRejected(r));
  const total = live(list).reduce((s, r) => s + r.amount, 0);
  const kpi = (label, value, cls) =>
    `<div class="kpi${cls ? " " + cls : ""}"><span class="kpi__label">${label}</span><span class="kpi__value">${value}</span></div>`;
  const facet = (title, kind, keyOf, labelOf) => {
    const sums = new Map();
    live(recs.filter((r) => passes(r, kind))).forEach((r) => {
      const k = keyOf(r);
      const cur = sums.get(k) || { sum: 0, label: labelOf(r) };
      cur.sum += r.amount;
      sums.set(k, cur);
    });
    const rows = [...sums.entries()].sort((a, b) => b[1].sum - a[1].sum);
    if (!rows.length) return "";
    const max = rows[0][1].sum || 1;
    const on = state.filters[{ dept: "depts", person: "people", cat: "cats" }[kind]];
    const shown = rows.slice(0, 8);
    const rest = rows.slice(8);
    return (
      `<section class="bars"><h3>${title}</h3>` +
      shown
        .map(
          ([k, v]) =>
            `<button type="button" class="barRow${on.has(k) ? " is-on" : ""}" data-facet="${kind}" data-v="${esc(k)}" title="${esc(v.label)}で絞り込む">` +
            `<span class="barRow__label">${esc(v.label)}</span>` +
            `<span class="barRow__track"><span class="barRow__fill" style="width:${Math.round((v.sum / max) * 100)}%"></span></span>` +
            `<span class="barRow__val">${yen(v.sum)}</span></button>`
        )
        .join("") +
      (rest.length ? `<div class="bars__rest">ほか ${rest.length}件 ${yen(rest.reduce((s, [, v]) => s + v.sum, 0))}</div>` : "") +
      "</section>"
    );
  };
  // 支払区分（管理者のみ）。押すとその区分で絞り込む。立替の合計がスタッフへ払い戻す額
  const payKpi = (label, pay) => {
    const rs = live(recs.filter((r) => r.payment === pay && passes(r, "pay")));
    const on = state.filters.pays.has(pay);
    return (
      `<button type="button" class="kpi kpi--btn${on ? " is-on" : ""}" data-facet="pay" data-v="${pay}" aria-pressed="${on}" title="${pay}だけを表示">` +
      `<span class="kpi__label">${label}</span><span class="kpi__value">${yen(rs.reduce((s, r) => s + r.amount, 0))}</span></button>`
    );
  };
  // 要確認の印。押すと、その申請だけを表示する。0件なら出さない
  const markKpi = (label, mark) => {
    const n = live(recs.filter((r) => MARKS[mark](r) && passes(r, "mark"))).length;
    const on = state.filters.marks.has(mark);
    if (!n && !on) return "";
    return (
      `<button type="button" class="kpi kpi--btn kpi--warn${on ? " is-on" : ""}" data-facet="mark" data-v="${mark}" aria-pressed="${on}" title="${label}だけを表示">` +
      `<span class="kpi__label">${label}</span><span class="kpi__value">${n}件</span></button>`
    );
  };
  const kpis =
    '<div class="kpis">' +
    kpi(`合計（${live(list).length}件）`, yen(total), "kpi--main") +
    (isAdmin() ? payKpi("立替（精算する額）", PAY_ADVANCE) + payKpi("会社払い", PAY_COMPANY) : "") +
    markKpi("領収書なし", "nofile") +
    (isAdmin() ? markKpi("金額未確定", "estimated") : "") +
    "</div>";
  const facets =
    (isAdmin() ? facet("事業部別", "dept", (r) => r.department, (r) => r.department || "（未設定）") : "") +
    facet("費目別", "cat", (r) => r.category, (r) => r.category || "（なし）") +
    (isAdmin() ? facet("人別", "person", (r) => r.applicantId, (r) => r.applicant || r.applicantId) : "");
  const open = box.querySelector(".breakdown") ? box.querySelector(".breakdown").open : state.wideScreen;
  box.innerHTML =
    kpis +
    (facets
      ? `<details class="breakdown"${open ? " open" : ""}><summary>内訳（${isAdmin() ? "事業部・費目・人" : "費目"}）</summary>${facets}</details>`
      : "");
  box.hidden = !recs.length;
}

function onSummaryClick(e) {
  const bar = e.target.closest("[data-facet]");
  if (!bar) return;
  const set = state.filters[{ dept: "depts", person: "people", cat: "cats", pay: "pays", mark: "marks" }[bar.dataset.facet]];
  const v = bar.dataset.v;
  if (set.has(v)) set.delete(v);
  else set.add(v);
  state.narrowSig = ""; // 絞り込み欄のチェックも合わせる
  render();
}

/** 月を1つ前・次へ（全期間を表示中なら今月から） */
function shiftMonth(d) {
  const base = $("#month").value || today().slice(0, 7);
  const [y, m] = base.split("-").map(Number);
  const t = new Date(y, m - 1 + d, 1);
  $("#month").value = `${t.getFullYear()}-${String(t.getMonth() + 1).padStart(2, "0")}`;
  loadMonth();
}

/* ---------- 絞り込み（事業部・人・費目を複数選ぶ） ---------- */
/**
 * 選択肢は、いま読み込んでいる月の申請に出てくる事業部・人。選んだものは、
 * 別の月へ切り替えて申請が無くても選択肢に残す（絞り込み中なのに見えない、を避ける）。
 * 人は申請者ID（表示名は変わりうる・同名がありうる）で絞り、名前は表示だけに使う。
 */
function renderNarrow(recs) {
  const deptSet = new Set([...recs.map((r) => r.department), ...state.filters.depts]);
  const people = new Map(); // 申請者ID -> 表示名
  recs.forEach((r) => people.set(r.applicantId, r.applicant));
  state.filters.people.forEach((id) => people.has(id) || people.set(id, id));
  const depts = [...deptSet].sort((a, b) => a.localeCompare(b, "ja"));
  const names = [...people.entries()].sort((a, b) => a[1].localeCompare(b[1], "ja"));
  const dup = (name) => names.filter((n) => n[1] === name).length > 1; // 同名がいれば IDも添える
  const cats = [...new Set([...recs.map((r) => r.category), ...state.filters.cats])].sort(
    (a, b) => CATEGORIES.indexOf(a) - CATEGORIES.indexOf(b)
  );
  const sig = JSON.stringify([depts, names, cats, isAdmin()]);
  if (sig !== state.narrowSig) {
    state.narrowSig = sig;
    const box = (name, value, label, on) =>
      `<label><input type="checkbox" name="${name}" value="${esc(value)}"${on ? " checked" : ""} />${esc(label)}</label>`;
    $("#narrowDepts").innerHTML =
      '<div class="checkList">' +
      depts.map((d) => box("nd", d, d || "（未設定）", state.filters.depts.has(d))).join("") +
      "</div>";
    $("#narrowPeople").innerHTML =
      '<div class="checkList">' +
      names
        .map(([id, name]) => box("np", id, dup(name) ? `${name}（${id}）` : name, state.filters.people.has(id)))
        .join("") +
      "</div>";
    $("#narrowCats").innerHTML =
      '<div class="checkList">' + cats.map((c) => box("nc", c, c || "（なし）", state.filters.cats.has(c))).join("") + "</div>";
  }
  $("#narrowPeopleBox").hidden = !isAdmin(); // 一般ユーザーは自分の分しか見ないので、人では絞らない
  const nd = state.filters.depts.size;
  const np = isAdmin() ? state.filters.people.size : 0;
  const nc = state.filters.cats.size;
  const nk = isAdmin() ? state.filters.pays.size : 0;
  $("#narrowPaysBox").hidden = !isAdmin();
  $("#narrowPays")
    .querySelectorAll("input")
    .forEach((i) => (i.checked = state.filters.pays.has(i.value)));
  $("#narrow").classList.toggle("is-active", nd + np + nc + nk > 0);
  $("#narrowSummary").textContent =
    nd + np + nc + nk > 0
      ? `絞り込み中（${[nd && `事業部 ${nd}`, np && `人 ${np}`, nc && `費目 ${nc}`, nk && "支払区分"].filter(Boolean).join("・")}）`
      : "絞り込み";
}

function onNarrowChange() {
  state.filters.depts = new Set(checkedValues($("#narrowDepts"), "nd"));
  state.filters.people = new Set(checkedValues($("#narrowPeople"), "np"));
  state.filters.cats = new Set(checkedValues($("#narrowCats"), "nc"));
  state.filters.pays = new Set(checkedValues($("#narrowPays"), "nk"));
  render();
}

function clearNarrow() {
  state.filters = { depts: new Set(), people: new Set(), cats: new Set(), pays: new Set(), marks: new Set() };
  state.narrowSig = ""; // 選択肢を作り直して、チェックを外す
  render();
}

async function onRowsClick(e) {
  const view = e.target.closest && e.target.closest("[data-view]");
  if (view) return openLightbox(view.dataset.view, view);
  const edit = e.target.closest && e.target.closest("[data-edit]");
  if (edit) openEdit(edit.dataset.edit);
}

/* ---------- 申請の修正・削除（本人と管理者） ---------- */
const ed = { rec: null, image: null, gen: 0 };

function openEdit(id) {
  const r = (state.months[monthKey()] || []).find((x) => x.id === id);
  if (!r) return;
  ed.rec = r;
  ed.image = null;
  ed.gen++;
  // 選択肢に無い値（消した事業部・以前の費目）が付いていても、そのまま残せるように足す
  const fill = (sel, list, cur, labelOf) => {
    const values = list.includes(cur) ? list : [cur, ...list];
    $(sel).innerHTML = values.map((v) => `<option value="${esc(v)}">${esc(labelOf ? labelOf(v) : v)}</option>`).join("");
    $(sel).value = cur;
  };
  const mine = splitDepts(state.session.user.department);
  fill("#eCategory", CATEGORIES, r.category, (v) => v || "（なし）");
  fill("#eDept", isAdmin() || !mine.length ? state.departments : mine, r.department, (v) => v || "（未設定）");
  fill("#ePayment", [PAY_ADVANCE, PAY_COMPANY], r.payment);
  $("#ePayField").hidden = !isAdmin();
  $("#eAmount").value = r.amount || "";
  $("#eDate").value = r.date;
  $("#eVendor").value = r.vendor;
  $("#eDesc").value = r.description;
  $("#eWho").textContent = isAdmin() ? `申請者: ${r.applicant || "（不明）"}` : "";
  // 目安の金額で計上したもの（ドル払い）。明細の金額を入れて保存すると確定する
  $("#eFixField").hidden = !(isAdmin() && r.estimated);
  $("#eFix").checked = true;
  $("#eFileLabel").textContent = fileIdOf(r) ? "領収書の写真を差し替える" : "領収書の写真を付ける";
  $("#eFileField").hidden = !!r.recurringId;
  $("#eFileMsg").textContent = "";
  $("#eErr").textContent = "";
  setEditBusy(false);
  $("#editDlg").showModal();
}

function setEditBusy(busy, text) {
  ed.busy = busy;
  $("#eSave").disabled = $("#eDelete").disabled = busy;
  $("#eSave").textContent = text || "保存";
}

async function onEditPhoto(e) {
  const file = e.target.files[0];
  e.target.value = "";
  if (!file) return;
  const gen = ++ed.gen;
  $("#eFileMsg").textContent = "画像を準備しています…";
  setEditBusy(true);
  const dataUrl = await shrink(file);
  if (gen !== ed.gen) return; // 閉じた・別の写真を選んだ
  setEditBusy(false);
  ed.image = dataUrl ? { imageBase64: dataUrl.split(",")[1], imageMime: "image/jpeg" } : null;
  $("#eFileMsg").textContent = dataUrl ? "✓ 保存すると、この写真になります" : "画像を読み込めませんでした。別の写真にしてください";
}

/** 直した申請を、読み込み済みの月へ反映する（日付を変えると、載る月も変わる） */
function replaceInMonths(id, rec) {
  Object.keys(state.months).forEach((k) => (state.months[k] = state.months[k].filter((x) => x.id !== id)));
  if (rec) addToMonths(rec);
  persistMonths();
  render();
}

function editError(err, what) {
  if (err instanceof AuthError) {
    $("#editDlg").close();
    return showLogin("ログインの有効期限が切れました");
  }
  // 開いている間はトーストが後ろに隠れるので、編集欄の中に出す
  $("#eErr").textContent = /unknown action/i.test(err.message)
    ? "バックエンドの更新を待っています。少し時間をおいて試してください"
    : `${what}できませんでした: ${err.message}`;
}

async function onEditSave(e) {
  e.preventDefault();
  if (ed.busy) return;
  const r = ed.rec;
  const fields = {
    date: $("#eDate").value,
    amount: Math.round(Number($("#eAmount").value) || 0),
    category: $("#eCategory").value,
    department: $("#eDept").value,
    vendor: $("#eVendor").value.trim(),
    description: $("#eDesc").value.trim(),
    ...ed.image,
  };
  if (isAdmin()) {
    fields.payment = $("#ePayment").value;
    if (r.estimated && $("#eFix").checked) fields.estimated = false;
  }
  setEditBusy(true, "保存中…");
  $("#eErr").textContent = "";
  try {
    const data = await api({ action: "update", id: r.id, fields });
    $("#editDlg").close();
    replaceInMonths(r.id, normalize(data.record));
    const moved = fields.date.slice(0, 7) !== r.month ? `（${fields.date.slice(0, 7).replace("-", "年")}月の一覧へ移りました）` : "";
    toast("✓ 保存しました" + moved);
  } catch (err) {
    editError(err, "保存");
  } finally {
    setEditBusy(false);
  }
}

async function onEditDelete() {
  const r = ed.rec;
  if (ed.busy || !confirm(`${r.date} ${r.vendor || r.category} ${yen(r.amount)} を削除しますか？`)) return;
  setEditBusy(true);
  $("#eErr").textContent = "";
  try {
    await api({ action: "delete", id: r.id });
    $("#editDlg").close();
    replaceInMonths(r.id, null);
    toast("削除しました");
  } catch (err) {
    editError(err, "削除");
  } finally {
    setEditBusy(false);
  }
}

/* ---------- CSV（管理者のみ。いま一覧に出ている分を書き出す） ---------- */
function csvCell(v) {
  if (typeof v === "number") return String(v);
  let t = String(v == null ? "" : v);
  // = + - @ で始まる文字は、表計算ソフトが数式として実行してしまうので ' を付けて文字にする
  if (/^[=+\-@\t\r]/.test(t)) t = "'" + t;
  return /[",\r\n]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t;
}

function csvText(list) {
  const head = ["利用日", "申請者", "事業部", "費目", "支払先", "摘要", "金額", "支払区分", "金額未確定", "領収書URL", "申請ID"];
  const rows = list.map((r) => [
    r.date, r.applicant, r.department, r.category, r.vendor, r.description, r.amount, r.payment,
    r.estimated ? "未確定" : "", r.imageUrl, r.id,
  ]);
  return "\uFEFF" + [head, ...rows].map((c) => c.map(csvCell).join(",")).join("\r\n") + "\r\n"; // 先頭のBOMはExcelの文字化け対策
}

async function onCsv() {
  const list = (state.months[monthKey()] && state.shown ? state.shown : []).filter((r) => !isRejected(r));
  if (!list.length) return toast("書き出す申請がありません");
  const name = `経費_${$("#month").value || "全期間"}.csv`;
  const file = new File([csvText(list)], name, { type: "text/csv" });
  // iPhone のアプリ表示ではダウンロードが効かないことがあるので、共有の画面から保存・送信する
  if (isIos() && isStandalone() && navigator.canShare && navigator.canShare({ files: [file] })) {
    try {
      await navigator.share({ files: [file] });
    } catch (err) {
      if (err.name !== "AbortError") toast("CSVを渡せませんでした: " + err.message);
    }
    return;
  }
  const url = URL.createObjectURL(file);
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
  toast(`${list.length}件をCSVに書き出しました`);
}

/* ---------- 領収書の拡大表示 ---------- */
const lb = { ids: [], i: 0, opener: null };

function openLightbox(id, opener) {
  // いま一覧に並んでいる順のうち、画像があるものだけを前後に送れるようにする
  lb.ids = (state.shown || []).filter((r) => fileIdOf(r)).map((r) => r.id);
  lb.i = Math.max(0, lb.ids.indexOf(id));
  lb.opener = opener || null;
  $("#lightbox").hidden = false;
  document.body.style.overflow = "hidden"; // 背景の一覧が一緒に動かないように
  showLightbox();
  $("#lbClose").focus();
}

function showLightbox() {
  const r = (state.shown || []).find((x) => x.id === lb.ids[lb.i]);
  if (!r) return closeLightbox(); // 表示中に消された
  const fid = fileIdOf(r);
  const img = $("#lbImg");
  img.classList.add("is-loading");
  img.onload = () => img.classList.remove("is-loading");
  img.onerror = () => {
    img.classList.remove("is-loading");
    $("#lbCap").textContent = "画像を読み込めませんでした。下のリンクから開けます";
  };
  img.src = thumbUrl(fid, 1600);
  const meta = [r.date.slice(5).replace("-", "/"), r.applicant, r.department, r.category].filter(Boolean).join("・");
  $("#lbCap").textContent = `${r.vendor || r.category}　${yen(r.amount)}　${meta}`;
  $("#lbCount").textContent = lb.ids.length > 1 ? `${lb.i + 1} / ${lb.ids.length}` : "";
  $("#lbOpen").href = r.imageUrl || "https://drive.google.com/file/d/" + encodeURIComponent(fid) + "/view";
  $("#lbPrev").hidden = $("#lbNext").hidden = lb.ids.length < 2;
}

function stepLightbox(d) {
  if (lb.ids.length < 2) return;
  lb.i = (lb.i + d + lb.ids.length) % lb.ids.length;
  showLightbox();
}

function closeLightbox() {
  $("#lightbox").hidden = true;
  $("#lbImg").removeAttribute("src");
  document.body.style.overflow = "";
  if (lb.opener && document.contains(lb.opener)) lb.opener.focus();
}

async function onReload() {
  try {
    await sync();
    toast("最新の一覧を取得しました");
  } catch (err) {
    if (err instanceof AuthError) return showLogin("ログインの有効期限が切れました");
    toast("取得できませんでした: " + err.message);
  }
}

/* ---------- アカウント（管理者のみ） ---------- */
/** 登録欄は、押したときだけ開く（一覧を先に見せる） */
function toggleForm(form, btn, open) {
  $(form).hidden = !open;
  $(btn).hidden = open;
}

async function loadUsers() {
  renderDepartments();
  if (!state.users.length) $("#userRows").innerHTML = '<li class="empty">読み込み中…</li>';
  try {
    const data = await api({ action: "listUsers" });
    state.users = data.users || [];
    renderUsers();
  } catch (err) {
    if (err instanceof AuthError) return showLogin("ログインの有効期限が切れました");
    $("#userRows").innerHTML = `<li class="empty">読み込めませんでした: ${esc(err.message)}</li>`;
  }
}

function renderUsers() {
  const me = state.session.user.username;
  // 有効な人を先に、その中は事業部・名前順
  const list = state.users
    .slice()
    .sort(
      (a, b) =>
        (b.active ? 1 : 0) - (a.active ? 1 : 0) ||
        String(a.department).localeCompare(String(b.department), "ja") ||
        String(a.displayName).localeCompare(String(b.displayName), "ja")
    );
  $("#userRows").innerHTML = list.length
    ? list
        .map((u) => {
          const depts = splitDepts(u.department);
          const meta = [depts.join("・") || "事業部未設定", u.role === "admin" ? "管理者" : "一般", !u.active && "無効"]
            .filter(Boolean)
            .map(esc)
            .join("・");
          const self = u.username === me;
          const editing = state.editing === u.username;
          return (
            `<li class="item${u.active ? "" : " is-inactive"}${editing ? " is-editing" : ""}">` +
            `<div class="item__main"><div class="item__title">${esc(u.displayName)}${self ? "<small>（自分）</small>" : ""}</div>` +
            `<div class="item__meta">${meta}</div></div>` +
            `<div class="item__side"><div class="acts">` +
            `<button type="button" class="link" data-edit="${esc(u.username)}">事業部</button>` +
            (u.active ? `<button type="button" class="link" data-issue="${esc(u.username)}">コード再発行</button>` : "") +
            (self
              ? ""
              : `<button type="button" class="link${u.active ? " danger" : ""}" data-active="${esc(u.username)}">${
                  u.active ? "無効化" : "有効化"
                }</button>`) +
            `</div></div>` +
            (editing
              ? `<div class="editDepts">${deptChecks("edit", depts)}<div class="row">` +
                `<button type="button" class="btn btn--sm" data-save="${esc(u.username)}">保存</button>` +
                `<button type="button" class="link" data-cancel="1">やめる</button></div></div>`
              : "") +
            `</li>`
          );
        })
        .join("")
    : '<li class="empty">利用者がいません</li>';
}

function showIssued(name, code) {
  $("#issuedTitle").textContent = `${name}さんの利用コード`;
  $("#issuedCode").textContent = code;
  $("#issued").dataset.name = name;
  $("#issued").hidden = false;
  $("#issued").scrollIntoView({ behavior: "smooth", block: "center" });
}

/** 利用者へ送る案内文。リンクを開けば接続先の設定もコードの入力も要らない */
function inviteText() {
  const name = $("#issued").dataset.name;
  const code = $("#issuedCode").textContent;
  return `${name}さん\n経費申請アプリの利用コードです: ${code}\n次のリンクを開くとログインできます。\n${loginLink(code)}`;
}

async function onAddUser(e) {
  e.preventDefault();
  const btn = e.target.querySelector(".btn");
  const name = $("#uName").value.trim();
  btn.disabled = true;
  try {
    const data = await api({
      action: "issueAccessCode",
      user: { displayName: name, department: checkedValues($("#uDepts"), "add"), role: $("#uRole").value },
    });
    $("#addUserForm").reset();
    renderDepartments();
    toggleForm("#addUserForm", "#addUserBtn", false);
    showIssued(name, data.code);
    loadUsers();
  } catch (err) {
    if (err instanceof AuthError) return showLogin("ログインの有効期限が切れました");
    toast("追加できませんでした: " + err.message);
  } finally {
    btn.disabled = false;
  }
}

async function onUserRowsClick(e) {
  const t = e.target.dataset;
  if (t.edit || t.cancel) {
    state.editing = t.edit && state.editing !== t.edit ? t.edit : "";
    return renderUsers();
  }
  if (t.save) {
    const depts = checkedValues(e.target.closest(".item"), "edit");
    e.target.disabled = true;
    try {
      await api({ action: "upsertUser", user: { username: t.save, department: depts } });
      state.editing = "";
      toast("事業部を変更しました");
      // 自分の事業部を変えたら申請フォームの選択肢にも反映する
      if (t.save === state.session.user.username) {
        state.session.user.department = depts.join(",");
        writeJson(SESSION_KEY, state.session);
        fillDepartments();
      }
      await loadUsers();
    } catch (err) {
      e.target.disabled = false;
      if (err instanceof AuthError) return showLogin("ログインの有効期限が切れました");
      toast("変更できませんでした: " + err.message);
    }
    return;
  }
  const issue = e.target.dataset.issue;
  const active = e.target.dataset.active;
  const u = state.users.find((x) => x.username === (issue || active));
  if (!u) return;
  const self = u.username === state.session.user.username;
  try {
    if (issue) {
      const warn = self
        ? "自分のコードを発行し直すと、パスワードもこのコードに変わります（IDとパスワードでログインするときも、このコードを使います）。続けますか？"
        : `${u.displayName}さんのコードを発行し直しますか？\n今のコードは使えなくなります。`;
      if (!confirm(warn)) return;
      e.target.disabled = true;
      const data = await api({ action: "issueAccessCode", user: { username: u.username } });
      showIssued(u.displayName, data.code);
    } else {
      if (!confirm(`${u.displayName}さんを${u.active ? "無効化" : "有効化"}しますか？`)) return;
      e.target.disabled = true;
      await api({ action: "upsertUser", user: { username: u.username, active: !u.active } });
      toast(u.active ? "無効化しました（ログインできなくなります）" : "有効化しました");
      await loadUsers();
    }
  } catch (err) {
    e.target.disabled = false;
    if (err instanceof AuthError) return showLogin("ログインの有効期限が切れました");
    toast("操作できませんでした: " + err.message);
  }
}

/* 事業部マスタ（追加・削除）。追加・削除の応答に最新の一覧が入っている */
function renderDepartments() {
  const keep = checkedValues($("#uDepts"), "add");
  $("#uDepts").innerHTML = state.departments.length
    ? deptChecks("add", keep)
    : '<p class="note">先に「事業部」で事業部を追加してください</p>';
  $("#deptRows").innerHTML = state.departments.length
    ? state.departments
        .map((d) => `<li>${esc(d)}<button type="button" class="link danger" data-deldept="${esc(d)}" title="削除">✕</button></li>`)
        .join("")
    : '<li class="empty">事業部がありません</li>';
}

async function updateDepartments(payload, done) {
  try {
    const data = await api(payload);
    state.departments = data.departments || [];
    renderDepartments();
    renderUsers();
    fillDepartments();
    if (!state.recurringEdit) {
      // 定期経費の登録欄の事業部も、追加・削除を反映する（入力中の値は残す）
      const keep = $("#rDept").value;
      $("#rDept").innerHTML = state.departments.map((d) => `<option>${esc(d)}</option>`).join("");
      if (state.departments.includes(keep)) $("#rDept").value = keep;
    }
    toast(done);
    return true;
  } catch (err) {
    if (err instanceof AuthError) return showLogin("ログインの有効期限が切れました");
    toast("できませんでした: " + err.message);
    return false;
  }
}

async function onAddDept(e) {
  e.preventDefault();
  const name = $("#deptName").value.trim();
  if (!name) return;
  if (await updateDepartments({ action: "addDepartment", name }, `「${name}」を追加しました`)) $("#deptName").value = "";
}

async function onDeptRowsClick(e) {
  const name = e.target.dataset.deldept;
  if (!name || !confirm(`事業部「${name}」を削除しますか？\n過去の申請や利用者に付いている事業部名はそのまま残ります。`)) return;
  await updateDepartments({ action: "deleteDepartment", name }, `「${name}」を削除しました`);
}

async function onCopyInvite() {
  try {
    await navigator.clipboard.writeText(inviteText());
    toast("案内文をコピーしました。LINEやメールで本人に送ってください");
  } catch {
    // クリップボードが使えない環境では選択できる形で出す
    prompt("この案内文をコピーして本人に送ってください", inviteText());
  }
}

/* ---------- 定期経費（サブスクなど会社払い。管理者のみ） ---------- */
const thisMonth = () => today().slice(0, 7);
const isActiveRecurring = (t) => !t.endMonth || t.endMonth >= thisMonth();
const priceText = (t) => (t.currency === "USD" ? `US$${t.foreignAmount}（目安 ${yen(t.amount)}）` : yen(t.amount));

async function loadRecurring() {
  fillRecurringForm();
  if (!state.recurring) $("#recRows").innerHTML = '<li class="empty">読み込み中…</li>';
  try {
    const data = await api({ action: "listRecurring" });
    state.recurring = data.recurring || [];
    renderRecurring();
  } catch (err) {
    if (err instanceof AuthError) return showLogin("ログインの有効期限が切れました");
    $("#recRows").innerHTML = `<li class="empty">${
      /unknown action/i.test(err.message) ? "バックエンドの更新を待っています" : "読み込めませんでした: " + esc(err.message)
    }</li>`;
  }
}

function renderRecurring() {
  const list = (state.recurring || [])
    .slice()
    .sort(
      (a, b) =>
        (isActiveRecurring(b) ? 1 : 0) - (isActiveRecurring(a) ? 1 : 0) ||
        a.department.localeCompare(b.department, "ja") ||
        b.amount - a.amount
    );
  const active = list.filter(isActiveRecurring);
  $("#recTotal").textContent = active.length ? `使用中 ${active.length}件　月 ${yen(active.reduce((s, t) => s + t.amount, 0))}` : "";
  $("#recRows").innerHTML = list.length
    ? list
        .map((t) => {
          const meta = [
            t.department || "事業部未設定",
            t.category,
            `毎月${t.payDay}日`,
            `${t.startMonth.replace("-", "/")}〜${t.endMonth ? t.endMonth.replace("-", "/") : ""}`,
            t.owner && `担当 ${t.owner}`,
            !isActiveRecurring(t) && "終了",
          ]
            .filter(Boolean)
            .map(esc)
            .join("・");
          return (
            `<li class="item${isActiveRecurring(t) ? "" : " is-inactive"}">` +
            `<div class="item__main"><div class="item__title">${esc(t.name)}</div><div class="item__meta">${meta}</div></div>` +
            `<div class="item__side">${esc(priceText(t))}<div class="acts">` +
            `<button type="button" class="link" data-recedit="${esc(t.id)}">編集</button>` +
            `<button type="button" class="link danger" data-recdel="${esc(t.id)}">削除</button>` +
            `</div></div></li>`
          );
        })
        .join("")
    : '<li class="empty">まだ登録がありません。「＋ 登録」から登録すると、毎月の支払日に自動で計上します</li>';
}

/** 登録欄（t があれば編集、無ければ新規） */
function fillRecurringForm(t) {
  state.recurringEdit = t ? t.id : "";
  const f = $("#recForm");
  f.reset();
  $("#rCategory").innerHTML = CATEGORIES.map((c) => `<option>${esc(c)}</option>`).join("");
  const depts = [...state.departments];
  if (t && t.department && !depts.includes(t.department)) depts.push(t.department);
  $("#rDept").innerHTML = depts.map((d) => `<option>${esc(d)}</option>`).join("");
  $("#rName").value = t ? t.name : "";
  $("#rCurrency").value = t ? t.currency : "JPY";
  $("#rForeign").value = t && t.currency === "USD" ? t.foreignAmount : "";
  $("#rAmount").value = t ? t.amount : "";
  $("#rCategory").value = t ? t.category : "システム利用料";
  $("#rDept").value = t ? t.department : depts.includes("本部") ? "本部" : depts[0] || "";
  $("#rPayDay").value = t ? t.payDay : "";
  $("#rStart").value = t ? t.startMonth : thisMonth();
  $("#rEnd").value = t ? t.endMonth : "";
  $("#rOwner").value = t ? t.owner : "";
  $("#recFormTitle").textContent = t ? `「${t.name}」を編集` : "定期経費を登録";
  $("#recSubmit").textContent = t ? "保存" : "登録";
  toggleForm("#recForm", "#recAddBtn", !!t);
  onCurrencyChange();
}

function onCurrencyChange() {
  const usd = $("#rCurrency").value === "USD";
  $("#rForeignField").hidden = !usd;
  $("#rForeign").required = usd;
  $("#rAmountLabel").textContent = usd ? "円換算の目安（毎月この金額で計上し、明細を見て確定します）" : "金額（円・毎月）";
}

async function onRecSubmit(e) {
  e.preventDefault();
  const item = {
    id: state.recurringEdit || undefined,
    name: $("#rName").value.trim(),
    currency: $("#rCurrency").value,
    foreignAmount: Number($("#rForeign").value) || 0,
    amount: Math.round(Number($("#rAmount").value) || 0),
    category: $("#rCategory").value,
    department: $("#rDept").value,
    payDay: Number($("#rPayDay").value) || 0,
    startMonth: $("#rStart").value,
    endMonth: $("#rEnd").value,
    owner: $("#rOwner").value.trim(),
  };
  const btn = $("#recSubmit");
  btn.disabled = true;
  try {
    const data = await api({ action: "saveRecurring", item });
    state.recurring = data.recurring || [];
    // 支払日を過ぎた月の分は、保存と同時に計上される。一覧を取り直さずに加える
    const posted = data.posted || [];
    posted.forEach((r) => addToMonths(normalize(r)));
    if (posted.length) persistMonths();
    renderRecurring();
    render();
    fillRecurringForm();
    toast(`✓ 「${item.name}」を${item.id ? "保存" : "登録"}しました${posted.length ? `（${posted.length}件を計上）` : ""}`);
  } catch (err) {
    if (err instanceof AuthError) return showLogin("ログインの有効期限が切れました");
    toast("保存できませんでした: " + err.message);
  } finally {
    btn.disabled = false;
  }
}

async function onRecRowsClick(e) {
  const t = (state.recurring || []).find((x) => x.id === (e.target.dataset.recedit || e.target.dataset.recdel));
  if (!t) return;
  if (e.target.dataset.recedit) {
    fillRecurringForm(t);
    $("#recForm").scrollIntoView({ behavior: "smooth", block: "start" });
    return;
  }
  if (!confirm(`「${t.name}」の登録を削除しますか？\nこれまでに計上した分は一覧に残ります。解約したときは、削除せずに「終了月」を入れることもできます。`)) return;
  try {
    const data = await api({ action: "deleteRecurring", id: t.id });
    state.recurring = data.recurring || [];
    if (state.recurringEdit === t.id) fillRecurringForm();
    renderRecurring();
    toast(`「${t.name}」を削除しました`);
  } catch (err) {
    if (err instanceof AuthError) return showLogin("ログインの有効期限が切れました");
    toast("削除できませんでした: " + err.message);
  }
}

/* ---------- イベント ---------- */
$("#loginForm").addEventListener("submit", onLogin);
$("#logoutBtn").addEventListener("click", logout);
$("#loginModeBtn").addEventListener("click", toggleLoginMode);
$("#inviteModeBtn").addEventListener("click", toggleInviteMode);
$("#installOpen").addEventListener("click", openInstall);
$("#installHide").addEventListener("click", () => {
  writeJson(INSTALL_HIDE_KEY, true);
  renderInstall();
});
$("#insCopy").addEventListener("click", onInstallCopy);
$("#insClose").addEventListener("click", () => $("#installDlg").close());
window.addEventListener("beforeinstallprompt", (e) => {
  e.preventDefault(); // ブラウザの帯は出さず、画面の案内から呼ぶ
  installPrompt = e;
});
window.addEventListener("appinstalled", () => ($("#installBar").hidden = true));
document.addEventListener("visibilitychange", onVisibility);
$("#addUserForm").addEventListener("submit", onAddUser);
$("#userRows").addEventListener("click", onUserRowsClick);
$("#copyInviteBtn").addEventListener("click", onCopyInvite);
$("#addDeptForm").addEventListener("submit", onAddDept);
$("#deptRows").addEventListener("click", onDeptRowsClick);
$("#closeIssuedBtn").addEventListener("click", () => ($("#issued").hidden = true));
["#photo", "#photoCam", "#photoRetake"].forEach((s) => $(s).addEventListener("change", onPhoto));
$("#fAmount").addEventListener("input", updateSubmit);
$("#splitBtn").addEventListener("click", () => (state.split ? undoSplit() : applySplit()));
// 領収書がないとき（交通費など）は、写真なしで入力欄を開く
$("#manualBtn").addEventListener("click", openManual);
$("#quickList").addEventListener("click", onQuickClick);
$("#quickEdit").addEventListener("click", () => {
  state.quickEdit = !state.quickEdit;
  renderQuick();
});
$("#tplCancel").addEventListener("click", resetForm);
$("#multiDateBtn").addEventListener("click", () => setDatesMode(true));
$("#cal").addEventListener("click", onCalClick);
$("#catChips").addEventListener("click", (e) => {
  const c = e.target.closest(".chip");
  if (c) setCategory(c.dataset.v);
});
$("#recForm").addEventListener("submit", onRecSubmit);
$("#recCancel").addEventListener("click", () => fillRecurringForm());
$("#recAddBtn").addEventListener("click", () => {
  fillRecurringForm();
  toggleForm("#recForm", "#recAddBtn", true);
  $("#rName").focus();
});
$("#addUserBtn").addEventListener("click", () => {
  toggleForm("#addUserForm", "#addUserBtn", true);
  $("#uName").focus();
});
$("#addUserCancel").addEventListener("click", () => {
  $("#addUserForm").reset();
  toggleForm("#addUserForm", "#addUserBtn", false);
});
$("#editForm").addEventListener("submit", onEditSave);
$("#eDelete").addEventListener("click", onEditDelete);
$("#ePhoto").addEventListener("change", onEditPhoto);
$("#eClose").addEventListener("click", () => $("#editDlg").close());
$("#editDlg").addEventListener("cancel", (e) => ed.busy && e.preventDefault()); // 保存中は Esc で閉じない
$("#editDlg").addEventListener("close", () => ed.gen++);
$("#csvBtn").addEventListener("click", onCsv);
$("#rCurrency").addEventListener("change", onCurrencyChange);
$("#recRows").addEventListener("click", onRecRowsClick);
$("#payChips").addEventListener("click", (e) => {
  const c = e.target.closest(".chip");
  if (c) setChip("#payChips", "#fPayment", c.dataset.v);
});
$("#deptChips").addEventListener("click", (e) => {
  const c = e.target.closest(".chip");
  if (c) setChip("#deptChips", "#fDept", c.dataset.v);
});
$("#mineSummary").addEventListener("click", () => {
  $("#month").value = today().slice(0, 7);
  switchTab("list");
  loadMonth();
});
$("#summary").addEventListener("click", onSummaryClick);
$("#monthPrev").addEventListener("click", () => shiftMonth(-1));
$("#monthNext").addEventListener("click", () => shiftMonth(1));
$("#applyForm").addEventListener("submit", onSubmit);
$("#month").addEventListener("change", loadMonth);
$("#sortKey").addEventListener("change", render);
$("#reloadBtn").addEventListener("click", onReload);
$("#rows").addEventListener("click", onRowsClick);
// 画像が読み込めなかったとき（共有が外れている等）は 🧾 に置き換える。ボタンは押せるまま
$("#rows").addEventListener(
  "error",
  (e) => {
    if (e.target.tagName === "IMG") e.target.replaceWith(document.createTextNode("🧾"));
  },
  true
);
$("#narrow").addEventListener("change", onNarrowChange);
$("#narrowClear").addEventListener("click", clearNarrow);
$("#totalClear").addEventListener("click", clearNarrow);
$("#allMonthsBtn").addEventListener("click", () => {
  $("#month").value = "";
  loadMonth();
});
$("#lbClose").addEventListener("click", closeLightbox);
$("#lbPrev").addEventListener("click", () => stepLightbox(-1));
$("#lbNext").addEventListener("click", () => stepLightbox(1));
$("#lightbox").addEventListener("click", (e) => {
  if (e.target === $("#lightbox")) closeLightbox(); // 背景をタップで閉じる
});
document.addEventListener("keydown", (e) => {
  if ($("#lightbox").hidden) return;
  if (e.key === "Escape") closeLightbox();
  else if (e.key === "ArrowLeft") stepLightbox(-1);
  else if (e.key === "ArrowRight") stepLightbox(1);
});
// スマホでは左右のスワイプで前後の領収書へ
let swipeX = null;
$("#lightbox").addEventListener("touchstart", (e) => (swipeX = e.touches[0].clientX), { passive: true });
$("#lightbox").addEventListener("touchend", (e) => {
  if (swipeX == null) return;
  const dx = e.changedTouches[0].clientX - swipeX;
  swipeX = null;
  if (Math.abs(dx) > 60) stepLightbox(dx < 0 ? 1 : -1);
});
document.querySelectorAll(".tab").forEach((b) => b.addEventListener("click", () => switchTab(b.dataset.tab)));

start();
