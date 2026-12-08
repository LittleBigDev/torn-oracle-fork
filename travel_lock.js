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

  // Blocage : écouteurs sur window, en capture, donc avant tout écouteur de Torn (React l'écoute à la racine de
  // l'application). Souris, tactile et clavier. Le bouton reste actif (pas de disabled) : il garde la même bulle
  // au survol que les autres boutons du panneau
  function guard(e) {
    if (!reason) return;
    const btn = travelButton();
    if (!btn || !(e.target instanceof Node) || !btn.contains(e.target)) return;
    if (e.type === "keydown" && e.key !== "Enter" && e.key !== " ") return;
    e.preventDefault();
    e.stopImmediatePropagation();
  }

  function paint() {
    const btn = travelButton();
    if (!btn) return;
    // Comparé avant d'écrire : l'observateur réagit à ses propres changements
    const opacity = reason ? "0.45" : "", cursor = reason ? "not-allowed" : "";
    if (btn.style.opacity !== opacity) btn.style.opacity = opacity;
    if (btn.style.cursor !== cursor) btn.style.cursor = cursor;
    if (btn.getAttribute("aria-disabled") !== (reason ? "true" : null)) {
      if (reason) btn.setAttribute("aria-disabled", "true");
      else btn.removeAttribute("aria-disabled");
    }
    if ((btn.getAttribute("title") || "") !== reason) {
      if (reason) btn.title = reason;
      else btn.removeAttribute("title");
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
    for (const type of ["pointerdown", "pointerup", "mousedown", "mouseup", "touchstart", "touchend", "click",
                        "dblclick", "keydown", "keyup"]) {
      window.addEventListener(type, guard, { capture: true, passive: false });
    }
    new MutationObserver(paint).observe(document.body, { childList: true, subtree: true });
  }

  return { start, update };
})();

