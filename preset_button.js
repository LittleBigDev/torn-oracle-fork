// Fork : agence de voyage, bouton « Change preset » à gauche de « Open bazaar » (ou de TRAVEL) : ouvre le panneau
// (déplié s'il était replié), onglet Settings, section Options dépliée, et fait défiler jusqu'aux presets.
// ViewSettings.reveal ouvre la section du réglage donné : « collapsed » est un réglage caché de la section Options.
const PresetButton = (() => {
  "use strict";

  function travelButton() {
    // Premier bouton du panneau = « Change preset » ou « Open bazaar » du fork quand ils sont là : chercher TRAVEL
    return [...document.querySelectorAll('[class*="departPanel"] > button.torn-btn')]
      .find((b) => /^travel$/i.test(b.textContent.trim())) || null;
  }

  function open() {
    if (Settings.get("collapsed")) {
      Panel.applyCollapsed(false);
      Settings.set("collapsed", false);
    }
    ViewSettings.reveal("collapsed");
    const box = Panel.paneFor("settings")?.querySelector("[data-fork-presets]");
    (box?.previousElementSibling || box)?.scrollIntoView({ block: "start", behavior: "smooth" });
  }

  function paint() {
    const travel = travelButton();
    if (!travel || document.querySelector(".o-preset-open")) return;
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "torn-btn o-preset-open";
    btn.style.marginRight = "8px";
    btn.title = "Settings, Options: your presets";
    btn.textContent = "Change preset";
    btn.addEventListener("click", open);
    (document.querySelector(".o-bazaar-open") || travel).before(btn);
  }

  function start() {
    new MutationObserver(paint).observe(document.body, { childList: true, subtree: true });
    paint();
  }

  return { start };
})();

