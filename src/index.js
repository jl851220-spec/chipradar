// 칩 레이더 - Cloudflare Workers 버전 (PC가 꺼져 있어도 도는 검색 사이트)
// PC 버전(server.py + mouser.py + digikey.py + common.py)을 JavaScript로 옮긴 것
//
// API 키는 코드에 넣지 않음. Cloudflare 화면의 "Variables and Secrets"에 비밀값으로 넣음:
//   MOUSER_KEY, DIGIKEY_CLIENT_ID, DIGIKEY_CLIENT_SECRET
//
// 주소
//   GET  /api/info     검색 사이트 목록, 환율
//   POST /api/search   {"items":[{"part":"C3M0065090D","qty":100}, ...]}  (한 번에 최대 BATCH 개)
//   그 밖의 주소는 public/ 폴더의 화면 파일
//
// 무료 요금제 한도: 요청 하나당 바깥 호출 50번 -> 한 번에 8개 부품까지만 받고, 화면이 8개씩 나눠 보냄
// 엑셀은 화면(브라우저)에서 직접 만듦 (서버 CPU 한도 아끼기)

const BATCH = 8;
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

let RATES = { day: "", krw: 1400, cny: 7.1 };
async function getRates() {
  const today = new Date().toISOString().slice(0, 10);
  if (RATES.day === today) return RATES;
  try {
    const r = (await http("https://open.er-api.com/v6/latest/USD")).rates;
    RATES = { day: today, krw: r.KRW, cny: r.CNY };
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
  return parts.slice(0, 10).map(p => {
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
  });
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

async function searchDigiKey(env, part) {
  const call = async (force) => http("https://api.digikey.com/products/v4/search/keyword", {
    body: { Keywords: part, Limit: 10, Offset: 0 },
    headers: {
      Authorization: "Bearer " + await dkToken(env, force),
      "X-DIGIKEY-Client-Id": env.DIGIKEY_CLIENT_ID,
      "X-DIGIKEY-Locale-Site": "US", "X-DIGIKEY-Locale-Language": "en", "X-DIGIKEY-Locale-Currency": "USD",
    },
  });
  let res;
  try { res = await call(false); }
  catch (e) { if (e.status !== 401) throw e; res = await call(true); }
  const products = (res.ExactMatches && res.ExactMatches.length ? res.ExactMatches : res.Products) || [];
  const offers = [];
  for (const p of products.slice(0, 10)) {
    const mfr = (p.Manufacturer || {}).Name || "";
    const desc = (p.Description || {}).ProductDescription || "";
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
        site: "Digi-Key", auth: "공인", mpn: p.ManufacturerProductNumber || "", mfr, desc,
        pkg: (v.PackageType || {}).Name || "", stock: parseInt(stock, 10) || 0,
        moq: parseInt(v.MinimumOrderQuantity, 10) || 1, breaks: breaks.sort((a, b) => a[0] - b[0]),
        lead, url: p.ProductUrl || "", datasheet: fixUrl(p.DatasheetUrl),
        spec, spec_guess: guess, status: warn.join(" / "),
      });
    }
  }
  return offers;
}

// ---------------------------------------------------------------- 검색 + 정렬
function sources(env) {
  const list = [];
  if (env.MOUSER_KEY) list.push(["Mouser", (part, krw) => searchMouser(env, part, krw)]);
  if (env.DIGIKEY_CLIENT_ID && env.DIGIKEY_CLIENT_SECRET) list.push(["DigiKey", (part) => searchDigiKey(env, part)]);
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
        datasheet: o.datasheet || "", desc: o.desc || "",
        breaks: o.breaks.map(([q, p]) => [q, Math.round(p * krw), Math.round(p * 10000) / 10000]),
      };
    }),
    best: best ? offers.indexOf(best) : null,
    best_safe: safe ? offers.indexOf(safe) : null,
    warnings: Object.fromEntries(Object.entries(warnings).map(([k, v]) => [k, [...v].sort()])),
  };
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
        return json({ sources: sources(env).map(s => s[0]), krw: r.krw, cny: r.cny, max_items: 50, batch: BATCH, public_url: "", login: false, cloud: true });
      }
      if (url.pathname === "/api/search" && request.method === "POST") {
        if (!sources(env).length) return json({ error: "API 키가 없어요. Cloudflare 설정(Variables and Secrets)에 키를 넣어 주세요." }, 500);
        const data = await request.json().catch(() => ({}));
        const items = (data.items || [])
          .map(i => ({ part: String(i.part || "").trim().slice(0, 60), qty: Math.max(1, parseInt(i.qty, 10) || 1) }))
          .filter(i => i.part).slice(0, BATCH);
        if (!items.length) return json({ error: "부품 번호를 넣어 주세요." }, 400);
        const { krw, cny } = await getRates();
        const results = await Promise.all(items.map(async ({ part, qty }) => {
          try {
            const { offers, cached, errors } = await offersFor(env, ctx, part, krw, !!data.fresh);
            const r = result(part, qty, offers, krw, cny);
            r.cached = cached;
            if (errors.length) r.error = offers.length ? "" : errors.join(" / ");
            r.site_errors = errors;
            return r;
          } catch (e) {
            return { part, qty, error: e.message, offers: [], best: null, best_safe: null, warnings: {}, cached: false };
          }
        }));
        return json({ krw, cny, results });
      }
      if (url.pathname.startsWith("/api/")) return json({ error: "없는 주소" }, 404);
      if (url.pathname === "/robots.txt") return new Response("User-agent: *\nDisallow: /\n");
      return env.ASSETS.fetch(request);
    } catch (e) {
      return json({ error: e.message }, 500);
    }
  },
};
