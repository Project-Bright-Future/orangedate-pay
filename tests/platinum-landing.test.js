import { describe, it, expect, vi } from "vitest";
import {
  LANDING_COPY, saleStateFromResponse, fetchSaleState, landingView, checkoutHref, pageKind, applyLandingView,
} from "../src/platinum-landing.js";

describe("sale-status 回應 → state", () => {
  it("五種 state 照收；壞值／非 200 → open", () => {
    for (const s of ["open", "sold_out", "ended", "not_started", "disabled"]) {
      expect(saleStateFromResponse({ httpStatus: 200, body: { sale_open: s === "open", state: s } })).toBe(s);
    }
    expect(saleStateFromResponse({ httpStatus: 200, body: { state: "weird" } })).toBe("open");
    expect(saleStateFromResponse({ httpStatus: 500, body: { state: "sold_out" } })).toBe("open");
    expect(saleStateFromResponse(null)).toBe("open");
  });
  it("fetchSaleState：成功回 state、例外回 open", async () => {
    expect(await fetchSaleState(async () => ({ httpStatus: 200, body: { state: "sold_out" } }))).toBe("sold_out");
    expect(await fetchSaleState(async () => { throw new Error("network"); })).toBe("open");
  });
  it("fetchSaleState：3 秒逾時 → open", async () => {
    vi.useFakeTimers();
    try {
      const p = fetchSaleState(() => new Promise(() => {}));
      await vi.advanceTimersByTimeAsync(3000);
      expect(await p).toBe("open");
    } finally { vi.useRealTimers(); }
  });
});

describe("state → 畫面（1-3 表格，逐字）", () => {
  it("open", () => {
    expect(landingView("open")).toEqual({ cta: "checkout", quota: "2026年白金方案限額 300 位，額滿就停止銷售", closedNote: null });
  });
  it("sold_out", () => {
    expect(landingView("sold_out")).toEqual({
      cta: "app", quota: "2026年白金方案 300 位已經額滿",
      closedNote: "今年的 300 個名額已經額滿，謝謝大家的支持。想了解白金，可以在 App 的會員方案查看。",
    });
  });
  it.each(["ended", "not_started", "disabled"])("%s：限額整行不顯示", (s) => {
    expect(landingView(s)).toEqual({ cta: "app", quota: null, closedNote: "這次的官網方案已經結束，想了解白金，可以在 App 的會員方案查看。" });
  });
  it("按鈕字", () => expect(LANDING_COPY.ctaApp).toBe("打開 App 看看"));
});

describe("結帳連結保留 query string", () => {
  it("有／無 query", () => {
    expect(checkoutHref("/platinum-checkout", "?utm_source=fb&fbclid=x")).toBe("/platinum-checkout?utm_source=fb&fbclid=x");
    expect(checkoutHref("/platinum-checkout", "")).toBe("/platinum-checkout");
    expect(checkoutHref("/c?a=1", "?b=2")).toBe("/c?a=1&b=2");
  });
  it("頁面種類", () => {
    expect(pageKind("refund")).toBe("refund");
    expect(pageKind(null)).toBe("landing");
  });
});

// 最小 DOM 假物件
function el(tag, attrs = {}, child = null) {
  const a = { ...attrs };
  return {
    tagName: tag, textContent: "原本的字", hidden: false, style: { display: "" }, child,
    getAttribute: (k) => (k in a ? a[k] : null),
    setAttribute: (k, v) => { a[k] = String(v); },
    removeAttribute: (k) => { delete a[k]; },
    querySelector: (sel) => (sel === "[data-od-cta-label]" ? child : null),
    attrs: a,
  };
}
function fakeDoc(nodes) {
  return { querySelectorAll: (sel) => nodes[sel] || [] };
}

describe("applyLandingView", () => {
  const opts = { checkoutPath: "/platinum-checkout", search: "?utm_source=ig", onelink: "https://ol/p" };
  it("open：按鈕連結帶 query、限額顯示 open 文字、說明隱藏", () => {
    const cta = el("A", { href: "#", "data-od-cta": "hero" });
    const quota = el("DIV"); const note = el("DIV");
    applyLandingView(fakeDoc({ "[data-od-cta]": [cta], "[data-od-quota]": [quota], "[data-od-closed-note]": [note] }), landingView("open"), opts);
    expect(cta.attrs.href).toBe("/platinum-checkout?utm_source=ig");
    expect(cta.textContent).toBe("原本的字");
    expect(quota.textContent).toBe("2026年白金方案限額 300 位，額滿就停止銷售");
    expect(note.style.display).toBe("none");
  });
  it("open：頁內錨點（#buy）保留，不改成結帳頁", () => {
    const cta = el("A", { href: "#buy", "data-od-cta": "header" });
    applyLandingView(fakeDoc({ "[data-od-cta]": [cta] }), landingView("open"), opts);
    expect(cta.attrs.href).toBe("#buy");
    expect(cta.attrs["data-od-cta-mode"]).toBe("scroll");
  });
  it("sold_out：錨點按鈕也換成打開 App", () => {
    const cta = el("A", { href: "#buy", "data-od-cta": "header" });
    applyLandingView(fakeDoc({ "[data-od-cta]": [cta] }), landingView("sold_out"), opts);
    expect(cta.attrs.href).toBe("https://ol/p");
  });
  it("sold_out：按鈕換字（有 label 子元素就換子元素）、連 OneLink、說明顯示", () => {
    const label = el("DIV");
    const cta = el("A", { href: "/x", target: "_blank", "data-od-cta": "buy" }, label);
    const quota = el("DIV"); const note = el("DIV", { "data-od-display": "flex" });
    applyLandingView(fakeDoc({ "[data-od-cta]": [cta], "[data-od-quota]": [quota], "[data-od-closed-note]": [note] }), landingView("sold_out"), opts);
    expect(label.textContent).toBe("打開 App 看看");
    expect(cta.textContent).toBe("原本的字");
    expect(cta.attrs.href).toBe("https://ol/p");
    expect(cta.attrs.target).toBeUndefined();
    expect(quota.textContent).toBe("2026年白金方案 300 位已經額滿");
    expect(note.textContent).toBe(LANDING_COPY.noteSoldOut);
    expect(note.style.display).toBe("flex");
  });
  it("ended：限額隱藏", () => {
    const cta = el("A", { "data-od-cta": "header" });
    const quota = el("DIV"); const note = el("DIV");
    applyLandingView(fakeDoc({ "[data-od-cta]": [cta], "[data-od-quota]": [quota], "[data-od-closed-note]": [note] }), landingView("ended"), opts);
    expect(cta.textContent).toBe("打開 App 看看");
    expect(quota.style.display).toBe("none");
    expect(note.textContent).toBe(LANDING_COPY.noteEnded);
    expect(note.style.display).toBe("block");
  });
});
