# Torn Oracle: Travel - fork Workaround

*[Version française](#version-francaise)*

Fork of **Torn Oracle: Travel** (author: Ruinbringer, license GPL-3.0-only, [Greasy Fork](https://greasyfork.org/en/scripts/590310-torn-oracle-travel)): wherever Torn Oracle shows a profit (plans, plan purchases, Shops, Watches, Museum), selling to players means selling on your bazaar, at a rate that depends on the item's category instead of Torn Oracle's single "Sell under market" discount.

- your bazaar: 1 $ under the cheapest bazaar, never under the Wardogs traders rate for the item's category + 2 points of market value (floor; e.g. 98 % rate, 100 % floor; cars, which traders refuse: 92 %; Xanax has its own rate, 98 %, so 100 %; Large Suitcase has a fixed traders price, $9.7M, + 2 points of market value). Your bazaar therefore always beats the traders. Only the floor is counted, so the margin shown is the minimum you get
- city: the shop's buyback price

Torn Oracle's **Sell to** setting still applies: keep it on **Best price** (the default since 2.6.10) to count each item at whichever of the two pays more. The "Sell under market by" setting is hidden, since the category rate replaces it. The Shops tab has a **Sell** column showing the channel used (Bazaar or the name of the shop that buys it back).

Torn Oracle's own sell prices (since 2.6.18: click a margin to type a price, or link a TornExchange or TornW3B price list) still come first: the category rate only replaces the single discount for items without one. A linked price list holds a trader's **buy** prices, not your bazaar's: don't link one if you sell on your bazaar. The price editor suggests the category rate ("Bazaar rate").

**Report a problem** (Settings, Diagnostics) sends the report to Torn Oracle's developer: don't use it for a problem that only the fork has.

## Export alert

**Export watch** tab: one item, one country, a minimum margin per unit. Every minute, while a Torn page is open, the fork compares the lowest price in Torn (item market and bazaars, the latter through weav3r.dev) with the current buyback price of the foreign shop (a Black Market buys back at its own price, other shops at 75 %). Above the margin: a banner at the top of any Torn page, a notification and a beep. The total margin is based on your suitcase size minus the trip kit (self-hosp item, med-out items, other items). The **Notif.** column turns the banner, notification and beep on or off for each watch; the box in its header checks or unchecks them all (checked only when every watch is). The **Auto add** button, above the table, watches the export advised for the plan's next run (Plan tab, "Take N x item"), with a $5,000 margin. Click a value in the **Alert at** column to change it: Enter or the ✓ button saves it, the watch keeps its place in the table. Code: `export_watch.js`, injected into the fork at build time.

## Assist and travel agency

**Assist** tab: when a trip kit item can't be packed because you have none left (in your inventory or your faction's armoury), the error message links to that item on the item market.

**Assist** tab, **Trip kit** section: the box "When you have none, take kit items from your faction's armoury" (unchecked by default; Torn Oracle itself falls back on it) lets you allow the armoury. Unchecked, kit items are only taken from your own inventory: when you have none, Assist says so and links to the item market.

**Assist** tab, after landing without a self-hosp (to sell your exports first): when your trip kit has med-out items, Assist offers the self-hosp before buying, even if the shop is already restocked. The self-hosp and med-out items free their slots, so you buy a full bag. During the flight, the Self-hosp button is hidden while exports are waiting to be sold: Assist shows "Sell on landing" instead.

**Assist** tab, abroad, three more safety steps:
- **Self-hosp again**: waiting in hospital for a restock, with less than 2 minutes of hospital left and another self-hosp item in your bag, Assist offers to use it before you are out (beep and notification). It restarts the hospital timer (no stacking), hence the late prompt. Muggers strike within seconds of a natural release. Pack 2 self-hosp items for long waits, or during events that cut hospital times (Slash Wednesday: -75 %).
- **Use the med-out item**: out of hospital (natural release) with a med-out item still in your bag and stock on the shelf, Assist offers to use it first, to free its slot, even when your bag is full.
- **Read your bag**: when Assist can't see your bag, it can't count the trip kit; it asks to read the bag before offering to buy or fly home.

Travel agency, **TRAVEL** button greyed out and blocked (it can't be clicked) while the trip kit's self-hosp or med-out items (Assist tab) are not all packed: hover it to see what is missing. With no self-hosp nor med-out item set (e.g. a preset without self-hosp), TRAVEL works as usual. A full bag with at least one of the item packed counts as done, as in Assist. Code: `travel_lock.js`, injected into the fork at build time.

Travel agency, **Change preset** button, left of Open bazaar (or of TRAVEL): opens Torn Oracle's panel on the **Settings** tab, unfolds the **Options** section and scrolls to the presets. Code: `preset_button.js`, injected into the fork at build time.

Travel agency, **Open bazaar** button left of TRAVEL: shown only when you own a bazaar that has items in it but is closed (read from Torn's bazaar page). One click opens it, with the same single request as Torn's own button. Code: `bazaar_open.js`, injected into the fork at build time.

**Assist** tab, **Fill** button: when an item still to pack needs at least as many units as you have free slots, the button becomes "Fill <item> (N slots)" and fills every free slot in one click, with the same single request as Torn's own FILL button. Only for items taken from your own inventory: Torn's FILL can't take from the faction armoury.

**Plan** tab, **change** / **Record** window: when you landed somewhere other than planned, the planned item is counted at the price seen on that country's shelf, not at the plan's price (Torn Oracle kept the plan's price, so the profit was wrong).

## Buy list

("Tracked items" before 2.6.28.) Torn Oracle's own **Buy the best items** box (Assist tab) ranks items with the fork's margin (best channel above). With a self-hosp item set and a plan step to that country, only the plan's item is on the list: otherwise another item's restock would trigger the med-out and Assist would offer to buy that other item. A warning appears under **Buy list** when your cash can't buy a full bag of an item on it (`cash_warning.js`). Torn Oracle's own cash check, when you click TRAVEL, only covers the plan's item and your Board reminders.

## Presets

Torn Oracle has its own presets since 2.6.9 (**Settings** tab, **Options** section since 2.6.19).

The fork marks the preset in use (● and its name in the accent color, the last one loaded or saved) and says when your settings changed since. Load and Update are greyed out on any preset identical to your current settings, since they would change nothing. While a preset is in use, Update is also greyed out on the other presets, so they can't be overwritten with its settings by mistake.

## Installation

With Violentmonkey or Tampermonkey, open [torn-oracle-fork.user.js](https://raw.githubusercontent.com/LittleBigDev/torn-oracle-fork/main/torn-oracle-fork.user.js) and confirm. Updates then arrive automatically.

The fork has its own storage, separate from the original: on first install, set everything up again (API key, Oracle account, capacity, countries...).

## License

GPL-3.0-only, like the original (`LICENSE`).

---

<a id="version-francaise"></a>

## Version française

Fork de **Torn Oracle: Travel** (auteur : Ruinbringer, licence GPL-3.0-only, [Greasy Fork](https://greasyfork.org/en/scripts/590310-torn-oracle-travel)) : partout où Torn Oracle affiche un profit (plans, achats du plan, Shops, Watches, Museum), la vente aux joueurs se fait sur ton bazaar, à un taux qui dépend de la catégorie de l'objet, au lieu de la décote unique « Sell under market » de Torn Oracle.

- ton bazaar : 1 $ sous le bazaar le moins cher, jamais sous le taux des traders Wardogs de la catégorie + 2 points du market value (plancher ; ex. taux 98 %, plancher 100 % ; voitures, refusées par les traders : 92 % ; le Xanax a son propre taux, 98 %, donc 100 % ; la Large Suitcase a un prix fixe chez les traders, 9,7 M$, + 2 points du market value). Ton bazaar bat donc toujours les traders. Seul le plancher est compté : la marge affichée est un minimum
- ville : prix de rachat de la boutique

Le réglage **Sell to** de Torn Oracle s'applique toujours : le laisser sur **Best price** (valeur par défaut depuis la 2.6.10) pour compter chaque objet au plus payant des deux. Le réglage « Sell under market by » est masqué, remplacé par le taux de la catégorie. L'onglet Shops a une colonne **Sell** qui indique le canal retenu (Bazaar ou le nom de la boutique qui rachète).

Les prix de vente de Torn Oracle (depuis la 2.6.18 : clic sur une marge pour taper un prix, ou liste de prix TornExchange ou TornW3B liée) passent toujours en premier : le taux de la catégorie ne remplace la décote unique que pour les objets qui n'en ont pas. Une liste de prix liée donne les prix d'**achat** d'un trader, pas ceux de ton bazaar : n'en lie pas si tu vends sur ton bazaar. L'éditeur de prix propose le taux de la catégorie (« Bazaar rate »).

**Report a problem** (Settings, Diagnostics) envoie le rapport au développeur de Torn Oracle : ne pas s'en servir pour un problème propre au fork.

### Alerte d'export

Onglet **Export watch** : un objet, un pays, une marge minimale par unité. Toutes les minutes, tant qu'une page de Torn est ouverte, le fork compare le prix le plus bas à Torn (item market et bazaars, ces derniers via weav3r.dev) au prix de rachat du moment de la boutique étrangère (un Black Market rachète à son prix, les autres boutiques à 75 %). Au-dessus de la marge : bandeau en haut de n'importe quelle page de Torn, notification et bip. La marge totale porte sur la taille de valise moins le trip kit (objet de self-hosp, objets de med-out, autres objets). La colonne **Notif.** active ou coupe le bandeau, la notification et le bip pour chaque surveillance ; la case de son en-tête les coche ou décoche toutes (cochée seulement quand toutes le sont). Le bouton **Auto add**, au-dessus du tableau, surveille l'export conseillé pour la prochaine étape du plan (onglet Plan, « Take N x objet »), avec une marge de 5 000 $. Un clic sur une valeur de la colonne **Alert at** permet de la modifier : Entrée ou le bouton ✓ l'enregistre, la ligne garde sa place dans le tableau. Code : `export_watch.js`, injecté dans le fork à la génération.

### Assist et agence de voyage

Onglet **Assist** : quand un objet du kit de voyage ne peut pas être rangé dans la valise faute d'en avoir (inventaire ou armurerie de faction), le message d'erreur donne le lien vers cet objet sur l'item market.

Onglet **Assist**, section **Trip kit** : la case « When you have none, take kit items from your faction's armoury » (décochée par défaut ; Torn Oracle, lui, s'y rabat) permet d'autoriser l'armurerie. Décochée, le kit ne se prend que dans ton inventaire : s'il en manque, Assist le dit et donne le lien vers l'item market.

Onglet **Assist**, à l'arrivée sans self-hosp (pour vendre d'abord tes exports) : si ton kit a des objets de med-out, Assist propose le self-hosp avant l'achat, même si la boutique est déjà restockée. Self-hosp et med-out libèrent leurs places : tu achètes un sac plein. Pendant le vol, le bouton Self-hosp est masqué tant que des exports attendent d'être vendus : Assist affiche « Sell on landing » à la place.

Onglet **Assist**, à l'étranger, trois sécurités de plus :
- **Self-hosp again** : en attente d'un restock à l'hôpital, à moins de 2 minutes de la sortie et avec un autre objet de self-hosp dans la valise, Assist propose de l'utiliser avant la sortie (bip et notification). Il remet le compteur d'hôpital à zéro (pas de cumul), d'où la proposition tardive. Les muggers frappent dans les secondes qui suivent une sortie naturelle. Emporter 2 objets de self-hosp pour les longues attentes, ou pendant un événement qui réduit l'hôpital (Slash Wednesday : -75 %).
- **Utiliser le med-out** : sorti de l'hôpital (sortie naturelle) avec un objet de med-out encore dans la valise et du stock en rayon, Assist propose de l'utiliser d'abord, pour libérer sa place, même valise pleine.
- **Read your bag** : quand Assist ne voit pas ta valise, il ne peut pas compter le trip kit ; il demande de la lire avant de proposer d'acheter ou de rentrer.

Agence de voyage, bouton **TRAVEL** grisé et bloqué (impossible à cliquer) tant que les objets de self-hosp et de med-out du trip kit (onglet Assist) ne sont pas tous rangés : le survoler pour voir ce qui manque. Sans objet de self-hosp ni de med-out configuré (ex. un preset sans self-hosp), TRAVEL fonctionne comme d'habitude. Une valise pleine avec au moins un exemplaire rangé compte comme faite, comme dans Assist. Code : `travel_lock.js`, injecté dans le fork à la génération.

Agence de voyage, bouton **Change preset**, à gauche d'Open bazaar (ou de TRAVEL) : ouvre le panneau de Torn Oracle sur l'onglet **Settings**, déplie la section **Options** et fait défiler jusqu'aux presets. Code : `preset_button.js`, injecté dans le fork à la génération.

Agence de voyage, bouton **Open bazaar** à gauche de TRAVEL : affiché seulement si tu as un bazaar avec des objets et qu'il est fermé (lu sur la page du bazaar de Torn). Un clic l'ouvre, avec la même requête unique que le bouton de Torn. Code : `bazaar_open.js`, injecté dans le fork à la génération.

Onglet **Assist**, bouton **Fill** : quand il reste à ranger au moins autant d'unités d'un objet que de places libres, le bouton devient « Fill <objet> (N slots) » et remplit toutes les places en un clic, avec la même requête unique que le bouton FILL de Torn. Seulement pour un objet pris dans ton inventaire : le FILL de Torn ne prend pas dans l'armurerie de faction.

Onglet **Plan**, fenêtre **change** / **Record** : quand tu as atterri ailleurs que prévu, l'objet prévu est compté au prix relevé dans le rayon de ce pays, pas au prix du plan (Torn Oracle gardait le prix du plan, d'où un profit faux).

### Buy list

(« Tracked items » avant la 2.6.28.) La case native **Buy the best items** (onglet Assist) classe les objets avec la marge du fork (meilleur canal, ci-dessus). Avec un objet de self-hosp réglé et une étape du plan vers ce pays, seul l'objet du plan est dans la liste : sinon le restock d'un autre objet déclencherait le med-out et Assist proposerait d'acheter cet autre objet. Un avertissement s'affiche sous **Buy list** si ton argent en main ne paie pas une valise pleine d'un objet de la liste (`cash_warning.js`). Le contrôle natif, au clic sur TRAVEL, ne couvre que l'objet du plan et tes Board reminders.

### Presets

Torn Oracle a ses propres presets depuis la 2.6.9 (onglet **Settings**, section **Options** depuis la 2.6.19).

Le fork signale le preset en place (● et nom en couleur, le dernier chargé ou enregistré) et indique si tes réglages ont changé depuis. Load et Update sont grisés sur tout preset identique à tes réglages actuels, puisqu'ils ne changeraient rien. Tant qu'un preset est en place, Update est aussi grisé sur les autres presets, pour ne pas les écraser par erreur avec ses réglages.

### Installation

Avec Violentmonkey ou Tampermonkey, ouvrir [torn-oracle-fork.user.js](https://raw.githubusercontent.com/LittleBigDev/torn-oracle-fork/main/torn-oracle-fork.user.js) et confirmer. Les mises à jour arrivent ensuite automatiquement.

Le fork a son propre stockage, distinct de l'original : à la première installation, refaire les réglages (clé API, compte Oracle, capacité, pays…).

### Licence

GPL-3.0-only, comme l'original (`LICENSE`).
