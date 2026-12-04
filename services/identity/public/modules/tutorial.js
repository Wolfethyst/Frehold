// Creator Studio guided tutorial — explains the how AND the why.
// Runs once for first-time creators (localStorage flag), restartable from Help.

import { state } from "./state.js";

const STEPS = [
  {
    sel: "#studio-tabs .tab[data-tab=overview]",
    title: "Overview",
    why: "Sales pay out instantly — USDC lands in your wallet the moment each purchase confirms. There's no payout queue because the platform never holds your money.",
    how: "Stat tiles and your last 14 days at a glance. Press “Load sales & royalties” to see full detail (one signature confirms it's you).",
  },
  {
    sel: "#studio-tabs .tab[data-tab=publish]",
    title: "Publish",
    why: "Your file is encrypted and stored on permanent infrastructure that no company — including Frehold — can delete or edit. Nobody can take it down, ever.",
    how: "Pick a kind, upload the file, set your price. The payout address defaults to your wallet, so most creators never touch it.",
  },
  {
    sel: "#studio-tabs .tab[data-tab=titles]",
    title: "Titles",
    why: "You reprice freely, forever. Prices on Frehold only change because you changed them — the platform never runs sales on your work.",
    how: "Reprice anytime with one click; changes apply immediately.",
  },
  {
    sel: "#studio-tabs .tab[data-tab=collections]",
    title: "Collections",
    why: "Bundles are your pricing decision, not a promotion — a series discount you set and keep set, priced honestly against the sum of its parts.",
    how: "Pick your titles, drag the discount slider, save. Readers see the savings math right in the store.",
  },
  {
    sel: "#studio-tabs .tab[data-tab=identity]",
    title: "Identity",
    why: "Pen names are welcome — readers know you by your name, not your wallet address.",
    how: "Name and tagline show on your public page. Check it with “View public page.”",
  },
];

let active = null; // { idx, rect }
let veilEl, popEl;

function ensureDom() {
  veilEl = document.getElementById("tut-veil");
  if (!popEl) {
    popEl = document.createElement("div");
    popEl.className = "tut-pop";
    popEl.style.position = "fixed";
    document.body.appendChild(popEl);
  }
}

function placePop() {
  const step = STEPS[active.idx];
  const target = document.querySelector(step.sel);
  if (target) {
    const r = target.getBoundingClientRect();
    // Position below the tab bar by default; flip above if not enough room.
    let top = r.bottom + 12;
    if (top + 220 > innerHeight) top = Math.max(12, r.top - 230);
    popEl.style.left = Math.min(Math.max(12, r.left - 40), innerWidth - 360) + "px";
    popEl.style.top = top + "px";
  } else {
    popEl.style.left = (innerWidth - 360) / 2 + "px";
    popEl.style.top = "120px";
  }
}

function render() {
  ensureDom();
  const step = STEPS[active.idx];
  const target = document.querySelector(step.sel);
  // Tabs must be visible: force dashboard pane visible if the user jumped tabs.
  veilEl.classList.add("on");
  popEl.innerHTML = `
    <div class="steps">Step ${active.idx + 1} of ${STEPS.length} · ${step.title}</div>
    <h3>${step.title}</h3>
    <p><b>Why:</b> ${step.why}</p>
    <p style="margin-top:.45rem"><b>How:</b> ${step.how}</p>
    <div class="tut-row">
      <div class="tut-dot">${STEPS.map((_, i) =>
        `<span${i === active.idx ? ' class="on"' : ""}></span>`).join("")}</div>
      <div style="display:flex;gap:.8rem;align-items:center">
        <button class="skip" data-act="skip">Skip tour</button>
        ${active.idx > 0 ? `<button class="ghost" style="padding:.4rem .8rem;font-size:.82rem" data-act="prev">Back</button>` : ""}
        <button class="primary" style="padding:.4rem .9rem;font-size:.82rem" data-act="next">
          ${active.idx === STEPS.length - 1 ? "Done" : "Next"}</button>
      </div>
    </div>`;
  popEl.querySelectorAll("[data-act]").forEach((b) =>
    (b.onclick = () => act(b.dataset.act)));
  placePop();
}

function act(a) {
  if (a === "skip") return end(false);
  if (a === "prev") { active.idx = Math.max(0, active.idx - 1); return render(); }
  if (a === "next") {
    if (active.idx === STEPS.length - 1) return end(true);
    active.idx++;
    // Make sure the target tab is switched to so its pane is visible.
    switchTab(STEPS[active.idx].sel);
    render();
  }
}

function switchTab(sel) {
  const m = sel.match(/data-tab=(\w+)/);
  if (!m) return;
  const btn = document.querySelector(`#studio-tabs .tab[data-tab=${m[1]}]`);
  if (btn) btn.click();
}

function end(completed) {
  veilEl.classList.remove("on");
  if (popEl) popEl.remove();
  popEl = null;
  if (completed) localStorage.setItem("frehold.studioTutorialDone", "1");
  active = null;
}

export function startStudioTour(force = false) {
  if (!state.walletAddr) return;
  if (!force && localStorage.getItem("frehold.studioTutorialDone")) return;
  active = { idx: 0 };
  switchTab(STEPS[0].sel);
  render();
}

export function tutorialDone() {
  return !!localStorage.getItem("frehold.studioTutorialDone");
}
