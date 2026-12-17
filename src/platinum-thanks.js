// 官網白金完成頁（Webflow /platinum/thanks?order=<order_token>，容器 #od-platinum-thanks）。SPEC #27 C-1-4、C-1-5、C-4。
// T2 確認中（每 3 秒、最多 60 秒）→ T1 付款完成（點數 8 折加購 10 分鐘倒數＋下載 App）／白金正在開通／T3 失敗。
// 3D 驗證後 91APP 一律導回本頁 ?order=<token>；點數加購單的 token 也會回到這裡 → 先查白金單、404 再查加購單。
import { pollUntil } from "./lib/poll.js";
import { createApi } from "./lib/api.js";
import { createCard91 } from "./lib/card91.js";
import { applyNavOffset } from "./lib/nav-offset.js";
import { formatTwd } from "./lib/format.js";
import {
  readConfig, resolveApiBase, PRICE_TWD, priceText, LINE_URL, GENERIC_BUSY,
  formatMaskedPhone, formatTpeYmd, formatCountdown,
  detectDevice, detectInAppBrowser, captureAttribution, commonProps, createTracker, purchaseOnce,
  e, SHELL_HEADER, lineHelp, BASE_STYLES,
} from "./lib/platinum.js";

export const POLL = { intervalMs: 3000, maxAttempts: 20 }; // 每 3 秒，最多 60 秒
const TIER_NAME = { premium: "尊榮", standard: "誠心" };

// ---- 白金單狀態 ----
export function isThanksDone(res) {
  if (!res) return false;
  if (res.code === "order_not_found") return true;
  if (res.status === "paid") return res.grant_status === "granted" || res.grant_status === "failed";
  return ["failed", "expired", "refunded"].includes(res.status);
}

// paid＋granted → t1；paid＋failed（或輪詢逾時仍 pending）→ granting（付款完成，白金正在開通；加購照樣顯示）
export function thanksState(res, timedOut) {
  res = res || {};
  if (res.code === "order_not_found") return "not_found";
  if (res.status === "paid") return res.grant_status === "granted" ? "t1" : (res.grant_status === "failed" || timedOut ? "granting" : "t2");
  if (res.status === "failed" || res.status === "expired") return "t3";
  if (res.status === "refunded") return "refunded";
  return timedOut ? "t2_timeout" : "t2";
}

export function deferredLine(res) {
  const d = res && res.deferred;
  if (!d || !d.tier || !d.end_at) return "";
  return `白金到 ${formatTpeYmd(res.platinum_end_at)}，接著是你原本的${TIER_NAME[d.tier] || ""}，到 ${formatTpeYmd(d.end_at)}。`;
}

// ---- 點數加購 ----
// 倒數起點由後端決定（v1.3：完成頁第一次拿到 paid 起算 10 分鐘）。
// 剩餘秒數 = (expires_at − server_now) − 取得回應後經過的時間。用伺服器時間，重新整理不會重來、不怕手機時鐘不準。
export function offerSecondsLeft(offer, elapsedMs) {
  if (!offer || !offer.expires_at || !offer.server_now) return 0;
  const base = (new Date(offer.expires_at).getTime() - new Date(offer.server_now).getTime()) / 1000;
  if (!Number.isFinite(base)) return 0;
  return Math.max(0, Math.floor(base - (elapsedMs || 0) / 1000));
}

export function defaultPack(offer) {
  const packs = (offer && offer.packs) || [];
  return packs.some((p) => p.points === 800) ? 800 : (packs[0] && packs[0].points) || null;
}

// "hidden"（沒有優惠／時間到）／"purchased"／"open"
export function offerMode(offer, secondsLeft) {
  if (!offer) return "hidden";
  if (offer.purchased_points) return "purchased";
  return secondsLeft > 0 ? "open" : "hidden";
}

export const buyButtonText = (pack) => (pack ? `加購 ${formatTwd(pack.points)} 點，${priceText(pack.price)}` : "加購");
export const purchasedText = (points) => `已加購 ${formatTwd(points)} 點，登入 App 就會看到。`;
export const DECLINED_COPY = "這次付款沒有成功，卡片沒有被扣款。你可以換一張卡再試一次，或聯繫發卡銀行。";

// POST points-orders/ 回應分流
export function pointsOrderRoute({ httpStatus, body }) {
  body = body || {};
  if (httpStatus === 200) {
    const ids = { orderId: body.merchant_order_id, orderToken: body.order_token, amount: body.amount, points: body.points };
    if (body.status === "paid") return { action: "paid", ...ids };
    if (body.redirect_url) return { action: "redirect", url: body.redirect_url, ...ids };
    return { action: "poll", ...ids };
  }
  switch (body.code) {
    case "offer_expired": return { action: "expired" };
    case "offer_used": return { action: "refresh" };
    case "order_pending": return body.order_token ? { action: "pending", orderToken: body.order_token } : { action: "error", message: GENERIC_BUSY };
    case "payment_declined": return { action: "error", message: DECLINED_COPY };
    default: return { action: "error", message: body.detail || GENERIC_BUSY };
  }
}

export function isPointsDone(res) {
  if (!res) return false;
  if (res.code === "order_not_found") return true;
  return ["paid", "failed", "expired", "refunded"].includes(res.status);
}

// ---- render ----
function badges(cfg, page) {
  return `<div class="odp-badges">
  <a href="${e(cfg.onelink)}" target="_blank" rel="noopener" data-store="app_store" data-page="${page}"><img src="${e(cfg.appStoreBadge)}" alt="在 App Store 下載" height="44"></a>
  <a href="${e(cfg.onelink)}" target="_blank" rel="noopener" data-store="google_play" data-page="${page}"><img src="${e(cfg.googlePlayBadge)}" alt="在 Google Play 下載" height="44"></a>
</div>`;
}

export function qrSrc(cfg) {
  return cfg.qrImage || `https://api.qrserver.com/v1/create-qr-code/?size=256x256&margin=0&data=${encodeURIComponent(cfg.onelinkQr)}`;
}

export function renderNextSteps({ phoneMasked, device, cfg }) {
  const desktop = device === "desktop";
  const download = desktop
    ? `<div class="odp-qr"><img src="${e(qrSrc(cfg))}" alt="掃描下載橘時相遇 App" width="128" height="128"></div>${badges(cfg, "thanks_desktop")}`
    : badges(cfg, "thanks");
  return `
<section id="odp-next" class="odp-next">
  <h3 class="odp-h3">接下來這樣做</h3>
  <ol class="odp-steps">
    <li><strong>下載橘時相遇 App</strong>${download}</li>
    <li><strong>用 ${e(phoneMasked)} 登入</strong><p class="odp-help">白金和隱身已經幫你開好。</p></li>
    <li><strong>完成真人認證</strong><p class="odp-help">要正常使用，一定要通過真人認證，這是平台為了每個人的安全所做的要求。</p></li>
  </ol>
  <p class="odp-note">記得：你要先按喜歡，對方才看得到你。隱身時，只有你按過喜歡的人看得到你。</p>
</section>`;
}

// v1.3 2-3：點數用途（扣點數字照 App 現行：探索區愛心 150、重啟聊天室 49；App 改價這裡要跟著改）
export const POINT_USES = [
  "探索區看到心動的人，送愛心主動認識（每顆 150 點）",
  "聊天室過期了還想再聊，重新開啟（每次 49 點）",
  "見面邀約要改時間或取消的時候",
];
export function renderPointUses() {
  return `<p class="odp-uses-title">橘子點數可以用在</p>
  <ul class="odp-uses">${POINT_USES.map((t) => `<li>${e(t)}</li>`).join("")}</ul>`;
}

// 加購區外框；內容由 renderOfferBody 依狀態更新（卡片 iframe 在 #odp-offer-card，只 render 一次）
export function renderOffer(offer, selectedPoints, secondsLeft) {
  const packs = offer.packs || [];
  const sel = packs.find((p) => p.points === selectedPoints);
  return `
<section id="odp-offer" class="odp-offer">
  <div class="odp-offer-top"><span class="odp-tag">白金會員加購</span><span class="odp-countdown">這個價格還有 <b id="odp-cd">${formatCountdown(secondsLeft)}</b></span></div>
  <h3 class="odp-h3">橘子點數 8 折</h3>
  ${renderPointUses()}
  <div class="odp-packs" role="radiogroup">
    ${packs.map((p) => `<label class="odp-pack${p.points === selectedPoints ? " sel" : ""}"><input type="radio" name="odp-pack" value="${p.points}"${p.points === selectedPoints ? " checked" : ""}>
      <span class="odp-pack-pts">${formatTwd(p.points)} 點</span><span class="odp-pack-price">${priceText(p.price)}</span><span class="odp-pack-list">App 內 ${formatTwd(p.list_price)} 元</span></label>`).join("")}
  </div>
  <div id="od-card" class="odp-card"><div id="card-number"></div><div id="card-expiration-date"></div><div id="card-ccv"></div></div>
  <button type="button" id="odp-buy" class="odp-btn" disabled>${e(buyButtonText(sel))}</button>
  <button type="button" id="odp-skip" class="odp-btn odp-btn-secondary">先不用，看下一步</button>
  <p id="odp-offer-err" class="odp-err" role="alert"></p>
</section>`;
}

export function renderHead(state, res) {
  const phone = e(formatMaskedPhone(res.phone_masked));
  if (state === "t1") {
    const dl = deferredLine(res);
    return `<h2 class="odp-title">付款完成</h2><p class="odp-sub">白金方案已經加到 ${phone} 這個帳號。</p>${dl ? `<p class="odp-sub">${e(dl)}</p>` : ""}`;
  }
  // granting：付款完成、白金正在開通
  return `<h2 class="odp-title">付款完成，白金正在開通</h2><p class="odp-sub">通常幾分鐘內就會完成，開好後我們會傳簡訊給你。</p>`;
}

export function renderSimple(state, res, cfg) {
  const phone = e(formatMaskedPhone((res && res.phone_masked) || ""));
  switch (state) {
    case "t2":
      return `<h2 class="odp-title">付款確認中</h2><p class="odp-sub">我們正在確認付款結果，通常幾秒鐘就好。</p><div class="odp-spinner" aria-hidden="true"></div>`;
    case "t2_timeout":
      return `<h2 class="odp-title">付款確認中</h2><p class="odp-sub">還在確認中，你可以先關掉這個頁面。完成後，我們會傳簡訊到 ${phone}。</p>
<button type="button" class="odp-btn" data-act="reload">重新整理</button>`;
    case "t3":
      return `<h2 class="odp-title">這次付款沒有成功</h2><p class="odp-sub">卡片沒有被扣款。你可以換一張卡再試一次，或聯繫發卡銀行。</p>
<a class="odp-btn" href="${e(cfg.checkoutPath)}?retry=1">再試一次</a>`;
    case "refunded":
      return `<h2 class="odp-title">這筆訂單已經退費</h2><p class="odp-sub">白金方案和隱身已經關閉。有問題可以在 LINE 找我們。</p>`;
    default: // not_found
      return `<h2 class="odp-title">找不到這筆訂單</h2><p class="odp-sub">請確認連結是否正確，或加入 LINE 官方帳號 @orangedate 請我們協助。</p>
<a class="odp-btn" href="${e(cfg.landingPath)}">回到白金方案介紹</a>`;
  }
}

export const THANKS_STYLES = `
  .odp-h3 { font-size: 1.15rem; font-weight: 700; margin: 4px 0 8px; }
  .odp-offer { border: 2px solid #ff6b35; border-radius: 14px; padding: 16px; margin: 20px 0; }
  .odp-offer-top { display: flex; justify-content: space-between; align-items: center; gap: 8px; flex-wrap: wrap; }
  .odp-tag { background: #ff6b35; color: #fff; border-radius: 999px; padding: 2px 10px; font-size: .82rem; font-weight: 700; }
  .odp-countdown { font-size: .9rem; color: #a13c12; }
  .odp-countdown b { font-variant-numeric: tabular-nums; }
  .odp-uses-title { margin: 4px 0 4px; font-weight: 700; color: #555; font-size: .92rem; }
  .odp-uses { list-style: none; padding: 0; margin: 0 0 8px; }
  .odp-uses li { position: relative; padding-left: 1.6em; margin: 4px 0; color: #555; font-size: .92rem; }
  .odp-uses li::before { content: ""; position: absolute; left: .3em; top: .35em; width: .45em; height: .8em;
    border: solid #ff6b35; border-width: 0 2.5px 2.5px 0; transform: rotate(45deg); }
  .odp-packs { display: flex; flex-direction: column; gap: 8px; margin: 12px 0; }
  .odp-pack { display: grid; grid-template-columns: auto 1fr auto; grid-template-rows: auto auto; column-gap: 10px; align-items: center;
    border: 1px solid #ddd; border-radius: 10px; padding: 10px 12px; cursor: pointer; }
  .odp-pack.sel { border-color: #ff6b35; box-shadow: 0 0 0 2px rgba(255,107,53,.2); }
  .odp-pack input { grid-row: 1 / span 2; }
  .odp-pack-pts { font-weight: 700; }
  .odp-pack-price { font-weight: 700; color: #ff6b35; text-align: right; white-space: nowrap; }
  .odp-pack-list { grid-column: 3; color: #999; font-size: .8rem; text-decoration: line-through; text-align: right; }
  .odp-card { display: flex; flex-direction: column; gap: 10px; margin: 12px 0 4px; }
  .odp-card > div { min-height: 44px; }
  .odp-purchased { background: #f1f8f1; border-radius: 10px; padding: 12px 14px; margin: 20px 0; font-weight: 700; }
  .odp-steps { padding-left: 1.3em; margin: 8px 0; }
  .odp-steps li { margin: 0 0 14px; }
  .odp-steps p { margin: 2px 0 0; }
  .odp-badges { display: flex; gap: 10px; flex-wrap: wrap; margin-top: 8px; }
  .odp-badges img { height: 44px; width: auto; display: block; }
  .odp-qr { margin-top: 8px; }
  .odp-qr img { width: 128px; height: 128px; display: block; }
  .odp-spinner { width: 32px; height: 32px; margin: 16px auto; border: 3px solid #ffe3d6; border-top-color: #ff6b35; border-radius: 50%; animation: odp-spin 1s linear infinite; }
  @keyframes odp-spin { to { transform: rotate(360deg); } }
`;

// ============================================================================
// Browser glue（vitest/node 略過）
// ============================================================================
async function initPlatinumThanks() {
  const root = document.querySelector("#od-platinum-thanks");
  if (!root) return;
  const CFG = readConfig(window.OD_PLATINUM);
  const API = createApi(resolveApiBase(CFG.apiBase));
  const ua = navigator.userAgent;
  const device = detectDevice(ua, window.innerWidth);
  const inApp = detectInAppBrowser(ua);
  let savedAttr = {};
  try { savedAttr = captureAttribution(location.search, location.href, sessionStorage); } catch (_) {}
  const tracker = createTracker(window, () => commonProps({ device, inAppBrowser: inApp, saved: savedAttr, env: CFG.env }));
  const track = tracker.track;
  tracker.register();
  let ls = null; try { ls = window.localStorage; } catch (_) {}

  if (!document.getElementById("odp-styles")) {
    const s = document.createElement("style");
    s.id = "odp-styles"; s.textContent = BASE_STYLES + THANKS_STYLES;
    document.head.appendChild(s);
  }
  root.classList.add("odp-root");
  const navPad = () => applyNavOffset(root, { basePx: 16 });
  navPad(); window.addEventListener("resize", navPad);

  root.innerHTML = `${SHELL_HEADER()}<div id="odp-main"></div>${lineHelp("thanks")}`;
  const main = root.querySelector("#odp-main");
  const $ = (sel) => root.querySelector(sel);
  root.addEventListener("click", (ev) => {
    const t = ev.target.closest ? ev.target : null;
    if (!t) return;
    const badge = t.closest("a[data-store]");
    if (badge) track("platinum_app_download_clicked", { store: badge.getAttribute("data-store"), page: badge.getAttribute("data-page") });
    const line = t.closest("a[data-line]");
    if (line) track("platinum_line_clicked", { page: line.getAttribute("data-line") });
    if (t.closest('[data-act="reload"]')) location.reload();
  });

  // ---- 點數加購狀態（要在 render 之前宣告）----
  const card = createCard91();
  let cd = null;
  const ost = { offer: null, fetchedAt: 0, selected: null, cardOk: false, busy: false, viewedTracked: false, rendered: false };
  const secondsLeft = () => offerSecondsLeft(ost.offer, Date.now() - ost.fetchedAt);

  const params = new URLSearchParams(location.search);
  let token = params.get("order");
  if (!token) { main.innerHTML = renderSimple("not_found", null, CFG); return; }

  const getStatus = async (tk) => (await API(`/orders/status/${encodeURIComponent(tk)}/`, { method: "GET" })).body;
  const getPointsStatus = async (tk) => (await API(`/points-orders/status/${encodeURIComponent(tk)}/`, { method: "GET" })).body;

  main.innerHTML = renderSimple("t2", null, CFG);

  // 加購單 3D 驗證導回：token 是加購單 → 換成母單，並記下要追的加購單
  let pointsToken = null;
  try {
    const first = await getStatus(token);
    if (first && first.code === "order_not_found") {
      const p = await getPointsStatus(token);
      if (p && p.parent_order_token) {
        pointsToken = token; token = p.parent_order_token;
        history.replaceState(null, "", `${location.pathname}?order=${encodeURIComponent(token)}`);
      }
    }
  } catch (_) { /* 交給下面的輪詢 */ }

  const res = await pollUntil(() => getStatus(token), isThanksDone, POLL);
  render(res, !!res.timedOut);

  function render(res, timedOut) {
    const state = thanksState(res, timedOut);
    if (state !== "t1" && state !== "granting") { main.innerHTML = renderSimple(state, res, CFG); return; }

    // Meta Pixel Purchase：同一單號只送一次（localStorage）
    purchaseOnce(window, ls, res.merchant_order_id, { value: res.amount || PRICE_TWD, currency: "TWD" });
    track("platinum_thanks_viewed", { grant_status: res.grant_status });

    const phoneMasked = formatMaskedPhone(res.phone_masked);
    main.innerHTML = `${renderHead(state, res)}<div id="odp-offer-slot"></div>${renderNextSteps({ phoneMasked, device, cfg: CFG })}`;
    if (pointsToken) followPoints(pointsToken); // 加購單剛從 3D 驗證回來：先確認那筆，不重複顯示加購區
    else mountOffer(res.points_offer, Date.now());
  }


  function showPurchased(points) {
    clearInterval(cd);
    ost.rendered = false;
    $("#odp-offer-slot").innerHTML = `<p class="odp-purchased">${e(purchasedText(points))}</p>`;
  }
  function hideOffer() { clearInterval(cd); ost.rendered = false; $("#odp-offer-slot").innerHTML = ""; }

  function mountOffer(offer, fetchedAt) {
    ost.offer = offer; ost.fetchedAt = fetchedAt;
    const mode = offerMode(offer, secondsLeft());
    if (mode === "purchased") { showPurchased(offer.purchased_points); return; }
    if (mode === "hidden") { hideOffer(); return; }
    if (ost.rendered) return; // 已經畫過：只更新倒數基準，不重畫（重畫會毀掉 91APP 卡片 iframe）
    ost.rendered = true;
    ost.selected = ost.selected || defaultPack(offer);
    $("#odp-offer-slot").innerHTML = renderOffer(offer, ost.selected, secondsLeft());
    if (!ost.viewedTracked) { ost.viewedTracked = true; track("platinum_points_offer_viewed", { seconds_left: secondsLeft() }); }

    clearInterval(cd);
    cd = setInterval(() => {
      const left = secondsLeft();
      if (left <= 0 && !ost.busy) { hideOffer(); return; } // 時間到：整區收起，不顯示「已過期」
      const el = $("#odp-cd"); if (el) el.textContent = formatCountdown(left);
    }, 1000);

    $("#odp-offer").querySelectorAll('input[name="odp-pack"]').forEach((r) => r.addEventListener("change", () => {
      ost.selected = Number(r.value);
      $("#odp-offer").querySelectorAll(".odp-pack").forEach((l) => l.classList.toggle("sel", l.contains(r)));
      $("#odp-buy").textContent = buyButtonText(offer.packs.find((p) => p.points === ost.selected));
      track("platinum_points_pack_selected", { points: ost.selected });
    }));
    $("#odp-skip").addEventListener("click", () => {
      track("platinum_points_offer_skipped", { seconds_left: secondsLeft() });
      $("#odp-next").scrollIntoView({ behavior: "smooth", block: "start" });
    });
    $("#odp-buy").addEventListener("click", buyPoints);

    if (!card.available) { $("#odp-offer-err").textContent = "付款元件載入失敗，請重新整理頁面"; return; }
    card.setup(CFG.publishableKey || "", CFG.env || "sandbox");
    card.mount();
    card.onUpdate((u) => { ost.cardOk = !!(u && u.canGetToken); refreshBuy(); });
    refreshBuy();
  }
  function refreshBuy() {
    const b = $("#odp-buy"); if (b) b.disabled = !(ost.cardOk && !ost.busy && ost.selected);
  }

  async function refreshOffer() {
    try { const r = await getStatus(token); if (r && r.status === "paid") mountOffer(r.points_offer, Date.now()); } catch (_) {}
  }

  async function buyPoints() {
    if (ost.busy) return;
    const pack = ost.offer.packs.find((p) => p.points === ost.selected);
    if (!pack) return;
    const btn = $("#odp-buy"); const errEl = $("#odp-offer-err");
    ost.busy = true; btn.disabled = true; btn.textContent = "處理中…"; errEl.textContent = "";
    track("platinum_points_buy_clicked", { points: pack.points, price: pack.price });
    const restore = () => { ost.busy = false; const b = $("#odp-buy"); if (b) b.textContent = buyButtonText(pack); refreshBuy(); };
    try {
      const txnToken = await card.getTxnToken();
      if (!txnToken) { errEl.textContent = "信用卡資訊有誤，請確認卡號、有效期限與末三碼"; restore(); return; }
      const r = pointsOrderRoute(await API("/points-orders/", {
        method: "POST", body: JSON.stringify({ order_token: token, points: pack.points, txn_token: txnToken }),
      }));
      switch (r.action) {
        case "paid": pointsPaid(r.orderId, r.amount, r.points); return;
        case "redirect": window.location.href = r.url; return;
        case "poll": restore(); followPoints(r.orderToken); return;
        case "expired": restore(); hideOffer(); return;
        case "refresh": restore(); await refreshOffer(); return;
        case "pending":
          restore();
          errEl.innerHTML = `你有一筆加購付款還沒完成，<a href="${e(CFG.thanksPath)}?order=${encodeURIComponent(r.orderToken)}">查看付款結果</a>`;
          return;
        default: errEl.textContent = r.message; restore();
      }
    } catch (err) {
      console.error("points-orders", err);
      errEl.textContent = GENERIC_BUSY; restore();
    }
  }

  function pointsPaid(orderId, amount, points) {
    purchaseOnce(window, ls, orderId, { value: amount, currency: "TWD", content_name: "points_offer" });
    showPurchased(points);
  }

  // 加購單輪詢（3D 驗證導回或 pending 無 redirect）
  async function followPoints(tk) {
    const slot = $("#odp-offer-slot");
    if (!$("#odp-offer") && slot) slot.innerHTML = `<p class="odp-help">正在確認加購付款…</p>`;
    const p = await pollUntil(() => getPointsStatus(tk), isPointsDone, POLL);
    if (p.status === "paid") { pointsPaid(p.merchant_order_id, p.amount, p.points); return; }
    if (p.status === "failed" || p.status === "expired") {
      await refreshOffer();
      const err = $("#odp-offer-err");
      if (err) err.textContent = DECLINED_COPY;
      return;
    }
    if (p.timedOut) { if (slot && !$("#odp-offer")) slot.innerHTML = `<p class="odp-help">加購付款還在確認中，完成後登入 App 就會看到點數。</p>`; return; }
    await refreshOffer();
  }
}

if (typeof document !== "undefined") {
  if (document.readyState !== "loading") initPlatinumThanks();
  else document.addEventListener("DOMContentLoaded", initPlatinumThanks);
}
