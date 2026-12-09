// Creator Studio guided tutorial — explains the how AND the why.
// Runs once for first-time creators (localStorage flag), restartable from Help.

import { state } from "./state.js?v={{BUILD_STAMP}}";

const STEPS = [
  {
    sel: "#studio-tabs .tab[data-tab=overview]",
    title: "Welcome to your studio",
    why: "Here's the part most platforms get wrong: when someone buys your work, the money goes straight to your wallet. Not next month. Not after a threshold. We never hold it for you.",
    how: "These tiles are your quick pulse on sales. The button pulls your full numbers, and a quick security check confirms it's really you.",
  },
  {
    sel: "#studio-tabs .tab[data-tab=publish]",
    title: "Publishing",
    why: "When you publish here, your file gets encrypted and stored somewhere permanent. Nobody can take it down. Not a hosting company, not us, not anyone.",
    how: "Fill in the basics, drop your file in, set your price. The payout address is optional; most creators just leave it on their own wallet.",
  },
  {
    sel: "#studio-tabs .tab[data-tab=titles]",
    title: "Your works",
    why: "Your price is yours. We will never put your work on sale behind your back or change what you charge.",
    how: "If you want to adjust a price later, the button is right there and it takes effect immediately.",
  },
  {
    sel: "#studio-tabs .tab[data-tab=collections]",
    title: "Collections",
    why: "A bundle is just your own pricing choice, like selling a boxed set at the register. The discount stays at whatever you set, for as long as you set it.",
    how: "Pick your titles, slide the discount where you want it, save. Buyers see the savings spelled out plainly.",
  },
  {
    sel: "#studio-tabs .tab[data-tab=identity]",
    title: "Identity",
    why: "Lots of creators use artist names or stage names, and that's completely fine here. People will know you by whatever name you give them.",
    how: "Your name and tagline appear on your public page. Take a look with the button below once you've set it.",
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
    <div class="steps">${step.title}</div>
    <h3>${step.title}</h3>
    <p>${step.why}</p>
    <p style="margin-top:.45rem">${step.how}</p>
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
  // One-time tour: ANY exit (Done or Skip) marks it seen — only the explicit
  // "Replay tour" button (force=true) can show it again.
  localStorage.setItem("frehold.studioTutorialDone", "1");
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
