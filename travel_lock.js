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

  // Garde-fou si Torn réactive le bouton entre deux relectures : écouteurs sur window, en capture, donc avant
  // ceux de React (racine de l'application) ; souris, tactile et clavier
  function guard(e) {
    if (!reason) return;
    const btn = travelButton();
    if (!btn || !(e.target instanceof Node) || !btn.contains(e.target)) return;
    e.preventDefault();
    e.stopImmediatePropagation();
  }

  function paint() {
    const btn = travelButton();
    if (!btn) return;
    // disabled : plus aucun clic ni touche ; comparé avant d'écrire, l'observateur réagit à ses propres changements
    // Réactivé seulement si c'est le fork qui l'a désactivé (Torn peut le désactiver lui-même)
    if (reason && !btn.disabled) {
      btn.disabled = true;
      btn.dataset.forkLocked = "1";
    } else if (!reason && btn.dataset.forkLocked) {
      delete btn.dataset.forkLocked;
      btn.disabled = false;
    }
    const opacity = reason ? "0.45" : "", cursor = reason ? "not-allowed" : "";
    if (btn.style.opacity !== opacity) btn.style.opacity = opacity;
    if (btn.style.cursor !== cursor) btn.style.cursor = cursor;
    if ((btn.getAttribute("title") || "") !== reason) {
      if (reason) btn.title = reason;
      else btn.removeAttribute("title");
    }
    // Raison toujours affichée sous les boutons (bouton désactivé : pas de clic, et pas de survol sur Torn PDA)
    const panel = btn.parentElement;
    let note = panel.nextElementSibling;
    if (!note || !note.classList.contains("o-travel-lock")) note = null;
    if (!reason) { if (note) note.remove(); return; }
    if (!note) {
      note = document.createElement("div");
      note.className = "o-travel-lock";
      note.style.cssText = "margin: 6px 0; text-align: right; font-size: 12px; color: var(--default-red-color, #d83500);";
      panel.after(note);
    }
    if (note.textContent !== reason) note.textContent = reason;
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
    for (const type of ["pointerdown", "mousedown", "click", "keydown"]) window.addEventListener(type, guard, true);
    new MutationObserver(paint).observe(document.body,
      { childList: true, subtree: true, attributes: true, attributeFilter: ["disabled"] });
  }

  return { start, update };
})();

