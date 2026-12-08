// Fork : agence de voyage, bouton TRAVEL bloqué tant que le self-hosp et le med-out du trip kit (onglet Assist)
// ne sont pas tous rangés dans la valise. Sans self-hosp ni med-out configurés, comportement natif.
// Valise pleine avec au moins un exemplaire rangé : compté comme fait, comme le fait Assist ("Trip kit packed").
// Assist.paint appelle update() à chaque relecture de la page ; le bouton, redessiné par Torn, est repris
// par un MutationObserver.
const TravelLock = (() => {
  "use strict";

  let reason = "";

  function travelButton() {
    // Premier bouton du panneau = « Change preset » ou « Open bazaar » du fork quand ils sont là : chercher TRAVEL
    return [...document.querySelectorAll('[class*="departPanel"] > button.torn-btn')]
      .find((b) => /^travel$/i.test(b.textContent.trim())) || null;
  }

  // Bloque le clic avant React (écouteur à la racine, en phase de remontée)
  function block(e) {
    if (!reason) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    // Torn PDA : pas de survol, la raison s'affiche au clic
    const btn = e.currentTarget;
    if (!btn.nextElementSibling || !btn.nextElementSibling.classList.contains("o-travel-lock")) {
      const note = document.createElement("div");
      note.className = "o-travel-lock";
      note.style.cssText = "margin-top: 6px; font-size: 12px; color: var(--default-red-color, #d83500);";
      btn.after(note);
    }
    btn.nextElementSibling.textContent = reason;
  }

  function paint() {
    const btn = travelButton();
    if (!btn) return;
    if (!btn.dataset.forkLock) {
      btn.dataset.forkLock = "1";
      btn.addEventListener("click", block, true);
    }
    btn.setAttribute("aria-disabled", reason ? "true" : "false");
    btn.style.opacity = reason ? "0.45" : "";
    btn.style.cursor = reason ? "not-allowed" : "";
    if (reason) btn.title = reason;
    else btn.removeAttribute("title");
    const note = btn.nextElementSibling;
    if (note && note.classList.contains("o-travel-lock")) {
      if (reason) note.textContent = reason;
      else note.remove();
    }
  }

  function update(f) {
    const kit = f.mode === "agency" && f.kit;
    const missing = [];
    if (kit && f.carried) {
      for (const [ref, n] of [[kit.hosp, kit.hosps], [kit.med, kit.meds]]) {
        if (!ref || !(n > 0)) continue;
        const have = f.carried.filter((name) => name === ref.name).length;
        if (have >= n || (have > 0 && f.room !== null && f.room <= 0)) continue;
        missing.push((n - have) + " " + ref.name);
      }
    }
    reason = missing.length ? "Pack your trip kit first: " + missing.join(", ") + " missing (Assist tab)." : "";
    paint();
  }

  function start() {
    new MutationObserver(paint).observe(document.body, { childList: true, subtree: true });
  }

  return { start, update };
})();

