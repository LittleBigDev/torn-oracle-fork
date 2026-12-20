// ==UserScript==
// @name         Torn Oracle: Travel (fork Workaround)
// @namespace    workaround.oracle-fork
// @version      2.6.28-fork
// @downloadURL  https://raw.githubusercontent.com/LittleBigDev/torn-oracle-fork/main/torn-oracle-fork.user.js
// @updateURL    https://raw.githubusercontent.com/LittleBigDev/torn-oracle-fork/main/torn-oracle-fork.user.js
// @description  Fork de Torn Oracle: Travel 2.6.28 (Ruinbringer) : profits calculés sur le meilleur canal de vente de chaque objet (bazaar, ville), alerte d'export sur toutes les pages.
// @author       Ruinbringer
// @license      GPL-3.0-only
// @supportURL   https://discord.gg/uCkYscEJzr
// @match        https://www.torn.com/*
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_deleteValue
// @grant        GM_xmlhttpRequest
// @grant        GM_notification
// @grant        GM_addStyle
// @grant        unsafeWindow
// @connect      api.torn.com
// @connect      tornexchange.com
// @connect      weav3r.dev
// @connect      torn-oracle.duckdns.org
// @run-at       document-idle
// @noframes
// ==/UserScript==


(function () {
"use strict";

const Env = (() => {
  "use strict";

  const isPDA = typeof window.flutter_inappwebview !== "undefined"
    || /TornPDA/i.test(navigator.userAgent || "");

  const hasGmXhr = typeof GM_xmlhttpRequest === "function";
  const hasPdaHttp = typeof PDA_httpGet === "function";

  const caps = {
    notify: typeof GM_notification === "function" && !isPDA,
    xhr: hasGmXhr || hasPdaHttp,
    storage: typeof GM_getValue === "function" && typeof GM_setValue === "function",
    style: typeof GM_addStyle === "function",
  };

  function net(opts) {
    if (hasGmXhr) return GM_xmlhttpRequest(opts);
    return pda(opts);
  }

  function pda(opts) {
    const method = String(opts.method || "GET").toUpperCase();
    const headers = opts.headers || {};
    let settled = false;
    const fire = (cb, arg) => {
      if (settled) return;
      settled = true;
      if (typeof cb === "function") cb(arg);
    };
    let p;
    try {
      if (method === "POST") p = PDA_httpPost(opts.url, headers, opts.data ?? "");
      else if (method === "DELETE") p = PDA_httpDelete(opts.url, headers);
      else p = PDA_httpGet(opts.url, headers);
    } catch (e) { fire(opts.onerror, e); return; }
    if (!p || typeof p.then !== "function") { fire(opts.onerror); return; }
    const timer = setTimeout(() => fire(opts.ontimeout), opts.timeout || 30_000);
    p.then(
      (res) => { clearTimeout(timer); fire(opts.onload, res); },
      (err) => { clearTimeout(timer); fire(opts.onerror, err); },
    );
  }

  const suspendable = isPDA || /Mobi|Android|iPhone|iPad/i.test(navigator.userAgent || "");

  const travelPage = (() => {
    try {
      return location.pathname === "/page.php"
        && new URLSearchParams(location.search).get("sid") === "travel";
    } catch {
      return false;
    }
  })();

  const PREFIX = "oracle:";

  function rawRead(key) {
    const raw = caps.storage
      ? GM_getValue(PREFIX + key, undefined)
      : window.localStorage.getItem(PREFIX + key);
    if (raw === undefined || raw === null || raw === "") return undefined;
    return typeof raw === "string" ? JSON.parse(raw) : raw;
  }

  function rawWrite(key, value) {
    const raw = JSON.stringify(value);
    if (caps.storage) GM_setValue(PREFIX + key, raw);
    else window.localStorage.setItem(PREFIX + key, raw);
  }

  function read(key, fallback) {
    try {
      const value = rawRead(key);
      return value === undefined ? fallback : value;
    } catch (e) {
      log.warn("storage read failed for " + key, e);
      return fallback;
    }
  }

  function write(key, value) {
    try {
      rawWrite(key, value);
      return true;
    } catch (e) {
      log.warn("storage write failed for " + key, e);
      return false;
    }
  }

  function due(key, ms) {
    const at = Number(read(key, 0)) || 0;
    if (Date.now() - at < ms) return false;
    write(key, Date.now());
    return true;
  }

  const hasPdaStore = typeof PDA_storage === "object" && PDA_storage !== null;
  const kept = {};

  async function ready() {
    if (!hasPdaStore) return;
    try {
      const all = await Promise.race([
        PDA_storage.loadAll(),
        new Promise((r) => setTimeout(() => r(null), 3000)),
      ]);
      if (all && typeof all === "object") Object.assign(kept, all);
    } catch (e) {
      log.warn("PDA storage read failed", e);
    }
  }

  function keep(key, value) {
    if (!hasPdaStore) return;
    kept[key] = value;
    const fail = (e) => log.warn("PDA storage write failed for " + key, e);
    try { Promise.resolve(PDA_storage.set(key, value)).catch(fail); } catch (e) { fail(e); }
  }

  if (hasPdaStore) {
    document.addEventListener("visibilitychange", () => { if (visible()) ready(); });
    setInterval(() => { if (visible()) ready(); }, 60_000);
  }

  const durable = (key) => (hasPdaStore ? kept[key] ?? null : null);

  function drop(key) {
    try {
      if (typeof GM_deleteValue === "function") GM_deleteValue(PREFIX + key);
      else if (!caps.storage) window.localStorage.removeItem(PREFIX + key);
      else GM_setValue(PREFIX + key, "");
    } catch {}
  }

  const tabId = Math.random().toString(36).slice(2) + Date.now().toString(36);
  const pageTag = tabId.slice(0, 4);

  const LOG_KEY = "log";
  const LOG_MAX = 800;
  const LOG_AGE_MS = 7 * 24 * 3600_000;
  const DETAIL_MAX = 600;
  const FLUSH_MS = 2000;
  let entries = null;
  let unsaved = [];
  let seq = 0;
  let flushTimer = null;

  const validRow = (r) => !!r && typeof r === "object" && typeof r.at === "number" && typeof r.message === "string";

  function stored() {
    try {
      const list = rawRead(LOG_KEY);
      return Array.isArray(list) ? list.filter(validRow) : [];
    } catch {
      return [];
    }
  }

  function merged(list) {
    const cutoff = Date.now() - LOG_AGE_MS;
    const all = list.filter((r) => r.at >= cutoff)
      .sort((a, b) => a.at - b.at || (a.seq || 0) - (b.seq || 0));
    return all.length > LOG_MAX ? all.slice(all.length - LOG_MAX) : all;
  }

  function loaded() {
    if (entries === null) entries = merged(stored().concat(unsaved));
    return entries;
  }

  let saveFailed = false;

  function flush() {
    clearTimeout(flushTimer);
    flushTimer = null;
    if (!unsaved.length) return;
    entries = merged(stored().concat(unsaved));
    unsaved = [];
    try { rawWrite(LOG_KEY, entries); saveFailed = false; } catch { saveFailed = true; }
  }

  function everything() {
    flush();
    if (!saveFailed) entries = merged(stored());
    return loaded().slice();
  }

  function record(level, message, detail) {
    const row = { at: Date.now(), seq: seq++, page: pageTag, level, message: String(message),
                  detail: fmtDetail(detail) };
    loaded().push(row);
    if (entries.length > LOG_MAX) entries.splice(0, entries.length - LOG_MAX);
    unsaved.push(row);
    if (!flushTimer) flushTimer = setTimeout(flush, FLUSH_MS);
    if (level === "error" || level === "warn") {
      console[level === "error" ? "error" : "warn"]("[Torn Oracle]", message, detail || "");
    }
    return row;
  }

  function fmtDetail(detail) {
    if (detail === undefined || detail === null) return null;
    let text;
    if (typeof detail === "string") text = detail;
    else if (detail instanceof Error) text = detail.message;
    else {
      try { text = JSON.stringify(detail); } catch { text = String(detail); }
    }
    return text.length > DETAIL_MAX ? text.slice(0, DETAIL_MAX) + "…" : text;
  }

  const log = {
    info: (m, d) => record("info", m, d),
    warn: (m, d) => record("warn", m, d),
    error: (m, d) => record("error", m, d),
    event: (m, d) => record("event", m, d),
    user: (m, d) => record("user", m, d),
    entries: everything,
    flush,
    page: pageTag,
  };

  if (typeof window.addEventListener === "function") window.addEventListener("pagehide", flush);
  if (typeof document.addEventListener === "function") {
    document.addEventListener("visibilitychange", () => {
      const hidden = document.visibilityState === "hidden";
      if (travelPage) log.info(hidden ? "tab hidden" : "tab shown");
      if (hidden) flush();
    });
  }

  let lastTickAt = 0;

  const Clock = {
    now: () => Date.now(),
    markTick() {
      const prev = lastTickAt;
      lastTickAt = Date.now();
      return prev === 0 ? 0 : lastTickAt - prev;
    },
    sleptThrough(gapMs, expectedMs) {
      return gapMs > Math.max(3 * expectedMs, 90_000);
    },
  };

  function toast(title, body, onclick) {
    if (!caps.notify) return false;
    try {
      GM_notification({
        title: "Torn Oracle: " + title,
        text: body,
        timeout: 25_000,
        onclick: onclick || undefined,
      });
      return true;
    } catch (e) {
      log.warn("notification refused", e);
      return false;
    }
  }

  function visible() {
    try { return document.visibilityState !== "hidden"; }
    catch { return true; }
  }

  return {
    isPDA, suspendable, travelPage, caps, tabId, visible,
    read, write, drop, due, ready, keep, durable,
    log, Clock, toast, net,
  };
})();

const Bus = (() => {
  "use strict";
  const handlers = new Map();
  return {
    on(topic, fn) {
      if (!handlers.has(topic)) handlers.set(topic, []);
      handlers.get(topic).push(fn);
    },
    emit(topic, payload) {
      for (const fn of handlers.get(topic) || []) {
        try { fn(payload); } catch (e) { Env.log.warn("handler for " + topic + " failed", e); }
      }
    },
  };
})();

const Data = (() => {
  "use strict";

  const TYPE_ORDER = ["standard", "airstrip", "wlt", "business"];

  const TRAVEL_TYPES = {
    standard: { label: "Standard", mult: 1.0 },
    airstrip: { label: "Airstrip", mult: 0.70 },
    wlt: { label: "Wind Lines Travel", mult: 0.50 },
    business: { label: "Business class", mult: 0.30 },
  };

  const COUNTRY_ROWS = [
    ["mex", "Mexico", [24, 17, 12, 7]],
    ["cay", "Cayman Islands", [33, 23, 17, 10]],
    ["can", "Canada", [39, 27, 19, 12]],
    ["haw", "Hawaii", [127, 89, 63, 38]],
    ["uni", "United Kingdom", [151, 106, 75, 45]],
    ["arg", "Argentina", [158, 111, 79, 47]],
    ["swi", "Switzerland", [166, 116, 83, 50]],
    ["jap", "Japan", [213, 149, 107, 64]],
    ["chi", "China", [229, 160, 114, 69]],
    ["uae", "UAE", [257, 180, 128, 77]],
    ["sou", "South Africa", [282, 197, 141, 85]],
  ];

  const COUNTRIES = {};
  for (const [code, name, minutes] of COUNTRY_ROWS) {
    COUNTRIES[code] = { code, name, minutes };
  }

  const CODE_BY_NAME = {};
  for (const c of Object.values(COUNTRIES)) CODE_BY_NAME[c.name.toLowerCase()] = c.code;

  const TORN_IDS = { mex: 2, haw: 3, sou: 4, jap: 5, chi: 6, arg: 7, swi: 8,
                     can: 9, uni: 10, uae: 11, cay: 12 };
  const CODE_BY_TORN_ID = {};
  for (const [code, id] of Object.entries(TORN_IDS)) CODE_BY_TORN_ID[String(id)] = code;

  const TRAVEL_BY_INDEX = {};
  TYPE_ORDER.forEach((code, i) => { TRAVEL_BY_INDEX[String(i + 1)] = code; });

  function flightMinutes(code, travelType) {
    const c = COUNTRIES[code];
    if (!c) return null;
    const idx = TYPE_ORDER.indexOf(travelType);
    if (idx >= 0) return c.minutes[idx];
    const t = TRAVEL_TYPES[travelType] || TRAVEL_TYPES.standard;
    return Math.round(c.minutes[0] * t.mult);
  }

  // Fork : taux du bazaar par objet : taux traders Wardogs de la catégorie + 2 points (Car : 92 %)
  const TAUX_BAZAAR = {"4": 0.82, "8": 0.82, "11": 0.82, "20": 0.82, "26": 0.82, "31": 0.82, "50": 0.82, "63": 0.82, "99": 0.82, "107": 0.27, "108": 0.82, "110": 0.82, "111": 0.82, "159": 0.92, "175": 0.82, "177": 0.82, "178": 0.82, "196": 0.97, "197": 0.97, "198": 0.97, "199": 0.97, "200": 0.97, "201": 0.97, "203": 0.97, "204": 0.97, "205": 0.97, "206": 0.97, "217": 0.82, "218": 0.82, "219": 0.82, "220": 0.97, "221": 0.97, "222": 0.97, "223": 0.82, "224": 0.82, "225": 0.82, "226": 0.97, "227": 0.82, "228": 0.82, "229": 0.97, "230": 0.82, "231": 0.82, "233": 0.82, "234": 0.82, "235": 0.82, "236": 0.82, "237": 0.82, "238": 0.82, "239": 0.97, "240": 0.82, "241": 0.82, "242": 0.97, "243": 0.82, "244": 0.82, "245": 0.82, "246": 0.97, "247": 0.82, "248": 0.82, "249": 0.82, "250": 0.82, "251": 0.82, "252": 0.82, "253": 0.82, "255": 0.82, "256": 0.97, "257": 0.97, "258": 1.0, "259": 0.27, "260": 1.0, "261": 1.0, "262": 0.27, "263": 1.0, "264": 1.0, "265": 0.27, "266": 1.0, "267": 1.0, "268": 1.0, "269": 1.0, "270": 0.27, "271": 1.0, "272": 1.0, "273": 1.0, "274": 1.0, "275": 0.27, "276": 1.0, "277": 1.0, "278": 0.27, "279": 0.27, "280": 0.27, "281": 1.0, "282": 1.0, "294": 0.97, "326": 0.92, "328": 0.92, "332": 0.82, "333": 0.82, "334": 0.82, "335": 0.92, "358": 0.27, "361": 0.92, "381": 0.92, "382": 0.82, "384": 1.0, "385": 1.0, "386": 0.92, "387": 0.82, "388": 0.82, "391": 0.82, "395": 0.82, "397": 0.82, "398": 0.82, "399": 0.82, "400": 0.82, "402": 0.82, "406": 0.27, "407": 0.27, "408": 0.27, "409": 0.27, "410": 0.27, "411": 0.27, "412": 0.27, "413": 0.27, "414": 0.27, "415": 0.27, "416": 0.27, "418": 0.27, "419": 0.92, "420": 0.92, "421": 0.92, "426": 0.97, "427": 0.27, "429": 0.27, "430": 0.27, "431": 0.27, "432": 0.27, "433": 0.27, "434": 0.27, "435": 1.0, "436": 0.27, "437": 0.92, "438": 0.82, "439": 0.82, "612": 0.82, "613": 0.82, "614": 0.82, "615": 0.82, "616": 0.97, "617": 1.0, "618": 1.0, "619": 0.27, "620": 0.27, "621": 0.27, "622": 0.27, "623": 0.27, "624": 0.27, "625": 0.27, "626": 0.27, "640": 0.82, "641": 0.82, "645": 0.82, "651": 0.82, "652": 0.82, "653": 0.82, "654": 0.82, "1125": 0.92, "1246": 0.92, "1249": 0.92, "1264": 0.92, "1333": 0.92, "1348": 0.92, "1361": 0.92, "1429": 0.92, "1462": 0.92, "1466": 0.92, "1482": 0.27, "1483": 0.27, "1484": 0.27, "1485": 0.27, "1486": 0.27, "1487": 0.92, "1488": 0.92, "1489": 0.27, "1490": 0.27, "1491": 0.27, "1492": 0.27, "1493": 0.27, "1494": 0.27, "1495": 0.27, "1496": 0.27, "1497": 0.27, "1498": 0.27, "1499": 0.92, "1500": 0.92, "1501": 0.92, "1502": 0.92, "1503": 0.92, "1504": 0.92};
  // Fork : boutique de la ville qui rachète l'objet le plus cher (aucune pour le Xanax ou l'ecstasy)
  const BOUTIQUES = {"4": "Big Al's Gun Shop", "8": "Big Al's Gun Shop", "11": "Big Al's Gun Shop", "20": "Big Al's Gun Shop", "26": "Big Al's Gun Shop", "31": "Big Al's Gun Shop", "50": "Big Al's Gun Shop", "63": "Big Al's Gun Shop", "99": "Big Al's Gun Shop", "107": "TC Clothing", "108": "Big Al's Gun Shop", "110": "Big Al's Gun Shop", "111": "Big Al's Gun Shop", "175": "Big Al's Gun Shop", "177": "Big Al's Gun Shop", "178": "Big Al's Gun Shop", "217": "Big Al's Gun Shop", "218": "Big Al's Gun Shop", "219": "Big Al's Gun Shop", "220": "Big Al's Gun Shop", "221": "Big Al's Gun Shop", "222": "Big Al's Gun Shop", "223": "Big Al's Gun Shop", "224": "Big Al's Gun Shop", "225": "Big Al's Gun Shop", "226": "Big Al's Gun Shop", "227": "Big Al's Gun Shop", "228": "Big Al's Gun Shop", "229": "Big Al's Gun Shop", "230": "Big Al's Gun Shop", "231": "Big Al's Gun Shop", "233": "Big Al's Gun Shop", "234": "Big Al's Gun Shop", "235": "Big Al's Gun Shop", "236": "Big Al's Gun Shop", "237": "Big Al's Gun Shop", "238": "Big Al's Gun Shop", "239": "Big Al's Gun Shop", "240": "Big Al's Gun Shop", "241": "Big Al's Gun Shop", "242": "Big Al's Gun Shop", "243": "Big Al's Gun Shop", "244": "Big Al's Gun Shop", "245": "Big Al's Gun Shop", "246": "Big Al's Gun Shop", "247": "Big Al's Gun Shop", "248": "Big Al's Gun Shop", "249": "Big Al's Gun Shop", "250": "Big Al's Gun Shop", "251": "Big Al's Gun Shop", "252": "Big Al's Gun Shop", "253": "Big Al's Gun Shop", "255": "Big Al's Gun Shop", "256": "Big Al's Gun Shop", "257": "Big Al's Gun Shop", "258": "Bits 'n' Bobs", "259": "Bits 'n' Bobs", "260": "Bits 'n' Bobs", "261": "Bits 'n' Bobs", "262": "Bits 'n' Bobs", "263": "Bits 'n' Bobs", "264": "Bits 'n' Bobs", "265": "Bits 'n' Bobs", "266": "Bits 'n' Bobs", "267": "Bits 'n' Bobs", "268": "Bits 'n' Bobs", "269": "Bits 'n' Bobs", "270": "Bits 'n' Bobs", "271": "Bits 'n' Bobs", "272": "Bits 'n' Bobs", "273": "Bits 'n' Bobs", "274": "Bits 'n' Bobs", "275": "Recycling Center", "276": "Bits 'n' Bobs", "277": "Bits 'n' Bobs", "278": "TC Clothing", "279": "Recycling Center", "280": "Bits 'n' Bobs", "281": "Bits 'n' Bobs", "282": "Bits 'n' Bobs", "294": "Bits 'n' Bobs", "332": "Big Al's Gun Shop", "333": "Big Al's Gun Shop", "334": "Big Al's Gun Shop", "358": "Pawn Shop", "361": "Pharmacy", "384": "Bits 'n' Bobs", "385": "Bits 'n' Bobs", "391": "Big Al's Gun Shop", "395": "Big Al's Gun Shop", "397": "Big Al's Gun Shop", "398": "Big Al's Gun Shop", "399": "Big Al's Gun Shop", "400": "Big Al's Gun Shop", "402": "Big Al's Gun Shop", "406": "Recycling Center", "407": "Bits 'n' Bobs", "408": "Recycling Center", "409": "Recycling Center", "410": "Recycling Center", "411": "Recycling Center", "412": "TC Clothing", "413": "TC Clothing", "414": "TC Clothing", "415": "Recycling Center", "416": "Bits 'n' Bobs", "418": "Recycling Center", "419": "Bits 'n' Bobs", "420": "Bits 'n' Bobs", "421": "Bits 'n' Bobs", "426": "Bits 'n' Bobs", "427": "Bits 'n' Bobs", "429": "Bits 'n' Bobs", "430": "TC Clothing", "431": "Recycling Center", "432": "Recycling Center", "433": "Bits 'n' Bobs", "434": "Recycling Center", "436": "Recycling Center", "438": "Big Al's Gun Shop", "439": "Big Al's Gun Shop", "612": "Big Al's Gun Shop", "613": "Big Al's Gun Shop", "614": "Big Al's Gun Shop", "615": "Big Al's Gun Shop", "616": "Big Al's Gun Shop", "617": "Bits 'n' Bobs", "618": "Bits 'n' Bobs", "619": "Recycling Center", "620": "Recycling Center", "621": "TC Clothing", "622": "TC Clothing", "623": "TC Clothing", "624": "TC Clothing", "625": "TC Clothing", "626": "TC Clothing", "640": "Big Al's Gun Shop", "641": "Big Al's Gun Shop", "645": "Big Al's Gun Shop", "651": "Big Al's Gun Shop", "652": "Big Al's Gun Shop", "653": "Big Al's Gun Shop", "654": "Big Al's Gun Shop", "1249": "Pharmacy", "1482": "Pawn Shop", "1483": "Pharmacy", "1484": "Nikeh Sports", "1485": "Nikeh Sports", "1486": "Jewelry Store", "1489": "Pharmacy", "1490": "Pharmacy", "1491": "Pharmacy", "1492": "Pawn Shop", "1493": "Nikeh Sports", "1494": "Nikeh Sports", "1495": "Jewelry Store", "1496": "Jewelry Store", "1497": "Jewelry Store", "1498": "Nikeh Sports"};

  function bazaarSell(itemId, marketValue) {
    return marketValue > 0 ? marketValue * (TAUX_BAZAAR[itemId] ?? 0.27) : null;
  }

  // Canal retenu par unitSell selon le réglage Sell to : boutique de la ville ou bazaar
  function channel(itemId, marketValue, cityPrice) {
    const sell = unitSell(itemId, marketValue, cityPrice);
    if (sell === null) return null;
    return sell === cityPrice ? BOUTIQUES[itemId] : "Bazaar";
  }

  function playerSell(itemId, marketValue) {
    const own = Prices.price(itemId);
    if (own !== null) return own;
    return bazaarSell(itemId, marketValue);
  }

  function unitSell(itemId, marketValue, cityPrice) {
    const sellTo = Settings.get("sell_to");
    const city = cityPrice > 0 && BOUTIQUES[itemId] ? cityPrice : null;
    if (sellTo === "city") return city;
    const players = playerSell(itemId, marketValue);
    if (sellTo === "best" && city !== null) return players === null ? city : Math.max(city, players);
    return players;
  }

  function margin(itemId, marketValue, cityPrice, cost) {
    const sell = unitSell(itemId, marketValue, cityPrice);
    return sell === null || cost === null || cost === undefined ? null : sell - cost;
  }

  function profitPerMinute(perItem, code, travelType, capacity) {
    if (perItem === null || perItem === undefined || !capacity) return null;
    const oneWay = flightMinutes(code, travelType);
    if (!oneWay) return null;
    return (perItem * capacity) / (oneWay * 2);
  }

  function name(code) {
    const c = COUNTRIES[code];
    return c ? c.name : String(code || "").toUpperCase();
  }

  const ITEM_TYPES = [
    "Alcohol", "Armor", "Artifact", "Clothing", "Drug", "Enhancer", "Flower",
    "Material", "Medical", "Other", "Plushie", "Tool", "Weapon",
  ];

  const V1_WEAPON_TYPES = ["melee", "primary", "secondary", "temporary"];
  function itemType(name) {
    const low = String(name || "").toLowerCase();
    if (V1_WEAPON_TYPES.includes(low)) return "Weapon";
    return ITEM_TYPES.find((t) => t.toLowerCase() === low) || null;
  }

  const DEFAULT_ITEM_TYPES = ["Flower", "Plushie", "Drug", "Other", "Artifact"];

  return {
    TYPE_ORDER, TRAVEL_TYPES, COUNTRIES, CODE_BY_NAME, ITEM_TYPES,
    DEFAULT_ITEM_TYPES, TRAVEL_BY_INDEX, TORN_IDS,
    codes: () => Object.keys(COUNTRIES),
    codeOfTornId: (id) => CODE_BY_TORN_ID[String(id)] || null,
    list: () => Object.values(COUNTRIES),
    flightMinutes, profitPerMinute, playerSell, bazaarSell, unitSell, margin, channel, name, itemType,
  };
})();

const Settings = (() => {
  "use strict";

  const KEY = "settings";
  const VERSION = 2;

  const SCHEMA = [
    { name: "torn_key", group: "account", kind: "secret", def: "",
      label: "Torn API key",
      help: "Requires a Limited Access Key. Stored locally in your browser." },
    { name: "oracle_token", group: "account", kind: "secret", def: "",
      label: "Torn Oracle token",
      help: "Required for Oracle services. Create one below or run /token new on Discord." },
    { name: "oracle_token_id", group: "account", kind: "int", def: 0, hidden: true,
      label: "Token id" },

    { name: "travel_type", group: "configs", kind: "choice", def: "airstrip", sync: "travel_type",
      choices: () => Object.entries(Data.TRAVEL_TYPES).map(([v, t]) => [v, t.label]),
      label: "Travel method",
      help: "Sets your flight times." },
    { name: "capacity", group: "configs", kind: "int", def: 28, min: 1, max: 500, sync: "capacity",
      auto: "capacity_from_page",
      label: "Suitcase size",
      help: "Items you carry per flight." },
    { name: "capacity_from_page", group: "configs", kind: "bool", def: true, hidden: true,
      label: "Automatic" },
    { name: "extra_slots", group: "configs", kind: "int", def: 0, min: 0, max: 50, sync: "extra_slots",
      auto: "extra_slots_from_page",
      label: "Company extra slots",
      help: "Slots your job adds for flowers or plushies only." },
    { name: "extra_slots_from_page", group: "configs", kind: "bool", def: true, hidden: true,
      label: "Automatic" },
    { name: "extra_type", group: "configs", kind: "choice", def: "Flower", sync: "extra_type",
      choices: () => [["Flower", "Flowers"], ["Plushie", "Plushies"]],
      showIf: () => Settings.get("extra_slots") > 0,
      label: "Extra slots hold" },
    { name: "end_hours", group: "configs", kind: "number", def: 8, min: 0.5, max: 16, step: 0.5,
      unit: "h", sync: "end_hours",
      label: "Plan ahead",
      help: "How far ahead a plan reaches, up to 16 hours." },
    { name: "drug_priority", group: "configs", kind: "bool", def: false, sync: "drug_priority",
      label: "Plan around drug cooldown",
      help: "Times a departure for when your drug cooldown ends." },
    { name: "max_drug_wait", group: "configs", kind: "int", def: 30, min: 1, max: 240,
      unit: "min", sync: "max_drug_wait",
      label: "Longest wait for the cooldown",
      help: "How long a departure may wait for it." },
    { name: "confirm_travel", group: "configs", kind: "bool", def: false,
      label: "Confirm before you fly",
      help: "Asks before Torn's Travel button sends you abroad, and names your plan's country if you picked another one." },
    { name: "sell_to", group: "configs", kind: "choice", def: "best", sync: "sell_to",
      choices: () => [["players", "Players"], ["city", "City shops"], ["best", "Best price"]],
      label: "Sell to",
      help: "Plans and boards count profit for items sold to players or to city shops. Best price counts each item at whichever pays more." },
    { name: "haircut_pct", group: "configs", kind: "number", def: 5, min: 0, max: 99, step: 0.5,
      unit: "%", sync: "haircut_pct", showIf: () => false,  /* Fork : décote remplacée par le taux du bazaar de chaque objet */
      label: "Sell under market by",
      help: "Items without your own price count profit at this discount to market value." },
    { name: "price_source", group: "configs", kind: "choice", def: "", hidden: true, sync: "price_source",
      choices: () => [["", "None"], ["te", "TornExchange"], ["w3b", "TornW3B"]],
      label: "Price list" },
    { name: "price_trader", group: "configs", kind: "string", def: "", hidden: true, sync: "price_trader",
      label: "Price list of" },
    { name: "te_key", group: "configs", kind: "secret", def: "", hidden: true,
      label: "TornExchange API key" },
    { name: "own_prices", group: "configs", kind: "prices", def: {}, hidden: true, sync: "own_prices",
      label: "Prices set by hand" },

    { name: "plan_countries", group: "filters", kind: "codes", def: [], sync: "plan_countries",
      label: "Countries",
      help: "None selected means every country." },
    { name: "item_types", group: "filters", kind: "types", def: Data.DEFAULT_ITEM_TYPES,
      sync: "item_types",
      label: "Item categories",
      help: "None selected means every category." },
    { name: "plan_items", group: "filters", kind: "picks", def: {}, sync: "plan_items",
      label: "Items",
      help: "Pick items in a category to plan only those. A category with none picked plans all its items." },
    { name: "exclude_types", group: "filters", kind: "types", def: [], hidden: true,
      sync: "exclude_types", label: "Excluded categories" },
    { name: "min_margin", group: "filters", kind: "int", def: 0, min: 0, unit: "$",
      sync: "min_margin",
      label: "Least profit per item",
      help: "Skips items that earn less." },
    { name: "max_cost", group: "filters", kind: "int", def: 0, min: 0, unit: "$", sync: "max_cost",
      label: "Highest price per item",
      help: "0 means no limit." },

    { name: "landing_aim", group: "landing", kind: "choice", def: "restock", sync: "landing_aim",
      choices: () => [["restock", "Start of the restock window"], ["stock", "When stock is likely there"]],
      label: "Landing time",
      help: () => Settings.get("landing_aim") === "stock"
        ? "You land when stock is likely there and buy at once."
        : "You land at the start of a restock window and wait in hospital for the restock. Plans still take runs that buy at once when those earn more.",
      warn: () => Settings.get("landing_aim") === "stock" && Settings.get("assist_kit").hosp
        ? "Assist works with the start of the restock window." : "" },
    { name: "landing_target", group: "landing", kind: "number", def: 75, min: 0, max: 99, step: 5,
      unit: "%", sync: "landing_target", pct: true,
      label: "Confidence target",
      help: () => (Settings.get("landing_aim") === "stock"
        ? "The chance that stock is there when you land."
        : "The chance that stock is there when you land on a run that buys at once.")
        + " Lower finds more runs. Higher is safer." },
    { name: "landing_floor", group: "landing", kind: "number", def: 25, min: 0, max: 95, step: 5,
      unit: "%", sync: "landing_floor", pct: true,
      label: "Stock left when you land",
      help: "The share of a full shelf that must still be there." },

    { name: "alerts_on", group: "alerts", kind: "bool", def: true,
      label: "Browser notifications",
      help: "Board, landing and fly-home alerts on this device." },
    { name: "restock_sound", group: "alerts", kind: "choice", def: "loud",
      choices: () => [["off", "Off"], ["soft", "Soft"], ["loud", "Loud"]],
      label: "Alert sound",
      help: "Plays when an item on your buy list restocks and at your Board reminders." },
    { name: "approach_alert_mins", group: "alerts", kind: "int", def: 5, min: 0, max: 60,
      unit: "min", sync: "approach_alert_mins",
      label: "Warn before landing",
      help: "Abroad and back in Torn. 0 turns it off." },
    { name: "escort_on", group: "alerts", kind: "bool", def: false, sync: "escort_on",
      label: "Discord alerts with this tab closed" },
    { name: "post_plan", group: "alerts", kind: "bool", def: false, sync: "post_plan",
      label: "Show my plan on Discord",
      help: "Posts your plan to your Discord thread or DMs and updates it when you re-plan." },

    { name: "assist_kit", group: "assist", kind: "kit", hidden: true, sync: "assist_kit",
      def: { hosp: null, hosps: 1, med: null, meds: 0, extras: [] },
      label: "Trip kit" },
    { name: "fork_kit_faction", group: "assist", kind: "bool", def: false, hidden: true,
      label: "Take kit items from the faction armoury" },
    { name: "assist_track", group: "assist", kind: "itemrefs", def: [], hidden: true,
      sync: "assist_track", label: "Buy list" },
    { name: "assist_auto_track", group: "assist", kind: "bool", def: false, hidden: true,
      sync: "assist_auto_track", label: "Buy the best items" },
    { name: "assist_best_n", group: "assist", kind: "int", def: 2, min: 1, max: 10, hidden: true,
      sync: "assist_best_n", label: "How many best items" },
    { name: "assist_export", group: "assist", kind: "bool", def: false, hidden: true,
      sync: "assist_export", label: "Pack the best export" },
    { name: "assist_sell_extras", group: "assist", kind: "bool", def: false, hidden: true,
      sync: "assist_sell_extras", label: "Sell other items to pack abroad" },

    { name: "tracking", group: "options", kind: "tracking", def: [], hidden: true, sync: "tracking",
      label: "Board reminders" },
    { name: "collapsed", group: "options", kind: "bool", def: false, hidden: true,
      label: "Panel collapsed" },
    { name: "tab", group: "options", kind: "string", def: "plan", hidden: true,
      label: "Last tab" },
    { name: "minimal", group: "options", kind: "bool", def: false,
      label: "Minimal view",
      help: "Shows only what you need to act." },
    { name: "clock_24h", group: "options", kind: "bool", def: true,
      label: "24-hour clock" },
    { name: "follow_page", group: "options", kind: "bool", def: true,
      label: "Follow the page",
      help: "The Shops tab shows the country you pick on Torn. Plans use your flight type and free travel slots." },
    { name: "share_stock", group: "options", kind: "bool", def: true,
      label: "Share shop stock",
      help: "Sends the stock and prices of the foreign shop you are viewing to Torn Oracle for restock times. Readings are stored without your name. The account that sent them is kept for 14 days." },
    { name: "keep_history", group: "options", kind: "bool", def: true, sync: "keep_history",
      label: "Keep trip history",
      help: "Saves your finished runs to your Torn Oracle account for one year. The History tab charts them." },
  ];

  const MAX_MEDS = 20;
  const MAX_TRACKED = 10;
  const MAX_TRACKING = 20;
  const MAX_EXTRAS = 10;
  const MAX_EXTRA_COUNT = 50;
  const MAX_OWN_PRICES = 500;

  const BY_NAME = {};
  for (const row of SCHEMA) BY_NAME[row.name] = row;

  let values = null;

  function load() {
    const live = Env.read(KEY, null);
    const kept = Env.durable(KEY);
    const at = (b) => (b && typeof b === "object" && Number(b.__at)) || 0;
    const stored = at(kept) > at(live) ? kept : live;
    if (!(stored && typeof stored === "object") && values !== null) return values;
    const out = {};
    for (const row of SCHEMA) out[row.name] = row.def;
    if (stored && typeof stored === "object") {
      const migrated = migrate(stored);
      for (const row of SCHEMA) {
        if (Object.prototype.hasOwnProperty.call(migrated, row.name)) {
          const clean = coerce(row, migrated[row.name]);
          if (clean !== undefined) out[row.name] = clean;
        }
      }
    }
    values = out;
    return out;
  }

  function migrate(stored) {
    const v = Number(stored.__v || 1);
    const out = Object.assign({}, stored);
    if (v < 2) {
      out.torn_key = out.torn_key || Env.read("torn_key", "") || "";
      out.oracle_token = out.oracle_token || Env.read("token", "") || "";
      if (Array.isArray(out.countries) && !out.plan_countries) {
        out.plan_countries = out.countries;
      }
      if (out.escort_on === undefined) out.escort_on = Env.read("escort", false) === true;
    }
    return out;
  }

  function coerce(row, raw) {
    switch (row.kind) {
      case "bool":
        return typeof raw === "boolean" ? raw : undefined;
      case "int": {
        const n = Math.round(Number(raw));
        if (!isFinite(n)) return undefined;
        if (row.min !== undefined && n < row.min) return undefined;
        if (row.max !== undefined && n > row.max) return undefined;
        return n;
      }
      case "number": {
        const n = Number(raw);
        if (!isFinite(n)) return undefined;
        if (row.min !== undefined && n < row.min) return undefined;
        if (row.max !== undefined && n > row.max) return undefined;
        return n;
      }
      case "choice": {
        const allowed = row.choices().map(([v]) => v);
        return allowed.includes(raw) ? raw : undefined;
      }
      case "codes": {
        if (!Array.isArray(raw)) return undefined;
        return raw.filter((c) => Data.COUNTRIES[c]);
      }
      case "types": {
        if (!Array.isArray(raw)) return undefined;
        return [...new Set(raw.map(Data.itemType).filter(Boolean))];
      }
      case "picks": {
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
        const out = {};
        for (const [type, ids] of Object.entries(raw)) {
          if (!Array.isArray(ids)) continue;
          const clean = [...new Set(ids.map(Number).filter((n) => Number.isInteger(n) && n > 0))];
          if (clean.length) out[type] = clean;
        }
        return out;
      }
      case "kit": {
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
        const meds = Math.round(Number(raw.meds));
        const hosps = raw.hosps === undefined ? 1 : Math.round(Number(raw.hosps));
        const extras = [];
        for (const e of Array.isArray(raw.extras) ? raw.extras : []) {
          const ref = itemRef(e);
          const n = Math.round(Number(e && e.n));
          if (!ref || !(n >= 1) || extras.some((x) => x.id === ref.id)) continue;
          extras.push(Object.assign(ref, { n: Math.min(n, MAX_EXTRA_COUNT) }));
        }
        return { hosp: itemRef(raw.hosp),
                 hosps: isFinite(hosps) ? Math.min(Math.max(hosps, 0), MAX_MEDS) : 1,
                 med: itemRef(raw.med),
                 meds: isFinite(meds) ? Math.min(Math.max(meds, 0), MAX_MEDS) : 0,
                 extras: extras.slice(0, MAX_EXTRAS) };
      }
      case "itemrefs": {
        if (!Array.isArray(raw)) return undefined;
        const out = [];
        for (const ref of raw.map(itemRef)) {
          if (ref && !out.some((o) => o.id === ref.id)) out.push(ref);
        }
        return out.slice(0, MAX_TRACKED);
      }
      case "tracking": {
        if (!Array.isArray(raw)) return undefined;
        const out = [];
        for (const t of raw) {
          const ref = itemRef(t);
          const code = t && t.code;
          if (!ref || !Data.COUNTRIES[code] || out.some((o) => o.code === code && o.id === ref.id)) continue;
          out.push(Object.assign({ code }, ref));
        }
        return out.slice(0, MAX_TRACKING);
      }
      case "prices": {
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
        const out = {};
        for (const [id, e] of Object.entries(raw).slice(0, MAX_OWN_PRICES)) {
          const n = Number(id);
          const price = Math.round(Number(e && e.price));
          const label = e && typeof e.name === "string" ? e.name.trim().slice(0, 64) : "";
          if (Number.isInteger(n) && n > 0 && price > 0 && price <= 1e12 && label) out[n] = { price, name: label };
        }
        return out;
      }
      case "secret":
      case "string":
        return typeof raw === "string" ? raw : undefined;
      default:
        return undefined;
    }
  }

  function itemRef(raw) {
    if (!raw || typeof raw !== "object") return null;
    const id = Number(raw.id);
    const name = typeof raw.name === "string" ? raw.name.trim() : "";
    return Number.isInteger(id) && id > 0 && name ? { id, name } : null;
  }

  function all() {
    if (values === null) load();
    return values;
  }

  function sync() {
    if (values === null) { load(); return false; }
    const before = JSON.stringify(values);
    load();
    return JSON.stringify(values) !== before;
  }

  function get(name) {
    return all()[name];
  }

  const QUIET = new Set(["tab", "collapsed"]);

  function set(name, value) {
    const row = BY_NAME[name];
    if (!row) { Env.log.warn("unknown setting " + name); return false; }
    const clean = coerce(row, value);
    if (clean === undefined) return false;
    load();
    const was = values[name];
    values[name] = clean;
    persist();
    if (!QUIET.has(name) && JSON.stringify(was) !== JSON.stringify(clean)) {
      Env.log.event("setting " + name + " changed", row.kind === "secret" ? (clean ? "(set)" : "(not set)") : clean);
    }
    listeners.forEach((fn) => { try { fn(name, clean); } catch (e) { Env.log.warn("settings listener", e); } });
    return true;
  }

  function apply(changes) {
    load();
    const moved = [];
    for (const [name, value] of Object.entries(changes)) {
      const row = BY_NAME[name];
      const clean = row ? coerce(row, value) : undefined;
      if (clean === undefined) continue;
      if (JSON.stringify(values[name]) === JSON.stringify(clean)) continue;
      values[name] = clean;
      moved.push(name);
    }
    if (moved.length) {
      persist();
      Env.log.event("settings changed on another device", moved.join(", "));
      Bus.emit("settings:remote", moved);
    }
    return moved;
  }

  function persist() {
    const blob = Object.assign({ __v: VERSION, __at: Date.now() }, values);
    Env.write(KEY, blob);
    Env.keep(KEY, blob);
  }

  const listeners = [];
  function onChange(fn) { listeners.push(fn); }

  function exportSafe() {
    const out = {};
    for (const row of SCHEMA) {
      if (row.kind === "secret") out[row.name] = get(row.name) ? "(set)" : "(not set)";
      else out[row.name] = get(row.name);
    }
    return out;
  }

  const SHARED_GROUPS = ["configs", "landing", "filters"];
  const OWN = ["travel_type", "capacity", "extra_slots", "extra_type"];
  const planRows = () => SCHEMA.filter((r) => SHARED_GROUPS.includes(r.group) && !r.hidden);
  const assistRows = () => SCHEMA.filter((r) => r.group === "assist");
  const shareable = () => [...planRows().filter((r) => !OWN.includes(r.name)), ...assistRows()];
  const SHARE_MARK = "torn_oracle_travel";

  function exportShared() {
    const lines = [[SHARE_MARK, 1], ...shareable().map((row) => [row.name, get(row.name)])]
      .map(([name, v]) => "  " + JSON.stringify(name) + ": " + JSON.stringify(v));
    return "{\n" + lines.join(",\n") + "\n}";
  }

  function importShared(text) {
    let blob;
    try { blob = JSON.parse(text); } catch { return null; }
    if (!blob || typeof blob !== "object" || !blob[SHARE_MARK]) return null;
    let applied = 0;
    let skipped = 0;
    for (const row of shareable()) {
      if (!Object.prototype.hasOwnProperty.call(blob, row.name)) continue;
      if (set(row.name, blob[row.name])) applied += 1; else skipped += 1;
    }
    return { applied, skipped };
  }

  const PRESETS_KEY = "presets";
  const MAX_PRESETS = 12;
  const MAX_PRESET_NAME = 32;
  const presetRows = () => [...planRows(), ...assistRows()];
  // Fork : preset en place et comparaison avec les réglages actuels
  const CURRENT_PRESET_KEY = "fork_preset_current";
  const currentPreset = () => Env.read(CURRENT_PRESET_KEY, "") || "";
  function presetMatches(name) {
    const blob = presets()[name];
    return !!blob && presetRows().every((row) => !Object.prototype.hasOwnProperty.call(blob, row.name)
      || JSON.stringify(get(row.name)) === JSON.stringify(blob[row.name]));
  }

  function presets() {
    const live = Env.read(PRESETS_KEY, null) || Env.durable(PRESETS_KEY);
    return live && typeof live === "object" && !Array.isArray(live) ? live : {};
  }

  function storePresets(all) {
    Env.write(PRESETS_KEY, all);
    Env.keep(PRESETS_KEY, all);
  }

  function writePresets(all) {
    storePresets(all);
    listeners.forEach((fn) => { try { fn("presets", all); } catch (e) { Env.log.warn("settings listener", e); } });
  }

  function applyPresets(remote) {
    if (!remote || typeof remote !== "object" || Array.isArray(remote)) return false;
    const clean = {};
    for (const [name, blob] of Object.entries(remote)) {
      const key = String(name).trim().slice(0, MAX_PRESET_NAME);
      if (!key || !blob || typeof blob !== "object" || Array.isArray(blob)) continue;
      if (Object.keys(clean).length >= MAX_PRESETS) break;
      clean[key] = blob;
    }
    if (JSON.stringify(clean) === JSON.stringify(presets())) return false;
    storePresets(clean);
    return true;
  }

  function savePreset(name) {
    const all = presets();
    if (!all[name] && Object.keys(all).length >= MAX_PRESETS) return false;
    all[name] = Object.fromEntries(presetRows().map((row) => [row.name, get(row.name)]));
    writePresets(all);
    Env.write(CURRENT_PRESET_KEY, name);
    return true;
  }

  function loadPreset(name) {
    const blob = presets()[name];
    if (!blob || typeof blob !== "object") return null;
    let applied = 0;
    for (const row of presetRows()) {
      if (Object.prototype.hasOwnProperty.call(blob, row.name) && set(row.name, blob[row.name])) {
        applied += 1;
      }
    }
    Env.write(CURRENT_PRESET_KEY, name);
    return applied;
  }

  function renamePreset(name, to) {
    const all = presets();
    if (!all[name] || all[to]) return false;
    all[to] = all[name];
    delete all[name];
    writePresets(all);
    if (currentPreset() === name) Env.write(CURRENT_PRESET_KEY, to);
    return true;
  }

  function deletePreset(name) {
    const all = presets();
    delete all[name];
    writePresets(all);
    if (currentPreset() === name) Env.write(CURRENT_PRESET_KEY, "");
  }

  function aimAtRestock() {
    return get("landing_aim") === "restock";
  }

  function planCountries() {
    const chosen = get("plan_countries");
    return chosen && chosen.length ? chosen.slice() : Data.codes();
  }

  return {
    SCHEMA, BY_NAME, VERSION, MAX_MEDS, MAX_TRACKED, MAX_EXTRAS, MAX_EXTRA_COUNT, MAX_OWN_PRICES,
    load, all, get, set, apply, sync, onChange, exportSafe, exportShared, importShared,
    planCountries, aimAtRestock,
    MAX_PRESETS, MAX_PRESET_NAME, presets, applyPresets, savePreset, loadPreset, renamePreset, currentPreset, presetMatches,
    deletePreset,
    groups: () => ["account", "configs", "landing", "filters", "alerts", "options"],
  };
})();

const Bazaar = (() => {
  "use strict";

  const BASE = "https://weav3r.dev/api/marketplace";
  const BOOK_ROWS = 10;
  const LOWEST_MS = 5 * 60_000;
  const BOOK_MS = 10 * 60_000;
  const RETRY_MS = 60_000;
  const GAP_MS = 1_500;
  const REFUSED_MS = 10 * 60_000;

  let lowestMap = null;
  let lowestAt = 0;
  let lowestTried = 0;
  let lowestBusy = null;
  const books = new Map();
  let chain = Promise.resolve();
  let lastSent = 0;
  let refusedUntil = 0;

  function get(url) {
    return new Promise((resolve) => {
      Env.net({
        method: "GET", url, timeout: 20_000,
        onload: (res) => {
          let body = null;
          try { body = JSON.parse(res.responseText); } catch {}
          resolve({ status: res.status, body });
        },
        onerror: () => resolve({ status: 0, body: null }),
        ontimeout: () => resolve({ status: -1, body: null }),
      });
    });
  }

  const refused = () => Date.now() < refusedUntil;

  function heed(status) {
    if (status === 403 || status === 429) refusedUntil = Date.now() + REFUSED_MS;
  }

  async function readLowest() {
    lowestTried = Date.now();
    const r = await get(BASE);
    heed(r.status);
    const items = r.status === 200 && r.body && Array.isArray(r.body.items) ? r.body.items : null;
    if (!items) return;
    const out = new Map();
    for (const it of items) {
      const id = Number(it.item_id);
      const low = Number(it.lowest_price);
      if (id > 0 && low > 0) out.set(id, low);
    }
    lowestMap = out;
    lowestAt = Date.now();
  }

  function lowest() {
    const now = Date.now();
    if (lowestMap && now - lowestAt < LOWEST_MS) return Promise.resolve(lowestMap);
    if (refused() || !Env.visible() || now - lowestTried < RETRY_MS) return Promise.resolve(lowestMap);
    if (!lowestBusy) lowestBusy = readLowest().finally(() => { lowestBusy = null; });
    return lowestBusy.then(() => lowestMap);
  }

  const lowestOf = (id) => (lowestMap && lowestMap.get(Number(id))) || null;

  function clean(rows) {
    const out = [];
    for (const l of rows) {
      const price = Number(l && l.price);
      const quantity = Number(l && l.quantity);
      if (!(price > 0 && quantity > 0)) continue;
      const seller = Number(l.player_id);
      out.push({ price, quantity, player_id: seller > 0 ? seller : null,
                 player_name: typeof l.player_name === "string" && l.player_name ? l.player_name : null });
    }
    return out.sort((a, b) => a.price - b.price || a.quantity - b.quantity);
  }

  function cached(id) {
    const b = books.get(Number(id));
    return b && Date.now() - b.at < BOOK_MS ? b.rows : null;
  }

  async function readBook(id) {
    lastSent = Date.now();
    const r = await get(BASE + "/" + Number(id) + "?limit=" + BOOK_ROWS);
    heed(r.status);
    if (r.status !== 200 || !r.body || !Array.isArray(r.body.listings)) return null;
    const rows = clean(r.body.listings);
    books.set(Number(id), { at: Date.now(), rows });
    return rows;
  }

  function book(id, now) {
    const hit = cached(id);
    if (hit) return Promise.resolve(hit);
    if (refused()) return Promise.resolve(null);
    if (now) return readBook(id);
    const run = chain.then(async () => {
      if (cached(id)) return cached(id);
      if (refused() || !Env.visible()) return null;
      const wait = lastSent + GAP_MS - Date.now();
      if (wait > 0) await new Promise((done) => setTimeout(done, wait));
      return readBook(id);
    });
    chain = run.catch(() => null);
    return run;
  }

  return { lowest, lowestOf, book, cached, refused };
})();

const Oracle = (() => {
  "use strict";

  const HOST = "https://torn-oracle.duckdns.org";
  const PREFIX = "/api/v1";

  const SCRIPT_VERSION = "2.6.28";

  let backoffUntil = 0;
  let consecutiveFailures = 0;
  let updateDue = false;

  const MESSAGES = {
    backoff: "Torn Oracle asked for a moment. Trying again shortly.",
    no_xhr: "This userscript manager cannot reach Torn Oracle. Tampermonkey, "
          + "Violentmonkey and TornPDA can.",
    network: "Could not reach Torn Oracle. Check your connection.",
    timeout: "Torn Oracle took too long to answer.",
    bad_json: "Torn Oracle sent something this panel could not read.",
    no_token: "Torn Oracle needs an account to read the shops. Set one up in Settings.",
    bad_token: "Torn Oracle no longer recognises this account. Set it up again in Settings.",
    blocked: "This Torn account cannot use Torn Oracle.",
    rate_limited: "Too many requests at once. Torn Oracle catches up in a moment.",
    busy: "Torn Oracle is busy right now. Try again shortly.",
    internal: "Something went wrong on Torn Oracle's side.",
    premium_required: "Forecasts aren't available on this account yet. "
                    + "Stock and restock times are.",
    signup_closed: "Torn Oracle is not taking new accounts from the panel yet. "
                 + "Use /token new on Discord.",
    bad_key: "Torn did not accept that key.",
    bad_land_at: "Your flight has landed. Stock at landing is not shown.",
    too_many_watches: "That is as many watches as Torn Oracle allows. Remove one first.",
    too_many_tokens: "That is as many tokens as Torn Oracle allows. Delete an old one first.",
    no_account: "That Torn Oracle account no longer exists.",
    no_watch: "That watch is already gone.",
    no_token_found: "That token is already gone.",
    no_message: "Describe the problem.",
    too_long: "The description can be at most 4000 characters.",
    bad_link: "Links must start with http:// or https://.",
    long_link: "Links can be at most 500 characters.",
    too_many_links: "Add at most 8 links.",
    too_many_reports: "You can send 3 reports an hour. Try again later.",
    no_history: "No stock history for this item yet.",
  };

  const FALLBACK = "Torn Oracle could not answer that.";

  class OracleError extends Error {
    constructor(status, code, message, extra) {
      super(message);
      this.status = status;
      this.code = code;
      Object.assign(this, extra || {});
    }
  }

  function friendly(code) {
    return MESSAGES[code] || FALLBACK;
  }

  function token() {
    return Settings.get("oracle_token") || "";
  }

  function haveToken() {
    return token().length > 0;
  }

  function attempt(method, url, headers, body) {
    return new Promise((resolve, reject) => {
      Env.net({
        method,
        url,
        headers,
        data: body === undefined ? undefined : JSON.stringify(body),
        timeout: 30_000,
        onload: (res) => {
          if (!updateDue && /^x-oracle-update:\s*1\s*$/im.test(res.responseHeaders || "")) {
            updateDue = true;
            Bus.emit("oracle:update");
          }
          let payload = null;
          try { payload = JSON.parse(res.responseText); } catch {}
          if (res.status >= 200 && res.status < 300) {
            consecutiveFailures = 0;
            if (!payload) { reject(new OracleError(res.status, "bad_json", friendly("bad_json"))); return; }
            resolve(payload);
            return;
          }
          const err = (payload && payload.error) || {};
          const code = err.code || "http_" + res.status;
          if (res.status === 429 || res.status === 503) {
            const retry = Number(res.responseHeaders && /retry-after:\s*(\d+)/i.exec(res.responseHeaders)?.[1]) || 15;
            backoffUntil = Date.now() + retry * 1000;
          }
          consecutiveFailures += 1;
          reject(new OracleError(res.status, code, friendly(code),
                                 { serverMessage: err.message || null, detail: err }));
        },
        onerror: () => {
          consecutiveFailures += 1;
          reject(new OracleError(0, "network", friendly("network")));
        },
        ontimeout: () => {
          consecutiveFailures += 1;
          reject(new OracleError(0, "timeout", friendly("timeout")));
        },
      });
    });
  }

  const READ_RETRIES = 2;
  const RETRY_DELAY_MS = 700;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  async function request(method, path, body) {
    if (Date.now() < backoffUntil) {
      throw new OracleError(0, "backoff", friendly("backoff"));
    }
    if (!Env.caps.xhr) {
      throw new OracleError(0, "no_xhr", friendly("no_xhr"));
    }
    const url = HOST + PREFIX + path;
    const headers = { Accept: "application/json", "X-Oracle-Script-Version": SCRIPT_VERSION };
    if (haveToken()) headers.Authorization = "Bearer " + token();
    if (body !== undefined) headers["Content-Type"] = "application/json";

    const tries = method === "GET" ? READ_RETRIES + 1 : 1;
    let lastErr;
    for (let i = 0; i < tries; i += 1) {
      try {
        return await attempt(method, url, headers, body);
      } catch (err) {
        lastErr = err;
        const transient = err.code === "network" || err.code === "timeout";
        if (!transient || i === tries - 1) throw err;
        await sleep(RETRY_DELAY_MS);
      }
    }
    throw lastErr;
  }

  const get = (path) => request("GET", path);
  const post = (path, body) => request("POST", path, body || {});
  const del = (path, body) => request("DELETE", path, body);

  const me = () => get("/me").then((r) => r.data);

  const countries = (travel) =>
    get("/countries?travel=" + encodeURIComponent(travel)).then((r) => r.data);

  const shop = (code) =>
    get("/shop/" + encodeURIComponent(code)).then((r) => r.data);

  const stockHistory = (code, itemId, hours) =>
    get("/shop/" + encodeURIComponent(code) + "/" + Number(itemId) + "/history?hours=" + Number(hours))
      .then((r) => r.data);

  const itemStock = (itemId) =>
    get("/item/" + Number(itemId) + "/stock").then((r) => r.data);

  const dials = (q) => {
    q.set("floor", String(Settings.get("landing_floor") / 100));
    q.set("target", String(Settings.get("landing_target") / 100));
    q.set("aim", Settings.aimAtRestock() ? "1" : "0");
    return q;
  };

  const forecasts = (code, { travel, landAt, wait }) => {
    const q = dials(new URLSearchParams({ travel }));
    if (landAt) q.set("land_at", String(Math.floor(landAt / 1000)));
    if (wait !== undefined) q.set("aim", wait ? "1" : "0");
    return get("/forecasts/" + encodeURIComponent(code) + "?" + q).then((r) => r.data);
  };

  const exports = () => get("/exports").then((r) => r.data);

  const announcements = () => get("/announcements").then((r) => r.data.announcements);

  const board = ({ travel } = {}) => {
    const q = dials(new URLSearchParams());
    if (travel != null) q.set("travel", travel);
    return get("/board?" + q.toString()).then((r) => r.data);
  };

  const watches = () => get("/watches").then((r) => r.data.watches);

  const addWatch = (body) => post("/watches", body).then((r) => r.data);

  const removeWatch = (id) => del("/watches/" + Number(id)).then((r) => r.data);

  const tokensList = () =>
    get("/tokens").then((r) => ({ list: r.data.tokens, max: r.data.max }));

  const tokenCreate = (label) =>
    post("/tokens", label ? { label } : {}).then((r) => r.data);

  const tokenDelete = (id) => del("/tokens/" + Number(id)).then((r) => r.data);

  const putTrip = (body) => post("/trip", body).then((r) => r.data);
  const clearTrip = (body) => del("/trip", body).then((r) => r.data);

  const heartbeat = (body) => post("/trip/heartbeat", body).then((r) => r.data);

  const shareStock = (body) => post("/stock", body).then((r) => r.data);

  const planGet = () => get("/plan").then((r) => r.data);
  const planPut = (body) => post("/plan", body).then((r) => r.data);

  const history = (days) => get("/history?days=" + Number(days)).then((r) => r.data);
  const historyDelete = () => del("/history").then((r) => r.data);
  const historyRun = (run) => post("/history/run", run).then((r) => r.data);

  const settingsGet = () => get("/settings").then((r) => r.data);
  const settingsSave = (changes) => post("/settings", changes).then((r) => r.data);

  const report = (body) => post("/report", body).then((r) => r.data);

  const signup = (tornKey, evictOldest = false) => {
    const body = { key: tornKey };
    if (evictOldest) body.evict_oldest = true;
    return post("/signup", body).then((r) => r.data);
  };

  function health() {
    return {
      host: HOST,
      haveToken: haveToken(),
      backoffFor: Math.max(0, backoffUntil - Date.now()),
      consecutiveFailures,
    };
  }

  return {
    HOST, SCRIPT_VERSION, OracleError,
    haveToken, health, friendly,
    me, countries, shop, stockHistory, itemStock, forecasts, board, exports, announcements,
    watches, addWatch, removeWatch,
    tokensList, tokenCreate, tokenDelete,
    putTrip, clearTrip, heartbeat, shareStock,
    settingsGet, settingsSave, planGet, planPut, history, historyDelete, historyRun,
    signup, report,
    updateDue: () => updateDue,
  };
})();

const Account = (() => {
  "use strict";

  const TTL = 5 * 60_000;

  let data = null;
  let at = 0;
  let loading = false;

  async function load(force) {
    if (!Oracle.haveToken()) { data = null; return null; }
    if (loading) return data;
    if (!force && data && Date.now() - at < TTL) return data;
    loading = true;
    try {
      data = await Oracle.me();
      at = Date.now();
      Bus.emit("account", state());
    } catch (err) {
      Env.log.warn("account read failed", err.message);
    } finally {
      loading = false;
    }
    return data;
  }

  function forget() {
    data = null;
    at = 0;
  }

  function state() {
    return {
      haveToken: Oracle.haveToken(),
      known: data !== null,
      tornName: data ? data.torn_name : null,
      tornId: data ? data.torn_id : null,
      premium: data ? data.premium === true : false,
      discordLinked: data ? data.discord_linked === true : false,
      expiresAt: data && data.expires_at ? Date.parse(data.expires_at) : null,
    };
  }

  function knownWithoutDiscord() {
    return data !== null && data.discord_linked !== true;
  }

  return { load, forget, state, knownWithoutDiscord };
})();

const PlanSync = (() => {
  "use strict";

  const STORE_KEY = "plansync";
  const PUSH_DELAY_MS = 1_000;
  const MAX_RETRIES = 3;

  const STEP = { pending: 0, enroute: 1, abroad: 2, returning: 3, done: 4, missed: 4, unconfirmed: 4 };
  const FINISHED = 4;

  let known = false;
  let busy = false;
  let timer = null;
  let lastError = null;

  const STALE_MS = 12 * 3600_000;

  const held = () => Env.read(STORE_KEY, null) || { rev: 0, fp: "null" };
  const hold = (rev, plan) => Env.write(STORE_KEY, { rev, fp: JSON.stringify(plan) });
  const step = (rt) => STEP[rt && rt.status] || 0;

  function live(plan) {
    const last = plan && plan.legs.length ? plan.legs[plan.legs.length - 1].home_again : 0;
    return plan && Date.now() - last <= STALE_MS ? plan : null;
  }

  function merge(mine, theirs, theirsAt) {
    if (!theirs) return mine && mine.createdAt > theirsAt ? mine : null;
    if (!mine) return theirs;
    if (mine.createdAt !== theirs.createdAt) return mine.createdAt > theirs.createdAt ? mine : theirs;
    const base = (mine.shapedAt || 0) >= (theirs.shapedAt || 0) ? mine : theirs;
    const other = base === mine ? theirs : mine;
    const runtime = base.runtime.map((rt, i) => {
      const alt = other.runtime[i];
      return alt && Trip.sameLeg(base.legs[i], other.legs[i]) && step(alt) > step(rt) ? alt : rt;
    });
    let cursor = base.cursor;
    while (cursor < runtime.length && step(runtime[cursor]) === FINISHED) cursor += 1;
    return Object.assign({}, base, { runtime, cursor });
  }

  async function reconcile(remote, tries) {
    const h = held();
    const mine = Trip.shared();
    const mineFp = JSON.stringify(mine);
    if (remote.revision === h.rev && mineFp === h.fp) return;
    const theirs = live(remote.plan);
    const merged = remote.revision === h.rev ? mine
      : mineFp === h.fp ? theirs
        : merge(mine, theirs, remote.updated_at ? Date.parse(remote.updated_at) : 0);
    if (JSON.stringify(merged) !== mineFp) {
      const kind = Trip.applyShared(merged);
      if (kind) Bus.emit("plan:synced", kind);
    }
    const plan = Trip.shared();
    if (JSON.stringify(plan) === JSON.stringify(remote.plan)) { hold(remote.revision, plan); return; }
    try {
      const res = await Oracle.planPut({ base: remote.revision, plan });
      hold(res.revision, plan);
    } catch (err) {
      const current = err.code === "plan_conflict" && err.detail && err.detail.current;
      if (!current || tries >= MAX_RETRIES) throw err;
      await reconcile(current, tries + 1);
    }
  }

  async function pull() {
    if (!Oracle.haveToken() || busy) return;
    busy = true;
    try {
      const remote = await Oracle.planGet();
      known = true;
      await reconcile(remote, 1);
      lastError = null;
    } catch (err) {
      lastError = err.message;
      Env.log.warn("plan sync failed", err.code || err.message);
    } finally {
      busy = false;
    }
  }

  async function push() {
    timer = null;
    if (!known || busy || !Oracle.haveToken()) return;
    const h = held();
    const mine = Trip.shared();
    if (JSON.stringify(mine) === h.fp) return;
    busy = true;
    try {
      await reconcile({ revision: h.rev, plan: JSON.parse(h.fp), updated_at: null }, 1);
      lastError = null;
    } catch (err) {
      lastError = err.message;
      Env.log.warn("plan sync failed", err.code || err.message);
    } finally {
      busy = false;
    }
  }

  function changed() {
    if (!known) return;
    clearTimeout(timer);
    timer = setTimeout(push, PUSH_DELAY_MS);
  }

  function forget() {
    known = false;
    Env.write(STORE_KEY, null);
  }

  return { pull, changed, forget, state: () => ({ known, lastError }) };
})();

const Prices = (() => {
  "use strict";

  const LIST_KEY = "price_list";
  const FRESH_MS = 30 * 60_000;
  const RETRY_MS = 5 * 60_000;
  const PRESS_GAP_MS = 60_000;
  const REFUSED_MS = 15 * 60_000;

  const SOURCES = {
    te: { label: "TornExchange", short: "TE", needsKey: true },
    w3b: { label: "TornW3B", short: "W3B", needsKey: false },
  };

  let list = Env.read(LIST_KEY, null);
  let busy = false;
  let error = null;
  let triedAt = 0;
  let waitUntil = 0;
  let nameTried = null;

  const linked = () => (SOURCES[Settings.get("price_source")] ? Settings.get("price_source") : null);
  const trader = () => Settings.get("price_trader").trim();
  const listKey = (src, who) => src + ":" + (who.toLowerCase() || "me");
  const needsKey = () => linked() === "te" && !Settings.get("te_key");

  function current() {
    const src = linked();
    return src && list && list.key === listKey(src, trader()) ? list : null;
  }

  function own(id) {
    const e = Settings.get("own_prices")[id];
    return e ? e.price : null;
  }

  function listed(id) {
    const l = current();
    const p = l && l.items[id];
    return p > 0 ? p : null;
  }

  function lookup(id) {
    const hand = own(id);
    if (hand !== null) return { price: hand, from: "hand" };
    const p = listed(id);
    return p !== null ? { price: p, from: linked() } : null;
  }

  function price(id) {
    if (Settings.get("sell_to") === "city") return null;
    const hit = lookup(id);
    return hit ? hit.price : null;
  }

  function get(url) {
    return new Promise((resolve) => {
      Env.net({
        method: "GET", url, timeout: 20_000,
        onload: (res) => {
          let body = null;
          try { body = JSON.parse(res.responseText); } catch {}
          resolve({ status: res.status, body });
        },
        onerror: () => resolve({ status: 0, body: null }),
        ontimeout: () => resolve({ status: -1, body: null }),
      });
    });
  }

  async function me() {
    const acct = Account.state();
    if (acct.tornId) return String(acct.tornId);
    if (!Torn.haveKey()) return null;
    const res = await Torn.verify(Settings.get("torn_key"));
    return res.ok && res.id ? String(res.id) : null;
  }

  function unreachable(label, status) {
    if (status === 0) return "Could not reach " + label + ".";
    if (status === -1) return label + " took too long to answer.";
    return label + " could not answer.";
  }

  async function readTE(who, whoText, key) {
    const r = await get("https://tornexchange.com/api/prices/" + encodeURIComponent(who)
      + "?key=" + encodeURIComponent(key));
    if (r.status === 429) {
      const secs = Number(r.body && r.body.retry_after) || 60;
      waitUntil = Date.now() + Math.max(secs, 60) * 1000;
      throw new Error("TornExchange asked to wait. Prices refresh after that.");
    }
    if (r.status === 401) throw new Error("TornExchange did not accept that key.");
    if (r.status === 400 || r.status === 404) {
      throw new Error("TornExchange has no price list for " + whoText + ".");
    }
    const data = r.body && r.body.data;
    const rows = Array.isArray(data && data.items) ? data.items : Array.isArray(data) ? data : null;
    if (r.status !== 200 || !rows) throw new Error(unreachable("TornExchange", r.status));
    return rows.map((x) => [Number(x.item_id), Number(x.price)]);
  }

  async function readW3B(who, whoText) {
    if (!/^\d+$/.test(who)) throw new Error("TornW3B needs a Torn ID, like 1234567.");
    const r = await get("https://weav3r.dev/api/pricelist/" + who);
    if (r.status === 403 || r.status === 429) {
      waitUntil = Date.now() + REFUSED_MS;
      throw new Error("TornW3B refused the request. Prices refresh later.");
    }
    if (r.status === 400 || r.status === 404) {
      throw new Error("TornW3B has no price list for " + whoText + ".");
    }
    if (r.status !== 200 || !Array.isArray(r.body)) throw new Error(unreachable("TornW3B", r.status));
    return r.body.map((x) => [Number(x.itemId), Number(x.buyPrice)]);
  }

  async function fetchList(src, who, key) {
    if (!Env.caps.xhr) throw new Error("This userscript manager cannot reach other sites.");
    const id = who || await me();
    if (!id) throw new Error("Add your Torn API key first, or name a trader.");
    const whoText = who || "you";
    const rows = src === "te" ? await readTE(id, whoText, key) : await readW3B(id, whoText);
    const items = {};
    for (const [itemId, p] of rows) {
      if (Number.isInteger(itemId) && itemId > 0 && p > 0) items[itemId] = Math.round(p);
    }
    if (!Object.keys(items).length) throw new Error("That price list has no prices.");
    const k = listKey(src, who);
    return { key: k, at: Date.now(), items, name: list && list.key === k ? list.name : undefined };
  }

  async function lookupName(who) {
    if (!/^\d+$/.test(who) || !Torn.haveKey()) return null;
    try {
      const res = await Torn.otherBasic(who);
      return (res && res.profile && res.profile.name) || null;
    } catch { return null; }
  }

  async function fillName() {
    const l = current();
    if (!l || l.name || nameTried === l.key) return;
    nameTried = l.key;
    const name = await lookupName(trader());
    const now = current();
    if (!name || !now || now.key !== l.key) return;
    store(Object.assign({}, now, { name }));
    Panel.refresh("settings");
  }

  function changed() {
    if (Trip.get().active) Panel.flash("Re-plan to use the new prices.");
    Panel.refresh();
  }

  function store(next) {
    list = next;
    Env.write(LIST_KEY, next);
  }

  async function link(src, who, key) {
    if (!SOURCES[src] || busy) return { ok: false, message: null };
    if (Date.now() < waitUntil) return { ok: false, message: SOURCES[src].label + " asked to wait. Try again later." };
    if (SOURCES[src].needsKey && !key) return { ok: false, message: "Paste your TornExchange API key." };
    busy = true;
    triedAt = Date.now();
    Panel.refresh("settings");
    try {
      const next = await fetchList(src, who, key);
      Settings.set("te_key", src === "te" ? key : "");
      Settings.set("price_trader", who);
      Settings.set("price_source", src);
      store(next);
      nameTried = null;
      fillName();
      error = null;
      Env.log.event("price list linked", SOURCES[src].label + ", " + Object.keys(next.items).length + " items");
      changed();
      return { ok: true, message: SOURCES[src].label + " linked. " + Fmt.plural(Object.keys(next.items).length, "price") + " read." };
    } catch (err) {
      Env.log.warn("price list link failed", err.message);
      return { ok: false, message: err.message };
    } finally {
      busy = false;
      Panel.refresh("settings");
    }
  }

  function unlink() {
    Settings.set("price_source", "");
    Settings.set("price_trader", "");
    Settings.set("te_key", "");
    store(null);
    error = null;
    waitUntil = 0;
    changed();
  }

  async function refresh(force) {
    const src = linked();
    if (!src || busy || !Env.visible() || needsKey()) return null;
    fillName();
    const now = Date.now();
    if (now < waitUntil) return "wait";
    const l = current();
    if (force && now - triedAt < PRESS_GAP_MS) return "recent";
    if (!force && ((l && now - l.at < FRESH_MS) || now - triedAt < RETRY_MS)) return null;
    busy = true;
    triedAt = now;
    Panel.refresh("settings");
    try {
      const next = await fetchList(src, trader(), Settings.get("te_key"));
      const moved = !l || JSON.stringify(l.items) !== JSON.stringify(next.items);
      store(next);
      error = null;
      if (moved) changed();
    } catch (err) {
      error = err.message;
      Env.log.warn("price list refresh failed", err.message);
    } finally {
      busy = false;
      Panel.refresh("settings");
    }
    return null;
  }

  function remoteLink() {
    if (linked() !== "te") Settings.set("te_key", "");
    error = null;
    triedAt = 0;
    refresh(false);
  }

  function setOwn(id, name, value) {
    const all = Object.assign({}, Settings.get("own_prices"));
    if (value > 0 && !all[id] && Object.keys(all).length >= Settings.MAX_OWN_PRICES) return false;
    if (value > 0) all[id] = { price: Math.round(value), name };
    else delete all[id];
    if (!Settings.set("own_prices", all)) return false;
    changed();
    return true;
  }

  function clearOwn() {
    Settings.set("own_prices", {});
    changed();
  }

  function state() {
    const src = linked();
    const l = current();
    return {
      source: src,
      label: src ? SOURCES[src].label : null,
      trader: trader(),
      traderName: (l && l.name) || trader(),
      count: l ? Object.keys(l.items).length : 0,
      at: l ? l.at : null,
      busy,
      error,
      needsKey: needsKey(),
    };
  }

  const ownList = () => Object.entries(Settings.get("own_prices"))
    .map(([id, e]) => ({ id: Number(id), name: e.name, price: e.price }))
    .sort((a, b) => a.name.localeCompare(b.name));

  function start() {
    refresh(false);
    setInterval(() => refresh(false), 60_000);
  }

  return {
    SOURCES, lookup, listed, own, price, link, unlink, refresh, remoteLink, start, setOwn, clearOwn,
    state, ownList,
    label: (src) => (SOURCES[src] ? SOURCES[src].label : null),
    short: (src) => (SOURCES[src] ? SOURCES[src].short : null),
  };
})();

const SettingsSync = (() => {
  "use strict";

  const DIRTY_KEY = "settings_dirty";
  const MARK_KEY = "settings_mark";

  const SEEDED = new Set(["assist_kit", "assist_track", "assist_auto_track", "assist_best_n",
                          "assist_export", "assist_sell_extras", "plan_items", "extra_slots", "extra_type",
                          "own_prices", "price_source", "price_trader", "keep_history", "tracking"]);
  let pulledAt = 0;
  let pulling = false;
  let pushRun = null;
  let again = false;
  let lastError = null;
  let known = false;
  let marks = 0;

  function dirty() {
    const d = Env.read(DIRTY_KEY, null);
    return d && typeof d === "object" && !Array.isArray(d) ? d : {};
  }

  function mark(names) {
    if (!names.length) return;
    const d = dirty();
    const at = Env.tabId + ":" + (++marks);
    for (const name of names) d[name] = at;
    Env.write(DIRTY_KEY, d);
    Env.write(MARK_KEY, at);
  }

  function settle(sent) {
    const d = dirty();
    for (const [name, at] of Object.entries(sent)) if (d[name] === at) delete d[name];
    Env.write(DIRTY_KEY, d);
  }

  const rows = () => Settings.SCHEMA.filter((r) => r.sync);

  function toWire(row, v) {
    if (row.pct) return v / 100;
    if (row.kind === "types") {
      const list = row.name === "item_types" && !v.length ? Data.ITEM_TYPES : v;
      return list.map((t) => t.toLowerCase());
    }
    return v;
  }

  function fromWire(row, v) {
    if (v === null || v === undefined) return undefined;
    if (row.pct) return Math.round(v * 100);
    if (row.kind === "types") {
      return [...new Set(v.map(Data.itemType).filter(Boolean))];
    }
    return v;
  }

  function push() {
    if (pushRun) { again = true; return pushRun; }
    pushRun = send().finally(() => { pushRun = null; });
    return pushRun;
  }

  async function send() {
    do {
      again = false;
      const sent = dirty();
      const names = Object.keys(sent);
      if (!known || !Oracle.haveToken() || !names.length) return;
      Settings.load();
      const body = {};
      for (const name of names) {
        if (name === "presets") { body.presets = Settings.presets(); continue; }
        const row = Settings.BY_NAME[name];
        if (row && row.sync) body[row.sync] = toWire(row, Settings.get(name));
      }
      try {
        if (Object.keys(body).length) await Oracle.settingsSave(body);
        settle(sent);
        pulledAt = Date.now();
        lastError = null;
      } catch (err) {
        if (err.status >= 400 && err.status < 500 && err.status !== 429) settle(sent);
        lastError = err.message;
        Env.log.warn("settings save failed", err.message);
        again = false;
      }
      Bus.emit("sync");
    } while (again);
  }

  async function pull() {
    if (!Oracle.haveToken() || pulling) return;
    pulling = true;
    try {
      if (known && Object.keys(dirty()).length) await push();
      const before = Env.read(MARK_KEY, null);
      const remote = await Oracle.settingsGet();
      lastError = null;
      known = true;
      const havePresets = Object.keys(Settings.presets()).length > 0;
      if (!remote.saved) {
        mark(rows().map((r) => r.name).concat(havePresets ? ["presets"] : []));
        await push();
        return;
      }
      if (Env.read(MARK_KEY, null) !== before) {
        await push();
        return;
      }
      pulledAt = Date.now();
      const d = dirty();
      const seed = [];
      const changes = {};
      for (const row of rows()) {
        if (d[row.name]) continue;
        if (SEEDED.has(row.name) && remote[row.sync] === null
            && JSON.stringify(Settings.get(row.name)) !== JSON.stringify(row.def)) {
          seed.push(row.name);
          continue;
        }
        const v = fromWire(row, remote[row.sync]);
        if (v !== undefined) changes[row.name] = v;
      }
      const moved = Settings.apply(changes);
      if (!d.presets) {
        if (remote.presets === null || remote.presets === undefined) {
          if (havePresets && remote.presets === null) seed.push("presets");
        } else if (Settings.applyPresets(remote.presets) && !moved.length) {
          Bus.emit("settings:remote", ["presets"]);
        }
      }
      mark(seed);
      if (Object.keys(dirty()).length) await push();
    } catch (err) {
      lastError = err.message;
      Env.log.warn("settings sync failed", err.message);
    } finally {
      pulling = false;
      Bus.emit("sync");
    }
  }

  function changed(name) {
    const row = Settings.BY_NAME[name];
    if (name !== "presets" && !(row && row.sync)) return;
    mark([name]);
    push();
  }

  function forget() {
    Env.write(DIRTY_KEY, {});
    pulledAt = 0;
    lastError = null;
    known = false;
  }

  function state() {
    return { lastError, pulledAt, pending: Object.keys(dirty()).length };
  }

  return { pull, push, changed, forget, state };
})();

const Phase = (() => {
  "use strict";

  const PHASES = ["home", "outbound", "abroad", "inbound"];

  const PHASE_EVENT = {
    "home>outbound": "departed",
    "outbound>abroad": "landed",
    "abroad>inbound": "returning",
    "inbound>home": "returned_home",
  };

  const TORN = "torn";

  const TRAVEL_RE = /^travell?ing from (.+?) to (.+?)$/;

  function parseTravelDescription(description) {
    const m = TRAVEL_RE.exec(String(description || "").trim().toLowerCase());
    if (!m) return null;
    return { origin: m[1].trim(), dest: m[2].trim() };
  }

  function flightDirection(description) {
    const parsed = parseTravelDescription(description);
    if (!parsed) return null;
    if (parsed.dest === TORN) return "inbound";
    if (parsed.origin === TORN) return "outbound";
    return null;
  }

  function liveCountryCode(state, description) {
    const desc = String(description || "").trim();
    if (state === "Abroad") {
      const low = desc.toLowerCase();
      if (!low.startsWith("in ")) return null;
      return Data.CODE_BY_NAME[low.slice(3).trim()] || null;
    }
    if (state === "Traveling") {
      const parsed = parseTravelDescription(desc);
      if (!parsed) return null;
      if (parsed.origin === TORN && parsed.dest !== TORN) {
        return Data.CODE_BY_NAME[parsed.dest] || null;
      }
      return null;
    }
    return null;
  }

  function travelPhase(state, description, prevPhase) {
    if (state === "Traveling") {
      const direction = flightDirection(description);
      if (direction !== null) return direction;
      if (prevPhase === "outbound" || prevPhase === "inbound") return prevPhase;
      if (prevPhase === "abroad") return "inbound";
      if (prevPhase === "home") return "outbound";
      return null;
    }
    if (state === "Abroad") return "abroad";
    if (state === "Okay") return "home";
    return null;
  }

  function phaseWalk(prev, next) {
    if (next === null || next === undefined) return [];
    const start = PHASES.indexOf(prev) >= 0 ? prev : "home";
    if (start === next) return [];
    const events = [];
    let i = PHASES.indexOf(start);
    for (let n = 0; n < PHASES.length; n++) {
      const from = PHASES[i];
      const j = (i + 1) % PHASES.length;
      const event = PHASE_EVENT[from + ">" + PHASES[j]];
      if (event) events.push(event);
      i = j;
      if (PHASES[i] === next) break;
    }
    return events;
  }

  const BUY_RESIDUAL_TOLERANCE = 0.15;

  function evaluateBuy(drop, unitCost, maxUnits) {
    if (!(unitCost > 0) || drop < unitCost * 0.5) return { verdict: "none", units: 0 };
    const k = Math.round(drop / unitCost);
    if (k < 1) return { verdict: "none", units: 0 };
    const residual = Math.abs(drop - k * unitCost);
    const clean = residual <= Math.max(unitCost * BUY_RESIDUAL_TOLERANCE, 1);
    if (maxUnits > 0 && k > maxUnits) return { verdict: "ambiguous", units: k };
    return { verdict: clean ? "bought" : "ambiguous", units: k };
  }

  const IDENTIFY_TOLERANCE = 0.02;

  const UNEXPECTED_RANK = 99;

  function preferRank(itemId, preferIds) {
    for (let i = 0; i < (preferIds || []).length; i++) {
      if (preferIds[i] !== null && preferIds[i] !== undefined && preferIds[i] === itemId) return i;
    }
    return UNEXPECTED_RANK;
  }

  function buyFits(drop, priced, maxUnits, preferIds) {
    if (!(drop > 0)) return [];
    const fits = [];
    for (const item of priced || []) {
      const cost = item.cost;
      if (!(cost > 0) || drop < cost * 0.5) continue;
      const k = Math.round(drop / cost);
      if (k < 1 || (maxUnits > 0 && k > maxUnits)) continue;
      const residual = Math.abs(drop - k * cost);
      if (residual > Math.max(cost * IDENTIFY_TOLERANCE, 1)) continue;
      fits.push({
        error: residual / cost,
        rank: preferRank(item.itemId, preferIds),
        itemId: item.itemId, name: item.name, cost, units: k,
      });
    }
    fits.sort((a, b) => (a.error - b.error) || (a.rank - b.rank));
    return fits;
  }

  function uniqueFit(fits) {
    if (!fits || !fits.length) return null;
    const best = fits[0];
    if (best.rank !== UNEXPECTED_RANK) return best;
    return fits.length === 1 ? best : null;
  }

  function identifyBuy(drop, priced, maxUnits, preferIds) {
    return uniqueFit(buyFits(drop, priced, maxUnits, preferIds));
  }

  function statusFromBasic(payload) {
    const inner = (payload && (payload.profile || payload.basic)) || payload || {};
    const status = inner.status;
    if (!status || typeof status !== "object") return { state: null, description: "" };
    return { state: status.state || null, description: status.description || "" };
  }

  const RACING_ICON_ID = 17;

  function inRace(payload) {
    const icons = (payload && payload.icons) || [];
    if (!Array.isArray(icons)) return false;
    return icons.some((i) => i && i.id === RACING_ICON_ID);
  }

  return {
    PHASES, PHASE_EVENT,
    parseTravelDescription, flightDirection, liveCountryCode,
    travelPhase, phaseWalk, evaluateBuy, statusFromBasic, inRace,
    buyFits, uniqueFit, identifyBuy,
    BUY_RESIDUAL_TOLERANCE, IDENTIFY_TOLERANCE,
  };
})();

const Torn = (() => {
  "use strict";

  const BASE = "https://api.torn.com/v2";
  const COMMENT = "Oracle Travel";

  const RPM_BUDGET = 40;
  const WINDOW_MS = 60_000;

  const FATAL_KEY = new Set([1, 2, 10, 13]);
  const PAUSED = new Set([18]);
  const RATE_LIMITED = new Set([5]);
  const ACCESS_LEVEL = new Set([16]);
  const DAILY_CAP = new Set([14]);

  const MESSAGES = {
    1: "Your Torn key is missing. Re-save it in Settings.",
    2: "Torn rejected your API key. Replace it in Settings.",
    5: "Torn is rate-limiting this key. Torn Oracle slows down and tries again.",
    9: "Torn's API is in maintenance. Nothing to do but wait.",
    10: "Your Torn key has been disabled. Make a new one and replace it in Settings.",
    13: "Your Torn key was disabled for inactivity. Make a new one in Torn "
      + "and replace it in Settings.",
    14: "You have hit Torn's daily API limit. It resets tomorrow.",
    16: "This key does not have enough access. Limited is the minimum.",
    18: "Your Torn key is paused. Un-pause it in Torn's API settings.",
  };

  const stamps = [];
  const inflight = new Map();
  const cache = new Map();

  let keyState = "unknown";
  let lastError = null;
  let verdictFor = null;
  let limitedUntil = 0;

  function budgetLeft() {
    const cutoff = Date.now() - WINDOW_MS;
    while (stamps.length && stamps[0] < cutoff) stamps.shift();
    return RPM_BUDGET - stamps.length;
  }

  function key() {
    return Settings.get("torn_key") || "";
  }

  function haveKey() {
    return key().length > 0;
  }

  function reconcile() {
    if (verdictFor !== null && verdictFor !== key()) forget();
  }

  class TornError extends Error {
    constructor(code, message, raw) {
      super(message);
      this.code = code;
      this.raw = raw || null;
      this.fatal = FATAL_KEY.has(code) || ACCESS_LEVEL.has(code) || DAILY_CAP.has(code);
    }
  }

  function friendly(code) {
    return MESSAGES[code] || "Torn would not answer that request.";
  }

  function raw(path, params) {
    const query = new URLSearchParams(params || {});
    query.set("comment", COMMENT);
    query.set("key", key());
    const url = BASE + "/" + path.replace(/^\//, "") + "?" + query.toString();
    return new Promise((resolve, reject) => {
      if (!Env.caps.xhr) {
        reject(new TornError(-1, "This userscript manager cannot reach the Torn "
                                 + "API. Tampermonkey, Violentmonkey and TornPDA can."));
        return;
      }
      Env.net({
        method: "GET",
        url,
        timeout: 20_000,
        headers: { Accept: "application/json" },
        onload: (res) => {
          let payload;
          try { payload = JSON.parse(res.responseText); }
          catch { reject(new TornError(-1, "Torn sent something that was not JSON.")); return; }
          if (payload && payload.error) {
            const code = Number(payload.error.code);
            reject(new TornError(code, friendly(code),
                                 String(payload.error.error || "unknown")));
            return;
          }
          resolve(payload);
        },
        onerror: () => reject(new TornError(-1, "Could not reach the Torn API.")),
        ontimeout: () => reject(new TornError(-1, "The Torn API timed out.")),
      });
    });
  }

  async function get(path, { params = null, ttl = 0, priority = false } = {}) {
    if (!haveKey()) throw new TornError(-1, "No Torn API key saved yet.");
    reconcile();
    if (keyState === "invalid") {
      throw new TornError(2, "Your saved Torn key was rejected. Replace it in Settings.");
    }

    const cacheKey = path + "?" + new URLSearchParams(params || {}).toString();
    if (ttl > 0) {
      const hit = cache.get(cacheKey);
      if (hit && Date.now() - hit.at < ttl) return hit.payload;
    }

    const shared = inflight.get(cacheKey);
    if (shared) return shared;

    if (Date.now() < limitedUntil || (!priority && budgetLeft() <= 2)) {
      const hit = cache.get(cacheKey);
      if (hit) return hit.payload;
      throw new TornError(-2, "Holding off on Torn API calls for a moment.");
    }

    stamps.push(Date.now());
    const promise = raw(path, params)
      .then((payload) => {
        keyState = "ok";
        verdictFor = key();
        lastError = null;
        if (ttl > 0) cache.set(cacheKey, { at: Date.now(), payload });
        return payload;
      })
      .catch((err) => {
        lastError = err;
        verdictFor = key();
        if (FATAL_KEY.has(err.code)) keyState = "invalid";
        else if (PAUSED.has(err.code)) keyState = "paused";
        else if (DAILY_CAP.has(err.code)) keyState = "capped";
        else if (RATE_LIMITED.has(err.code)) limitedUntil = Date.now() + WINDOW_MS;
        Env.log.warn("Torn " + path + " failed", err.message);
        throw err;
      })
      .finally(() => inflight.delete(cacheKey));

    inflight.set(cacheKey, promise);
    return promise;
  }

  const BUY_LOG = 4201;
  const DEPART_LOG = 6000;
  const LOG_CHECK_MS = 600_000;
  let logs = { key: null, ok: false, at: 0 };

  async function logAccess() {
    if (logs.key === key() && Date.now() - logs.at < LOG_CHECK_MS) return logs.ok;
    let info;
    try {
      info = ((await get("key/info", { ttl: 300_000 })) || {}).info || {};
    } catch (err) {
      logs = { key: key(), ok: false, at: Date.now() - LOG_CHECK_MS + 60_000 };
      throw err;
    }
    const access = info.access || {};
    const ids = ((access.log && access.log.available) || []).flatMap((c) => c.log_ids || []);
    const granted = ids.includes(BUY_LOG) && ids.includes(DEPART_LOG);
    logs = { key: key(), ok: access.type === "Full Access" || granted, at: Date.now() };
    return logs.ok;
  }

  const logsKnown = () => (logs.key === key() && logs.at ? logs.ok : null);

  const LOG_KEY_URL = "https://www.torn.com/preferences.php#tab=api?step=addNewKey&title=Torn%20Oracle"
    + "&user=basic,profile,travel,money,bars,cooldowns,personalstats,races,icons,events,newevents,"
    + "inventory,display,log&market=itemmarket&torn=items,museum&logIds=87";

  async function abroadBuys(code, fromMs) {
    const area = Data.TORN_IDS[code];
    const payload = await get("user/log", {
      params: { log: BUY_LOG + "," + DEPART_LOG, from: Math.floor(fromMs / 1000), limit: 100 },
    });
    const entries = ((payload && payload.log) || []).filter((e) => e && e.details && e.data);
    const departs = entries
      .filter((e) => e.details.id === DEPART_LOG && Number(e.data.destination) === area)
      .map((e) => e.timestamp * 1000);
    const since = departs.length ? Math.max(...departs) : fromMs;
    return entries
      .filter((e) => e.details.id === BUY_LOG && Number(e.data.area) === area && e.timestamp * 1000 >= since)
      .map((e) => ({
        at: e.timestamp * 1000,
        id: Number(e.data.item),
        units: Number(e.data.quantity),
        cost: Number(e.data.cost_each),
        code: Data.codeOfTornId(e.data.area),
      }))
      .filter((b) => b.id > 0 && b.units > 0 && b.cost > 0 && b.code);
  }

  const api = {
    basic: () => get("user/basic", { ttl: 0, priority: true }),

    travel: () => get("user/travel", { ttl: 0, priority: true }),

    money: () => get("user/money", { ttl: 0, priority: true }),
    bars: () => get("user/bars", { ttl: 20_000 }),
    cooldowns: () => get("user/cooldowns", { ttl: 20_000 }),
    profile: () => get("user/profile", { ttl: 60_000 }),
    personalstats: () => get("user/personalstats", { ttl: 300_000 }),
    races: () => get("user/races", { ttl: 60_000 }),

    icons: () => get("user/icons", { ttl: 60_000 }),

    newEvents: () => get("user/newevents", { ttl: 30_000 }),
    events: (limit = 25) => get("user/events", { params: { limit }, ttl: 30_000 }),

    otherProfile: (id) => get("user/" + Number(id) + "/profile", { ttl: 120_000 }),
    otherBasic: (id) => get("user/" + Number(id) + "/basic", { ttl: 60_000 }),

    itemMarket: (itemId, limit = 5) =>
      get("market/" + Number(itemId) + "/itemmarket", { params: { limit }, ttl: 60_000 }),

    items: () => get("torn/items", { ttl: 6 * 3600_000 }),

    keyInfo: () => get("key/info", { ttl: 300_000 }),
  };

  function verify(candidate) {
    const query = new URLSearchParams({ comment: COMMENT, key: candidate });
    const url = BASE + "/user/basic?" + query.toString();
    return new Promise((resolve) => {
      if (!Env.caps.xhr) {
        resolve({ ok: false, message: "This userscript manager cannot reach the "
                                    + "Torn API. Tampermonkey, Violentmonkey and "
                                    + "TornPDA can." });
        return;
      }
      Env.net({
        method: "GET", url, timeout: 20_000,
        onload: (res) => {
          let payload;
          try { payload = JSON.parse(res.responseText); }
          catch { resolve({ ok: false, message: "Torn sent something unreadable." }); return; }
          if (payload && payload.error) {
            resolve({ ok: false, message: friendly(Number(payload.error.code)) });
            return;
          }
          const inner = (payload && (payload.profile || payload.basic)) || {};
          resolve({ ok: true, id: inner.id || null, name: inner.name || null });
        },
        onerror: () => resolve({ ok: false, message: "Could not reach the Torn API." }),
        ontimeout: () => resolve({ ok: false, message: "The Torn API timed out." }),
      });
    });
  }

  function health() {
    reconcile();
    return {
      haveKey: haveKey(),
      state: keyState,
      budgetLeft: budgetLeft(),
      budget: RPM_BUDGET,
      lastError: lastError
        ? { code: lastError.code, message: lastError.message, raw: lastError.raw || null }
        : null,
    };
  }

  function forget() {
    logs = { key: null, ok: false, at: 0 };
    cache.clear();
    keyState = "unknown";
    verdictFor = null;
    lastError = null;
    limitedUntil = 0;
  }

  return Object.assign(api, { get, verify, health, haveKey, forget, logAccess, logsKnown, abroadBuys, LOG_KEY_URL, TornError });
})();

const Trip = (() => {
  "use strict";

  const STORE_KEY = "trip";
  const VERSION = 2;

  const LATE_SOFT_MS = 5 * 60_000;
  const LATE_HARD_MS = 20 * 60_000;
  const LATE_GRACE_MS = 60_000;

  const STALE_MS = 100_000;

  const LANDING_BUFFER_MS = 2 * 60_000;

  const NONE = -1;
  const FREE = -2;
  const OUTBOX_KEY = "run_outbox";
  const MAX_OUTBOX = 50;
  const MAX_RUN_MS = 12 * 3600_000;

  let state = null;

  let revision = 0;

  function blank() {
    return {
      __v: VERSION,
      active: false,
      legs: [],
      runtime: [],
      cursor: 0,
      phase: null,
      since: 0,
      observedAt: 0,
      country: null,
      from: null,
      arrivalAt: null,
      racing: false,
      preserved: 0,
      endsAt: null,
      offPlan: null,
      free: null,
      journal: [],
      planNote: null,
      createdAt: 0,
      shapedAt: 0,
      summary: null,
    };
  }

  function legRuntime() {
    return {
      status: "pending",
      departedAt: null,
      landedAt: null,
      leftAt: null,
      homeAt: null,
      arrivalAt: null,
      boughtQty: null,
      spend: null,
      paidCost: null,
      item: null,
      flewTo: null,
      ambiguous: null,
      baseline: null,
      weakBaseline: false,
      rebaseAt: null,
      shelf: null,
      extra: [],
      walletBooks: [],
    };
  }

  function load() {
    const stored = migrate(Env.read(STORE_KEY, null));
    if (stored && stored.__v === VERSION && Array.isArray(stored.legs)) {
      state = Object.assign(blank(), stored);
      const last = state.legs.length ? state.legs[state.legs.length - 1].home_again : 0;
      if (state.active && last && Date.now() - last > MAX_RUN_MS) {
        Env.log.info("Ended a plan whose last run was over 12 hours ago.");
        stop("The plan's time ran out.");
      }
    } else {
      state = blank();
    }
    return state;
  }

  function migrate(stored) {
    if (!stored || typeof stored !== "object") return stored;

    if (stored.__v === 1) {
      stored.runtime = (Array.isArray(stored.runtime) ? stored.runtime : [])
        .map((rt) => Object.assign(legRuntime(), rt, {
          item: null, baseline: null, weakBaseline: false, shelf: null,
        }));
      delete stored.wallet;
      delete stored.walletPhase;
      stored.__v = 2;
    }

    return stored;
  }

  function save() {
    const stored = Env.read(STORE_KEY, null);
    state.savedAt = Math.max(Date.now(), ((stored && stored.savedAt) || 0) + 1);
    Env.write(STORE_KEY, state);
  }

  function sync() {
    const stored = migrate(Env.read(STORE_KEY, null));
    if (!stored || stored.__v !== VERSION || !Array.isArray(stored.legs)) return false;
    if (state !== null && !((stored.savedAt || 0) > (state.savedAt || 0))) return false;
    const before = shape();
    state = Object.assign(blank(), stored);
    if (shape() !== before) revision += 1;
    return true;
  }

  function shape() {
    if (state === null) return "-";
    return (state.createdAt || 0) + "|" + state.legs.length + "|" + (state.active ? 1 : 0);
  }

  function get() {
    if (state === null) load();
    return state;
  }

  function journal(kind, text, detail) {
    const s = get();
    s.journal.push({ at: Date.now(), kind, text, detail: detail || null });
    if (s.journal.length > 120) s.journal.splice(0, s.journal.length - 120);
    Env.log.event(text, detail);
  }

  function started() {
    const s = get();
    return s.active && s.runtime.some((rt) => rt.status !== "pending");
  }

  function dayOver(now) {
    const s = get();
    now = now || Date.now();
    if (!s.active || !s.endsAt || now < s.endsAt) return false;
    if (s.phase !== "home" && s.phase !== null) return false;
    return !s.runtime.some((rt) =>
      rt.status === "enroute" || rt.status === "abroad" || rt.status === "returning");
  }

  function flownCount() {
    const s = get();
    let n = 0;
    while (n < s.legs.length && s.runtime[n].status !== "pending") n += 1;
    return n;
  }

  function adopt(legs, note, endsAt) {
    const s = get();
    s.legs = legs.slice();
    s.endsAt = endsAt || null;
    s.runtime = legs.map(legRuntime);
    s.cursor = 0;
    s.active = true;
    s.offPlan = null;
    s.planNote = note || null;
    s.createdAt = Date.now();
    s.shapedAt = s.createdAt;
    s.preserved = 0;
    s.summary = null;
    revision += 1;
    save();
    journal("plan", legs.length + (legs.length === 1 ? " run planned" : " runs planned"));
    return s;
  }

  function replaceTail(tailLegs, note, endsAt) {
    const s = get();
    if (endsAt) s.endsAt = endsAt;
    const n = flownCount();
    const keep = s.legs.slice(0, n);
    const keepRuntime = s.runtime.slice(0, n);
    s.legs = keep.concat(tailLegs);
    s.runtime = keepRuntime.concat(tailLegs.map(legRuntime));
    s.cursor = Math.min(s.cursor, keep.length);
    s.offPlan = null;
    s.planNote = note || null;
    s.preserved = n;
    s.shapedAt = Date.now();
    revision += 1;
    save();
    journal("replan", "Re-planned " + tailLegs.length
                      + (tailLegs.length === 1 ? " remaining run" : " remaining runs"));
    return s;
  }

  function summarize(s, reason) {
    const runs = [];
    s.legs.forEach((leg, i) => {
      const rt = s.runtime[i];
      if (!rt || rt.status === "pending") return;
      const units = unitsBought(rt);
      const items = [];
      if (rt.boughtQty) items.push({ units: rt.boughtQty, name: boughtItem(i).name });
      for (const e of extras(rt)) items.push({ units: e.units, name: e.name });
      runs.push({
        country: legCountry(i), status: rt.status, units, items,
        profit: units ? Math.round(marginBought(i)) : 0,
        spend: units ? Math.round(units * (boughtItem(i).cost || 0)) : 0,
        departedAt: rt.departedAt, homeAt: rt.homeAt,
      });
    });
    if (!runs.length) return null;
    return {
      at: Date.now(), reason: reason || null, createdAt: s.createdAt,
      planned: s.legs.length, runs,
      profit: runs.reduce((n, r) => n + r.profit, 0),
      spend: runs.reduce((n, r) => n + r.spend, 0),
      units: runs.reduce((n, r) => n + r.units, 0),
    };
  }

  function stop(reason) {
    const s = get();
    const had = s.active;
    const summary = had ? summarize(s, reason) : s.summary;
    const keptJournal = s.journal;
    const seenPhase = s.phase;
    const seenSince = s.since;
    const seenAt = s.observedAt;
    const seenCountry = s.country;
    const seenFrom = s.from;
    const seenArrival = s.arrivalAt;
    const seenFree = s.free;
    state = blank();
    state.free = seenFree;
    state.journal = keptJournal;
    state.phase = seenPhase;
    state.since = seenSince;
    state.observedAt = seenAt;
    state.country = seenCountry;
    state.from = seenFrom;
    state.arrivalAt = seenArrival;
    state.summary = summary;
    revision += 1;
    save();
    if (had) journal("stop", reason || "Plan stopped.");
    return state;
  }

  function dismissSummary() {
    const s = get();
    if (!s.summary) return;
    s.summary = null;
    save();
  }

  const LOCAL_ONLY = ["baseline", "weakBaseline", "rebaseAt", "shelf", "walletBooks"];
  const FIELDS = ["legs", "cursor", "endsAt", "planNote", "createdAt", "shapedAt",
                  "preserved", "offPlan"];

  function shared() {
    const s = get();
    if (!s.active) return null;
    const out = {};
    for (const k of FIELDS) out[k] = s[k];
    out.runtime = s.runtime.map((rt) => {
      const o = Object.assign({}, rt);
      for (const k of LOCAL_ONLY) delete o[k];
      return o;
    });
    return out;
  }

  const sameLeg = (a, b) => !!a && !!b && a.country === b.country
    && a.item_id === b.item_id && a.depart === b.depart;

  function applyShared(plan) {
    const s = get();
    if (!plan) {
      if (!s.active) return null;
      stop("Stopped on another device.");
      return "stopped";
    }
    const same = s.active && s.createdAt === plan.createdAt;
    const kind = !same ? "new" : s.shapedAt !== plan.shapedAt ? "reshaped" : "progress";
    const runtime = plan.legs.map((leg, i) => {
      const mine = same && sameLeg(s.legs[i], leg) ? s.runtime[i] : legRuntime();
      const keep = {};
      for (const k of LOCAL_ONLY) keep[k] = mine[k];
      return Object.assign(legRuntime(), plan.runtime[i] || {}, keep);
    });
    for (const k of FIELDS) s[k] = plan[k] === undefined ? blank()[k] : plan[k];
    s.legs = plan.legs.slice();
    s.runtime = runtime;
    s.active = true;
    catchUp(s);
    revision += 1;
    save();
    if (!same) journal("plan", "Following the plan from another device.");
    return kind;
  }

  function catchUp(s) {
    const i = s.cursor;
    const rt = s.runtime[i];
    const prev = s.runtime[i - 1];
    let phase = null;
    let at = 0;
    if (rt && rt.status === "enroute") { phase = "outbound"; at = rt.departedAt; }
    else if (rt && rt.status === "abroad") { phase = "abroad"; at = rt.landedAt; }
    else if (rt && rt.status === "returning") { phase = "inbound"; at = rt.leftAt; }
    else if (prev && prev.homeAt) { phase = "home"; at = prev.homeAt; }
    if (!phase || !at || at <= (s.observedAt || 0) || phase === s.phase) return;
    s.phase = phase;
    s.since = at;
    s.country = phase === "outbound" || phase === "abroad" ? legCountry(i) : null;
    s.from = phase === "inbound" ? legCountry(i) : null;
    s.arrivalAt = phase === "outbound" || phase === "inbound" ? rt.arrivalAt : null;
  }

  function currentIndex() {
    const s = get();
    return s.cursor < s.legs.length ? s.cursor : NONE;
  }

  function buyIndex() {
    return get().free ? FREE : currentIndex();
  }

  function slot(i) {
    const s = get();
    return i === FREE ? s.free : { leg: s.legs[i], rt: s.runtime[i] };
  }

  function buyRuntime() {
    const i = buyIndex();
    return i === NONE ? null : slot(i).rt;
  }

  function outbox() {
    const list = Env.read(OUTBOX_KEY, []);
    return Array.isArray(list) ? list : [];
  }

  function sentRuns(keys) {
    const gone = new Set(keys);
    Env.write(OUTBOX_KEY, outbox().filter((run) => !gone.has(run.key)));
  }

  function currentLeg() {
    const i = currentIndex();
    return i < 0 ? null : s_leg(i);
  }

  function s_leg(i) {
    const { leg, rt } = slot(i);
    return Object.assign({ index: i }, leg, { runtime: rt });
  }

  function legs() {
    const s = get();
    return s.legs.map((_, i) => s_leg(i));
  }

  function lateness(now) {
    const i = currentIndex();
    if (i < 0) return null;
    const s = get();
    if (s.runtime[i].status !== "pending") return null;
    if (s.phase !== "home") return null;
    const by = (now || Date.now()) - s.legs[i].depart;
    if (by < LATE_GRACE_MS) return null;
    return { by, soft: by >= LATE_SOFT_MS, hard: by >= LATE_HARD_MS };
  }

  function hospitalAbroad(state, now) {
    const s = get();
    return state === "Hospital" && (s.phase === "abroad"
      || (s.phase === "outbound" && !!s.arrivalAt && now >= s.arrivalAt));
  }

  function phaseOf(state, description, now) {
    return hospitalAbroad(state, now || Date.now()) ? "abroad"
      : Phase.travelPhase(state, description, get().phase);
  }

  function apply(obs) {
    sync();
    const s = get();
    const now = obs.at || Date.now();
    const prevPhase = s.phase;

    if (obs.at && s.observedAt && obs.at < s.observedAt) {
      return { events: [], phase: prevPhase, stale: true };
    }

    s.racing = !!obs.racing;

    const hospAbroad = hospitalAbroad(obs.state, now);
    const nextPhase = phaseOf(obs.state, obs.description, now);

    if (nextPhase === null) {
      s.observedAt = now;
      save();
      return { events: [], phase: prevPhase, held: true };
    }

    s.from = nextPhase === "inbound" ? originOf(obs.description, prevPhase, s) : null;
    if (!hospAbroad) s.country = Phase.liveCountryCode(obs.state, obs.description);
    s.arrivalAt = (nextPhase === "outbound" || nextPhase === "inbound")
      ? (obs.arrivalAt || s.arrivalAt) : null;

    const walk = Phase.phaseWalk(prevPhase, nextPhase);
    s.observedAt = now;

    if (nextPhase !== prevPhase) s.since = now;
    s.phase = nextPhase;

    rememberShelf(obs);

    const events = [];
    for (let n = 0; n < walk.length; n++) {
      events.push(...handle(walk[n], obs, now, n === walk.length - 1));
    }

    if (obs.arrivalAt) rememberArrival(obs.arrivalAt);

    if (nextPhase === "abroad") {
      const bought = detectBuy(obs);
      if (bought && bought.leg.index !== FREE) events.push(bought);
    } else if (nextPhase === "outbound"
               && Phase.flightDirection(obs.description) === "outbound"
               && typeof obs.wallet === "number") {
      openBaseline(obs.wallet);
    }

    save();
    return { events, phase: nextPhase, held: false };
  }

  function originOf(description, prevPhase, s) {
    const parsed = Phase.parseTravelDescription(description);
    if (parsed && parsed.dest === "torn") return Data.CODE_BY_NAME[parsed.origin] || null;
    if (prevPhase === "abroad") return s.country;
    return prevPhase === "inbound" ? s.from : null;
  }

  function rememberShelf(obs) {
    if (!obs.shelf || !obs.shelf.length) return;
    const i = buyIndex();
    if (i === NONE || slot(i).rt.shelf) return;
    slot(i).rt.shelf = obs.shelf;
  }

  function openBaseline(wallet, weak) {
    const i = buyIndex();
    if (i === NONE) return;
    const rt = slot(i).rt;
    if (weak && rt.baseline !== null) return;
    rt.baseline = typeof wallet === "number" ? wallet : null;
    rt.weakBaseline = rt.baseline === null ? false : !!weak;
  }

  function rememberArrival(arrivalAt) {
    const s = get();
    const i = currentIndex();
    if (i < 0) return;
    if (s.runtime[i].status === "enroute" || s.runtime[i].status === "returning") {
      s.runtime[i].arrivalAt = arrivalAt;
    }
  }

  const bagSize = () => (Settings.get("capacity") || 0) + (Settings.get("extra_slots") || 0);

  const keepsRuns = () => !!Settings.get("keep_history") && Oracle.haveToken();

  const wantsFree = () => currentIndex() === NONE && keepsRuns();

  function startFree(obs, now, live) {
    const s = get();
    s.free = null;
    if (!wantsFree() || !s.country) return;
    s.free = {
      leg: { country: s.country, item_id: null, item_name: null, units: bagSize(), kind: "free" },
      rt: Object.assign(legRuntime(), { status: "enroute", departedAt: now }),
    };
    openBaseline(live ? obs.wallet : null);
  }

  function freeRun(leg, rt, stale) {
    const items = [];
    if (rt.boughtQty > 0 && rt.item) {
      items.push({ id: rt.item.id, name: rt.item.name, units: rt.boughtQty,
                   cost: rt.item.cost, margin: rt.item.margin });
    }
    for (const e of extras(rt)) {
      items.push({ id: e.id, name: e.name, units: e.units, cost: e.cost, margin: e.margin });
    }
    return {
      key: rt.departedAt || rt.landedAt || rt.leftAt, country: leg.country,
      status: rt.status, departedAt: rt.departedAt, landedAt: rt.landedAt,
      leftAt: rt.leftAt, homeAt: rt.homeAt, items, stale, account: Account.state().tornId,
    };
  }

  function finishFree(obs, now, live) {
    const s = get();
    const { leg, rt } = s.free;
    if (!keepsRuns()) {
      s.free = null;
      return;
    }
    const stale = now - (rt.departedAt || now) > MAX_RUN_MS;
    if (live && !stale) detectBuy(obs, true);
    const proven = live && (fromLog(obs) || (rt.baseline !== null && !rt.weakBaseline
                                             && typeof obs.wallet === "number"));
    rt.leftAt = now;
    rt.homeAt = obs.arrivalAt || null;
    rt.status = stale ? "unconfirmed"
      : unitsBought(rt) ? "done" : rt.ambiguous || !proven ? "unconfirmed" : "missed";
    Env.write(OUTBOX_KEY, outbox().concat([freeRun(leg, rt, stale)]).slice(-MAX_OUTBOX));
    s.free = null;
    journal("freerun", "Left " + Data.name(leg.country) + ". Run added to your history.");
  }

  function handle(kind, obs, now, live) {
    const s = get();
    const i = currentIndex();

    if (s.free && kind === "landed") {
      s.free.rt.status = "abroad";
      s.free.rt.landedAt = now;
      openBaseline(live ? obs.wallet : null, true);
      return [];
    }

    if (s.free && kind === "returning") {
      finishFree(obs, now, live);
      return [];
    }

    const started = i >= 0 && s.runtime[i].status !== "pending";

    if (kind === "departed") {
      if (i < 0) {
        journal("offplan", "You took off with no run left to fly.");
        startFree(obs, now, live);
        return [{ kind: "departed", offPlan: true }];
      }
      s.free = null;
      const leg = s.legs[i];
      const flying = s.country;
      if (flying && flying !== leg.country) {
        s.offPlan = { expected: leg.country, actual: flying, at: now };
        s.runtime[i].status = "enroute";
        s.runtime[i].departedAt = now;
        s.runtime[i].flewTo = flying;
        journal("offplan", "Flying to " + Data.name(flying) + ", not "
                           + Data.name(leg.country) + " as planned.");
        return [{ kind: "departed", leg: s_leg(i), offPlan: true }];
      }
      s.runtime[i].status = "enroute";
      s.runtime[i].departedAt = now;
      openBaseline(live ? obs.wallet : null);
      journal("departed", "Departed for " + Data.name(leg.country) + ".");
      return [{ kind: "departed", leg: s_leg(i) }];
    }

    if (kind === "landed") {
      if (!started) return [{ kind: "landed", offPlan: true }];
      s.runtime[i].status = "abroad";
      s.runtime[i].landedAt = now;
      openBaseline(live ? obs.wallet : null, true);
      journal("landed", "Landed in " + Data.name(legCountry(i)) + ".");
      return [{ kind: "landed", leg: s_leg(i) }];
    }

    if (kind === "returning") {
      if (!started) return [{ kind: "returning", offPlan: true }];
      const last = detectBuy(obs, true);
      s.runtime[i].leftAt = now;
      s.runtime[i].status = "returning";
      const out = [{ kind: "returning", leg: s_leg(i) }];
      if (last) out.unshift(last);
      return out;
    }

    if (kind === "returned_home") {
      if (!started) return [{ kind: "home", offPlan: true }];
      const rt = s.runtime[i];
      const last = detectBuy(obs, true);
      const out = [];
      if (last) out.push(last);

      if (rt.boughtQty === null && rt.ambiguous === null) {
        const proven = rt.baseline !== null && !rt.weakBaseline
                       && typeof obs.wallet === "number";
        if (proven) {
          rt.boughtQty = 0;
          journal("nobuy", "Left " + Data.name(legCountry(i)) + " without buying.");
        } else {
          const asked = ask(i, null, null);
          if (asked) out.push(asked);
        }
      }

      rt.homeAt = now;
      rt.status = unitsBought(rt) ? "done" : (rt.ambiguous ? "unconfirmed" : "missed");
      s.cursor = i + 1;
      journal("home", "Back in Torn.");
      out.push({ kind: "home", leg: s_leg(i), finishedIndex: i });
      return out;
    }

    return [];
  }

  function extras(rt) {
    return Array.isArray(rt.extra) ? rt.extra : [];
  }

  function unitsBought(rt) {
    return (rt.boughtQty || 0) + extras(rt).reduce((n, e) => n + e.units, 0);
  }

  function marginBought(i) {
    const rt = get().runtime[i];
    return (rt.boughtQty || 0) * boughtItem(i).margin
      + extras(rt).reduce((n, e) => n + e.units * e.margin, 0);
  }

  function priced(rt, itemId, row) {
    const entry = (rt.shelf || []).find((r) => r.itemId === itemId)
                  || (row && Number(row.id) === itemId
                      ? { itemId, name: row.name, cost: row.cost, value: row.value, sell: row.sell }
                      : null);
    if (!entry || !(entry.cost > 0)) return null;
    const margin = Data.margin(entry.itemId, entry.value, entry.sell, entry.cost) || 0;
    return { id: entry.itemId, name: entry.name, cost: entry.cost, margin };
  }

  function boughtItem(i) {
    const { leg, rt } = slot(i);
    if (rt.item) return rt.item;
    const planned = leg.unit_cost || 0;
    if (rt.paidCost !== null && rt.paidCost !== undefined) {
      return {
        id: leg.item_id, name: leg.item_name,
        cost: rt.paidCost, margin: (leg.unit_margin || 0) + (planned - rt.paidCost),
      };
    }
    return {
      id: leg.item_id, name: leg.item_name,
      cost: planned, margin: leg.unit_margin || 0,
    };
  }

  function legCountry(i) {
    const { leg, rt } = slot(i);
    return rt.flewTo || leg.country;
  }

  function carryable(i) {
    return Math.max(bagSize(), slot(i).leg.units || 0);
  }

  function shelfFor(i) {
    const { leg, rt } = slot(i);
    const shelf = rt.shelf;
    if (!shelf || !shelf.length) return [];
    return shelf.filter((row) => row.cost > 0
                               && (row.quantity > 0 || row.itemId === leg.item_id));
  }

  function shelfOptions(i) {
    const s = get();
    const shelf = s.runtime[i].shelf;
    if (!shelf || !shelf.length) return [];
    return shelf.filter((row) => row.cost > 0);
  }

  const BOOK_FIELDS = ["boughtQty", "spend", "paidCost", "item", "extra", "ambiguous"];
  const MAX_WALLET_BOOKS = 5;

  const fromLog = (obs) => Array.isArray(obs.logBuys);

  function detectBuy(obs, final) {
    const i = buyIndex();
    if (i === NONE) return null;
    if (fromLog(obs)) return bookLog(i, obs.logBuys, final);
    const rt = slot(i).rt;
    const prev = JSON.parse(JSON.stringify(Object.fromEntries(BOOK_FIELDS.map((k) => [k, rt[k]]))));
    const ev = spotBuy(obs, i);
    if (ev && ev.kind === "bought") {
      rt.walletBooks = (rt.walletBooks || []).concat([{ at: Date.now(), prev }]).slice(-MAX_WALLET_BOOKS);
    }
    return ev;
  }

  function spotBuy(obs, i) {
    if (typeof obs.wallet !== "number") return null;
    const { leg, rt } = slot(i);
    if (rt.boughtQty !== null) return extendBuy(obs, i);
    if (rt.baseline === null) {
      if (rt.rebaseAt && readAfter(obs, rt)) openBaseline(obs.wallet);
      return null;
    }

    const drop = rt.baseline - obs.wallet;
    if (drop <= 0) return null;

    const max = carryable(i);

    const priced = shelfFor(i);
    if (priced.length) {
      const fits = Phase.buyFits(drop, priced, max, [leg.item_id]);
      if (fits.length) {
        const hit = Phase.uniqueFit(fits);
        if (hit === null) return ask(i, drop, null);
        if (hit.itemId === leg.item_id) {
          return record(i, hit.units, { cost: hit.cost }, obs);
        }
        return bookSwap(i, hit, obs, drop);
      }
    }

    const verdict = Phase.evaluateBuy(drop, leg.unit_cost || 0, max);
    if (verdict.verdict === "bought") {
      return record(i, verdict.units, { cost: drop / verdict.units }, obs);
    }
    if (verdict.verdict === "ambiguous" || i === FREE) return ask(i, drop, verdict.units || null);
    return null;
  }

  function bookLog(i, buys, final) {
    const { leg, rt } = slot(i);
    const code = legCountry(i);
    const byItem = new Map();
    for (const b of buys) {
      if (b.code !== code) continue;
      const got = byItem.get(b.id) || { id: b.id, name: b.name, units: 0, spend: 0 };
      got.units += b.units;
      got.spend += b.units * b.cost;
      byItem.set(b.id, got);
    }
    const list = [...byItem.values()];
    if (!list.length && !final) return null;
    const before = JSON.stringify(BOOK_FIELDS.map((k) => rt[k]));
    const priced = (g) => {
      const cost = g.spend / g.units;
      const entry = (rt.shelf || []).find((r) => r.itemId === g.id);
      const sell = entry ? Data.unitSell(g.id, entry.value, entry.sell) : Data.unitSell(g.id, null, null);
      return { id: g.id, name: (entry && entry.name) || g.name || "Item " + g.id, cost,
               margin: sell === null ? 0 : sell - cost, units: g.units };
    };
    const main = list.find((g) => g.id === leg.item_id) || list[0] || null;
    rt.item = null;
    rt.paidCost = null;
    if (main && main.id === leg.item_id) {
      rt.paidCost = main.spend / main.units;
    } else if (main) {
      const item = priced(main);
      delete item.units;
      rt.item = Object.assign(item, { swappedFrom: leg.item_name });
    }
    rt.boughtQty = main ? main.units : 0;
    rt.extra = list.filter((g) => g !== main).map(priced);
    rt.spend = list.reduce((n, g) => n + g.spend, 0);
    rt.ambiguous = null;
    rt.walletBooks = [];
    if (JSON.stringify(BOOK_FIELDS.map((k) => rt[k])) === before) return null;
    const said = list.map((g) => g.units + "x " + priced(g).name).join(", ");
    journal(list.length ? "bought" : "nobuy", list.length
      ? "Torn's log: " + said + " bought."
      : "Torn's log shows no buy in " + Data.name(code) + ".");
    if (!list.length) return null;
    const ev = { kind: "bought", leg: s_leg(i), units: rt.boughtQty, total: unitsBought(rt),
                 item: boughtItem(i).name };
    return rt.item ? Object.assign(ev, { swappedFrom: leg.item_name }) : ev;
  }

  function extendBuy(obs, i) {
    const rt = slot(i).rt;
    if (rt.status !== "abroad") return null;
    const item = boughtItem(i);
    if (!(item.cost > 0)) return null;
    if (rt.baseline === null) {
      if (readAfter(obs, rt)) openBaseline(obs.wallet);
      return null;
    }
    const drop = rt.baseline - obs.wallet;
    if (drop < item.cost * 0.5) return null;
    const k = Math.round(drop / item.cost);
    if (k < 1 || unitsBought(rt) + k > carryable(i)) return null;
    if (Math.abs(drop - k * item.cost) > Math.max(item.cost * Phase.IDENTIFY_TOLERANCE, 1)) {
      return null;
    }
    rt.boughtQty = (rt.boughtQty || 0) + k;
    rt.spend = (rt.spend || 0) + k * item.cost;
    rt.baseline = obs.wallet;
    rt.weakBaseline = false;
    journal("bought", k + " more " + item.name + ", " + rt.boughtQty + " in the case.");
    return { kind: "bought", leg: s_leg(i), units: k, total: rt.boughtQty, more: true };
  }

  const readAfter = (obs, rt) => (obs.at || Date.now()) > (rt.rebaseAt || 0);

  function walletMoved() {
    const rt = buyRuntime();
    if (!rt || rt.status !== "abroad") return;
    rt.baseline = null;
    rt.weakBaseline = false;
    rt.rebaseAt = Date.now();
    save();
  }

  function pageBuy(ref, units, cost, sentAt) {
    const i = buyIndex();
    if (i === NONE || !(units > 0) || !(cost > 0)) return null;
    const { leg, rt } = slot(i);
    if (rt.status !== "abroad") return null;
    const last = sentAt ? (rt.walletBooks || []).slice(-1)[0] : null;
    const counted = last && last.at >= sentAt ? (rt.spend || 0) - (last.prev.spend || 0) : null;
    if (counted !== null
        && Math.abs(counted - units * cost) <= Math.max(units * cost * Phase.IDENTIFY_TOLERANCE, 1)) {
      Object.assign(rt, last.prev);
      Env.log.event("Assist buy was already counted from your cash. Counted it once.");
    }
    rt.walletBooks = [];
    const entry = (rt.shelf || []).find((r) => r.itemId === ref.id);
    const sell = entry ? Data.unitSell(entry.itemId, entry.value, entry.sell)
      : i === FREE ? Data.unitSell(ref.id, null, null) : null;
    const booked = rt.boughtQty > 0 ? boughtItem(i) : null;
    if (!booked) {
      if (ref.id === leg.item_id) {
        rt.item = null;
        rt.paidCost = cost;
      } else if (sell === null && i !== FREE) {
        return ask(i, null, units, { itemId: ref.id, name: ref.name, units });
      } else {
        rt.item = { id: ref.id, name: ref.name, cost, margin: sell === null ? 0 : sell - cost,
                    swappedFrom: leg.item_name };
      }
      rt.boughtQty = units;
    } else if (booked.id === ref.id) {
      rt.boughtQty += units;
    } else {
      rt.extra = extras(rt).slice();
      const more = rt.extra.find((e) => e.id === ref.id);
      if (more) more.units += units;
      else rt.extra.push({ id: ref.id, name: ref.name, cost, margin: sell === null ? 0 : sell - cost, units });
    }
    const item = boughtItem(i);
    rt.spend = rt.boughtQty * item.cost + extras(rt).reduce((n, e) => n + e.units * e.cost, 0);
    rt.ambiguous = null;
    rt.baseline = null;
    rt.weakBaseline = false;
    rt.rebaseAt = Date.now();
    journal("bought", units + "x " + ref.name + " bought.");
    save();
    return { kind: "bought", leg: s_leg(i), units, item: ref.name };
  }

  function record(i, units, priceOverride, obs) {
    const rt = slot(i).rt;
    if (!rt.item && priceOverride && priceOverride.cost > 0) {
      rt.paidCost = priceOverride.cost;
    }
    const item = boughtItem(i);
    rt.boughtQty = units;
    rt.spend = units * item.cost;
    rt.ambiguous = null;
    if (typeof obs.wallet === "number") {
      rt.baseline = obs.wallet;
      rt.weakBaseline = false;
    }
    journal("bought", units + "x " + item.name + " bought.");
    return { kind: "bought", leg: s_leg(i), units, item: item.name };
  }

  function bookSwap(i, hit, obs, drop) {
    const { leg, rt } = slot(i);
    const entry = (rt.shelf || []).find((row) => row.itemId === hit.itemId);
    const sell = entry ? Data.unitSell(entry.itemId, entry.value, entry.sell) : null;
    if (sell === null) {
      return ask(i, drop, hit.units, hit);
    }
    const margin = sell - hit.cost;
    rt.item = {
      id: hit.itemId, name: hit.name, cost: hit.cost,
      margin, swappedFrom: leg.item_name,
    };
    const ev = record(i, hit.units, { cost: hit.cost }, obs);
    if (i === FREE) return ev;
    journal("swap", "Booked as " + hit.name + ", not " + leg.item_name + ".");
    return Object.assign(ev, { swappedFrom: leg.item_name });
  }

  function ask(i, drop, units, hit) {
    const rt = slot(i).rt;
    if (rt.ambiguous || rt.boughtQty !== null) return null;
    rt.ambiguous = {
      drop: drop === null || drop === undefined ? null : drop,
      units: units || (hit ? hit.units : null),
      itemId: hit ? hit.itemId : null,
      itemName: hit ? hit.name : null,
    };
    if (i === FREE) return null;
    journal("ambiguous", drop === null
      ? "Left " + Data.name(legCountry(i)) + " without seeing what you bought."
      : "Cash fell $" + drop.toLocaleString() + " and nothing on the shelf "
        + "explains it on its own.");
    return { kind: "ambiguous", leg: s_leg(i), drop: rt.ambiguous.drop,
             units: rt.ambiguous.units, itemName: rt.ambiguous.itemName };
  }

  function setBuy(index, answer) {
    const s = get();
    if (index < 0 || index >= s.legs.length) return false;
    const rt = s.runtime[index];
    const leg = s.legs[index];
    let room = carryable(index);
    const units = Math.min(room, Math.max(0, Math.round(Number(answer && answer.units) || 0)));
    room -= units;

    const wanted = answer && answer.itemId !== undefined && answer.itemId !== null
      ? Number(answer.itemId) : null;
    if (wanted !== null && wanted !== leg.item_id) {
      const hit = priced(rt, wanted, answer.item);
      if (hit) rt.item = Object.assign(hit, { swappedFrom: leg.item_name });
    } else if (wanted !== null) {
      rt.item = null;
    }
    if (!rt.item && (rt.paidCost === null || rt.paidCost === undefined)) {
      const hit = priced(rt, leg.item_id, answer && answer.item);
      if (hit) rt.paidCost = hit.cost;
    }

    rt.extra = [];
    for (const more of (answer && answer.extra) || []) {
      const n = Math.min(room, Math.max(0, Math.round(Number(more.units) || 0)));
      const id = Number(more.itemId);
      const hit = n > 0 && id ? priced(rt, id, more.item) : null;
      if (hit) {
        rt.extra.push(Object.assign(hit, { units: n }));
        room -= n;
      }
    }

    const item = boughtItem(index);
    rt.boughtQty = units;
    rt.spend = units * item.cost + rt.extra.reduce((n, e) => n + e.units * e.cost, 0);
    rt.ambiguous = null;
    if (rt.status === "done" || rt.status === "missed" || rt.status === "unconfirmed") {
      rt.status = unitsBought(rt) > 0 ? "done" : "missed";
    }
    rt.baseline = null;
    rt.weakBaseline = false;
    const said = [units > 0 ? units + "x " + item.name : null]
      .concat(rt.extra.map((e) => e.units + "x " + e.name)).filter(Boolean);
    journal(said.length ? "bought" : "nobuy",
            said.length ? "You recorded " + said.join(", ") + "."
                        : "You recorded nothing bought.");
    save();
    return true;
  }

  function staleFor(now) {
    const s = get();
    if (!s.observedAt) return Infinity;
    return (now || Date.now()) - s.observedAt;
  }

  function isStale(now) {
    return staleFor(now) > STALE_MS;
  }

  function position(now) {
    const s = get();
    if (s.phase === null) return { known: false, why: "not_established" };
    if (isStale(now)) return { known: false, why: "stale", phase: s.phase, for: staleFor(now) };
    return { known: true, phase: s.phase, country: s.country, since: s.since };
  }

  function racing(now) {
    return !!get().racing && !isStale(now);
  }

  function earliestHome(now) {
    const s = get();
    now = now || Date.now();
    if (s.phase === "home" || s.phase === null) return now;

    const i = currentIndex();
    const leg = i < 0 ? null : s.legs[i];
    const rt = i < 0 ? null : s.runtime[i];
    const code = (leg && leg.country) || s.country;
    const flightMs = (Data.flightMinutes(code, Settings.get("travel_type")) || 0) * 60_000;
    const eta = (rt && rt.arrivalAt) || s.arrivalAt || null;

    if (s.phase === "outbound") {
      const flown = rt && rt.departedAt ? rt.departedAt + flightMs : now + flightMs;
      return Math.max(now, eta || flown) + flightMs + LANDING_BUFFER_MS;
    }
    if (s.phase === "abroad") {
      return now + flightMs + LANDING_BUFFER_MS;
    }
    if (s.phase === "inbound") {
      const flown = rt && rt.leftAt ? rt.leftAt + flightMs : (leg ? now + flightMs : now);
      return Math.max(now, eta || flown) + LANDING_BUFFER_MS;
    }
    return now;
  }

  function canReplan(now) {
    const s = get();
    if (!s.active) return { ok: true };
    if (s.phase === null) return { ok: false, why: "unknown" };
    if (isStale(now)) return { ok: false, why: "stale" };
    if (s.phase !== "home") return { ok: false, why: "flying", phase: s.phase };
    return { ok: true };
  }

  function value() {
    const s = get();
    let realised = 0;
    let expected = 0;
    let bought = 0;
    let flown = 0;
    let unresolved = 0;
    for (let i = 0; i < s.legs.length; i++) {
      const leg = s.legs[i];
      const rt = s.runtime[i];
      if (rt.status === "unconfirmed") { flown += 1; unresolved += 1; continue; }
      if (rt.status === "missed") { flown += 1; continue; }
      if (unitsBought(rt)) {
        realised += marginBought(i);
        bought += unitsBought(rt);
        if (rt.status === "done") flown += 1;
      } else if (rt.status === "pending" || rt.status === "enroute"
                 || rt.status === "abroad") {
        expected += leg.units * (leg.unit_margin || 0);
      }
    }
    return { realised, expected, bought, flown, unresolved, total: s.legs.length };
  }

  return {
    LATE_SOFT_MS, LATE_HARD_MS, STALE_MS, LANDING_BUFFER_MS,
    load, save, sync, get, blank,
    adopt, replaceTail, stop, dismissSummary, started, dayOver, flownCount, shared, applyShared, sameLeg,
    revision: () => revision,
    apply, phaseOf, setBuy, pageBuy, walletMoved, boughtItem, extras, unitsBought, marginBought,
    legCountry, shelfFor, shelfOptions, carryable,
    legs, currentLeg, currentIndex, buyRuntime, wantsFree, outbox, sentRuns,
    lateness, staleFor, isStale, position, racing, earliestHome, canReplan, value,
    journal: () => get().journal.slice(),
  };
})();

const RunSync = (() => {
  "use strict";

  const RETRY_MS = 60_000;
  const PER_FLUSH = 5;

  let busy = false;
  let failedAt = 0;
  let refused = null;

  const owned = (run) => run.account !== null && run.account !== undefined;

  async function flush() {
    if (busy || !Env.visible() || !Oracle.haveToken() || Date.now() - failedAt < RETRY_MS) return;
    if (refused === Settings.get("oracle_token")) return;
    const me = Account.state().tornId;
    const runs = Trip.outbox();
    if (!me || !runs.length) return;
    busy = true;
    const done = runs.filter((run) => owned(run) && run.account !== me).map((run) => run.key);
    try {
      for (const run of runs.filter((r) => !done.includes(r.key)).slice(0, PER_FLUSH)) {
        try {
          await Oracle.historyRun(run);
          done.push(run.key);
        } catch (err) {
          if (err.status === 400) {
            done.push(run.key);
            Env.log.warn("run not saved", err.code || err.message);
            continue;
          }
          if (err.status === 401) refused = Settings.get("oracle_token");
          failedAt = Date.now();
          Env.log.warn("run upload failed", err.code || err.message);
          break;
        }
      }
    } finally {
      if (done.length) {
        Trip.sentRuns(done);
        ViewHistory.stale();
      }
      busy = false;
    }
  }

  function forget() {
    refused = null;
    failedAt = 0;
    Trip.sentRuns(Trip.outbox().filter((run) => !owned(run)).map((run) => run.key));
  }

  return { flush, forget };
})();

const Tracker = (() => {
  "use strict";

  const CADENCE = {
    home: 30_000,
    outbound: 60_000,
    abroad: 20_000,
    inbound: 60_000,
    unknown: 30_000,
  };

  const CLOSE_MS = 3 * 60_000;
  const CLOSE_CADENCE = 15_000;

  const LEASE_KEY = "poll_lease";
  const POLLED_KEY = "poll_at";
  const LEASE_MS = 100_000;
  const IDLE_MS = 20_000;

  function leaseHolder() {
    const held = Env.read(LEASE_KEY, null);
    if (!held || typeof held !== "object" || !held.tab) return null;
    if (Date.now() - (held.at || 0) > LEASE_MS) return null;
    return held.tab;
  }

  function claim(steal) {
    const holder = leaseHolder();
    if (holder && holder !== Env.tabId && !steal) return false;
    Env.write(LEASE_KEY, { tab: Env.tabId, at: Date.now() });
    return true;
  }

  function polling() {
    const holder = leaseHolder();
    return holder === null || holder === Env.tabId;
  }

  let timer = null;
  let running = false;
  let pendingSteal = false;
  let lastGap = 0;
  const subscribers = [];

  function onEvents(fn) { subscribers.push(fn); }

  function emit(result) {
    for (const fn of subscribers) {
      try { fn(result); } catch (e) { Env.log.warn("tracker subscriber failed", e); }
    }
  }

  function cadence() {
    if (!polling()) return IDLE_MS;
    const s = Trip.get();
    const base = CADENCE[s.phase || "unknown"] || CADENCE.unknown;
    const i = Trip.currentIndex();
    if (i >= 0) {
      const rt = s.runtime[i];
      if (rt.arrivalAt && rt.arrivalAt - Date.now() < CLOSE_MS) return CLOSE_CADENCE;
    }
    if (s.phase === "home" && i >= 0) {
      const due = s.legs[i].depart - Date.now();
      if (due > 0 && due < CLOSE_MS) return CLOSE_CADENCE;
    }
    return base;
  }

  function needBaseline() {
    const rt = Trip.buyRuntime();
    if (rt) return rt.baseline === null;
    return Trip.get().phase !== "outbound" && Trip.wantsFree();
  }

  const SHELF_RETRY_MS = 90_000;
  let shelfFailedAt = 0;

  function wantShelf() {
    const rt = Trip.buyRuntime();
    if (!rt || !Oracle.haveToken()) return false;
    if (rt.shelf) return false;
    return Date.now() - shelfFailedAt > SHELF_RETRY_MS;
  }

  async function readShelf(code) {
    if (!code) return null;
    try {
      const shop = await Oracle.shop(code);
      return (shop.items || []).map((item) => ({
        itemId: item.item_id,
        name: item.name,
        cost: item.cost,
        value: item.market_value,
        sell: item.sell_price,
        quantity: item.quantity,
      })).filter((row) => row.cost > 0);
    } catch (err) {
      shelfFailedAt = Date.now();
      Env.log.warn("shelf read failed", err.message);
      return null;
    }
  }

  const RUN_LOOKBACK_MS = 6 * 3600_000;
  const LOG_SLACK_MS = 10 * 60_000;
  const LOG_RECHECKS = 2;
  let lastWallet = null;
  let logRechecks = 0;

  async function readBuyLog(rt, code, shelf) {
    if (!code) return undefined;
    try {
      if (!(await Torn.logAccess())) return undefined;
      const from = (rt.departedAt || Date.now() - RUN_LOOKBACK_MS) - LOG_SLACK_MS;
      const buys = await Torn.abroadBuys(code, from);
      const named = new Map((shelf || rt.shelf || []).map((r) => [r.itemId, r.name]));
      if (buys.some((b) => !named.has(b.id))) {
        const payload = await Torn.items();
        const list = Array.isArray(payload.items) ? payload.items : Object.values(payload.items || {});
        for (const it of list) if (!named.has(Number(it.id))) named.set(Number(it.id), it.name);
      }
      return buys.map((b) => Object.assign(b, { name: named.get(b.id) || null }));
    } catch (err) {
      Env.log.warn("buy log read failed", err.message);
      return undefined;
    }
  }

  function untilDue() {
    if (Env.travelPage) return 0;
    const at = Number(Env.read(POLLED_KEY, 0)) || 0;
    return Math.max(0, at + cadence() - Date.now());
  }

  async function observe() {
    Env.write(POLLED_KEY, Date.now());
    const s = Trip.get();

    let basic;
    try {
      basic = await Torn.basic();
    } catch (err) {
      Env.log.warn("status read failed", err.message);
      emit({ error: err, events: [] });
      return null;
    }

    const status = Phase.statusFromBasic(basic);
    const phaseNow = Trip.phaseOf(status.state, status.description);

    const obs = {
      at: Date.now(),
      state: status.state,
      description: status.description,
      arrivalAt: null,
      wallet: undefined,
      racing: false,
    };

    if (status.state === "Okay") {
      try {
        obs.racing = Phase.inRace(await Torn.icons());
      } catch (err) {
        Env.log.warn("icons read failed", err.message);
      }
    }

    if (status.state === "Traveling") {
      try {
        const payload = await Torn.travel();
        const travel = (payload && payload.travel) || {};
        if (travel.arrival_at) obs.arrivalAt = Number(travel.arrival_at) * 1000;
      } catch (err) {
        Env.log.warn("travel read failed", err.message);
      }
    }

    const wantWallet =
         phaseNow === "abroad"
      || s.phase === "abroad"
      || (phaseNow === "outbound" && needBaseline())
      || (phaseNow === "home" && s.phase !== "home");
    if (wantWallet) {
      try {
        const payload = await Torn.money();
        const m = (payload && (payload.money || payload)) || {};
        const wallet = typeof m.wallet === "number" ? m.wallet
                     : typeof m.money_onhand === "number" ? m.money_onhand : null;
        if (wallet !== null) obs.wallet = wallet;
      } catch (err) {
        Env.log.warn("money read failed", err.message);
      }
    }

    if (phaseNow === "abroad" && wantShelf()) {
      const shelf = await readShelf(s.country || Phase.liveCountryCode(status.state,
                                                                      status.description));
      if (shelf) obs.shelf = shelf;
    }

    const rt = Trip.buyRuntime();
    const leaving = (s.phase === "abroad" || s.phase === "outbound")
      && (phaseNow === "inbound" || phaseNow === "home");
    const landing = s.phase !== "abroad" && phaseNow === "abroad";
    const dropped = typeof obs.wallet === "number" && lastWallet !== null && obs.wallet < lastWallet;
    if (dropped) logRechecks = LOG_RECHECKS + 1;
    if (rt && (leaving || (phaseNow === "abroad" && (landing || logRechecks > 0)))) {
      const code = (phaseNow === "abroad" && Phase.liveCountryCode(status.state, status.description))
        || s.country;
      const buys = await readBuyLog(rt, code, obs.shelf);
      if (buys) obs.logBuys = buys;
    }
    if (typeof obs.wallet === "number") lastWallet = obs.wallet;
    logRechecks = phaseNow === "abroad" ? Math.max(0, logRechecks - 1) : 0;

    const result = Trip.apply(obs);
    emit(Object.assign({ error: null, observation: obs }, result));
    return result;
  }

  async function tick(steal) {
    if (running) {
      if (steal) pendingSteal = true;
      return;
    }
    running = true;
    let wait = 0;
    try {
      lastGap = Env.Clock.markTick();
      if (lastGap && Env.Clock.sleptThrough(lastGap, cadence())) {
        Env.log.info("Tab was asleep for " + Math.round(lastGap / 1000)
                     + "s. Re-reading position.");
      }
      const dayMoved = Trip.sync();
      const settingsMoved = Settings.sync();
      const moved = dayMoved || settingsMoved;

      const arrived = lastGap === 0 && Env.visible();

      const polls = claim(steal || arrived);
      wait = polls ? untilDue() : 0;
      if (polls && !wait) {
        if (Torn.haveKey()) await observe();
      } else if (moved) {
        emit({ error: null, events: [], phase: Trip.get().phase, followed: true });
      }
    } catch (e) {
      Env.log.error("tracker tick failed", e);
    } finally {
      running = false;
      const again = pendingSteal;
      pendingSteal = false;
      if (again) tick(true);
      else schedule(wait);
    }
  }

  function schedule(wait) {
    if (timer) clearTimeout(timer);
    timer = setTimeout(tick, wait || cadence());
  }

  function start() {
    if (timer) clearTimeout(timer);
    tick();
  }

  function stop() {
    if (timer) clearTimeout(timer);
    timer = null;
  }

  function poke() {
    if (timer) clearTimeout(timer);
    tick(true);
  }

  function health() {
    return { running, lastGap, cadence: cadence(), polling: polling() };
  }

  return { start, stop, poke, onEvents, health, cadence, polling };
})();

const Alerts = (() => {
  "use strict";

  const STORE_KEY = "alerts_fired";

  const KINDS = {
    board:     { title: "Board now",     prompt: true,  escort: true },
    late:      { title: "Still on the ground", prompt: true, escort: true },
    departed:  { title: "Departed",      prompt: false, escort: true },
    approach:  { title: "Nearly there",  prompt: false, escort: true },
    nearhome:  { title: "Nearly home",   prompt: false },
    landed:    { title: "Landed",        prompt: false, escort: true },
    home:      { title: "Back in Torn",  prompt: false, escort: true },
    bought:    { title: "Bought",        prompt: false },
    ambiguous: { title: "Did you buy?",  prompt: false },
    offplan:   { title: "Off plan",      prompt: false },
  };

  let fired = null;
  let unreported = [];
  const UNREPORTED_MAX = 640;

  function load() {
    const stored = Env.read(STORE_KEY, null);
    fired = (stored && typeof stored === "object") ? stored : {};
    unreported = Array.isArray(fired.__unreported) ? fired.__unreported : [];
    delete fired.__unreported;
    return fired;
  }

  function save() {
    if (fired === null) load();
    Env.write(STORE_KEY, Object.assign({}, fired, { __unreported: unreported }));
  }

  function all() {
    if (fired === null) load();
    return fired;
  }

  function reload() {
    const stored = Env.read(STORE_KEY, null);
    if (!stored || typeof stored !== "object") return all();
    const merged = Object.assign({}, stored, all());
    delete merged.__unreported;
    const theirs = Array.isArray(stored.__unreported) ? stored.__unreported : [];
    for (const key of theirs) if (unreported.indexOf(key) === -1) unreported.push(key);
    fired = merged;
    return fired;
  }

  function planId() {
    return String(Trip.get().createdAt || 0);
  }

  function keyFor(kind, legIndex) {
    return planId() + ":" + (legIndex === undefined || legIndex === null ? "-" : legIndex)
           + ":" + kind;
  }

  function escortKey(kind, legIndex) {
    const spec = KINDS[kind];
    if (!spec || !spec.escort) return null;
    if (legIndex === undefined || legIndex === null || legIndex < 0) return null;
    return (legIndex + 1) + ":" + kind;
  }

  function forgetOtherPlans() {
    const prefix = planId() + ":";
    const keep = {};
    for (const k of Object.keys(all())) if (k.startsWith(prefix)) keep[k] = fired[k];
    fired = keep;
    save();
  }

  function forgetFrom(index) {
    if (!(index >= 0)) return;
    const prefix = planId() + ":";
    const keep = {};
    const dropped = [];
    for (const key of Object.keys(all())) {
      if (!key.startsWith(prefix)) { keep[key] = fired[key]; continue; }
      const seq = Number(key.slice(prefix.length).split(":")[0]);
      if (!isFinite(seq) || seq < index) keep[key] = fired[key];
      else dropped.push(seq);
    }
    fired = keep;
    if (dropped.length) {
      unreported = unreported.filter((key) => {
        const seq = Number(String(key).split(":")[0]);
        return !isFinite(seq) || seq - 1 < index;
      });
    }
    save();
  }

  function already(kind, legIndex) {
    return Object.prototype.hasOwnProperty.call(all(), keyFor(kind, legIndex));
  }

  function fire(kind, legIndex, body, options) {
    reload();
    const key = keyFor(kind, legIndex);
    if (already(kind, legIndex)) return false;
    if (!Settings.get("alerts_on") && !(options && options.always)) {
      all()[key] = Date.now();
      save();
      return false;
    }

    all()[key] = Date.now();
    const shared = escortKey(kind, legIndex);
    if (shared && unreported.indexOf(shared) === -1) {
      unreported.push(shared);
      if (unreported.length > UNREPORTED_MAX) {
        unreported.splice(0, unreported.length - UNREPORTED_MAX);
      }
    }
    save();

    const spec = KINDS[kind] || { title: kind };
    const title = (options && options.title) || spec.title;
    const code = options && options.code;
    Env.toast(title, body, () => {
      try { window.focus(); } catch {}
      if (code) Page.goTo(code);
    });
    Bus.emit("alert", { kind, legIndex, title, body, at: Date.now() });
    Env.log.event("alert: " + title + " — " + body);
    return true;
  }

  function onTracked(result) {
    if (!Trip.get().active) return;
    const now = Date.now();

    for (const ev of result.events || []) {
      const idx = ev.leg ? ev.leg.index : null;
      switch (ev.kind) {
        case "departed":
          if (ev.offPlan) {
            fire("offplan", idx,
                 "You have gone off plan. Torn Oracle re-plans when you land in Torn.");
          } else {
            fire("departed", idx,
                 "Flying to " + Data.name(ev.leg.country) + " for "
                 + ev.leg.units + "x " + ev.leg.item_name + ".");
          }
          break;
        case "landed":
          if (ev.leg) {
            const flew = ev.leg.runtime.flewTo;
            fire("landed", idx, flew
              ? "Landed in " + Data.name(flew) + ", off plan. Buy what you came "
                + "for. Torn Oracle re-plans when you get home."
              : "Buy " + ev.leg.units + "x " + ev.leg.item_name + " in "
                + Data.name(ev.leg.country) + ".");
          }
          break;
        case "bought":
          if (ev.more) {
            break;
          }
          fire("bought", idx,
               ev.swappedFrom
                 ? ev.units + "x " + ev.item + ", not " + ev.swappedFrom
                   + ". Booked at what you paid. Fly home."
                 : ev.units + "x " + ev.leg.item_name + " confirmed. Fly home.");
          break;
        case "ambiguous":
          fire("ambiguous", idx, askText(ev));
          break;
        case "home": {
          const rt = ev.leg ? ev.leg.runtime : null;
          const carried = rt && Trip.unitsBought(rt) > 0;
          fire("home", idx, carried
            ? "Nice haul. Get ready for your next run."
            : "Back in Torn. Get ready for your next run.");
          break;
        }
        default:
          break;
      }
    }

    prompts(now);
    approach(now);
  }

  function askText(ev) {
    if (ev.drop === null || ev.drop === undefined) {
      return "Torn Oracle missed your wallet on this stop. What did you buy?";
    }
    if (ev.itemName) {
      return "Cash fell $" + ev.drop.toLocaleString() + ". That is "
           + ev.itemName + ", not " + ev.leg.item_name + ". Confirm it in the panel.";
    }
    return "Cash fell $" + ev.drop.toLocaleString() + ". Nothing on the shelf "
         + "matches. What did you buy?";
  }

  function prompts(now) {
    const s = Trip.get();
    const i = Trip.currentIndex();
    if (i < 0) return;
    if (s.phase !== "home" || Trip.isStale(now)) return;
    if (s.runtime[i].status !== "pending") return;

    const leg = s.legs[i];
    if (leg.depart - now <= 60_000 && leg.depart - now > -Trip.LATE_SOFT_MS) {
      fire("board", i, "Fly to " + Data.name(leg.country) + " for "
                       + leg.units + "x " + leg.item_name + ". Take $"
                       + Math.round(leg.units * (leg.unit_cost || 0)).toLocaleString() + ".",
           { code: leg.country });
    }

    const late = Trip.lateness(now);
    if (late && late.soft) {
      fire("late", i, Math.round(late.by / 60_000) + " minutes past this run's "
                      + "departure. Re-plan to rebuild your day from now.");
    }
  }

  function approach(now) {
    const mins = Settings.get("approach_alert_mins");
    if (!mins || mins <= 0) return;
    const s = Trip.get();
    const i = Trip.currentIndex();
    if (i < 0 || (s.phase !== "outbound" && s.phase !== "inbound")) return;
    const arrival = s.runtime[i].arrivalAt;
    if (!arrival) return;
    const left = arrival - now;
    if (left <= 0 || left > mins * 60_000) return;
    if (s.phase === "inbound") {
      fire("nearhome", i, Math.max(1, Math.round(left / 60_000)) + " minutes to Torn.");
      return;
    }
    const flew = s.runtime[i].flewTo;
    fire("approach", i,
         Math.max(1, Math.round(left / 60_000)) + " minutes to "
         + Data.name(Trip.legCountry(i)) + "."
         + (flew ? "" : " You are buying " + s.legs[i].units + "x "
                        + s.legs[i].item_name + "."));
  }

  function drainUnreported() {
    const out = unreported.slice();
    return {
      keys: out,
      ack: () => {
        unreported = unreported.filter((k) => !out.includes(k));
        save();
      },
    };
  }

  function reset() {
    fired = {};
    unreported = [];
    save();
  }

  return { fire, already, onTracked, forgetOtherPlans, forgetFrom,
           drainUnreported, reset, load, KINDS };
})();

const Escort = (() => {
  "use strict";

  const BEAT_MS = 45_000;
  const BEAT_KEY = "escort_beat_at";

  const RETRY_MS = 60_000;

  const TAIL_MS = 30 * 60_000;

  function finished(legs) {
    const live = Trip.get().runtime.some((rt) =>
      rt.status === "enroute" || rt.status === "abroad" || rt.status === "returning");
    return !live && Date.now() > Math.max(...legs.map((l) => l.home_again)) + TAIL_MS;
  }

  let beatTimer = null;
  let lastBeatAt = 0;
  let lastTryAt = 0;
  let uploading = false;

  let uploadError = null;
  let beatError = null;
  let needClear = false;
  let wasEnabled = null;

  const BEAT_GRACE_MS = 150_000;

  function beatStalled() {
    if (!beatError) return false;
    if (!lastBeatAt) return true;
    return Date.now() - lastBeatAt > BEAT_GRACE_MS;
  }

  function trouble() {
    return uploadError || (beatStalled() ? beatError : null);
  }

  const HELD_KEY = "escort_held";

  function held() {
    const row = Env.read(HELD_KEY, null);
    if (!row || typeof row !== "object" || !row.fp) return null;
    if (row.until) {
      const until = Date.parse(row.until);
      if (isFinite(until) && Date.now() > until) return null;
    }
    return row;
  }

  function remember(fp, res) {
    Env.write(HELD_KEY, {
      fp,
      delivery: (res && res.delivery) || null,
      until: (res && res.until) || null,
      at: Date.now(),
    });
  }

  function forgetHeld() {
    Env.drop(HELD_KEY);
  }

  function forget() {
    forgetHeld();
    needClear = false;
    wasEnabled = null;
  }

  function enabled() {
    return (alertsOn() || Settings.get("post_plan") === true) && Oracle.haveToken();
  }

  function alertsOn() {
    return Settings.get("escort_on") === true;
  }

  function progress(i) {
    const rt = Trip.get().runtime[i];
    if (!rt) return {};
    const bought = Trip.unitsBought(rt);
    const moving = rt.status === "enroute" || rt.status === "returning";
    return {
      status: rt.status,
      bought: bought || undefined,
      made: bought ? Math.round(Trip.marginBought(i)) : undefined,
      eta: moving && rt.arrivalAt ? rt.arrivalAt : undefined,
    };
  }

  function fingerprint(legs) {
    return JSON.stringify([alertsOn(), Settings.get("post_plan") === true, Trip.get().createdAt]
      .concat(legs.map((l, i) => {
        const p = progress(i);
        return [l.country, l.item_id, l.units, l.depart, l.land, l.home_again,
                p.status, p.bought, p.made, p.eta];
      })));
  }

  function why(err) {
    const code = err.code || "error";
    const status = err.status ? " " + err.status : "";
    const detail = err.serverMessage ? ": " + err.serverMessage : "";
    return code + status + detail + " (" + err.message + ")";
  }

  function payload(legs) {
    return {
      kept: Trip.get().preserved || 0,
      plan_at: Trip.get().createdAt || undefined,
      alerts: alertsOn(),
      post: Settings.get("post_plan") === true,
      legs: legs.map((l, i) => Object.assign({
        country: l.country,
        item_id: l.item_id,
        item_name: l.item_name,
        depart: l.depart,
        land: l.land,
        home_again: l.home_again,
        units: l.units,
        land_by: l.land_by || undefined,
        unit_cost: l.unit_cost ? Math.round(l.unit_cost) : undefined,
        profit: l.unit_margin > 0 ? Math.round(l.units * l.unit_margin) : undefined,
        hit: typeof l.hit === "number" ? Math.min(1, Math.max(0, l.hit)) : undefined,
      }, progress(i))),
      approach_alert_mins: Settings.get("approach_alert_mins"),
      travel_type: Settings.get("travel_type"),
    };
  }

  async function upload(legs) {
    if (!enabled() || !legs || !legs.length || finished(legs)) return;
    if (uploading) return;
    const fp = fingerprint(legs);
    const have = held();
    if (have && have.fp === fp) return;
    if (uploadError && Date.now() - lastTryAt < RETRY_MS) return;
    lastTryAt = Date.now();
    uploading = true;
    try {
      const res = await Oracle.putTrip(payload(legs));
      remember(fp, res);
      needClear = true;
      uploadError = null;
      Env.log.info("Escort holds " + legs.length + " leg(s).");
      Bus.emit("escort", state());
    } catch (err) {
      forgetHeld();
      uploadError = err.code === "premium_required"
        ? "Alerts with the browser closed aren't available on this account yet."
        : err.message;
      Env.log.warn("escort upload failed", why(err));
      Bus.emit("escort", state());
    } finally {
      uploading = false;
    }
  }

  async function clear(final) {
    stopBeat();
    if (!Oracle.haveToken()) { forgetHeld(); needClear = false; return; }
    try {
      await Oracle.clearTrip(final || undefined);
      forgetHeld();
      needClear = false;
    } catch (err) {
      needClear = true;
      Env.log.warn("escort clear failed", why(err));
    }
    Bus.emit("escort", state());
  }

  async function beat() {
    if (!enabled() || !alertsOn() || !Trip.get().active) return;
    if (!Tracker.polling()) return;
    const drain = Alerts.drainUnreported();
    try {
      const res = await Oracle.heartbeat({ fired: drain.keys, phase: Trip.get().phase });
      drain.ack();
      lastBeatAt = Date.now();
      Env.write(BEAT_KEY, lastBeatAt);
      beatError = null;
      if (res && res.holding === false) forgetHeld();
    } catch (err) {
      beatError = err.message;
      Env.log.warn("heartbeat failed", err.message);
    }
  }

  function startBeat() {
    stopBeat();
    if (!enabled() || !alertsOn()) return;
    if (Date.now() - (Number(Env.read(BEAT_KEY, 0)) || 0) >= BEAT_MS) beat();
    beatTimer = setInterval(beat, BEAT_MS);
  }

  function stopBeat() {
    if (beatTimer) clearInterval(beatTimer);
    beatTimer = null;
  }

  function sync(opts) {
    const s = Trip.get();
    const on = enabled();
    const pressed = !!(opts && opts.pressed);
    const flipped = wasEnabled !== null && wasEnabled !== on;

    if (wasEnabled === true && !on) needClear = true;
    wasEnabled = on;

    if (on) {
      if (s.active && s.legs.length && (pressed || flipped || Tracker.polling())) {
        upload(s.legs);
      }
    } else if ((needClear || held()) && Oracle.haveToken()) {
      clear();
    }

    const worth = s.active && on && alertsOn();
    if (worth && !beatTimer) startBeat();
    else if (!worth && beatTimer) stopBeat();
  }

  function state() {
    const have = held();
    return {
      enabled: enabled(),
      haveToken: Oracle.haveToken(),
      holding: have !== null,
      delivery: have ? have.delivery : null,
      lastBeatAt,
      lastError: trouble(),
    };
  }

  function explain() {
    if (!Oracle.haveToken()) {
      return { ok: false, text: "Account required. Configure credentials in Settings, "
                                + "or use /token new on Discord." };
    }
    if (!Settings.get("escort_on")) {
      return { ok: true, text: "Disabled. Alerts only reach you while a Torn tab is open." };
    }
    if (Account.knownWithoutDiscord()) {
      return { ok: false, text: "Discord account not linked. Run /register on Discord with your Torn key." };
    }
    const have = held();
    const delivery = have ? have.delivery : null;
    if (delivery && delivery.discord === false) {
      return { ok: false, text: "Discord account not linked. Run /register on Discord." };
    }
    if (delivery && delivery.key === false) {
      return { ok: false, text: "No backend API key registered. Run /register on Discord with your Torn key." };
    }
    const bad = trouble();
    if (bad) return { ok: false, text: bad };
    if (have) {
      const where = delivery && delivery.where === "dm"
        ? "in your Discord DMs"
        : "in your private thread on Discord";
      return { ok: true, text: "On. Alerts sent " + where + " when this tab is closed." };
    }
    return { ok: true, text: "On. Alerts start when you make a plan." };
  }

  return { enabled, upload, clear, sync, beat, state, explain, fingerprint, forget, held, payload };
})();

function plannerCore() {
  "use strict";

  const MIN_HIT = 0.05;
  const MIN_FILL_GAP_MS = 35 * 60_000;
  const FILL_SLACK_MS = 5 * 60_000;
  const MAX_SORTIES = 64;

  function sampleAt(win, at) {
    const a = win.anchors;
    if (!a || !a.length) return null;
    if (at <= a[0].at) return a[0];
    if (at >= a[a.length - 1].at) return a[a.length - 1];
    for (let i = 0; i < a.length - 1; i++) {
      const lo = a[i], hi = a[i + 1];
      if (at >= lo.at && at <= hi.at) {
        const span = hi.at - lo.at;
        if (span <= 0) return lo;
        const w = (at - lo.at) / span;
        return {
          at,
          hit: lo.hit + w * (hi.hit - lo.hit),
          shelf: (lo.shelf === null || hi.shelf === null)
            ? null : lo.shelf + w * (hi.shelf - lo.shelf),
        };
      }
    }
    return a[a.length - 1];
  }

  function stockWindowAt(prep, at) {
    for (const w of prep.windows) if (!w.wait && w.start <= at && at < w.end) return w;
    return null;
  }

  function doseClearAt(cfg) {
    if (!cfg.prioritizeDrug || !cfg.drugCooldownSecs) return null;
    return cfg.now + cfg.drugCooldownSecs * 1000;
  }

  function doseDeparture(cfg, t) {
    const clear = doseClearAt(cfg);
    const cap = cfg.maxDrugPushMs || 0;
    if (clear === null || clear <= t || clear > t + cap) return null;
    return clear;
  }

  const EMPTY_SHELF = { taken: null };

  function shelfKey(prep, win) {
    return prep.country + "|" + prep.itemId + "|" + win.refill;
  }

  function shelfTaken(shelf, key) {
    return (shelf.taken && shelf.taken[key]) || 0;
  }

  function shelfBooked(shelf, key, units) {
    if (units <= 0 || !shelf.enabled) return shelf;
    const next = Object.assign({}, shelf.taken);
    next[key] = (next[key] || 0) + units;
    return { taken: next, enabled: true };
  }

  function bagFor(prep, cfg) {
    const extra = cfg.extraSlots && prep.type === cfg.extraType ? cfg.extraSlots : 0;
    return cfg.capacity + extra;
  }

  function unitsFor(prep, cfg, cash, stockCap) {
    let units = bagFor(prep, cfg);
    if (stockCap !== null && stockCap >= 0) units = Math.min(units, stockCap);
    if (cash !== null && prep.cost > 0) units = Math.min(units, Math.floor(cash / prep.cost));
    return Math.max(0, Math.trunc(units));
  }

  function recoverableWait(idleMs) {
    return idleMs >= MIN_FILL_GAP_MS + FILL_SLACK_MS ? idleMs : 0;
  }

  function specFromLanding(prep, t, cfg, cash, kind, land, oneway, shelf, win) {
    let depart = land - prep.flightMs;
    if (depart < t) { depart = t; land = t + prep.flightMs; }
    if (!win || land < win.start || land >= win.end) return null;
    const homeAgain = (win.wait ? win.end : land) + prep.flightMs;
    if ((oneway ? land : homeAgain) > cfg.endTime) return null;

    const doseClear = doseClearAt(cfg);
    if (cfg.doseStrict !== false && doseClear !== null
        && depart < doseClear && doseClear < homeAgain) {
      return null;
    }

    const s = sampleAt(win, land);
    if (!s) return null;

    let hit = s.hit;
    if (hit < MIN_HIT) return null;

    const stock = s.shelf === null ? null : Math.max(1, Math.round(s.shelf));
    let buyCap = null;
    if (shelf.taken && stock !== null) {
      const taken = shelfTaken(shelf, shelfKey(prep, win));
      if (taken) {
        const remaining = stock - taken;
        if (remaining < 1) return null;
        buyCap = remaining;
        hit *= Math.min(1, remaining / stock);
      }
    }
    if (kind === "instock" && prep.stockQty > 0) {
      buyCap = buyCap === null ? prep.stockQty : Math.min(buyCap, prep.stockQty);
    }

    const units = unitsFor(prep, cfg, cash, buyCap);
    if (units <= 0) return null;
    const profit = hit * units * prep.margin;

    const spanEnd = oneway ? land : homeAgain;
    const idle = Math.max(0, depart - t);
    const rate = profit / Math.max(1, (spanEnd - t - recoverableWait(idle)) / 1000);

    const target = (kind === "restock" && win.start > cfg.seenAt
                    && depart <= win.start && win.start <= land)
      ? win.start : null;

    return {
      rate, profit, prep, kind, depart, land, homeAgain, win,
      restock: target, idle, units, oneway,
      landBy: win.end,
      latestDepart: win.end - prep.flightMs,
      hit,
      shelf: s.shelf,
    };
  }

  function sortieSpec(prep, t, cfg, cash, kind, terminal, shelf) {
    const oneway = !!(terminal && cfg.endAbroad);
    if (kind === "instock") {
      if (!prep.inStockNow || prep.stockQty <= 0) return [];
      if (t > cfg.now) return [];
      const doseDepart = doseDeparture(cfg, t);
      const lands = [t + prep.flightMs];
      if (doseDepart !== null) lands.push(doseDepart + prep.flightMs);
      let best = null;
      const seen = new Set();
      for (const land of lands) {
        if (seen.has(land)) continue;
        seen.add(land);
        if (prep.selloutAt !== null && prep.selloutAt <= land) continue;
        const spec = specFromLanding(prep, t, cfg, cash, kind, land, oneway, shelf,
                                     stockWindowAt(prep, land));
        if (spec && (!best || spec.rate > best.rate)) best = spec;
      }
      return best ? [best] : [];
    }

    const earliest = t + prep.flightMs;
    const doseDepart = doseDeparture(cfg, t);
    const doseLand = doseDepart === null ? null : doseDepart + prep.flightMs;
    let best = null;
    let first = null;
    for (const w of prep.windows) {
      if (w.end <= earliest) continue;
      const opening = Math.max(w.start, earliest);
      const lands = [opening];
      if (doseLand !== null && opening <= doseLand && doseLand < w.end) lands.push(doseLand);
      const seen = new Set();
      for (const land of lands) {
        if (seen.has(land)) continue;
        seen.add(land);
        const spec = specFromLanding(prep, t, cfg, cash, kind, land, oneway, shelf, w);
        if (!spec) continue;
        if (first === null) first = spec;
        if (!best || spec.rate > best.rate) best = spec;
      }
    }
    if (!best) return [];
    return first === best ? [best] : [best, first];
  }

  function sortieSpecs(preps, t, cfg, cash, shelf) {
    const out = [];
    for (const prep of preps) {
      for (const kind of ["instock", "restock"]) {
        out.push(...sortieSpec(prep, t, cfg, cash, kind, false, shelf));
      }
    }
    return out;
  }

  function bestSequence(preps, t, cfg, cash, depth, shelf) {
    const specs = sortieSpecs(preps, t, cfg, cash, shelf);
    if (!specs.length) return [0, []];
    const k = Math.max(1, cfg.beamWidth);
    let beam = specs;
    if (specs.length > k) {
      beam = specs.slice().sort((a, b) => b.rate - a.rate).slice(0, k);
    }

    let bestTotal = 0, bestSeq = [];
    for (const spec of beam) {
      let total, seq;
      if (depth <= 1) {
        total = spec.profit;
        seq = [spec];
      } else {
        const nextCash = cash === null ? null : cash + spec.profit;
        const [sub, subSeq] = bestSequence(
          preps, spec.homeAgain, cfg, nextCash, depth - 1,
          shelfBooked(shelf, shelfKey(spec.prep, spec.win), spec.units));
        total = spec.profit + sub;
        seq = [spec, ...subSeq];
      }
      if (total > bestTotal) { bestTotal = total; bestSeq = seq; }
    }
    return [bestTotal, bestSeq];
  }

  function fillGap(preps, t, cfg, cash, anchor, shelf) {
    const windowCfg = Object.assign({}, cfg, { endTime: anchor.depart - FILL_SLACK_MS });
    const [, seq] = bestSequence(preps, t, windowCfg, cash, cfg.depth, shelf);
    if (!seq.length || seq[0].profit <= 0) return null;
    return seq[0];
  }

  function terminalOneway(preps, t, cfg, cash, shelf) {
    let best = null;
    for (const prep of preps) {
      for (const kind of ["instock", "restock"]) {
        for (const spec of sortieSpec(prep, t, cfg, cash, kind, true, shelf)) {
          if (!best || spec.profit > best.profit) best = spec;
        }
      }
    }
    if (!best || best.profit <= 0) {
      if (cfg.doseStrict !== false && doseClearAt(cfg) !== null) {
        return terminalOneway(
          preps, t, Object.assign({}, cfg, { doseStrict: false }), cash, shelf);
      }
      return null;
    }
    return Object.assign({}, best, { oneWay: true });
  }

  function soonestHome(preps, t, cfg, cash, shelf) {
    let best = null;
    for (const spec of sortieSpecs(preps, t, cfg, cash, shelf)) {
      if (!best || spec.homeAgain < best.homeAgain
          || (spec.homeAgain === best.homeAgain && spec.profit > best.profit)) {
        best = spec;
      }
    }
    return best;
  }

  function dayTotal(day) {
    return day.reduce((n, s) => n + s.profit, 0);
  }

  function withoutWaits(preps) {
    const out = [];
    for (const prep of preps) {
      const windows = prep.windows.filter((w) => !w.wait);
      if (windows.length) out.push(Object.assign({}, prep, { windows }));
    }
    return out;
  }

  function planDay(preps, cfg, forced) {
    let best = planRun(preps, cfg, forced, preps);
    if (!preps.some((prep) => prep.windows.some((w) => w.wait))) return best;
    const plain = withoutWaits(preps);
    for (const fillers of [plain, preps]) {
      const day = planRun(plain, cfg, forced, fillers);
      if (dayTotal(day) > dayTotal(best)) best = day;
    }
    return best;
  }

  function planRun(preps, cfg, forced, fillers) {
    const sorties = [];
    let t = cfg.now;
    let cash = cfg.cash;
    let shelf = cfg.shelfDebit ? { taken: {}, enabled: true } : EMPTY_SHELF;
    let pending = forced || null;

    for (let i = 0; i < MAX_SORTIES; i++) {
      if (pending) {
        let next = pending;
        if (pending.depart - t >= MIN_FILL_GAP_MS) {
          next = fillGap(fillers, t, cfg, cash, pending, shelf) || pending;
        }
        if (next === pending) pending = null;
        sorties.push(next);
        shelf = shelfBooked(shelf, shelfKey(next.prep, next.win), next.units);
        t = next.homeAgain;
        if (cash !== null) cash += next.profit;
        continue;
      }
      let passCfg = cfg;
      let [, seq] = bestSequence(preps, t, passCfg, cash, cfg.depth, shelf);
      if (!seq.length && cfg.doseStrict !== false && doseClearAt(cfg) !== null) {
        passCfg = Object.assign({}, cfg, { doseStrict: false });
        const soonest = soonestHome(preps, t, passCfg, cash, shelf);
        seq = soonest ? [soonest] : [];
      }
      if (!seq.length) break;
      let first = seq[0];
      if (first.idle >= MIN_FILL_GAP_MS) {
        first = fillGap(fillers, t, passCfg, cash, first, shelf) || first;
      }
      sorties.push(first);
      shelf = shelfBooked(shelf, shelfKey(first.prep, first.win), first.units);
      t = first.homeAgain;
      if (cash !== null) cash += first.profit;
    }

    if (cfg.endAbroad) {
      const tEnd = sorties.length ? sorties[sorties.length - 1].homeAgain : cfg.now;
      const oneway = terminalOneway(preps, tEnd, cfg, cash, shelf);
      if (oneway) sorties.push(oneway);
    }
    return sorties;
  }

  function prepare(items, cfg) {
    const preps = [];
    for (const it of items) {
      if (!it.forecast || !it.forecast.upcoming || !it.forecast.upcoming.length) continue;
      if (it.cost === null || it.cost === undefined) continue;
      const city = cfg.sellTo === "city";
      // Fork : bazaar au taux de la catégorie (taux traders Wardogs + 2 points, Car 92 %), pas la décote unique
      const BAZAAR = {"flower": 1.0, "plushie": 1.0, "temporary": 0.97, "drug": 0.97, "alcohol": 0.97, "candy": 0.97, "booster": 0.97, "energy drink": 0.97, "supply pack": 0.97, "tool": 0.92, "material": 0.92, "medical": 0.92, "enhancer": 0.92, "special": 0.92, "artifact": 0.92, "car": 0.92, "defensive": 0.82, "primary": 0.82, "secondary": 0.82, "melee": 0.82, "jewelry": 0.82, "clothing": 0.27, "other": 0.27};
      const players = it.player_price > 0 ? it.player_price
        : it.market_value > 0
          ? it.market_value * (BAZAAR[(it.type || "").trim().toLowerCase()] ?? 0.27) : null;
      // Fork : prix de rachat en ville seulement si une boutique de Torn rachète l'objet (Xanax : aucune)
      const RACHAT = ["9mm Uzi", "AK-47", "African Violet", "Afro Comb", "Ambergris Lump", "ArmaLite M-15A4", "Axe", "BT MP9", "Banana Orchid", "Bear Gall", "Bearer Bond", "Bikini", "Blowgun", "Bo Staff", "Bottle of Sake", "Bottle of Tequila", "Bushmaster Carbon 15", "Camel Plushie", "Ceibo Flower", "Chain Whip", "Chamois Plushie", "Cherry Blossom", "Chopsticks", "Claymore Mine", "Claymore Sword", "Cobra Derringer", "Coconut Bra", "Combat Boots", "Combat Gloves", "Combat Helmet", "Combat Pants", "Combat Vest", "Compass", "Counterfeit Manga", "Crazy Straw", "Cricket Bat", "Crocus", "Crossbow", "Dahlia", "Dart Board", "Desert Eagle", "Diamond Bladed Knife", "Diving Gloves", "Edelweiss", "Elephant Statue", "Enfield SA-80", "Ephedrine Powder", "Ergotamine Ampoule", "Fire Hydrant", "Fireworks", "Flail", "Flak Jacket", "Flamethrower", "Flare Gun", "Flash Grenade", "Flexible Body Armor", "Flippers", "Frying Pan", "Grenade", "Guandao", "HEG", "Harpoon", "Heather", "Heckler & Koch SL8", "Hockey Stick", "Hydrochloric Acid", "Ice Pick", "Insulin", "Ithaca 37", "Jackhammer", "Jade Buddha", "Jaguar Plushie", "Kabuki Mask", "Kama", "Katana", "Kevlar Gloves", "Knuckle Dusters", "Kodachi", "Large Suitcase", "Leather Bullwhip", "Lion Plushie", "Liquid Body Armor", "Lorcin 380", "M249 SAW", "Macana", "Mag 7", "Maneki Neko", "Mayan Statue", "Medium Suitcase", "Metal Nunchaku", "Minigun", "Model Space Ship", "Monkey Plushie", "Mountie Hat", "Natural Pearls", "Naval Cutlass", "Nessie Plushie", "Neumune Tablet", "Ninja Claws", "Ninja Star", "Nodding Turtle", "Orchid", "Outer Tactical Vest", "Panda Plushie", "Pangolin Scales", "Paper Weight", "Pele Charm", "Peony", "Proda Sunglasses", "Qsz-92", "Raw Ivory", "Red Fox Plushie", "SIG 552", "SKS Carbine", "Safety Boots", "Safrole Oil", "Sai", "Samurai Sword", "Sensu", "Sextant", "Shark Fin", "Ship in a Bottle", "Small Suitcase", "Smoke Grenade", "Snorkel", "Snowboard", "Soccer Ball", "Spear", "Speedo", "Sports Shades", "Springfield 1911", "Steel Drum", "Stick Grenade", "Stingray Plushie", "Sumo Doll", "Swiss Army Knife", "Tailor's Dummy", "Taser", "Taurus PT92", "Tavor TAR-21", "Tear Gas", "Throwing Knife", "Tiger Bone Powder", "Trench Coat", "Tribulus Omanense", "Trout", "Turtle Shell", "Twin Tiger Hooks", "Type 98 Anti Tank", "Uncut Diamonds", "Vektor CR-21", "WWII Helmet", "Wetsuit", "Whale Meat", "Wolverine Plushie", "Wooden Nunchaku", "Wushu Double Axes", "Yakitori Lantern", "Yucca Plant"];
      const sellPrice = RACHAT.indexOf(it.name) !== -1 ? it.sell_price : 0;
      const value = city ? sellPrice
        : cfg.sellTo === "best" ? Math.max(sellPrice > 0 ? sellPrice : 0, players || 0)
        : players;
      if (!value || value <= 0) continue;
      if (cfg.maxCost !== null && it.cost > cfg.maxCost) continue;
      const type = (it.type || "").trim().toLowerCase();
      if (cfg.includeTypes && cfg.includeTypes.indexOf(type) === -1) continue;
      if (cfg.excludeTypes && cfg.excludeTypes.indexOf(type) !== -1) continue;
      if (cfg.excludeItems && cfg.excludeItems.indexOf(it.item_id) !== -1) continue;

      const margin = city || cfg.sellTo === "best" ? value - it.cost : players - it.cost;
      if (margin <= 0 || margin < cfg.minMargin) continue;

      const windows = [];
      for (const w of it.forecast.upcoming) {
        if (!w.anchors || !w.anchors.length) continue;
        windows.push({
          start: Date.parse(w.land_at),
          end: Date.parse(w.land_by),
          wait: w.wait === true,
          refill: w.refill,
          anchors: w.anchors.map((a) => ({
            at: Date.parse(a.at),
            hit: a.hit,
            shelf: a.shelf === undefined ? null : a.shelf,
          })),
        });
      }
      if (!windows.length) continue;

      const selloutAt = it.forecast.sellout_at ? Date.parse(it.forecast.sellout_at) : null;
      preps.push({
        country: it.country,
        itemId: it.item_id,
        name: it.name,
        type,
        cost: it.cost,
        margin,
        stockQty: it.quantity || 0,
        inStockNow: !!it.in_stock_now,
        flightMs: it.forecast.flight_minutes * 60_000,
        windows,
        selloutAt: selloutAt !== null && !isNaN(selloutAt) ? selloutAt : null,
      });
    }
    return preps;
  }

  function plan(input) {
    return schedule(planDay(prepare(input.items, input.cfg), input.cfg), input.cfg);
  }

  function plans(input, count) {
    const cfg = input.cfg;
    const preps = prepare(input.items, cfg);
    const days = [planDay(preps, cfg)];
    const key = (s) => s.prep.country + "|" + s.prep.itemId;
    const route = (day) => day.map((s) => key(s) + "@" + s.depart).join(",");
    const tried = new Set();
    const routes = new Set([route(days[0])]);
    const shelf = cfg.shelfDebit ? { taken: {}, enabled: true } : EMPTY_SHELF;
    const firsts = sortieSpecs(preps, cfg.now, cfg, cfg.cash, shelf)
      .sort((a, b) => b.rate - a.rate);
    for (const spec of firsts) {
      if (days.length >= count) break;
      if (tried.has(key(spec))) continue;
      tried.add(key(spec));
      const day = planDay(preps, cfg, spec);
      if (routes.has(route(day))) continue;
      routes.add(route(day));
      days.push(day);
    }
    return days.filter((day) => day.length)
      .sort((a, b) => dayTotal(b) - dayTotal(a))
      .map((day) => schedule(day, cfg));
  }

  function schedule(sorties, cfg) {
    const clear = doseClearAt(cfg);
    return sorties.map((s) => ({
      country: s.prep.country,
      item_id: s.prep.itemId,
      item_name: s.prep.name,
      kind: s.kind,
      depart: s.depart,
      land: s.land,
      home_again: s.homeAgain,
      restock: s.restock,
      idle_wait: s.idle,
      units: s.units,
      unit_cost: s.prep.cost,
      unit_margin: s.prep.margin,
      expected_profit: s.profit,
      land_by: s.landBy,
      wait: s.win.wait,
      hit: s.hit,
      one_way: !!s.oneWay,
      dose: clear !== null && s.depart === clear,
    }));
  }

  const api = { plan, plans, planDay, prepare, sampleAt };

  if (typeof self !== "undefined" && typeof window === "undefined") {
    self.onmessage = (e) => {
      try {
        const legs = e.data.count ? api.plans(e.data, e.data.count) : api.plan(e.data);
        self.postMessage({ id: e.data.id, legs });
      } catch (err) {
        self.postMessage({ id: e.data.id, error: String(err && err.message || err) });
      }
    };
  }
  return api;
}

if (typeof module !== "undefined" && module.exports) module.exports = plannerCore;

const Plan = (() => {
  "use strict";

  const SHELF_WARN_MS = 4 * 60_000;

  const AUTO_REPLAN_MIN_GAP_MS = 5 * 60_000;

  const CHOICES = 3;
  const CHOICE_TTL_MS = 10 * 60_000;

  const GLOBAL_FAILURE = new Set([
    "backoff", "rate_limited", "busy", "no_token", "bad_token", "no_xhr",
  ]);

  const WAIT_OUT = new Set(["backoff", "rate_limited", "busy"]);
  const MIN_WAIT_MS = 250;
  const MAX_WAIT_MS = 20_000;
  const WAIT_BUDGET_MS = 90_000;

  let running = false;
  let stage = null;
  let lastAutoAt = 0;
  let lastError = null;
  let worker = null;
  let choices = null;
  let searchSeq = 0;

  function workerSource() {
    return "(" + plannerCore.toString() + ")();";
  }

  function ensureWorker() {
    if (worker !== null) return worker;
    try {
      const blob = new Blob([workerSource()], { type: "application/javascript" });
      worker = new Worker(URL.createObjectURL(blob));
      return worker;
    } catch {
      Env.log.info("Worker unavailable (page CSP); planning on the main thread.");
      worker = false;
      return false;
    }
  }

  function runSearch(input) {
    const w = ensureWorker();
    if (w === false) {
      const core = plannerCore();
      return Promise.resolve(input.count ? core.plans(input, input.count) : core.plan(input));
    }
    return new Promise((resolve, reject) => {
      const id = "search-" + (++searchSeq);
      const timeout = setTimeout(() => {
        w.removeEventListener("message", onMessage);
        reject(new Error("The search took too long and was abandoned."));
      }, 45_000);
      function onMessage(ev) {
        if (!ev.data || ev.data.id !== id) return;
        clearTimeout(timeout);
        w.removeEventListener("message", onMessage);
        if (ev.data.error) reject(new Error(ev.data.error));
        else resolve(ev.data.legs);
      }
      w.addEventListener("message", onMessage);
      w.postMessage({ id, items: input.items, cfg: input.cfg, count: input.count || 0 });
    });
  }

  async function drugCooldown() {
    if (!Settings.get("drug_priority")) return 0;
    try {
      const payload = await Torn.cooldowns();
      const cds = (payload && payload.cooldowns) || payload || {};
      return Math.max(0, Number(cds.drug) || 0);
    } catch (err) {
      Env.log.warn("cooldowns unreadable; planning without the dose", err.message);
      return 0;
    }
  }

  function unpicked(items) {
    const picks = {};
    for (const [type, ids] of Object.entries(Settings.get("plan_items"))) {
      picks[type.toLowerCase()] = ids;
    }
    const out = items
      .filter((it) => {
        const ids = picks[(it.type || "").trim().toLowerCase()];
        return ids && !ids.includes(it.item_id);
      })
      .map((it) => it.item_id);
    return out.length ? [...new Set(out)] : null;
  }

  function config(originMs, seenAt, items, drugCooldownSecs, endTime) {
    const haveTypes = items.some((i) => i.type);
    const chosen = Settings.get("item_types");
    const includeTypes = (haveTypes && chosen && chosen.length)
      ? chosen.map((t) => t.toLowerCase())
      : null;
    const excluded = Settings.get("exclude_types");
    const excludeTypes = haveTypes && excluded.length
      ? excluded.map((t) => t.toLowerCase())
      : null;
    const onCooldown = Math.max(
      0, (drugCooldownSecs || 0) - Math.max(0, originMs - Date.now()) / 1000);
    return {
      now: originMs,
      endTime: endTime || originMs + Settings.get("end_hours") * 3600_000,
      capacity: Settings.get("capacity"),
      extraSlots: Settings.get("extra_slots"),
      extraType: Settings.get("extra_type").toLowerCase(),
      haircutPct: Settings.get("haircut_pct"),
      sellTo: Settings.get("sell_to"),
      minMargin: Settings.get("min_margin"),
      maxCost: Settings.get("max_cost") > 0 ? Settings.get("max_cost") : null,
      includeTypes,
      excludeTypes,
      excludeItems: unpicked(items),
      cash: null,
      seenAt: seenAt ? Date.parse(seenAt) : originMs,
      beamWidth: 3,
      depth: 3,
      shelfDebit: true,
      prioritizeDrug: onCooldown > 0,
      drugCooldownSecs: onCooldown,
      maxDrugPushMs: Settings.get("max_drug_wait") * 60_000,
      doseStrict: true,
    };
  }

  async function gather() {
    const travel = Settings.get("travel_type");
    const codes = Settings.planCountries();

    const items = [];
    let seenAt = null;
    let failedCountries = 0;
    let forecastError = null;

    const missing = [];
    let read = 0;
    let shelfRun = 0;
    let waited = 0;

    const patient = async (call) => {
      for (;;) {
        try {
          return await call();
        } catch (err) {
          const wait = Math.max(MIN_WAIT_MS, Oracle.health().backoffFor);
          if (!WAIT_OUT.has(err.code) || wait > MAX_WAIT_MS
              || waited + wait > WAIT_BUDGET_MS) throw err;
          waited += wait;
          const reading = stage;
          stage = "Waiting for Torn Oracle";
          Bus.emit("plan:stage", stage);
          await new Promise((r) => setTimeout(r, wait));
          stage = reading;
          Bus.emit("plan:stage", stage);
        }
      }
    };

    for (let n = 0; n < codes.length; n++) {
      stage = "Reading " + Data.name(codes[n]) + " (" + (n + 1) + " of " + codes.length + ")";
      Bus.emit("plan:stage", stage);

      let shop;
      try {
        shop = await patient(() => Oracle.shop(codes[n]));
        read += 1;
        shelfRun = 0;
      } catch (err) {
        missing.push(codes[n]);
        Env.log.warn("shelf for " + codes[n] + " failed", err.message);
        if (GLOBAL_FAILURE.has(err.code) || ++shelfRun >= 2) {
          if (read === 0) throw err;
          for (let m = n + 1; m < codes.length; m++) missing.push(codes[m]);
          break;
        }
        continue;
      }
      let forecasts = {};
      try {
        const batch = await patient(() => Oracle.forecasts(codes[n], { travel }));
        forecasts = batch.forecasts || {};
      } catch (err) {
        failedCountries += 1;
        if (forecastError === null) forecastError = err.message;
        Env.log.warn("forecasts for " + codes[n] + " failed", err.message);
      }

      if (!seenAt || Date.parse(shop.observed_at) < Date.parse(seenAt)) {
        seenAt = shop.observed_at;
      }

      for (const item of shop.items) {
        items.push({
          country: codes[n],
          item_id: item.item_id,
          name: item.name,
          type: item.type,
          cost: item.cost,
          quantity: item.quantity,
          market_value: item.market_value,
          sell_price: item.sell_price,
          player_price: Prices.price(item.item_id),
          in_stock_now: (item.quantity || 0) > 0,
          forecast: forecasts[String(item.item_id)] || null,
        });
      }
    }

    return {
      items, seenAt, forecastError, missing,
      allForecastsFailed: read > 0 && failedCountries === read,
      someForecastsFailed: failedCountries > 0,
    };
  }

  function shortfall(gathered) {
    const out = [];
    const miss = gathered.missing || [];
    if (miss.length === 1) {
      out.push("The " + Data.name(miss[0]) + " shop could not be read. Planned "
               + "without it.");
    } else if (miss.length) {
      out.push(miss.length + " shops could not be read. Planned without them.");
    }
    if (gathered.someForecastsFailed) {
      out.push("Some countries could not be forecast. Planned without them.");
    }
    return out.length ? out.join(" ") : null;
  }

  async function planDay() {
    return build({ explicit: true });
  }

  async function replanTail(reason) {
    if (!Trip.get().active) return { skipped: "no_plan" };
    if (Trip.get().endsAt && Date.now() >= Trip.get().endsAt) return { skipped: "ended" };
    const gate = Trip.canReplan();
    if (!gate.ok) return { skipped: gate.why };
    if (Date.now() - lastAutoAt < AUTO_REPLAN_MIN_GAP_MS) return { skipped: "too_soon" };
    lastAutoAt = Date.now();
    return build({ explicit: false, reason });
  }

  async function build({ explicit, reason }) {
    if (running) return { skipped: "already_running" };
    running = true;
    lastError = null;
    Bus.emit("plan:start", { explicit, reason });

    try {
      const revision = Trip.revision();

      const origin = Math.max(Date.now(), Trip.earliestHome());

      const t = Trip.get();
      const fresh = !(t.active && Trip.started()) || Trip.dayOver();
      const keepEnd = !fresh && t.endsAt && Date.now() < t.endsAt;
      const endTime = keepEnd ? t.endsAt : origin + Settings.get("end_hours") * 3600_000;

      const gathered = await gather();
      const { items, seenAt } = gathered;

      stage = "Searching for the best plan";
      Bus.emit("plan:stage", stage);

      const cooldown = await drugCooldown();
      const offer = explicit && fresh;
      const found = await runSearch({
        items, cfg: config(origin, seenAt, items, cooldown, endTime),
        count: offer ? CHOICES : 0,
      });
      const legs = offer ? (found[0] || []) : found;

      const partial = shortfall(gathered);

      if ((!legs || !legs.length) && !explicit && Trip.get().active
          && !Trip.get().runtime.some((rt) => rt.status === "pending")) {
        if (!open()) end("All runs flown.");
        return finish({ ok: true, legs: [] }, { skipped: "ended" });
      }

      if (!legs || !legs.length) {
        lastError = gathered.allForecastsFailed && gathered.forecastError
          ? gathered.forecastError + " Without forecasts there is nothing to plan."
          : keepEnd
            ? "No profitable flights found before this plan ends."
            : "No profitable flights found in the next " + Settings.get("end_hours") + " hours.";
        if (partial) lastError += " " + partial;
        return finish({ ok: false, message: lastError });
      }

      const readAge = seenAt ? Date.now() - Date.parse(seenAt) : 0;
      const stale = readAge > SHELF_WARN_MS
        ? "Planned on stock up to " + Math.round(readAge / 60_000) + " minutes old."
        : null;
      const note = [partial, stale].filter(Boolean).join(" ") || null;

      if (Trip.revision() !== revision) {
        Env.log.info("Plan discarded: it changed while it was being built.");
        return finish({ ok: true, legs: [] }, { skipped: "superseded" });
      }

      if (offer && found.length > 1) {
        choices = { days: found, note, endTime, at: Date.now() };
        return finish({ ok: true, legs: [], choices: found.length }, { ok: true, choices: found.length });
      }

      if (!Trip.get().active || !Trip.started() || Trip.dayOver()) {
        Trip.adopt(legs, note, endTime);
        Alerts.forgetOtherPlans();
      } else {
        Trip.replaceTail(legs, note, endTime);
        Alerts.forgetFrom(Trip.get().preserved);
      }

      Escort.upload(Trip.get().legs);
      return finish({ ok: true, legs, note }, { ok: true, legs });
    } catch (err) {
      lastError = err.message || String(err);
      Env.log.error("planning failed", lastError);
      return finish({ ok: false, message: lastError });
    }
  }

  function finish(event, result) {
    running = false;
    stage = null;
    Bus.emit("plan:done", event);
    return result || event;
  }

  function offered() {
    if (choices && Date.now() - choices.at > CHOICE_TTL_MS) choices = null;
    return choices;
  }

  function choose(i) {
    const c = offered();
    choices = null;
    if (!c || !c.days[i] || (Trip.started() && !Trip.dayOver())) return false;
    Trip.adopt(c.days[i], c.note, c.endTime);
    Alerts.forgetOtherPlans();
    Escort.upload(Trip.get().legs);
    Bus.emit("plan:done", { ok: true, legs: c.days[i] });
    return true;
  }

  function open() {
    return Trip.get().runtime.some((rt) => rt.ambiguous);
  }

  function end(reason) {
    choices = null;
    const s = Trip.get();
    const final = s.active && s.legs.length ? { legs: Escort.payload(s.legs).legs } : null;
    Trip.stop(reason);
    Alerts.reset();
    Escort.clear(final);
  }

  function stop() {
    end("You stopped the plan.");
    Bus.emit("plan:done", { ok: true, legs: [] });
  }

  function settle() {
    if (running || !Trip.get().active || open() || !Trip.dayOver()) return false;
    end("The plan's time ran out.");
    return true;
  }

  function status() {
    return { running, stage, lastError };
  }

  return { planDay, replanTail, stop, settle, status, config, offered, choose,
           dismiss: () => { choices = null; } };
})();

const Page = (() => {
  "use strict";

  const PANEL_ID = "oracle-panel";

  function mode() {
    if (!Env.travelPage) return "other";
    if (document.body.dataset.traveling === "true") return "flight";
    if (abroadOnPage()) return "abroad";
    if (agencyOnPage() || blockedAgencyOnPage()) return "agency";
    return "other";
  }

  const TYPE_OPTION_RE = /^option-(?:Standard|Airstrip|Private|Business)-([1-4])$/;
  const DEST_OPTION_RE = /^option-[A-Za-z-]+-(\d+)$/;

  function agencyOnPage() {
    return !!(document.querySelector('button[aria-label="Next flight type"]')
              || typeOptions().length
              || mapPins().length);
  }

  function options() {
    return [...document.querySelectorAll('li[role="option"][id^="option-"]')];
  }

  function typeOptions() {
    return options().filter((li) => TYPE_OPTION_RE.test(li.id));
  }

  function destinationOptions() {
    return options().filter((li) => !TYPE_OPTION_RE.test(li.id) && DEST_OPTION_RE.test(li.id));
  }

  function mapPins() {
    return [...document.querySelectorAll("button[aria-pressed][aria-label]")]
      .filter((b) => codeFromText(b.getAttribute("aria-label")));
  }

  function hasMap() {
    return destinationOptions().length > 0 || mapPins().length > 0;
  }

  function blockedAgencyOnPage() {
    for (const h of document.querySelectorAll("h1, h2, h3, h4")) {
      if (/^\s*travel agency\s*$/i.test(h.textContent || "")) return true;
    }
    return false;
  }

  function abroadOnPage() {
    return document.body.dataset.abroad === "true" && !agencyOnPage();
  }

  function insertionPoint(node, panel) {
    let next = node.nextSibling;
    while (next) {
      const blank = next.nodeType === 3 && !next.textContent.trim();
      const clear = next.nodeType === 1 && next.classList.contains("clear");
      if (!blank && !clear && next !== panel) break;
      next = next.nextSibling;
    }
    return next;
  }

  function mountPoint(panel, currentMode) {
    const tt = currentMode === "flight" ? null : document.querySelector("#travelDestinations");
    if (tt && tt.parentNode) {
      return { parent: tt.parentNode, before: insertionPoint(tt, panel) };
    }
    const root = document.querySelector("#travel-root");
    if (root && root.parentNode) {
      return { parent: root.parentNode, before: insertionPoint(root, panel) };
    }
    const notice = document.querySelector(".info-msg-cont");
    if (notice && notice.parentNode) {
      return { parent: notice.parentNode, before: insertionPoint(notice, panel) };
    }
    const wrap = document.querySelector(".content-wrapper");
    return { parent: wrap || document.body, before: null };
  }

  let placing = false;

  function place(panel, currentMode) {
    if (placing || !panel) return;
    const spot = mountPoint(panel, currentMode);
    if (panel.parentNode === spot.parent && panel.nextSibling === spot.before) return;
    placing = true;
    try { spot.parent.insertBefore(panel, spot.before); }
    finally { placing = false; }
  }

  function selectedTravelType() {
    const li = typeOptions().find((o) => o.getAttribute("aria-selected") === "true");
    return li ? (Data.TRAVEL_BY_INDEX[TYPE_OPTION_RE.exec(li.id)[1]] || null) : null;
  }

  function codeFromText(text) {
    if (!text) return null;
    const lower = text.trim().toLowerCase();
    for (const name of Object.keys(Data.CODE_BY_NAME)) {
      if (lower.startsWith(name)) return Data.CODE_BY_NAME[name];
    }
    return null;
  }

  function codeFromOption(li) {
    const m = DEST_OPTION_RE.exec(li.id);
    return m ? Data.codeOfTornId(m[1]) : null;
  }

  function selectedDestination() {
    const li = destinationOptions().find((o) => o.getAttribute("aria-selected") === "true");
    if (li) return codeFromOption(li);
    const pin = mapPins().find((b) => b.getAttribute("aria-pressed") === "true");
    return pin ? codeFromText(pin.getAttribute("aria-label")) : null;
  }

  function destinationControl(code) {
    const pin = mapPins().find((b) => codeFromText(b.getAttribute("aria-label")) === code);
    if (pin) return { el: pin, chosen: () => pin.getAttribute("aria-pressed") === "true" };
    const li = destinationOptions().find((o) => codeFromOption(o) === code);
    return li ? { el: li, chosen: () => li.getAttribute("aria-selected") === "true" } : null;
  }

  function canPreselect(code) {
    return mode() === "agency" && destinationControl(code) !== null;
  }

  function preselect(code, scroll = true) {
    const found = mode() === "agency" ? destinationControl(code) : null;
    if (!found) return false;
    if (!found.chosen()) found.el.click();
    if (scroll) found.el.scrollIntoView({ block: "center", behavior: "smooth" });
    return true;
  }

  const HASH_RE = /(?:^#|&)oracle-to=([a-z]{3})\b/;

  function travelLink(code) {
    return "https://www.torn.com/page.php?sid=travel#oracle-to=" + code;
  }

  const SUGGEST_HOLD_MS = 10 * 60_000;
  const REVEAL_MS = 30_000;
  let suggestion = null;
  let revealTimer = null;

  function reveal(code) {
    const until = Date.now() + REVEAL_MS;
    clearInterval(revealTimer);
    const look = () => {
      const found = mode() === "agency" ? destinationControl(code) : null;
      if (found) found.el.scrollIntoView({ block: "center", behavior: "smooth" });
      if (found || Date.now() > until) clearInterval(revealTimer);
    };
    revealTimer = setInterval(look, 250);
    look();
  }

  function suggest(code, from) {
    if (!Data.COUNTRIES[code]) return;
    suggestion = { code, from, until: Date.now() + SUGGEST_HOLD_MS };
    reveal(code);
  }

  function goTo(code) {
    if (!Env.travelPage) {
      location.assign(travelLink(code));
      return;
    }
    suggest(code, "alert");
    Assist.paint();
  }

  function suggested() {
    if (suggestion && Date.now() > suggestion.until) suggestion = null;
    return suggestion ? { code: suggestion.code, from: suggestion.from } : null;
  }

  function followLink() {
    const m = HASH_RE.exec(location.hash || "");
    if (!m || !Data.COUNTRIES[m[1]]) return;
    try {
      history.replaceState(null, "", location.pathname + location.search);
    } catch {}
    suggest(m[1], "link");
  }

  document.addEventListener("click", (ev) => {
    if (!suggestion || !ev.isTrusted || !ev.target.closest) return;
    if (ev.target.closest('li[role="option"], button[aria-pressed]')) suggestion = null;
  }, true);

  const pageWindow = (() => {
    try {
      if (typeof unsafeWindow !== "undefined" && unsafeWindow) return unsafeWindow;
    } catch {}
    return window;
  })();

  let tornStoreRef = null;

  function tornStore() {
    if (tornStoreRef) return tornStoreRef;
    try {
      const root = pageWindow.document.getElementById("travel-root");
      if (!root) return null;
      const key = Object.keys(root).find((k) => k.startsWith("__reactContainer$"));
      let fiber = key ? root[key] : null;
      for (let depth = 0; fiber && depth < 10; depth += 1) {
        const store = fiber.memoizedProps && fiber.memoizedProps.store;
        if (store && typeof store.getState === "function") {
          tornStoreRef = store;
          return store;
        }
        fiber = fiber.child;
      }
    } catch {}
    return null;
  }

  function tornData(endpoint) {
    const store = tornStore();
    if (!store) return null;
    try {
      const queries = (store.getState().travelApi || {}).queries || {};
      let best = null;
      for (const q of Object.values(queries)) {
        if (!q || q.endpointName !== endpoint || !q.data) continue;
        if (!best || (q.fulfilledTimeStamp || 0) > (best.fulfilledTimeStamp || 0)) best = q;
      }
      return best ? { data: best.data, at: best.fulfilledTimeStamp || 0 } : null;
    } catch {
      return null;
    }
  }

  const inPage = (value) => pageWindow.JSON.parse(JSON.stringify(value));

  function patchTorn(endpoint, build) {
    const store = tornStore();
    if (!store) return false;
    try {
      let patched = false;
      const queries = (store.getState().travelApi || {}).queries || {};
      for (const [key, q] of Object.entries(queries)) {
        if (!q || q.endpointName !== endpoint || !q.data || q.status === "pending") continue;
        const patches = build(q.data);
        if (!patches.length) continue;
        store.dispatch(inPage({ type: "travelApi/queries/queryResultPatched",
                                payload: { queryCacheKey: key, patches } }));
        patched = true;
      }
      return patched;
    } catch {
      return false;
    }
  }

  function emptyTornSlots(held) {
    return held.length > 0 && patchTorn("inventory", (data) => (Array.isArray(data.slots) ? data.slots : [])
      .flatMap((s, i) => (s && s.item && held.some((h) => h.ID === s.ID && h.itemID === Number(s.item.ID))
        ? [{ op: "replace", path: ["slots", i, "item"], value: null }] : [])));
  }

  function moveTornCash(by, was) {
    return by !== 0 && typeof was === "number" && patchTorn("shop", (data) => (data.money === was
      ? [{ op: "replace", path: ["money"], value: Math.max(0, data.money + by) }] : []));
  }

  const CHECK_CLASS = "oracle-travel-check";

  function cashOnHand() {
    const el = document.getElementById("user-money");
    const raw = el ? el.getAttribute("data-money") : null;
    return raw !== null && raw !== "" && isFinite(Number(raw)) ? Number(raw) : null;
  }

  function travelButton() {
    return [...document.querySelectorAll("#travel-root button")]
      .find((b) => b.textContent.trim() === "Travel") || null;
  }

  function clearTravelCheck() {
    for (const node of document.querySelectorAll("." + CHECK_CLASS)) node.remove();
  }

  function showTravelCheck(btn, check) {
    clearTravelCheck();
    const panel = btn.parentElement;
    if (!panel || !panel.parentNode) return;
    const box = document.createElement("div");
    box.className = CHECK_CLASS + (check.warn ? " is-warn" : "");
    box.innerHTML = `<div>${check.lines.map((line) => `<p>${Fmt.esc(line)}</p>`).join("")}</div>
      <button type="button">${Fmt.esc(check.confirm)}</button>`;
    box.querySelector("button").addEventListener("click", (ev) => {
      if (!ev.isTrusted) return;
      const go = btn.isConnected ? btn : travelButton();
      clearTravelCheck();
      if (go) go.click();
    });
    panel.parentNode.insertBefore(box, panel.nextSibling);
  }

  function onTravelPress(ask) {
    window.addEventListener("click", (ev) => {
      if (!ev.isTrusted || !ev.target.closest || mode() !== "agency") return;
      if (ev.target.closest('li[role="option"], button[aria-pressed]')) clearTravelCheck();
      const btn = ev.target.closest("#travel-root button");
      if (!btn || btn.textContent.trim() !== "Travel") return;
      if (document.querySelector("." + CHECK_CLASS)) {
        ev.preventDefault();
        ev.stopImmediatePropagation();
        clearTravelCheck();
        return;
      }
      const code = selectedDestination();
      const check = code ? ask(code) : null;
      if (!check) { clearTravelCheck(); return; }
      ev.preventDefault();
      ev.stopImmediatePropagation();
      showTravelCheck(btn, check);
    }, true);
  }

  function darkMode() {
    return document.body.classList.contains("dark-mode");
  }

  function watch(onChange) {
    let current = mode();
    if (current === "flight") return () => {};

    const observer = new MutationObserver(() => {
      if (placing) return;
      const next = mode();
      const changed = next !== current;
      current = next;
      onChange(next, changed);
    });
    observer.observe(document.body, { childList: true, subtree: true });
    const stop = setTimeout(() => observer.disconnect(), 30_000);
    return () => { clearTimeout(stop); observer.disconnect(); };
  }

  function onFormChange(fn) {
    let type = selectedTravelType();
    let dest = selectedDestination();
    let packed = "";
    let timer = null;
    const check = () => {
      timer = null;
      const t = selectedTravelType();
      if (t && t !== type) fn("travelType", t);
      type = t || type;
      const d = selectedDestination();
      if (d && d !== dest) fn("destination", d);
      dest = d || dest;
      const inv = mode() === "agency" ? travelInventory() : null;
      const k = inventoryKey(inv);
      if (inv && k !== packed) fn("inventory", inv);
      packed = k;
    };
    const later = (ev) => {
      if (!ev.isTrusted || mode() !== "agency") return;
      clearTimeout(timer);
      timer = setTimeout(check, 250);
    };
    document.addEventListener("click", later, true);
    document.addEventListener("keyup", later, true);
    check();
    return check;
  }

  function travelInventory() {
    const list = document.querySelector('ul[aria-label^="Inventory"]');
    if (!list) return null;
    const lis = list.querySelectorAll(":scope > li");
    const m = /(\d+)/.exec(list.getAttribute("aria-label") || "");
    if (!lis.length || !m) return null;
    let special = 0;
    let specialType = null;
    for (const li of lis) {
      const img = li.querySelector('img[class*="silhouette"]');
      if (!img) continue;
      special += 1;
      const id = /\/items\/(\d+)\//.exec(img.getAttribute("src") || img.getAttribute("srcset") || "");
      if (id) specialType = SILHOUETTES[id[1]] || specialType;
    }
    const items = [];
    for (const b of list.querySelectorAll(":scope > li > button[aria-label]")) {
      const name = /^(.*) slot \d+$/.exec(b.getAttribute("aria-label"));
      if (name) items.push(name[1]);
    }
    return { slots: lis.length - special, special, specialType, packed: Number(m[1]), items };
  }

  const SILHOUETTES = { 187: "Plushie", 277: "Flower" };

  function inventoryKey(inv) {
    return inv ? [inv.slots, inv.special, inv.specialType, inv.packed, inv.items.join("|")].join("/") : "";
  }

  function rowPrice(row) {
    for (const sel of ['[class*="neededSpace"]', '[class*="displayPrice"]']) {
      const text = row.querySelector(sel)?.textContent.trim() || "";
      if (/^\$[\d,]+$/.test(text)) return Number(text.replace(/\D/g, ""));
    }
    return null;
  }

  function shopRows() {
    const out = [];
    for (const form of document.querySelectorAll('#travel-root form[id^="item-"][id$="-form"]')) {
      const id = Number(/^item-(\d+)-form$/.exec(form.id)?.[1]);
      const row = form.closest("li");
      if (!id || !row) continue;
      const nameEl = row.querySelector('button[aria-controls$="-itemInfoWrapper"]');
      let stock = null;
      let type = "";
      for (const label of row.querySelectorAll("span")) {
        const key = label.textContent.trim();
        const cell = label.parentElement;
        if (!cell) continue;
        if (key === "stock" && stock === null) stock = Number(cell.textContent.replace(/\D/g, ""));
        else if (key === "type" && !type) type = cell.textContent.replace(label.textContent, "").trim();
      }
      if (stock === null || !isFinite(stock)) continue;
      out.push({ id, name: nameEl ? nameEl.textContent.trim() : "", type, stock, price: rowPrice(row) });
    }
    return out;
  }

  function shopWallet() {
    const inv = travelInventory();
    for (const msg of document.querySelectorAll("#travel-root .msg")) {
      let money = null;
      const counts = [];
      for (const b of msg.querySelectorAll("strong")) {
        const text = b.textContent.trim();
        const cash = /^\$([\d,]+)$/.exec(text);
        if (cash && money === null) money = Number(cash[1].replace(/,/g, ""));
        const count = /^(\d+) \/ (\d+)$/.exec(text);
        if (count) counts.push([Number(count[1]), Number(count[2])]);
      }
      if (money === null) continue;
      if (inv) {
        return { money, taken: inv.packed, capacity: inv.slots, extra: inv.special,
                 extraType: inv.specialType || Settings.get("extra_type") };
      }
      if (counts.length) {
        const [[taken, capacity], more] = counts;
        return { money, taken, capacity, extra: more ? Math.max(0, more[1] - more[0]) : 0,
                 extraType: Settings.get("extra_type") };
      }
    }
    return null;
  }

  function hospitalLayout() {
    return document.body.dataset.layout === "hospital";
  }

  function hospitalUntil() {
    const banner = document.querySelector("#topHeaderBanner");
    if (!banner) return null;
    const stamp = Number(banner.getAttribute("data-hospital"));
    return stamp > 0 ? stamp * 1000 : 0;
  }

  function refreshTorn() {
    try { window.dispatchEvent(new Event("focus")); } catch {}
  }

  function placeBar(bar) {
    const root = document.querySelector("#travel-root");
    if (!root || !root.parentNode) {
      if (bar.parentNode) bar.parentNode.removeChild(bar);
      return;
    }
    if (bar.nextSibling === root) return;
    placing = true;
    try { root.parentNode.insertBefore(bar, root); }
    finally { placing = false; }
  }

  return {
    PANEL_ID, mode, agencyOnPage, hasMap, place, watch, onFormChange,
    selectedTravelType, selectedDestination, travelInventory, darkMode,
    shopRows, shopWallet, hospitalLayout, hospitalUntil, placeBar, refreshTorn,
    canPreselect, preselect, travelLink, followLink, suggest, suggested, goTo, onTravelPress, cashOnHand,
    tornData, emptyTornSlots, moveTornCash,
  };
})();

const Style = (() => {
  "use strict";

  const CSS = `
#oracle-panel {
  --o-bg: #ffffff;
  --o-bg-sunk: #f4f6f8;
  --o-bg-raise: #ffffff;
  --o-line: #dde3e9;
  --o-text: #10161c;
  --o-dim: #4a5763;
  --o-faint: #626f7c;
  --o-accent: #0d9488;
  --o-accent-soft: #ccfbf1;
  --o-go: #047857;
  --o-go-soft: #d1fae5;
  --o-warn: #b45309;
  --o-warn-soft: #fef3c7;
  --o-bad: #b91c1c;
  --o-bad-soft: #fee2e2;
  --o-mono: ui-monospace, SFMono-Regular, "SF Mono", Menlo, Consolas, monospace;
  --o-radius: 10px;
  color-scheme: light;

  container-type: inline-size;
  container-name: oracle;
  box-sizing: border-box;
  width: 100%;
  max-width: 100%;
  margin: 10px 0;
  border: 1px solid var(--o-line);
  border-radius: var(--o-radius);
  background: var(--o-bg);
  color: var(--o-text);
  font: 13px/1.45 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
  overflow: hidden;
}
#oracle-panel.o-dark {
  --o-bg: #171d24;
  --o-bg-sunk: #10151b;
  --o-bg-raise: #1e262f;
  --o-line: #2c3742;
  --o-text: #e7edf3;
  --o-dim: #b3c0cd;
  --o-faint: #97a5b3;
  --o-accent: #2dd4bf;
  --o-accent-soft: #134e4a;
  --o-go: #34d399;
  --o-go-soft: #064e3b;
  --o-warn: #fbbf24;
  --o-warn-soft: #451a03;
  --o-bad: #f87171;
  --o-bad-soft: #450a0a;
  color-scheme: dark;
}
#oracle-panel *, #oracle-panel *::before, #oracle-panel *::after { box-sizing: inherit; }
#oracle-panel table, #oracle-panel tr, #oracle-panel th, #oracle-panel td,
#oracle-panel p, #oracle-panel h4, #oracle-panel b, #oracle-panel label,
#oracle-panel span, #oracle-panel div, #oracle-panel summary {
  color: inherit;
  font-family: inherit;
  font-size: inherit;
  line-height: inherit;
}

#oracle-panel .o-head {
  display: flex; align-items: center; gap: 8px;
  padding: 8px 10px;
  background: var(--o-bg-raise);
  border-bottom: 1px solid var(--o-line);
  cursor: pointer;
  user-select: none;
}
#oracle-panel.o-collapsed .o-head { border-bottom: 0; }
#oracle-panel .o-brand {
  display: inline-flex; align-items: center; gap: 6px;
  font-weight: 700; letter-spacing: .02em; color: var(--o-accent);
  flex: 0 0 auto;
}
#oracle-panel .o-dot { width: 8px; height: 8px; border-radius: 50%; background: var(--o-faint); flex: 0 0 auto; }
#oracle-panel .o-dot.is-live { background: var(--o-go); }
#oracle-panel .o-dot.is-warn { background: var(--o-warn); }
#oracle-panel .o-dot.is-bad  { background: var(--o-bad); }
#oracle-panel .o-head-line {
  flex: 1 1 auto; min-width: 0;
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  color: var(--o-dim);
}
#oracle-panel .o-head-acts { display: flex; gap: 4px; flex: 0 0 auto; }
#oracle-panel .o-caret { width: 14px; height: 14px; fill: currentColor; transition: transform .15s; }
#oracle-panel.o-collapsed .o-caret { transform: rotate(-90deg); }
#oracle-panel.o-collapsed .o-body { display: none; }

#oracle-panel .o-update {
  padding: 6px 10px; font-size: 12px; font-weight: 600;
  background: var(--o-warn-soft); color: var(--o-warn); border-bottom: 1px solid var(--o-line);
}
#oracle-panel .o-update[hidden] { display: none; }
#oracle-panel .o-update a { color: inherit; text-decoration: underline; }

#oracle-panel .o-tabs {
  display: flex; gap: 2px; padding: 6px 6px 0;
  background: var(--o-bg-raise);
  border-bottom: 1px solid var(--o-line);
  overflow-x: auto; scrollbar-width: none;
}
#oracle-panel .o-tabs::-webkit-scrollbar { display: none; }
#oracle-panel .o-tab {
  appearance: none; border: 0; background: transparent;
  color: var(--o-dim); font: inherit; font-weight: 600;
  padding: 7px 11px; border-radius: 8px 8px 0 0;
  cursor: pointer; white-space: nowrap;
  border-bottom: 2px solid transparent;
}
#oracle-panel .o-tab:hover { color: var(--o-text); background: var(--o-bg-sunk); }
#oracle-panel .o-tab.is-on { color: var(--o-accent); border-bottom-color: var(--o-accent); background: var(--o-bg); }
#oracle-panel .o-tab .o-pip {
  display: inline-block; min-width: 16px; padding: 0 4px; margin-left: 5px;
  border-radius: 8px; background: var(--o-accent); color: #fff;
  font-size: 10px; line-height: 16px; text-align: center; font-weight: 700;
}
#oracle-panel .o-tab .o-pip[hidden] { display: none; }

#oracle-panel .o-pane { padding: 10px; display: none; }
#oracle-panel .o-pane.is-on { display: block; }

#oracle-panel .o-flash {
  display: flex; align-items: center; gap: 8px;
  margin: 0 0 10px; padding: 7px 10px; border-radius: 8px;
  background: var(--o-accent-soft); color: var(--o-text); font-size: 12px;
  animation: o-in .15s ease-out;
}
#oracle-panel .o-flash.is-warn { background: var(--o-warn-soft); color: var(--o-warn); }
#oracle-panel .o-flash.is-bad { background: var(--o-bad-soft); color: var(--o-bad); }
#oracle-panel .o-flash > span { flex: 1 1 auto; min-width: 0; }
#oracle-panel .o-flash button.o-icon { color: inherit; padding: 2px 4px; line-height: 1; font-size: 15px; }
#oracle-tip {
  position: fixed; z-index: 2147483000; max-width: 260px; pointer-events: none;
  padding: 5px 8px; border-radius: 6px; border: 1px solid #dde3e9;
  background: #ffffff; color: #10161c;
  font: 11px/1.35 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
  box-shadow: 0 2px 8px rgba(0,0,0,.25);
}
#oracle-tip.o-dark { background: #1e262f; color: #e7edf3; border-color: #2c3742; }
#oracle-tip[hidden] { display: none; }
@keyframes o-in { from { opacity: 0; transform: translateY(-3px); } to { opacity: 1; transform: none; } }

#oracle-panel .o-now {
  border: 1px solid var(--o-line); border-radius: var(--o-radius);
  background: var(--o-bg-sunk); overflow: hidden; margin-bottom: 10px;
}
#oracle-panel .o-now.is-go { border-color: var(--o-go); background: var(--o-go-soft); }
#oracle-panel .o-now.is-warn { border-color: var(--o-warn); background: var(--o-warn-soft); }
#oracle-panel .o-now.is-bad { border-color: var(--o-bad); background: var(--o-bad-soft); }
#oracle-panel .o-now > .o-acts { margin: 0; padding: 0 10px 10px; }

#oracle-panel .o-where {
  display: flex; align-items: center; gap: 6px;
  padding: 0 2px 8px; font-size: 11px; color: var(--o-dim);
}
#oracle-panel .o-where b { color: var(--o-text); font-weight: 600; }
#oracle-panel .o-where .o-age { margin-left: auto; font-family: var(--o-mono); font-size: 10px; color: var(--o-faint); }
#oracle-panel .o-where.is-stale { color: var(--o-warn); }

#oracle-panel .o-do { display: flex; align-items: center; gap: 12px; padding: 10px; }
#oracle-panel .o-meter { flex: 0 0 auto; text-align: center; min-width: 78px; }
#oracle-panel .o-clock {
  display: block; font-family: var(--o-mono); font-size: 26px; font-weight: 700;
  line-height: 1.05; letter-spacing: -.02em; font-variant-numeric: tabular-nums;
}
#oracle-panel .o-cap { display: block; font-size: 10px; color: var(--o-dim); text-transform: uppercase; letter-spacing: .06em; }
#oracle-panel .o-what { flex: 1 1 auto; min-width: 0; }
#oracle-panel .o-what-main { display: block; font-size: 14px; font-weight: 600; }
#oracle-panel .o-what-sub { display: block; font-size: 11px; color: var(--o-dim); margin-top: 2px; }
#oracle-panel .o-rail { height: 3px; background: var(--o-line); }
#oracle-panel .o-rail > i { display: block; height: 100%; background: var(--o-accent); }

#oracle-panel .o-scroll { overflow-x: auto; -webkit-overflow-scrolling: touch; }
#oracle-panel table { width: 100%; border-collapse: collapse; font-size: 12px; }
#oracle-panel th {
  text-align: left; font-size: 10px; font-weight: 700; text-transform: uppercase;
  letter-spacing: .05em; color: var(--o-faint);
  padding: 6px 8px; border-bottom: 1px solid var(--o-line); white-space: nowrap;
}
#oracle-panel td { padding: 7px 8px; border-bottom: 1px solid var(--o-line); vertical-align: top; color: var(--o-text); }
#oracle-panel tbody tr:last-child td { border-bottom: 0; }
#oracle-panel tfoot td { border-top: 1px solid var(--o-line); border-bottom: 0; font-size: 11px; color: var(--o-dim); }
#oracle-panel td.num, #oracle-panel th.num { text-align: right; font-variant-numeric: tabular-nums; }
#oracle-panel .o-mono, #oracle-panel .clock { font-family: var(--o-mono); }
#oracle-panel .o-sub { display: block; font-size: 10px; color: var(--o-faint); margin-top: 1px; }

#oracle-panel .o-choices {
  display: flex; gap: 10px; overflow-x: auto; scroll-snap-type: x mandatory;
  -webkit-overflow-scrolling: touch; padding-bottom: 6px; margin-bottom: 10px;
}
#oracle-panel .o-choice {
  flex: 0 0 min(260px, 88%); scroll-snap-align: start; display: flex; flex-direction: column;
  border: 1px solid var(--o-line); border-radius: var(--o-radius); background: var(--o-bg-sunk);
  padding: 10px;
}
#oracle-panel .o-choice-head { margin-bottom: 8px; }
#oracle-panel .o-choice-head b { font-size: 16px; }
#oracle-panel .o-choice-runs { list-style: none; margin: 0 0 10px; padding: 0; flex: 1 1 auto; }
#oracle-panel .o-choice-runs li {
  display: grid; grid-template-columns: 44px 1fr; gap: 6px; padding: 5px 0;
  border-bottom: 1px solid var(--o-line); font-size: 12px;
}
#oracle-panel .o-choice-runs li:last-child { border-bottom: 0; }
#oracle-panel tr.o-cat td { padding: 0; background: var(--o-bg-sunk); border-top: 2px solid var(--o-line); }
#oracle-panel button.o-cat-btn {
  appearance: none; display: flex; align-items: baseline; gap: 8px; width: 100%;
  padding: 8px 10px; border: 0; background: transparent; cursor: pointer; text-align: left;
  font: inherit; color: var(--o-text); box-shadow: inset 3px 0 0 var(--o-accent);
}
#oracle-panel button.o-cat-btn:hover { background: var(--o-accent-soft); }
#oracle-panel .o-cat-name { font-size: 11px; font-weight: 700; text-transform: uppercase; letter-spacing: .06em; }
#oracle-panel .o-cat-count { font-size: 11px; color: var(--o-dim); }
#oracle-panel button.o-cat-btn::after {
  content: ""; flex: 0 0 auto; align-self: center; width: 6px; height: 6px; margin: 0 3px 0 auto;
  border-right: 2px solid var(--o-dim); border-bottom: 2px solid var(--o-dim);
  transform: rotate(45deg); transition: transform .15s;
}
#oracle-panel tr.o-cat.is-folded button.o-cat-btn::after { transform: rotate(-45deg); }
#oracle-panel tr.o-cat.is-folded button.o-cat-btn { box-shadow: inset 3px 0 0 var(--o-line); }
#oracle-panel tr.leg-done td:first-child { box-shadow: inset 3px 0 0 var(--o-go); }
#oracle-panel tr.leg-live td:first-child { box-shadow: inset 3px 0 0 var(--o-accent); }
#oracle-panel tr.leg-late td:first-child { box-shadow: inset 3px 0 0 var(--o-warn); }
#oracle-panel tr.leg-missed td:first-child { box-shadow: inset 3px 0 0 var(--o-bad); }
#oracle-panel tr.leg-done { opacity: .62; }

#oracle-panel .o-mhead {
  display: flex; align-items: baseline; justify-content: space-between; gap: 10px;
  margin: 0 0 8px; font-size: 12px;
}
#oracle-panel .o-sets { display: grid; grid-template-columns: repeat(auto-fit, minmax(300px, 1fr)); gap: 0 10px; align-items: start; }
#oracle-panel .o-sect.o-mset > summary::after { margin-left: 4px; }
#oracle-panel .o-mset-state { margin-left: auto; font-size: 11px; font-weight: 600; white-space: nowrap; }
#oracle-panel .o-mset .o-sect-body { padding: 4px 0; }
#oracle-panel table.o-set { table-layout: fixed; }
#oracle-panel table.o-set col.o-set-where { width: 42%; }
#oracle-panel table.o-set col.o-set-n { width: 64px; }
#oracle-panel table.o-set td { padding: 4px 8px; }
#oracle-panel table.o-set td:nth-child(2) { font-size: 11px; color: var(--o-dim); }
#oracle-panel table.o-set td button.o-link { display: inline; margin: 0; padding: 0; font-size: 11px; }

#oracle-panel button.o-btn {
  appearance: none; font: inherit; font-weight: 600; cursor: pointer;
  padding: 6px 12px; border-radius: 8px;
  border: 1px solid var(--o-line); background: var(--o-bg-raise); color: var(--o-text);
}
#oracle-panel button.o-btn:hover { border-color: var(--o-accent); color: var(--o-accent); }
#oracle-panel button.o-btn.is-primary { background: var(--o-accent); border-color: var(--o-accent); color: #fff; }
#oracle-panel button.o-btn.is-primary:hover { filter: brightness(1.08); color: #fff; }
#oracle-panel button.o-btn:disabled { opacity: .45; cursor: not-allowed; }
#oracle-panel button.o-btn.is-busy:disabled { opacity: 1; cursor: progress; }
#oracle-panel button.o-icon {
  appearance: none; border: 0; background: transparent; color: var(--o-dim);
  padding: 4px; border-radius: 6px; cursor: pointer; line-height: 0;
}
#oracle-panel button.o-icon:hover { background: var(--o-bg-sunk); color: var(--o-accent); }
#oracle-panel .o-ic { width: 15px; height: 15px; fill: currentColor; }
#oracle-panel .o-acts { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; margin-top: 10px; }
#oracle-panel .o-acts .o-grow { flex: 1 1 auto; }
#oracle-panel button.o-link {
  appearance: none; border: 0; background: transparent; padding: 2px 0;
  font: inherit; font-size: 11px; color: var(--o-accent); cursor: pointer;
  text-decoration: underline; text-underline-offset: 2px;
}
#oracle-panel td button.o-link { display: block; margin-left: auto; font-size: 10px; color: var(--o-dim); }
#oracle-panel button.o-link:hover { color: var(--o-accent); }
#oracle-panel button.o-link:disabled { opacity: .45; cursor: default; }

#oracle-panel input[type=text], #oracle-panel input[type=number], #oracle-panel input[type=password], #oracle-panel select {
  font: inherit; padding: 5px 7px; border-radius: 7px;
  border: 1px solid var(--o-line); background: var(--o-bg); color: var(--o-text);
  max-width: 100%;
}
#oracle-panel input:focus-visible, #oracle-panel select:focus-visible, #oracle-panel button:focus-visible, #oracle-panel summary:focus-visible {
  outline: 2px solid var(--o-accent); outline-offset: 1px;
}
#oracle-panel .o-hours { width: auto; padding: 5px 6px; }

#oracle-panel .o-note { margin-top: 8px; font-size: 11px; color: var(--o-dim); }
#oracle-panel .o-note.is-warn { color: var(--o-warn); }
#oracle-panel .o-note.is-bad { color: var(--o-bad); }
#oracle-panel .o-note b { color: inherit; font-weight: 700; }
#oracle-panel .o-banner {
  margin-bottom: 10px; padding: 8px 10px; border-radius: 8px;
  background: var(--o-bad-soft); color: var(--o-bad); font-size: 12px;
}
#oracle-panel .o-empty { padding: 22px 10px; text-align: center; color: var(--o-faint); }
#oracle-panel .o-empty p { margin: 0 0 8px; }
#oracle-panel .go { color: var(--o-go); font-weight: 600; }
#oracle-panel .warn { color: var(--o-warn); font-weight: 600; }
#oracle-panel .bad { color: var(--o-bad); font-weight: 600; }
#oracle-panel .muted { color: var(--o-faint); }
#oracle-panel .money { font-variant-numeric: tabular-nums; }

#oracle-panel .o-buy {
  margin-top: 10px; padding: 10px; border-radius: 10px;
  background: var(--o-bg); border: 1px solid var(--o-line);
}
#oracle-panel .o-now .o-buy { margin: 0 10px 10px; }
#oracle-panel .o-buy-head { font-weight: 600; margin-bottom: 8px; }
#oracle-panel .o-buy-line { display: grid; grid-template-columns: minmax(0,1fr) 72px 24px; gap: 6px; align-items: center; margin-bottom: 6px; }
#oracle-panel .o-buy-line select, #oracle-panel .o-buy-line input { width: 100%; }

#oracle-panel .o-sect {
  border: 1px solid var(--o-line); border-radius: 8px;
  background: var(--o-bg); margin-bottom: 5px; overflow: hidden;
}
#oracle-panel .o-sect > summary {
  display: flex; align-items: center; gap: 8px;
  padding: 6px 10px; cursor: pointer; user-select: none; list-style: none;
}
#oracle-panel .o-sect > summary::-webkit-details-marker { display: none; }
#oracle-panel .o-sect > summary::after {
  content: ""; flex: 0 0 auto; width: 6px; height: 6px; margin: 0 3px 0 auto;
  border-right: 2px solid var(--o-dim); border-bottom: 2px solid var(--o-dim);
  transform: rotate(-45deg); transition: transform .15s;
}
#oracle-panel .o-sect[open] > summary::after { transform: rotate(45deg); }
#oracle-panel .o-sect > summary:hover { background: var(--o-bg-sunk); }
#oracle-panel .o-sect-text { display: flex; flex-direction: column; min-width: 0; }
#oracle-panel .o-sect-title { font-size: 13px; line-height: 1.3; font-weight: 700; color: var(--o-text); }
#oracle-panel .o-sect[open] .o-sect-title { color: var(--o-accent); }
#oracle-panel .o-sect-hint {
  font-size: 10px; line-height: 1.3; color: var(--o-faint);
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
#oracle-panel .o-sect[open] .o-sect-hint { display: none; }
#oracle-panel .o-sect-body {
  margin: 0 6px 6px; padding: 0 10px;
  border-radius: 6px; background: var(--o-bg-sunk);
}
#oracle-panel .o-sect > .o-sect-body:first-child { margin-top: 6px; }

#oracle-panel .o-row {
  display: flex; align-items: center; gap: 12px;
  padding: 10px 0; border-bottom: 1px solid var(--o-line);
}
#oracle-panel .o-row:last-child { border-bottom: 0; }
#oracle-panel .o-row.is-found { animation: o-found 1.6s ease-out; }
@keyframes o-found { from { background: color-mix(in srgb, var(--o-accent) 22%, transparent); } to { background: transparent; } }
#oracle-panel .o-row.is-stack { flex-direction: column; align-items: stretch; gap: 8px; }
#oracle-panel .o-row-text { flex: 1 1 auto; min-width: 0; }
#oracle-panel .o-row-label { display: block; font-size: 12px; font-weight: 500; color: var(--o-text); }
#oracle-panel .o-row-help { display: block; font-size: 11px; color: var(--o-faint); margin-top: 1px; }
#oracle-panel .o-row-ctl { flex: 0 0 auto; display: flex; align-items: center; gap: 6px; }
#oracle-panel .o-auto { display: inline-flex; align-items: center; gap: 4px; font-size: 11px; color: var(--o-dim); cursor: pointer; }
#oracle-panel input[type=number]:disabled { opacity: .45; cursor: not-allowed; }
#oracle-panel .o-unit { display: inline-flex; align-items: center; gap: 4px; color: var(--o-faint); font-size: 11px; }
#oracle-panel .o-unit input { width: 6.5em; text-align: right; }
#oracle-panel .o-unit input.o-money { width: 9em; }
#oracle-panel .o-picks { display: flex; flex-direction: column; gap: 4px; width: 100%; }
#oracle-panel .o-pick { border: 1px solid var(--o-line); border-radius: 7px; background: var(--o-bg); }
#oracle-panel .o-pick > summary {
  display: flex; justify-content: space-between; gap: 8px; padding: 5px 9px;
  font-size: 12px; cursor: pointer; list-style: none;
}
#oracle-panel .o-pick > summary::-webkit-details-marker { display: none; }
#oracle-panel .o-pick-state { font-size: 11px; color: var(--o-faint); }
#oracle-panel .o-pick-state.is-on { color: var(--o-accent); font-weight: 600; }
#oracle-panel .o-pick > .o-chips { padding: 2px 9px 8px; }
#oracle-panel .o-pick > button.o-link { margin: 0 9px 8px; }
#oracle-panel textarea.o-share {
  width: 100%; box-sizing: border-box; resize: vertical;
  font: 11px/1.4 ui-monospace, SFMono-Regular, Menlo, monospace; padding: 7px;
  border-radius: 7px; border: 1px solid var(--o-line); background: var(--o-bg); color: var(--o-text);
}
#oracle-panel .o-state { font-size: 11px; font-weight: 600; }
#oracle-panel button.o-disclose {
  appearance: none; width: 100%; margin: 0; text-align: left; font: inherit; color: inherit;
  background: transparent; border: 0; border-bottom: 1px solid var(--o-line); cursor: pointer;
}
#oracle-panel button.o-disclose::after {
  content: ""; flex: 0 0 auto; width: 6px; height: 6px; margin: 0 5px 0 auto;
  border-right: 2px solid var(--o-dim); border-bottom: 2px solid var(--o-dim);
  transform: rotate(-45deg); transition: transform .15s;
}
#oracle-panel button.o-disclose[aria-expanded=true]::after { transform: rotate(45deg); }
#oracle-panel button.o-disclose:hover .o-row-label { color: var(--o-accent); }
#oracle-panel .o-row:has(+ .o-subrows) { border-bottom: 0; padding-bottom: 4px; }
#oracle-panel .o-subrows {
  margin: 0 0 0 18px; padding: 0 0 10px 12px;
  border-left: 1px solid var(--o-line); border-bottom: 1px solid var(--o-line);
}
#oracle-panel .o-subrows:last-child { border-bottom: 0; }
#oracle-panel .o-subrows .o-row { padding: 6px 0; border-bottom: 0; }
#oracle-panel .o-subrows .o-row-label { font-size: 11px; font-weight: 400; color: var(--o-dim); }
#oracle-panel .o-subrows .o-row-help { font-size: 10px; }
#oracle-panel .o-subrows .o-acts { margin-top: 6px; }
#oracle-panel .o-spin {
  display: inline-block; width: 11px; height: 11px; margin-right: 6px; vertical-align: -1px;
  border: 2px solid currentColor; border-right-color: transparent; border-radius: 50%;
  animation: o-rot .8s linear infinite;
}
@keyframes o-rot { to { transform: rotate(360deg); } }

#oracle-panel .o-switch { position: relative; display: inline-block; width: 34px; height: 20px; flex: 0 0 auto; }
#oracle-panel .o-switch input { position: absolute; opacity: 0; width: 100%; height: 100%; margin: 0; cursor: pointer; }
#oracle-panel .o-switch i {
  position: absolute; inset: 0; border-radius: 999px; background: var(--o-line);
  transition: background .15s; pointer-events: none;
}
#oracle-panel .o-switch i::after {
  content: ""; position: absolute; top: 2px; left: 2px; width: 16px; height: 16px;
  border-radius: 50%; background: #fff; transition: transform .15s;
  box-shadow: 0 1px 2px rgba(0,0,0,.3);
}
#oracle-panel .o-switch input:checked + i { background: var(--o-accent); }
#oracle-panel .o-switch input:checked + i::after { transform: translateX(14px); }
#oracle-panel .o-switch input:focus-visible + i { outline: 2px solid var(--o-accent); outline-offset: 2px; }

#oracle-panel .o-group { margin-bottom: 14px; }
#oracle-panel .o-group > h4 {
  margin: 0 0 4px; font-size: 10px; text-transform: uppercase; letter-spacing: .07em;
  color: var(--o-faint); font-weight: 700;
}
#oracle-panel .o-field {
  display: flex; align-items: center; gap: 12px;
  padding: 8px 0; border-bottom: 1px solid var(--o-line);
}
#oracle-panel .o-field:last-child { border-bottom: 0; }
#oracle-panel .o-field-label { flex: 1 1 auto; min-width: 0; font-size: 12px; font-weight: 500; }
#oracle-panel .o-chips { display: flex; flex-wrap: wrap; gap: 4px; }
#oracle-panel svg.o-flag {
  display: inline-block; width: 1.5em; height: 1em; margin-right: .4em;
  vertical-align: -.16em; border-radius: 2px; overflow: hidden; flex: none;
  box-shadow: 0 1px 2px rgba(0, 0, 0, .18);
}
#oracle-panel .o-chip {
  appearance: none; font: inherit; font-size: 11px; cursor: pointer;
  padding: 3px 9px; border-radius: 999px;
  border: 1px solid var(--o-line); background: var(--o-bg); color: var(--o-dim);
}
#oracle-panel .o-chip.is-on {
  background: var(--o-accent-soft); border-color: var(--o-accent); color: var(--o-accent);
  font-weight: 600;
}

#oracle-panel .o-acct-dot {
  display: inline-block; width: 8px; height: 8px; margin-right: 6px; vertical-align: 1px;
  border-radius: 50%; flex: 0 0 auto; background: var(--o-faint);
}
#oracle-panel .o-acct-dot.is-go { background: var(--o-go); }
#oracle-panel .o-acct-dot.is-warn { background: var(--o-warn); }
#oracle-panel .o-acct-dot.is-none { visibility: hidden; }
#oracle-panel .o-keyform { display: flex; gap: 6px; }
#oracle-panel .o-keyform input { flex: 1 1 auto; min-width: 0; }

#oracle-panel .o-foot {
  padding: 6px 12px; border-top: 1px solid var(--o-line);
  background: var(--o-bg-raise); text-align: center;
}
#oracle-panel .o-support { margin: 0; font-size: 10px; color: var(--o-faint); }
#oracle-panel button.o-bell {
  appearance: none; border: 0; background: none; padding: 0 2px; margin-right: 4px; cursor: pointer;
  color: var(--o-faint); vertical-align: -2px; line-height: 0;
}
#oracle-panel button.o-bell svg { width: 13px; height: 13px; fill: none; stroke: currentColor; stroke-width: 2; }
#oracle-panel button.o-bell:hover { color: var(--o-accent); }
#oracle-panel button.o-bell[aria-pressed=true] { color: var(--o-accent); }
#oracle-panel button.o-bell[aria-pressed=true] svg { fill: currentColor; }
#oracle-panel .o-nowrap { white-space: nowrap; }
#oracle-panel button.o-chart {
  appearance: none; border: 0; background: none; padding: 0 2px; margin-left: 4px; cursor: pointer;
  color: var(--o-faint); vertical-align: -2px; line-height: 0;
}
#oracle-panel button.o-chart svg {
  width: 13px; height: 13px; fill: none; stroke: currentColor; stroke-width: 2;
  stroke-linecap: round; stroke-linejoin: round;
}
#oracle-panel button.o-chart:hover, #oracle-panel button.o-chart[aria-expanded=true] { color: var(--o-accent); }
#oracle-panel tr.o-stock-row td { background: var(--o-bg-sunk); }
#oracle-panel .o-stock { position: sticky; left: 0; max-width: calc(100cqw - 40px); }
#oracle-panel .o-stock-head { display: flex; align-items: center; gap: 8px; margin-bottom: 6px; }
#oracle-panel .o-stock-title { flex: 1 1 auto; min-width: 0; font-size: 11px; color: var(--o-dim); }
#oracle-panel .o-seg { display: inline-flex; flex: 0 0 auto; border: 1px solid var(--o-line); border-radius: 6px; overflow: hidden; }
#oracle-panel .o-seg button {
  appearance: none; border: 0; background: var(--o-bg-raise); color: var(--o-dim);
  font: inherit; font-size: 11px; font-weight: 600; padding: 2px 9px; cursor: pointer;
}
#oracle-panel .o-seg button + button { border-left: 1px solid var(--o-line); }
#oracle-panel .o-seg button[aria-pressed=true] { background: var(--o-accent); color: #fff; }
#oracle-panel .o-stock-plot { display: grid; grid-template-columns: auto minmax(0, 1fr); gap: 6px; }
#oracle-panel .o-stock-y {
  display: flex; flex-direction: column; justify-content: space-between; height: 110px;
  font-size: 10px; color: var(--o-faint); text-align: right; font-variant-numeric: tabular-nums;
}
#oracle-panel .o-stock-area svg { display: block; width: 100%; height: 110px; border-bottom: 1px solid var(--o-line); }
#oracle-panel .o-stock-x { position: relative; height: 14px; font-size: 10px; color: var(--o-faint); }
#oracle-panel .o-stock-x span { position: absolute; top: 1px; transform: translateX(-50%); white-space: nowrap; }
#oracle-panel .o-stock-grid { stroke: var(--o-line); stroke-width: 1; vector-effect: non-scaling-stroke; }
#oracle-panel .o-stock-empty { fill: var(--o-bad-soft); fill-opacity: .5; }
#oracle-panel .o-stock-next { fill: var(--o-accent-soft); }
#oracle-panel .o-stock-fill { fill: var(--o-accent); fill-opacity: .14; }
#oracle-panel .o-stock-line { fill: none; stroke: var(--o-accent); stroke-width: 1.5; vector-effect: non-scaling-stroke; }
#oracle-panel .o-stock-now { stroke: var(--o-faint); stroke-width: 1; stroke-dasharray: 2 2; vector-effect: non-scaling-stroke; }
#oracle-panel .o-stock-stats { display: flex; flex-wrap: wrap; gap: 2px 14px; margin-top: 4px; font-size: 11px; color: var(--o-dim); }
#oracle-panel .o-stock-stats b { color: var(--o-text); font-variant-numeric: tabular-nums; }
#oracle-panel .o-stock-key { display: flex; flex-wrap: wrap; gap: 2px 12px; margin-top: 4px; font-size: 10px; color: var(--o-faint); }
#oracle-panel .o-stock-key i { display: inline-block; width: 10px; height: 8px; margin-right: 4px; border-radius: 2px; }
#oracle-panel .o-stock-key i.is-stock { background: var(--o-accent); opacity: .5; }
#oracle-panel .o-stock-key i.is-empty { background: var(--o-bad-soft); border: 1px solid var(--o-bad); }
#oracle-panel .o-stock-key i.is-next { background: var(--o-accent-soft); border: 1px solid var(--o-accent); }
#oracle-panel button.o-price {
  appearance: none; border: 0; background: none; padding: 0; margin: 0; font: inherit; color: inherit;
  cursor: pointer; text-align: inherit; text-decoration: underline dotted var(--o-faint);
  text-underline-offset: 3px;
}
#oracle-panel button.o-price:hover, #oracle-panel button.o-price[aria-expanded=true] { text-decoration-color: var(--o-accent); }
#oracle-panel .o-src {
  display: inline-block; margin-left: 4px; padding: 0 3px; border-radius: 4px; vertical-align: 1px;
  font: 700 9px/13px var(--o-mono); font-style: normal; letter-spacing: .02em;
  background: var(--o-accent-soft); color: var(--o-accent);
}
#oracle-panel .o-src svg { width: 9px; height: 9px; vertical-align: -1px; fill: none; stroke: currentColor; stroke-width: 2.6; }
#oracle-panel tr.o-pedit-row td { background: var(--o-bg-sunk); }
#oracle-panel .o-pedit {
  position: sticky; left: 0; max-width: calc(100cqw - 40px);
  display: flex; flex-wrap: wrap; align-items: center; gap: 6px 8px; padding: 4px 0;
}
#oracle-panel .o-pedit-q { flex: 1 1 auto; font-size: 12px; }
#oracle-panel .o-pedit-ctl { display: flex; align-items: center; gap: 6px; }
#oracle-panel .o-pedit-hint { flex-basis: 100%; display: flex; flex-wrap: wrap; align-items: baseline; gap: 2px 6px; font-size: 11px; color: var(--o-dim); }
#oracle-panel .o-pedit-hint button.o-link { display: inline; margin: 0; font-size: 11px; color: var(--o-accent); }
#oracle-panel .o-pedit-dot { color: var(--o-faint); }
#oracle-panel .o-pedit-err { flex-basis: 100%; font-size: 11px; color: var(--o-warn); }
#oracle-panel .o-pedit-err[hidden] { display: none; }
#oracle-panel button.o-price.is-saved { border-radius: 4px; animation: o-saved 1.4s ease-out; }
@keyframes o-saved { from { background: var(--o-accent-soft); } to { background: transparent; } }
#oracle-panel a.o-out { color: var(--o-accent); text-decoration: none; font-weight: 600; }
#oracle-panel a.o-out:hover { text-decoration: underline; }
#oracle-panel .o-group > h4 a.o-out { margin-left: 6px; text-transform: none; letter-spacing: 0; }
#oracle-panel .o-group > h4 .o-auto { margin-left: 8px; vertical-align: middle; text-transform: none; letter-spacing: 0; font-weight: 500; }
#oracle-panel .o-support a { color: var(--o-accent); text-decoration: none; font-weight: 600; }
#oracle-panel .o-support a:hover { text-decoration: underline; }

#oracle-panel.o-minimal .o-sub, #oracle-panel.o-minimal .o-where, #oracle-panel.o-minimal .o-col-mid,
#oracle-panel.o-minimal .o-col-extra, #oracle-panel.o-minimal .o-cap, #oracle-panel.o-minimal .o-rail,
#oracle-panel.o-minimal .o-note:not(.is-warn):not(.is-bad), #oracle-panel.o-minimal .o-row-help:not(.o-keep),
#oracle-panel.o-minimal .o-sect-hint, #oracle-panel.o-minimal tfoot,
#oracle-panel.o-minimal .o-spare { display: none; }
#oracle-panel.o-minimal .o-clock { font-size: 20px; }
#oracle-panel.o-minimal .o-meter { min-width: 56px; }
#oracle-panel.o-minimal .o-do { padding: 8px 10px; }
#oracle-panel.o-minimal td { padding: 5px 8px; }

@container oracle (max-width: 460px) {
  #oracle-panel .o-tabs .o-tab { flex: 1 1 auto; padding: 8px 4px; text-align: center; font-size: 12px; }
  #oracle-panel .o-clock { font-size: 22px; }
  #oracle-panel .o-meter { min-width: 66px; }
  #oracle-panel .o-acts button.o-btn { flex: 1 1 auto; }
  #oracle-panel .o-row.is-wrap { flex-wrap: wrap; }
  #oracle-panel .o-row.is-wrap .o-row-ctl { width: 100%; }
  #oracle-panel .o-row.is-wrap .o-row-ctl select { width: 100%; }
  #oracle-panel .o-buy-line { grid-template-columns: minmax(0,1fr) 60px 24px; }
}
@container oracle (max-width: 340px) {
  #oracle-panel .o-col-mid { display: none; }
  #oracle-panel .o-do { flex-direction: column; align-items: stretch; text-align: center; gap: 6px; }
}
@media (pointer: coarse) {
  #oracle-panel button.o-btn, #oracle-panel select, #oracle-panel input[type=text], #oracle-panel input[type=number],
  #oracle-panel input[type=password] { min-height: 34px; }
  #oracle-panel .o-tab { padding: 9px 12px; }
  #oracle-panel td, #oracle-panel th { padding: 9px 8px; }
  #oracle-panel table.o-set td { padding: 7px 8px; }
}
@media (prefers-reduced-motion: reduce) {
  #oracle-panel *, #oracle-panel *::before, #oracle-panel *::after { transition: none !important; animation: none !important; }
  #oracle-panel .o-spin { animation: o-rot 2s linear infinite !important; }
}

#oracle-panel button.o-news-pill {
  appearance: none; border: 0; cursor: pointer; font: inherit; font-size: 11px; font-weight: 700;
  padding: 2px 8px; border-radius: 999px; background: var(--o-accent); color: #fff;
}
#oracle-panel button.o-news {
  display: block; width: 100%; text-align: left; appearance: none; cursor: pointer;
  padding: 6px 10px; font: inherit; font-size: 12px; font-weight: 600;
  border: 0; border-bottom: 1px solid var(--o-line);
  background: var(--o-accent-soft); color: var(--o-accent);
}
#oracle-panel [hidden].o-news, #oracle-panel [hidden].o-news-pill { display: none; }
#oracle-panel .o-notice {
  margin: 0 0 12px; padding: 14px 16px 12px;
  background: var(--o-bg-raise); border: 1px solid var(--o-line);
  border-radius: var(--o-radius);
}
#oracle-panel .o-notice:last-child { margin-bottom: 0; }
#oracle-panel .o-notice h4 { margin: 0; font-size: 17px; font-weight: 700; line-height: 1.3; }
#oracle-panel .o-notice-when {
  font-size: 11px; color: var(--o-faint); margin: 4px 0 12px;
  padding-bottom: 10px; border-bottom: 1px solid var(--o-line);
}
#oracle-panel .o-notice-body { font-size: 14px; line-height: 1.65; max-width: 68ch; }
#oracle-panel .o-notice-body.is-clamped {
  max-height: 8.25em; overflow: hidden;
  -webkit-mask-image: linear-gradient(to bottom, #000 55%, transparent);
  mask-image: linear-gradient(to bottom, #000 55%, transparent);
}
#oracle-panel .o-notice > button.o-link { margin-top: 6px; font-size: 12px; font-weight: 600; }
#oracle-panel .o-notice-body p { margin: 0 0 12px; }
#oracle-panel .o-notice-body > :last-child { margin-bottom: 0; }
#oracle-panel .o-notice-body strong { color: inherit; font-weight: 700; }
#oracle-panel .o-notice-body a { color: var(--o-accent); }
#oracle-panel .o-notice-body ol {
  margin: 4px 0 14px; padding: 0; list-style: none; counter-reset: o-step;
}
#oracle-panel .o-notice-body li {
  position: relative; margin: 0 0 10px; padding: 10px 12px 10px 44px;
  background: var(--o-bg-sunk); border-radius: 8px;
  color: inherit; font: inherit; list-style: none; counter-increment: o-step;
}
#oracle-panel .o-notice-body li::before {
  content: counter(o-step);
  position: absolute; left: 12px; top: 10px;
  width: 22px; height: 22px; border-radius: 50%;
  background: var(--o-accent-soft); color: var(--o-accent);
  font-size: 12px; font-weight: 700; line-height: 22px; text-align: center;
}
#oracle-panel .o-new {
  font-size: 10px; font-weight: 700; padding: 0 6px; border-radius: 999px;
  background: var(--o-accent); color: #fff; vertical-align: 1px;
}

#oracle-assist {
  --oa-bg: #ffffff; --oa-tint: #f3f6f8; --oa-line: #dde3e9; --oa-text: #10161c; --oa-dim: #4a5763;
  --oa-accent: #0d9488; --oa-go: #047857; --oa-on: #ffffff; --oa-warn: #b45309; --oa-warn-bg: #fdf3e4;
  --oa-shade: rgba(16, 22, 28, 0.07); --oa-glow: rgba(4, 120, 87, 0.16); --oa-mark: var(--oa-accent);
  position: sticky; top: 0; z-index: 50;
  box-sizing: border-box; width: 100%; margin: 0 0 8px;
  padding: 10px 12px; border: 1px solid var(--oa-line); border-radius: 12px;
  background: var(--oa-bg); color: var(--oa-text);
  box-shadow: 0 1px 2px var(--oa-shade), 0 6px 16px var(--oa-shade);
  font: 13px/1.4 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
  transition: box-shadow 0.25s ease;
}
#oracle-assist.o-dark {
  --oa-bg: #171d24; --oa-tint: #1f2832; --oa-line: #2c3742; --oa-text: #e7edf3; --oa-dim: #b3c0cd;
  --oa-accent: #2dd4bf; --oa-go: #34d399; --oa-on: #06211d; --oa-warn: #fbbf24;
  --oa-warn-bg: rgba(251, 191, 36, 0.1); --oa-shade: rgba(0, 0, 0, 0.3); --oa-glow: rgba(52, 211, 153, 0.2);
}
#oracle-assist.is-ready {
  --oa-mark: var(--oa-go);
  box-shadow: 0 0 0 3px var(--oa-glow), 0 6px 16px var(--oa-shade);
}
#oracle-assist[hidden] { display: none; }
#oracle-assist * { box-sizing: border-box; }
#oracle-assist .oa-line { display: flex; gap: 10px; align-items: baseline; margin-bottom: 8px; min-width: 0; }
#oracle-assist .oa-brand {
  flex: none; font-weight: 700; font-size: 10.5px; letter-spacing: 0.08em; text-transform: uppercase;
  color: var(--oa-accent); white-space: nowrap;
}
#oracle-assist .oa-brand::before {
  content: ""; display: inline-block; width: 7px; height: 7px; margin-right: 6px; vertical-align: 1px;
  border-radius: 50%; background: var(--oa-mark);
}
#oracle-assist.is-watch .oa-brand::before { animation: oa-breathe 2s ease-in-out infinite; }
#oracle-assist .oa-note { min-width: 0; font-size: 12px; color: var(--oa-dim); }
#oracle-assist .oa-acts { display: flex; gap: 6px; align-items: stretch; }
#oracle-assist button.oa-skip, #oracle-assist button.oa-refresh {
  appearance: none; flex: none; min-height: 44px; padding: 0 14px; cursor: pointer;
  font: inherit; font-size: 12px; font-weight: 600; border-radius: 9px;
  border: 1px solid var(--oa-line); background: var(--oa-bg); color: var(--oa-dim);
  touch-action: manipulation; user-select: none;
  transition: background 0.15s ease, color 0.15s ease, border-color 0.15s ease;
}
#oracle-assist button.oa-skip:hover, #oracle-assist button.oa-refresh:hover {
  background: var(--oa-tint); color: var(--oa-text);
}
#oracle-assist button.oa-skip[hidden] { display: none; }
#oracle-assist button.oa-refresh {
  display: inline-flex; align-items: center; justify-content: center; width: 44px; padding: 0;
}
#oracle-assist button.oa-refresh svg { display: block; }
#oracle-assist button.oa-refresh.is-spin svg { animation: oa-spin 0.6s ease-out; }
#oracle-assist button.oa-go {
  appearance: none; display: block; flex: 1 1 auto; width: 100%; min-height: 44px; padding: 0 12px;
  cursor: pointer; font: inherit; font-size: 15px; font-weight: 700; letter-spacing: 0.01em;
  border-radius: 9px; border: 1px solid var(--oa-accent); color: var(--oa-on);
  background: linear-gradient(180deg, rgba(255, 255, 255, 0.16), rgba(255, 255, 255, 0)) var(--oa-accent);
  box-shadow: 0 1px 2px var(--oa-shade), inset 0 1px 0 rgba(255, 255, 255, 0.2);
  touch-action: manipulation; user-select: none;
  transition: filter 0.15s ease, transform 0.08s ease;
}
#oracle-assist button.oa-go:not(:disabled):hover { filter: brightness(1.07); }
#oracle-assist button.oa-go:not(:disabled):active { transform: translateY(1px); }
#oracle-assist button.oa-go:disabled {
  cursor: default; background: var(--oa-tint); color: var(--oa-dim); border-color: var(--oa-line);
  box-shadow: none;
}
#oracle-assist.is-ready button.oa-go {
  background: linear-gradient(180deg, rgba(255, 255, 255, 0.16), rgba(255, 255, 255, 0)) var(--oa-go);
  border-color: var(--oa-go); animation: oa-pulse 1.2s ease-in-out 3;
}
#oracle-assist button:focus-visible { outline: 2px solid var(--oa-accent); outline-offset: 2px; }
#oracle-assist .oa-msg {
  margin-top: 8px; padding: 6px 10px; border-radius: 8px;
  font-size: 12px; color: var(--oa-dim); background: var(--oa-tint);
}
#oracle-assist .oa-msg:empty { display: none; }
#oracle-assist .oa-msg.is-warn { color: var(--oa-warn); background: var(--oa-warn-bg); }
@keyframes oa-pulse { 50% { filter: brightness(1.25); } }
@keyframes oa-breathe { 50% { opacity: 0.35; } }
@keyframes oa-spin { to { transform: rotate(360deg); } }
@media (prefers-reduced-motion: reduce) {
  #oracle-assist button.oa-go, #oracle-assist .oa-brand::before,
  #oracle-assist button.oa-refresh svg { animation: none !important; }
}

#oracle-panel .o-hist-top {
  display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap;
  margin-bottom: 10px;
}
#oracle-panel .o-hist-dim { font-size: 11px; color: var(--o-faint); white-space: nowrap; }
#oracle-panel .o-hist-tiles {
  display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 8px; margin-bottom: 10px;
}
#oracle-panel .o-hist-tile {
  display: flex; flex-direction: column; gap: 2px; min-width: 0;
  padding: 9px 10px; border: 1px solid var(--o-line); border-radius: var(--o-radius);
  background: var(--o-bg-sunk);
}
#oracle-panel .o-hist-big {
  font-size: 19px; font-weight: 700; line-height: 1.15; letter-spacing: -.01em;
  font-variant-numeric: tabular-nums; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
}
#oracle-panel .o-hist-sub { font-size: 10px; color: var(--o-dim); }
#oracle-panel .o-hist-sub.is-go { color: var(--o-go); font-weight: 600; }
#oracle-panel .o-hist-sub.is-bad { color: var(--o-bad); font-weight: 600; }
#oracle-panel .o-hist-card {
  border: 1px solid var(--o-line); border-radius: var(--o-radius); padding: 10px; margin-bottom: 10px;
}
#oracle-panel .o-hist-head {
  display: flex; align-items: baseline; justify-content: space-between; gap: 8px; margin-bottom: 8px;
}
#oracle-panel .o-hist-head h4 {
  margin: 0; font-size: 11px; font-weight: 700; text-transform: uppercase; letter-spacing: .06em;
  color: var(--o-dim);
}
#oracle-panel .o-hist-readout {
  display: flex; align-items: baseline; gap: 8px; min-height: 18px; margin-bottom: 6px;
  font-variant-numeric: tabular-nums;
}
#oracle-panel .o-hist-readout span:not(.o-hist-dim) { font-weight: 700; color: var(--o-accent); }
#oracle-panel .o-hist-plot { position: relative; height: 120px; }
#oracle-panel .o-hist-plot svg { display: block; width: 100%; height: 100%; overflow: visible; }
#oracle-panel .o-hist-plot rect { fill: var(--o-accent); opacity: .7; transition: opacity .12s; }
#oracle-panel .o-hist-plot rect.is-neg { fill: var(--o-bad); }
#oracle-panel .o-hist-plot rect.is-on { opacity: 1; }
#oracle-panel .o-hist-plot rect.o-hist-hit { fill: transparent; opacity: 1; cursor: pointer; }
#oracle-panel .o-hist-grid { stroke: var(--o-line); stroke-dasharray: 3 3; vector-effect: non-scaling-stroke; }
#oracle-panel .o-hist-zero { stroke: var(--o-line); vector-effect: non-scaling-stroke; }
#oracle-panel .o-hist-max {
  position: absolute; top: 2px; left: 0; font-size: 10px; color: var(--o-faint);
  background: var(--o-bg); padding-right: 4px; pointer-events: none;
}
#oracle-panel .o-hist-axis {
  display: flex; justify-content: space-between; gap: 6px; margin-top: 4px;
  font-size: 10px; color: var(--o-faint);
}
#oracle-panel .o-hist-row {
  display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 2px 10px; padding: 6px 0;
  border-bottom: 1px solid var(--o-line);
}
#oracle-panel .o-hist-row:last-child { border-bottom: 0; padding-bottom: 0; }
#oracle-panel .o-hist-name { min-width: 0; overflow: hidden; text-overflow: ellipsis; }
#oracle-panel .o-hist-name .o-flag { width: 15px; height: 10px; margin-right: 5px; vertical-align: -1px; }
#oracle-panel .o-hist-val { font-variant-numeric: tabular-nums; text-align: right; white-space: nowrap; }
#oracle-panel .o-hist-val.is-bad { color: var(--o-bad); }
#oracle-panel .o-hist-track {
  grid-column: 1 / -1; height: 4px; border-radius: 2px; background: var(--o-bg-sunk); overflow: hidden;
}
#oracle-panel .o-hist-track i { display: block; height: 100%; border-radius: 2px; background: var(--o-accent); }
#oracle-panel .o-hist-track i.is-neg { background: var(--o-bad); }
#oracle-panel .o-hist-run {
  display: grid; grid-template-columns: 92px minmax(0, 1fr) auto; gap: 8px; align-items: baseline;
  padding: 7px 0; border-bottom: 1px solid var(--o-line);
}
#oracle-panel .o-hist-run:last-of-type { border-bottom: 0; }
#oracle-panel .o-hist-run.is-missed .o-hist-val, #oracle-panel .o-hist-run.is-unconfirmed .o-hist-val { color: var(--o-faint); }
#oracle-panel .o-hist-run.is-unconfirmed .o-sub { color: var(--o-warn); }
#oracle-panel .o-hist-when { font-size: 11px; color: var(--o-dim); white-space: nowrap; }
#oracle-panel .o-summary .o-hist-head { align-items: center; }
#oracle-panel .o-summary .o-note { margin: 8px 0 0; }
#oracle-panel button.o-hist-more { margin-top: 6px; font-size: 12px; font-weight: 600; }
#oracle-panel .o-hist-foot { padding: 0 2px 4px; }
#oracle-panel .o-hist-foot .o-note { margin: 0 0 6px; }
#oracle-panel .o-hist-foot button.o-link { font-size: 11px; color: var(--o-dim); }
#oracle-panel .o-hist-confirm {
  display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap;
  padding: 8px 10px; border: 1px solid var(--o-bad); border-radius: var(--o-radius);
  background: var(--o-bad-soft); font-size: 12px;
}
#oracle-panel .o-hist-confirm .o-acts { margin: 0; }
#oracle-panel button.o-btn.is-danger { background: var(--o-bad); border-color: var(--o-bad); color: #fff; }
#oracle-panel button.o-btn.is-danger:hover { filter: brightness(1.08); color: #fff; }
#oracle-panel.o-minimal .o-hist-sub, #oracle-panel.o-minimal .o-hist-foot .o-note { display: none; }
@container oracle (max-width: 460px) {
  #oracle-panel .o-hist-tiles { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  #oracle-panel .o-hist-run { grid-template-columns: 74px minmax(0, 1fr) auto; }
}

#travel-root.tt-clean-flight [class*="viewport___"], #travel-root.tt-travel-table-hide-plane [class*="viewport___"],
:root:has(#pda-remove-plane) #travel-root [class*="viewport___"] { height: auto; }

.oracle-travel-check {
  --ot-accent: #0d9488; --ot-on: #ffffff; --ot-tint: rgba(13, 148, 136, 0.1);
  --ot-warn: #b45309; --ot-warn-tint: rgba(217, 119, 6, 0.13);
  display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px 14px;
  box-sizing: border-box; margin: 8px 0 0; padding: 10px; border-radius: 5px;
  background: linear-gradient(var(--ot-tint), var(--ot-tint)), var(--travel-depart-panel-bg, #f2f2f2);
  box-shadow: 0 1px 0 0 var(--travel-panel-highlight-border-color, transparent);
  font: 12px/15px Arial, sans-serif;
}
body.dark-mode .oracle-travel-check {
  --ot-accent: #2dd4bf; --ot-on: #06211d; --ot-tint: rgba(45, 212, 191, 0.08);
  --ot-warn: #fbbf24; --ot-warn-tint: rgba(251, 191, 36, 0.09);
  background: linear-gradient(var(--ot-tint), var(--ot-tint)), var(--travel-depart-panel-bg, #333);
}
.oracle-travel-check.is-warn { --ot-accent: var(--ot-warn); --ot-tint: var(--ot-warn-tint); }
.oracle-travel-check > div { flex: 1 1 240px; }
.oracle-travel-check p { margin: 0; }
.oracle-travel-check p + p { margin-top: 2px; }
.oracle-travel-check button {
  appearance: none; flex: none; height: 26px; padding: 0 12px; cursor: pointer;
  font: 700 11px/24px Arial, sans-serif; white-space: nowrap; border-radius: 4px;
  border: 1px solid var(--ot-accent); background: var(--ot-accent); color: var(--ot-on);
  touch-action: manipulation;
}
.oracle-travel-check button:hover { filter: brightness(1.07); }
.oracle-travel-check button:focus-visible { outline: 2px solid var(--ot-accent); outline-offset: 2px; }
`;

  function install() {
    if (Env.caps.style) { try { GM_addStyle(CSS); return; } catch {} }
    const tag = document.createElement("style");
    tag.textContent = CSS;
    (document.head || document.documentElement).appendChild(tag);
  }

  return { install, CSS };
})();

const Flags = (() => {
  "use strict";

  const rect = (x, y, w, h, fill) => `<rect x="${x}" y="${y}" width="${w}" height="${h}" fill="${fill}"/>`;

  function star(cx, cy, r, turn = 0) {
    const pts = [];
    for (let i = 0; i < 10; i++) {
      const a = turn + (i * Math.PI) / 5 - Math.PI / 2;
      const d = i % 2 ? r * 0.382 : r;
      pts.push((cx + d * Math.cos(a)).toFixed(2) + "," + (cy + d * Math.sin(a)).toFixed(2));
    }
    return `<polygon points="${pts.join(" ")}" fill="#FFDE00"/>`;
  }

  function unionJack(x, y, w, h) {
    const diag = "M0,0L60,30M60,0L0,30";
    const cross = "M30,0V30M0,15H60";
    return `<svg x="${x}" y="${y}" width="${w}" height="${h}" viewBox="0 0 60 30" preserveAspectRatio="none">`
      + rect(0, 0, 60, 30, "#012169")
      + `<path d="${diag}" stroke="#fff" stroke-width="6"/>`
      + `<path d="${diag}" stroke="#C8102E" stroke-width="2"/>`
      + `<path d="${cross}" stroke="#fff" stroke-width="10"/>`
      + `<path d="${cross}" stroke="#C8102E" stroke-width="6"/></svg>`;
  }

  const MAPLE = "M15,3.2L16.1,5.4L17.4,4.8L17,8.6L18.9,6.8L19.5,8.1L21.2,7.8L20.6,9.9L21.4,10.4"
    + "L18.2,13L18.6,14.2L15.4,13.8L15.35,17H14.65L14.6,13.8L11.4,14.2L11.8,13L8.6,10.4"
    + "L9.4,9.9L8.8,7.8L10.5,8.1L11.1,6.8L13,8.6L12.6,4.8L13.9,5.4Z";

  const ART = {
    mex: rect(0, 0, 10, 20, "#006847") + rect(10, 0, 10, 20, "#fff") + rect(20, 0, 10, 20, "#CE1126")
      + `<circle cx="15" cy="10" r="2.9" fill="none" stroke="#4E7D2E" stroke-width=".7"/>`
      + `<ellipse cx="15" cy="9.6" rx="1.5" ry="1.9" fill="#8A5A2B"/>`,
    cay: rect(0, 0, 30, 20, "#012169") + unionJack(0, 0, 15, 10)
      + `<ellipse cx="22.5" cy="6" rx="1.5" ry=".8" fill="#3A9B5C"/>`
      + `<path d="M20,7.2H25V11.2Q25,14.4 22.5,15.6Q20,14.4 20,11.2Z" fill="#fff"/>`
      + rect(20, 7.2, 5, 2, "#C8102E")
      + `<path d="M20.4,11.3Q21.45,10.6 22.5,11.3T24.6,11.3M20.6,13Q21.55,12.3 22.5,13T24.4,13" `
      + `fill="none" stroke="#012169" stroke-width=".55"/>`,
    can: rect(0, 0, 30, 20, "#fff") + rect(0, 0, 7.5, 20, "#D52B1E") + rect(22.5, 0, 7.5, 20, "#D52B1E")
      + `<path d="${MAPLE}" fill="#D52B1E"/>`,
    haw: [0, 1, 2, 3, 4, 5, 6, 7].map((i) => rect(0, i * 2.5, 30, 2.5, ["#fff", "#C8102E", "#012169"][i % 3])).join("")
      + unionJack(0, 0, 15, 10),
    uni: unionJack(0, 0, 30, 20),
    arg: rect(0, 0, 30, 20, "#74ACDF") + rect(0, 6.67, 30, 6.66, "#fff")
      + `<circle cx="15" cy="10" r="2.5" fill="none" stroke="#F6B40E" stroke-width="1.1" stroke-dasharray=".55 .43"/>`
      + `<circle cx="15" cy="10" r="1.5" fill="#F6B40E" stroke="#85340A" stroke-width=".25"/>`,
    swi: rect(0, 0, 30, 20, "#DA291C") + rect(13.125, 3.75, 3.75, 12.5, "#fff") + rect(8.75, 8.125, 12.5, 3.75, "#fff"),
    jap: rect(0, 0, 30, 20, "#fff") + `<circle cx="15" cy="10" r="6" fill="#BC002D"/>`,
    chi: rect(0, 0, 30, 20, "#EE1C25") + star(5, 5, 3)
      + star(10, 2, 1, 0.9) + star(12, 4, 1, 1.4) + star(12, 7, 1, 2.1) + star(10, 9, 1, 2.6),
    uae: rect(0, 0, 30, 6.67, "#00732F") + rect(0, 6.67, 30, 6.66, "#fff") + rect(0, 13.33, 30, 6.67, "#000")
      + rect(0, 0, 7.5, 20, "#FF0000"),
    sou: rect(0, 0, 30, 10, "#E03C31") + rect(0, 10, 30, 10, "#001489")
      + `<path d="M0,0L11,10L0,20M11,10H30" fill="none" stroke="#fff" stroke-width="6.67"/>`
      + `<path d="M0,0L11,10L0,20M11,10H30" fill="none" stroke="#007749" stroke-width="4"/>`
      + `<polygon points="0,2.7 8.02,10 0,17.3" fill="#FFB612"/>`
      + `<polygon points="0,4.5 6.05,10 0,15.5" fill="#000"/>`,
  };

  function flag(code) {
    const art = ART[code];
    if (!art) return "";
    return `<svg class="o-flag" viewBox="0 0 30 20" aria-hidden="true" focusable="false">${art}`
      + `<rect x=".25" y=".25" width="29.5" height="19.5" rx="1.5" fill="none" stroke="rgba(0,0,0,.2)" stroke-width=".5"/></svg>`;
  }

  function place(code) {
    const c = Data.COUNTRIES[code];
    return c ? flag(code) + Fmt.esc(c.name) : Fmt.esc(String(code || "").toUpperCase());
  }

  return { flag, place };
})();

const Fmt = (() => {
  "use strict";

  function esc(s) {
    const d = document.createElement("div");
    d.textContent = s === null || s === undefined ? "" : String(s);
    return d.innerHTML.replace(/"/g, "&quot;").replace(/'/g, "&#39;");
  }

  function clock(ms) {
    if (!ms) return "—";
    const d = new Date(ms);
    if (isNaN(d)) return "—";
    return d.toLocaleTimeString([], {
      hour: "2-digit", minute: "2-digit",
      hour12: !Settings.get("clock_24h"),
    });
  }

  function countdown(ms) {
    if (!isFinite(ms)) return "—";
    const s = Math.max(0, Math.round(ms / 1000));
    if (s < 600) return Math.floor(s / 60) + ":" + String(s % 60).padStart(2, "0");
    const m = Math.round(s / 60);
    if (m < 60) return m + "m";
    return Math.floor(m / 60) + "h " + (m % 60) + "m";
  }

  function ago(ms) {
    const s = Math.round(ms / 1000);
    if (!isFinite(s)) return "";
    if (s < 10) return "just now";
    if (s < 90) return s + "s ago";
    const m = Math.round(s / 60);
    if (m < 60) return m + "m ago";
    return Math.floor(m / 60) + "h " + (m % 60) + "m ago";
  }

  function duration(ms) {
    if (!isFinite(ms)) return "—";
    const m = Math.round(ms / 60_000);
    if (m < 60) return m + " min";
    const h = Math.floor(m / 60);
    return h + "h" + (m % 60 ? " " + (m % 60) + "m" : "");
  }

  function money(n) {
    if (n === null || n === undefined || !isFinite(n)) return "—";
    const v = Math.round(n);
    const abs = Math.abs(v);
    if (abs >= 1e9) return "$" + (v / 1e9).toFixed(2).replace(/\.?0+$/, "") + "b";
    if (abs >= 1e6) return "$" + (v / 1e6).toFixed(2).replace(/\.?0+$/, "") + "m";
    if (abs >= 1e4) return "$" + Math.round(v / 1e3) + "k";
    return "$" + v.toLocaleString();
  }

  function price(n) {
    if (n === null || n === undefined || !isFinite(n)) return "—";
    return "$" + Math.round(n).toLocaleString();
  }

  function count(n) {
    return n === null || n === undefined ? "—" : Number(n).toLocaleString();
  }

  function pct(n) {
    if (n === null || n === undefined || !isFinite(n)) return "—";
    return Math.round(n * 100) + "%";
  }

  function plural(n, one, many) {
    return n + " " + (n === 1 ? one : (many || one + "s"));
  }

  function board(departAt) {
    const ms = departAt - Date.now();
    const at = `<span class="o-sub">${esc(clock(departAt))}</span>`;
    if (ms <= 60_000 && ms > -10 * 60_000) return '<span class="go">now</span>' + at;
    if (ms <= 0) return '<span class="muted">gone</span>' + at;
    return `<span class="clock">${esc(clock(departAt))}</span>`
         + `<span class="o-sub" data-live="in" data-to="${departAt}">in ${esc(countdown(ms))}</span>`;
  }

  const STALE_SHELF_MS = 4 * 60_000;

  function stale(seenAt) {
    return !!seenAt && Date.now() - seenAt > STALE_SHELF_MS;
  }

  function restock(at, qty, seenAt, until) {
    if (!at) {
      return qty > 0
        ? '<span class="muted">in stock</span>'
        : '<span class="muted" title="No recorded restock yet.">not seen yet</span>';
    }
    const ms = at - Date.now();
    const range = until && until > at ? esc(clock(at)) + "–" + esc(clock(until)) : esc(clock(at));
    if (ms <= 0 && until && until > Date.now() && !stale(seenAt)) {
      return `<span class="clock">${range}</span>`
           + `<span class="o-sub${qty > 0 ? "" : " warn"}">${qty > 0 ? "in stock" : "due now"}</span>`;
    }
    if (ms <= 0) {
      if (stale(seenAt)) {
        return `<span class="muted" title="Estimated restock passed. Recent shelf data unavailable.">${esc(clock(at))}</span>`
             + '<span class="o-sub">was due</span>';
      }
      return qty > 0
        ? `<span class="muted">${esc(clock(at))}</span>`
          + '<span class="o-sub">estimate expired</span>'
        : '<span class="warn">due now</span>'
          + `<span class="o-sub">${esc(clock(at))}</span>`;
    }
    return `<span class="clock">${range}</span>`
         + `<span class="o-sub" data-live="in" data-to="${at}"`
         + `${until && until > at ? ` data-until="${until}"` : ""}`
         + `${qty > 0 ? ' data-stocked="1"' : ''}`
         + `${seenAt ? ` data-seen="${seenAt}"` : ""}>in ${esc(countdown(ms))}</span>`;
  }

  function tickLive(el) {
    const now = Date.now();
    for (const node of el.querySelectorAll('[data-live="countdown"]')) {
      const to = Number(node.dataset.to);
      if (to) node.textContent = countdown(to - now);
    }
    for (const node of el.querySelectorAll('[data-live="in"]')) {
      const to = Number(node.dataset.to);
      if (!to) continue;
      if (to > now) node.textContent = "in " + countdown(to - now);
      else if (stale(Number(node.dataset.seen))) node.textContent = "was due";
      else if (Number(node.dataset.until) > now) node.textContent = node.dataset.stocked ? "in stock" : "due now";
      else node.textContent = node.dataset.stocked ? "estimate expired" : "due now";
    }
  }

  function hitPct(h) {
    return Math.round((Number(h) || 0) * 100);
  }

  function bestLanding(reason) {
    return `<span class="clock">${esc(clock(Date.parse(reason.best_at)))}</span>`
      + `<span class="o-sub">${esc(hitPct(reason.best_hit))}% confidence · `
      + `<span class="warn">below target</span></span>`;
  }

  const DISCORD_URL = "https://discord.gg/uCkYscEJzr";
  const discord = () =>
    `<a class="o-out" href="${DISCORD_URL}" target="_blank" rel="noopener">Discord</a>`;
  const linkDiscord = (html) => html.replace(/\bon Discord\b/, "on " + discord());

  function parseMoney(text) {
    const m = String(text).replace(/[\s,$]/g, "").match(/^(\d+(?:\.\d+)?)([kmb])?$/i);
    if (!m) return NaN;
    const mult = { k: 1e3, m: 1e6, b: 1e9 }[(m[2] || "").toLowerCase()] || 1;
    return Math.round(Number(m[1]) * mult);
  }

  function moneyInput(input) {
    input.addEventListener("input", () => {
      const raw = input.value;
      if (!/^[\d,]*$/.test(raw)) return;
      const digits = raw.replace(/,/g, "");
      const before = raw.slice(0, input.selectionStart).replace(/,/g, "").length;
      const shown = digits ? Number(digits).toLocaleString("en-US") : "";
      if (shown === raw) return;
      input.value = shown;
      let at = 0;
      for (let seen = 0; at < shown.length && seen < before; at++) if (shown[at] !== ",") seen++;
      input.setSelectionRange(at, at);
    });
  }

  return { discord, linkDiscord, esc, clock, countdown, ago, duration, money, price, count, pct, hitPct, bestLanding,
           plural, board, restock, tickLive, parseMoney, moneyInput, STALE_SHELF_MS };
})();

const Tracking = (() => {
  "use strict";

  const TIMES_KEY = "tracking_times";
  const CHECKED_KEY = "tracking_checked";
  const RING_EARLY_MS = 60_000;
  const RING_LATE_MS = 10 * 60_000;
  const REFRESH_MS = 5 * 60_000;
  const RETRY_MS = 2 * 60_000;
  const RINGS = !Env.suspendable;

  const keyOf = (code, id) => code + ":" + id;
  const members = () => Settings.get("tracking");
  const times = () => Env.read(TIMES_KEY, null) || {};
  const checked = () => Env.read(CHECKED_KEY, null) || {};

  function list() {
    const known = times();
    return members().map((t) => {
      const key = keyOf(t.code, t.id);
      return Object.assign({ key, at: null, rang: null, cost: null, type: null }, known[key], t);
    }).sort((a, b) => (a.at || Infinity) - (b.at || Infinity) || a.name.localeCompare(b.name));
  }

  function has(code, id) {
    return members().some((t) => t.code === code && t.id === Number(id));
  }

  function toggle(code, id, name, at, cost) {
    if (has(code, id)) {
      stop(keyOf(code, id));
      return;
    }
    const store = times();
    store[keyOf(code, id)] = { at: at || null, rang: null, cost: cost || null, type: null };
    Env.write(TIMES_KEY, store);
    Settings.set("tracking", members().concat([{ code, id: Number(id), name: String(name).slice(0, 64) }]));
  }

  function stop(key) {
    const store = times();
    delete store[key];
    Env.write(TIMES_KEY, store);
    Settings.set("tracking", members().filter((t) => keyOf(t.code, t.id) !== key));
  }

  function remember(key, change) {
    const store = times();
    const t = Object.assign({ at: null, rang: null, cost: null, type: null }, store[key]);
    if (Object.entries(change).every(([k, v]) => t[k] === v)) return false;
    store[key] = Object.assign(t, change);
    Env.write(TIMES_KEY, store);
    return true;
  }

  function note(code, id, at, cost) {
    if (!has(code, id)) return false;
    return remember(keyOf(code, id), cost > 0 ? { at: at || null, cost } : { at: at || null });
  }

  function boardAt(f, reason, code) {
    if (f && f.depart_at) return Date.parse(f.depart_at);
    const flightMin = Data.flightMinutes(code, Settings.get("travel_type"));
    return flightMin !== null && reason && reason.best_at
      ? Date.parse(reason.best_at) - flightMin * 60_000
      : null;
  }

  function bag(t) {
    return Settings.get("capacity") + (t.type && t.type === Settings.get("extra_type")
      ? Settings.get("extra_slots") : 0);
  }

  const take = (t) => bag(t) * (t.cost || 0);

  function runFor(code) {
    const mine = list().filter((t) => t.code === code && t.cost > 0);
    const next = mine.find((t) => t.at && t.at > Date.now() - RING_LATE_MS) || mine[0];
    if (!next) return null;
    return { units: bag(next), name: next.name, cost: take(next) };
  }

  async function refresh(code) {
    Env.write(CHECKED_KEY, Object.assign(checked(), { [code]: Date.now() }));
    let changed = false;
    try {
      const [shop, batch] = await Promise.all([
        Oracle.shop(code),
        Oracle.forecasts(code, { travel: Settings.get("travel_type") }),
      ]);
      const items = new Map((shop.items || []).map((i) => [i.item_id, i]));
      for (const t of list().filter((x) => x.code === code)) {
        const item = items.get(t.id);
        if (note(code, t.id, boardAt((batch.forecasts || {})[String(t.id)],
                                     (batch.reasons || {})[String(t.id)], code), item && item.cost)) changed = true;
        if (item && item.type && remember(t.key, { type: item.type })) changed = true;
      }
    } catch (err) {
      Env.log.warn("tracking refresh failed", err.message);
    }
    if (changed) Panel.refresh("plan");
  }

  function refreshDue() {
    if (!Env.visible() || !Oracle.haveToken()) return;
    const now = Date.now();
    const last = checked();
    const wait = {};
    for (const t of list()) {
      const gap = !t.at || t.at < now ? RETRY_MS : REFRESH_MS;
      wait[t.code] = Math.min(wait[t.code] || Infinity, gap);
    }
    for (const [code, gap] of Object.entries(wait)) {
      if (now - (last[code] || 0) > gap) refresh(code);
    }
  }

  function ring() {
    if (!Tracker.polling()) return;
    const now = Date.now();
    for (const t of list()) {
      if (t.rang && t.at && t.at - now > RING_EARLY_MS && t.at - t.rang > RING_LATE_MS) {
        remember(t.key, { rang: null });
      }
    }
    const due = list().filter((t) => t.at && !t.rang && t.at - now <= RING_EARLY_MS);
    if (!due.length) return;
    for (const t of due) remember(t.key, { rang: t.at });
    for (const t of due) {
      if (now - t.at > RING_LATE_MS) continue;
      const text = "Time to leave for " + t.name + " in " + Data.name(t.code) + ".";
      Assist.beep();
      Env.toast("Time to leave", text, () => {
        try { window.focus(); } catch {}
        Page.goTo(t.code);
      });
      Panel.flash(text, "go", "shops");
      Env.log.event("tracking: " + text);
    }
    Panel.refresh("plan");
  }

  function start() {
    if (RINGS) setInterval(ring, 5_000);
    setInterval(refreshDue, 30_000);
    refreshDue();
  }

  return { list, has, toggle, stop, note, boardAt, runFor, take, start };
})();

const Panel = (() => {
  "use strict";

  const CARET = '<svg class="o-caret" viewBox="0 0 256 256" aria-hidden="true">'
    + '<path d="M213.66,101.66l-80,80a8,8,0,0,1-11.32,0l-80-80A8,8,0,0,1,48,88H208a8,8,0,0,1,5.66,13.66Z"/></svg>';
  const ICON_REFRESH = '<svg class="o-ic" viewBox="0 0 24 24" aria-hidden="true">'
    + '<path d="M17.65 6.35A8 8 0 1 0 19.73 14h-2.08A6 6 0 1 1 12 6a5.98 5.98 0 0 1 4.24 1.76L13 11h7V4l-2.35 2.35z"/></svg>';

  const views = [];
  let root = null;
  let headLine = null;
  let headDot = null;
  let tabsEl = null;
  let bodyEl = null;
  let current = null;
  let secondTimer = null;
  const fetchedAt = {};

  function register(view) { views.push(view); }

  function build() {
    root = document.createElement("div");
    root.id = Page.PANEL_ID;
    root.innerHTML = `
      <div class="o-head" role="button" tabindex="0" aria-expanded="true">
        <span class="o-brand"><span class="o-dot"></span>Torn Oracle: Travel</span>
        <span class="o-head-line"></span>
        <span class="o-head-acts">
          <button type="button" class="o-news-pill" data-act="news" hidden></button>
          <button type="button" class="o-icon" data-act="refresh"
                  title="Refresh data">${ICON_REFRESH}</button>
        </span>
        ${CARET}
      </div>
      <div class="o-body">
        <div class="o-update" hidden>Your Torn Oracle script is out of date. <a
          href="https://greasyfork.org/en/scripts/590310-torn-oracle-travel"
          target="_blank" rel="noopener">Update it from Greasyfork</a>.</div>
        <button type="button" class="o-news" data-act="news" hidden></button>
        <div class="o-tabs" role="tablist"></div>
        <div class="o-panes"></div>
        <div class="o-foot">
          <div class="o-support">Torn Oracle: Travel is free to use. If you find it helpful,
            you can send a donation to <a href="https://www.torn.com/profiles.php?XID=3762157"
            target="_blank" rel="noopener">Ruinbringer [3762157]</a>.</div>
        </div>
      </div>`;

    headLine = root.querySelector(".o-head-line");
    headDot = root.querySelector(".o-dot");
    tabsEl = root.querySelector(".o-tabs");
    bodyEl = root.querySelector(".o-panes");

    const head = root.querySelector(".o-head");
    head.addEventListener("click", (ev) => {
      if (ev.target.closest("[data-act]")) return;
      toggle();
    });
    head.addEventListener("keydown", (ev) => {
      if (ev.key === "Enter" || ev.key === " ") { ev.preventDefault(); toggle(); }
    });
    root.querySelector('[data-act="refresh"]').addEventListener("click", (ev) => {
      ev.stopPropagation();
      Tracker.poke();
      fetchData(true);
      renderCurrent();
    });

    for (const btn of root.querySelectorAll('[data-act="news"]')) {
      btn.addEventListener("click", (ev) => {
        ev.stopPropagation();
        if (root.classList.contains("o-collapsed")) toggle();
        show("news");
      });
    }

    for (const view of views) {
      const tab = document.createElement("button");
      tab.type = "button";
      tab.className = "o-tab";
      tab.dataset.view = view.id;
      tab.setAttribute("role", "tab");
      tab.innerHTML = `<span class="o-tab-label">${Fmt.esc(view.label)}</span>`
                    + `<span class="o-pip" hidden></span>`;
      tab.addEventListener("click", () => show(view.id));
      tabsEl.appendChild(tab);

      const pane = document.createElement("div");
      pane.className = "o-pane";
      pane.dataset.view = view.id;
      pane.innerHTML = '<div class="o-flash-slot"></div><div class="o-view"></div>';
      bodyEl.appendChild(pane);
    }

    wireTips(root);
    if (Oracle.updateDue()) showUpdate();
    paintNews();
    applyCollapsed(Settings.get("collapsed"));
    applyTheme();
    show(Settings.get("tab") || views[0].id);
    return root;
  }

  function paintNews() {
    if (!root) return;
    const unread = News.unread();
    const pill = root.querySelector(".o-news-pill");
    const banner = root.querySelector(".o-news");
    pill.hidden = banner.hidden = unread.length === 0;
    if (!unread.length) return;
    pill.textContent = unread.length + " new";
    banner.textContent = "New: " + unread[0].title
      + (unread.length > 1 ? " (+" + (unread.length - 1) + " more)" : "");
  }

  function showUpdate() {
    if (root) root.querySelector(".o-update").hidden = false;
  }

  function applyTheme() {
    if (!root) return;
    root.classList.toggle("o-dark", Page.darkMode());
    root.classList.toggle("o-minimal", Settings.get("minimal") === true);
  }

  let tipEl = null;
  let tipFor = null;

  function hideTip() {
    tipFor = null;
    if (tipEl) tipEl.hidden = true;
  }

  function showTip(anchor, host) {
    if (!tipEl) {
      tipEl = document.createElement("div");
      tipEl.id = "oracle-tip";
      tipEl.setAttribute("role", "tooltip");
      document.body.appendChild(tipEl);
    }
    tipEl.classList.toggle("o-dark", host.classList.contains("o-dark"));
    tipFor = anchor;
    tipEl.textContent = anchor.dataset.tip;
    tipEl.hidden = false;
    const r = anchor.getBoundingClientRect();
    const w = tipEl.offsetWidth;
    const h = tipEl.offsetHeight;
    const left = Math.max(4, Math.min(r.left + r.width / 2 - w / 2, window.innerWidth - w - 4));
    const top = r.top - h - 6 >= 0 ? r.top - h - 6 : r.bottom + 6;
    tipEl.style.left = left + "px";
    tipEl.style.top = top + "px";
  }

  function adoptTitles(node) {
    if (node.nodeType !== 1) return;
    const found = node.querySelectorAll("[title]");
    for (const el of node.hasAttribute("title") ? [node, ...found] : found) {
      el.dataset.tip = el.getAttribute("title");
      if (!el.hasAttribute("aria-label") && !el.textContent.trim()) {
        el.setAttribute("aria-label", el.dataset.tip);
      }
      el.removeAttribute("title");
    }
  }

  let scrollHides = false;

  function wireTips(host) {
    adoptTitles(host);
    new MutationObserver((records) => {
      for (const r of records) {
        if (r.type === "attributes") adoptTitles(r.target);
        else for (const n of r.addedNodes) adoptTitles(n);
      }
    }).observe(host, { subtree: true, childList: true, attributes: true, attributeFilter: ["title"] });
    host.addEventListener("pointerover", (ev) => {
      if (ev.pointerType !== "mouse") return;
      const el = ev.target.closest && ev.target.closest("[data-tip]");
      if (!el || !host.contains(el)) { if (tipFor) hideTip(); return; }
      if (el !== tipFor) showTip(el, host);
    });
    host.addEventListener("pointerout", (ev) => {
      if (tipFor && !tipFor.contains(ev.relatedTarget)) hideTip();
    });
    host.addEventListener("pointerdown", hideTip);
    if (scrollHides) return;
    scrollHides = true;
    window.addEventListener("scroll", hideTip, { passive: true, capture: true });
  }

  const FLASH_MS = 4000;
  const flashes = {};

  function flash(text, tone, viewId) {
    const id = viewId || (current && current.id);
    if (!id) return;
    if (!text) delete flashes[id];
    else flashes[id] = { text, tone: tone || "", until: tone ? 0 : Date.now() + FLASH_MS };
    paintFlash(id);
  }

  function paintFlash(id) {
    const pane = bodyEl && bodyEl.querySelector('.o-pane[data-view="' + id + '"]');
    const slot = pane && pane.querySelector(".o-flash-slot");
    if (!slot) return;
    const f = flashes[id];
    slot.innerHTML = f ? `<div class="o-flash${f.tone ? " is-" + f.tone : ""}" role="status">
        <span>${Fmt.esc(f.text)}</span>
        <button type="button" class="o-icon" data-flash-close aria-label="Dismiss">&times;</button>
      </div>` : "";
    const close = slot.querySelector("[data-flash-close]");
    if (close) close.addEventListener("click", () => flash(null, null, id));
  }

  function expireFlashes() {
    const now = Date.now();
    for (const [id, f] of Object.entries(flashes)) {
      if (f.until && f.until <= now) flash(null, null, id);
    }
  }

  function applyCollapsed(on) {
    if (!root) return;
    root.classList.toggle("o-collapsed", !!on);
    root.querySelector(".o-head").setAttribute("aria-expanded", String(!on));
  }

  function toggle() {
    const next = !root.classList.contains("o-collapsed");
    applyCollapsed(next);
    Settings.set("collapsed", next);
    if (!next) { renderCurrent(); fetchData(false); }
  }

  function show(id) {
    const view = views.find((v) => v.id === id) || views[0];
    current = view;
    Settings.set("tab", view.id);
    for (const tab of tabsEl.querySelectorAll(".o-tab")) {
      tab.classList.toggle("is-on", tab.dataset.view === view.id);
      tab.setAttribute("aria-selected", String(tab.dataset.view === view.id));
    }
    for (const pane of bodyEl.querySelectorAll(".o-pane")) {
      pane.classList.toggle("is-on", pane.dataset.view === view.id);
    }
    renderCurrent();
    fetchData(false);
  }

  function paneFor(id) {
    return bodyEl ? bodyEl.querySelector('.o-pane[data-view="' + id + '"] > .o-view') : null;
  }

  const TEXTY = new Set(["text", "number", "password", "search", "tel", "url", "email"]);

  function typingIn(pane) {
    const el = document.activeElement;
    if (!el || !pane.contains(el)) return false;
    if (el.isContentEditable === true) return true;
    if (el.tagName === "TEXTAREA") return true;
    return el.tagName === "INPUT" && TEXTY.has((el.type || "text").toLowerCase());
  }

  let pendingRender = false;

  function renderCurrent(force) {
    if (!current || !root || root.classList.contains("o-collapsed")) return;
    const pane = paneFor(current.id);
    if (!pane) return;
    if (!force && typingIn(pane)) { pendingRender = true; return; }
    pendingRender = false;
    hideTip();
    const across = [...pane.querySelectorAll(".o-scroll")].map((el) => el.scrollLeft);
    try { current.render(pane); }
    catch (e) { Env.log.error("render " + current.id + " failed", e); }
    pane.querySelectorAll(".o-scroll").forEach((el, i) => { if (across[i]) el.scrollLeft = across[i]; });
  }

  function refresh(id, force) {
    if (!current) return;
    if (id === undefined || id === current.id) renderCurrent(force);
    badges();
  }

  function badges() {
    if (!tabsEl) return;
    for (const view of views) {
      const tab = tabsEl.querySelector('.o-tab[data-view="' + view.id + '"]');
      if (!tab) continue;
      const pip = tab.querySelector(".o-pip");
      const value = view.badge ? view.badge() : null;
      if (value === null || value === undefined || value === 0 || value === "") {
        pip.hidden = true;
      } else {
        pip.hidden = false;
        pip.textContent = String(value);
      }
    }
  }

  function headline() {
    const now = Date.now();
    const s = Trip.get();

    if (!Torn.haveKey()) return { dot: "warn", text: "Add your Torn API key to start." };
    if (!Oracle.haveToken()) {
      return { dot: "warn", text: "Activate Torn Oracle account to view shops." };
    }

    const health = Torn.health();
    if (health.state === "invalid") return { dot: "bad", text: "Torn API key invalid. Update in Settings." };
    if (health.state === "capped") return { dot: "bad", text: "Torn daily API limit reached. Travel status resumes tomorrow." };
    if (health.state === "paused") return { dot: "bad", text: "Torn API key paused." };

    const pos = Trip.position(now);
    if (!pos.known) {
      if (pos.why === "stale") {
        return { dot: "warn",
                 text: "Travel status stale. Last read " + Fmt.ago(pos.for) + "." };
      }
      return { dot: "warn", text: "Reading position from Torn…" };
    }

    const where = describeWhere(pos, s);
    if (!s.active) return { dot: "live", text: where + " · no plan running" };

    const i = Trip.currentIndex();
    if (i < 0) return { dot: "live", text: where + " · plan complete" };

    const leg = s.legs[i];
    const rt = s.runtime[i];

    if (rt.status === "pending") {
      const late = Trip.lateness(now);
      if (late) {
        return { dot: "warn",
                 text: where + " · " + Fmt.duration(late.by) + " past departure" };
      }
      const due = leg.depart - now;
      if (due <= 60_000) {
        return { dot: "live", text: "Board now for " + Data.name(leg.country) };
      }
      return { dot: "live",
               text: where + " · board for " + Data.name(leg.country) + " in " + Fmt.countdown(due) };
    }
    if (rt.status === "enroute") {
      const eta = rt.arrivalAt;
      return { dot: "live",
               text: "Flying to " + Data.name(Trip.legCountry(i))
                     + (eta ? " · lands in " + Fmt.countdown(eta - now) : "") };
    }
    if (rt.status === "abroad") {
      if (rt.ambiguous) return { dot: "warn", text: "Confirm purchase details." };
      if (Trip.unitsBought(rt)) return { dot: "live", text: "Purchase recorded. Fly home." };
      if (rt.flewTo) return { dot: "warn", text: "In " + Data.name(rt.flewTo) + " · off plan" };
      return { dot: "live", text: "Buy " + leg.units + "x " + leg.item_name };
    }
    if (rt.status === "returning") {
      const eta = rt.arrivalAt;
      return { dot: "live", text: "Flying home" + (eta ? " · " + Fmt.countdown(eta - now) : "") };
    }
    return { dot: "live", text: where };
  }

  function describeWhere(pos, s) {
    if (pos.phase === "home") return "In Torn";
    if (pos.phase === "abroad") return "In " + (s.country ? Data.name(s.country) : "a foreign shop");
    if (pos.phase === "outbound") return "In the air";
    if (pos.phase === "inbound") return "Flying home";
    return "Position unknown";
  }

  function paintHead() {
    if (!headLine) return;
    const h = headline();
    headLine.textContent = h.text;
    headDot.className = "o-dot is-" + h.dot;
  }

  function fetchData(force) {
    if (!current || typeof current.refresh !== "function") return;
    if (!root || root.classList.contains("o-collapsed")) return;
    if (root.isConnected === false) return;
    if (!Env.visible()) return;
    if (!force) {
      if (!current.refreshEvery) return;
      if (Date.now() - (fetchedAt[current.id] || 0) < current.refreshEvery) return;
    }
    fetchedAt[current.id] = Date.now();
    try { current.refresh(force); }
    catch (e) { Env.log.warn("refresh " + current.id + " failed", e); }
  }

  function startClock() {
    if (secondTimer) clearInterval(secondTimer);
    secondTimer = setInterval(() => {
      paintHead();
      expireFlashes();
      if (tipFor && !tipFor.isConnected) hideTip();
      if (!current || !root || root.classList.contains("o-collapsed")) return;
      const pane = paneFor(current.id);
      if (pendingRender && pane && !typingIn(pane)) renderCurrent();
      if (pane && current.tick) {
        try { current.tick(pane); } catch {}
      }
      fetchData(false);
    }, 1000);
  }

  function element() { return root; }

  return {
    register, build, show, refresh, badges, paintHead, startClock,
    applyTheme, applyCollapsed, element, paneFor, fetchData, flash, tips: wireTips,
    headline, showUpdate, paintNews,
  };
})();

const Gate = (() => {
  "use strict";

  function account(what, alsoDiscord) {
    const discord = alsoDiscord
      ? `<p>These arrive on ${Fmt.discord()}. <b>/register</b> there with your Torn key sets up both.</p>`
      : "";
    return `<div class="o-empty">
      <p><b>Sign in to ${Fmt.esc(what)}.</b></p>
      <p>A free Torn Oracle account is needed. Create one in Settings with your Torn key.</p>
      ${discord}
      <button type="button" class="o-btn is-primary" data-gate="settings">Open Settings</button>
    </div>`;
  }

  function discord(what) {
    return `<div class="o-empty">
      <p><b>${Fmt.esc(what)} arrive on Discord.</b></p>
      <p>Link your account first: run <b>/register</b> on ${Fmt.discord()} with the same Torn key.</p>
    </div>`;
  }

  function wire(el) {
    const btn = el.querySelector('[data-gate="settings"]');
    if (btn) btn.addEventListener("click", () => Panel.show("settings"));
  }

  return { account, discord, wire };
})();

const PriceUI = (() => {
  "use strict";

  const PEN = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 20h4L19 9l-4-4L4 16z"/></svg>';

  let editing = null;
  let saved = null;
  let linking = null;
  let draft = { who: "", key: "" };
  let linkError = null;
  let ownOpen = false;

  const editable = () => Settings.get("sell_to") !== "city";
  const isEditing = (view, id) => !!editing && editing.view === view && editing.id === id;

  function marketPrice(id, marketValue) {
    const v = Data.bazaarSell(id, marketValue);
    return v ? Math.round(v) : null;
  }

  function marketText() {
    return "Bazaar rate";
  }

  function mark(id) {
    const hit = Prices.lookup(id);
    if (!hit) return "";
    return hit.from === "hand"
      ? '<i class="o-src is-hand" title="Your price">' + PEN + "</i>"
      : `<i class="o-src" title="${Fmt.esc(Prices.label(hit.from))} price">${Fmt.esc(Prices.short(hit.from))}</i>`;
  }

  function hit(view, id, name, marketValue, inner) {
    if (!editable()) return inner;
    const found = Prices.lookup(id);
    const sell = found ? found.price : marketPrice(id, marketValue);
    const from = !found ? marketText().toLowerCase() : found.from === "hand" ? "your price"
      : Prices.label(found.from);
    const title = sell ? "Sells for " + Fmt.price(sell) + ", " + from + ". Tap to change."
      : "Tap to set your price.";
    const done = saved && saved.view === view && saved.id === id ? " is-saved" : "";
    return `<button type="button" class="o-price${done}" data-price-id="${id}" data-price-view="${view}"
      data-price-name="${Fmt.esc(name)}" data-price-mv="${marketValue > 0 ? marketValue : ""}"
      aria-expanded="${isEditing(view, id)}" title="${Fmt.esc(title)}">${inner}${mark(id)}</button>`;
  }

  function editor(view, id, name, marketValue) {
    if (!isEditing(view, id) || !editable()) return "";
    const own = Prices.own(id);
    const listed = Prices.listed(id);
    const market = marketPrice(id, marketValue);
    const now = own ?? listed ?? market;
    const src = Prices.state();
    const fill = (label, v) => v ? `<button type="button" class="o-link" data-pedit-fill="${v}">${
      Fmt.esc(label)} ${Fmt.esc(Fmt.price(v))}</button>` : "";
    const hints = [
      listed && listed !== now ? fill(src.label, listed) : "",
      market && market !== now ? fill(marketText(), market) : "",
      src.needsKey ? `<button type="button" class="o-link" data-pedit-act="lists">Add your ${Fmt.esc(src.label)} key</button>`
        : src.source ? "" : '<button type="button" class="o-link" data-pedit-act="lists">Link a price list</button>',
    ].filter(Boolean).join('<span class="o-pedit-dot">·</span>');
    return `<div class="o-pedit" data-pedit="${id}" data-pedit-view="${view}"
        data-pedit-name="${Fmt.esc(name)}">
      <span class="o-pedit-q">Sell <b>${Fmt.esc(name)}</b> for</span>
      <span class="o-pedit-ctl">
        <span class="o-unit">$<input type="text" inputmode="numeric" enterkeyhint="done" class="o-money" data-pedit-input
          value="${now ? Fmt.esc(now.toLocaleString("en-US")) : ""}" placeholder="830k"
          aria-label="Your price for ${Fmt.esc(name)}"></span>
        <button type="button" class="o-btn is-primary" data-pedit-act="save">Save</button>
        ${own !== null ? '<button type="button" class="o-btn" data-pedit-act="reset">Reset</button>' : ""}
        <button type="button" class="o-icon" data-pedit-act="close" aria-label="Close">&times;</button>
      </span>
      <span class="o-pedit-err" role="alert" hidden></span>
      ${hints ? `<span class="o-pedit-hint">${hints}</span>` : ""}
    </div>`;
  }

  function row(view, id, name, marketValue, columns) {
    const body = editor(view, id, name, marketValue);
    return body ? `<tr class="o-pedit-row"><td colspan="${columns}">${body}</td></tr>` : "";
  }

  function focus(view) {
    const input = Panel.paneFor(view)?.querySelector("[data-pedit-input]");
    if (!input) return;
    input.focus();
    input.select();
  }

  function close(view) {
    editing = null;
    Panel.refresh(view, true);
  }

  function problem(box, text) {
    const err = box.querySelector(".o-pedit-err");
    err.textContent = text;
    err.hidden = false;
    box.querySelector("[data-pedit-input]").focus();
  }

  function commit(box, value) {
    const id = Number(box.dataset.pedit);
    const view = box.dataset.peditView;
    if (!Prices.setOwn(id, box.dataset.peditName, value)) return false;
    editing = null;
    saved = { view, id };
    setTimeout(() => { if (saved && saved.view === view && saved.id === id) saved = null; }, 1500);
    box.querySelector("[data-pedit-input]").blur();
    Panel.refresh(view, true);
    return true;
  }

  function save(box) {
    const id = Number(box.dataset.pedit);
    const value = Fmt.parseMoney(box.querySelector("[data-pedit-input]").value);
    if (!(value > 0)) { problem(box, "Enter a price, like 830k."); return; }
    if (!commit(box, value === Prices.listed(id) ? 0 : value)) {
      problem(box, "That is as many prices as you can set by hand. Reset some in Settings.");
    }
  }

  function wire(root) {
    for (const btn of root.querySelectorAll("[data-price-id]")) {
      btn.addEventListener("click", () => {
        const view = btn.dataset.priceView;
        const id = Number(btn.dataset.priceId);
        editing = isEditing(view, id) ? null : { view, id };
        Panel.refresh(view, true);
        if (editing) focus(view);
      });
    }
    for (const box of root.querySelectorAll("[data-pedit]")) {
      const view = box.dataset.peditView;
      const input = box.querySelector("[data-pedit-input]");
      Fmt.moneyInput(input);
      input.addEventListener("input", () => { box.querySelector(".o-pedit-err").hidden = true; });
      input.addEventListener("keydown", (e) => {
        if (e.key === "Enter") save(box);
        else if (e.key === "Escape") close(view);
      });
      for (const btn of box.querySelectorAll("[data-pedit-fill]")) {
        btn.addEventListener("click", () => {
          input.value = Number(btn.dataset.peditFill).toLocaleString("en-US");
          input.focus();
        });
      }
      for (const btn of box.querySelectorAll("[data-pedit-act]")) {
        btn.addEventListener("click", () => {
          const act = btn.dataset.peditAct;
          if (act === "save") save(box);
          else if (act === "close") close(view);
          else if (act === "reset") commit(box, 0);
          else if (act === "lists") {
            editing = null;
            ViewSettings.reveal("own_prices");
          }
        });
      }
    }
  }

  const dot = (tone) => `<span class="o-acct-dot${tone ? " is-" + tone : ""}"></span>`;

  function line(label, help, ctl, cls, top = true) {
    return `<div class="o-row${cls ? " " + cls : ""}"${top ? ' data-row="own_prices"' : ""}>
      <span class="o-row-text">
        <span class="o-row-label">${label}</span>
        ${help ? `<span class="o-row-help">${help}</span>` : ""}
      </span>
      ${ctl ? `<span class="o-row-ctl">${ctl}</span>` : ""}
    </div>`;
  }

  function linkForm(src) {
    const te = src === "te";
    const busy = Prices.state().busy;
    return `<div class="o-row is-stack" data-row="own_prices">
      <span class="o-row-text">
        <span class="o-row-label">Link ${Fmt.esc(Prices.label(src))}</span>
        <span class="o-row-help o-keep">${te
          ? "Your key is on your TornExchange profile page. It stays in this browser and is sent only to TornExchange."
          : "TornW3B price lists are public, so no key is needed."}
          Leave the trader empty to read your own list.</span>
      </span>
      ${te ? `<input type="password" data-plink="key" value="${Fmt.esc(draft.key)}"
        placeholder="TornExchange API key" autocomplete="off" spellcheck="false"
        aria-label="TornExchange API key">` : ""}
      <input type="text" data-plink="who" value="${Fmt.esc(draft.who)}" spellcheck="false" maxlength="64"
        placeholder="${te ? "Trader name or ID (empty for you)" : "Trader's Torn ID (empty for you)"}"
        aria-label="Trader">
      ${linkError ? `<span class="o-row-help o-keep" data-plink-error role="alert"><span class="warn">${
        Fmt.esc(linkError)}</span></span>` : ""}
      <span class="o-acts" style="margin:0">
        <button type="button" class="o-btn is-primary${busy ? " is-busy" : ""}" data-plink-act="go"
          ${busy ? "disabled" : ""}>${busy ? '<span class="o-spin" aria-hidden="true"></span>Reading' : "Link"}</button>
        <button type="button" class="o-btn" data-plink-act="cancel">Cancel</button>
      </span>
    </div>`;
  }

  function linkedRow(s) {
    if (s.needsKey) {
      return line(`${dot("warn")} ${Fmt.esc(s.label)} prices`,
        "Linked on another device. Add your TornExchange key to read the list here.",
        `<button type="button" class="o-btn" data-plink-src="te">Add key</button>
         <button type="button" class="o-link" data-plink-act="unlink">Unlink</button>`, "is-wrap");
    }
    const help = s.busy ? "Reading the price list…"
      : s.error ? `<span class="warn">${Fmt.esc(s.error)}</span>`
        : Fmt.esc(Fmt.plural(s.count, "price") + (s.at ? " · read " + Fmt.ago(Date.now() - s.at) : "")
          + (s.trader ? " · " + s.traderName + "'s list" : ""));
    return line(`${dot(s.error ? "warn" : "go")} ${Fmt.esc(s.label)} prices`, help,
      `<button type="button" class="o-link" data-plink-act="refresh" ${s.busy ? "disabled" : ""}>Refresh</button>
       <button type="button" class="o-link" data-plink-act="unlink">Unlink</button>`);
  }

  function ownRows() {
    const list = Prices.ownList();
    if (!list.length) return "";
    const head = `<button type="button" class="o-row o-disclose" data-pown="toggle" aria-expanded="${ownOpen}">
      <span class="o-row-text"><span class="o-row-label">${dot()} ${Fmt.esc(Fmt.plural(list.length, "price"))}
        set by hand</span></span></button>`;
    if (!ownOpen) return head;
    return head + `<div class="o-subrows">${list.map((e) => line(Fmt.esc(e.name), Fmt.esc(Fmt.price(e.price)),
      `<button type="button" class="o-link" data-pown-reset="${e.id}">Reset</button>`, "", false)).join("")}
      <div class="o-acts" style="margin-bottom:6px">
        <button type="button" class="o-btn" data-pown="reset-all">Reset all</button>
      </div></div>`;
  }

  function settingsBlock() {
    if (!editable()) return "";
    const s = Prices.state();
    const top = linking ? linkForm(linking)
      : s.source ? linkedRow(s)
        : line("Your sell prices",
          "Read prices from a TornExchange or TornW3B price list, yours or the trader you sell to. Tap a margin on the Shops tab to set one item.",
          Object.entries(Prices.SOURCES).map(([src, x]) =>
            `<button type="button" class="o-btn" data-plink-src="${src}">${Fmt.esc(x.label)}</button>`).join(""),
          "is-wrap");
    return top + ownRows();
  }

  async function submit(el) {
    const res = await Prices.link(linking, draft.who.trim(), draft.key.trim());
    linkError = res.ok ? null : res.message;
    if (res.ok) {
      linking = null;
      draft = { who: "", key: "" };
      if (res.message) Panel.flash(res.message, "", "settings");
    }
    Panel.refresh("settings", true);
    if (!res.ok) el.querySelector('[data-plink="key"], [data-plink="who"]')?.focus();
  }

  async function refreshNow() {
    const held = await Prices.refresh(true);
    const label = Prices.state().label;
    if (held === "recent") Panel.flash("The " + label + " list was read under a minute ago.", "", "settings");
    else if (held === "wait") Panel.flash(label + " asked to wait. Try again later.", "warn", "settings");
  }

  function wireSettings(el) {
    for (const btn of el.querySelectorAll("[data-plink-src]")) {
      btn.addEventListener("click", () => {
        const s = Prices.state();
        linking = btn.dataset.plinkSrc;
        linkError = null;
        draft = { who: linking === s.source ? s.trader : "", key: "" };
        Panel.refresh("settings", true);
        el.querySelector("[data-plink]")?.focus();
      });
    }
    for (const input of el.querySelectorAll("[data-plink]")) {
      input.addEventListener("input", () => {
        draft[input.dataset.plink] = input.value;
        if (!linkError) return;
        linkError = null;
        el.querySelector("[data-plink-error]")?.remove();
      });
      input.addEventListener("keydown", (e) => { if (e.key === "Enter") submit(el); });
    }
    for (const btn of el.querySelectorAll("[data-plink-act]")) {
      btn.addEventListener("click", () => {
        const act = btn.dataset.plinkAct;
        if (act === "go") submit(el);
        else if (act === "cancel") { linking = null; linkError = null; Panel.refresh("settings", true); }
        else if (act === "refresh") refreshNow();
        else if (act === "unlink") {
          const s = Prices.state();
          if (!window.confirm("Unlink " + s.label + " on all your devices?" + (s.source === "te"
            ? " Your TornExchange key is removed from this browser." : ""))) return;
          Prices.unlink();
        }
      });
    }
    for (const btn of el.querySelectorAll("[data-pown]")) {
      btn.addEventListener("click", () => {
        if (btn.dataset.pown === "toggle") { ownOpen = !ownOpen; Panel.refresh("settings"); return; }
        const n = Prices.ownList().length;
        if (!window.confirm("Reset " + Fmt.plural(n, "price") + " set by hand?")) return;
        Prices.clearOwn();
      });
    }
    for (const btn of el.querySelectorAll("[data-pown-reset]")) {
      btn.addEventListener("click", () => {
        const id = Number(btn.dataset.pownReset);
        const e = Prices.ownList().find((x) => x.id === id);
        if (e) Prices.setOwn(id, e.name, 0);
      });
    }
  }

  return { hit, editor, row, wire, settingsBlock, wireSettings };
})();

const ViewPlan = (() => {
  "use strict";

  const HOURS = [1, 2, 3, 4, 6, 8, 10, 12, 16];

  let editing = null;
  let draft = null;

  const shops = {};

  let landing = null;

  function shopFor(code) {
    const hit = shops[code];
    return hit && hit.rows ? hit.rows : [];
  }

  function listedRows(i) {
    const shelf = Trip.shelfOptions(i);
    return shelf.length ? shelf : shopFor(Trip.legCountry(i));
  }

  function loadShop(code) {
    const held = shops[code];
    if (!code || !Oracle.haveToken() || (held && !held.failed)) return;
    shops[code] = { loading: true };
    Oracle.shop(code).then((shop) => {
      shops[code] = { rows: (shop.items || [])
        .filter((item) => item.cost > 0)
        .map((item) => ({ itemId: item.item_id, name: item.name, cost: item.cost,
                          value: item.market_value, sell: item.sell_price })) };
    }).catch((err) => {
      shops[code] = { failed: true };
      Env.log.warn("shop read for the buy editor failed", err.message);
    }).then(() => Panel.refresh("plan"));
  }

  function loadLanding(code, itemId, arrivalAt, wait) {
    const key = code + "|" + itemId + "|" + Math.floor(arrivalAt / 60_000) + "|" + wait;
    if (landing && landing.key === key) return landing;
    landing = { key, loading: true };
    Oracle.forecasts(code, { travel: Settings.get("travel_type"), landAt: arrivalAt, wait })
      .then((batch) => {
        const at = (batch.at_landing || {})[String(itemId)];
        landing = at ? { key, hit: at.hit, shelf: at.shelf, wait: !!at.wait } : { key, failed: true };
      })
      .catch((err) => {
        landing = { key, failed: true };
        Env.log.warn("landing read failed", err.message);
      })
      .then(() => Panel.refresh("plan"));
    return landing;
  }

  function badge() {
    const s = Trip.get();
    if (!s.active) return null;
    const open = s.runtime.filter((rt) => rt.ambiguous).length;
    return open ? "?" : null;
  }

  function render(el) {
    const s = Trip.get();
    const now = Date.now();

    if (!Torn.haveKey()) { el.innerHTML = onboarding(); wire(el); return; }
    if (!Oracle.haveToken()) {
      el.innerHTML = whereBlock(now) + onboarding();
      wire(el);
      return;
    }

    const parts = [];
    if (Trip.racing(now)) parts.push(raceBanner());
    parts.push(whereBlock(now), doBlock(now));

    const offer = Plan.offered();
    if (offer) {
      parts.push(choicesBlock(offer));
    } else if (s.active) {
      parts.push(planTable(now));
      if (editing !== null && editing !== Trip.currentIndex() && editing < s.legs.length) {
        parts.push(editor(editing));
      }
    } else if (s.summary) {
      parts.push(summaryBlock(s.summary));
    }
    parts.push(trackingBlock());
    parts.push(notes());
    parts.push(controls());

    el.innerHTML = parts.join("");
    wire(el);
  }

  function whereBlock(now) {
    const s = Trip.get();
    const pos = Trip.position(now);

    if (!pos.known) {
      const why = pos.why === "stale"
        ? "Last read " + Fmt.ago(pos.for) + "."
        : "Reading your position.";
      return `<div class="o-where is-stale"><b>Position unknown</b><span>${Fmt.esc(why)}</span></div>`;
    }

    let where;
    if (pos.phase === "home") where = "In <b>Torn</b>";
    else if (pos.phase === "abroad") where = "In <b>"
      + Fmt.esc(s.country ? Data.name(s.country) : "a foreign country") + "</b>";
    else if (pos.phase === "outbound") where = "<b>In the air</b>";
    else where = "<b>Flying home</b>";

    return `<div class="o-where">
      <span>${where}</span>
      <span class="o-age" data-live="age">${Fmt.esc(Fmt.ago(Trip.staleFor(now)))}</span>
    </div>`;
  }

  function doBlock(now) {
    const s = Trip.get();
    const i = Trip.currentIndex();

    if (!s.active || i < 0) {
      if (s.active && i < 0) {
        const v = Trip.value();
        const owed = v.unresolved
          ? " " + Fmt.plural(v.unresolved, "run") + " still to record."
          : "";
        return card("", "", "Plan complete", Fmt.plural(v.flown, "run") + " for "
                    + Fmt.money(v.realised) + "." + owed, "", null);
      }
      return "";
    }

    const leg = s.legs[i];
    const rt = s.runtime[i];
    const what = Fmt.esc(leg.units) + " x " + Fmt.esc(leg.item_name);
    const code = Trip.legCountry(i);
    const where = Flags.place(code);
    const offPlan = rt.flewTo !== null && rt.flewTo !== undefined;

    if (rt.ambiguous) {
      return card("?", "check", "What did you buy?", askText(i), "warn", buyActions(i));
    }

    if (rt.status === "pending") {
      if (Plan.offered()) return "";
      const late = Trip.lateness(now);
      if (late) {
        return card(Fmt.duration(late.by), "late", "Still to board",
          "Planned for " + Fmt.clock(leg.depart) + ". Re-plan to use current stock.",
          late.hard ? "bad" : "warn",
          `<div class="o-acts">${planButton("Re-plan from now")}</div>`);
      }
      const due = leg.depart - now;
      const take = "Take " + Fmt.money(leg.units * (leg.unit_cost || 0)) + ".";
      const pick = preselectButton(leg.country);
      if (due <= 60_000) {
        return card("Go", "board now", "Fly to " + where,
          "Buy " + what + ". " + take + (leg.dose ? " Take your drug first." : ""),
          "go", pick);
      }
      return card(Fmt.countdown(due), "until you board", "Fly to " + where,
        "Buy " + what + ". " + take + (leg.dose ? " Waits for your drug cooldown." : ""),
        "", pick, { live: "countdown", to: leg.depart });
    }

    if (rt.status === "enroute") {
      const flight = (Data.flightMinutes(code, Settings.get("travel_type")) || 0) * 60_000;
      const land = rt.arrivalAt || (rt.departedAt + flight);
      const from = rt.departedAt || (land - flight);
      const progress = Math.min(1, Math.max(0, (now - from) / Math.max(1, land - from)));
      const sub = offPlan
        ? "Off plan. Torn Oracle re-plans when you are home."
        : "Then buy " + what + "." + landingText(code, leg.item_id, rt.arrivalAt, leg.wait);
      return card(Fmt.countdown(land - now), "until you land", "Landing in " + where,
        sub, "", null, { live: "countdown", to: land, progress });
    }

    if (rt.status === "abroad") {
      if (Trip.unitsBought(rt)) {
        return card(String(Trip.unitsBought(rt)), "bought", "Fly home",
          caseText(i) + ".", "go", buyActions(i));
      }
      if (offPlan) {
        return card("Buy", "you have landed", "You are in " + where,
          "Not the planned country. Buys are still recorded.", "go", buyActions(i));
      }
      return card("Buy", "you have landed", what + " in " + where,
        Fmt.money(leg.units * (leg.unit_cost || 0)) + " at "
        + Fmt.price(leg.unit_cost) + " each.", "go", buyActions(i));
    }

    if (rt.status === "returning") {
      const flight = (Data.flightMinutes(code, Settings.get("travel_type")) || 0) * 60_000;
      const home = rt.arrivalAt || ((rt.leftAt || now) + flight);
      return card(Fmt.countdown(home - now), "until you're home", "Flying home",
        Trip.unitsBought(rt) ? caseText(i) + " in the case." : "Nothing recorded yet.",
        "", buyActions(i), { live: "countdown", to: home });
    }

    return "";
  }

  function chanceText(leg) {
    return Fmt.hitPct(leg.hit) + (leg.wait ? "% catch chance" : "% confidence");
  }

  function landingText(code, itemId, arrivalAt, wait) {
    if (!arrivalAt || arrivalAt <= Date.now() || !Oracle.haveToken()) return "";
    const got = loadLanding(code, itemId, arrivalAt, wait);
    if (got.loading || got.failed) return "";
    if (got.wait) return " " + Fmt.hitPct(got.hit) + "% catch chance for the restock.";
    return " " + Fmt.hitPct(got.hit) + "% confidence at landing"
      + (got.shelf ? ", ~" + Fmt.count(got.shelf) + " on the shelf." : ".");
  }

  function preselectButton(code) {
    if (!Page.canPreselect(code)) return null;
    return `<div class="o-acts">
      <button type="button" class="o-btn" data-act="preselect" data-code="${code}">
        Select ${Fmt.esc(Data.name(code))}</button>
    </div>`;
  }

  function caseText(i) {
    const rt = Trip.get().runtime[i];
    const parts = [];
    if (rt.boughtQty) parts.push(rt.boughtQty + " x " + Fmt.esc(Trip.boughtItem(i).name));
    for (const e of Trip.extras(rt)) parts.push(e.units + " x " + Fmt.esc(e.name));
    return parts.join(", ");
  }

  function askText(i) {
    const s = Trip.get();
    const a = s.runtime[i].ambiguous || {};
    const leg = s.legs[i];
    if (a.drop === null || a.drop === undefined) return "Torn Oracle could not see your wallet.";
    if (a.itemName) {
      return "Cash fell " + Fmt.money(a.drop) + ". That is "
           + Fmt.esc(a.itemName) + ", not " + Fmt.esc(leg.item_name) + ".";
    }
    return "Cash fell " + Fmt.money(a.drop) + ". No single item on the shelf matches.";
  }

  function buyActions(i) {
    const s = Trip.get();
    const rt = s.runtime[i];
    const leg = s.legs[i];
    if (editing === i) return editor(i);

    const a = rt.ambiguous;
    const fits = a && a.units > 0 && a.units <= Trip.carryable(i);
    const guessUnits = fits ? a.units : leg.units;
    const guessName = (fits && a.itemName) || leg.item_name;
    const guessItem = fits && a.itemId ? a.itemId : leg.item_id;
    const btn = (units, label, primary) =>
      `<button type="button" class="o-btn${primary ? " is-primary" : ""}"
               data-act="confirm-buy" data-leg="${i}" data-units="${units}"
               data-item="${guessItem}">${Fmt.esc(label)}</button>`;

    const parts = [];
    if (rt.boughtQty === null && !Trip.extras(rt).length) {
      parts.push(btn(guessUnits, "Bought " + guessUnits + " x " + guessName, true));
      parts.push(btn(0, "None", false));
    }
    parts.push(`<button type="button" class="o-btn" data-act="edit-buy" data-leg="${i}">
      ${rt.boughtQty === null ? "Something else" : "Change"}</button>`);
    return `<div class="o-acts">${parts.join("")}</div>`;
  }

  function editor(i) {
    const s = Trip.get();
    const leg = s.legs[i];
    const rt = s.runtime[i];
    const country = Trip.legCountry(i);
    const shelf = Trip.shelfOptions(i);
    const lines = draft || startingLines(i);

    const listed = listedRows(i).slice().sort((a, b) => a.name.localeCompare(b.name));
    const here = listed.find((r) => r.itemId === leg.item_id);
    const known = [here || { itemId: leg.item_id, name: leg.item_name, cost: leg.unit_cost }];
    if (rt.item) known.push({ itemId: rt.item.id, name: rt.item.name, cost: rt.item.cost });
    for (const e of Trip.extras(rt)) known.push({ itemId: e.id, name: e.name, cost: e.cost });
    const choices = [];
    const seen = new Set();
    for (const row of known.concat(listed)) {
      if (row.itemId === null || row.itemId === undefined || seen.has(row.itemId)) continue;
      seen.add(row.itemId);
      choices.push(row);
    }

    const select = (chosen, n) => `<select data-role="buy-item" data-line="${n}">${
      choices.map((c) => `<option value="${c.itemId}"${c.itemId === chosen ? " selected" : ""}>`
        + Fmt.esc(c.name) + (c.cost > 0 ? " · " + Fmt.price(c.cost) : "") + "</option>").join("")
    }</select>`;

    const rows = lines.map((line, n) => `<div class="o-buy-line">
        ${select(line.itemId, n)}
        <input type="number" data-role="buy-units" data-line="${n}" min="0"
               max="${Trip.carryable(i)}" step="1" value="${Fmt.esc(line.units)}"
               aria-label="How many">
        ${n > 0 ? `<button type="button" class="o-icon" data-act="buy-drop" data-line="${n}"
                   aria-label="Remove">&times;</button>` : "<span></span>"}
      </div>`).join("");

    const state = shops[country] || {};
    const thin = shelf.length || state.rows ? ""
      : state.failed
        ? `<div class="o-note is-warn">The shop could not be read. Only the planned item is listed.</div>`
        : `<div class="o-note">Reading the shop…</div>`;

    return `<div class="o-buy">
      <div class="o-buy-head">Bought in ${Fmt.esc(Data.name(country))}</div>
      ${rows}
      <button type="button" class="o-link" data-act="buy-add">Add another item</button>
      ${thin}
      <div class="o-acts">
        <button type="button" class="o-btn is-primary" data-act="buy-save" data-leg="${i}">Save</button>
        <button type="button" class="o-btn" data-act="buy-cancel">Cancel</button>
      </div>
    </div>`;
  }

  function startingLines(i) {
    const s = Trip.get();
    const rt = s.runtime[i];
    const leg = s.legs[i];
    const units = rt.boughtQty === null
      ? ((rt.ambiguous && rt.ambiguous.units) || leg.units) : rt.boughtQty;
    return [{ itemId: Trip.boughtItem(i).id, units }]
      .concat(Trip.extras(rt).map((e) => ({ itemId: e.id, units: e.units })));
  }

  function card(clockText, caption, main, sub, tone, actions, live) {
    const rail = live && live.progress !== undefined
      ? `<div class="o-rail"><i style="width:${Math.round(live.progress * 100)}%"></i></div>`
      : "";
    const liveAttr = live && live.to ? ` data-live="countdown" data-to="${live.to}"` : "";
    return `<div class="o-now${tone ? " is-" + tone : ""}">
      <div class="o-do">
        ${clockText ? `<span class="o-meter">
          <span class="o-clock"${liveAttr}>${Fmt.esc(clockText)}</span>
          <span class="o-cap">${Fmt.esc(caption)}</span>
        </span>` : ""}
        <span class="o-what">
          <span class="o-what-main">${main}</span>
          <span class="o-what-sub">${sub}</span>
        </span>
      </div>
      ${actions || ""}
      ${rail}
    </div>`;
  }

  function tile(label, value, sub, tone) {
    return `<div class="o-hist-tile">
      <span class="o-cap">${label}</span>
      <b class="o-hist-big">${value}</b>
      <span class="o-hist-sub${tone ? " is-" + tone : ""}">${sub || "&nbsp;"}</span>
    </div>`;
  }

  function summaryBlock(sum) {
    const runs = sum.runs;
    const count = (status) => runs.filter((r) => r.status === status).length;
    const misses = [count("missed") ? count("missed") + " with no buy" : null,
                    count("unconfirmed") ? count("unconfirmed") + " not recorded" : null]
      .filter(Boolean).join(", ");
    const starts = runs.map((r) => r.departedAt).filter(Boolean);
    const ends = runs.map((r) => r.homeAt).filter(Boolean);
    const from = starts.length ? Math.min(...starts) : null;
    const to = ends.length ? Math.max(...ends) : null;
    const span = from && to && to > from;
    const what = (r) => r.status === "unconfirmed" ? "Not recorded"
      : r.items.length ? r.items.map((i) => i.units + " x " + Fmt.esc(i.name)).join(" + ")
        : "Nothing bought";
    return `<section class="o-hist-card o-summary">
      <div class="o-hist-head"><h4>Plan summary</h4>
        <button type="button" class="o-icon" data-act="dismiss-summary" aria-label="Dismiss">&times;</button></div>
      <div class="o-hist-tiles">
        ${tile("Profit", Fmt.esc(Fmt.money(sum.profit)), "Spent " + Fmt.esc(Fmt.money(sum.spend)),
               sum.profit < 0 ? "bad" : "")}
        ${tile("Runs", runs.length + " of " + sum.planned, misses || "None missed")}
        ${tile("Time", span ? Fmt.esc(Fmt.duration(to - from)) : "—",
               span ? Fmt.esc(Fmt.clock(from) + " to " + Fmt.clock(to)) : "")}
        ${tile("Items", sum.units.toLocaleString(),
               sum.units ? Fmt.esc(Fmt.money(Math.round(sum.profit / sum.units))) + " each" : "")}
      </div>
      ${runs.map((r) => `<div class="o-hist-run${r.status === "done" ? "" : " is-" + r.status}">
        <span class="o-hist-when">${r.departedAt ? Fmt.esc(Fmt.clock(r.departedAt)) : "—"}</span>
        <span class="o-hist-name">${Flags.place(r.country)}<span class="o-sub">${what(r)}</span></span>
        <b class="o-hist-val">${r.status === "unconfirmed" ? "—" : Fmt.esc(Fmt.money(r.profit))}</b>
      </div>`).join("")}
      ${sum.reason ? `<p class="o-note">${Fmt.esc(sum.reason)}</p>` : ""}
    </section>`;
  }

  function trackingBlock() {
    const list = Tracking.list();
    if (!list.length) return "";
    return `<section class="o-hist-card o-tracking">
      <div class="o-hist-head"><h4>Board reminders</h4></div>
      ${list.map((t) => {
        const take = t.cost > 0 ? " · Take " + Fmt.esc(Fmt.money(Tracking.take(t))) : "";
        return `<div class="o-hist-run">
          <span class="o-hist-when">${t.at ? Fmt.board(t.at) : '<span class="muted">no Board time</span>'}</span>
          <span class="o-hist-name">${Fmt.esc(t.name)}<span class="o-sub">${Flags.place(t.code)}${take}</span></span>
          <button type="button" class="o-icon" data-act="untrack" data-key="${Fmt.esc(t.key)}"
            aria-label="Stop the reminder for ${Fmt.esc(t.name)}">&times;</button>
        </div>`;
      }).join("")}
      <p class="o-note">Set with the bell on the Shops tab.</p>
    </section>`;
  }

  function planTable(now) {
    const s = Trip.get();
    const rows = s.legs.map((leg, i) => {
      const rt = s.runtime[i];
      const spend = leg.units * (leg.unit_cost || 0);
      const bought = Trip.unitsBought(rt);

      let outcome;
      if (bought > 0) {
        outcome = `<span class="go money">${Fmt.esc(Fmt.money(Trip.marginBought(i)))}</span>`
                + `<span class="o-sub">${bought} bought</span>`;
      } else if (rt.status === "unconfirmed") {
        outcome = `<span class="warn">not recorded</span>`;
      } else if (rt.status === "missed") {
        outcome = `<span class="bad">no buy</span>`;
      } else {
        outcome = `<span class="money">${Fmt.esc(Fmt.money(leg.units * (leg.unit_margin || 0)))}</span>`
                + `<span class="o-sub">expected</span>`;
      }

      const what = bought > 0 ? caseText(i)
        : Fmt.esc(leg.units) + " x " + Fmt.esc(leg.item_name);
      const note = rt.flewTo ? " · not " + Fmt.esc(Data.name(leg.country))
        : bought > 0 && rt.item ? " · planned " + Fmt.esc(rt.item.swappedFrom) : "";
      const conf = (rt.status === "pending" || rt.status === "enroute") && typeof leg.hit === "number"
        ? " · " + Fmt.esc(chanceText(leg)) : "";
      const exp = rt.status === "pending" ? ViewExports.bestFor(leg.country) : null;
      const take = exp ? `<span class="o-sub">Take ${Fmt.esc(exp.units)} x ${Fmt.esc(exp.name)} `
        + `<span class="go">+${Fmt.esc(Fmt.money(exp.profit))}</span></span>` : "";
      const editable = rt.landedAt !== null;
      const landAt = rt.landedAt || (rt.status === "enroute" && rt.arrivalAt) || leg.land;
      const homeAt = rt.homeAt || (rt.status === "returning" && rt.arrivalAt) || leg.home_again;

      return `<tr class="${rowClass(i, rt, now)}">
        <td class="clock">${Fmt.esc(Fmt.clock(rt.departedAt || leg.depart))}
          <span class="o-sub">${legState(i, rt, now)}</span></td>
        <td>${what}
          <span class="o-sub">${Flags.place(Trip.legCountry(i))}${note}${conf}</span>${take}</td>
        <td class="num o-col-mid money">${Fmt.esc(Fmt.money(spend))}
          <span class="o-sub">${Fmt.esc(Fmt.price(leg.unit_cost || 0))} each</span></td>
        <td class="num clock o-col-extra">${Fmt.esc(Fmt.clock(landAt))}
          <span class="o-sub">home ${Fmt.esc(Fmt.clock(homeAt))}</span></td>
        <td class="num">${outcome}${editable
          ? `<button type="button" class="o-link" data-act="edit-buy" data-leg="${i}">${
              rt.boughtQty === null && !bought ? "record" : "change"}</button>`
          : ""}</td>
      </tr>`;
    });

    const v = Trip.value();
    return `<div class="o-scroll"><table>
      <thead><tr>
        <th>Board</th><th>Run</th>
        <th class="num o-col-mid" title="Cash to take">Take</th>
        <th class="num o-col-extra">Land</th>
        <th class="num">Profit</th>
      </tr></thead>
      <tbody>${rows.join("")}</tbody>
      <tfoot><tr><td colspan="5">${Fmt.plural(s.legs.length, "run")} ·
        <b>${Fmt.esc(Fmt.money(v.realised))}</b> made ·
        ${Fmt.esc(Fmt.money(v.expected))} to come</td></tr></tfoot>
    </table></div>`;
  }

  function choicesBlock(offer) {
    const total = (day) => day.reduce((n, leg) => n + leg.units * (leg.unit_margin || 0), 0);
    const days = offer.days.slice().sort((a, b) => total(b) - total(a));
    const cols = days.map((day) => {
      const runs = day.map((leg) => `<li>
          <span class="clock">${Fmt.esc(Fmt.clock(leg.depart))}</span>
          <span>${Fmt.esc(leg.units)} x ${Fmt.esc(leg.item_name)}
            <span class="o-sub">${Flags.place(leg.country)}${typeof leg.hit === "number"
              ? " · " + Fmt.esc(chanceText(leg)) : ""}</span></span>
        </li>`).join("");
      return `<div class="o-choice">
        <div class="o-choice-head">
          <b class="money">${Fmt.esc(Fmt.money(total(day)))}</b>
          <span class="o-sub">${Fmt.esc(Fmt.plural(day.length, "run"))} · home
            ${Fmt.esc(Fmt.clock(day[day.length - 1].home_again))}</span>
        </div>
        <ol class="o-choice-runs">${runs}</ol>
        <button type="button" class="o-btn is-primary" data-act="choose"
          data-day="${offer.days.indexOf(day)}">Follow this plan</button>
      </div>`;
    }).join("");
    return `<div class="o-note">Pick a plan to follow.</div>
      <div class="o-choices">${cols}</div>`;
  }

  function rowClass(i, rt, now) {
    if (rt.status === "done") return "leg-done";
    if (rt.status === "missed") return "leg-missed";
    if (rt.status === "enroute" || rt.status === "abroad" || rt.status === "returning") {
      return "leg-live";
    }
    if (i === Trip.currentIndex() && Trip.lateness(now)) return "leg-late";
    return "";
  }

  function legState(i, rt, now) {
    switch (rt.status) {
      case "done": return "flown";
      case "missed": return "no buy";
      case "unconfirmed": return "flown";
      case "enroute": return "in the air";
      case "abroad": return "at the shop";
      case "returning": return "flying home";
      default: break;
    }
    if (i !== Trip.currentIndex()) return "";
    const late = Trip.lateness(now);
    if (late) return "late by " + Fmt.duration(late.by);
    const due = Trip.get().legs[i].depart - now;
    return due <= 60_000 ? "go now" : "in " + Fmt.countdown(due);
  }

  function notes() {
    const s = Trip.get();
    const status = Plan.status();
    if (status.running) {
      return `<div class="o-note">${Fmt.esc(status.stage || "Planning…")}</div>`;
    }
    const offer = Plan.offered();
    if (!s.active) return offer && offer.note ? `<div class="o-note">${Fmt.esc(offer.note)}</div>` : "";

    const out = [];
    const open = s.runtime.findIndex((rt) => rt.ambiguous);
    if (open >= 0 && open !== Trip.currentIndex()) {
      out.push(`<div class="o-note is-warn">Record what you bought in
        ${Fmt.esc(Data.name(Trip.legCountry(open)))}.
        <button type="button" class="o-link" data-act="edit-buy" data-leg="${open}">Record</button></div>`);
    }
    const note = offer ? offer.note : Trip.started() ? null : s.planNote;
    if (note) {
      out.push(`<div class="o-note">${Fmt.esc(note)}</div>`);
    }
    const escort = Escort.explain();
    if (Settings.get("escort_on") && !escort.ok) {
      out.push(`<div class="o-note is-warn">${Fmt.linkDiscord(Fmt.esc(escort.text))}</div>`);
    }
    return out.join("");
  }

  function scopeText() {
    const codes = Settings.get("plan_countries");
    if (!codes || !codes.length) return "Every country";
    if (codes.length === 1) return Data.name(codes[0]);
    return codes.length + " countries";
  }

  function hoursPicker() {
    const now = Settings.get("end_hours");
    const list = HOURS.includes(now) ? HOURS : HOURS.concat([now]).sort((a, b) => a - b);
    return `<select class="o-hours" data-role="hours" aria-label="Hours to plan ahead"
      title="Hours to plan ahead">${list.map((h) =>
        `<option value="${h}"${h === now ? " selected" : ""}>${h}h</option>`).join("")}</select>`;
  }

  function sellPicker() {
    const now = Settings.get("sell_to");
    return `<select class="o-hours" data-role="sell" aria-label="Sell to">${
      Settings.BY_NAME.sell_to.choices().map(([v, label]) =>
        `<option value="${v}"${v === now ? " selected" : ""}>Sell to ${Fmt.esc(label.toLowerCase())}</option>`).join("")}</select>`;
  }

  function onboarding() {
    const haveKey = Torn.haveKey();
    const haveToken = Oracle.haveToken();
    const step = (done, title, body) => `<div class="o-row">
      <span class="o-acct-dot${done ? " is-go" : ""}"></span>
      <span class="o-row-text">
        <span class="o-row-label">${Fmt.esc(title)}</span>
        <span class="o-row-help">${body}</span>
      </span>
      <span class="o-state ${done ? "go" : "muted"}">${done ? "Done" : "To do"}</span>
    </div>`;

    return `<div class="o-sect"><div class="o-sect-body">
      ${step(haveKey, "Add your Torn API key",
        "A Limited key. It stays in this browser.")}
      ${step(haveToken, "Create a free Torn Oracle account",
        "Stock, restock times and forecasts come from its server.")}
    </div></div>
    <div class="o-acts">
      <button type="button" class="o-btn is-primary" data-act="settings">
        ${haveKey ? "Create my account" : "Add my key"}</button>
    </div>`;
  }

  function raceBanner() {
    return `<div class="o-banner"><b>You are in a race.</b> Finish or leave it to fly.</div>`;
  }

  function planButton(label) {
    const busy = Plan.status().running;
    return `<button type="button" class="o-btn is-primary${busy ? " is-busy" : ""}" data-act="plan"
        ${busy ? "disabled" : ""}>
        ${busy ? '<span class="o-spin" aria-hidden="true"></span>Planning' : label}</button>`;
  }

  function controls() {
    const s = Trip.get();
    return `<div class="o-acts">
      ${planButton(s.active ? "Re-plan" : "Plan my runs")}
      ${hoursPicker()}
      ${sellPicker()}
      ${s.active ? '<button type="button" class="o-btn" data-act="stop">Stop</button>' : ""}
      <span class="o-grow"></span>
      <button type="button" class="o-btn" data-act="scope">${Fmt.esc(scopeText())}</button>
    </div>`;
  }

  function readLines(el) {
    return [...el.querySelectorAll('[data-role="buy-item"]')].map((sel) => {
      const n = sel.dataset.line;
      const units = el.querySelector('[data-role="buy-units"][data-line="' + n + '"]');
      return { itemId: Number(sel.value), units: units ? units.value : 0 };
    });
  }

  function rowFor(i, itemId) {
    const row = listedRows(i).find((r) => r.itemId === itemId);
    return row ? { id: row.itemId, name: row.name, cost: row.cost, value: row.value, sell: row.sell } : null;
  }

  function wire(el) {
    for (const btn of el.querySelectorAll("[data-act]")) {
      btn.addEventListener("click", () => {
        const act = btn.dataset.act;
        if (act === "plan") { Plan.planDay(); Panel.refresh("plan"); }
        else if (act === "choose") { Plan.choose(Number(btn.dataset.day)); Panel.refresh("plan"); }
        else if (act === "stop") { Plan.stop(); Panel.refresh("plan"); }
        else if (act === "dismiss-summary") { Trip.dismissSummary(); Panel.refresh("plan"); }
        else if (act === "untrack") { Tracking.stop(btn.dataset.key); Panel.refresh("plan"); Panel.refresh("shops"); }
        else if (act === "settings") Panel.show("settings");
        else if (act === "scope") ViewSettings.reveal("plan_countries");
        else if (act === "preselect") {
          if (!Page.preselect(btn.dataset.code)) {
            Panel.flash("Torn's destination list is not on this page.", "warn", "plan");
          }
        } else if (act === "confirm-buy") {
          Trip.setBuy(Number(btn.dataset.leg), {
            units: Number(btn.dataset.units),
            itemId: btn.dataset.item === undefined ? null : Number(btn.dataset.item),
          });
          closeEditor();
          Panel.refresh("plan");
        } else if (act === "edit-buy") {
          editing = Number(btn.dataset.leg);
          draft = null;
          if (!Trip.shelfOptions(editing).length) loadShop(Trip.legCountry(editing));
          Panel.refresh("plan");
        } else if (act === "buy-add") {
          const scope = btn.closest(".o-buy");
          draft = readLines(scope).concat([{ itemId: null, units: 0 }]);
          Panel.refresh("plan", true);
        } else if (act === "buy-drop") {
          const scope = btn.closest(".o-buy");
          draft = readLines(scope).filter((_, n) => String(n) !== btn.dataset.line);
          Panel.refresh("plan", true);
        } else if (act === "buy-cancel") {
          closeEditor();
          Panel.refresh("plan");
        } else if (act === "buy-save") {
          const i = Number(btn.dataset.leg);
          const [first, ...rest] = readLines(btn.closest(".o-buy") || el);
          Trip.setBuy(i, {
            units: first ? Number(first.units) : 0,
            itemId: first ? first.itemId : null,
            item: first ? rowFor(i, first.itemId) : null,
            extra: rest.map((line) => ({ itemId: line.itemId, units: Number(line.units),
                                         item: rowFor(i, line.itemId) })),
          });
          closeEditor();
          Panel.refresh("plan");
        }
      });
    }

    const scope = el.querySelector(".o-buy");
    if (scope) {
      const keep = () => { draft = readLines(scope); };
      scope.querySelectorAll('[data-role="buy-item"]').forEach((n) => n.addEventListener("change", keep));
      scope.querySelectorAll('[data-role="buy-units"]').forEach((n) => n.addEventListener("input", keep));
    }

    const hours = el.querySelector('[data-role="hours"]');
    if (hours) {
      hours.addEventListener("change", () => {
        Settings.set("end_hours", Number(hours.value));
        if (Trip.get().active) Panel.flash("Re-plan to use " + hours.value + " hours.", "", "plan");
      });
    }
    const sell = el.querySelector('[data-role="sell"]');
    if (sell) {
      sell.addEventListener("change", () => {
        Settings.set("sell_to", sell.value);
        if (Trip.get().active) {
          Panel.flash("Re-plan to " + sell.selectedOptions[0].text.toLowerCase() + ".", "", "plan");
        }
      });
    }
  }

  function closeEditor() {
    editing = null;
    draft = null;
  }

  function tick(el) {
    const now = Date.now();
    for (const node of el.querySelectorAll('[data-live="countdown"]')) {
      const to = Number(node.dataset.to);
      if (to) node.textContent = Fmt.countdown(to - now);
    }
    const age = el.querySelector('[data-live="age"]');
    if (age) age.textContent = Fmt.ago(Trip.staleFor(now));
  }

  return { id: "plan", label: "Plan", render, tick, badge };
})();

const ViewShops = (() => {
  "use strict";

  const ROW_CAP = 14;
  const SHOP_EVERY_MS = 15_000;
  const FORECAST_EVERY_MS = 60_000;

  let country = null;
  let picked = null;
  let flight = null;
  let data = null;
  let loading = false;
  let error = null;
  let forecastError = null;
  let expanded = false;
  let sortKey = "margin";
  const FOLD_KEY = "shop_folded";
  const folded = new Set(Env.read(FOLD_KEY, []));
  const BELL_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 9a6 6 0 0 1 12 0c0 6 2 7 2 7H4s2-1 2-7"/><path d="M10 20a2 2 0 0 0 4 0"/></svg>';
  const CHART_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 19h16"/><path d="M5 15l4-5 4 3 6-7"/></svg>';
  const HISTORY_EVERY_MS = 60_000;
  const HOUR_MS = 3_600_000;
  let chartOpen = null;
  let chartHours = 24;
  let historyLoading = null;
  const histories = new Map();

  let pendingReload = false;

  function follow(code) {
    if (!Data.COUNTRIES[code] || code === currentCountry()) return;
    country = code;
    picked = null;
    data = null;
    load(true);
  }

  function landingFor(code) {
    const t = Trip.get();
    const pos = Trip.position();
    if (!pos.known || pos.phase !== "outbound" || t.country !== code) return null;
    const i = Trip.currentIndex();
    const at = (i >= 0 && t.runtime[i].arrivalAt) || t.arrivalAt || null;
    return at && at > Date.now() ? at : null;
  }

  function currentCountry() {
    const t = Trip.get();
    const pos = Trip.position();
    if (pos.known && pos.phase === "outbound" && Data.COUNTRIES[t.country]) {
      const key = t.country + "@" + t.since;
      if (flight !== key) { flight = key; country = t.country; }
    }
    if (country) return country;
    if (pos.phase === "abroad" && Data.COUNTRIES[t.country]) return t.country;
    if (pos.phase === "inbound" && Data.COUNTRIES[t.from]) return t.from;
    if (Settings.get("follow_page")) {
      const dest = Page.selectedDestination();
      if (dest && Data.COUNTRIES[dest]) return dest;
    }
    const codes = Settings.planCountries();
    return codes[0] || "mex";
  }

  async function load(force) {
    if (!Oracle.haveToken()) return;
    const code = currentCountry();
    if (loading) { pendingReload = true; return; }
    const landAt = landingFor(code);
    const aim = Settings.aimAtRestock();
    const same = data && data.code === code && data.landAt === landAt && data.aim === aim;
    if (!force && same && Date.now() - data.at < SHOP_EVERY_MS - 3_000) return;
    const reuse = !force && same && !forecastError
      && Date.now() - data.forecastAt < FORECAST_EVERY_MS;
    loading = true;
    error = null;
    Panel.refresh("shops");
    try {
      const shop = await Oracle.shop(code);
      let model = reuse ? data.model : null;
      if (!model) {
        model = { forecasts: {}, reasons: {}, restocks: {}, horizonHours: null, atLanding: {} };
        forecastError = null;
        try {
          const batch = await Oracle.forecasts(code, { travel: Settings.get("travel_type"), landAt });
          model = {
            forecasts: batch.forecasts || {},
            reasons: batch.reasons || {},
            restocks: batch.restocks || {},
            horizonHours: batch.horizon_hours,
            atLanding: batch.at_landing || {},
          };
        } catch (err) {
          forecastError = err.message;
          Env.log.warn("forecasts failed", err.code || "");
        }
      }
      data = { code, shop, model, ...model, landAt, aim, at: Date.now(),
               forecastAt: reuse ? data.forecastAt : Date.now() };
    } catch (err) {
      error = err.message;
    } finally {
      loading = false;
      if (pendingReload) { pendingReload = false; load(true); }
      Panel.refresh("shops");
    }
  }

  function margin(item) {
    return Data.margin(item.item_id, item.market_value, item.sell_price, item.cost);
  }

  function render(el) {
    if (!Oracle.haveToken()) {
      el.innerHTML = Gate.account("see the foreign shops");
      Gate.wire(el);
      return;
    }
    ensureChrome(el);
    const code = currentCountry();
    syncControls(el, code);
    renderBody(el.querySelector(".o-shop-body"), code);
  }

  function ensureChrome(el) {
    if (el.querySelector(".o-shop-head")) return;
    const picker = Data.list().map((c) =>
      `<option value="${c.code}">${Fmt.esc(c.name)}</option>`
    ).join("");
    el.innerHTML = `<div class="o-acts o-shop-head" style="margin-top:0">
      <select data-act="country">${picker}</select>
      <select data-act="sort">
        <option value="margin">Best margin</option>
        <option value="restock">Soonest restock</option>
        <option value="stock">In stock now</option>
        <option value="name">Name</option>
        <option value="category">Category</option>
      </select>
      <button type="button" class="o-btn" data-act="fly" hidden>Fly</button>
    </div>
    <div class="o-shop-body"></div>`;
    wireChrome(el);
  }

  function syncControls(el, code) {
    const pick = el.querySelector('[data-act="country"]');
    if (pick && document.activeElement !== pick && pick.value !== code) pick.value = code;
    const sort = el.querySelector('[data-act="sort"]');
    if (sort && document.activeElement !== sort && sort.value !== sortKey) sort.value = sortKey;
    const fly = el.querySelector('[data-act="fly"]');
    if (fly) fly.hidden = !Page.canPreselect(code);
  }

  function renderBody(body, code) {
    if (!body) return;
    if (loading && (!data || data.code !== code)) {
      body.innerHTML = `<div class="o-empty">Reading the shelf…</div>`;
      return;
    }
    if (error) { body.innerHTML = `<div class="o-note is-warn">${Fmt.esc(error)}</div>`; return; }
    if (!data || data.code !== code) {
      body.innerHTML = `<div class="o-empty">Nothing loaded yet.</div>`;
      load();
      return;
    }
    body.innerHTML = forecastNote() + table() + footer();
    wireBody(body);
  }

  function forecastNote() {
    if (!forecastError) return "";
    return `<div class="o-note is-warn">${Fmt.esc(forecastError)}</div>`;
  }

  function liveRows() {
    const shop = StockShare.live();
    return shop && shop.code === data.code ? new Map(shop.rows.map((r) => [r.id, r])) : null;
  }

  function table() {
    const live = liveRows();
    const items = data.shop.items.map((i) => {
      const row = live && live.get(i.item_id);
      return row ? { ...i, quantity: row.stock, cost: row.price || i.cost } : i;
    });
    const scored = items.map((i) => {
      const f = data.forecasts[String(i.item_id)] || null;
      return { item: i, f, margin: margin(i), restock: restockAt(i) };
    });

    const byName = (a, b) => (a.item.name || "").localeCompare(b.item.name || "");
    const soonest = (x, y) => {
      if (x === null && y === null) return 0;
      if (x === null) return 1;
      if (y === null) return -1;
      return x - y;
    };
    const largest = (x, y) => {
      if (x === null && y === null) return 0;
      if (x === null) return 1;
      if (y === null) return -1;
      return y - x;
    };

    const typeRank = (row) => {
      const i = Data.ITEM_TYPES.indexOf(row.item.type);
      return i === -1 ? Data.ITEM_TYPES.length : i;
    };
    const grouped = sortKey === "category";

    scored.sort((a, b) => {
      if (sortKey === "name") return byName(a, b);
      if (grouped) {
        return (typeRank(a) - typeRank(b)) || largest(a.margin, b.margin) || byName(a, b);
      }
      if (sortKey === "stock") {
        return ((b.item.quantity || 0) - (a.item.quantity || 0)) || byName(a, b);
      }
      if (sortKey === "restock") return soonest(a.restock, b.restock) || byName(a, b);
      return largest(a.margin, b.margin) || byName(a, b);
    });

    const shown = expanded || grouped ? scored : scored.slice(0, ROW_CAP);
    const cats = {};
    if (grouped) {
      for (const { item } of scored) {
        const c = cats[item.type || ""] = cats[item.type || ""] || { n: 0, stocked: 0 };
        c.n += 1;
        if ((item.quantity || 0) > 0) c.stocked += 1;
      }
    }
    const seen = seenAt();
    const columns = data.landAt ? 7 : 8;
    let lastType;

    const rows = shown.map(({ item, f, margin: m, restock }) => {
      const cat = item.type || "";
      const head = grouped && cat !== lastType ? catHead(cat, cats[cat], columns) : "";
      lastType = cat;
      if (grouped && folded.has(cat)) return head;
      const qty = item.quantity || 0;
      const cap = Settings.get("capacity")
        + (item.type === Settings.get("extra_type") ? Settings.get("extra_slots") : 0);
      const ppm = Data.profitPerMinute(m, data.code, Settings.get("travel_type"), cap);
      const land = f ? landCell(f) : noForecast(item.item_id);
      const departAt = Tracking.boardAt(f, data.reasons[String(item.item_id)], data.code);
      const take = departAt && cap && item.cost
        ? `<span class="o-sub">Take ${Fmt.esc(Fmt.money(cap * item.cost))}</span>` : "";
      const mine = data.landAt ? (data.atLanding[String(item.item_id)] || null) : null;
      const yours = mine
        ? `${Fmt.esc(Fmt.hitPct(mine.hit))}%`
          + (mine.wait ? '<span class="o-sub">catch chance</span>'
            : mine.shelf ? `<span class="o-sub">${Fmt.esc(Fmt.count(mine.shelf))} on shelf</span>` : "")
        : '<span class="muted">—</span>';
      const board = departAt ? Fmt.board(departAt) : '<span class="muted">—</span>';
      const key = data.code + ":" + item.item_id;
      const on = Tracking.has(data.code, item.item_id);
      if (on) Tracking.note(data.code, item.item_id, departAt, item.cost);
      const bell = data.landAt ? ""
        : `<button type="button" class="o-bell" data-bell="${item.item_id}" data-at="${departAt || ""}"
             data-name="${Fmt.esc(item.name)}" data-cost="${item.cost || ""}" aria-pressed="${on}"
             title="${on ? "Board reminder on. You get an alert at every Board time." : "Remind me at Board time"}"
             aria-label="Remind me at Board time for ${Fmt.esc(item.name)}">${BELL_ICON}</button>`;
      const open = chartOpen === key;
      const chart = `<button type="button" class="o-chart" data-chart="${item.item_id}"
          aria-expanded="${open}" title="Stock history"
          aria-label="Stock history for ${Fmt.esc(item.name)}">${CHART_ICON}</button>`;
      return `${head}<tr>
        <td>${nameWith(item.name || "", chart)}
          <span class="o-sub">${Fmt.esc(item.type || "—")}</span></td>
        <td class="num">${qty > 0 ? `<span class="go">${Fmt.esc(Fmt.count(qty))}</span>`
                                  : '<span class="muted">0</span>'}
          <span class="o-sub">${Fmt.esc(Fmt.price(item.cost))}</span></td>
        ${data.landAt ? `<td class="num">${yours}</td>` : ""}
        <td class="num o-col-extra">${Fmt.restock(restock, qty, seen, restockUntil(item))}</td>
        <td class="num o-col-extra">${m === null
            ? PriceUI.hit("shops", item.item_id, item.name, item.market_value, '<span class="muted">—</span>')
            : `${PriceUI.hit("shops", item.item_id, item.name, item.market_value,
                `<span class="${m > 0 ? "go" : "muted"} money">${Fmt.esc(Fmt.price(m))}</span>`)}
               <span class="o-sub">${cap ? Fmt.esc(Fmt.money(m * cap) + " total") : "each"}</span>`}</td>
        <td class="o-col-extra">${Fmt.esc(Data.channel(item.item_id, item.market_value, item.sell_price) || "—")}</td>
        <td class="num o-col-extra">${ppm === null ? '<span class="muted">—</span>'
            : `<span class="${ppm > 0 ? "go" : "muted"} money">${Fmt.esc(Fmt.price(ppm))}</span>`}</td>
        ${data.landAt ? ""
          : `<td class="num">${bell}${board}${take}</td><td class="num">${land}</td>`}
      </tr>${PriceUI.row("shops", item.item_id, item.name, item.market_value, columns)}${
        open ? `<tr class="o-stock-row"><td colspan="${columns}">${historyPanel(item, key)}</td></tr>` : ""}`;
    });

    const more = !grouped && scored.length > ROW_CAP
      ? `<div class="o-acts"><button type="button" class="o-btn" data-act="expand">
           ${expanded ? "Show fewer" : "Show all " + scored.length}
         </button></div>`
      : "";

    return `<div class="o-scroll"><table>
      <thead><tr>
        <th>Item</th>
        <th class="num">Stock</th>
        ${data.landAt ? `<th class="num" title="Confidence and shelf when your flight lands">
          Land ${Fmt.esc(Fmt.clock(data.landAt))}</th>` : ""}
        <th class="num o-col-extra" title="When the shelf is expected to restock">Restock</th>
        <th class="num o-col-extra" title="Profit per item">Margin</th>
        <th class="o-col-extra" title="Best place to sell">Sell</th>
        <th class="num o-col-extra" title="Profit per minute of flight time">Profit/min</th>
        ${data.landAt ? ""
          : `<th class="num" title="When to leave Torn">Board</th>
             <th class="num" title="When to land abroad">Land</th>`}
      </tr></thead>
      <tbody>${rows.join("")}</tbody></table></div>${more}`;
  }

  function nameWith(name, button) {
    const cut = name.lastIndexOf(" ") + 1;
    return Fmt.esc(name.slice(0, cut))
      + `<span class="o-nowrap">${Fmt.esc(name.slice(cut))}${button}</span>`;
  }

  function historyDue() {
    if (!chartOpen || !data || !chartOpen.startsWith(data.code + ":")) return false;
    const h = histories.get(chartOpen);
    return !h || h.hours !== chartHours || Date.now() - h.at >= HISTORY_EVERY_MS;
  }

  async function loadHistory() {
    const key = chartOpen;
    if (!key || historyLoading) return;
    const [code, id] = key.split(":");
    const hours = chartHours;
    historyLoading = key;
    Panel.refresh("shops");
    try {
      const got = await Oracle.stockHistory(code, id, hours);
      histories.set(key, { hours, data: got, at: Date.now(), error: null });
    } catch (err) {
      histories.set(key, { hours, data: null, at: Date.now(), error: err.message });
    } finally {
      historyLoading = null;
      if (historyDue()) loadHistory();
      else Panel.refresh("shops");
    }
  }

  function historyPanel(item, key) {
    const h = histories.get(key);
    const span = chartHours === 24 ? "24 hours" : "3 days";
    const seg = [24, 72].map((n) => `<button type="button" data-hours="${n}"
        aria-pressed="${chartHours === n}">${n === 24 ? "24h" : "3d"}</button>`).join("");
    let body;
    if (h && h.hours === chartHours && h.data) body = stockChart(h.data, item);
    else if (h && h.hours === chartHours && h.error) body = `<div class="o-note is-warn">${Fmt.esc(h.error)}</div>`;
    else body = `<div class="o-note">Reading the history…</div>`;
    return `<div class="o-stock">
      <div class="o-stock-head"><span class="o-stock-title">${Fmt.esc(item.name)} stock, last ${span}</span>
        <span class="o-seg">${seg}</span></div>${body}</div>`;
  }

  function stockChart(d, item) {
    const now = Date.now();
    const t0 = d.since * 1000;
    const readAt = d.read_at * 1000;
    const band = data.restocks[String(item.item_id)];
    const from = band ? Date.parse(band.from || band.p50) : NaN;
    const to = band && band.to ? Date.parse(band.to) : NaN;
    const next = to > now && to - now <= 0.25 * (now - t0) ? [Math.max(from || now, now), to] : null;
    const tEnd = next ? next[1] + 0.02 * (now - t0) : now;
    const x = (t) => ((Math.min(Math.max(t, t0), tEnd) - t0) / (tEnd - t0) * 1000).toFixed(1);
    const pts = d.readings.map(([t, q]) => [t * 1000, q]);
    const top = Math.max(d.fill || 0, 1, ...pts.map((p) => p[1]));
    const y = (q) => (4 + (1 - q / top) * 96).toFixed(1);
    const parts = [];
    for (const t of ticks(t0, now)) {
      parts.push(`<line x1="${x(t.at)}" x2="${x(t.at)}" y1="0" y2="100" class="o-stock-grid"/>`);
    }
    pts.forEach(([t, q], i) => {
      if (q !== 0) return;
      const end = i + 1 < pts.length ? pts[i + 1][0] : readAt;
      parts.push(`<rect x="${x(t)}" y="0" width="${Math.max(1, x(end) - x(t)).toFixed(1)}" height="100" class="o-stock-empty"/>`);
    });
    if (next) {
      parts.push(`<rect x="${x(next[0])}" y="0" width="${Math.max(2, x(next[1]) - x(next[0])).toFixed(1)}" height="100" class="o-stock-next"/>`);
    }
    if (pts.length) {
      let line = `M${x(pts[0][0])},${y(pts[0][1])}`;
      for (const [t, q] of pts.slice(1)) line += `H${x(t)}V${y(q)}`;
      line += `H${x(readAt)}`;
      parts.push(`<path d="${line}V${y(0)}H${x(pts[0][0])}Z" class="o-stock-fill"/>`,
                 `<path d="${line}" class="o-stock-line"/>`);
    }
    if (next) parts.push(`<line x1="${x(now)}" x2="${x(now)}" y1="0" y2="100" class="o-stock-now"/>`);
    const labels = ticks(t0, now).map((t) => {
      const left = x(t.at) / 10;
      return left < 6 || left > 94 ? "" : `<span style="left:${left}%">${Fmt.esc(t.label)}</span>`;
    }).join("");
    const plot = `<div class="o-stock-plot">
      <div class="o-stock-y"><span>${Fmt.esc(Fmt.count(top))}</span><span>0</span></div>
      <div class="o-stock-area"><svg viewBox="0 0 1000 100" preserveAspectRatio="none" aria-hidden="true">${parts.join("")}</svg>
        <div class="o-stock-x">${labels}</div></div></div>`;
    return plot + stockStats(d, now) + `<div class="o-stock-key">
      <span><i class="is-stock"></i>Stock</span><span><i class="is-empty"></i>Empty</span>
      ${next ? '<span><i class="is-next"></i>Expected restock</span>' : ""}</div>`;
  }

  function ticks(t0, t1) {
    const day = t1 - t0 > 30 * HOUR_MS;
    const step = day ? 24 * HOUR_MS : 3 * HOUR_MS;
    const start = new Date(t0);
    start.setHours(0, 0, 0, 0);
    const out = [];
    for (let at = start.getTime(); at <= t1; at += step) {
      if (at <= t0) continue;
      out.push({ at, label: day ? new Date(at).toLocaleDateString([], { weekday: "short" }) : hourLabel(at) });
    }
    return out;
  }

  function hourLabel(at) {
    if (Settings.get("clock_24h")) return Fmt.clock(at);
    return new Date(at).toLocaleTimeString([], { hour: "numeric", hour12: true });
  }

  function stockStats(d, now) {
    const avg = (list) => list.reduce((a, b) => a + b, 0) / list.length;
    const sold = d.cycles.map((c) => c.sold_in_s).filter((v) => v !== null);
    const lines = [];
    if (!d.cycles.length) lines.push("No restock seen in this time.");
    else {
      lines.push(Fmt.esc(Fmt.plural(d.cycles.length, "restock")));
      if (sold.length) lines.push(`Sells out in <b>${Fmt.esc(Fmt.duration(avg(sold) * 1000))}</b> on average`);
      lines.push(`Empty for <b>${Fmt.esc(Fmt.duration(avg(d.cycles.map((c) => c.empty_s)) * 1000))}</b> before each restock`);
    }
    if (d.covered_from - d.since > 3600) {
      lines.push(`Readings start ${Fmt.esc(Fmt.ago(now - d.covered_from * 1000))}`);
    }
    return `<div class="o-stock-stats">${lines.map((l) => `<span>${l}</span>`).join("")}</div>`;
  }

  function landCell(f) {
    const at = Date.parse(f.land_at);
    const clock = `<span class="clock">${Fmt.esc(Fmt.clock(at))}</span>`;
    const pct = Fmt.hitPct(f.hit);
    if (!f.aimed) {
      return clock + `<span class="o-sub">${f.shelf === null ? "" :
        Fmt.esc(Fmt.count(f.shelf)) + " on shelf · "}${Fmt.esc(pct)}% confidence</span>`;
    }
    const w = f.upcoming && f.upcoming.find((u) => u.wait);
    const missed = !!w && at > Date.parse(w.land_at) + 60_000;
    const tone = pct >= 85 ? "" : pct >= 70 ? "warn" : "bad";
    const chance = pct + "% catch chance";
    return clock + `<span class="o-sub">${missed ? "Start missed" : "Wait for restock"} · `
      + `${tone ? `<span class="${tone}">${Fmt.esc(chance)}</span>` : Fmt.esc(chance)}</span>`;
  }

  function catHead(cat, c, columns) {
    const open = !folded.has(cat);
    const stock = c.stocked ? c.stocked + " in stock" : "none in stock";
    return `<tr class="o-cat${open ? "" : " is-folded"}"><td colspan="${columns}">
      <button type="button" class="o-cat-btn" data-act="fold" data-cat="${encodeURIComponent(cat)}"
        aria-expanded="${open}">
        <span class="o-cat-name">${Fmt.esc(cat || "No category")}</span>
        <span class="o-cat-count">${Fmt.esc(Fmt.plural(c.n, "item"))} · ${Fmt.esc(stock)}</span>
      </button></td></tr>`;
  }

  function restockAt(item) {
    const band = data.restocks[String(item.item_id)];
    const src = (band && (band.from || band.p50)) || item.restock_at;
    const at = src ? Date.parse(src) : null;
    return at && !isNaN(at) ? at : null;
  }

  function restockUntil(item) {
    const band = data.restocks[String(item.item_id)];
    const at = band && band.to ? Date.parse(band.to) : null;
    return at && !isNaN(at) ? at : null;
  }

  function noForecast(itemId) {
    const reason = data.reasons[String(itemId)];
    if (!reason) return '<span class="muted">—</span>';
    if (reason.reason === "no_restock_estimate") {
      return '<span class="muted" title="No recorded restock yet.">no restock seen</span>';
    }
    if (reason.reason === "no_depletion") {
      return '<span class="muted" title="No recorded depletion yet.">no depletion seen</span>';
    }
    if (reason.best_at) return Fmt.bestLanding(reason);
    return `<span class="muted" title="No landing in the next ${Fmt.esc(data.horizonHours || 24)} hours finds stock.">—</span>`;
  }

  function seenAt() {
    if (liveRows()) return Date.now();
    const at = data.shop.observed_at ? Date.parse(data.shop.observed_at) : NaN;
    return isNaN(at) ? null : at;
  }

  function footer() {
    if (liveRows()) return `<div class="o-note">Stock and prices are live from this page.</div>`;
    const seen = seenAt();
    const src = data.shop.source ? " · via " + data.shop.source : "";
    if (seen === null) {
      return `<div class="o-note is-warn">No stock data has been reported for this shop yet.</div>`;
    }
    const age = Date.now() - seen;
    const stale = age > Fmt.STALE_SHELF_MS;
    return `<div class="o-note${stale ? " is-warn" : ""}">Shelf checked
      <b>${Fmt.esc(Fmt.ago(age))}</b>${Fmt.esc(src)}.
      ${stale ? "Some stock may be gone." : ""}</div>`;
  }

  function wireChrome(el) {
    const pick = el.querySelector('[data-act="country"]');
    if (pick) pick.addEventListener("change", () => {
      country = picked = pick.value;
      data = null;
      load(true);
      Assist.paint();
    });
    const sort = el.querySelector('[data-act="sort"]');
    if (sort) sort.addEventListener("change", () => { sortKey = sort.value; Panel.refresh("shops"); });
    const fly = el.querySelector('[data-act="fly"]');
    if (fly) {
      fly.addEventListener("click", () => {
        if (!Page.preselect(currentCountry())) {
          Panel.flash("Torn's destination list is not on this page.", "warn", "shops");
        }
      });
    }
  }

  function wireBody(body) {
    PriceUI.wire(body);
    const expand = body.querySelector('[data-act="expand"]');
    if (expand) expand.addEventListener("click", () => { expanded = !expanded; Panel.refresh("shops"); });
    for (const btn of body.querySelectorAll("[data-bell]")) {
      btn.addEventListener("click", () => {
        Tracking.toggle(data.code, btn.dataset.bell, btn.dataset.name,
                        Number(btn.dataset.at) || null, Number(btn.dataset.cost) || null);
        Panel.refresh("shops", true);
        Panel.refresh("plan");
      });
    }
    for (const btn of body.querySelectorAll("[data-chart]")) {
      btn.addEventListener("click", () => {
        const key = data.code + ":" + btn.dataset.chart;
        chartOpen = chartOpen === key ? null : key;
        if (historyDue()) loadHistory();
        Panel.refresh("shops", true);
      });
    }
    for (const btn of body.querySelectorAll("[data-hours]")) {
      btn.addEventListener("click", () => {
        chartHours = Number(btn.dataset.hours);
        if (historyDue()) loadHistory();
        Panel.refresh("shops", true);
      });
    }
    for (const btn of body.querySelectorAll('[data-act="fold"]')) {
      btn.addEventListener("click", () => {
        const cat = decodeURIComponent(btn.dataset.cat);
        if (!folded.delete(cat)) folded.add(cat);
        Env.write(FOLD_KEY, [...folded]);
        Panel.refresh("shops");
      });
    }
  }

  return {
    id: "shops", label: "Shops", render, tick: Fmt.tickLive, load, follow,
    picked: () => picked,
    badge: () => null,
    refresh: (force) => { load(force); if (historyDue()) loadHistory(); }, refreshEvery: SHOP_EVERY_MS,
  };
})();

const ViewMuseum = (() => {
  "use strict";

  const STORE = "museum_ref";
  const REFERENCE_MS = 24 * 3600_000;
  const COUNTS_MS = 15 * 60_000;
  const IDS_PER_CALL = 50;
  const PAGE = 250;

  const INVENTORY_CATS = new Set(["Collectible", "Clothing", "Other", "Tool", "Melee",
    "Defensive", "Material", "Car", "Primary", "Secondary", "Book", "Special",
    "Supply Pack", "Temporary", "Enhancer", "Artifact", "Flower", "Booster", "Medical",
    "Candy", "Jewelry", "Alcohol", "Plushie", "Drug", "Energy Drink"]);

  const OPEN_STORE = "museum_open";
  const openSets = new Set([].concat(Env.read(OPEN_STORE, []) || []));

  let counts = null;
  let loading = false;
  let error = null;

  const catOf = (item) => INVENTORY_CATS.has(item.type) ? item.type
    : INVENTORY_CATS.has(item.sub_type) ? item.sub_type : null;

  async function reference() {
    const kept = Env.read(STORE, null);
    if (kept && kept.sets && Date.now() - kept.at < REFERENCE_MS) return kept;

    const museum = await Torn.get("torn/museum", { ttl: 0 });
    const sets = (museum.museum || []).map((s) => ({
      name: s.name, points: s.points, items: (s.items || []).map(Number),
    }));
    if (!sets.length) throw new Error("Torn sent no museum sets. Try again later.");
    const ids = [...new Set(sets.flatMap((s) => s.items))];
    const items = {};
    for (let n = 0; n < ids.length; n += IDS_PER_CALL) {
      const chunk = ids.slice(n, n + IDS_PER_CALL);
      const payload = await Torn.get("torn/" + chunk.join(",") + "/items", { ttl: 0 });
      for (const it of payload.items || []) {
        items[it.id] = {
          name: it.name,
          type: it.type,
          sub_type: it.sub_type || null,
          shops: ((it.value && it.value.shops) || [])
            .filter((s) => s.country !== "Torn" || (s.buy_price !== null && s.buy_price !== undefined))
            .map((s) => ({ country: s.country, shop: s.shop })),
        };
      }
    }
    const ref = { at: Date.now(), sets, items };
    Env.write(STORE, ref);
    return ref;
  }

  async function inventory(cat) {
    const have = {};
    let asOf = null;
    for (let offset = 0; ; offset += PAGE) {
      const payload = await Torn.get("user/inventory", { params: { cat, limit: PAGE, offset }, ttl: 0 });
      const inv = payload.inventory || {};
      const list = inv.items || [];
      if (inv.timestamp) asOf = inv.timestamp * 1000;
      for (const it of list) {
        if (it.faction_owned) continue;
        have[it.id] = (have[it.id] || 0) + (Number(it.amount) || 0);
      }
      const next = payload._metadata && payload._metadata.links && payload._metadata.links.next;
      if (list.length < PAGE || !next) break;
    }
    return { have, asOf };
  }

  async function displayCase() {
    const have = {};
    let offset = 0;
    for (let page = 0; page < 50; page++) {
      const payload = await Torn.get("user/display", { params: { limit: 100, offset }, ttl: 0 });
      const list = payload && payload.display && payload.display.items;
      if (!Array.isArray(list)) throw new Error("No display case in Torn's answer.");
      for (const e of list) {
        const id = Number(e.id);
        const n = Number(e.quantity);
        if (id && n) have[id] = (have[id] || 0) + n;
      }
      const next = payload._metadata && payload._metadata.links && payload._metadata.links.next;
      const at = next ? Number(new URL(next).searchParams.get("offset")) : NaN;
      if (!list.length || !(at > offset)) break;
      offset = at;
    }
    return have;
  }

  async function load() {
    if (loading || !Torn.haveKey()) return;
    loading = true;
    error = null;
    Panel.refresh("museum");
    try {
      const ref = await reference();
      const sets = ref.sets.filter((set) => flown(set, ref));
      const ids = new Set(sets.flatMap((set) => set.items));
      const cats = [...new Set([...ids].map((id) => catOf(ref.items[id])).filter(Boolean))];
      const [shown, ...reads] = await Promise.allSettled([displayCase(), ...cats.map(inventory)]);
      const failed = reads.find((r) => r.status === "rejected");
      if (failed) throw failed.reason;

      const have = {};
      let asOf = null;
      for (const r of reads) {
        for (const [id, n] of Object.entries(r.value.have)) have[id] = (have[id] || 0) + n;
        if (r.value.asOf && (asOf === null || r.value.asOf < asOf)) asOf = r.value.asOf;
      }
      if (shown.status === "fulfilled") {
        for (const [id, n] of Object.entries(shown.value)) have[id] = (have[id] || 0) + n;
      } else {
        Env.log.warn("display case read failed", shown.reason && shown.reason.message);
      }
      counts = { ref, sets, have, asOf, displayRead: shown.status === "fulfilled" };
    } catch (err) {
      error = err.message || String(err);
    } finally {
      loading = false;
      Panel.refresh("museum");
    }
  }

  function flown(set, ref) {
    const shops = set.items.map((id) => (ref.items[id] && ref.items[id].shops) || []);
    return shops.every((list) => list.length) && shops.some((list) => list.some((s) => s.country !== "Torn"));
  }

  function where(item) {
    return item.shops.map((s) => {
      const code = Data.CODE_BY_NAME[String(s.country || "").toLowerCase()];
      return code
        ? `<button type="button" class="o-link" data-shops="${code}">${Flags.place(code)}</button>`
        : Fmt.esc(s.shop || s.country || "");
    }).join(", ");
  }

  function tally(set, ref, have) {
    const rows = set.items.map((id) => {
      const item = ref.items[id] || {};
      return { id, item, n: catOf(item) ? (have[id] || 0) : null };
    });
    const known = rows.every((r) => r.n !== null);
    return {
      set, rows,
      ready: known ? Math.min(...rows.map((r) => r.n)) : null,
      missing: rows.filter((r) => r.n === 0).length,
    };
  }

  function setFold(t) {
    const { set, ready, missing } = t;
    const rows = t.rows.slice().sort((a, b) => (a.n ?? -1) - (b.n ?? -1)
      || String(a.item.name || "").localeCompare(String(b.item.name || "")));

    const state = ready === null ? '<span class="muted">Count unknown</span>'
      : ready > 0 ? `<span class="go">${Fmt.esc(Fmt.plural(ready, "set"))} ready · ${
        Fmt.esc(Fmt.count(ready * set.points))} points</span>`
        : `<span class="muted">${Fmt.esc(Fmt.plural(missing, "item"))} missing</span>`;
    const body = rows.map((r) => {
      const short = r.n === null || r.n === ready;
      return `<tr${short ? "" : ' class="o-spare"'}>
        <td>${Fmt.esc(r.item.name || "Item " + r.id)}</td>
        <td>${where(r.item)}</td>
        <td class="num">${r.n === null ? '<span class="muted">?</span>'
          : short ? `<span class="warn">${Fmt.esc(Fmt.count(r.n))}</span>` : Fmt.esc(Fmt.count(r.n))}</td>
      </tr>`;
    }).join("");

    return `<details class="o-sect o-mset" data-set="${Fmt.esc(set.name)}"${
      openSets.has(set.name) ? " open" : ""}>
      <summary><span class="o-sect-text">
          <span class="o-sect-title">${Fmt.esc(set.name)}</span>
          <span class="o-sect-hint">${Fmt.esc(Fmt.count(set.points))} points per set</span></span>
        <span class="o-mset-state">${state}</span></summary>
      <div class="o-sect-body"><table class="o-set">
        <colgroup><col><col class="o-set-where"><col class="o-set-n"></colgroup>
        <tbody>${body}</tbody></table></div>
    </details>`;
  }

  function render(el) {
    if (!Torn.haveKey()) {
      el.innerHTML = `<div class="o-empty">
        <p><b>Add your Torn API key to see your museum sets.</b></p>
        <button type="button" class="o-btn is-primary" data-gate="settings">Add API key</button>
      </div>`;
      Gate.wire(el);
      return;
    }
    if (!counts) {
      el.innerHTML = error ? `<div class="o-note is-warn">${Fmt.esc(error)}</div>`
        : `<div class="o-empty">Reading your museum sets…</div>`;
      return;
    }

    const notes = [];
    if (error) notes.push(`<div class="o-note is-warn">${Fmt.esc(error)}</div>`);
    if (!counts.displayRead) {
      notes.push('<div class="o-note is-warn">Display case not read. Counts are inventory only.</div>');
    }
    if (counts.asOf) {
      notes.push(`<div class="o-note">Torn updates these counts once an hour. Last update ${
        Fmt.esc(Fmt.clock(counts.asOf))}.</div>`);
    }
    if (!counts.sets.length) {
      el.innerHTML = '<div class="o-empty">No museum set can be bought by flying.</div>' + notes.join("");
      return;
    }

    const tallies = counts.sets.map((s) => tally(s, counts.ref, counts.have))
      .sort((a, b) => (b.ready || 0) - (a.ready || 0) || a.missing - b.missing);
    const sets = tallies.reduce((n, t) => n + (t.ready || 0), 0);
    const points = tallies.reduce((n, t) => n + (t.ready || 0) * t.set.points, 0);
    const allOpen = tallies.every((t) => openSets.has(t.set.name));
    const head = `<div class="o-mhead">
      <span>${sets ? `<b class="go">${Fmt.esc(Fmt.plural(sets, "set"))} ready</b> · ${
        Fmt.esc(Fmt.count(points))} points` : '<span class="muted">No set ready yet</span>'}</span>
      <button type="button" class="o-link" data-folds="${allOpen ? "close" : "open"}">${
        allOpen ? "Collapse all" : "Expand all"}</button>
    </div>`;
    el.innerHTML = head + `<div class="o-sets">${tallies.map(setFold).join("")}</div>` + notes.join("");
    wire(el);
  }

  function remember() {
    Env.write(OPEN_STORE, [...openSets]);
  }

  function wire(el) {
    for (const fold of el.querySelectorAll("details[data-set]")) {
      fold.addEventListener("toggle", () => {
        if (fold.open) openSets.add(fold.dataset.set); else openSets.delete(fold.dataset.set);
        remember();
      });
    }
    const all = el.querySelector("[data-folds]");
    if (all) {
      all.addEventListener("click", () => {
        openSets.clear();
        if (all.dataset.folds === "open") counts.sets.forEach((set) => openSets.add(set.name));
        remember();
        Panel.refresh("museum");
      });
    }
    for (const btn of el.querySelectorAll("[data-shops]")) {
      btn.addEventListener("click", () => {
        ViewShops.follow(btn.dataset.shops);
        Panel.show("shops");
      });
    }
  }

  return {
    id: "museum", label: "Museum", render, tick: () => { }, badge: () => null,
    refresh: () => load(), refreshEvery: COUNTS_MS,
  };
})();

const ViewWatches = (() => {
  "use strict";

  let rows = null;
  let loading = false;
  let error = null;
  let adding = false;

  const form = { country: null, itemId: "", onRestock: true, onSoldout: false };
  let shelf = { code: null, items: null, error: null, loading: false };

  function resetForm() {
    form.country = Settings.planCountries()[0] || "mex";
    form.itemId = "";
    form.onRestock = true;
    form.onSoldout = false;
    shelf = { code: null, items: null, error: null, loading: false };
  }

  async function load(force) {
    if (!Oracle.haveToken()) { rows = null; return; }
    if (loading) return;
    if (!force && rows && Date.now() - (rows.at || 0) < 45_000) return;
    loading = true;
    error = null;
    try {
      await Account.load();
      let list;
      try {
        list = (await Oracle.board({ travel: Settings.get("travel_type") })).watches || [];
      } catch (err) {
        if (err.code !== "premium_required") throw err;
        list = await Oracle.watches();
      }
      rows = { list, at: Date.now() };
    } catch (err) {
      error = err.message;
    } finally {
      loading = false;
      Panel.refresh("watches");
    }
  }

  function badge() {
    return rows && rows.list.length ? rows.list.length : null;
  }

  function render(el) {
    if (!Oracle.haveToken()) {
      el.innerHTML = Gate.account("get restock alerts", true);
      Gate.wire(el);
      return;
    }

    if (loading && !rows) { el.innerHTML = `<div class="o-empty">Loading watches…</div>`; return; }
    if (!rows && !error) { el.innerHTML = `<div class="o-empty">No data loaded.</div>`; load(); return; }

    if (Account.knownWithoutDiscord()) {
      el.innerHTML = Gate.discord("Restock alerts")
        + (rows && rows.list.length ? existing() : "");
      wire(el);
      return;
    }

    if (error) { el.innerHTML = `<div class="o-note is-warn">${Fmt.esc(error)}</div>` + adder(); wire(el); return; }

    if (!rows.list.length) {
      el.innerHTML = `<div class="o-empty">Watch an item to get a Discord alert
        when it restocks.</div>` + adder();
      wire(el);
      return;
    }

    el.innerHTML = existing() + adder();
    wire(el);
  }

  function ordered(list) {
    const travel = Settings.get("travel_type");
    const rate = (w) => Data.profitPerMinute(
      Data.margin(w.item_id, w.market_value, w.sell_price, w.cost), w.country, travel, 1);
    return list.map((w) => ({ w, r: rate(w) }))
      .sort((a, b) => (a.r === null) - (b.r === null) || (b.r || 0) - (a.r || 0)
        || (a.w.name || "").localeCompare(b.w.name || ""))
      .map((x) => x.w);
  }

  function existing() {
    const body = ordered(rows.list).map((w) => {
      const band = w.restock || {};
      const due = Date.parse(band.from || band.p50 || w.predicted_restock_at) || null;
      const until = Date.parse(band.to) || null;
      const seen = w.observed_at ? Date.parse(w.observed_at) : null;
      const f = w.forecast;
      const reason = w.reason;
      const flightMin = Data.flightMinutes(w.country, Settings.get("travel_type"));
      const fallbackDepart = (flightMin !== null && reason && reason.best_at)
        ? Date.parse(reason.best_at) - flightMin * 60_000
        : null;
      const departAt = f && f.depart_at ? Date.parse(f.depart_at) : fallbackDepart;
      const cap = Settings.get("capacity");
      const ppm = Data.profitPerMinute(Data.margin(w.item_id, w.market_value, w.sell_price, w.cost),
        w.country, Settings.get("travel_type"), cap);
      const take = departAt && cap && w.cost
        ? `<span class="o-sub">Take ${Fmt.esc(Fmt.money(cap * w.cost))}</span>` : "";
      const board = departAt ? Fmt.board(departAt) : '<span class="muted">—</span>';
      let land;
      if (f && f.land_at) {
        land = `<span class="clock">${Fmt.esc(Fmt.clock(Date.parse(f.land_at)))}</span>`
          + `<span class="o-sub">${f.shelf === null
               ? Fmt.esc(Fmt.hitPct(f.hit)) + "% confidence"
               : Fmt.esc(Fmt.count(f.shelf)) + " on shelf · " + Fmt.esc(Fmt.hitPct(f.hit)) + "% confidence"}</span>`;
      } else if (reason && reason.best_at) {
        land = Fmt.bestLanding(reason);
      } else if (reason && reason.reason === "no_restock_estimate") {
        land = '<span class="muted" title="No recorded restock yet.">no restock seen</span>';
      } else if (reason && reason.reason === "no_depletion") {
        land = '<span class="muted" title="No recorded depletion yet.">no depletion seen</span>';
      } else {
        land = '<span class="muted">—</span>';
      }
      return `<tr>
        <td>${Fmt.esc(w.name)}
          <span class="o-sub">${Flags.place(w.country)}</span></td>
        <td class="num">${(w.quantity || 0) > 0
            ? `<span class="go">${Fmt.esc(Fmt.count(w.quantity))}</span>`
            : '<span class="muted">0</span>'}
          <span class="o-sub">${Fmt.esc(Fmt.price(w.cost))}</span></td>
        <td class="num">${Fmt.restock(due, w.quantity || 0, seen, until)}</td>
        <td class="num o-col-extra">${ppm === null ? '<span class="muted">—</span>'
            : `<span class="${ppm > 0 ? "go" : "muted"} money">${Fmt.esc(Fmt.price(ppm))}</span>`}</td>
        <td class="num">${board}${take}</td>
        <td class="num">${land}</td>
        <td class="num"><button type="button" class="o-icon" data-act="remove"
              data-id="${w.id}" title="Stop watching">&times;</button></td>
      </tr>`;
    });

    return `<div class="o-scroll"><table>
      <thead><tr><th>Item</th><th class="num">Stock</th>
        <th class="num" title="When the shelf is expected to restock">Restock</th>
        <th class="num o-col-extra" title="Profit per minute of flight time">Profit/min</th>
        <th class="num" title="When to leave Torn">Board</th>
        <th class="num"
            title="When to land abroad">Land</th>
        <th></th></tr></thead>
      <tbody>${body.join("")}</tbody></table></div>`;
  }

  function adder() {
    if (!adding) {
      return `<div class="o-acts">
        <button type="button" class="o-btn is-primary" data-act="add">Watch an item</button>
      </div>`;
    }
    const countries = Data.list().map((c) =>
      `<option value="${c.code}"${c.code === form.country ? " selected" : ""}
        >${Fmt.esc(c.name)}</option>`).join("");
    return `<div class="o-group" style="margin-top:10px">
      <h4>New watch</h4>
      <div class="o-field">
        <span class="o-field-label">Country</span>
        <select data-field="country">${countries}</select>
      </div>
      <div class="o-field">
        <span class="o-field-label">Item</span>
        <select data-field="item">${itemOptions()}</select>
      </div>
      <div class="o-field">
        <span class="o-field-label">Tell me when</span>
        <span>
          <label><input type="checkbox" data-field="on_restock"${form.onRestock ? " checked" : ""}> it restocks</label>
          <label style="margin-left:8px"><input type="checkbox" data-field="on_soldout"${form.onSoldout ? " checked" : ""}> it sells out</label>
        </span>
      </div>
      <div class="o-acts">
        <button type="button" class="o-btn is-primary" data-act="save">Add</button>
        <button type="button" class="o-btn" data-act="cancel">Cancel</button>
      </div>
    </div>`;
  }

  function itemOptions() {
    if (shelf.loading) return `<option value="">Reading the shelf…</option>`;
    if (shelf.error) return `<option value="">Could not read the shelf</option>`;
    if (!shelf.items || !shelf.items.length) return `<option value="">Nothing on this shelf</option>`;
    return shelf.items.map((i) =>
      `<option value="${i.item_id}"${String(i.item_id) === String(form.itemId) ? " selected" : ""}
        >${Fmt.esc(i.name)}</option>`).join("");
  }

  async function loadShelf() {
    if (shelf.code === form.country) return;
    shelf = { code: form.country, items: null, error: null, loading: true };
    const want = form.country;
    Panel.refresh("watches");
    try {
      const shop = await Oracle.shop(want);
      const items = shop.items.slice().sort((a, b) => (a.name || "").localeCompare(b.name || ""));
      if (shelf.code !== want) return;
      shelf = { code: want, items, error: null, loading: false };
      if (!form.itemId && items.length) form.itemId = items[0].item_id;
    } catch (err) {
      if (shelf.code !== want) return;
      shelf = { code: want, items: null, error: err.message, loading: false };
    }
    Panel.refresh("watches");
  }

  function wire(el) {
    for (const btn of el.querySelectorAll("[data-act]")) {
      btn.addEventListener("click", async () => {
        const act = btn.dataset.act;
        if (act === "add") { adding = true; resetForm(); Panel.refresh("watches"); }
        else if (act === "cancel") { adding = false; Panel.refresh("watches"); }
        else if (act === "remove") {
          try { await Oracle.removeWatch(btn.dataset.id); load(true); }
          catch (err) { error = err.message; Panel.refresh("watches"); }
        } else if (act === "save") {
          if (!form.itemId) return;
          try {
            const res = await Oracle.addWatch({
              country: form.country,
              item_id: Number(form.itemId),
              travel_type: Settings.get("travel_type"),
              on_restock: form.onRestock,
              on_soldout: form.onSoldout,
            });
            if (res && res.delivery === "none") Account.forget();
            adding = false;
            load(true);
          } catch (err) {
            error = err.message;
            Panel.refresh("watches");
          }
        }
      });
    }

    const country = el.querySelector('[data-field="country"]');
    if (country) {
      country.addEventListener("change", () => {
        form.country = country.value;
        form.itemId = "";
        loadShelf();
      });
      loadShelf();
    }
    const item = el.querySelector('[data-field="item"]');
    if (item) item.addEventListener("change", () => { form.itemId = item.value; });
    for (const name of ["on_restock", "on_soldout"]) {
      const box = el.querySelector('[data-field="' + name + '"]');
      if (box) {
        box.addEventListener("change", () => {
          if (name === "on_restock") form.onRestock = box.checked;
          else form.onSoldout = box.checked;
        });
      }
    }
  }

  return {
    id: "watches", label: "Watches", render, tick: Fmt.tickLive, load, badge,
    refresh: (force) => load(force), refreshEvery: 120_000,
  };
})();

const ViewItems = (() => {
  "use strict";

  const LISTINGS = 5;

  let query = "";
  let result = null;
  let loading = false;
  let error = null;
  let catalogue = null;

  async function ensureCatalogue() {
    if (catalogue) return catalogue;
    const payload = await Torn.items();
    const items = payload.items || payload;
    catalogue = [];
    if (Array.isArray(items)) {
      for (const it of items) catalogue.push({ id: it.id, name: it.name, item: it });
    } else {
      for (const [id, it] of Object.entries(items || {})) {
        catalogue.push({ id: Number(id), name: it.name, item: it });
      }
    }
    return catalogue;
  }

  function findEntry(list, q) {
    const id = Number(q);
    if (isFinite(id) && id > 0) return list.find((e) => e.id === id) || null;
    const low = q.toLowerCase();
    const rank = (name) => {
      const n = (name || "").toLowerCase();
      if (n === low) return 0;
      if (n.startsWith(low)) return 1;
      if (n.includes(low)) return 2;
      return 3;
    };
    let best = null;
    let bestRank = 3;
    for (const entry of list) {
      const r = rank(entry.name);
      if (r === 3) continue;
      if (r < bestRank || (r === bestRank && best && entry.id < best.id)) {
        best = entry;
        bestRank = r;
      }
    }
    return best;
  }

  async function run() {
    const q = query.trim();
    if (!q) return;
    loading = true;
    error = null;
    result = null;
    Panel.refresh("items", true);
    try {
      const list = await ensureCatalogue();
      const entry = findEntry(list, q);
      if (!entry) throw new Error("Item not found.");

      const [mkt, stock, bazaar] = await Promise.allSettled([
        Torn.itemMarket(entry.id, LISTINGS),
        Oracle.haveToken() ? Oracle.itemStock(entry.id) : Promise.resolve(null),
        Bazaar.book(entry.id, true),
      ]);
      result = {
        entry,
        market: mkt.status === "fulfilled" ? mkt.value : null,
        stock: stock.status === "fulfilled" ? stock.value : null,
        stockError: stock.status === "rejected" ? stock.reason.message : null,
        bazaar: bazaar.status === "fulfilled" ? bazaar.value : null,
      };
    } catch (err) {
      error = err.message;
    } finally {
      loading = false;
      Panel.refresh("items", true);
    }
  }

  function stamp(iso) {
    if (!iso) return null;
    const ms = Date.parse(iso);
    return isNaN(ms) ? null : ms;
  }

  function render(el) {
    if (!Torn.haveKey()) {
      el.innerHTML = `<div class="o-empty">
        <p style="margin:0 0 8px"><b>Add your Torn API key to look up items.</b></p>
        <p style="margin:0 0 12px;font-size:11px">Item names, market values, and listings are read directly from Torn with your key.</p>
        <button type="button" class="o-btn is-primary" data-gate="settings">Add API key</button>
      </div>`;
      Gate.wire(el);
      return;
    }

    const head = `<div class="o-acts" style="margin-top:0">
      <input type="text" data-act="query" class="o-grow" placeholder="Item name or id"
             value="${Fmt.esc(query)}">
      <button type="button" class="o-btn is-primary" data-act="go">Search</button>
    </div>`;

    let body = "";
    if (loading) body = `<div class="o-empty">Searching…</div>`;
    else if (error) body = `<div class="o-note is-warn">${Fmt.esc(error)}</div>`;
    else if (result) body = itemCard(result) + shelves(result) + listings(result);
    else body = `<div class="o-empty">Search for an item to see its cheapest listings in Torn and its foreign stock.</div>`;

    el.innerHTML = head + body;
    wire(el);
  }

  function sellField(r) {
    if (Settings.get("sell_to") === "city") return "";
    const it = r.entry.item || {};
    const id = Number(r.entry.id);
    const name = it.name || r.entry.name;
    const mv = it.value && it.value.market_price;
    const sell = Data.playerSell(id, mv);
    return `<div class="o-field"><span class="o-field-label">Your sell price</span>
        <span>${PriceUI.hit("items", id, name, mv,
          `<span class="money">${Fmt.esc(Fmt.price(sell))}</span>`)}</span></div>
      ${PriceUI.editor("items", id, name, mv)}`;
  }

  function itemCard(r) {
    const it = r.entry.item || {};
    return `<div class="o-group">
      <h4>${Fmt.esc(it.name || r.entry.name)}</h4>
      <div class="o-field"><span class="o-field-label">Type</span>
        <span>${Fmt.esc(it.type || "—")}</span></div>
      <div class="o-field"><span class="o-field-label">Market value</span>
        <span class="money">${Fmt.esc(Fmt.price(it.value && it.value.market_price))}</span></div>
      ${sellField(r)}
      <div class="o-field"><span class="o-field-label">Circulation</span>
        <span>${Fmt.esc(Fmt.count(it.circulation))}</span></div>
    </div>`;
  }

  function shelves(r) {
    if (!Oracle.haveToken()) {
      return `<div class="o-group"><h4>Foreign shops</h4>
        <div class="o-note">Sign in with a free account in Settings to see foreign shops.</div></div>`;
    }
    if (r.stockError) {
      return `<div class="o-group"><h4>Foreign shops</h4>
        <div class="o-note is-warn">${Fmt.esc(r.stockError)}</div></div>`;
    }
    const list = (r.stock && r.stock.shelves) || [];
    if (!list.length) {
      return `<div class="o-group"><h4>Foreign shops</h4>
        <div class="o-note">No foreign shop carries this item.</div></div>`;
    }

    const value = (r.entry.item && r.entry.item.value) || {};
    const travel = Settings.get("travel_type");
    const capacity = Settings.get("capacity");

    const scored = list.map((s) => {
      const perItem = Data.margin(Number(r.entry.id), value.market_price, value.sell_price, s.cost);
      return { s, ppm: Data.profitPerMinute(perItem, s.country, travel, capacity) };
    });

    scored.sort((a, b) => {
      if (a.ppm === null && b.ppm === null) return (a.s.country || "").localeCompare(b.s.country || "");
      if (a.ppm === null) return 1;
      if (b.ppm === null) return -1;
      if (a.ppm !== b.ppm) return b.ppm - a.ppm;
      return (a.s.country || "").localeCompare(b.s.country || "");
    });

    const rows = scored.map(({ s, ppm }) => {
      const qty = s.quantity || 0;
      const restock = Fmt.restock(stamp(s.restock_at), qty,
                                  stamp(s.observed_at));
      const flight = Data.flightMinutes(s.country, travel);
      return `<tr>
        <td>${Flags.place(s.country)}
          <span class="o-sub">${flight ? Fmt.esc(flight + " min each way") : ""}</span></td>
        <td class="num">${qty > 0
            ? `<span class="go">${Fmt.esc(Fmt.count(qty))}</span>`
            : '<span class="muted">0</span>'}</td>
        <td class="num o-col-mid money">${Fmt.esc(Fmt.price(s.cost))}</td>
        <td class="num">${ppm === null ? '<span class="muted">—</span>'
            : `<span class="${ppm > 0 ? "go" : "muted"} money">${Fmt.esc(Fmt.price(ppm))}</span>`}</td>
        <td class="num">${restock}</td>
      </tr>`;
    });

    const seen = list.reduce((oldest, s) => {
      const at = stamp(s.observed_at);
      return at && (oldest === null || at < oldest) ? at : oldest;
    }, null);

    return `<div class="o-group"><h4>Foreign shops</h4>
      <div class="o-scroll"><table>
        <thead><tr><th>Country</th><th class="num">Stock</th>
          <th class="num o-col-mid">Price</th>
          <th class="num" title="Round trip profit per minute of flight">Profit/min</th>
          <th class="num" title="Expected restock time">Restock</th></tr></thead>
        <tbody>${rows.join("")}</tbody></table></div>
      ${seen ? `<div class="o-note">Oldest reading:
        <b>${Fmt.esc(Fmt.ago(Date.now() - seen))}</b>.</div>` : ""}
    </div>`;
  }

  const out = (href, text) =>
    `<a class="o-out" href="${Fmt.esc(href)}" target="_blank" rel="noopener">${text}</a>`;

  function listings(r) {
    const id = Number(r.entry.id);
    const table = (cols, rows) => `<div class="o-scroll"><table>
      <thead><tr>${cols}</tr></thead><tbody>${rows.join("")}</tbody></table></div>`;
    const cells = (first, price, qty) => `<tr><td>${first}</td>
      <td class="num money">${Fmt.esc(Fmt.price(price))}</td>
      <td class="num">${Fmt.esc(Fmt.count(qty))}</td></tr>`;
    const cols = (first) => `<th>${first}</th><th class="num">Price</th><th class="num">Amount</th>`;

    let bazaars;
    if (!r.bazaar) {
      bazaars = `<div class="o-note is-warn">Bazaar listings are not available right now.</div>`;
    } else if (!r.bazaar.length) {
      bazaars = `<div class="o-note">No bazaar lists this item.</div>`;
    } else {
      bazaars = table(cols("Seller"), r.bazaar.slice(0, LISTINGS).map((l) => cells(
        l.player_id
          ? out("https://www.torn.com/bazaar.php?userId=" + Number(l.player_id),
                Fmt.esc(l.player_name || "Player " + l.player_id))
          : Fmt.esc(l.player_name || "Unknown"),
        l.price, l.quantity)));
    }

    const market = ((r.market && (r.market.itemmarket || r.market)) || {}).listings || [];
    const list = Array.isArray(market) ? market.slice(0, LISTINGS) : [];
    const marketRows = list.length
      ? table(cols("Listing"), list.map((l, n) => cells("#" + (n + 1), l.price, l.amount || l.quantity || 1)))
      : `<div class="o-note">${r.market ? "No item market listings." : "The item market could not be read."}</div>`;
    const marketLink = out(
      "https://www.torn.com/page.php?sid=ItemMarket#/market/view=search&itemID=" + id, "Open");

    return `<div class="o-group"><h4>Cheapest in bazaars</h4>${bazaars}</div>
      <div class="o-group"><h4>Cheapest on the item market ${marketLink}</h4>${marketRows}</div>`;
  }

  function wire(el) {
    PriceUI.wire(el);
    const q = el.querySelector('[data-act="query"]');
    if (q) {
      q.addEventListener("input", () => { query = q.value; });
      q.addEventListener("keydown", (ev) => { if (ev.key === "Enter") run(); });
    }
    const go = el.querySelector('[data-act="go"]');
    if (go) go.addEventListener("click", run);
  }

  function tick(el) {
    Fmt.tickLive(el);
  }

  return {
    id: "items", label: "Items", render, tick, badge: () => null,
    refresh: (force) => { if (force && query.trim()) run(); },
  };
})();

const ViewSettings = (() => {
  "use strict";

  const SECTIONS = {
    account: ["Account", "Torn key, Torn Oracle account, Discord"],
    configs: ["Travel configs", "Travel method, suitcase, timing, selling"],
    landing: ["Landing", "Landing time, confidence, stock left"],
    filters: ["Travel filters", "Countries, categories, items, price, profit"],
    alerts: ["Alerts", "Browser and Discord"],
    options: ["Options", "Minimal view, clock, stock sharing, trip history, presets"],
  };

  let openSections = null;

  let editingKey = false;
  let editingToken = false;
  let busy = false;
  let evictOldest = false;
  let tokens = null;
  let tokensOpen = false;
  let tokenBusy = false;
  let catalogue = null;
  let catalogueBusy = false;
  let catalogueError = null;
  const openPicks = new Set();
  let shareText = "";
  let diagText = "";
  let reportOpen = false;
  let reportBusy = false;
  let reportText = "";
  let reportLinks = "";

  const tell = (text, tone) => Panel.flash(text, tone, "settings");

  function initSections() {
    if (openSections === null) {
      openSections = new Set(Torn.haveKey() && Oracle.haveToken() ? [] : ["account"]);
    }
  }

  function render(el) {
    initSections();
    el.innerHTML = Settings.groups().map(groupBlock).join("") + diagnostics();
    wire(el);
    if (openSections.has("filters") && catalogue === null && !catalogueError) loadCatalogue();
  }

  function groupBlock(group) {
    const [title, hint] = SECTIONS[group] || [group, ""];
    if (group === "account") return section(group, title, hint, accountRows());
    const rows = Settings.SCHEMA
      .filter((r) => r.group === group && !r.hidden && (!r.showIf || r.showIf()))
      .map(field)
      .join("");
    const extra = group === "alerts" ? escortLine() : group === "configs" ? PriceUI.settingsBlock()
      : group === "options" ? shareRows() + presetRows() : "";
    return rows ? section(group, title, hint, rows + extra) : "";
  }

  function section(id, title, hint, body) {
    const open = openSections.has(id) ? " open" : "";
    return `<details class="o-sect" data-sect="${id}"${open}>
      <summary><span class="o-sect-text">
        <span class="o-sect-title">${Fmt.esc(title)}</span>
        <span class="o-sect-hint">${Fmt.esc(hint)}</span></span></summary>
      <div class="o-sect-body">${body}</div>
    </details>`;
  }

  function row(label, help, ctl, cls, name, warn) {
    return `<div class="o-row${cls ? " " + cls : ""}"${name ? ` data-row="${name}"` : ""}>
      <span class="o-row-text">
        <span class="o-row-label">${label}</span>
        ${help ? `<span class="o-row-help">${help}</span>` : ""}
        ${warn ? `<span class="o-note is-warn" style="display:block;margin-top:2px">${warn}</span>` : ""}
      </span>
      ${ctl ? `<span class="o-row-ctl">${ctl}</span>` : ""}
    </div>`;
  }

  function field(r) {
    const cls = r.kind === "codes" || r.kind === "types" || r.kind === "picks" ? "is-stack"
      : r.kind === "choice" ? "is-wrap" : "";
    const help = typeof r.help === "function" ? r.help() : r.help;
    const warn = r.warn ? r.warn() : "";
    return row(Fmt.esc(r.label), help ? Fmt.esc(help) : "", control(r), cls, r.name, warn && Fmt.esc(warn));
  }

  function control(r) {
    const v = Settings.get(r.name);
    switch (r.kind) {
      case "bool":
        return `<label class="o-switch"><input type="checkbox" role="switch"
          data-set="${r.name}" aria-label="${Fmt.esc(r.label)}"${v ? " checked" : ""}><i></i></label>`;
      case "int":
      case "number": {
        if (r.unit === "$") {
          return `<span class="o-unit">$<input type="text" inputmode="numeric" class="o-money"
            data-set="${r.name}" value="${Fmt.esc(Number(v).toLocaleString("en-US"))}"
            aria-label="${Fmt.esc(r.label)}"></span>`;
        }
        const auto = r.auto && Settings.get("follow_page");
        const locked = auto && Settings.get(r.auto);
        const input = `<input type="number" data-set="${r.name}" value="${Fmt.esc(v)}"
          aria-label="${Fmt.esc(r.label)}"
          ${r.min !== undefined ? `min="${r.min}"` : ""}
          ${r.max !== undefined ? `max="${r.max}"` : ""}
          ${r.step ? `step="${r.step}"` : ""}${locked ? " disabled" : ""}>`;
        const pre = r.unit === "$" ? "$" : "";
        const post = r.unit && r.unit !== "$" ? r.unit : "";
        const box = auto ? `<label class="o-auto"><input type="checkbox" data-set="${r.auto}"
          ${locked ? " checked" : ""}>Automatic</label>` : "";
        return `${box}<span class="o-unit">${pre}${input}${post}</span>`;
      }
      case "choice":
        return `<select data-set="${r.name}" aria-label="${Fmt.esc(r.label)}">${r.choices().map(([val, lab]) =>
          `<option value="${Fmt.esc(val)}"${val === v ? " selected" : ""}>${Fmt.esc(lab)}</option>`
        ).join("")}</select>`;
      case "codes":
        return `<span class="o-chips">${Data.list().map((c) =>
          `<button type="button" class="o-chip${v.includes(c.code) ? " is-on" : ""}"
                   data-toggle="${r.name}" data-value="${c.code}">${Flags.place(c.code)}</button>`
        ).join("")}</span>`;
      case "types":
        return `<span class="o-chips">${Data.ITEM_TYPES.map((t) =>
          `<button type="button" class="o-chip${v.includes(t) ? " is-on" : ""}"
                   data-toggle="${r.name}" data-value="${Fmt.esc(t)}">${Fmt.esc(t)}</button>`
        ).join("")}</span>`;
      case "picks":
        return picker(v);
      default:
        return `<input type="text" data-set="${r.name}" value="${Fmt.esc(v)}">`;
    }
  }

  async function loadCatalogue() {
    if (catalogueBusy || !Torn.haveKey()) return;
    catalogueBusy = true;
    catalogueError = null;
    try {
      const payload = await Torn.items();
      const list = Array.isArray(payload.items) ? payload.items : Object.values(payload.items || {});
      const out = {};
      for (const it of list) {
        const shops = (it.value && it.value.shops) || [];
        if (!it.type || !shops.some((sh) => sh.country && sh.country !== "Torn")) continue;
        (out[it.type] = out[it.type] || []).push({ id: Number(it.id), name: it.name });
      }
      for (const items of Object.values(out)) items.sort((a, b) => a.name.localeCompare(b.name));
      catalogue = out;
    } catch (err) {
      catalogueError = err.message || String(err);
    } finally {
      catalogueBusy = false;
      Panel.refresh("settings");
    }
  }

  function picker(picks) {
    if (!Torn.haveKey()) return '<span class="o-note">Add your Torn API key to pick items.</span>';
    if (catalogueError) {
      return `<span class="o-note is-warn">${Fmt.esc(catalogueError)}
        <button type="button" class="o-link" data-act="picks-retry">Try again</button></span>`;
    }
    if (!catalogue) return '<span class="o-note">Loading items…</span>';
    const chosen = Settings.get("item_types");
    const types = Object.keys(catalogue)
      .filter((t) => !chosen.length || chosen.includes(t))
      .sort();
    if (!types.length) return '<span class="o-note">No items sold abroad in these categories.</span>';
    return `<span class="o-picks">${types.map((type) => {
      const items = catalogue[type];
      const on = picks[type] || [];
      const state = on.length ? `${on.length} of ${items.length} picked` : "All items";
      return `<details class="o-pick" data-pick="${Fmt.esc(type)}"${openPicks.has(type) ? " open" : ""}>
        <summary><span>${Fmt.esc(type)}</span>
          <span class="o-pick-state${on.length ? " is-on" : ""}">${state}</span></summary>
        <span class="o-chips">${items.map((it) =>
          `<button type="button" class="o-chip${on.includes(it.id) ? " is-on" : ""}"
                   data-pick-type="${Fmt.esc(type)}" data-pick-id="${it.id}">${Fmt.esc(it.name)}</button>`
        ).join("")}</span>
        ${on.length ? `<button type="button" class="o-link" data-pick-clear="${Fmt.esc(type)}">Plan all ${
          Fmt.esc(type)} items</button>` : ""}
      </details>`;
    }).join("")}</span>`;
  }

  function setPicks(type, ids) {
    const picks = Object.assign({}, Settings.get("plan_items"));
    if (ids.length) picks[type] = ids; else delete picks[type];
    Settings.set("plan_items", picks);
    afterChange("plan_items");
  }

  function shareRows() {
    return `
      <div class="o-row is-stack">
        <span class="o-row-text">
          <span class="o-row-label">Share settings</span>
          <span class="o-row-help">Copy your travel configs, travel filters and Assist settings, or paste
            someone else's. Your key, account, alerts, travel method, suitcase size and company slots are
            not included.</span>
        </span>
        <textarea class="o-share" data-share rows="6" spellcheck="false"
          placeholder="Paste settings here to import them"
          aria-label="Shared settings">${Fmt.esc(shareText)}</textarea>
        <span class="o-acts" style="margin:0">
          <button type="button" class="o-btn" data-act="share-export">Copy my settings</button>
          <button type="button" class="o-btn" data-act="share-import">Import</button>
        </span>
      </div>`;
  }

  // Fork : liste redessinée à chaque changement de réglage (preset en place, changements non enregistrés)
  Settings.onChange(() => {
    const box = document.querySelector("#oracle-panel [data-fork-presets]");
    if (box) box.innerHTML = presetList();
  });

  function presetList() {
    const names = Object.keys(Settings.presets()).sort((a, b) => a.localeCompare(b));
    const current = Settings.currentPreset();
    return names.map((name) => {
      const same = Settings.presetMatches(name), here = name === current;
      const off = same ? " disabled" : "";
      // Update d'un autre preset que celui en place : écraserait ce preset avec les réglages d'un autre
      const offUpdate = same || (current && !here) ? " disabled" : "";
      const state = here ? `<span class="o-row-help" style="color: var(${same ? "--o-go" : "--o-warn"})">${
        same ? "In use" : "In use, changed since loaded or saved"}</span>`
        : same ? '<span class="o-row-help">Same as your current settings</span>' : "";
      return `
      <div class="o-row">
        <span class="o-row-text"><span class="o-row-label"${here ? ' style="color: var(--o-accent)"' : ""}>${
          here ? "● " : ""}${Fmt.esc(name)}</span>${state}</span>
        <span class="o-row-ctl">
          <button type="button" class="o-btn" data-act="preset-load" data-name="${Fmt.esc(name)}"${off}>Load</button>
          <button type="button" class="o-btn" data-act="preset-save" data-name="${Fmt.esc(name)}"${offUpdate}>Update</button>
          <button type="button" class="o-btn" data-act="preset-rename" data-name="${Fmt.esc(name)}">Rename</button>
          <button type="button" class="o-btn" data-act="preset-delete" data-name="${Fmt.esc(name)}">Delete</button>
        </span>
      </div>`;
    }).join("");
  }

  function presetRows() {
    return `
      <div class="o-row is-stack">
        <span class="o-row-text">
          <span class="o-row-label">Presets</span>
          <span class="o-row-help">Save your travel configs, travel filters and Assist tab under a name and
            switch between them. Your presets follow you to your other devices.</span>
        </span>
        <div class="o-keyform">
          <input type="text" data-preset maxlength="${Settings.MAX_PRESET_NAME}"
                 placeholder="Preset name" aria-label="Preset name">
          <button type="button" class="o-btn" data-act="preset-save">Save</button>
        </div>
      </div><div data-fork-presets>${presetList()}</div>`;
  }

  const dot = (tone) => `<span class="o-acct-dot${tone ? " is-" + tone : ""}"></span>`;
  const noDot = '<span class="o-acct-dot is-none"></span>';

  function accountRows() {
    const haveKey = Torn.haveKey();
    const haveToken = Oracle.haveToken();
    const acct = Account.state();
    const out = [];

    if (!haveKey || editingKey) {
      out.push(`<div class="o-row is-stack">
        <span class="o-row-text">
          <span class="o-row-label">${dot()} Torn API key</span>
          <span class="o-row-help o-keep">A Limited key is enough. It stays in this browser and
            is sent only to Torn. Creating an account sends it to Torn Oracle once to
            check it. Torn Oracle does not store it.</span>
        </span>
        <span class="o-keyform">
          <input type="password" data-secret="torn_key" placeholder="Paste your key"
                 autocomplete="off" spellcheck="false" aria-label="Torn API key">
          <button type="button" class="o-btn is-primary" data-act="save-key">Save</button>
          ${haveKey ? '<button type="button" class="o-btn" data-act="cancel-key">Cancel</button>' : ""}
        </span>
      </div>`);
    } else {
      out.push(row(dot("go") + " Torn API key", "Saved in this browser.",
        `<button type="button" class="o-link" data-act="edit-key">Change</button>
         <button type="button" class="o-link" data-act="remove-key">Remove</button>`));
      const logs = Torn.logsKnown();
      if (logs === null) Torn.logAccess().then(() => Panel.refresh("settings")).catch(() => {});
      out.push(row((logs ? dot("go") : noDot) + " Torn travel logs", logs
        ? "Your runs are recorded from Torn's log of what you bought abroad."
        : `Lets Torn Oracle record exactly what you buy abroad and what you pay.
           <a href="${Torn.LOG_KEY_URL}" target="_blank" rel="noopener">Make a key with log access</a>
           and save it as your Torn API key.`,
        logs === null ? '<span class="o-state muted">Checking</span>'
          : `<span class="o-state${logs ? " go" : " muted"}">${logs ? "On" : "Off"}</span>`, "is-wrap"));
    }

    if (haveToken) {
      out.push(row(dot("go") + " Torn Oracle account",
        acct.tornName ? "Signed in as <b>" + Fmt.esc(acct.tornName) + "</b>." : "Signed in.",
        `<button type="button" class="o-link" data-act="sign-out">Sign out</button>`));
    } else if (editingToken) {
      out.push(`<div class="o-row is-stack">
        <span class="o-row-text">
          <span class="o-row-label">${dot()} Torn Oracle token</span>
          <span class="o-row-help">From <b>/token new</b> on ${Fmt.discord()}.</span>
        </span>
        <span class="o-keyform">
          <input type="password" data-secret="oracle_token" placeholder="Paste your token"
                 autocomplete="off" spellcheck="false" aria-label="Torn Oracle token">
          <button type="button" class="o-btn is-primary" data-act="save-token">Save</button>
          <button type="button" class="o-btn" data-act="cancel-token">Cancel</button>
        </span>
      </div>`);
    } else {
      const create = haveKey
        ? `<button type="button" class="o-btn is-primary" data-act="signup" ${busy ? "disabled" : ""}>
             ${evictOldest ? "Replace oldest sign-in" : "Create free account"}</button>`
        : '<span class="o-state muted">Add your key first</span>';
      out.push(row(dot() + " Torn Oracle account",
        "Needed for shops, forecasts and plans. "
        + '<button type="button" class="o-link" data-act="edit-token">I have a token</button>',
        create, "is-wrap"));
    }

    if (haveToken && acct.known) {
      out.push(acct.discordLinked
        ? row(dot("go") + " Discord", "Linked. Alerts and your plan can reach you there.", "")
        : row(dot("warn") + " Discord",
          "Not linked. Run <b>/register</b> on " + Fmt.discord() + " with your Torn key.", ""));
    }

    if (haveToken) {
      const sync = SettingsSync.state();
      out.push(sync.lastError
        ? row(dot("warn") + " Settings", Fmt.esc(sync.lastError),
          '<span class="o-state warn">Not synced</span>')
        : sync.pulledAt
          ? row(dot("go") + " Settings", "Shared with Discord /settings.",
            '<span class="o-state muted">Synced</span>')
          : row(dot() + " Settings", "", '<span class="o-state muted">Checking</span>'));
      out.push(`<button type="button" class="o-row o-disclose" data-act="tokens-toggle"
        aria-expanded="${tokensOpen}"><span class="o-row-text">
          <span class="o-row-label">${noDot} Tokens</span></span></button>`);
      if (tokensOpen) out.push(tokensBody());
    }
    return out.join("");
  }

  function tokensBody() {
    if (tokens === null) return `<div class="o-subrows"><div class="o-note">Loading…</div></div>`;
    const currentId = Settings.get("oracle_token_id");
    const rows = tokens.list.map((t) => {
      const mine = currentId && t.id === currentId;
      const when = "Added " + new Date(t.created_at).toLocaleDateString()
        + (t.last_used_at ? " · used " + Fmt.ago(Date.now() - Date.parse(t.last_used_at))
                          : " · never used");
      return row(Fmt.esc(t.label || "token") + (mine ? " · this browser" : ""), Fmt.esc(when),
        mine ? '<span class="o-state muted">In use</span>'
             : `<button type="button" class="o-link" data-act="token-del" data-id="${t.id}"
                  ${tokenBusy ? "disabled" : ""}>Delete</button>`);
    }).join("");
    const full = tokens.list.length >= tokens.max;
    return `<div class="o-subrows">${rows}
      <div class="o-acts">
        <button type="button" class="o-btn" data-act="token-new"
          ${tokenBusy || full ? "disabled" : ""}>New token for this browser</button>
        ${full ? `<span class="o-note">Limit of ${tokens.max} reached.</span>` : ""}
      </div>
    </div>`;
  }

  async function loadTokens() {
    try {
      tokens = await Oracle.tokensList();
    } catch (err) {
      tokens = { list: [], max: 5 };
      tell(err.message, "warn");
    }
    Panel.refresh("settings");
  }

  function escortLine() {
    if (!Settings.get("escort_on")) return "";
    const e = Escort.explain();
    const text = e.ok ? Fmt.esc(e.text) : Fmt.linkDiscord(Fmt.esc(e.text));
    return `<div class="o-note${e.ok ? "" : " is-warn"}" style="margin:0 0 10px">${text}</div>`;
  }

  function diagnostics() {
    const t = Torn.health();
    const o = Oracle.health();
    const tr = Tracker.health();
    const acct = Account.state();
    const pos = Trip.position();
    const recent = Env.log.entries().slice(-12).reverse().map((e) =>
      `<div class="o-sub" style="margin:0">${Fmt.esc(Fmt.clock(e.at))} · ${Fmt.esc(e.message)}</div>`
    ).join("");
    const kv = (k, v, cls) => `<div class="o-field"><span class="o-field-label">${k}</span>
      <span class="${cls || ""}">${Fmt.esc(v)}</span></div>`;

    return section("diagnostics", "Help", "Diagnostics for a bug report", `
      ${kv("Torn key", t.haveKey ? t.state : "not set",
           t.state === "ok" ? "go" : t.state === "unknown" ? "muted" : "bad")}
      ${kv("Torn requests", t.budgetLeft + " / " + t.budget + " per minute", "o-mono")}
      ${kv("Torn Oracle server", o.consecutiveFailures
        ? o.consecutiveFailures + " recent failures" : "reachable",
           o.consecutiveFailures ? "warn" : "go")}
      ${kv("Account", !acct.haveToken ? "no token" : !acct.known ? "not read yet"
        : acct.discordLinked ? "linked to Discord" : "no Discord link")}
      ${kv("Forecasts", !acct.known ? "unknown" : acct.premium ? "available" : "unavailable")}
      ${kv("Position", pos.known ? pos.phase : "unknown (" + pos.why + ")")}
      ${kv("Reading Torn every", Math.round(tr.cadence / 1000) + "s", "o-mono")}
      ${kv("Host", (Env.isPDA ? "TornPDA" : "browser") + (Env.caps.notify ? "" : " · no notifications"))}
      <div style="margin-top:6px">${recent}</div>
      ${diagText ? `<textarea class="o-share" data-diag rows="8" readonly spellcheck="false"
        aria-label="Diagnostics">${Fmt.esc(diagText)}</textarea>` : ""}
      ${reportOpen ? reportForm() : ""}
      <div class="o-acts" style="margin-bottom:10px">
        ${Oracle.haveToken() && !reportOpen
          ? '<button type="button" class="o-btn" data-act="report-open">Report a problem</button>' : ""}
        <button type="button" class="o-btn" data-act="copy-diag">Copy diagnostics</button>
        <button type="button" class="o-btn" data-act="reset">Reset everything</button>
      </div>`);
  }

  function reportForm() {
    return `<div class="o-row is-stack">
        <span class="o-row-text">
          <span class="o-row-label">Report a problem</span>
          <span class="o-row-help">Sent to the Torn Oracle developer with your diagnostics.
            Your key and token are not included.</span>
        </span>
        <textarea class="o-share" data-report-text rows="5" maxlength="4000" spellcheck="true"
          placeholder="What happened, and what did you expect?"
          aria-label="What happened">${Fmt.esc(reportText)}</textarea>
        <textarea class="o-share" data-report-links rows="2" spellcheck="false"
          placeholder="Screenshot links, one per line"
          aria-label="Screenshot links">${Fmt.esc(reportLinks)}</textarea>
        <span class="o-acts" style="margin:0">
          <button type="button" class="o-btn is-primary" data-act="report-send" ${reportBusy ? "disabled" : ""}>
            Send report</button>
          <button type="button" class="o-btn" data-act="report-cancel">Cancel</button>
        </span>
      </div>`;
  }

  const LEVELS = { user: "USER", event: "EVENT", info: "INFO", warn: "WARN", error: "ERROR" };

  function stamp(at) {
    const d = new Date(at);
    const p = (n, w = 2) => String(n).padStart(w, "0");
    return d.getFullYear() + "-" + p(d.getMonth() + 1) + "-" + p(d.getDate()) + " "
      + p(d.getHours()) + ":" + p(d.getMinutes()) + ":" + p(d.getSeconds()) + "." + p(d.getMilliseconds(), 3);
  }

  function zone() {
    const off = -new Date().getTimezoneOffset();
    const sign = off < 0 ? "-" : "+";
    const abs = Math.abs(off);
    let name = "";
    try { name = Intl.DateTimeFormat().resolvedOptions().timeZone || ""; } catch {}
    return "UTC" + sign + String(Math.floor(abs / 60)).padStart(2, "0") + ":"
      + String(abs % 60).padStart(2, "0") + (name ? " " + name : "");
  }

  function diagReport() {
    const t = Torn.health();
    const o = Oracle.health();
    const tr = Tracker.health();
    const pos = Trip.position();
    const trip = Trip.get();
    const entries = Env.log.entries();
    const pad = " ".repeat(35);
    const timeline = entries.map((e) => {
      const head = stamp(e.at) + " " + (e.page || "----") + " " + (LEVELS[e.level] || e.level).padEnd(5) + " " + e.message;
      return e.detail ? head + "\n" + pad + e.detail : head;
    });
    const journal = Trip.journal().slice(-40).map((j) => stamp(j.at) + " " + j.kind + " " + j.text
      + (j.detail ? " | " + (typeof j.detail === "string" ? j.detail : JSON.stringify(j.detail)) : ""));
    const text = [
      "Torn Oracle diagnostics",
      "Version " + Oracle.SCRIPT_VERSION + " on " + (Env.isPDA ? "TornPDA" : "browser")
        + (Env.caps.notify ? "" : ", no notifications"),
      "Copied " + stamp(Date.now()) + " " + zone() + ", from page " + Env.log.page,
      "Agent " + (navigator.userAgent || "unknown"),
      "",
      "Status",
      "Torn key: " + (t.haveKey ? t.state : "not set") + ", " + t.budgetLeft + "/" + t.budget + " requests left this minute",
      "Oracle server: " + (o.consecutiveFailures ? o.consecutiveFailures + " recent failures" : "reachable"),
      "Position: " + (pos.known ? pos.phase : "unknown (" + pos.why + ")") + ", read every " + Math.round(tr.cadence / 1000) + "s",
      "Trip: " + (trip.active ? trip.legs.length + " runs, phase " + trip.phase : "no active plan"),
      "",
      "Timeline, oldest first (" + entries.length + " entries). USER is a press or click, EVENT is what the script saw or did.",
      ...timeline,
      "",
      "Plan journal",
      ...(journal.length ? journal : ["(empty)"]),
      "",
      "Settings",
      JSON.stringify(Settings.exportSafe(), null, 1),
      "",
      "Health",
      JSON.stringify({ torn: t, oracle: o, sync: SettingsSync.state(), tracker: tr, runtime: trip.runtime }, null, 1),
    ].join("\n");
    return [Settings.get("torn_key"), Settings.get("oracle_token"), Settings.get("te_key")]
      .filter((s) => typeof s === "string" && s.length >= 8)
      .reduce((out, secret) => out.split(secret).join("(hidden)"), text);
  }

  function wire(el) {
    for (const input of el.querySelectorAll("input.o-money[data-set]")) Fmt.moneyInput(input);

    for (const input of el.querySelectorAll("[data-set]")) {
      const name = input.dataset.set;
      const r = Settings.BY_NAME[name];
      const money = input.classList.contains("o-money");
      if (money) {
        input.addEventListener("keydown", (e) => { if (e.key === "Enter") input.blur(); });
      }
      input.addEventListener(money ? "blur" : "change", () => {
        const value = r.kind === "bool" ? input.checked
          : money ? Fmt.parseMoney(input.value)
            : (r.kind === "int" || r.kind === "number") ? Number(input.value)
              : input.value;
        if (money && value === Settings.get(name)) return;
        if (!Settings.set(name, value)) {
          tell(r.label + ": that value is out of range.", "warn");
          Panel.refresh("settings");
          return;
        }
        afterChange(name);
      });
    }

    for (const chip of el.querySelectorAll("[data-toggle]")) {
      chip.addEventListener("click", () => {
        const name = chip.dataset.toggle;
        const list = Settings.get(name).slice();
        const at = list.indexOf(chip.dataset.value);
        if (at >= 0) list.splice(at, 1); else list.push(chip.dataset.value);
        Settings.set(name, list);
        afterChange(name);
      });
    }

    for (const chip of el.querySelectorAll("[data-pick-id]")) {
      chip.addEventListener("click", () => {
        const type = chip.dataset.pickType;
        const id = Number(chip.dataset.pickId);
        const ids = (Settings.get("plan_items")[type] || []).slice();
        const at = ids.indexOf(id);
        if (at >= 0) ids.splice(at, 1); else ids.push(id);
        setPicks(type, ids);
      });
    }

    for (const btn of el.querySelectorAll("[data-pick-clear]")) {
      btn.addEventListener("click", () => setPicks(btn.dataset.pickClear, []));
    }

    for (const fold of el.querySelectorAll("details[data-pick]")) {
      fold.addEventListener("toggle", () => {
        if (fold.open) openPicks.add(fold.dataset.pick);
        else openPicks.delete(fold.dataset.pick);
      });
    }

    const share = el.querySelector("[data-share]");
    if (share) share.addEventListener("input", () => { shareText = share.value; });
    const rText = el.querySelector("[data-report-text]");
    if (rText) rText.addEventListener("input", () => { reportText = rText.value; });
    const rLinks = el.querySelector("[data-report-links]");
    if (rLinks) rLinks.addEventListener("input", () => { reportLinks = rLinks.value; });

    for (const sect of el.querySelectorAll("details[data-sect]")) {
      sect.addEventListener("toggle", () => {
        if (sect.open) openSections.add(sect.dataset.sect);
        else openSections.delete(sect.dataset.sect);
        if (sect.open && sect.dataset.sect === "filters" && catalogue === null && !catalogueError) loadCatalogue();
      });
    }

    for (const btn of el.querySelectorAll("[data-act]")) {
      btn.addEventListener("click", () => act(el, btn.dataset.act, btn));
    }

    PriceUI.wireSettings(el);

    for (const input of el.querySelectorAll("[data-secret]")) {
      input.addEventListener("keydown", (ev) => {
        if (ev.key !== "Enter") return;
        act(el, input.dataset.secret === "torn_key" ? "save-key" : "save-token", input);
      });
    }
  }

  async function act(el, action, btn) {
    switch (action) {
      case "edit-key": editingKey = true; Panel.refresh("settings"); break;
      case "cancel-key": editingKey = false; Panel.refresh("settings"); break;
      case "edit-token": editingToken = true; Panel.refresh("settings"); break;
      case "cancel-token": editingToken = false; Panel.refresh("settings"); break;
      case "remove-key":
        Settings.set("torn_key", "");
        Torn.forget();
        evictOldest = false;
        tell("Key removed.");
        Panel.refresh("settings");
        break;
      case "save-key": {
        const value = (el.querySelector('[data-secret="torn_key"]').value || "").trim();
        if (!value) return;
        tell("Checking the key with Torn…");
        const res = await Torn.verify(value);
        if (!res.ok) { tell(res.message, "warn"); return; }
        Settings.set("torn_key", value);
        Torn.forget();
        evictOldest = false;
        editingKey = false;
        tell("Key saved for " + (res.name || "your account") + ".");
        Tracker.poke();
        Panel.refresh("settings", true);
        break;
      }
      case "save-token": {
        const raw = (el.querySelector('[data-secret="oracle_token"]').value || "").trim();
        if (!raw) return;
        const value = (raw.match(/orc_[A-Za-z0-9_-]{20,}/) || [])[0];
        if (!value) {
          tell(/^[A-Za-z0-9]{16}$/.test(raw)
            ? "That is a Torn API key. Paste your Torn Oracle token here."
            : "That is not a Torn Oracle token. Tokens start with orc_.");
          return;
        }
        Settings.set("oracle_token", value);
        Settings.set("oracle_token_id", 0);
        editingToken = false;
        tell("Signed in.");
        Panel.refresh("settings", true);
        break;
      }
      case "sign-out":
        if (!window.confirm("Sign out of Torn Oracle in this browser?")) return;
        await Escort.clear();
        Settings.set("oracle_token", "");
        Settings.set("oracle_token_id", 0);
        tokens = null;
        tokensOpen = false;
        tell("Signed out.");
        Panel.refresh("settings");
        break;
      case "signup": {
        busy = true;
        tell(evictOldest ? "Replacing your oldest sign-in…" : "Creating your account…");
        Panel.refresh("settings");
        try {
          const res = await Oracle.signup(Settings.get("torn_key"), evictOldest);
          evictOldest = false;
          Settings.set("oracle_token", res.token);
          if (res.token_id) Settings.set("oracle_token_id", res.token_id);
          tell("Account ready. Shops, forecasts and plans work now.");
        } catch (err) {
          if (err.code === "too_many_tokens") {
            evictOldest = true;
            tell("This account has the most sign-ins allowed. Press again to replace the oldest.", "warn");
          } else {
            evictOldest = false;
            tell(err.message, "warn");
          }
        } finally {
          busy = false;
          Panel.refresh("settings");
        }
        break;
      }
      case "picks-retry":
        catalogue = null;
        catalogueError = null;
        loadCatalogue();
        Panel.refresh("settings");
        break;
      case "share-export": {
        shareText = Settings.exportShared();
        Panel.refresh("settings");
        try {
          await navigator.clipboard.writeText(shareText);
          tell("Settings copied.");
        } catch {
          tell("Settings are in the box. Copy them from there.");
        }
        break;
      }
      case "share-import": {
        const text = (el.querySelector("[data-share]").value || "").trim();
        if (!text) { tell("Paste settings into the box first.", "warn"); return; }
        const res = Settings.importShared(text);
        if (!res) { tell("These are not Torn Oracle settings.", "warn"); return; }
        shareText = "";
        Panel.applyTheme();
        Panel.refresh("settings");
        Panel.badges();
        const msg = "Imported " + Fmt.plural(res.applied, "setting") + "."
          + (res.skipped ? " Skipped " + Fmt.plural(res.skipped, "value") + " that did not fit." : "")
          + (Trip.get().active ? " Re-plan to use them." : "");
        tell(msg, res.skipped ? "warn" : undefined);
        break;
      }
      case "preset-save": {
        const name = (btn.dataset.name || el.querySelector("[data-preset]").value || "").trim();
        if (!name) { tell("Name the preset first.", "warn"); return; }
        if (!Settings.savePreset(name)) {
          tell("You can keep " + Settings.MAX_PRESETS + " presets. Delete one first.", "warn");
          return;
        }
        Panel.refresh("settings", true);
        tell("Saved " + name + ".");
        break;
      }
      case "preset-load": {
        if (Settings.loadPreset(btn.dataset.name) === null) return;
        Assist.paint();
        Panel.applyTheme();
        Panel.refresh();
        Panel.badges();
        tell("Loaded " + btn.dataset.name + "." + (Trip.get().active ? " Re-plan to use it." : ""));
        break;
      }
      case "preset-rename": {
        const to = (window.prompt("New name", btn.dataset.name) || "").trim()
          .slice(0, Settings.MAX_PRESET_NAME);
        if (!to || to === btn.dataset.name) return;
        if (!Settings.renamePreset(btn.dataset.name, to)) {
          tell("A preset is already named " + to + ".", "warn");
          return;
        }
        Panel.refresh("settings", true);
        break;
      }
      case "preset-delete": {
        if (!window.confirm("Delete the preset " + btn.dataset.name + "?")) return;
        Settings.deletePreset(btn.dataset.name);
        Panel.refresh("settings", true);
        break;
      }
      case "tokens-toggle":
        tokensOpen = !tokensOpen;
        if (tokensOpen && tokens === null) loadTokens();
        Panel.refresh("settings");
        break;
      case "token-new": {
        tokenBusy = true;
        Panel.refresh("settings");
        try {
          const oldId = Settings.get("oracle_token_id");
          const res = await Oracle.tokenCreate("browser");
          Settings.set("oracle_token", res.token);
          Settings.set("oracle_token_id", res.id);
          if (oldId && oldId !== res.id) {
            try { await Oracle.tokenDelete(oldId); }
            catch (e) { Env.log.warn("replacing old token: revoke failed", e.message); }
          }
          tell("New token in use.");
          await loadTokens();
        } catch (err) {
          tokensOpen = true;
          if (tokens === null) await loadTokens();
          tell(err.message, "warn");
        } finally {
          tokenBusy = false;
          Panel.refresh("settings");
        }
        break;
      }
      case "token-del": {
        if (!window.confirm("Delete this token? Anything signed in with it stops working.")) return;
        tokenBusy = true;
        Panel.refresh("settings");
        try {
          await Oracle.tokenDelete(Number(btn.dataset.id));
          tell("Token deleted.");
          await loadTokens();
        } catch (err) {
          tell(err.message, "warn");
        } finally {
          tokenBusy = false;
          Panel.refresh("settings");
        }
        break;
      }
      case "copy-diag": {
        const report = diagReport();
        let copied = false;
        try { await navigator.clipboard.writeText(report); copied = true; } catch {}
        diagText = copied ? "" : report;
        Panel.refresh("settings");
        tell(copied ? "Copied. Paste it into a bug report." : "The report is in the box. Copy it from there.");
        break;
      }
      case "report-open":
        reportOpen = true;
        Panel.refresh("settings");
        break;
      case "report-cancel":
        reportOpen = false;
        Panel.refresh("settings", true);
        break;
      case "report-send": {
        if (reportBusy) return;
        if (!reportText.trim()) { tell("Describe the problem.", "warn"); return; }
        reportBusy = true;
        Panel.refresh("settings", true);
        try {
          const res = await Oracle.report({
            message: reportText,
            links: reportLinks.split(/\s+/).filter(Boolean),
            diagnostics: diagReport(),
            version: Oracle.SCRIPT_VERSION,
          });
          reportOpen = false;
          reportText = "";
          reportLinks = "";
          tell("Report #" + res.id + " sent. Thank you.");
        } catch (err) {
          tell(err.message, "warn");
        } finally {
          reportBusy = false;
          Panel.refresh("settings", true);
        }
        break;
      }
      case "reset":
        if (!window.confirm("Remove every setting, your key and your token from this browser?")) return;
        await Escort.clear();
        Trip.stop("Settings reset.");
        Alerts.reset();
        for (const r of Settings.SCHEMA) Settings.set(r.name, r.def);
        tell("Everything cleared.");
        Panel.refresh("settings");
        break;
      default:
        break;
    }
  }

  const STRUCTURAL = ["capacity", "extra_slots", "extra_type", "haircut_pct", "sell_to", "travel_type", "end_hours", "min_margin",
                      "max_cost", "plan_countries", "item_types", "plan_items", "landing_target",
                      "landing_floor", "landing_aim", "drug_priority", "max_drug_wait"];

  function afterChange(name) {
    Panel.applyTheme();
    if (STRUCTURAL.includes(name) && Trip.get().active) tell("Re-plan to use the new value.");
    Panel.refresh("settings");
    Panel.badges();
  }

  function reveal(name) {
    const r = Settings.BY_NAME[name];
    initSections();
    if (r) openSections.add(r.group);
    Panel.show("settings");
    const at = Panel.paneFor("settings")?.querySelector(`[data-row="${name}"]`);
    if (!at) return;
    at.scrollIntoView({ block: "center" });
    at.classList.add("is-found");
  }

  return { id: "settings", label: "Settings", render, reveal, tick: () => { }, badge: () => null };
})();

const ViewExports = (() => {
  "use strict";

  const FOLD_KEY = "export_folded";
  const TOP_LISTINGS = 5;

  let data = null;
  let loading = false;
  let refining = false;
  let error = null;
  let failedAt = 0;
  const folded = new Set(Env.read(FOLD_KEY, []));

  async function load(force) {
    if (!Oracle.haveToken() || loading) return;
    if (!force && data && Date.now() - data.at < 45_000) return;
    if (!force && Date.now() - failedAt < 60_000) return;
    loading = true;
    error = null;
    Panel.refresh("exports");
    try {
      const payload = await Oracle.exports();
      data = { offers: payload.offers || [], at: Date.now() };
    } catch (err) {
      error = err.message;
      failedAt = Date.now();
    } finally {
      loading = false;
      Panel.refresh();
      Assist.paint();
    }
    refine();
  }

  function repaint() {
    Panel.refresh("exports");
    Assist.paint();
  }

  async function refine() {
    if (refining || !data) return;
    refining = true;
    try {
      if (await Bazaar.lowest()) repaint();
      const ids = [...new Set(data.offers.filter((o) => {
        const low = Bazaar.lowestOf(o.item_id);
        return low !== null && low < o.pays && !Bazaar.cached(o.item_id);
      }).map((o) => o.item_id))];
      for (const id of ids) {
        if (Bazaar.refused() || !Env.visible()) break;
        if (await Bazaar.book(id)) repaint();
      }
    } finally {
      refining = false;
    }
  }

  function priced(o) {
    const book = Bazaar.cached(o.item_id);
    if (book && book.length) {
      const top = book.slice(0, TOP_LISTINGS);
      return Object.assign({}, o, {
        cost: Math.round(top.reduce((sum, l) => sum + l.price, 0) / top.length),
        market: false,
        listed: book.reduce((sum, l) => sum + (l.price < o.pays ? l.quantity : 0), 0),
      });
    }
    const low = Bazaar.lowestOf(o.item_id);
    return Object.assign({}, o, low
      ? { cost: low, market: false, listed: null }
      : { cost: o.market_value, market: true, listed: null });
  }

  function priceRows() {
    if (!data) return [];
    return data.offers.map(priced)
      .filter((r) => r.pays > r.cost)
      .map((r) => Object.assign(r, { margin: r.pays - r.cost }))
      .sort((a, b) => b.margin - a.margin || a.country.localeCompare(b.country) || a.item_id - b.item_id);
  }

  function bestFor(country) {
    load();
    if (!data) return null;
    const row = priceRows().find((r) => r.country === country);
    if (!row) return null;
    const units = Settings.get("capacity");
    return { id: row.item_id, name: row.name, units, profit: row.margin * units };
  }

  function nextCountry() {
    const s = Trip.get();
    const i = s.runtime.findIndex((rt) => rt.status === "pending");
    return i >= 0 && s.active ? s.legs[i].country : null;
  }

  function byCountry(rows, next) {
    const groups = new Map();
    for (const r of rows) {
      if (!groups.has(r.country)) groups.set(r.country, []);
      groups.get(r.country).push(r);
    }
    return [...groups.entries()].sort(([a, x], [b, y]) =>
      (b === next) - (a === next) || y[0].margin - x[0].margin);
  }

  function countryHead(code, rows, cap) {
    const open = !folded.has(code);
    return `<tr class="o-cat${open ? "" : " is-folded"}"><td colspan="4">
      <button type="button" class="o-cat-btn" data-act="fold" data-country="${Fmt.esc(code)}"
        aria-expanded="${open}">
        <span class="o-cat-name">${Flags.place(code)}</span>
        <span class="o-cat-count">${Fmt.esc(Fmt.plural(rows.length, "export"))} · best
          +${Fmt.esc(Fmt.money(rows[0].margin * cap))}</span>
      </button></td></tr>`;
  }

  function render(el) {
    if (!Oracle.haveToken()) {
      el.innerHTML = Gate.account("see what foreign shops pay");
      Gate.wire(el);
      return;
    }
    if (loading && !data) { el.innerHTML = `<div class="o-empty">Reading the shops…</div>`; return; }
    if (error) { el.innerHTML = `<div class="o-note is-warn">${Fmt.esc(error)}</div>`; return; }
    if (!data) { el.innerHTML = `<div class="o-empty">Nothing loaded yet.</div>`; load(); return; }
    const rows = priceRows();
    if (!rows.length) {
      el.innerHTML = `<div class="o-empty">No foreign shop pays more than bazaars charge in Torn right now.</div>`;
      return;
    }
    const cap = Settings.get("capacity");
    const next = nextCountry();
    const best = next ? rows.find((r) => r.country === next) : null;
    const head = next
      ? `<div class="o-note">Next run to ${Flags.place(next)}: ${best
          ? `take ${Fmt.esc(Fmt.count(cap))} x ${Fmt.esc(best.name)} for
             <span class="go">+${Fmt.esc(Fmt.money(best.margin * cap))}</span>.`
          : "no export pays there."}</div>`
      : "";
    const body = byCountry(rows, next).map(([code, group]) => countryHead(code, group, cap)
      + (folded.has(code) ? "" : group.map((r) => `<tr${code === next ? ' class="leg-live"' : ""}>
        <td>${Fmt.esc(r.name)}</td>
        <td class="num">${Fmt.esc(Fmt.price(r.pays))}<span class="o-sub">${r.market ? "market" : "bazaars"} ${Fmt.esc(Fmt.price(r.cost))}</span></td>
        <td class="num"><span class="go">+${Fmt.esc(Fmt.price(r.margin))}</span>
          <span class="o-sub">${Fmt.esc(Fmt.money(r.margin * cap))} for ${Fmt.esc(Fmt.count(cap))}</span></td>
        <td class="num">${r.listed === null ? "-" : Fmt.esc(Fmt.count(r.listed))}</td>
      </tr>`).join(""))).join("");
    const fallback = rows.some((r) => r.market)
      ? `<div class="o-note is-warn">Bazaars cannot be read right now. Items without bazaar prices use Torn's market value.</div>`
      : "";
    el.innerHTML = `${fallback}${head}<div class="o-scroll"><table>
        <thead><tr><th>Item</th><th class="num">Shop pays</th><th class="num">Profit</th>
          <th class="num" title="Units under the shop price in the 10 cheapest bazaar listings">Listed</th></tr></thead>
        <tbody>${body}</tbody></table></div>
      <div class="o-note">Buy from bazaars in Torn and sell to the shop abroad. Bazaar price is the
        average of the 5 cheapest listings on TornW3B.</div>`;
    for (const btn of el.querySelectorAll('[data-act="fold"]')) {
      btn.addEventListener("click", () => {
        const code = btn.dataset.country;
        if (!folded.delete(code)) folded.add(code);
        Env.write(FOLD_KEY, [...folded]);
        Panel.refresh("exports");
      });
    }
  }

  return {
    id: "exports", label: "Exports", render, load, bestFor,
    badge: () => null,
    refresh: (force) => load(force), refreshEvery: 60_000,
  };
})();

const Assist = (() => {
  "use strict";

  const BAR_ID = "oracle-assist";
  const VISIT_KEY = "assist_visit";
  const MED_FREE_MS = 10_000;
  const REDRAW_MS = 1000;

  let bar = null;
  let busy = false;
  let message = null;
  let observed = null;
  let windows = { code: null, at: 0, bands: {} };
  let wasReady = false;
  let alerted = false;
  const skipPack = new Set();
  let skippedSelect = null;
  let observer = null;
  let pending = null;
  let flown = false;
  const loadedAt = Date.now();

  function rfc() {
    const m = /(?:^|;\s*)rfc_v=([^;]+)/.exec(document.cookie || "");
    return m ? m[1] : "";
  }

  function plain(html) {
    try {
      const body = new DOMParser().parseFromString(String(html), "text/html").body;
      for (const el of body.querySelectorAll(".counter-wrap[data-time]")) {
        el.textContent = Fmt.duration(Number(el.dataset.time) * 1000);
      }
      for (const el of body.querySelectorAll("br, p, div, li")) el.after(" ");
      return body.textContent.replace(/\s+/g, " ").trim();
    } catch {
      return String(html);
    }
  }

  function textOf(data) {
    if (!data || typeof data !== "object") return "";
    const raw = data.message || data.text
      || (data.error && (data.error.message || (typeof data.error === "string" ? data.error : "")))
      || "";
    return raw ? plain(raw) : "";
  }

  async function travelData(step, { method = "GET", query = "", body, form } = {}) {
    const url = "/page.php?sid=travelData&step=" + step + query + "&rfcv=" + rfc();
    let payload;
    if (form) {
      payload = new FormData();
      for (const [k, v] of Object.entries(form)) payload.set(k, v);
    } else if (body !== undefined) {
      payload = JSON.stringify(body);
    }
    try {
      const res = await fetch(url, {
        method,
        credentials: "same-origin",
        headers: { "X-Requested-With": "XMLHttpRequest" },
        body: payload,
      });
      let data = null;
      try { data = await res.json(); } catch {}
      const ok = res.ok && !!data && data.success !== false && !data.error;
      return { ok, data, message: textOf(data) || (ok ? "" : "Torn did not accept that.") };
    } catch {
      return { ok: false, data: null, message: "Could not reach Torn." };
    }
  }

  function slotsOf(data) {
    const slots = (data && (data.slots || (data.inventory && data.inventory.slots))) || [];
    return Array.isArray(slots) ? slots : [];
  }

  let bagRead = null;
  const spent = new Map();
  const found = new Map();

  function bagSlots() {
    const torn = Page.tornData("inventory");
    const fromTorn = torn ? { slots: slotsOf(torn.data), at: torn.at } : null;
    const src = !bagRead || (fromTorn && fromTorn.at >= bagRead.at) ? fromTorn : bagRead;
    if (!src) return null;
    return src.slots.filter((s) => s && !(spent.get(s.ID) > src.at));
  }

  const holds = (ref) => (s) => !!s.item && Number(s.item.ID) === ref.id;

  async function readBag() {
    const res = await travelData("inventory");
    const list = slotsOf(res.data);
    if (res.ok || list.length) bagRead = { slots: list, at: Date.now() };
    return res;
  }

  async function useItem(ref) {
    const slot = (bagSlots() || []).find(holds(ref));
    if (!slot) return { ok: false, message: "No " + ref.name + " in your travel inventory." };
    const res = await travelData("useItem", { method: "POST", body: { slotID: slot.ID } });
    const removed = res.ok && !(res.data && res.data.itemRemoved === false);
    if (removed) spent.set(slot.ID, Date.now());
    return Object.assign(res, { removed, emptied: removed ? [{ ID: slot.ID, itemID: ref.id }] : null });
  }

  async function sellItem(ref) {
    const held = (bagSlots() || []).filter((s) => holds(ref)(s) && s.item.isSellable !== false
                                                 && !s.item.isEquipped);
    if (!held.length || held[0].item.sellValue === 0) {
      return { ok: false, refused: true, message: "This shop does not buy " + ref.name + "." };
    }
    const value = held.length * (Number(held[0].item.sellValue) || 0);
    const res = await travelData("sellItem", {
      method: "POST", body: { slotID: held[0].ID, amount: held.length },
    });
    if (res.ok) for (const s of held) spent.set(s.ID, Date.now());
    return Object.assign(res, {
      refused: !res.ok && !!res.data, sold: held.length, value,
      emptied: res.ok ? held.map((s) => ({ ID: s.ID, itemID: ref.id })) : null, cash: res.ok ? value : 0,
    });
  }

  async function buyItem(ref, amount, price) {
    const res = await travelData("buy", { query: "&itemID=" + ref.id + "&amount=" + amount });
    const got = (res.ok && res.data) || {};
    const bought = Number(got.amount) || amount;
    const total = Number(got.total) || bought * (price || 0);
    return Object.assign(res, { bought, total, cash: res.ok ? -total : 0 });
  }

  async function findItem(ref) {
    const res = await travelData("searchItem", { method: "POST", form: { q: ref.name } });
    if (!res.ok) return res;
    const list = res.data && Array.isArray(res.data.list) ? res.data.list : [];
    const hits = list.filter((e) => e && e.name === ref.name && !e.disabled
                                     && (Settings.get("fork_kit_faction") || !e.faction))
      .sort((a, b) => Number(!!a.faction) - Number(!!b.faction))
      .map((e) => ({ armouryID: e.armouryID || null, faction: !!e.faction,
                     left: e.armouryID ? 1 : Math.max(1, Number(e.quantity) || 1) }));
    if (!hits.length) {
      return { ok: false, refused: true, message: "No " + ref.name + " in your inventory.",
               link: "https://www.torn.com/page.php?sid=ItemMarket#/market/view=search&itemID=" + ref.id };
    }
    found.set(ref.name, hits);
    return { ok: true, message: "" };
  }

  const SOURCE_KEY = "assist_source";
  const NONE_RE = /does(?:n['’]t| not) exist/i;
  const refusedFrom = new Map();
  const packedOwn = new Set();

  function factionFirst(name) {
    const saved = Env.read(SOURCE_KEY, null);
    return !!saved && typeof saved === "object" && saved[name] === "faction";
  }

  function saveSource(name, faction) {
    const saved = Object.assign({}, Env.read(SOURCE_KEY, null) || {});
    if (faction === (saved[name] === "faction")) return;
    if (faction) saved[name] = "faction";
    else delete saved[name];
    Env.write(SOURCE_KEY, saved);
  }

  function packSource(name) {
    const armoury = Settings.get("fork_kit_faction");
    const first = armoury && factionFirst(name) ? "faction" : "own";
    const tried = refusedFrom.get(name) || new Set();
    if (!tried.has(first)) return first;
    const other = first === "faction" ? "own" : armoury ? "faction" : null;
    return !other || tried.has(other) ? null : other;
  }

  async function packItem(ref) {
    const hits = found.get(ref.name) || [];
    const hit = hits[0];
    const from = hit ? null : packSource(ref.name);
    const body = { itemID: ref.id };
    if (hit && hit.armouryID) body.armouryID = hit.armouryID;
    if (hit ? hit.faction : from === "faction") body.factionItem = "1";
    const res = await travelData("addSlotItem", { method: "POST", body });
    if (hit) {
      if (res.ok) hit.left -= 1;
      if (res.ok ? hit.left <= 0 : res.data) hits.shift();
      return res;
    }
    if (res.ok) {
      if (from === "own") packedOwn.add(ref.name);
      saveSource(ref.name, from === "faction" && !packedOwn.has(ref.name));
      return res;
    }
    if (!res.data || !NONE_RE.test(res.message)) return res;
    refusedFrom.set(ref.name, new Set([...(refusedFrom.get(ref.name) || []), from]));
    const next = packSource(ref.name);
    if (!next) skipPack.add(ref.name);
    res.message = !next ? "You have no " + ref.name + "."
      : from === "own" ? "You have no " + ref.name + " of your own."
                       : "Your faction has no " + ref.name + ".";
    if (!next) res.link = "https://www.torn.com/page.php?sid=ItemMarket#/market/view=search&itemID=" + ref.id;
    return res;
  }

  async function fillItem(ref, room) {
    const res = await travelData("fillSlotItems", { method: "POST", body: { itemID: ref.id } });
    const refused = !res.ok && !!res.data;
    if (res.ok || refused) skipPack.add(ref.name);
    const order = res.ok && Array.isArray(res.data.slotFillOrder) ? res.data.slotFillOrder : null;
    if (order && room > order.length) {
      res.message = (res.message + " That is all your " + ref.name + ".").trim();
    }
    if (refused && NONE_RE.test(res.message)) {
      res.message = "You have no " + ref.name + ".";
      res.link = "https://www.torn.com/page.php?sid=ItemMarket#/market/view=search&itemID=" + ref.id;
    }
    return Object.assign(res, { refused });
  }

  async function flyHome() {
    const res = await travelData("travelHome", { method: "POST" });
    if (res.ok) flown = true;
    return res;
  }

  const ACTIONS = {
    fly: () => flyHome(),
    bag: () => readBag(),
    find: (d) => findItem(d.ref),
    pack: (d) => packItem(d.ref),
    fill: (d) => fillItem(d.ref, d.room),
    sell: (d) => sellItem(d.ref),
    use: (d) => useItem(d.ref),
    buy: (d) => buyItem(d.ref, d.amount, d.price),
  };

  let edits = [];

  function pageNow(mode) {
    const inv = Page.travelInventory();
    const wallet = mode === "abroad" ? Page.shopWallet() : null;
    const rows = mode === "abroad" ? Page.shopRows() : [];
    return {
      inv, wallet, rows,
      bagKey: JSON.stringify([inv && [inv.packed, inv.items], wallet && [wallet.taken, wallet.capacity]]),
      cashKey: wallet ? wallet.money : null,
    };
  }

  function record(before, change, late, keep) {
    const add = change.add || [];
    const drop = change.drop || [];
    const row = change.stock ? before.rows.find((r) => r.id === change.stock.id) : null;
    edits.push({
      bag: add.length || drop.length ? before.bagKey : null, add, drop, special: change.special || 0,
      lateBag: late.bag, rebag: keep.bag,
      cash: change.cash && before.cashKey !== null ? before.cashKey : null, cashBy: change.cash || 0,
      lateCash: late.cash, recash: keep.cash,
      stock: row ? { id: row.id, was: row.stock, by: change.stock.by } : null,
    });
  }

  function corrected(now) {
    for (const e of edits) {
      if (e.bag !== null && e.bag !== now.bagKey) {
        e.bag = e.rebag ? now.bagKey : null;
        e.rebag = false;
      }
      if (e.cash !== null && e.cash !== now.cashKey) {
        e.cash = e.recash ? now.cashKey : null;
        e.recash = false;
      }
      if (e.stock) {
        const row = now.rows.find((r) => r.id === e.stock.id);
        if (!row || row.stock !== e.stock.was) e.stock = null;
      }
    }
    edits = edits.filter((e) => e.bag !== null || e.cash !== null || e.stock);
    const items = now.inv ? [...now.inv.items] : null;
    let moved = 0;
    let special = 0;
    let cash = 0;
    const stock = new Map();
    for (const e of edits) {
      if (e.bag !== null) {
        moved += e.add.length - e.drop.length;
        special += e.special;
        if (items) {
          items.push(...e.add);
          for (const name of e.drop) {
            const i = items.indexOf(name);
            if (i >= 0) items.splice(i, 1);
          }
        }
      }
      if (e.cash !== null) cash += e.cashBy;
      if (e.stock) stock.set(e.stock.id, (stock.get(e.stock.id) || 0) + e.stock.by);
    }
    return {
      inv: now.inv && { ...now.inv, items, packed: now.inv.packed + moved },
      wallet: now.wallet && { ...now.wallet, taken: now.wallet.taken + moved - special,
                              extra: Math.max(0, (now.wallet.extra || 0) - special), money: now.wallet.money + cash },
      rows: now.rows.map((r) => (stock.has(r.id) ? { ...r, stock: Math.max(0, r.stock + stock.get(r.id)) } : r)),
    };
  }

  function changeOf(step, res, before) {
    const n = (count) => Array(Math.max(0, count)).fill(step.ref.name);
    if (step.act === "pack") return { add: n(1) };
    if (step.act === "fill") {
      const order = res.data && Array.isArray(res.data.slotFillOrder) ? res.data.slotFillOrder : null;
      return { add: n(order ? order.length : before.room || 0) };
    }
    if (step.act === "use") return res.removed ? { drop: n(1) } : {};
    if (step.act === "sell") return { drop: n(res.sold || 0), cash: res.value || 0 };
    if (step.act === "buy") {
      const got = res.bought || step.amount;
      const row = before.rows.find((r) => r.id === step.ref.id);
      const w = before.wallet;
      const special = w && row && row.type === w.extraType ? Math.min(got, w.extra || 0) : 0;
      return { add: n(got), special, cash: -(res.total || got * (step.price || 0)),
               stock: { id: step.ref.id, by: -got } };
    }
    return {};
  }

  function showInTorn(res, cashWas) {
    corrected(pageNow(Page.mode()));
    const bag = !!res.emptied && Page.emptyTornSlots(res.emptied);
    const cash = !!res.cash && Page.moveTornCash(res.cash, cashWas);
    for (const e of edits) {
      if (bag && e.bag !== null && !e.lateBag) e.rebag = true;
      if (cash && e.cash !== null && !e.lateCash) e.recash = true;
    }
    return { bag, cash };
  }

  const WINDOWS_EVERY_MS = 5 * 60_000;

  function countryCode() {
    const code = Trip.get().country;
    if (code) return code;
    const name = String(document.body.dataset.country || "").replace(/-/g, " ").toLowerCase();
    return Data.CODE_BY_NAME[name] || null;
  }

  async function loadWindows() {
    const code = countryCode();
    if (!code || !Oracle.haveToken()) return;
    if (windows.code === code && Date.now() - windows.at < WINDOWS_EVERY_MS) return;
    windows = { code, at: Date.now(), bands: windows.code === code ? windows.bands : {} };
    try {
      const batch = await Oracle.forecasts(code, { travel: Settings.get("travel_type") });
      windows.bands = batch.restocks || {};
      paint();
    } catch (err) {
      Env.log.warn("assist restock windows failed", err.message);
    }
  }

  function windowNote(track) {
    for (const ref of track) {
      const band = windows.bands[String(ref.id)];
      const from = band && Date.parse(band.from || band.p50);
      const to = band && Date.parse(band.to || band.p50);
      if (!from || isNaN(from)) continue;
      if (to && Date.now() > to) return ref.name + " restock overdue.";
      return ref.name + " restock " + Fmt.clock(from) + (to > from ? "–" + Fmt.clock(to) : "") + ".";
    }
    return "";
  }

  function visit() {
    const v = Env.read(VISIT_KEY, null);
    return v && typeof v === "object" ? v : {};
  }

  function markVisit(patch) {
    Env.write(VISIT_KEY, Object.assign(visit(), patch));
  }

  let apiHosp = { key: null, at: 0 };
  let selfHosp = false;

  function hospKey() {
    const until = Page.hospitalUntil();
    if (until === null) return Page.hospitalLayout() ? "layout" : null;
    return until > Date.now() ? String(until) : null;
  }

  function inHospital() {
    const key = hospKey();
    const v = visit();
    if (!key) {
      return selfHosp || (Page.hospitalUntil() === null && !!observed && observed.at > loadedAt
        && observed.state === "Hospital");
    }
    if (v.medOut && v.medKey === key) return false;
    return !(apiHosp.key === key && observed && observed.state !== "Hospital" && observed.at > apiHosp.at);
  }

  const BEST_KEY = "assist_best";
  const BEST_MS = 30 * 60_000;
  let bestTried = { code: null, at: 0 };

  const bestOn = () => Settings.get("assist_auto_track");
  const bestCode = () => (Page.mode() === "abroad" ? countryCode() : destination());

  function best() {
    const b = Env.read(BEST_KEY, null);
    return b && Array.isArray(b.refs) ? b : null;
  }

  async function loadBest() {
    const code = bestOn() ? bestCode() : null;
    if (!code || !Oracle.haveToken()) return;
    const have = best();
    if (have && have.code === code && Date.now() - have.at < BEST_MS) return;
    if (bestTried.code === code && Date.now() - bestTried.at < 60_000) return;
    bestTried = { code, at: Date.now() };
    try {
      const shop = await Oracle.shop(code);
      const refs = (shop.items || [])
        .map((it) => ({ ref: { id: it.item_id, name: it.name },
                        gain: Data.margin(it.item_id, it.market_value, it.sell_price, it.cost) }))
        .filter((x) => x.gain > 0)
        .sort((a, b) => b.gain - a.gain)
        .slice(0, Settings.MAX_TRACKED)
        .map((x) => x.ref);
      Env.write(BEST_KEY, { code, at: Date.now(), refs });
      paint();
      Panel.refresh("assist");
    } catch (err) {
      Env.log.warn("assist best items failed", err.message);
    }
  }

  const NOT_SOLD_BACK = new Set([419, 420, 421]);
  const SHOP_LIST_MS = 30 * 60_000;
  let shopList = { code: null, at: 0, ids: null };

  async function loadShopList() {
    const code = Page.mode() === "abroad" ? countryCode() : null;
    if (!code || !Oracle.haveToken()) return;
    if (shopList.code === code && Date.now() - shopList.at < SHOP_LIST_MS) return;
    shopList = { code, at: Date.now(), ids: shopList.code === code ? shopList.ids : null };
    try {
      const shop = await Oracle.shop(code);
      if (shopList.code !== code) return;
      shopList.ids = (shop.items || []).map((it) => Number(it.item_id));
      paint();
    } catch (err) {
      shopList.at = Date.now() - SHOP_LIST_MS + 60_000;
      Env.log.warn("assist shop list failed", err.message);
    }
  }

  function buysHere(rows) {
    const known = shopList.code === countryCode() ? shopList.ids : null;
    if (!rows.length && !known) return null;
    const ids = new Set([...rows.map((r) => r.id), ...(known || [])]);
    return [...ids].filter((id) => !NOT_SOLD_BACK.has(id));
  }

  function bestShown() {
    const b = bestOn() ? best() : null;
    return !!b && b.code === bestCode();
  }

  function tracked() {
    const planLeg = Trip.get().active ? Trip.currentLeg() : null;
    if (planLeg && planLeg.item_id && Settings.get("assist_kit").hosp && planLeg.country === bestCode()) {
      return [{ id: planLeg.item_id, name: planLeg.item_name }];
    }
    if (bestShown()) return best().refs.slice(0, Settings.get("assist_best_n"));
    const picked = Settings.get("assist_track");
    const leg = Trip.get().active ? Trip.currentLeg() : null;
    if (!leg || !leg.item_id || picked.some((r) => r.id === leg.item_id)) return picked;
    return [...picked, { id: leg.item_id, name: leg.item_name }];
  }

  function destination() {
    const trip = Trip.get();
    if (Page.mode() !== "agency" && trip.country) return trip.country;
    const leg = trip.active ? Trip.currentLeg() : null;
    return Page.selectedDestination() || (leg && leg.country) || null;
  }

  function exportPick() {
    if (!Settings.get("assist_export")) return null;
    const code = destination();
    const best = code ? ViewExports.bestFor(code) : null;
    return best ? { id: best.id, name: best.name } : null;
  }

  const usedNames = (kit) => new Set([kit.hosp, kit.med].filter(Boolean).map((r) => r.name));
  const kitNames = (kit) => new Set([kit.hosp, kit.med, ...kit.extras].filter(Boolean).map((r) => r.name));
  const keptNames = (kit) => (Settings.get("assist_sell_extras") ? usedNames(kit) : kitNames(kit));

  let notedKey = "";

  async function notePacked(items) {
    const kit = Settings.get("assist_kit");
    const keep = keptNames(kit);
    const key = JSON.stringify([items, kit, [...keep]]);
    if (key === notedKey) return;
    notedKey = key;
    const names = [...new Set(items.filter((name) => !keep.has(name)))];
    const refs = [];
    if (names.length) {
      let catalogue;
      try { catalogue = await itemCatalogue(); } catch { notedKey = ""; return; }
      for (const name of names) {
        const it = catalogue.get(name);
        if (it) refs.push({ id: it.id, name });
      }
    }
    if (key !== notedKey || JSON.stringify(visit().sell || []) === JSON.stringify(refs)) return;
    markVisit({ sell: refs });
    paint();
  }

  function selectTarget() {
    const trip = Trip.get();
    const leg = trip.active ? Trip.currentLeg() : null;
    let target = Page.suggested();
    if (target) target = { code: target.code, from: target.from };
    else if (leg && leg.runtime.status === "pending") target = { code: leg.country, from: "plan" };
    else if (!trip.active && ViewShops.picked()) target = { code: ViewShops.picked(), from: "shops" };
    if (!target || target.code === skippedSelect || !Page.canPreselect(target.code)) return null;
    return target;
  }

  const mustFind = (name) => {
    const known = byName ? byName.get(name) : null;
    return !known || known.type === "Weapon" || known.type === "Armor";
  };

  let catalogueAt = 0;

  function loadCatalogue() {
    if (byName || Date.now() - catalogueAt < 60_000) return;
    catalogueAt = Date.now();
    itemCatalogue().then(() => paint()).catch(() => {});
  }

  function facts(seen) {
    const mode = Page.mode();
    const now = seen || corrected(pageNow(mode));
    const inv = now.inv;
    const v = visit();
    const kit = Settings.get("assist_kit");
    const pick = mode === "agency" ? exportPick() : null;
    return {
      mode,
      kit,
      target: mode === "agency" ? selectTarget() : null,
      selected: mode === "agency" ? Page.selectedDestination() : null,
      exportOn: Settings.get("assist_export"),
      track: tracked(),
      sell: v.sell || [],
      buys: mode === "abroad" ? buysHere(now.rows) : null,
      equipped: mode === "abroad"
        ? (bagSlots() || []).filter((s) => s.item && s.item.isEquipped).map((s) => s.item.name) : [],
      fill: pick && !kitNames(kit).has(pick.name) && !skipPack.has(pick.name) ? pick : null,
      skipPack: [...skipPack],
      skipped: { hosp: v.noHosp === true, med: v.noMed === true, leave: v.leave === true,
                 buy: v.noBuy || [] },
      carried: inv ? inv.items : null,
      room: inv ? inv.slots - inv.packed : null,
      hospital: inHospital(),
      outbound: Trip.get().phase === "outbound",
      rows: now.rows,
      wallet: now.wallet,
      bought: v.bought === true,
      medOut: v.medOut === true,
      medFree: v.medOut === true && Date.now() - (v.medAt || 0) < MED_FREE_MS ? v.medFree : null,
      hospUsed: v.hospUsed === true,
      slotsKnown: mode === "agency" ? true : bagSlots() !== null,
      findFirst: mode === "agency" ? (kit.extras || []).map((e) => e.name).filter(mustFind) : [],
      found: Object.fromEntries([...found].map(([name, hits]) => [name, hits.length])),
      faction: mode === "agency" ? [...kitNames(kit)].filter((name) => packSource(name) === "faction") : [],
      flown: mode === "abroad" && flown,
    };
  }

  const SUGGESTED_BY = {
    plan: "Suggested from your plan.",
    shops: "Suggested from the Shops tab you're currently viewing.",
    link: "Suggested from the link you opened.",
    alert: "Suggested from your alert.",
  };

  function selectStep(f) {
    const t = f.target;
    const now = f.selected ? " " + Data.name(f.selected) + " is currently selected." : "";
    return { act: "select", code: t.code, skip: "select",
             label: "Select " + Data.name(t.code), note: (SUGGESTED_BY[t.from] || "") + now };
  }

  function decide(f) {
    if (f.flown) return { act: "reload", label: "Reload" };
    if (f.mode === "agency" && f.target && (f.target.from === "link" || f.target.from === "alert")
        && f.selected !== f.target.code) {
      return selectStep(f);
    }
    const step = nextStep(f);
    if (step && f.mode === "abroad" && !f.carried && f.kit && (f.kit.hosp || f.kit.med)
        && (step.act === "buy" || step.act === "fly")) {
      return Object.assign({}, step, { act: "bag", label: "Read your bag", note: "Next: " + step.label + "." });
    }
    if (!step || f.slotsKnown !== false) return step;
    if (step.act === "use" || step.act === "sell") {
      return Object.assign({}, step, { act: "bag", label: "Read your bag", note: "Next: " + step.label + "." });
    }
    const med = f.kit && f.kit.med;
    const medIn = !!med && (f.carried || []).includes(med.name) && !(f.skipped || {}).med;
    if (step.watch && f.hospital && medIn) {
      return Object.assign({}, step, { act: "bag", label: "Read your bag",
                                       note: "Then the med-out is one press when stock arrives." });
    }
    return step;
  }

  function nextStep(f) {
    const count = (ref) => (ref && f.carried ? f.carried.filter((n) => n === ref.name).length : 0);
    const kit = f.kit || { hosp: null, hosps: 0, med: null, meds: 0, extras: [] };

    const buys = f.mode === "abroad" ? new Set(f.buys || []) : null;
    const worn = (ref) => (f.equipped || []).filter((n) => n === ref.name).length;
    const selling = (f.sell || [])
      .filter((ref) => !buys || buys.has(ref.id))
      .map((ref) => ({ ref, n: count(ref) - worn(ref) }))
      .filter((x) => x.n > 0);
    const toSell = selling.reduce((sum, x) => sum + x.n, 0);

    if (f.mode === "agency") {
      const need = [];
      if (kit.hosp && kit.hosps > 0) need.push({ ref: kit.hosp, n: kit.hosps });
      if (kit.med && kit.meds > 0) need.push({ ref: kit.med, n: kit.meds });
      for (const e of kit.extras || []) need.push({ ref: { id: e.id, name: e.name }, n: e.n });
      const fill = f.fill;
      if (!f.carried || (!need.length && !f.exportOn && !toSell)) return null;
      if (f.target && f.selected !== f.target.code) return selectStep(f);
      if (!need.length && !fill && !toSell) return null;
      for (const { ref, n } of need) {
        const have = count(ref);
        if (have < n && !(f.skipPack || []).includes(ref.name)) {
          if (f.room !== null && f.room <= 0) {
            if (have > 0) continue;
            return { label: "Your bag is full", note: "No room for " + ref.name + "." };
          }
          if ((f.findFirst || []).includes(ref.name) && !((f.found || {})[ref.name] > 0)) {
            return { act: "find", ref, skip: "pack", label: "Find " + ref.name,
                     note: "Looks in your inventory." };
          }
          if (f.room !== null && f.room > 1 && n - have >= f.room && !(f.faction || []).includes(ref.name)) {
            return { act: "fill", ref, room: f.room, skip: "pack",
                     label: "Fill " + ref.name + " (" + f.room + " slots)" };
          }
          return { act: "pack", ref, skip: "pack",
                   label: "Pack " + ref.name + " (" + (have + 1) + " of " + n + ")",
                   note: (f.faction || []).includes(ref.name) ? "From your faction." : "" };
        }
      }
      if (fill && f.room > 0) {
        return { act: "fill", ref: fill, room: f.room, skip: "pack", label: "Pack " + fill.name + " to sell",
                 note: "Fills your " + f.room + " free slots." };
      }
      return { label: need.length ? "Trip kit packed" : "Packed", note: "Ready to fly." };
    }

    if (f.mode === "flight") {
      if (!kit.hosp || !f.outbound) return null;
      // Sac pas lisible en vol : la liste des exports notée à l'agence suffit
      const exports = toSell ? selling.map((x) => x.n + " " + x.ref.name)
        : !f.carried ? (f.sell || []).map((r) => r.name) : [];
      if (exports.length) {
        return { label: "Sell on landing", note: exports.join(", ") + " to sell first, then self-hosp." };
      }
      if (f.hospUsed) return { label: "Self-hosp used", note: "You land in hospital." };
      if (f.carried && !count(kit.hosp)) return null;
      return { act: "use", ref: kit.hosp, label: "Self-hosp",
               note: "You can self-hosp close to landing, or wait till after you land." };
    }

    if (f.mode !== "abroad" || !f.wallet) return null;

    const free = Math.max(0, f.wallet.capacity - f.wallet.taken, f.bought ? 0 : f.medFree || 0);
    const skipped = f.skipped || {};
    const meds = kit.med && !skipped.med ? count(kit.med) : 0;
    const hospLeft = kit.hosp && !skipped.hosp ? count(kit.hosp) : 0;
    const extra = f.wallet.extra || 0;
    const shelves = f.track
      .filter((ref) => !(skipped.buy || []).includes(ref.name))
      .map((ref) => ({ ref, row: f.rows.find((r) => r.id === ref.id) }))
      .filter((x) => x.row)
      .map((x) => ({ ...x, room: free + (extra && x.row.type === f.wallet.extraType ? extra : 0) }));
    const room = shelves.reduce((most, x) => Math.max(most, x.room), free);
    const stock = shelves.reduce((sum, x) => sum + x.row.stock, 0);
    const extraStock = shelves.reduce((sum, x) => sum + (x.room > free ? x.row.stock : 0), 0);
    const names = (shelves.length ? shelves.map((x) => x.ref) : f.track).map((r) => r.name).join(", ");
    const want = free + toSell + (f.hospital && meds ? 1 : 0);
    const sale = () => {
      const { ref, n } = selling[0];
      return { act: "sell", ref, ready, skip: "sell", label: "Sell " + n + " " + ref.name };
    };
    const ready = shelves.length > 0 && (want > 0
      ? stock - Math.min(extraStock, room - free) >= want
      : room > free && extraStock >= room - free);
    const waiting = names ? "Waiting for " + names : "Add items to your buy list on the Assist tab";

    const buy = () => {
      for (const x of shelves) {
        if (x.row.stock <= 0 || !x.row.price) continue;
        const afford = Math.floor(f.wallet.money / x.row.price);
        const amount = Math.min(x.row.stock, x.room, afford);
        if (amount > 0) {
          const note = amount === x.room ? ""
            : afford < x.row.stock ? "Your cash covers " + amount + "."
                                   : "Only " + amount + " in stock.";
          return { act: "buy", ref: x.ref, amount, price: x.row.price, ready, skip: "buy", note,
                   label: "Buy " + amount + " " + x.ref.name };
        }
      }
      return null;
    };

    if (f.hospital) {
      const hospEnd = Page.hospitalUntil();
      if (!ready && hospLeft > 0 && hospEnd && hospEnd - Date.now() < 120_000) {
        return { act: "use", ref: kit.hosp, skip: "hosp", urgent: true, label: "Self-hosp again",
                 note: "Hospital ends in " + Math.max(0, Math.round((hospEnd - Date.now()) / 1000))
                   + " s, before the restock." };
      }
      if (!ready) return { label: waiting, note: want + room - free + " slots to fill.", ready, watch: true };
      if (meds > 0) {
        return { act: "use", ref: kit.med, ready, skip: "med",
                 label: "Med out (" + meds + " left)", note: "Restocked: " + stock + " in stock." };
      }
      if (toSell) return Object.assign(sale(), { note: "Works once you are out of hospital." });
      const step = buy();
      if (step) {
        return Object.assign(step, { note: (step.note + " Works once you are out of hospital.").trim() });
      }
      return { label: "Restocked", note: "Buy once you are out of hospital.", ready };
    }

    if (toSell) return sale();

    if (room === 0 && f.medOut && !f.bought) return { label: "Your bag is full", ready };
    const stocked = shelves.some((x) => x.row.stock > 0 && x.row.price > 0);
    if (room === 0 && !(meds && (hospLeft || stocked))) {
      return { act: "fly", label: "Fly home", note: "Your bag is full.", ready };
    }

    if (hospLeft && meds > 0) {
      return { act: "use", ref: kit.hosp, ready, skip: "hosp",
               label: "Self-hosp", note: "Frees the trip kit's slots, med out right after, then buy." };
    }
    // Fork : med-out encore en valise hors de l'hôpital (sortie naturelle) : l'utiliser libère sa place
    if (meds > 0 && stocked) {
      return { act: "use", ref: kit.med, ready, skip: "med",
               label: "Use " + kit.med.name, note: "Frees its slot, then buy." };
    }
    const step = buy();
    if (step) return step;
    if (hospLeft) {
      return { act: "use", ref: kit.hosp, ready, skip: "hosp",
               label: "Self-hosp", note: "Waits in hospital, safe from muggers." };
    }
    if (f.bought || skipped.leave) {
      return { act: "fly", label: "Fly home", note: room + " slots still free.", ready };
    }
    return { label: waiting, note: room + " slots to fill.", ready, watch: true, skip: "wait" };
  }

  function tally(names) {
    const counts = new Map();
    for (const name of names) counts.set(name, (counts.get(name) || 0) + 1);
    return [...counts].map(([name, n]) => (n > 1 ? name + " ×" + n : name)).join(", ");
  }

  function describe(f) {
    const parts = [f.mode];
    if (f.mode === "abroad") {
      const code = countryCode();
      if (code) parts.push(Data.name(code));
      parts.push(f.hospital ? "in hospital" : "out of hospital");
    }
    if (f.mode === "flight") parts.push(f.outbound ? "outbound" : "not outbound");
    if (f.mode === "agency" && f.selected) parts.push("selected " + Data.name(f.selected));
    if (f.wallet) {
      parts.push("bag " + f.wallet.taken + "/" + f.wallet.capacity + (f.wallet.extra ? " +" + f.wallet.extra : ""));
      parts.push(Fmt.price(f.wallet.money));
    } else if (f.room !== null && f.room !== undefined) {
      parts.push(f.room + " slots free");
    }
    if (f.carried) parts.push("carrying " + (f.carried.length ? tally(f.carried) : "nothing"));
    const stock = (f.track || []).map((ref) => {
      const row = (f.rows || []).find((r) => r.id === ref.id);
      return row ? ref.name + " " + row.stock + " at " + Fmt.price(row.price) : null;
    }).filter(Boolean);
    if (stock.length) parts.push("shelf " + stock.join(", "));
    return parts.join(" · ");
  }

  let stateKey = null;
  let shownKey = null;

  function noteState(f) {
    const key = f.mode + (f.mode === "abroad" ? (f.hospital ? " in hospital" : " out of hospital") : "");
    if (key === stateKey) return;
    stateKey = key;
    Env.log.event("travel page: " + key);
  }

  function noteShown(step, f) {
    if (busy) return;
    const key = step ? JSON.stringify([step.act || null, step.label, !!step.skip]) : "hidden";
    if (key === shownKey) return;
    shownKey = key;
    if (!step) { Env.log.event("assist bar hidden", describe(f)); return; }
    const how = !step.act ? " (nothing to press)" : "";
    Env.log.event("assist bar shows: " + step.label + how + (step.skip ? " + Skip" : ""),
                  [step.note, describe(f)].filter(Boolean).join(" | "));
  }

  function redrawn(was, shown) {
    const seen = () => {
      const now = pageNow(Page.mode());
      return { bag: shown.bag && now.bagKey !== was.bagKey, cash: shown.cash && now.cashKey !== was.cashKey };
    };
    const done = (s) => s.bag === shown.bag && s.cash === shown.cash;
    const first = seen();
    if (done(first)) return Promise.resolve(first);
    return new Promise((resolve) => {
      let timer = null;
      const observer = new MutationObserver(() => { if (done(seen())) finish(); });
      function finish() {
        observer.disconnect();
        clearTimeout(timer);
        try { resolve(seen()); } catch { resolve({ bag: false, cash: false }); }
      }
      observer.observe(document.querySelector("#travel-root") || document.body,
                       { childList: true, subtree: true, characterData: true });
      timer = setTimeout(finish, REDRAW_MS);
    });
  }

  async function press() {
    const page = pageNow(Page.mode());
    const before = facts(corrected(page));
    const step = decide(before);
    const label = step ? step.label : "a hidden button";
    const ignored = busy ? "still working" : !step || !step.act ? "nothing to press" : "";
    if (ignored) {
      Env.log.user("pressed " + label + ", ignored: " + ignored, describe(before));
      return;
    }
    Env.log.user("pressed " + step.label, describe(before));
    if (step.act === "reload") {
      Env.log.flush();
      window.location.reload();
      return;
    }
    if (step.act === "select") {
      Page.preselect(step.code, false);
      message = null;
      setTimeout(paint, 300);
      return;
    }
    const shop = Page.tornData("shop");
    const cashWas = shop && shop.data ? shop.data.money : null;
    const pending = { bag: edits.some((e) => e.lateBag && e.bag !== null),
                      cash: edits.some((e) => e.lateCash && e.cash !== null) };
    const stay = hospKey();
    busy = true;
    paint();
    const sentAt = Date.now();
    let res;
    try {
      res = await ACTIONS[step.act](step);
      Env.log.event("Torn " + (res.ok ? "accepted " : "refused ") + step.act
                      + (step.ref ? " " + step.ref.name : "") + (step.amount ? " ×" + step.amount : ""),
                    (res.message || "no message") + " | " + (Date.now() - sentAt) + " ms");
      if (res.ok) {
        const change = changeOf(step, res, before);
        const was = pageNow(Page.mode());
        const patched = showInTorn(res, cashWas);
        const shown = await redrawn(was, patched);
        if (shown.bag) Object.assign(change, { add: [], drop: [] });
        if (shown.cash) change.cash = 0;
        record(page, change, { bag: patched.bag && !shown.bag, cash: patched.cash && !shown.cash },
               { bag: pending.bag && !patched.bag, cash: pending.cash && !patched.cash });
      }
    } finally { busy = false; }
    const kit = Settings.get("assist_kit");
    const med = step.act === "use" && !!kit.med && step.ref.id === kit.med.id;
    if (step.act === "sell" && (res.ok || (res.refused && !inHospital()))) {
      markVisit({ sell: (visit().sell || []).filter((r) => r.id !== step.ref.id) });
    }
    if (res.ok && (step.act === "buy" || step.act === "sell")) {
      if (step.act === "buy") Trip.pageBuy(step.ref, res.bought || step.amount, step.price, sentAt);
      else Trip.walletMoved();
      PlanSync.changed();
      Panel.refresh("plan");
    }
    if (res.ok) {
      if (step.act === "buy") markVisit({ bought: true });
      if (step.act === "use" && Page.mode() === "flight") markVisit({ hospUsed: true });
      if (step.act === "use") markVisit({ medOut: med, medKey: med ? stay : null });
      if (step.act === "use") selfHosp = !med && Page.mode() === "abroad" && !!kit.hosp && step.ref.id === kit.hosp.id;
      if (med && before.wallet) {
        markVisit({ medAt: Date.now(),
                    medFree: Math.max(0, before.wallet.capacity - before.wallet.taken) + 1 });
      }
      if (step.act === "use") Tracker.poke();
    } else if (step.act === "buy" && visit().medOut && kit.med
               && (facts().carried || []).includes(kit.med.name)) {
      markVisit({ medOut: false });
    }
    message = res.message ? { text: res.message, tone: res.ok ? "" : "warn", link: res.link || "" } : null;
    paint();
  }

  function skip() {
    const f = facts();
    const step = decide(f);
    if (busy || !step || !step.skip) {
      Env.log.user("pressed Skip, ignored: " + (busy ? "still working" : "nothing to skip"), describe(f));
      return;
    }
    Env.log.user("pressed Skip on " + step.label, describe(f));
    const v = visit();
    if (step.skip === "pack") skipPack.add(step.ref.name);
    if (step.skip === "select") skippedSelect = step.code;
    if (step.skip === "sell") markVisit({ sell: (v.sell || []).filter((r) => r.id !== step.ref.id) });
    if (step.skip === "buy") markVisit({ noBuy: [...(v.noBuy || []), step.ref.name] });
    if (step.skip === "hosp") markVisit({ noHosp: true });
    if (step.skip === "med") markVisit({ noMed: true });
    if (step.skip === "wait") markVisit({ leave: true });
    message = null;
    paint();
  }

  const TONES = {
    soft: { type: "sine", gain: 0.15, notes: [880, 880] },
    loud: { type: "square", gain: 0.9, notes: [880, 1320, 880, 1320, 880, 1320] },
  };

  function beep(level = Settings.get("restock_sound")) {
    const tone = TONES[level];
    if (!tone) return;
    try {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      if (!Ctx) return;
      const ctx = new Ctx();
      tone.notes.forEach((hz, i) => {
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = tone.type;
        osc.frequency.value = hz;
        gain.gain.value = tone.gain;
        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.start(ctx.currentTime + i * 0.22);
        osc.stop(ctx.currentTime + i * 0.22 + 0.16);
      });
      setTimeout(() => ctx.close(), tone.notes.length * 220 + 500);
    } catch {}
  }

  let forkUrgent = false;

  function noticeReady(step) {
    const urgent = !!(step && step.urgent);
    if (urgent && !forkUrgent && Settings.get("alerts_on")) {
      beep();
      Env.toast("Hospital ending", (step.label + ". " + (step.note || "")).trim());
    }
    forkUrgent = urgent;
    const ready = !!(step && step.ready);
    if (ready && !wasReady && !alerted) {
      alerted = true;
      if (Settings.get("alerts_on")) {
        beep();
        Env.toast("Restocked", (step.label + ". " + (step.note || "")).trim());
      }
      Env.log.event("assist: restock seen");
    }
    if (!ready) alerted = false;
    wasReady = ready;
  }

  function focused() {
    try { return Env.visible() && document.hasFocus(); } catch { return Env.visible(); }
  }

  function build() {
    bar = document.createElement("div");
    bar.id = BAR_ID;
    bar.innerHTML = `
      <div class="oa-line"><span class="oa-brand">Torn Oracle</span><span class="oa-note"></span></div>
      <div class="oa-acts"><button type="button" class="oa-go"></button>
        <button type="button" class="oa-skip">Skip</button>
        <button type="button" class="oa-refresh" aria-label="Refresh" title="Refresh"><svg viewBox="0 0 24 24"
          width="18" height="18" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2.2"
          stroke-linecap="round" stroke-linejoin="round"><path d="M20 12a8 8 0 1 1-2.34-5.66L20 9"/>
          <path d="M20 4v5h-5"/></svg></button></div>
      <div class="oa-msg" role="status"></div>`;
    bar.querySelector(".oa-go").addEventListener("click", (ev) => {
      if (!ev.isTrusted) return;
      press();
    });
    bar.querySelector(".oa-skip").addEventListener("click", skip);
    const refresh = bar.querySelector(".oa-refresh");
    refresh.addEventListener("click", (ev) => {
      if (!ev.isTrusted) return;
      Env.log.user("pressed Refresh");
      refresh.classList.remove("is-spin");
      void refresh.offsetWidth;
      refresh.classList.add("is-spin");
      Page.refreshTorn();
    });
    refresh.addEventListener("animationend", () => refresh.classList.remove("is-spin"));
    Panel.tips(bar);
    return bar;
  }

  function paint() {
    if (!bar) return;
    const mode = Page.mode();
    const v = visit();
    if (mode === "agency" && Object.keys(v).some((k) => k !== "sell")) {
      Env.write(VISIT_KEY, v.sell ? { sell: v.sell } : {});
    }
    if (mode === "flight" && (v.bought || v.medOut)) markVisit({ bought: false, medOut: false });
    const seen = corrected(pageNow(mode));
    if (seen.inv && (mode === "agency" || (mode === "flight" && Trip.get().phase === "outbound"))) {
      notePacked(seen.inv.items);
    }
    if (mode === "abroad" && v.hospUsed) markVisit({ hospUsed: false });
    if (selfHosp && (mode !== "abroad" || hospKey())) selfHosp = false;
    if (mode === "abroad" && !focused()) {
      if (!drawn) bar.hidden = true;
      return;
    }
    loadBest();
    if (mode === "abroad") loadShopList();
    const f = facts(seen);
    if (mode === "agency" && f.kit && (f.kit.extras || []).length) loadCatalogue();
    const step = decide(f);
    TravelLock.update(f);
    noteState(f);
    if (mode === "abroad") {
      StockShare.offer();
      noticeReady(step);
      loadWindows();
      if (step && step.watch) {
        const note = windowNote(f.track);
        if (note) step.note = note + " " + step.note;
      }
    }
    noteShown(step, f);
    draw(step);
  }

  let drawn = "";
  function draw(step) {
    const view = step ? {
      dark: Page.darkMode(),
      ready: !!step.ready && !!step.act,
      watch: !!step.watch && !busy,
      label: busy ? "Working…" : step.label,
      disabled: busy || !step.act,
      skip: !!step.skip && !busy,
      note: step.note || "",
      msg: message ? message.text : "",
      tone: message && message.tone ? " is-" + message.tone : "",
      link: message && message.link ? message.link : "",
    } : null;
    const key = JSON.stringify(view);
    if (key === drawn) return;
    drawn = key;
    if (!view) { bar.hidden = true; return; }
    bar.hidden = false;
    bar.classList.toggle("o-dark", view.dark);
    bar.classList.toggle("is-ready", view.ready);
    bar.classList.toggle("is-watch", view.watch);
    const btn = bar.querySelector(".oa-go");
    btn.textContent = view.label;
    btn.disabled = view.disabled;
    bar.querySelector(".oa-skip").hidden = !view.skip;
    bar.querySelector(".oa-note").textContent = view.note;
    const msg = bar.querySelector(".oa-msg");
    msg.textContent = view.msg;
    if (view.link) {
      const a = document.createElement("a");
      a.href = view.link;
      a.target = "_blank";
      a.rel = "noopener";
      a.style.color = "var(--oa-accent)";  // même couleur une fois visité
      a.textContent = "Buy on the item market";
      msg.append(" ", a);
    }
    msg.className = "oa-msg" + view.tone;
  }

  function schedule() {
    if (pending) return;
    pending = requestAnimationFrame(() => { pending = null; paint(); });
  }

  function watchShop() {
    if (observer) return;
    const root = document.querySelector("#travel-root");
    if (!root) return;
    observer = new MutationObserver(() => { if (focused()) schedule(); });
    observer.observe(root, { childList: true, subtree: true, characterData: true });
  }

  function mount() {
    const first = !bar;
    if (first) build();
    if (first && Page.mode() === "abroad" && hospKey() && visit().medOut) {
      markVisit({ medOut: false });
    }
    if (Page.mode() === "other") {
      if (bar.parentNode) bar.parentNode.removeChild(bar);
      return;
    }
    Page.placeBar(bar);
    watchShop();
    if (first || !drawn) paint();
  }

  function onObservation(obs) {
    if (!obs || !obs.state) return;
    observed = { at: obs.at || Date.now(), state: obs.state };
    const key = hospKey();
    if (key && obs.state === "Hospital") apiHosp = { key, at: observed.at };
    paint();
  }

  window.addEventListener("focus", () => schedule());
  document.addEventListener("visibilitychange", () => schedule());

  let byName = null;

  async function itemCatalogue() {
    if (!byName) {
      const payload = await Torn.items();
      const list = Array.isArray(payload.items) ? payload.items : Object.values(payload.items || {});
      byName = new Map(list.map((it) => [it.name, {
        id: Number(it.id),
        type: Data.itemType(it.type),
        abroad: !NOT_SOLD_BACK.has(Number(it.id))
          && ((it.value && it.value.shops) || []).some((sh) => sh.country && sh.country !== "Torn"),
      }]));
    }
    return byName;
  }

  async function keptPacked(items) {
    const kit = Settings.get("assist_kit");
    const used = usedNames(kit);
    const keep = keptNames(kit);
    let kept = items.filter((name) => keep.has(name) && !used.has(name)).length;
    const others = items.filter((name) => !keep.has(name));
    if (!others.length) return kept;
    let catalogue;
    try { catalogue = await itemCatalogue(); } catch { return null; }
    for (const name of others) {
      const it = catalogue.get(name);
      if (it && !it.abroad) kept += 1;
    }
    return kept;
  }

  return { mount, paint, decide, onObservation, notePacked, keptPacked, tracked, beep, bestOn, bestShown };
})();

const ViewAssist = (() => {
  "use strict";

  let catalogue = null;
  let loading = false;
  let error = null;

  const tell = (text, tone) => Panel.flash(text, tone, "assist");

  async function loadCatalogue() {
    if (loading || catalogue || !Torn.haveKey()) return;
    loading = true;
    error = null;
    try {
      const payload = await Torn.items();
      const list = Array.isArray(payload.items) ? payload.items : Object.values(payload.items || {});
      catalogue = list.map((it) => ({
        id: Number(it.id),
        name: it.name,
        abroad: ((it.value && it.value.shops) || []).some((sh) => sh.country && sh.country !== "Torn"),
      })).filter((it) => it.id > 0 && it.name)
        .sort((a, b) => a.name.localeCompare(b.name));
    } catch (err) {
      error = err.message || String(err);
    } finally {
      loading = false;
      Panel.refresh("assist");
    }
  }

  function find(name, abroadOnly) {
    const low = name.trim().toLowerCase();
    return (catalogue || []).find((it) => it.name.toLowerCase() === low
                                          && (!abroadOnly || it.abroad)) || null;
  }

  function options(id, abroadOnly) {
    const items = (catalogue || []).filter((it) => !abroadOnly || it.abroad);
    return `<datalist id="${id}">${items.map((it) =>
      `<option value="${Fmt.esc(it.name)}"></option>`).join("")}</datalist>`;
  }

  function itemInput(slot, ref, list) {
    return `<input type="text" data-kit="${slot}" list="${list}" autocomplete="off"
      placeholder="Item name" value="${ref ? Fmt.esc(ref.name) : ""}">`;
  }

  function render(el) {
    if (!Torn.haveKey()) {
      el.innerHTML = `<div class="o-empty"><p>Add your Torn API key in Settings to pick items.</p></div>`;
      return;
    }
    if (!catalogue && !error) loadCatalogue();
    const kit = Settings.get("assist_kit");
    const picked = Settings.get("assist_track");
    const track = Assist.tracked();
    const best = Assist.bestShown();
    const toggle = (name, label) => `<label class="o-auto"><input type="checkbox"
      data-flag="${name}"${Settings.get(name) ? " checked" : ""}>${label}</label>`;
    const items = error
      ? `<p class="o-note is-warn">${Fmt.esc(error)}
           <button type="button" class="o-link" data-act="retry">Try again</button></p>`
      : !catalogue ? '<p class="o-note">Loading items…</p>' : "";

    el.innerHTML = `
      <p class="o-note" style="margin:0 0 12px">This tab makes flying as safe and quick as possible.
        Once you set it up, a button appears at the top of the travel page. Click it to self-hosp
        when you land, wait for a restock, buy your items and fly home, all from one button.</p>
      ${items}
      <div class="o-group"><h4>Trip kit</h4>
        <div class="o-field"><span class="o-field-label">Self-hosp item</span>
          ${itemInput("hosp", kit.hosp, "oracle-all-items")}</div>
        ${kit.hosp && !Settings.aimAtRestock() ? `<p class="o-note is-warn">Assist works with the start
          of the restock window. Your landing time is set to when stock is likely there.
          <button type="button" class="o-link" data-act="aim">Land at the start of the restock window</button></p>` : ""}
        <div class="o-field"><span class="o-field-label">Self-hosp items to pack</span>
          <input type="number" data-kit="hosps" min="0" max="${Settings.MAX_MEDS}" step="1"
                 value="${kit.hosps}"></div>
        <div class="o-field"><span class="o-field-label">Med-out item</span>
          ${itemInput("med", kit.med, "oracle-all-items")}</div>
        <div class="o-field"><span class="o-field-label">Med-out items to pack</span>
          <input type="number" data-kit="meds" min="0" max="${Settings.MAX_MEDS}" step="1"
                 value="${kit.meds}"></div>
        <p class="o-note">${toggle("fork_kit_faction",
          "When you have none, take kit items from your faction's armoury")}</p>
      </div>
      <div class="o-group"><h4>Other items to pack ${toggle("assist_sell_extras", "Sell abroad")}</h4>
        ${kit.extras.length ? `<div class="o-chips">${kit.extras.map((e) => `
          <span class="o-chip is-on">${Fmt.esc(e.name)} × ${e.n}
            <button type="button" class="o-link" data-unpack="${e.id}" aria-label="Remove">×</button>
          </span>`).join("")}</div>` : ""}
        <p class="o-note">Extra items may reduce how many items you can buy abroad.</p>
        ${kit.extras.length < Settings.MAX_EXTRAS ? `<div class="o-keyform">
          <input type="text" data-extra list="oracle-all-items" autocomplete="off"
                 placeholder="Add an item to pack">
          <input type="number" data-extra-n min="1" max="${Settings.MAX_EXTRA_COUNT}" step="1"
                 value="1" aria-label="How many" style="width:4.5em">
          <button type="button" class="o-btn" data-act="pack">Add</button></div>` : ""}
      </div>
      <div class="o-group"><h4>Items to sell abroad</h4>
        <p class="o-note">When you land, the button sells the packed items that the shop there
          also sells. ${Settings.get("assist_sell_extras") ? "Your trip kit is kept."
            : "Your trip kit and other items to pack are kept."}</p>
        <p class="o-note">${toggle("assist_export", "Pack the best export for your destination")}</p>
      </div>
      <div class="o-group"><h4>Buy list</h4>
        ${CashWarning.warning(track)}
        ${track.length ? `<div class="o-chips">${track.map((ref, i) => `
          <span class="o-chip is-on">${i + 1}. ${Fmt.esc(ref.name)}${!best && picked.some((p) => p.id === ref.id) ? `
            ${i > 0 ? `<button type="button" class="o-link" data-up="${ref.id}" aria-label="Move up">↑</button>` : ""}
            <button type="button" class="o-link" data-drop="${ref.id}" aria-label="Remove">×</button>` : ""}
          </span>`).join("")}</div>` : ""}
        <p class="o-note">${best
          ? "The most profitable items of the country you fly to. Your own list is kept for when this is off."
          : picked.length
            ? "The first item in stock is bought first. Your plan's item comes after your own."
            : track.length ? "This is your plan's item. Add items to buy others."
                           : "Add the items you fly for."}</p>
        ${!best && picked.length < Settings.MAX_TRACKED ? `<div class="o-keyform">
          <input type="text" data-track list="oracle-abroad-items" autocomplete="off"
                 placeholder="Add an item sold abroad">
          <button type="button" class="o-btn" data-act="track">Add</button></div>` : ""}
        <p class="o-note">${toggle("assist_auto_track", "Buy the best items")}
          ${Assist.bestOn() && !best ? "<br>The list is set when you pick a destination." : ""}</p>
        ${Assist.bestOn() ? `<div class="o-field"><span class="o-field-label">How many best items</span>
          <input type="number" data-best-n min="1" max="${Settings.MAX_TRACKED}" step="1"
                 value="${Settings.get("assist_best_n")}"></div>` : ""}
      </div>
      ${catalogue ? options("oracle-all-items", false) + options("oracle-abroad-items", true) : ""}`;
    wire(el);
  }

  function setKit(patch) {
    const next = Object.assign({}, Settings.get("assist_kit"), patch);
    const ids = [next.hosp, next.med].filter(Boolean).map((r) => r.id)
      .concat(next.extras.map((e) => e.id));
    if (new Set(ids).size !== ids.length) {
      tell("Each item can be in the kit once.", "warn");
      Panel.refresh("assist", true);
      return;
    }
    Settings.set("assist_kit", next);
    Assist.paint();
    Panel.refresh("assist", true);
  }

  function addTracked(el) {
    const input = el.querySelector("[data-track]");
    const name = input ? input.value : "";
    if (!name.trim()) return;
    const hit = find(name, true);
    if (!hit) { tell("No item sold abroad is named " + name.trim() + ".", "warn"); return; }
    if (Settings.get("assist_track").some((r) => r.id === hit.id)) {
      tell(hit.name + " is already on your buy list.", "warn");
      return;
    }
    Settings.set("assist_track", [...Settings.get("assist_track"), { id: hit.id, name: hit.name }]);
    Assist.paint();
    Panel.refresh("assist", true);
  }

  function addExtra(el) {
    const input = el.querySelector("[data-extra]");
    const name = input ? input.value : "";
    if (!name.trim()) return;
    const hit = find(name, false);
    if (!hit) { tell("No item is named " + name.trim() + ".", "warn"); return; }
    const n = Math.round(Number(el.querySelector("[data-extra-n]").value));
    if (!(n >= 1 && n <= Settings.MAX_EXTRA_COUNT)) {
      tell("Pack between 1 and " + Settings.MAX_EXTRA_COUNT + ".", "warn");
      return;
    }
    const extras = Settings.get("assist_kit").extras;
    setKit({ extras: [...extras, { id: hit.id, name: hit.name, n }] });
  }

  function wire(el) {
    for (const input of el.querySelectorAll('input[data-kit="hosp"], input[data-kit="med"]')) {
      input.addEventListener("change", () => {
        const slot = input.dataset.kit;
        if (!input.value.trim()) { setKit({ [slot]: null }); return; }
        const hit = find(input.value, false);
        if (!hit) { tell("No item is named " + input.value.trim() + ".", "warn"); return; }
        setKit({ [slot]: { id: hit.id, name: hit.name } });
      });
    }
    const bestN = el.querySelector("[data-best-n]");
    if (bestN) {
      bestN.addEventListener("change", () => {
        const n = Math.round(Number(bestN.value));
        if (!(n >= 1 && n <= Settings.MAX_TRACKED)) {
          tell("Pick between 1 and " + Settings.MAX_TRACKED + ".", "warn");
          return;
        }
        Settings.set("assist_best_n", n);
        Assist.paint();
        Panel.refresh("assist", true);
      });
    }
    for (const slot of ["hosps", "meds"]) {
      const input = el.querySelector(`input[data-kit="${slot}"]`);
      if (!input) continue;
      input.addEventListener("change", () => {
        const n = Math.round(Number(input.value));
        setKit({ [slot]: n >= 0 ? Math.min(n, Settings.MAX_MEDS) : 0 });
      });
    }
    const track = el.querySelector("[data-track]");
    if (track) {
      track.addEventListener("keydown", (ev) => { if (ev.key === "Enter") addTracked(el); });
    }
    for (const box of el.querySelectorAll("[data-flag]")) {
      box.addEventListener("change", () => {
        Settings.set(box.dataset.flag, box.checked);
        Assist.paint();
        Panel.refresh("assist", true);
      });
    }
    const extra = el.querySelector("[data-extra]");
    if (extra) {
      extra.addEventListener("keydown", (ev) => { if (ev.key === "Enter") addExtra(el); });
    }
    for (const btn of el.querySelectorAll("[data-unpack]")) {
      btn.addEventListener("click", () => {
        const id = Number(btn.dataset.unpack);
        setKit({ extras: Settings.get("assist_kit").extras.filter((e) => e.id !== id) });
      });
    }
    for (const btn of el.querySelectorAll("[data-act]")) {
      btn.addEventListener("click", () => {
        if (btn.dataset.act === "track") addTracked(el);
        if (btn.dataset.act === "pack") addExtra(el);
        if (btn.dataset.act === "retry") { error = null; loadCatalogue(); }
        if (btn.dataset.act === "aim") {
          Settings.set("landing_aim", "restock");
          if (Trip.get().active) tell("Re-plan to use the new landing time.");
          Panel.refresh("assist", true);
        }
      });
    }
    for (const btn of el.querySelectorAll("[data-drop]")) {
      btn.addEventListener("click", () => {
        const id = Number(btn.dataset.drop);
        Settings.set("assist_track", Settings.get("assist_track").filter((r) => r.id !== id));
        Assist.paint();
        Panel.refresh("assist", true);
      });
    }
    for (const btn of el.querySelectorAll("[data-up]")) {
      btn.addEventListener("click", () => {
        const list = Settings.get("assist_track").slice();
        const i = list.findIndex((r) => r.id === Number(btn.dataset.up));
        if (i > 0) [list[i - 1], list[i]] = [list[i], list[i - 1]];
        Settings.set("assist_track", list);
        Assist.paint();
        Panel.refresh("assist", true);
      });
    }
  }

  return { id: "assist", label: "Assist", render };
})();

const ViewHistory = (() => {
  "use strict";

  const RANGES = [[7, "7 days"], [30, "30 days"], [90, "90 days"], [365, "1 year"]];
  const RANGE_KEY = "history_range";
  const TTL_MS = 5 * 60_000;
  const RECENT_SHOWN = 8;
  const WEEKLY_AFTER = 90;
  const SETTLE_MS = 10_000;
  const MIN_BARS = 7;

  const cache = {};
  let range = RANGES.some(([d]) => d === Env.read(RANGE_KEY, 30)) ? Env.read(RANGE_KEY, 30) : 30;
  let loading = false;
  let error = null;
  let allRecent = false;
  let confirming = false;
  let deleting = false;
  let waiting = false;

  const tell = (text, tone) => Panel.flash(text, tone, "history");
  const repaint = () => Panel.refresh("history");
  const fresh = (entry) => entry && Date.now() - entry.at < TTL_MS;

  function whenVisible() {
    if (waiting) return;
    waiting = true;
    const go = () => {
      if (!Env.visible()) return;
      document.removeEventListener("visibilitychange", go);
      waiting = false;
      repaint();
    };
    document.addEventListener("visibilitychange", go);
  }

  async function load(force) {
    if (!Oracle.haveToken() || loading) return;
    if (!force && fresh(cache[range])) return;
    if (!force && !Env.visible()) { whenVisible(); return; }
    const want = range;
    loading = true;
    error = null;
    repaint();
    try {
      cache[want] = { at: Date.now(), data: await Oracle.history(want) };
    } catch (err) {
      error = err.message;
    } finally {
      loading = false;
      repaint();
    }
  }

  function stale() {
    const soon = Date.now() - TTL_MS + SETTLE_MS;
    for (const entry of Object.values(cache)) entry.at = Math.min(entry.at, soon);
  }

  const dayLabel = (iso) => new Date(iso + "T00:00:00Z")
    .toLocaleDateString([], { month: "short", day: "numeric", timeZone: "UTC" });

  function whenLabel(ms) {
    const d = new Date(ms);
    const today = new Date();
    const yesterday = new Date(today.getTime() - 86_400_000);
    const same = (a, b) => a.toDateString() === b.toDateString();
    const day = same(d, today) ? "Today" : same(d, yesterday) ? "Yesterday"
      : d.toLocaleDateString([], { weekday: "short" });
    return day + " " + Fmt.clock(ms);
  }

  function buckets(data) {
    const all = data.by_day || [];
    const first = data.first_at ? new Date(data.first_at).toISOString().slice(0, 10) : null;
    const start = first ? all.findIndex((d) => d.day >= first) : 0;
    const days = all.slice(Math.max(0, Math.min(start < 0 ? 0 : start, all.length - MIN_BARS)));
    if (data.days <= WEEKLY_AFTER) {
      return days.map((d) => ({ label: dayLabel(d.day), profit: d.profit, legs: d.legs }));
    }
    const out = [];
    for (let end = days.length; end > 0; end -= 7) {
      const chunk = days.slice(Math.max(0, end - 7), end);
      out.unshift({
        label: "Week of " + dayLabel(chunk[0].day),
        profit: chunk.reduce((n, d) => n + d.profit, 0),
        legs: chunk.reduce((n, d) => n + d.legs, 0),
      });
    }
    return out;
  }

  const runs = (n) => n + (n === 1 ? " run" : " runs");

  function readout(b) {
    return `<b>${Fmt.esc(b.label)}</b><span>${Fmt.money(b.profit)}</span>`
      + `<span class="o-hist-dim">${runs(b.legs)}</span>`;
  }

  function chart(data) {
    const bars = buckets(data);
    const top = Math.max(0, ...bars.map((b) => b.profit));
    const low = Math.min(0, ...bars.map((b) => b.profit));
    const span = top - low || 1;
    const W = 600, H = 120;
    const zero = H * top / span;
    const slot = W / bars.length;
    const gap = Math.min(4, slot * 0.25);
    const lastRun = bars.map((b) => b.legs > 0).lastIndexOf(true);
    const focus = lastRun < 0 ? bars.length - 1 : lastRun;
    const rects = bars.map((b, i) => {
      if (!b.profit) return "";
      const h = Math.max(1.5, Math.abs(b.profit) / span * H);
      const y = b.profit > 0 ? zero - h : zero;
      const cls = [b.profit < 0 ? "is-neg" : "", i === focus ? "is-on" : ""].filter(Boolean).join(" ");
      return `<rect class="${cls}" data-i="${i}" x="${(i * slot + gap / 2).toFixed(2)}"
        y="${y.toFixed(2)}" width="${(slot - gap).toFixed(2)}" height="${h.toFixed(2)}" rx="1.5"/>`;
    }).join("");
    const hits = bars.map((b, i) => `<rect class="o-hist-hit" data-i="${i}" x="${(i * slot).toFixed(2)}"
      y="0" width="${slot.toFixed(2)}" height="${H}"/>`).join("");
    const mid = bars[Math.floor((bars.length - 1) / 2)];
    return `<section class="o-hist-card">
      <div class="o-hist-head"><h4>Profit per ${data.days > WEEKLY_AFTER ? "week" : "day"}</h4>
        <span class="o-hist-dim">Torn time</span></div>
      <div class="o-hist-readout" aria-live="polite">${readout(bars[focus])}</div>
      <div class="o-hist-plot">
        <span class="o-hist-max">${Fmt.money(top)}</span>
        <svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" role="img"
          aria-label="Profit per ${data.days > WEEKLY_AFTER ? "week" : "day"}">
          <line class="o-hist-grid" x1="0" x2="${W}" y1="0.5" y2="0.5"/>
          <line class="o-hist-zero" x1="0" x2="${W}" y1="${zero.toFixed(2)}" y2="${zero.toFixed(2)}"/>
          ${rects}${hits}
        </svg>
      </div>
      <div class="o-hist-axis"><span>${Fmt.esc(bars[0].label)}</span>
        <span>${Fmt.esc(mid.label)}</span><span>${Fmt.esc(bars[bars.length - 1].label)}</span></div>
    </section>`;
  }

  function tile(label, value, sub, tone) {
    return `<div class="o-hist-tile">
      <span class="o-cap">${label}</span>
      <b class="o-hist-big">${value}</b>
      <span class="o-hist-sub${tone ? " is-" + tone : ""}">${sub || "&nbsp;"}</span>
    </div>`;
  }

  function tiles(data) {
    const t = data.totals;
    let change = null, tone = "";
    if (t.prev_profit !== null && t.prev_profit !== undefined && t.prev_profit !== 0) {
      const pct = Math.round((t.profit - t.prev_profit) / Math.abs(t.prev_profit) * 100);
      tone = pct >= 0 ? "go" : "bad";
      change = (pct >= 0 ? "Up " : "Down ") + Math.abs(pct) + "% on the "
        + (data.days === 7 ? "week" : data.days + " days") + " before";
    }
    const misses = [t.missed ? t.missed + " missed" : null,
                    t.unconfirmed ? t.unconfirmed + " not confirmed" : null].filter(Boolean);
    return `<div class="o-hist-tiles">
      ${tile("Profit", Fmt.money(t.profit), change || "Spent " + Fmt.money(t.spend), tone)}
      ${tile("Runs", String(t.legs), misses.join(", ") || "None missed")}
      ${tile("Per flight hour", t.per_hour === null ? "—" : Fmt.money(t.per_hour),
             t.air_ms ? Fmt.duration(t.air_ms) + " in the air" : "")}
      ${tile("Per item", t.per_item === null ? "—" : Fmt.money(t.per_item),
             t.units.toLocaleString() + " items bought")}
    </div>`;
  }

  function bars(title, rows, label, sub) {
    if (!rows.length) return "";
    const top = Math.max(1, ...rows.map((r) => Math.abs(r.profit)));
    return `<section class="o-hist-card">
      <div class="o-hist-head"><h4>${title}</h4></div>
      ${rows.map((r) => `<div class="o-hist-row">
        <span class="o-hist-name">${label(r)}<span class="o-sub">${sub(r)}</span></span>
        <b class="o-hist-val${r.profit < 0 ? " is-bad" : ""}">${Fmt.money(r.profit)}</b>
        <span class="o-hist-track"><i class="${r.profit < 0 ? "is-neg" : ""}"
          style="width:${Math.max(2, Math.abs(r.profit) / top * 100).toFixed(1)}%"></i></span>
      </div>`).join("")}
    </section>`;
  }

  function recent(data) {
    const list = data.recent || [];
    if (!list.length) return "";
    const shown = allRecent ? list : list.slice(0, RECENT_SHOWN);
    const what = (r) => r.status === "unconfirmed" ? "Not confirmed"
      : r.items.length ? r.items.map((i) => i.units + " " + Fmt.esc(i.name)).join(" + ")
        : "Nothing bought";
    return `<section class="o-hist-card">
      <div class="o-hist-head"><h4>Last 7 days</h4>
        <span class="o-hist-dim">${runs(list.length)}</span></div>
      ${shown.map((r) => `<div class="o-hist-run${r.status === "done" ? "" : " is-" + r.status}">
        <span class="o-hist-when">${Fmt.esc(whenLabel(r.home_at))}</span>
        <span class="o-hist-name">${Flags.place(r.country)}<span class="o-sub">${what(r)}</span></span>
        <b class="o-hist-val">${r.status === "unconfirmed" ? "—" : Fmt.money(r.profit)}</b>
      </div>`).join("")}
      ${list.length > RECENT_SHOWN ? `<button type="button" class="o-link o-hist-more" data-act="more">${
        allRecent ? "Show fewer" : "Show all " + list.length}</button>` : ""}
    </section>`;
  }

  function foot(data) {
    const since = data.first_at
      ? "Saved since " + new Date(data.first_at).toLocaleDateString([], { month: "short", day: "numeric", year: "numeric" }) + ". "
      : "";
    const ask = !data.first_at ? "" : confirming
      ? `<div class="o-hist-confirm"><span>Delete every saved run? This cannot be undone.</span>
          <span class="o-acts"><button type="button" class="o-btn is-danger" data-act="delete-yes"
            ${deleting ? "disabled" : ""}>${deleting ? '<span class="o-spin" aria-hidden="true"></span>Deleting' : "Delete"}</button>
          <button type="button" class="o-btn" data-act="delete-no" ${deleting ? "disabled" : ""}>Cancel</button></span></div>`
      : '<button type="button" class="o-link" data-act="delete">Delete trip history</button>';
    return `<div class="o-hist-foot"><p class="o-note">${since}Profit is the margin expected when you bought.
      Runs are kept for one year.</p>${ask}</div>`;
  }

  function empty(text, retry) {
    return `<div class="o-empty"><p>${text}</p>${retry
      ? '<button type="button" class="o-btn" data-act="retry">Try again</button>' : ""}</div>`;
  }

  function body() {
    if (!Oracle.haveToken()) return empty("Trip history needs a Torn Oracle account. Set one up in Settings.");
    const entry = cache[range];
    if (!entry) {
      return error ? empty(Fmt.esc(error), true)
        : empty('<span class="o-spin" aria-hidden="true"></span>Loading your runs');
    }
    const data = entry.data;
    if (!data.totals.legs) {
      const off = data.keep === false;
      return empty(off ? "Trip history is off. Turn on Keep trip history in Settings, Options."
        : data.first_at ? "No runs in this period."
          : "No runs saved yet. Your runs show up here after you fly them.")
        + foot(data);
    }
    return tiles(data) + chart(data)
      + bars("By country", data.by_country, (r) => Flags.place(r.country),
             (r) => runs(r.legs) + ", " + r.units.toLocaleString() + " items")
      + bars("Top items", data.by_item, (r) => Fmt.esc(r.name),
             (r) => r.units.toLocaleString() + " bought")
      + recent(data) + foot(data)
      + (data.keep === false ? '<p class="o-note is-warn">Trip history is off. New runs are not saved.</p>' : "");
  }

  function top() {
    const entry = cache[range];
    const status = loading && entry ? '<span class="o-spin" aria-hidden="true"></span>Updating'
      : entry ? "Updated " + Fmt.ago(Date.now() - entry.at) : "";
    return `<div class="o-hist-top">
      <div class="o-chips" role="tablist">${RANGES.map(([d, label]) => `<button type="button"
        class="o-chip${d === range ? " is-on" : ""}" role="tab" aria-selected="${d === range}"
        data-range="${d}">${label}</button>`).join("")}</div>
      <span class="o-hist-dim">${status}</span>
    </div>`;
  }

  function wireChart(el) {
    const plot = el.querySelector(".o-hist-plot");
    const out = el.querySelector(".o-hist-readout");
    const entry = cache[range];
    if (!plot || !out || !entry) return;
    const list = buckets(entry.data);
    const pick = (ev) => {
      const i = ev.target && ev.target.dataset ? Number(ev.target.dataset.i) : NaN;
      if (!Number.isInteger(i) || !list[i]) return;
      out.innerHTML = readout(list[i]);
      for (const r of plot.querySelectorAll("rect.is-on")) r.classList.remove("is-on");
      const bar = plot.querySelector('rect:not(.o-hist-hit)[data-i="' + i + '"]');
      if (bar) bar.classList.add("is-on");
    };
    plot.addEventListener("pointerover", pick);
    plot.addEventListener("click", pick);
  }

  async function remove() {
    deleting = true;
    repaint();
    try {
      await Oracle.historyDelete();
      for (const k of Object.keys(cache)) delete cache[k];
      confirming = false;
      tell("Trip history deleted.");
      load(true);
    } catch (err) {
      tell(err.message, "bad");
    } finally {
      deleting = false;
      repaint();
    }
  }

  function render(el) {
    if (!fresh(cache[range]) && !loading && !error) setTimeout(() => load(false), 0);
    el.innerHTML = `<div class="o-hist">${top()}${body()}</div>`;
    for (const btn of el.querySelectorAll("[data-range]")) {
      btn.addEventListener("click", () => {
        range = Number(btn.dataset.range);
        Env.write(RANGE_KEY, range);
        error = null;
        allRecent = false;
        repaint();
        load(false);
      });
    }
    const on = (act, fn) => {
      const btn = el.querySelector('[data-act="' + act + '"]');
      if (btn) btn.addEventListener("click", fn);
    };
    on("retry", () => load(true));
    on("more", () => { allRecent = !allRecent; repaint(); });
    on("delete", () => { confirming = true; repaint(); });
    on("delete-no", () => { confirming = false; repaint(); });
    on("delete-yes", remove);
    wireChart(el);
  }

  return { id: "history", label: "History", render, refresh: (force) => load(force),
           refreshEvery: 60_000, stale };
})();

const News = (() => {
  "use strict";

  const LIST_KEY = "news";
  const SEEN_KEY = "news_seen";
  const EVERY_MS = 15 * 60_000;

  let lastFetch = 0;

  function list() {
    const v = Env.read(LIST_KEY, []);
    return Array.isArray(v) ? v : [];
  }

  function seen() {
    const v = Env.read(SEEN_KEY, []);
    return Array.isArray(v) ? v : [];
  }

  function unread() {
    const ids = seen();
    return list().filter((n) => !ids.includes(n.id));
  }

  function markRead() {
    const ids = list().map((n) => n.id);
    if (ids.every((id) => seen().includes(id))) return;
    Env.write(SEEN_KEY, ids);
    Bus.emit("news");
  }

  async function fetchNow() {
    lastFetch = Date.now();
    try {
      const notices = await Oracle.announcements();
      if (!Array.isArray(notices)) return;
      const before = JSON.stringify(list());
      Env.write(LIST_KEY, notices);
      if (JSON.stringify(notices) !== before) Bus.emit("news");
    } catch (err) {
      Env.log.warn("announcements read failed", err.message);
    }
  }

  function start() {
    fetchNow();
    setInterval(() => {
      if (Env.visible() && Date.now() - lastFetch >= EVERY_MS) fetchNow();
    }, 60_000);
  }

  return { list, unread, markRead, start };
})();

const ViewNews = (() => {
  "use strict";

  const freshNow = new Set();
  const opened = new Set();

  const isLong = (text) => String(text).length > 280 || String(text).split("\n").length > 4;

  function inline(text) {
    return Fmt.esc(text)
      .replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>")
      .replace(/https?:\/\/[^\s<"']+/g,
        (url) => `<a href="${url}" target="_blank" rel="noopener">${url}</a>`)
      .replace(/\n/g, "<br>");
  }

  function body(text) {
    let html = "", steps = "";
    const STEP = /^\s*\d+[.)]\s+([\s\S]*)$/;
    for (const para of String(text).split(/\n{2,}/)) {
      const lines = para.split("\n");
      const parts = lines.length > 1 && lines.every((l) => STEP.test(l)) ? lines : [para];
      const step = STEP.exec(parts[0]);
      if (step) {
        for (const part of parts) steps += `<li>${inline(STEP.exec(part)[1])}</li>`;
        continue;
      }
      if (steps) { html += `<ol>${steps}</ol>`; steps = ""; }
      html += `<p>${inline(para)}</p>`;
    }
    return html + (steps ? `<ol>${steps}</ol>` : "");
  }

  function render(el) {
    for (const n of News.unread()) freshNow.add(n.id);
    const notices = News.list();
    el.innerHTML = notices.length ? notices.map((n) => `
      <article class="o-notice">
        <h4>${Fmt.esc(n.title)}${freshNow.has(n.id) ? ' <span class="o-new">New</span>' : ""}</h4>
        <div class="o-notice-when">${Fmt.esc(new Date(n.created_at).toLocaleDateString())}</div>
        <div class="o-notice-body${isLong(n.body) && !opened.has(n.id) ? " is-clamped" : ""}">${body(n.body)}</div>
        ${isLong(n.body) ? `<button type="button" class="o-link" data-more="${Fmt.esc(String(n.id))}">${
          opened.has(n.id) ? "Show less" : "Read more"}</button>` : ""}
      </article>`).join("")
      : '<div class="o-empty"><p>No announcements.</p></div>';
    for (const btn of el.querySelectorAll("[data-more]")) {
      btn.addEventListener("click", () => {
        const n = notices.find((x) => String(x.id) === btn.dataset.more);
        if (!n) return;
        if (opened.has(n.id)) opened.delete(n.id); else opened.add(n.id);
        Panel.refresh("news", true);
      });
    }
    News.markRead();
  }

  return { id: "news", label: "News", render, badge: () => News.unread().length };
})();

const StockShare = (() => {
  "use strict";

  const GAP_MS = 5000;
  const CONFIRM_MS = 15000;

  let lastKey = "";
  let lastAt = 0;
  let timer = null;
  let confirmTimer = null;
  let liveKey = "";

  function focused() {
    try { return Env.visible() && document.hasFocus(); } catch { return false; }
  }

  function shopCountry() {
    const name = String(document.body.dataset.country || "").replace(/-/g, " ").toLowerCase();
    const code = Data.CODE_BY_NAME[name] || null;
    const known = Trip.get().country;
    return code && (!known || known === code) ? code : null;
  }

  function enabled() {
    return Settings.get("share_stock") && Oracle.haveToken();
  }

  function keyOf(code, rows) {
    return code + "|" + rows.map((r) => r.id + ":" + r.stock + ":" + r.price).join(",");
  }

  function live() {
    if (Page.mode() !== "abroad" || !focused()) return null;
    const code = shopCountry();
    const rows = Page.shopRows();
    return code && rows.length ? { code, rows } : null;
  }

  function offer() {
    const shop = live();
    const key = shop ? keyOf(shop.code, shop.rows) : "";
    if (key !== liveKey) {
      liveKey = key;
      Bus.emit("shop:live");
    }
    if (!shop || !enabled()) return;
    if (!timer) {
      const wait = lastAt + GAP_MS - Date.now();
      if (wait > 0) timer = setTimeout(() => { timer = null; send(); }, wait);
      else send();
    }
    if (!confirmTimer) {
      const wait = Math.max(0, lastAt + CONFIRM_MS - Date.now());
      confirmTimer = setTimeout(() => { confirmTimer = null; offer(); }, wait);
    }
  }

  function send() {
    if (!enabled()) return;
    const shop = live();
    if (!shop) return;
    const key = keyOf(shop.code, shop.rows);
    const readAt = Date.now();
    if (key === lastKey && readAt - lastAt < CONFIRM_MS) return;
    lastKey = key;
    lastAt = readAt;
    Oracle.shareStock({
      country: shop.code,
      age_ms: Date.now() - readAt,
      items: shop.rows.map((r) => ({ id: r.id, quantity: r.stock, cost: r.price || null })),
    }).catch((err) => Env.log.warn("stock share failed", err.message));
  }

  return { offer, live };
})();

// Fork : alerte d'export. Prix le plus bas à Torn (item market et bazaars) comparé au prix de rachat
// en direct d'une boutique étrangère ; bandeau sur toutes les pages, notification et bip au-dessus de la marge choisie.
const ExportWatch = (() => {
  "use strict";

  const WATCHES = "fork_export_watch";
  const SHARED = "fork_export_state";
  const POLL_MS = 60_000;
  const BAR_ID = "oracle-fork-export";
  const NOTIFY = "fork_export_notify";

  let shopItems = {};

  const list = () => Env.read(WATCHES, []);
  const shared = () => Env.read(SHARED, { at: 0, rows: {}, notified: {}, dismissed: {} });
  const keyOf = (w) => w.id + "|" + w.code;
  // Notifications par surveillance ; sans réglage propre, l'ancienne case globale (NOTIFY) s'applique
  const notifies = (w) => w.notify !== undefined ? w.notify : Env.read(NOTIFY, true);

  // Taille de valise réglée dans Oracle, moins le trip kit (self-hosp et objets de med-out)
  function units() {
    const kit = Settings.get("assist_kit") || {};
    const packed = (kit.hosp ? kit.hosps ?? 1 : 0) + (kit.med ? kit.meds || 0 : 0);
    return Math.max(0, (Settings.get("capacity") || 0) - packed);
  }

  function bazaar(id) {
    return new Promise((resolve) => Env.net({
      method: "GET", url: "https://weav3r.dev/api/marketplace/" + id, timeout: 20_000,
      onload: (res) => {
        try {
          const l = (JSON.parse(res.responseText).listings || [])[0];
          // tt-item-id : TornTools surligne l'objet dans le bazaar
          resolve(l ? { price: l.price, qty: l.quantity, where: "Bazaar",
                        url: "https://www.torn.com/bazaar.php?userId=" + l.player_id + "&tt-item-id=" + id } : null);
        } catch (e) { resolve(null); }
      },
      onerror: () => resolve(null),
      ontimeout: () => resolve(null),
    }));
  }

  async function row(w, shops) {
    shops[w.code] = shops[w.code] || Oracle.shop(w.code);
    const [shop, im, bz, meta] = await Promise.all([
      shops[w.code],
      Torn.get("market/" + w.id + "/itemmarket", { params: { limit: 1 } }),
      bazaar(w.id),
      Torn.get("torn/" + w.id + "/items", { ttl: 3_600_000 }),
    ]);
    const it = (shop.items || []).find((i) => Number(i.item_id) === w.id);
    if (!it) return { error: w.name + " is not sold in " + Data.name(w.code) + "." };
    // Un Black Market rachète à son prix du moment, les autres boutiques à 75 % (note de l'onglet Exports)
    const sold = ((((meta.items || [])[0] || {}).value || {}).shops || [])
      .find((s) => s.country === Data.name(w.code));
    const pays = Math.round(it.cost * (sold && /black market/i.test(sold.shop) ? 1 : 0.75));
    const l = (((im || {}).itemmarket || {}).listings || [])[0];
    const offers = [l && { price: l.price, qty: l.amount, where: "Item market",
                           url: "https://www.torn.com/page.php?sid=ItemMarket#/market/view=search&itemID=" + w.id },
                    bz].filter(Boolean);
    if (!offers.length) return { error: "No " + w.name + " for sale in Torn." };
    const best = offers.reduce((a, b) => (b.price < a.price ? b : a));
    return Object.assign(best, { pays, margin: pays - best.price });
  }

  async function poll(force) {
    const watches = list();
    const s = shared();
    if (!watches.length || !Torn.haveKey() || !Oracle.haveToken()) return paint();
    // Un seul onglet interroge les API par minute ; les autres lisent le résultat partagé
    if (!force && Date.now() - s.at < POLL_MS - 5_000) return paint();
    s.at = Date.now();
    Env.write(SHARED, s);
    const shops = {};
    const rows = {};
    for (const w of watches) {
      try { rows[keyOf(w)] = await row(w, shops); }
      catch (err) { rows[keyOf(w)] = { error: err.message }; }
    }
    Env.write(SHARED, Object.assign(shared(), { at: Date.now(), rows }));
    paint();
  }

  function hits() {
    const rows = shared().rows;
    return list().filter((w) => { const r = rows[keyOf(w)]; return r && !r.error && r.margin >= w.min; });
  }

  function beep() {
    try {
      const ctx = new (window.AudioContext || window.webkitAudioContext)();
      [0, 0.25, 0.5].forEach((at) => {
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.frequency.value = 988;
        gain.gain.value = 0.2;
        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.start(ctx.currentTime + at);
        osc.stop(ctx.currentTime + at + 0.15);
      });
      setTimeout(() => ctx.close(), 1500);
    } catch (e) {  }
  }

  function line(w, r, n) {
    return `${w.name}: ${Fmt.price(r.price)} (${r.where}, ${Fmt.count(r.qty)} for sale). `
      + `+${Fmt.price(r.margin)} each in ${Data.name(w.code)}.`;
  }

  function paint() {
    const s = shared();
    const n = units();
    // Notifications coupées pour une surveillance : rien hors de l'onglet Export watch
    const live = hits().filter((w) => notifies(w) && s.dismissed[keyOf(w)] !== s.rows[keyOf(w)].price);
    let changed = false;
    for (const w of live) {
      const r = s.rows[keyOf(w)];
      if (s.notified[keyOf(w)] === r.price) continue;
      s.notified[keyOf(w)] = r.price;
      changed = true;
      Env.toast("Export deal", line(w, r, n), () => { location.href = r.url; });
      beep();
    }
    for (const k of Object.keys(s.notified)) {
      if (!live.some((w) => keyOf(w) === k)) { delete s.notified[k]; changed = true; }
    }
    if (changed) Env.write(SHARED, s);

    // Une seule offre dans le bandeau : celle qui rapporte le plus sur un voyage
    const total = ([, r]) => r.margin * Math.min(n, r.qty);
    const shown = live.map((w) => [w, s.rows[keyOf(w)]])
      .sort((a, b) => total(b) - total(a)).slice(0, 1);
    let bar = document.getElementById(BAR_ID);
    if (!shown.length) { if (bar) bar.remove(); }
    else {
      if (!bar) {
        style();
        bar = document.createElement("div");
        bar.id = BAR_ID;
        bar.addEventListener("click", (ev) => {
          if (!ev.target.matches("[data-close]")) return;
          const now = shared();
          for (const w of hits()) now.dismissed[keyOf(w)] = now.rows[keyOf(w)].price;
          Env.write(SHARED, now);
          paint();
        });
      }
      // Sous le bouton d'Oracle en voyage (empilé quand on défile), sinon en tête du contenu ;
      // replacé si Torn redessine la page
      const assist = document.getElementById("oracle-assist");
      const root = document.getElementById("travel-root");
      const wrap = document.querySelector(".content-wrapper");
      if (assist && assist.parentNode && assist.isConnected) {
        if (assist.nextSibling !== bar) assist.parentNode.insertBefore(bar, assist.nextSibling);
      } else if (root && root.parentNode) {
        if (bar.nextSibling !== root) root.parentNode.insertBefore(bar, root);
      } else if (wrap) {
        if (wrap.firstChild !== bar) wrap.insertBefore(bar, wrap.firstChild);
      } else if (!bar.isConnected) document.body.prepend(bar);
      bar.style.top = assist && assist.isConnected ? assist.offsetHeight + 4 + "px" : "0";
      bar.classList.toggle("o-dark", Page.darkMode());
      const [w, r] = shown[0];
      bar.innerHTML = `<div class="oa-line"><span class="oa-brand">Torn Oracle</span>
          <span class="oa-note">Export deal</span>
          <button type="button" class="oa-x" data-close title="Hide until the price changes">&times;</button></div>
        <a class="oa-go" href="${Fmt.esc(r.url)}">${Fmt.esc(line(w, r, n))}</a>`;
    }
    Panel.refresh("exportwatch");
  }

  // Repris du bouton d'Oracle (#oracle-assist), dont le style n'est chargé que sur la page de voyage
  function style() {
    if (document.getElementById(BAR_ID + "-css")) return;
    const css = document.createElement("style");
    css.id = BAR_ID + "-css";
    css.textContent = `
#${BAR_ID} { --oa-bg: #fff; --oa-line: #dde3e9; --oa-dim: #4a5763; --oa-accent: #0d9488;
  position: sticky; top: 0; z-index: 50; box-sizing: border-box; width: 100%; margin: 0 0 8px;
  padding: 8px 10px; border: 1px solid var(--oa-line); border-radius: 10px; background: var(--oa-bg);
  color: #10161c; font: 13px/1.4 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; }
#${BAR_ID}.o-dark { --oa-bg: #171d24; --oa-line: #2c3742; --oa-dim: #b3c0cd; --oa-accent: #2dd4bf; color: #e7edf3; }
#${BAR_ID} .oa-line { display: flex; gap: 8px; align-items: baseline; margin-bottom: 6px; }
#${BAR_ID} .oa-brand { font-weight: 700; font-size: 11px; color: var(--oa-accent); }
#${BAR_ID} .oa-note { font-size: 12px; color: var(--oa-dim); flex: 1; }
#${BAR_ID} .oa-x { background: none; border: 0; color: var(--oa-dim); font-size: 18px; line-height: 1; cursor: pointer; }
#${BAR_ID} a.oa-go { display: flex; align-items: center; justify-content: center; box-sizing: border-box;
  width: 100%; min-height: 44px; padding: 6px 10px; border-radius: 8px; border: 1px solid var(--oa-accent);
  background: var(--oa-accent); color: #fff; font-size: 15px; font-weight: 700; text-align: center;
  text-decoration: none; }`;
    document.head.appendChild(css);
  }

  function start() {
    poll();
    setInterval(poll, POLL_MS);
    // Les autres onglets publient leurs relevés toutes les minutes : repeindre souvent suffit
    setInterval(paint, 10_000);
  }

  async function loadShop(code) {
    if (shopItems[code]) return;
    shopItems[code] = [];
    try {
      const shop = await Oracle.shop(code);
      shopItems[code] = (shop.items || []).slice().sort((a, b) => (a.name || "").localeCompare(b.name || ""));
    } catch (e) { delete shopItems[code]; }
    Panel.refresh("exportwatch");
  }

  const form = { code: "can" };
  // Seuil en cours de modification dans le tableau : { key, value } (gardé si le panneau se redessine)
  let edit = null;

  // Même effet qu'un ajout : remplace la surveillance du même couple objet + pays
  function save(w) {
    Env.write(WATCHES, list().filter((x) => keyOf(x) !== keyOf(w)).concat(w));
    poll(true);
  }

  const DEFAULT_MIN = 5000;

  // Export conseillé pour la prochaine étape du plan (onglet Plan : « Take N x <objet> »), marge par défaut
  async function autoAdd() {
    const tell = (text, tone) => Panel.flash(text, tone, "exportwatch");
    const leg = Trip.get().active ? Trip.currentLeg() : null;
    if (!leg) { tell("No active plan.", "warn"); return; }
    const code = leg.country;
    const exp = ViewExports.bestFor(code);
    if (!exp) { tell("No export pays for " + Data.name(code) + " right now (or exports still loading).", "warn"); return; }
    await loadShop(code);
    const item = (shopItems[code] || []).find((i) => i.name === exp.name);
    if (!item) { tell(exp.name + " not found in the " + Data.name(code) + " shop yet, try again.", "warn"); return; }
    const w = { id: Number(item.item_id), name: item.name, code, min: DEFAULT_MIN, notify: true };
    if (list().some((x) => keyOf(x) === keyOf(w))) { tell(w.name + " in " + Data.name(code) + " is already watched.", "warn"); return; }
    save(w);
    tell("Watching " + w.name + " in " + Data.name(code) + ".");
  }

  function minCell(w) {
    const key = keyOf(w);
    if (!edit || edit.key !== key) {
      return `<td class="num"><button type="button" class="o-link" data-edit="${Fmt.esc(key)}" title="Change"
        style="font-size:inherit;color:inherit">${Fmt.esc(Fmt.price(w.min))}</button></td>`;
    }
    return `<td class="num" style="white-space:nowrap"><input type="number" data-edit-min min="0" step="100"
        value="${Fmt.esc(edit.value)}" style="width:6.5em"> <button type="button" class="o-link" data-edit-ok
        title="Save" style="display:inline;margin-left:8px;font-size:inherit;color:var(--o-go)">&#10003;</button></td>`;
  }

  function render(el) {
    if (!Torn.haveKey() || !Oracle.haveToken()) {
      el.innerHTML = '<div class="o-empty">Needs your Torn key and a Torn Oracle account.</div>';
      return;
    }
    loadShop(form.code);
    const rows = shared().rows;
    const kit = Settings.get("capacity") - units();
    const lines = list().map((w) => {
      const r = rows[keyOf(w)];
      const cells = !r ? '<td colspan="3" class="muted">Waiting…</td>'
        : r.error ? `<td colspan="3" class="muted">${Fmt.esc(r.error)}</td>`
        : `<td class="num">${Fmt.esc(Fmt.price(r.price))}<span class="o-sub"><a href="${Fmt.esc(r.url)}" style="color:var(--o-accent)">${Fmt.esc(r.where)}</a></span></td>
           <td class="num">${Fmt.esc(Fmt.price(r.pays))}</td>
           <td class="num"><span class="${r.margin >= w.min ? "go" : "muted"}">${r.margin >= 0 ? "+" : ""}${
             Fmt.esc(Fmt.price(r.margin))}</span><span class="o-sub">${Fmt.esc(Fmt.money(r.margin * units()))}</span></td>`;
      return `<tr><td><input type="checkbox" data-notif="${Fmt.esc(keyOf(w))}"${notifies(w) ? " checked" : ""}
          title="Notify for this item"></td><td>${Fmt.esc(w.name)}<span class="o-sub">${Fmt.esc(Data.name(w.code))}</span></td>${cells}
        ${minCell(w)}
        <td><button type="button" class="o-link" data-del="${Fmt.esc(keyOf(w))}" title="Stop watching">&times;</button></td></tr>`;
    }).join("");
    const items = shopItems[form.code] || [];
    el.innerHTML = `
      <div class="o-acts" style="margin-top:0">
        <button type="button" class="o-btn" data-ew-auto title="Watch the export advised for the plan's next run">Auto add</button></div>
      ${lines ? `<div class="o-scroll"><table><thead><tr><th style="white-space:nowrap"><label><input type="checkbox" data-notif-all${
          list().every(notifies) ? " checked" : ""} title="All or none"> Notif.</label></th><th>Item</th><th class="num">Torn now</th>
        <th class="num">Shop pays</th><th class="num">Margin</th><th class="num">Alert at</th><th></th></tr></thead>
        <tbody>${lines}</tbody></table></div>` : '<div class="o-empty">No export watch yet.</div>'}
      <div class="o-note">Torn now: cheapest of the item market and bazaars (weav3r.dev). Margin total for
        ${Fmt.count(units())} items: suitcase ${Fmt.count(Settings.get("capacity"))} minus ${Fmt.count(kit)} in the trip kit.
        Checked every minute while a Torn page is open.</div>
      <div class="o-group"><h4>New export watch</h4>
        <div class="o-field"><span class="o-field-label">Country</span>
          <select data-ew="code">${Data.list().map((c) => `<option value="${c.code}"${
            c.code === form.code ? " selected" : ""}>${Fmt.esc(c.name)}</option>`).join("")}</select></div>
        <div class="o-field"><span class="o-field-label">Item</span>
          <select data-ew="id">${items.map((i) => `<option value="${i.item_id}">${Fmt.esc(i.name)}</option>`).join("")}</select></div>
        <div class="o-field"><span class="o-field-label">Alert from margin (each)</span>
          <input type="number" data-ew="min" min="0" step="100" placeholder="5000"></div>
        <button type="button" class="o-btn" data-ew-add>Add</button>
      </div>`;
    el.querySelector('[data-ew="code"]').addEventListener("change", (ev) => {
      form.code = ev.target.value;
      Panel.refresh("exportwatch", true);
    });
    const all = el.querySelector("[data-notif-all]");
    if (all) all.addEventListener("change", () => {
      Env.write(WATCHES, list().map((x) => Object.assign({}, x, { notify: all.checked })));
      paint();
      Panel.refresh("exportwatch", true);
    });
    for (const c of el.querySelectorAll("[data-notif]")) {
      c.addEventListener("change", () => {
        Env.write(WATCHES, list().map((x) => keyOf(x) === c.dataset.notif ? Object.assign({}, x, { notify: c.checked }) : x));
        paint();
        Panel.refresh("exportwatch", true);  // case globale recalculée
      });
    }
    el.querySelector("[data-ew-auto]").addEventListener("click", autoAdd);
    el.querySelector("[data-ew-add]").addEventListener("click", () => {
      const sel = el.querySelector('[data-ew="id"]');
      const min = Number(el.querySelector('[data-ew="min"]').value);
      if (!sel.value || !(min >= 0)) return;
      save({ id: Number(sel.value), name: sel.selectedOptions[0].textContent, code: form.code, min, notify: true });
    });
    for (const b of el.querySelectorAll("[data-edit]")) {
      b.addEventListener("click", () => {
        const w = list().find((x) => keyOf(x) === b.dataset.edit);
        edit = w ? { key: keyOf(w), value: String(w.min) } : null;
        Panel.refresh("exportwatch", true);
        const input = el.querySelector("[data-edit-min]");
        if (input) { input.focus(); input.select(); }
      });
    }
    const input = el.querySelector("[data-edit-min]");
    if (input) {
      const submit = () => {
        const min = Number(input.value);
        const w = list().find((x) => keyOf(x) === edit.key);
        if (input.value === "" || !(min >= 0)) return;
        edit = null;
        if (w) {
          // Ligne gardée à sa place (un ajout la met en dernier)
          Env.write(WATCHES, list().map((x) => keyOf(x) === keyOf(w) ? Object.assign({}, x, { min }) : x));
          poll(true);
        }
        Panel.refresh("exportwatch", true);
      };
      input.addEventListener("input", () => { edit.value = input.value; });
      input.addEventListener("keydown", (ev) => { if (ev.key === "Enter") submit(); });
      el.querySelector("[data-edit-ok]").addEventListener("click", submit);
    }
    for (const b of el.querySelectorAll("[data-del]")) {
      b.addEventListener("click", () => {
        Env.write(WATCHES, list().filter((x) => keyOf(x) !== b.dataset.del));
        paint();
      });
    }
  }

  return {
    start,
    view: { id: "exportwatch", label: "Export watch", render, badge: () => hits().length || null,
            refresh: () => poll(), refreshEvery: POLL_MS },
  };
})();

// Fork : onglet Assist, sous Buy list, avertissement quand l'argent en main ne paie pas une valise pleine
// d'un objet suivi (le suivi lui-même est natif depuis 2.6.9 : « Buy the best items » depuis 2.6.28).
const CashWarning = (() => {
  "use strict";

  // Pays du vol en cours, sinon destination choisie sur la page, sinon celle du plan
  function target() {
    const trip = Trip.get();
    const leg = trip.active ? Trip.currentLeg() : null;
    return { leg, code: trip.country || Page.selectedDestination() || (leg && leg.country) };
  }

  // Avertissement de cash : boutique relue au plus une fois par minute, onglet Assist affiché
  const FRESH_MS = 60_000;
  let cash = null;
  let reading = false;

  async function read(code) {
    reading = true;
    let items = [];
    try {
      items = (await Oracle.shop(code)).items || [];
    } catch (err) {
      Env.log.warn("auto track cash check failed", err.message);
    }
    cash = { code, items, at: Date.now() };
    reading = false;
    Panel.refresh("assist");
  }

  // Argent en main affiché par Torn dans la barre latérale
  function wallet() {
    const el = document.getElementById("user-money");
    return el && el.dataset.money ? Number(el.dataset.money) : null;
  }

  function warning(track) {
    if (Trip.get().phase === "inbound") return "";
    const { code } = target();
    if (!code) return "";
    const known = cash && cash.code === code;
    if (!reading && (!known || Date.now() - cash.at > FRESH_MS)) read(code);
    const money = wallet();
    if (!known || money === null) return "";
    const short = track.map((ref) => {
      const item = cash.items.find((i) => i.item_id === ref.id);
      if (!item) return null;
      const bag = Settings.get("capacity") + (item.type === Settings.get("extra_type") ? Settings.get("extra_slots") : 0);
      const cost = bag * item.cost;
      return cost > money ?`${Fmt.esc(item.name)} (${Fmt.esc(Fmt.money(cost))})` : null;
    }).filter(Boolean);
    if (!short.length) return "";
    return `<p class="o-note is-warn">Your cash (${Fmt.esc(Fmt.money(money))}) won't buy a full bag of ${short.join(", ")}.
      You won't be able to buy the maximum, so profit may be lower.</p>`;
  }

  return { warning };
})();
// Fork : page de l'agence, bouton « Open bazaar » à gauche de TRAVEL, affiché seulement si le bazaar
// existe, contient des objets et est fermé. Requêtes relevées le 12/11/2026 (GET, session Torn) :
// état et contenu : bazaar.php?sid=bazaarData&step=getBazaarContent&ID= (state.isBazaarExists,
// state.isClosed, totalQuantity ; l'API Torn et weav3r ne voient pas les objets d'un bazaar fermé) ;
// ouverture, un clic, une requête : step=openBazaar (fermeture : step=closeBazaar).
const BazaarOpen = (() => {
  "use strict";

  const RECHECK_MS = 30_000;
  let state = { at: 0, show: false };
  let checking = false;

  function rfc() {
    const m = /(?:^|;\s*)rfc_v=([^;]+)/.exec(document.cookie || "");
    return m ? m[1] : "";
  }

  function bazaarData(step) {
    return fetch("/bazaar.php?sid=bazaarData&step=" + step + "&rfcv=" + rfc(),
      { credentials: "same-origin", headers: { "X-Requested-With": "XMLHttpRequest" } });
  }

  function travelButton() {
    // Premier bouton du panneau = « Change preset » ou « Open bazaar » du fork quand ils sont là : chercher TRAVEL
    return [...document.querySelectorAll('[class*="departPanel"] > button.torn-btn')]
      .find((b) => /^travel$/i.test(b.textContent.trim())) || null;
  }

  async function check() {
    if (checking || Date.now() - state.at < RECHECK_MS) return;
    checking = true;
    let show = false;
    try {
      const d = await (await bazaarData("getBazaarContent&ID=")).json();
      show = !!(d.state && d.state.isBazaarExists && d.state.isClosed) && Number(d.totalQuantity) > 0;
    } catch (err) {
      Env.log.warn("bazaar state failed", err.message);
    } finally {
      state = { at: Date.now(), show };
      checking = false;
    }
    paint();
  }

  async function open(btn) {
    btn.disabled = true;
    try {
      const res = await bazaarData("openBazaar");
      if (!res.ok) throw new Error("HTTP " + res.status);
      state = { at: Date.now(), show: false };
      btn.remove();
    } catch (err) {
      Env.log.warn("open bazaar failed", err.message);
      btn.disabled = false;
      btn.textContent = "Retry: open bazaar";
    }
  }

  function paint() {
    const travel = travelButton();
    const mine = document.querySelector(".o-bazaar-open");
    if (!travel || !state.show) { if (mine) mine.remove(); return; }
    if (mine) return;
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "torn-btn o-bazaar-open";
    btn.style.marginRight = "8px";
    btn.title = "Your bazaar has items but is closed";
    btn.textContent = "Open bazaar";
    btn.addEventListener("click", () => open(btn));
    travel.before(btn);
  }

  function tick() {
    if (!travelButton()) return;
    paint();
    check();
  }

  function start() {
    new MutationObserver(tick).observe(document.body, { childList: true, subtree: true });
    tick();
  }

  return { start };
})();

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

Env.ready().then(function boot() {
  "use strict";

  Settings.load();
  ExportWatch.start();
  if (!Env.travelPage && !Env.caps.notify) return;
  if (Env.travelPage) {
    BazaarOpen.start();
    TravelLock.start();
    PresetButton.start();
    setInterval(() => Assist.paint(), 10_000);  // fin d'hôpital vue même sans changement de la page
  }
  Trip.load();
  Alerts.load();
  if (Env.travelPage) mountPage();

  Tracker.onEvents((result) => {
    try { Alerts.onTracked(result); } catch (e) { Env.log.error("alerts failed", e); }
    Assist.onObservation(result.observation);
    Plan.settle();

    Escort.sync();
    PlanSync.changed();
    RunSync.flush();

    for (const ev of result.events || []) {
      if (ev.kind === "home") {
        ViewHistory.stale();
        Plan.replanTail("a run finished");
      } else if (ev.kind === "departed" && ev.offPlan) {
        Env.log.info("Off-plan flight noted. Re-plan happens when you are home.");
      }
    }

    Panel.applyTheme();
    Panel.paintHead();
    Panel.refresh();
  });

  Bus.on("shop:live", () => Panel.refresh("shops"));
  Bus.on("plan:start", () => Panel.flash(null, null, "plan"));
  Bus.on("plan:stage", () => Panel.refresh("plan"));
  Bus.on("plan:done", (res) => {
    PlanSync.changed();
    Panel.flash(res && res.ok === false ? res.message : null, "warn", "plan");
    Panel.paintHead(); Panel.refresh(); Panel.badges(); Assist.paint();
  });
  Bus.on("plan:synced", (kind) => {
    if (kind === "new") Alerts.forgetOtherPlans();
    else if (kind === "reshaped") Alerts.forgetFrom(Trip.get().preserved);
    else if (kind === "stopped") Alerts.reset();
    Escort.sync();
    Panel.paintHead(); Panel.refresh(); Panel.badges(); Assist.paint();
  });
  Bus.on("escort", () => Panel.refresh("settings"));
  Bus.on("sync", () => Panel.refresh("settings"));
  Bus.on("oracle:update", () => Panel.showUpdate());
  Bus.on("news", () => { Panel.paintNews(); Panel.refresh("news"); });

  Bus.on("alert", () => { Panel.paintHead(); Panel.refresh("plan"); });

  Settings.onChange((name) => {
    SettingsSync.changed(name);
    if (name === "restock_sound") Assist.beep();
    if (name === "oracle_token") Escort.forget();
    if (name === "escort_on" || name === "post_plan" || name === "oracle_token") {
      Escort.sync({ pressed: true });
    }
    if (name === "torn_key") Tracker.poke();
    if (name === "clock_24h" || name === "minimal") Panel.applyTheme();
    if (name === "oracle_token") {
      Account.forget();
      Account.load(true);
      SettingsSync.forget();
      SettingsSync.pull();
      PlanSync.forget();
      PlanSync.pull();
      RunSync.forget();
    }
    if (name === "torn_key" || name === "oracle_token") Panel.paintHead();
  });

  Bus.on("account", () => { Panel.refresh(); Panel.badges(); RunSync.flush(); });

  Bus.on("settings:remote", (names) => {
    if (names.includes("escort_on") || names.includes("post_plan")) Escort.sync({ pressed: true });
    if (names.includes("price_source") || names.includes("price_trader")) Prices.remoteLink();
    Panel.applyTheme();
    Panel.refresh();
    Assist.paint();
  });

  const SYNC_MS = 120_000;
  const RETURN_MS = 30_000;

  function sync(gap, always) {
    const due = Env.due("sync_at", gap);
    if (!Oracle.haveToken() || !(due || always)) return;
    Account.load();
    SettingsSync.pull();
    PlanSync.pull();
    RunSync.flush();
  }

  sync(SYNC_MS, Env.travelPage);
  setInterval(() => { if (Env.visible()) sync(SYNC_MS, false); }, 30_000);

  Tracker.start();
  Tracking.start();
  if (Env.travelPage) News.start();

  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") {
      Tracker.poke();
      sync(RETURN_MS, false);
      Panel.applyTheme();
      Panel.refresh();
      Panel.fetchData(false);
    }
  });
  if (Env.travelPage) {
    Env.log.info("Torn Oracle " + Oracle.SCRIPT_VERSION + " loaded on " + Page.mode()
                 + (Env.isPDA ? " (TornPDA)" : ""));
  }

  function mountPage() {
    Style.install();

    Panel.register(ViewPlan);
    Panel.register(ViewShops);
    Panel.register(ViewExports);
  Panel.register(ExportWatch.view);
    Panel.register(ViewItems);
    Panel.register(ViewWatches);
    Panel.register(ViewMuseum);
    Panel.register(ViewAssist);
    Panel.register(ViewHistory);
    Panel.register(ViewNews);
    Panel.register(ViewSettings);

    const panel = Panel.build();
    let mode = Page.mode();

    function placePanel() {
      Assist.mount();
      if (mode === "other") {
        if (panel.parentNode) panel.parentNode.removeChild(panel);
        return;
      }
      Page.place(panel, mode);
    }

    function applyMode(next) {
      if (next === mode) return;
      mode = next;
      placePanel();
      Panel.refresh();
    }

    placePanel();
    Panel.startClock();
    Panel.paintHead();
    Panel.badges();
    Prices.start();

    let readForm = () => {};
    Page.watch((next) => { applyMode(next); placePanel(); readForm(); });
    const followLink = () => { Page.followLink(); Assist.paint(); };
    followLink();
    new MutationObserver(() => { Panel.applyTheme(); Assist.paint(); })
      .observe(document.body, { attributes: true, attributeFilter: ["class"] });
    window.addEventListener("hashchange", followLink);

    Page.onTravelPress((code) => {
      const leg = Trip.currentLeg();
      const planned = leg && leg.runtime.status === "pending" ? leg : null;
      const run = planned && planned.country === code
        ? { units: planned.units, name: planned.item_name, cost: planned.units * (planned.unit_cost || 0) }
        : Tracking.runFor(code);
      const cash = Page.cashOnHand();
      const short = !!run && run.cost > 0 && cash !== null && cash < run.cost;
      const lines = [];
      if (short) {
        lines.push("You have " + Fmt.money(cash) + " on hand. " + run.units + "x " + run.name
                   + " costs " + Fmt.money(run.cost) + ".");
      }
      if (Settings.get("confirm_travel")) {
        lines.push(planned && planned.country !== code
          ? "Your plan flies to " + Data.name(planned.country) + ", not " + Data.name(code) + "."
          : "Are you sure you want to travel to " + Data.name(code) + "?");
      }
      return lines.length ? { lines, warn: short, confirm: short ? "Travel anyway" : "Confirm travel" } : null;
    });

    let inventoryReads = 0;
    readForm = Page.onFormChange((name, value) => {
      if (!Settings.get("follow_page")) return;
      if (name === "travelType") {
        Settings.set("travel_type", value);
        Panel.refresh();
      }
      if (name === "inventory") {
        const read = ++inventoryReads;
        Assist.keptPacked(value.items).then((kept) => {
          if (kept === null || read !== inventoryReads) return;
          const free = Math.max(1, value.slots - kept);
          let moved = false;
          if (Settings.get("capacity_from_page") && Settings.get("capacity") !== free) {
            moved = Settings.set("capacity", free) || moved;
          }
          if (Settings.get("extra_slots_from_page")) {
            if (Settings.get("extra_slots") !== value.special) {
              moved = Settings.set("extra_slots", value.special) || moved;
            }
            if (value.specialType && Settings.get("extra_type") !== value.specialType) {
              moved = Settings.set("extra_type", value.specialType) || moved;
            }
          }
          if (moved) Panel.refresh();
        });
      }
      if (name === "destination") {
        ViewShops.follow(value);
        Panel.refresh("shops");
        Assist.paint();
      }
    });
  }
});

})();
