// 칩 레이더 - Cloudflare Workers 버전 (PC가 꺼져 있어도 도는 검색 사이트)
// PC 버전(server.py + mouser.py + digikey.py + common.py)을 JavaScript로 옮긴 것
//
// API 키는 코드에 넣지 않음. Cloudflare 화면의 "Variables and Secrets"에 비밀값으로 넣음:
//   MOUSER_KEY, DIGIKEY_CLIENT_ID, DIGIKEY_CLIENT_SECRET, TME_TOKEN, TME_SECRET (TME_COUNTRY 는 선택, 기본 KR)
//
// 주소
//   GET  /api/info     검색 사이트 목록, 환율
//   POST /api/search   {"items":[{"part":"C3M0065090D","qty":100}, ...]}  (한 번에 최대 BATCH 개)
//   POST /api/alternatives {"part","mpn","qty","desc","spec"}  -> 비슷한 사양의 대체품 후보 (6단계)
//   GET  /api/mylist          나만의 대체품 목록 전체
//   POST /api/mylist          {"orig","alt":{mpn,mfr,site,...},"note"} 저장   POST /api/mylist/delete {"orig","alt_mpn"} 지우기
//   그 밖의 주소는 public/ 폴더의 화면 파일
//
// 무료 요금제 한도: 요청 하나당 바깥 호출 50번 -> 한 번에 5개 부품까지만 받고, 화면이 나눠 보냄
// 엑셀은 화면(브라우저)에서 직접 만듦 (서버 CPU 한도 아끼기)

const BATCH = 4;  // 부품 하나에 바깥 호출 약 8~9번 (Mouser 1, Digi-Key 1, TME 4~5, element14 1~2) × 4개 = 약 36번 (무료 한도 50번)
const CACHE_SECONDS = 30 * 60;
const SAFETY = { "공인": ["① 안전 · 공인", 1], "중간": ["② 확인 필요", 2], "브로커": ["③ 가품 주의", 3] };

// ---------------------------------------------------------------- 공통 도구
async function http(url, { body, headers = {}, form = false, method } = {}) {
  const init = { method: method || (body !== undefined ? "POST" : "GET"), headers: { Accept: "application/json", ...headers } };
  if (body !== undefined) {
    if (form) {
      init.body = new URLSearchParams(body).toString();
      init.headers["Content-Type"] = "application/x-www-form-urlencoded";
    } else {
      init.body = JSON.stringify(body);
      init.headers["Content-Type"] = "application/json";
    }
  }
  const res = await fetch(url, init);
  const text = await res.text();
  if (!res.ok) {
    const err = new Error(`HTTP ${res.status}: ${text.slice(0, 300)}`);
    err.status = res.status;
    throw err;
  }
  return JSON.parse(text);
}

function toInt(x) {
  if (x === null || x === undefined) return null;
  const d = String(x).replace(/[^\d]/g, "");
  return d ? parseInt(d, 10) : null;
}

function parsePrice(text) {
  const t = String(text);
  const currency = /₩|원/.test(t) ? "KRW" : "USD";
  let num = t.replace(/[^\d.,]/g, "");
  if (num.includes(",") && num.includes(".")) num = num.replace(/,/g, "");
  else if (num.includes(",")) num = num.split(",").pop().length === 3 ? num.replace(/,/g, "") : num.replace(",", ".");
  return [parseFloat(num), currency];
}

let RATES = { day: "", krw: 1400, cny: 7.1, eur: 0.92, pln: 4.0, sgd: 1.3, gbp: 0.78, aud: 1.5 };
async function getRates() {
  const today = new Date().toISOString().slice(0, 10);
  if (RATES.day === today) return RATES;
  try {
    const r = (await http("https://open.er-api.com/v6/latest/USD")).rates;
    RATES = { day: today, krw: r.KRW, cny: r.CNY, eur: r.EUR, pln: r.PLN, sgd: r.SGD, gbp: r.GBP, aud: r.AUD };
  } catch (e) { /* 실패하면 지난 값 그대로 */ }
  return RATES;
}

// ---------------------------------------------------------------- 사양 / 상태
const PARAM_MAP = [
  ["drain to source voltage", "전압"], ["vds", "전압"], ["voltage - rated", "전압"],
  ["voltage - dc reverse", "전압"], ["collector- emitter breakdown", "전압"],
  ["current - continuous drain", "전류"], ["id - continuous drain", "전류"],
  ["current - average rectified", "전류"], ["current - collector", "전류"],
  ["rds on", "온저항"], ["supplier device package", "패키지"], ["package / case", "패키지"],
  ["drain-source voltage", "전압"], ["max. reverse voltage", "전압"], ["collector-emitter voltage", "전압"],
  ["drain current", "전류"], ["load current", "전류"], ["forward current", "전류"], ["collector current", "전류"],
  ["on-state resistance", "온저항"], ["drain-source on-resistance", "온저항"], ["case", "패키지"],
  ["capacitance", "용량"], ["memory size", "용량"], ["memory capacity", "용량"],
  ["voltage rating - ac", "전압"], ["voltage rating - dc", "전압"], ["rated voltage", "전압"], ["operating voltage", "전압"],
  ["power (watts)", "전력"], ["output power", "전력"],
  // element14 사양 이름
  ["drain source voltage", "전압"], ["repetitive reverse voltage", "전압"], ["collector emitter voltage", "전압"],
  ["continuous drain current", "전류"], ["forward current if", "전류"], ["dc collector current", "전류"],
  ["drain source on resistance", "온저항"], ["on resistance rds", "온저항"],
  ["transistor case style", "패키지"], ["diode case style", "패키지"], ["ic case / package", "패키지"], ["igbt case style", "패키지"],
  ["dram density", "용량"], ["power rating", "전력"],
];

function specFromParams(params) {
  const spec = {};
  for (const [name, value] of params) {
    const n = String(name || "").trim().toLowerCase();
    for (const [key, ours] of PARAM_MAP) {
      if (n.startsWith(key) && !(ours in spec) && value && value !== "-") {
        let v = String(value).trim();
        if (ours === "온저항") v = v.split("@")[0].trim().replace("Ohm", "Ω");
        spec[ours] = v;
      }
    }
  }
  return spec;
}

function specFromText(text) {
  const spec = {}, t = text || "";
  let m = t.match(/(\d+(?:\.\d+)?)\s*k?V\b/);
  if (m) spec["전압"] = m[0].replace(/\s/g, "");
  m = t.match(/(\d+(?:\.\d+)?)\s*A\b/);
  if (m) spec["전류"] = m[0].replace(/\s/g, "");
  m = t.match(/(\d+(?:\.\d+)?)\s*(m|milli)?\s*(ohm|Ω)/i);
  if (m) spec["온저항"] = m[1] + (m[2] ? "mΩ" : "Ω");
  m = t.match(/(\d+(?:\.\d+)?)\s*(µF|uF|nF|pF|μF)/i);
  if (m) spec["용량"] = m[1] + m[2].replace(/u|μ/i, "µ");
  else { m = t.match(/(\d+(?:\.\d+)?)\s*(Gbit|Mbit|Gb|Mb)\b/i); if (m) spec["용량"] = m[1] + m[2]; }
  m = t.match(/(\d+(?:\.\d+)?)\s*W\b/);
  if (m) spec["전력"] = m[0].replace(/\s/g, "");
  m = t.match(/\b(TO-?\d{2,3}[\w-]*|D2PAK[\w-]*|DPAK|SOT-?\d+[\w-]*|SOIC-?\d*|QFN-?\d*|DFN[\w-]*|TOLL|HU3PAK|SMD|SOD-?\d+)\b/i);
  if (m) spec["패키지"] = m[0].toUpperCase();
  return spec;
}

function mergeSpec(...specs) {
  const out = {};
  for (const s of specs) for (const [k, v] of Object.entries(s || {})) if (!(k in out) && v) out[k] = v;
  return out;
}

const STATUS_KO = {
  "not for new designs": "신규 설계 비추천 (단종 주의)",
  "not recommended for new designs": "신규 설계 비추천 (단종 주의)",
  "nrnd": "신규 설계 비추천 (단종 주의)",
  "end of life": "단종 예정", "eol": "단종 예정",
  "last time buy": "마지막 주문 시기 (곧 단종)",
  "obsolete": "단종", "discontinued": "단종",
  "discontinued at digi-key": "Digi-Key 판매 중단",
};
const statusKo = (t) => STATUS_KO[String(t || "").trim().toLowerCase()] || String(t || "").trim();

// ---------------------------------------------------------------- Mouser
async function searchMouser(env, part, krw) {
  const url = `https://api.mouser.com/api/v1/search/partnumber?apiKey=${encodeURIComponent(env.MOUSER_KEY)}`;
  let parts = [];
  for (const option of ["Exact", "None"]) {
    const res = await http(url, { body: { SearchByPartRequest: { mouserPartNumber: part, partSearchOptions: option } } });
    if (res.Errors && res.Errors.length) throw new Error(res.Errors.map(e => e.Message || JSON.stringify(e)).join("; "));
    parts = (res.SearchResults || {}).Parts || [];
    if (parts.length) break;
  }
  return parts.slice(0, 10).map(p => parseMouserPart(p, krw));
}

function parseMouserPart(p, krw) {
    const breaks = [];
    for (const pb of p.PriceBreaks || []) {
      try {
        const [v, cur] = parsePrice(pb.Price);
        if (!isNaN(v)) breaks.push([parseInt(pb.Quantity, 10), cur === "KRW" ? v / krw : v]);
      } catch (e) {}
    }
    let stock = toInt(p.AvailabilityInStock);
    if (stock === null) stock = toInt(p.Availability) || 0;
    const lead = String(p.LeadTime || "").trim();
    const status = [];
    const life = String(p.LifecycleStatus || "").trim();
    if (life && !["new product", "new at mouser"].includes(life.toLowerCase())) status.push(statusKo(life));
    if (String(p.IsDiscontinued || "").toLowerCase() === "true") status.push("단종");
    if (p.SuggestedReplacement) status.push(`대체 권장: ${p.SuggestedReplacement}`);
    const attrs = (p.ProductAttributes || []).map(a => [a.AttributeName, a.AttributeValue]);
    return {
      site: "Mouser", auth: "공인",
      mpn: p.ManufacturerPartNumber || "", mfr: p.Manufacturer || "", desc: p.Description || "", pkg: "",
      stock, moq: toInt(p.Min) || 1, breaks: breaks.sort((a, b) => a[0] - b[0]),
      lead: lead.startsWith("0") ? "" : lead, url: p.ProductDetailUrl || "", datasheet: p.DataSheetUrl || "",
      spec: specFromParams(attrs), spec_guess: specFromText(p.Description), status: status.join(" / "),
    };
}

async function mouserKeyword(env, keyword, krw) {
  const url = `https://api.mouser.com/api/v1/search/keyword?apiKey=${encodeURIComponent(env.MOUSER_KEY)}`;
  const res = await http(url, { body: { SearchByKeywordRequest: { keyword, records: 50, startingRecord: 0, searchOptions: "InStock" } } });
  if (res.Errors && res.Errors.length) throw new Error(res.Errors.map(e => e.Message || JSON.stringify(e)).join("; "));
  return ((res.SearchResults || {}).Parts || []).map(p => parseMouserPart(p, krw));
}

// ---------------------------------------------------------------- Digi-Key
let DK_TOKEN = { token: "", expires: 0 };
async function dkToken(env, force = false) {
  if (!force && DK_TOKEN.token && Date.now() < DK_TOKEN.expires - 30000) return DK_TOKEN.token;
  const res = await http("https://api.digikey.com/v1/oauth2/token", {
    form: true,
    body: { client_id: env.DIGIKEY_CLIENT_ID, client_secret: env.DIGIKEY_CLIENT_SECRET, grant_type: "client_credentials" },
  });
  DK_TOKEN = { token: res.access_token, expires: Date.now() + (parseInt(res.expires_in, 10) || 600) * 1000 };
  return DK_TOKEN.token;
}

const fixUrl = (u) => { u = String(u || "").trim(); return u.startsWith("//") ? "https:" + u : u; };

async function digikeyKeyword(env, keywords, limit) {
  const call = async (force) => http("https://api.digikey.com/products/v4/search/keyword", {
    body: { Keywords: keywords, Limit: limit, Offset: 0 },
    headers: {
      Authorization: "Bearer " + await dkToken(env, force),
      "X-DIGIKEY-Client-Id": env.DIGIKEY_CLIENT_ID,
      "X-DIGIKEY-Locale-Site": "US", "X-DIGIKEY-Locale-Language": "en", "X-DIGIKEY-Locale-Currency": "USD",
    },
  });
  try { return await call(false); }
  catch (e) { if (e.status !== 401) throw e; return await call(true); }
}

async function searchDigiKey(env, part) {
  const res = await digikeyKeyword(env, part, 10);
  const products = (res.ExactMatches && res.ExactMatches.length ? res.ExactMatches : res.Products) || [];
  return parseDigiKeyProducts(products.slice(0, 10));
}

function parseDigiKeyProducts(products) {
  const offers = [];
  for (const p of products) {
    const mfr = (p.Manufacturer || {}).Name || "";
    const desc = (p.Description || {}).ProductDescription || "";
    const catNames = [];
    for (let c = p.Category; c; c = (c.ChildCategories || [])[0]) { if (c.Name) catNames.push(c.Name); if (catNames.length > 4) break; }
    const tech = ((p.Parameters || []).find(x => /^technology$/i.test(String(x.ParameterText || "").trim())) || {}).ValueText || "";
    const cat = [...catNames, tech].filter(Boolean).join(" / ");
    const lw = p.ManufacturerLeadWeeks;
    const lead = lw && !["0", ""].includes(String(lw)) ? `${lw}주` : "";
    const warn = [];
    const st = (p.ProductStatus || {}).Status || "";
    if (st && st.toLowerCase() !== "active") warn.push(statusKo(st));
    if (p.EndOfLife && !warn.length) warn.push("단종 예정");
    const params = (p.Parameters || []).map(x => [x.ParameterText, x.ValueText]);
    const spec = specFromParams(params), guess = specFromText(desc);
    const vars = p.ProductVariations && p.ProductVariations.length ? p.ProductVariations : [{}];
    for (const v of vars) {
      let breaks = (v.StandardPricing || []).map(b => [parseInt(b.BreakQuantity, 10), parseFloat(b.UnitPrice)]);
      if (!breaks.length && p.UnitPrice) breaks = [[1, parseFloat(p.UnitPrice)]];
      let stock = v.QuantityAvailableforPackageType;
      if (stock === undefined || stock === null) stock = p.QuantityAvailable || 0;
      offers.push({
        site: "Digi-Key", auth: "공인", mpn: p.ManufacturerProductNumber || "", mfr, desc, cat,
        pkg: (v.PackageType || {}).Name || "", stock: parseInt(stock, 10) || 0,
        moq: parseInt(v.MinimumOrderQuantity, 10) || 1, breaks: breaks.sort((a, b) => a[0] - b[0]),
        lead, url: p.ProductUrl || "", datasheet: fixUrl(p.DatasheetUrl),
        spec, spec_guess: guess, status: warn.join(" / "),
      });
    }
  }
  return offers;
}

// ---------------------------------------------------------------- TME (공인 유통사, 2026년 새 API)
// 키: Cloudflare 비밀값 TME_TOKEN(50자 토큰), TME_SECRET(20자 앱 시크릿)
// 인증: POST https://api.tme.eu/auth/token (Basic 인증, client_credentials) -> Bearer 토큰 (약 5분)
// 중국 브랜드(BASiC 등)를 공인 경로로 파는 곳이라 대체품 찾기에 특히 쓸모 있음
const TME_API = "https://api.tme.eu";
let TME_AUTH = { token: "", expires: 0 };

async function tmeToken(env, force = false) {
  if (!force && TME_AUTH.token && Date.now() < TME_AUTH.expires - 20000) return TME_AUTH.token;
  const res = await http(TME_API + "/auth/token", {
    form: true, body: { grant_type: "client_credentials" },
    headers: { Authorization: "Basic " + btoa(`${env.TME_TOKEN}:${env.TME_SECRET}`) },
  });
  TME_AUTH = { token: res.access_token, expires: Date.now() + (parseInt(res.expires_in, 10) || 300) * 1000 };
  return TME_AUTH.token;
}

// TME 속도 제한: 1초에 10번 (가격·재고 /products/data 는 1초에 2번). 요청 사이 간격을 두고, 429 면 잠시 쉬고 다시
let TME_NEXT = 0, TME_NEXT_DATA = 0;
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
async function tmeSlot(isData) {
  const now = Date.now();
  let at = Math.max(now, TME_NEXT);
  if (isData) at = Math.max(at, TME_NEXT_DATA);
  TME_NEXT = at + 130;
  if (isData) TME_NEXT_DATA = at + 560;
  if (at > now) await sleep(at - now);
}

async function tmeGet(env, path, params) {
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (Array.isArray(v)) v.forEach(x => qs.append(k + "[]", x));
    else if (v !== undefined && v !== null && v !== "") qs.append(k, v);
  }
  const call = async (force) => http(`${TME_API}${path}?${qs}`, {
    headers: { Authorization: "Bearer " + await tmeToken(env, force), "Accept-Language": "en", "request-context": "anonymous" },
  });
  for (let attempt = 0; ; attempt++) {
    await tmeSlot(path === "/products/data");
    try { return await call(false); }
    catch (e) {
      if (e.status === 401) return await call(true);
      if (e.status === 429 && attempt < 3) { await sleep(1100 * (attempt + 1)); continue; }
      throw e;
    }
  }
}

const tmeCountry = (env) => env.TME_COUNTRY || "KR";
const tmeUrl = (symbol) => `https://www.tme.eu/en/details/${encodeURIComponent(String(symbol).toLowerCase())}/`;
const tmeMpn = (p) => {
  const ms = p.manufacturer_symbols || [];
  const first = ms[0];
  return (typeof first === "string" ? first : first && (first.symbol || first.value)) || p.symbol || "";
};

// 상품 목록(products) -> 가격·재고·사양을 붙여 표준 offer 로
async function tmeOffers(env, products, krw) {
  if (!products.length) return [];
  const symbols = products.map(p => p.symbol).slice(0, 50);
  const country = tmeCountry(env);
  const [data, params, files] = await Promise.all([
    tmeGet(env, "/products/data", { symbols, scope: ["prices", "stock"], currency: "USD", country }),
    tmeGet(env, "/products/parameters", { symbols, country }).catch(() => null),
    tmeGet(env, "/products/files", { symbols, country }).catch(() => null),
  ]);
  const dataBy = {}, parBy = {}, dsBy = {};
  for (const d of (((files || {}).data || {}).elements) || []) {
    const docs = ((d.documents || {}).elements) || [];
    const pick = docs.find(x => /datasheet|^dte$|karta|data sheet/i.test(`${x.type} ${x.file_name}`) && /\.pdf/i.test(x.url || x.file_name || "")) ||
                 docs.find(x => /\.pdf/i.test(x.url || x.file_name || ""));
    if (pick && pick.url) dsBy[d.symbol] = fixUrl(pick.url);
  }
  for (const d of ((data || {}).data || {}).elements || []) dataBy[d.symbol] = d;
  for (const d of (((params || {}).data || {}).elements) || []) parBy[d.symbol] = d;
  const toUsd = (v, cur) => cur === "USD" || !cur ? v : cur === "EUR" && RATES.eur ? v / RATES.eur : cur === "PLN" && RATES.pln ? v / RATES.pln : null;
  return products.map(p => {
    const d = dataBy[p.symbol] || {}, pr = d.prices || {};
    const breaks = [];
    for (const e of pr.elements || []) {
      const usd = toUsd(parseFloat(e.price), pr.currency);
      if (usd) breaks.push([parseInt(e.amount, 10) || 1, usd]);
    }
    const plist = (((parBy[p.symbol] || {}).parameters || {}).elements || [])
      .map(x => [x.name, (x.values || []).map(v => v.value).join(", ")]);
    const statusList = (p.product_status || []).map(s => String(typeof s === "string" ? s : (s.name || s.code || s.id || "")).toUpperCase());
    const ko = [];
    for (const st of statusList) {
      if (/END_OF_LIFE|EOL/.test(st)) ko.push("단종 예정 (TME)");
      else if (/DISCONTINU|WITHDRAWN/.test(st)) ko.push("단종 (TME)");
      else if (/CANNOT_BE_ORDERED|NOT_IN_OFFER/.test(st)) ko.push("TME에서 주문 불가");
    }
    const status = [...new Set(ko)].join(" / ");
    return {
      site: "TME", auth: "공인", mpn: tmeMpn(p), mfr: (p.manufacturer || {}).name || "", desc: p.description || "",
      pkg: "", stock: parseInt(d.stock_quantity, 10) || 0, moq: parseInt(p.minimal_amount, 10) || 1,
      breaks: breaks.sort((a, b) => a[0] - b[0]), lead: "", url: tmeUrl(p.symbol), datasheet: dsBy[p.symbol] || "",
      spec: specFromParams(plist), spec_guess: specFromText(p.description), status,
    };
  });
}

async function searchTME(env, part, krw) {
  const country = tmeCountry(env);
  let res = await tmeGet(env, "/products", { mpns: [part], country }).catch(() => null);
  let products = ((res || {}).data || {}).elements || [];
  if (!products.length && part.length >= 2) {
    res = await tmeGet(env, "/products/search", { phrase: part.slice(0, 40), scope: ["products"], limit: 10, country });
    products = ((((res || {}).data || {}).products || {}).elements) || [];
    // 글자 검색은 엉뚱한 부품도 섞여 나오므로, 부품번호가 겹치는 것만 남김
    const want = String(part).toUpperCase().replace(/[^A-Z0-9]/g, "");
    products = products.filter(p => {
      const m = tmeMpn(p).toUpperCase().replace(/[^A-Z0-9]/g, ""), sy = String(p.symbol || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
      return (m && (m.includes(want) || want.includes(m))) || (sy && (sy.includes(want) || want.includes(sy)));
    });
  }
  return tmeOffers(env, products.slice(0, 10), krw);
}

// 대체품용: 제품군 낱말로 넓게 찾은 뒤, 설명 글의 전압으로 먼저 거르고 상위 것만 가격·사양 조회
async function tmeAlternatives(env, fam, orig, krw) {
  const phrases = { sic_mosfet: ["SiC MOSFET", "N-MOSFET SiC", "SiC"], sic_diode: ["SiC Schottky", "Schottky SiC"],
    gan: ["GaN transistor", "GaN"], igbt: ["IGBT"], gate_driver: ["gate driver", "isolated driver"],
    current_sensor: ["current sensor"], dcdc: ["Converter: DC/DC", "DC/DC converter"],
    film_cap: ["Capacitor: polypropylene", "film capacitor"], dram: ["DRAM memory", "DRAM"] }[fam] || [];
  const country = tmeCountry(env);
  let products = [];
  for (const phrase of phrases) {
    const res = await tmeGet(env, "/products/search", { phrase, scope: ["products"], limit: 100, country });
    products = ((((res || {}).data || {}).products || {}).elements) || [];
    if (products.length) break;
  }
  // 큰 회사 제품에 밀려 안 나오는 중국 브랜드를 따로 한 번 더 찾음 (TME 가 파는 중국 전력반도체 브랜드)
  const chinaPhrase = { sic_mosfet: "BASiC MOSFET", sic_diode: "BASiC Schottky", igbt: "BASiC IGBT", gate_driver: "BASiC driver" }[fam];
  if (chinaPhrase) {
    const res = await tmeGet(env, "/products/search", { phrase: chinaPhrase, scope: ["products"], limit: 100, country }).catch(() => null);
    const extra = ((((res || {}).data || {}).products || {}).elements) || [];
    const seen = new Set(products.map(p => p.symbol));
    for (const p of extra) if (!seen.has(p.symbol)) products.push(p);
  }
  const ov = volts(orig["전압"]);
  const pick = products.filter(p => {
    if (family(p.description, {}) !== fam) return false;
    const v = volts(p.description);
    return !ov || !v || (v >= ov * 0.98 && v <= ov * 2.2);
  }).sort((x, y) => isChina((y.manufacturer || {}).name) - isChina((x.manufacturer || {}).name)).slice(0, 45);
  return tmeOffers(env, pick, krw);
}


// ---------------------------------------------------------------- element14 (Farnell 계열, 공인)
// 키 하나(E14_KEY). 한국 매장 kr.element14.com 값을 씀. 출고는 주로 싱가포르, 창고 정보가 있으면 그 나라로 표시
const E14_API = "https://api.element14.com/catalog/products";
const e14Store = (env) => env.E14_STORE || "kr.element14.com";
// 매장별 가격 통화 (값이 다르게 나오면 Cloudflare 에 E14_CURRENCY 로 덮어씀)
const E14_CURRENCY = { "kr.element14.com": "KRW", "sg.element14.com": "SGD", "au.element14.com": "AUD", "uk.farnell.com": "GBP",
  "export.farnell.com": "USD", "www.newark.com": "USD", "de.farnell.com": "EUR" };
let E14_NEXT = 0;
async function e14Slot() {  // 무료 키는 1초 2번 정도라 간격을 둠
  const now = Date.now(), at = Math.max(now, E14_NEXT);
  E14_NEXT = at + 550;
  if (at > now) await sleep(at - now);
}
async function e14Get(env, term, n = 10) {
  const qs = new URLSearchParams({
    term, "storeInfo.id": e14Store(env), "resultsSettings.offset": "0", "resultsSettings.numberOfResults": String(n),
    "resultsSettings.responseGroup": "large", "callInfo.omitXmlSchema": "false", "callInfo.responseDataFormat": "json",
    "callinfo.apiKey": env.E14_KEY,
  });
  for (let attempt = 0; ; attempt++) {
    await e14Slot();
    try {
      const res = await http(`${E14_API}?${qs}`);
      // 부품번호 검색은 manufacturerPartNumberSearchReturn, 글자 검색은 keywordSearchReturn
      const ret = Object.values(res || {}).find(v => v && typeof v === "object" && ("products" in v || "numberOfResults" in v)) || {};
      return ret.products || [];
    } catch (e) {
      if ((e.status === 429 || e.status === 403 && /rate|limit|qps/i.test(e.message)) && attempt < 2) { await sleep(1200 * (attempt + 1)); continue; }
      throw e;
    }
  }
}
const WAREHOUSE_CC = [[/singapore|\bsg\b|sin/i, "SG"], [/\buk\b|united kingdom|leeds|great britain|\bgb\b/i, "GB"],
  [/\bus\b|usa|united states|gaffney|newark/i, "US"], [/liege|belgium|\bbe\b|\beu\b/i, "BE"], [/china|shanghai|\bcn\b/i, "CN"],
  [/australia|\bau\b/i, "AU"], [/japan|\bjp\b/i, "JP"]];
const ccOf = (w) => { for (const [re, cc] of WAREHOUSE_CC) if (re.test(String(w || ""))) return cc; return ""; };
function e14Offers(env, products) {
  const store = e14Store(env), cur = env.E14_CURRENCY || E14_CURRENCY[store] || "USD";
  const toUsd = (v) => {
    if (!(v > 0)) return null;
    if (cur === "USD") return v;
    const r = { KRW: RATES.krw, SGD: RATES.sgd, AUD: RATES.aud, GBP: RATES.gbp, EUR: RATES.eur, CNY: RATES.cny }[cur];
    return r ? v / r : null;
  };
  return products.map(p => {
    const pack = Math.max(1, parseInt(p.packSize, 10) || 1);
    const perPack = /pack|reel|roll/i.test(String(p.unitOfMeasure || "")) && pack > 1;
    const breaks = [];
    for (const pr of p.prices || []) {
      const usd = toUsd(parseFloat(pr.cost));
      if (usd) breaks.push(perPack ? [(parseInt(pr.from, 10) || 1) * pack, usd / pack] : [parseInt(pr.from, 10) || 1, usd]);
    }
    const st = p.stock || {};
    const parts = [...(st.breakdown || []), ...(st.regionalBreakdown || [])];
    const top = parts.filter(b => (parseInt(b.inv ?? b.level, 10) || 0) > 0).sort((a, b) => (parseInt(b.inv ?? b.level, 10) || 0) - (parseInt(a.inv ?? a.level, 10) || 0))[0];
    const ship = ccOf(top && top.warehouse) || ccOf(st.nominatedWarehouseDetails && JSON.stringify(st.nominatedWarehouseDetails)) || "SG";
    const lead = parseInt(st.leastLeadTime, 10);
    const attrs = (p.attributes || []).map(a => {
      const v = String(a.attributeValue || ""), u = String(a.attributeUnit || "");
      if (/^ohm$/i.test(u) && parseFloat(v) > 0 && parseFloat(v) < 1) return [a.attributeLabel, `${Math.round(parseFloat(v) * 10000) / 10}mΩ`];
      return [a.attributeLabel, `${v}${u && !v.includes(u) ? u.replace(/^ohm$/i, "Ω") : ""}`];
    });
    const ps = String(p.productStatus || "").toUpperCase();
    const status = /NO_LONGER_MANUFACTURED|OBSOLETE/.test(ps) ? "단종 (element14)" : /NO_LONGER_STOCKED/.test(ps) ? "element14 취급 끝" :
                   /DIRECT_SHIP/.test(ps) ? "" : "";
    const ds = (p.datasheets || []).find(d => /\.pdf/i.test(d.url || "")) || (p.datasheets || [])[0];
    const sku = p.sku || "";
    const mpn = p.translatedManufacturerPartNumber || "";
    return {
      site: "element14", auth: "공인", mpn, mfr: p.brandName || p.vendorName || "", desc: p.displayName || "",
      pkg: perPack ? `${pack}개 묶음` : "", stock: parseInt(st.level ?? p.inv, 10) || 0,
      moq: (parseInt(p.translatedMinimumOrderQuality, 10) || 1) * (perPack ? pack : 1),
      breaks: breaks.sort((a, b) => a[0] - b[0]), lead: lead > 0 ? `${lead}일` : "",
      url: p.productURL || (sku ? `https://${store}/search?st=${encodeURIComponent(sku)}` : `https://${store}/search?st=${encodeURIComponent(mpn)}`),
      datasheet: ds ? fixUrl(ds.url) : "", spec: specFromParams(attrs), spec_guess: specFromText(p.displayName), status, ship,
    };
  });
}
async function searchElement14(env, part) {
  let products = await e14Get(env, "manuPartNum:" + part, 10);
  if (!products.length && part.length >= 3) {
    products = await e14Get(env, "any:" + part, 10);
    const want = normMpn(part);
    products = products.filter(p => { const m = normMpn(p.translatedManufacturerPartNumber); return m && (m.includes(want) || want.includes(m)); });
  }
  return e14Offers(env, products);
}
async function e14Alternatives(env, q) {
  const products = await e14Get(env, "any:" + String(q || "").replace(/\|/g, " ").slice(0, 60), 50).catch(() => []);
  return e14Offers(env, products);
}

// ---------------------------------------------------------------- 검색 + 정렬
function sources(env) {
  const list = [];
  if (env.MOUSER_KEY) list.push(["Mouser", (part, krw) => searchMouser(env, part, krw)]);
  if (env.DIGIKEY_CLIENT_ID && env.DIGIKEY_CLIENT_SECRET) list.push(["DigiKey", (part) => searchDigiKey(env, part)]);
  if (env.TME_TOKEN && env.TME_SECRET) list.push(["TME", (part, krw) => searchTME(env, part, krw)]);
  if (env.E14_KEY) list.push(["element14", (part) => searchElement14(env, part)]);
  return list;
}

function shareSpecs(offers) {
  const official = {}, guess = {};
  for (const o of offers) {
    const k = o.mpn.toUpperCase();
    official[k] = mergeSpec(official[k], o.spec);
    guess[k] = mergeSpec(guess[k], o.spec_guess);
  }
  for (const o of offers) { const k = o.mpn.toUpperCase(); o.spec = mergeSpec(official[k], guess[k]); }
}

async function offersFor(env, ctx, part, krw, fresh) {
  const cache = caches.default;
  const key = new Request("https://chipradar.cache/part/" + encodeURIComponent(part.trim().toUpperCase()));
  if (!fresh) {
    const hit = await cache.match(key);
    if (hit) return { offers: await hit.json(), cached: true, errors: [] };
  }
  const errors = [];
  const found = await Promise.all(sources(env).map(async ([name, fn]) => {
    try { return await fn(part, krw); }
    catch (e) { errors.push(`${name}: ${e.message}`); return []; }
  }));
  const offers = found.flat();
  shareSpecs(offers);
  if (!errors.length) {
    ctx.waitUntil(cache.put(key, new Response(JSON.stringify(offers), {
      headers: { "Content-Type": "application/json", "Cache-Control": `max-age=${CACHE_SECONDS}` },
    })));
  }
  return { offers, cached: false, errors };
}

function unitPrice(breaks, qty) {
  if (!breaks || !breaks.length) return null;
  let price = breaks[0][1];
  for (const [q, p] of breaks) if (q <= qty) price = p;
  return price;
}

function shortPkg(name) {
  const n = String(name || "").toLowerCase();
  if (n.includes("cut tape")) return "컷테이프";
  if (n.includes("digi-reel")) return "디지릴";
  if (n.includes("reel")) return "릴";
  if (n.includes("tube")) return "튜브";
  if (n.includes("tray")) return "트레이";
  if (n.includes("bulk")) return "벌크";
  return name || "";
}

function result(part, qty, offers, krw, cny) {
  for (const o of offers) {
    o.order_qty = Math.max(qty, o.moq || 1);
    o.unit = unitPrice(o.breaks, o.order_qty);
  }
  // 원화 기준 싼 순 (주문 수량만큼 재고 있는 곳 먼저)
  offers.sort((a, b) => ((a.stock < qty) - (b.stock < qty)) || ((a.unit == null) - (b.unit == null)) || ((a.unit || 0) - (b.unit || 0)));
  const inStock = offers.filter(o => o.unit && o.stock >= qty);
  const best = inStock[0] || null;
  const safe = inStock.find(o => o.auth === "공인") || null;
  const warnings = {};
  for (const o of offers) if (o.status) (warnings[o.mpn] = warnings[o.mpn] || new Set()).add(`${o.site}: ${o.status}`);
  return {
    part, qty, error: "",
    offers: offers.map(o => {
      const u = o.unit;
      const [label, level] = SAFETY[o.auth] || [o.auth, 3];
      return {
        safety: label, level, site: o.site, mfr: o.mfr, mpn: o.mpn, pkg: shortPkg(o.pkg),
        stock: o.stock, moq: o.moq || 1, order_qty: o.order_qty,
        unit_krw: u ? Math.round(u * krw) : null, total_krw: u ? Math.round(u * krw * o.order_qty) : null,
        unit_usd: u ? Math.round(u * 10000) / 10000 : null, unit_cny: u ? Math.round(u * cny * 100) / 100 : null,
        lead: o.lead || "", spec: o.spec || {}, status: o.status || "", url: o.url || "",
        datasheet: o.datasheet || "", desc: o.desc || "", cat: o.cat || "", ship: o.ship || "",
        breaks: o.breaks.map(([q, p]) => [q, Math.round(p * krw), Math.round(p * 10000) / 10000]),
      };
    }),
    best: best ? offers.indexOf(best) : null,
    best_safe: safe ? offers.indexOf(safe) : null,
    warnings: Object.fromEntries(Object.entries(warnings).map(([k, v]) => [k, [...v].sort()])),
  };
}

// ---------------------------------------------------------------- 대체품 찾기 (6단계)
// 원래 부품의 사양(전압·전류·온저항·패키지)으로 비슷한 제품을 찾아 점수를 매김
// 지금은 Mouser·Digi-Key 에서 찾음. LCSC·TME 키가 생기면 여기에 붙임
const CHINA_BRANDS = ["basic semi", "基本半导体", "sanan", "三安", "byd", "比亚迪", "inventchip", "瞻芯", "starpower", "斯达",
  "silan", "士兰", "cr micro", "china resources", "华润", "yangjie", "扬杰", "nce power", "新洁能", "wayon", "维安",
  "jscj", "changjing", "长晶", "slkor", "萨科微", "lonten", "龙腾", "novosense", "纳芯微", "chipanalog", "川土",
  "innoscience", "英诺赛科", "smc diode", "sangdest", "hestia", "派恩杰", "pn junction", "wolfspeed china", "global power", "泰科天润", "unisic", "揚傑"];
const isChina = (mfr) => { const m = String(mfr || "").toLowerCase(); return CHINA_BRANDS.some(b => m.includes(b)); };

function num(text, re) {
  const m = String(text || "").replace(/,/g, "").match(re);
  return m ? parseFloat(m[1]) : null;
}
const volts = (t) => { const k = num(t, /(\d+(?:\.\d+)?)\s*kV/i); if (k !== null) return k * 1000; return num(t, /(\d+(?:\.\d+)?)\s*V\b/i); };
const amps = (t) => num(t, /(\d+(?:\.\d+)?)\s*A\b/);
function ohms(t) {
  const s = String(t || "");
  let m = s.match(/(\d+(?:\.\d+)?)\s*(m|milli)\s*(Ω|ohm)/i);
  if (m) return parseFloat(m[1]) / 1000;
  m = s.match(/(\d+(?:\.\d+)?)\s*(Ω|ohm)/i);
  return m ? parseFloat(m[1]) : null;
}
// 용량을 공통 단위로: 커패시터는 pF, 메모리는 Mbit
function capacity(t) {
  const s = String(t || "").replace(/,/g, "");
  let m = s.match(/(\d+(?:\.\d+)?)\s*(µF|uF|μF|nF|pF)/i);
  if (m) { const v = parseFloat(m[1]), u = m[2].toLowerCase(); return { kind: "F", v: v * (u === "pf" ? 1 : u === "nf" ? 1e3 : 1e6) }; }
  m = s.match(/(\d+(?:\.\d+)?)\s*(G|M)(bit|b)\b/i);
  if (m) return { kind: "bit", v: parseFloat(m[1]) * (m[2].toUpperCase() === "G" ? 1024 : 1) };
  return null;
}
const watts = (t) => num(t, /(\d+(?:\.\d+)?)\s*W\b/);
const leafCat = (c) => String(c || "").split("|")[0].split("/").map(x => x.trim()).filter(x => x && !/\(.*\)$/.test(x)).pop() || "";
const normPkg = (p) => String(p || "").toUpperCase().replace(/[^A-Z0-9]/g, "").replace(/^TO247(\d)L?$/, "TO247$1");
const normMpn = (m) => String(m || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
const fmtR = (r) => r === null ? "" : r < 1 ? `${Math.round(r * 1000)}mΩ` : `${r}Ω`;

function family(desc, spec) {
  const d = String(desc || "").toLowerCase();
  const sic = /\bsic\b|sicfet|silicon carbide|sil carb|sil\. carb|탄화규소/.test(d);
  if (sic && /fet|mosfet/.test(d)) return "sic_mosfet";
  if (sic && /schottky|diode|sbd|rectifier|쇼트키|다이오드/.test(d)) return "sic_diode";
  if (/\bgan|gallium nitride/.test(d) && /fet|hemt|transistor|gan/.test(d)) return "gan";
  if (/igbt/.test(d)) return "igbt";
  if (/gate dr|gate dvr|gt dvr|gate driver|gate drvr|gate drivers|게이트 드라이버/.test(d)) return "gate_driver";
  if (/current sensor|current transducer|전류 센서/.test(d)) return "current_sensor";
  if (/dc[\s/-]?dc|dc\/dc|dc dc convert/.test(d) && /convert|module|컨버터/.test(d)) return "dcdc";
  if (/film|polypropylene|\bmkp\b|필름/.test(d) && /cap|커패시터|콘덴서/.test(d)) return "film_cap";
  if (/\bdram\b|\bddr\d|sdram|lpddr/.test(d)) return "dram";
  if (/mosfet|fet/.test(d)) return "mosfet";
  return "other";
}

const FAMILY_KO = { sic_mosfet: "SiC MOSFET", sic_diode: "SiC 쇼트키 다이오드", gan: "GaN 트랜지스터", igbt: "IGBT",
  gate_driver: "게이트 드라이버", mosfet: "MOSFET", current_sensor: "전류 센서", dcdc: "DC-DC 컨버터 모듈",
  film_cap: "필름 커패시터", dram: "DRAM 메모리", other: "기타" };

function queries(fam, spec, desc) {
  const v = volts(spec["전압"]) || volts(desc);
  const vs = v ? `${v >= 1000 ? (v / 1000) + "kV" : v + "V"}` : "";
  const vplain = v ? `${v}V` : "";
  switch (fam) {
    case "sic_mosfet": return { dk: `SICFET N-CH ${vplain}`.trim(), mouser: `SiC MOSFET ${vplain}`.trim() };
    case "sic_diode": return { dk: `Silicon Carbide Schottky ${vplain}`.trim(), mouser: `SiC Schottky diode ${vplain}`.trim() };
    case "gan": return { dk: `GANFET ${vplain}`.trim(), mouser: `GaN FET ${vplain}`.trim() };
    case "igbt": return { dk: `IGBT ${vplain}`.trim(), mouser: `IGBT ${vplain}`.trim() };
    case "gate_driver": return { dk: "ISOLATED GATE DRIVER 2CH", mouser: "isolated gate driver dual channel" };
    case "current_sensor": return { dk: "CURRENT SENSOR HALL EFFECT", mouser: "hall effect current sensor" };
    case "dcdc": return { dk: `DC DC CONVERTER ${spec["전력"] || ""}`.trim(), mouser: `isolated DC/DC converter ${spec["전력"] || ""}`.trim() };
    case "film_cap": return { dk: `CAP FILM ${vplain}`.trim(), mouser: `film capacitor ${vplain}`.trim() };
    case "dram": {
      const gen = (String(desc).match(/ddr\d|lpddr\d/i) || [""])[0].toUpperCase();
      const cap = spec["용량"] || "";
      return { dk: `IC DRAM ${cap} ${gen}`.replace(/\s+/g, " ").trim(), mouser: `DRAM ${gen} ${cap}`.replace(/\s+/g, " ").trim() };
    }
    case "mosfet": return { dk: `MOSFET N-CH ${vplain}`.trim(), mouser: `MOSFET N-Channel ${vplain}`.trim() };
    default: {
      const first = String(desc || "").split("|")[0];
      const words = first.split(/\s+/).filter(w => w && !/\d/.test(w) && !/[|/]/.test(w)).slice(0, 4).join(" ");
      return { dk: (words + " " + vplain).trim(), mouser: (words + " " + vs).trim() };
    }
  }
}

// 0~100 점. 원래 부품에 있는 사양만 비교 (원래 사양이 없으면 그 항목은 빼고 계산)
// 후보 쪽 사양을 모르면 그 항목은 40%만 줌. 전압이 모자라면 제외
function score(orig, cand, fam) {
  const diffs = [];
  let pts = 0, max = 0;
  // DC-DC 모듈은 사이트마다 '전압'이 입력·출력·절연 전압으로 제각각이라 비교하지 않음 (출력 전압은 데이터시트로 확인)
  const ov = fam === "dcdc" ? null : volts(orig["전압"]), cv = volts(cand["전압"]);
  if (ov) {
    max += 30;
    if (cv) {
      if (cv < ov * 0.98) return null;                     // 전압 모자람 -> 대체 불가
      if (cv <= ov * 1.4) { pts += 30; if (cv > ov * 1.02) diffs.push(`전압 ${cv}V (더 높음)`); }
      else { pts += 20; diffs.push(`전압 ${cv}V (훨씬 높음, 비쌀 수 있음)`); }
    } else { pts += 12; diffs.push("전압 정보 없음"); }
  }
  const needR = fam === "sic_mosfet" || fam === "mosfet" || fam === "gan";
  const orr = ohms(orig["온저항"]), cr = ohms(cand["온저항"]);
  if (needR && orr) {
    max += 30;
    if (cr) {
      if (cr <= orr * 1.1) { pts += 30; if (cr < orr * 0.9) diffs.push(`온저항 ${fmtR(cr)} (더 좋음)`); }
      else if (cr <= orr * 1.3) { pts += 18; diffs.push(`온저항 ${fmtR(cr)} (조금 높음)`); }
      else { pts += 3; diffs.push(`온저항 ${fmtR(cr)} (높음)`); }
    } else { pts += 12; diffs.push("온저항 정보 없음"); }
  }
  const oi = amps(orig["전류"]), ci = amps(cand["전류"]);
  if (oi) {
    max += 20;
    if (ci) {
      if (ci >= oi * 0.9) { pts += 20; if (ci > oi * 1.1) diffs.push(`전류 ${ci}A (더 큼)`); }
      else if (ci >= oi * 0.7) { pts += 10; diffs.push(`전류 ${ci}A (조금 작음)`); }
      else diffs.push(`전류 ${ci}A (작음)`);
    } else pts += 8;
  }
  const oc = capacity(orig["용량"]), cc = capacity(cand["용량"]);
  if (oc) {
    max += 30;
    if (cc && cc.kind === oc.kind) {
      if (Math.abs(cc.v - oc.v) > oc.v * 0.1) return null;    // 용량이 다르면 대체 불가
      pts += 30;
    } else { pts += 6; diffs.push("용량 정보 없음"); }
  }
  const ow = watts(orig["전력"]), cw = watts(cand["전력"]);
  if (ow) {
    max += 20;
    if (cw) {
      if (cw >= ow * 0.9) { pts += 20; if (cw > ow * 1.2) diffs.push(`전력 ${cw}W (더 큼)`); }
      else { pts += 4; diffs.push(`전력 ${cw}W (작음)`); }
    } else pts += 8;
  }
  const op = normPkg(orig["패키지"]), cp = normPkg(cand["패키지"]);
  if (op) {
    max += 20;
    if (cp) {
      if (op === cp || op.startsWith(cp) || cp.startsWith(op)) pts += 20;
      else diffs.push(`패키지 ${cand["패키지"]} (다름)`);
    } else { pts += 8; diffs.push("패키지 정보 없음"); }
  }
  if (!max) return { score: 50, diffs: ["비교할 사양 정보가 없음"] };
  let sc = Math.round(pts / max * 100);
  if (fam === "dcdc") { sc = Math.min(sc, 80); diffs.push("입력·출력 전압은 데이터시트로 확인"); }
  // 커패시터: AC 정격(X2 등 안전 규격)을 DC 정격으로 바꾸면 안 됨
  if (fam === "film_cap" && /dc/i.test(cand["전압"] || "") && !/dc/i.test(orig["전압"] || "")) { sc = Math.min(sc, 70); diffs.push("DC 정격 (원래가 AC·X2 안전 규격이면 대체 불가)"); }
  return { score: sc, diffs };
}

const grade = (s) => s >= 85 ? ["거의 동등", 1] : s >= 65 ? ["비슷함 · 확인 필요", 2] : ["참고용", 3];

async function findAlternatives(env, ctx, body) {
  const { krw, cny } = await getRates();
  const qty = Math.max(1, parseInt(body.qty, 10) || 1);
  const orig = mergeSpec(body.spec || {}, specFromText(body.desc));
  const fam = family(`${body.desc || ""} ${body.cat || ""}`, orig);
  const q = queries(fam, orig, `${body.desc || ""} ${body.cat || ""}`);
  const cache = caches.default;
  const key = new Request("https://chipradar.cache/alt/" + encodeURIComponent(`${fam}|${q.dk}|${q.mouser}`));
  let pool = null, errors = [];
  if (!body.fresh) { const hit = await cache.match(key); if (hit) pool = await hit.json(); }
  if (!pool) {
    const jobs = [];
    if (env.DIGIKEY_CLIENT_ID) jobs.push(["DigiKey", async () => {
      const res = await digikeyKeyword(env, q.dk, 50);
      return parseDigiKeyProducts([...(res.ExactMatches || []), ...(res.Products || [])]);
    }]);
    if (env.MOUSER_KEY) jobs.push(["Mouser", () => mouserKeyword(env, q.mouser, krw)]);
    if (env.E14_KEY) jobs.push(["element14", () => e14Alternatives(env, q.mouser)]);
    if (env.TME_TOKEN && env.TME_SECRET && fam !== "other" && fam !== "mosfet") jobs.push(["TME", () => tmeAlternatives(env, fam, orig, krw)]);
    const found = await Promise.all(jobs.map(async ([name, fn]) => {
      try { return await fn(); } catch (e) { errors.push(`${name}: ${e.message}`); return []; }
    }));
    pool = found.flat();
    shareSpecs(pool);
    if (!errors.length) ctx.waitUntil(cache.put(key, new Response(JSON.stringify(pool), {
      headers: { "Content-Type": "application/json", "Cache-Control": `max-age=${CACHE_SECONDS}` } })));
  }
  const origMpn = normMpn(body.mpn), partMpn = normMpn(body.part);
  const origLeaf = leafCat(body.cat);
  const out = [];
  for (const o of pool) {
    const m = normMpn(o.mpn);
    if (!m || m === origMpn || m === partMpn) continue;
    const cf = family(`${o.desc} ${o.cat || ""}`, o.spec);
    // SiC 로 검색해서 나온 후보는 설명에 SiC 가 없어도 같은 종류(다이오드/FET)면 받아 줌 (Digi-Key 설명이 짧을 때가 있음)
    const looseOk = (fam === "sic_diode" && /diode|rectifier|schottky/i.test(`${o.desc} ${o.cat}`)) ||
                    (fam === "sic_mosfet" && /fet|mosfet/i.test(`${o.desc} ${o.cat}`) && !/igbt/i.test(o.desc));
    if (cf !== fam && fam !== "other" && !looseOk) continue;
    // 기타·메모리·커패시터·DC-DC 는 같은 세부 카테고리 안에서만 (예: SDRAM - DDR4 끼리, Film Capacitors 끼리)
    if (["other", "dram", "film_cap", "dcdc", "current_sensor"].includes(fam) && origLeaf) {
      if (!o.cat) { if (fam === "other") continue; }
      else if (leafCat(o.cat) !== origLeaf) continue;
    }
    const sc = score(orig, o.spec || {}, fam);
    if (!sc || sc.score < 50) continue;
    o.order_qty = Math.max(qty, o.moq || 1);
    o.unit = unitPrice(o.breaks, o.order_qty);
    if (!o.unit) continue;
    const [g, level] = grade(sc.score);
    out.push({
      site: o.site, safety: (SAFETY[o.auth] || [o.auth])[0], level: (SAFETY[o.auth] || [0, 3])[1],
      mfr: o.mfr, mpn: o.mpn, china: isChina(o.mfr), desc: o.desc, pkg: shortPkg(o.pkg),
      stock: o.stock, moq: o.moq || 1, order_qty: o.order_qty,
      unit_krw: Math.round(o.unit * krw), total_krw: Math.round(o.unit * krw * o.order_qty),
      unit_usd: Math.round(o.unit * 10000) / 10000, unit_cny: Math.round(o.unit * cny * 100) / 100,
      lead: o.lead || "", spec: o.spec || {}, status: o.status || "", url: o.url || "", datasheet: o.datasheet || "", ship: o.ship || "",
      score: sc.score, grade: g, grade_level: level, diffs: sc.diffs,
    });
  }
  // 같은 부품번호는 가장 싼 것 하나만 (사이트·포장 여러 개일 때)
  const bestBy = {};
  for (const c of out) {
    const k = normMpn(c.mpn), cur = bestBy[k];
    const better = !cur || (c.stock >= qty) > (cur.stock >= qty) || ((c.stock >= qty) === (cur.stock >= qty) && c.unit_krw < cur.unit_krw);
    if (better) bestBy[k] = c;
  }
  const list = Object.values(bestBy)
    .sort((a, b) => (a.grade_level - b.grade_level) || ((b.stock >= qty) - (a.stock >= qty)) || (a.unit_krw - b.unit_krw))
    .slice(0, 12);
  return { family: fam, family_ko: FAMILY_KO[fam], query: q, orig, candidates: list, errors,
           note: (env.TME_TOKEN && env.TME_SECRET ? `Mouser·Digi-Key·TME${env.E14_KEY ? "·element14" : ""} 에서 찾았어요.` : "지금은 Mouser·Digi-Key 에서만 찾아요. TME 키를 넣으면 중국 제품(BASiC 등)이 더 나와요.") + " LCSC 는 키가 오면 붙여요." };
}

// ---------------------------------------------------------------- 나만의 대체품 목록 (KV "ALTS", 키 하나 "mylist")
// 모양: { "C3M0065090D": [ {alt_mpn, alt_mfr, site, china, spec, unit_krw, score, url, datasheet, note, saved_at}, ... ], ... }
const MYKEY = "mylist";
const normKey = (m) => String(m || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
async function myLoad(env) {
  if (!env.ALTS) return {};
  try { return (await env.ALTS.get(MYKEY, "json")) || {}; } catch (e) { return {}; }
}
async function mySave(env, data) { await env.ALTS.put(MYKEY, JSON.stringify(data)); }

async function myHandle(env, url, request) {
  if (!env.ALTS) return json({ error: "저장 공간(KV)이 연결되지 않았어요. wrangler.jsonc 의 kv_namespaces 를 확인하세요." }, 500);
  const data = await myLoad(env);
  if (request.method === "GET") return json({ list: data });
  const body = await request.json().catch(() => ({}));
  const orig = normKey(body.orig);
  if (!orig) return json({ error: "원래 부품번호가 없어요." }, 400);
  if (url.pathname === "/api/mylist/delete") {
    data[orig] = (data[orig] || []).filter(e => normKey(e.alt_mpn) !== normKey(body.alt_mpn));
    if (!data[orig].length) delete data[orig];
    await mySave(env, data);
    return json({ ok: true, list: data });
  }
  const a = body.alt || {};
  if (!a.mpn) return json({ error: "대체품 부품번호가 없어요." }, 400);
  const entry = {
    orig_label: String(body.orig).slice(0, 60), alt_mpn: String(a.mpn).slice(0, 60), alt_mfr: String(a.mfr || "").slice(0, 80),
    site: a.site || "", china: !!a.china, spec: a.spec || {}, unit_krw: a.unit_krw || null, score: a.score || null,
    url: a.url || "", datasheet: a.datasheet || "", note: String(body.note || "").slice(0, 300),
    saved_at: new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 16).replace("T", " "),
  };
  const list = (data[orig] || []).filter(e => normKey(e.alt_mpn) !== normKey(entry.alt_mpn));
  list.unshift(entry);
  data[orig] = list.slice(0, 30);
  await mySave(env, data);
  return json({ ok: true, list: data });
}

// ---------------------------------------------------------------- 요청 처리
const json = (data, status = 200) => new Response(JSON.stringify(data), {
  status, headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", "X-Robots-Tag": "noindex" },
});

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    try {
      if (url.pathname === "/api/info" && request.method === "GET") {
        const r = await getRates();
        const missing = [];
        for (const [a, b] of [["MOUSER_KEY", null], ["DIGIKEY_CLIENT_ID", "DIGIKEY_CLIENT_SECRET"], ["TME_TOKEN", "TME_SECRET"]]) {
          if (b && !!env[a] !== !!env[b]) missing.push(env[a] ? b : a);  // 둘 중 하나만 있으면 빠진 이름 알려 줌
        }
        if (!env.ALTS) missing.push("ALTS (KV 저장 공간)");
        return json({ sources: sources(env).map(s => s[0]), missing, krw: r.krw, cny: r.cny, max_items: 50, batch: BATCH, public_url: "", login: false, cloud: true });
      }
      if (url.pathname === "/api/search" && request.method === "POST") {
        if (!sources(env).length) return json({ error: "API 키가 없어요. Cloudflare 설정(Variables and Secrets)에 키를 넣어 주세요." }, 500);
        const data = await request.json().catch(() => ({}));
        const items = (data.items || [])
          .map(i => ({ part: String(i.part || "").trim().slice(0, 60), qty: Math.max(1, parseInt(i.qty, 10) || 1) }))
          .filter(i => i.part).slice(0, BATCH);
        if (!items.length) return json({ error: "부품 번호를 넣어 주세요." }, 400);
        const { krw, cny } = await getRates();
        const my = await myLoad(env);
        const results = await Promise.all(items.map(async ({ part, qty }) => {
          try {
            const { offers, cached, errors } = await offersFor(env, ctx, part, krw, !!data.fresh);
            const r = result(part, qty, offers, krw, cny);
            r.cached = cached;
            r.mylist = my[normKey(part)] || [];
            if (errors.length) r.error = offers.length ? "" : errors.join(" / ");
            r.site_errors = errors;
            return r;
          } catch (e) {
            return { part, qty, error: e.message, offers: [], best: null, best_safe: null, warnings: {}, cached: false };
          }
        }));
        return json({ krw, cny, results });
      }
      if (url.pathname === "/api/alternatives" && request.method === "POST") {
        if (!sources(env).length) return json({ error: "API 키가 없어요." }, 500);
        const data = await request.json().catch(() => ({}));
        if (!data.part && !data.desc) return json({ error: "원래 부품 정보가 없어요." }, 400);
        return json(await findAlternatives(env, ctx, data));
      }
      if (url.pathname === "/api/mylist" || url.pathname === "/api/mylist/delete") return await myHandle(env, url, request);
      if (url.pathname.startsWith("/api/")) return json({ error: "없는 주소" }, 404);
      if (url.pathname === "/robots.txt") return new Response("User-agent: *\nDisallow: /\n");
      return env.ASSETS.fetch(request);
    } catch (e) {
      return json({ error: e.message }, 500);
    }
  },
};
