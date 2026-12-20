// Logic of the n8n workflow "Apartment hunt Linz" (../workflows/apartment-hunt-linz.json): fetch rental listings of
// the non-profit housing providers (Genossenschaften) and the private portals, keep the ones that fit, score them and
// post the new ones once a day to Discord. Pure functions, no n8n API, so they are tested with node
// (tests/apartment-hunt-eval.test.mjs). build.mjs pastes this file and the CONFIG into the Code nodes.
//
// Flow:
//   Build requests -> Fetch sources (HTTP Request, one item per request, never throws)
//   -> Geocode requests (addresses without coordinates, cached) -> Fetch geocodes (Nominatim, 1 request/s)
//   -> Evaluate (parse, filter, rate, one Discord message per flat) -> Discord post -> Commit posted (mark as seen)
//   Every 10 minutes: Favourite checks -> Read reactions -> Pick favourites -> Favourites post -> Commit favourites
// Evaluate never marks listings as seen; Commit does, only for messages Discord accepted, so a failed post is
// retried by the next run and nothing is posted twice.

const LIMITS = { embeds: 10, top: 2000, content: 2000, title: 256, description: 1000, field: 1000, fields: 25 };
const DAY_MS = 24 * 3600 * 1000;
const COLORS = { green: 0x2e7d32, yellow: 0xfbc02d, red: 0xc62828, info: 0x455a64, warn: 0xe65100 };

// ---- small helpers ----

const clip = (text, max) => {
  const t = String(text === undefined || text === null ? '' : text).replace(/\s+/g, ' ').trim();
  return t.length > max ? t.slice(0, max - 3).trimEnd() + '...' : t;
};
// like clip, but keeps the line breaks
const clipLines = (lines, max) => {
  const t = lines.map((x) => clip(x, max)).filter(Boolean).join('\n');
  return t.length > max ? t.slice(0, max - 3).trimEnd() + '...' : t;
};
const isHttpUrl = (u) => typeof u === 'string' && /^https?:\/\/[^\s]+$/.test(u);
const absUrl = (u, base) => {
  if (!u || typeof u !== 'string') return null;
  try {
    return new URL(u.trim(), base).toString();
  } catch {
    return null;
  }
};
const decodeEntities = (s) => String(s === undefined || s === null ? '' : s)
  .replace(/&nbsp;/g, ' ').replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
  .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCharCode(parseInt(n, 16)))
  .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;|&#39;/g, "'")
  .replace(/&euro;/g, '€').replace(/&sup2;/g, '²').replace(/&auml;/g, 'ä').replace(/&ouml;/g, 'ö').replace(/&uuml;/g, 'ü')
  .replace(/&Auml;/g, 'Ä').replace(/&Ouml;/g, 'Ö').replace(/&Uuml;/g, 'Ü').replace(/&szlig;/g, 'ß').replace(/&amp;/g, '&');
const stripTags = (html) => decodeEntities(String(html || '').replace(/<script[\s\S]*?<\/script>/gi, ' ')
  .replace(/<style[\s\S]*?<\/style>/gi, ' ').replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, ' '))
  .replace(/[ \t]+/g, ' ').replace(/\s*\n\s*/g, '\n').trim();

// "1.234,56", "1,234.56", "780", "780,-", "€ 780.50" -> number; null when there is none
function parseNumber(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (value === undefined || value === null) return null;
  const m = String(value).replace(/\s/g, '').match(/-?\d[\d.,']*/);
  if (!m) return null;
  let s = m[0].replace(/'/g, '').replace(/[.,]$/, '');
  const lastComma = s.lastIndexOf(',');
  const lastDot = s.lastIndexOf('.');
  if (lastComma > -1 && lastDot > -1) {
    s = lastComma > lastDot ? s.replace(/\./g, '').replace(',', '.') : s.replace(/,/g, '');
  } else if (lastComma > -1) {
    s = /,\d{3}$/.test(s) && s.split(',').length > 2 ? s.replace(/,/g, '') : s.replace(',', '.');
  } else if (lastDot > -1 && /\.\d{3}$/.test(s) && !/^\d{1,3}\.\d{3}\.\d+$/.test(s)) {
    // "1.234" is a thousands separator in German texts; "12.5" stays a decimal
    s = s.replace(/\./g, '');
  }
  const n = parseFloat(s);
  return Number.isFinite(n) ? n : null;
}

// distance in km between two {lat, lon}
function haversineKm(a, b) {
  const rad = (d) => (d * Math.PI) / 180;
  const dLat = rad(b.lat - a.lat);
  const dLon = rad(b.lon - a.lon);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLon / 2) ** 2;
  return 2 * 6371 * Math.asin(Math.sqrt(h));
}

const fold = (s) => String(s || '').toLowerCase().replace(/ä/g, 'ae').replace(/ö/g, 'oe').replace(/ü/g, 'ue')
  .replace(/ß/g, 'ss').replace(/str\.(?=\s|\d|$)/g, 'strasse').replace(/\s+/g, ' ').trim();

// ---- feature detection from free text ----

const OUTDOOR_PATTERNS = [
  ['Loggia', /loggia/i], ['Balkon', /balkon/i], ['Terrasse', /terrass/i], ['Garten', /(eigen|privat)\w*\s*garten|garten(anteil|nutzung)|mietergarten/i],
];
const NO_OUTDOOR = /(kein|ohne)\w*\s+(balkon|loggia|terrasse|freifl)/i;

function detectFeatures(text) {
  const t = String(text || '');
  const outdoorKinds = NO_OUTDOOR.test(t) ? [] : OUTDOOR_PATTERNS.filter(([, re]) => re.test(t)).map(([k]) => k);
  return {
    outdoorKinds,
    // true, false ("ohne Lift") or null: most listings say nothing
    lift: /\b(kein\w*|ohne)\s+(personen)?(lift|aufzug)|(lift|aufzug)\s*:\s*nein/i.test(t) ? false : /(lift|aufzug)\b|\bliftstock/i.test(t) ? true : null,
    modern: /(erstbezug|neubau|neuwertig|(?<!un|nicht )(saniert|renoviert)|niedrigenergie|passivhaus|fu(ss|ß)bodenheizung)/i.test(t),
    mietkauf: /miet\s*-?\s*kauf|kaufoption|eigentumsoption/i.test(t),
    temporary: /befristet/i.test(t) && !/unbefristet/i.test(t),
    commission: /provisionsfrei|keine\s+provision/i.test(t) ? false : /provision/i.test(t) ? true : null,
  };
}

// "Pfarrplatz 11", "Hittmairstraße 5a", "Obere Donaulände 7", "Leonfeldner Str. 12" in a title or text
const STREET_RE = /\b((?:(?:Obere|Untere|Linke|Rechte|Neue|Alte|Kleine|Große)\s+)?[A-ZÄÖÜ][a-zäöüß\-]+(?:straße|strasse|str\.|gasse|platz|weg|ring|lände|allee|zeile|promenade|graben|hof|berg|kai|steig)|[A-ZÄÖÜ][a-zäöüß]+er\s+(?:Straße|Str\.))\s+(\d{1,3}[a-z]?)\b/;

// Linz districts to postcodes, for sources that give "Linz-Ebelsberg" instead of a postcode
const DISTRICT_PLZ = [
  [/ebelsberg|pichling|kleinm(ü|ue)nchen|solar\s*city|auwiesen/i, '4030'],
  [/urfahr|magdalena|dornach|auhof|p(ö|oe)stlingberg|auberg|katzbach|elmberg|pleschinger/i, '4040'],
];
// advertiser names of non-profit housing providers on the portals
const NON_PROFIT = /gemeinn(ü|ue)tzig|genossenschaft|\b(GWG|WAG|WSG|LAWOG|BRW|EBS|GIWOG)\b|neue heimat|lebensr(ä|ae)ume|baureform|wohnungsanlagen|(ö|oe)\.?\s*wohnbau|familie.*wohn|heimst(ä|ae)tte|siedlungsgenossenschaft/i;
const NOT_A_FLAT = /(stellpl|parkpl|garagenpl|tiefgaragen-?stell|b(ü|ue)ro\b|gesch(ä|ae)ft|lager|werkstatt|lokal\b)/i;

// ---- normalized listing ----
// Every parser returns objects of this shape (missing values null). Prices are EUR per month, area in m².
function listing(fields) {
  const l = {
    source: null, id: null, title: null, url: null, provider: null, kind: null, // kind: 'gemeinnuetzig' | 'privat'
    street: null, plz: null, city: null, district: null, lat: null, lon: null,
    areaM2: null, rooms: null, rentTotal: null, rentNet: null, operatingCosts: null, rentWarm: null, rentEstimated: false,
    ownFunds: null, deposit: null, commission: null, outdoorKinds: null, lift: null, modern: null, mietkauf: null,
    temporary: null, floor: null, availableFrom: null, image: null, published: null, text: '',
    indexOnly: false, // the source lists only address and link (no price, no size): kept, shown with '?'
    ...fields,
  };
  const feats = detectFeatures([l.title, l.text].join(' '));
  if (!Array.isArray(l.outdoorKinds) || l.outdoorKinds.length === 0) l.outdoorKinds = feats.outdoorKinds.length ? feats.outdoorKinds : l.outdoorKinds;
  for (const k of ['lift', 'modern', 'mietkauf', 'temporary', 'commission']) {
    if (l[k] === null || l[k] === undefined) l[k] = feats[k];
  }
  if (!l.kind && NON_PROFIT.test(l.provider || '')) l.kind = 'gemeinnuetzig';
  if (l.rentTotal === null && l.rentNet !== null && l.operatingCosts !== null) l.rentTotal = l.rentNet + l.operatingCosts;
  if (!l.street) {
    const m = [l.title, l.text].join(' ').match(STREET_RE);
    if (m) { l.street = `${m[1]} ${m[2]}`; l.streetFromText = true; }
  }
  if (typeof l.plz === 'string') l.plz = l.plz.replace(/\D/g, '').slice(0, 4) || null;
  if (l.plz === null) {
    const m = [l.street, l.title, l.district, l.text].join(' ').match(/\b(40[2-4]0)\b/);
    if (m) l.plz = m[1];
  }
  if (l.plz === null) {
    const d = DISTRICT_PLZ.find(([re]) => re.test([l.city, l.district, l.title].join(' ')));
    if (d) l.plz = d[1];
  }
  l.notAFlat = NOT_A_FLAT.test(l.title || '') && !/wohnung|zimmer/i.test(l.title || '');
  if (l.lat !== null) l.lat = parseNumber(l.lat);
  if (l.lon !== null) l.lon = parseNumber(l.lon);
  if (!(l.lat > 47 && l.lat < 49.5 && l.lon > 12 && l.lon < 16)) { l.lat = null; l.lon = null; }
  return l;
}

// ---- source parsers ----
// Each gets (body: string, request, ctx) and returns an array of listing(). They throw when the page no longer has the
// expected shape, so a changed site is reported in the digest instead of silently returning nothing.

function expect(cond, message) {
  if (!cond) throw new Error(message);
}

const PARSERS = {};

// willhaben: Next.js page, listings in <script id="__NEXT_DATA__">. PRICE is the Gesamtmiete incl. USt (no heating).
PARSERS.willhaben = (html) => {
  const m = html.match(/<script id="__NEXT_DATA__" type="application\/json">([\s\S]*?)<\/script>/);
  expect(m, 'no __NEXT_DATA__');
  const sr = JSON.parse(m[1]).props.pageProps.searchResult;
  expect(sr && sr.advertSummaryList && Array.isArray(sr.advertSummaryList.advertSummary), 'no searchResult.advertSummaryList');
  return sr.advertSummaryList.advertSummary.filter((a) => a.adTypeId !== 16).map((a) => { // 16: new-build project, "ab" price only
    const at = {};
    for (const x of (a.attributes && a.attributes.attribute) || []) at[x.name] = x.values || [];
    const g = (k) => (at[k] || [])[0];
    const [lat, lon] = String(g('COORDINATES') || '').split(',');
    return listing({
      id: String(a.id), title: decodeEntities(g('HEADING')),
      url: g('SEO_URL') ? 'https://www.willhaben.at/iad/' + String(g('SEO_URL')).replace(/^\//, '') : null,
      kind: g('ISPRIVATE') === '1' ? 'privat' : null,
      plz: g('POSTCODE') || null, city: g('LOCATION') || null, lat: lat || null, lon: lon || null,
      areaM2: parseNumber(g('ESTATE_SIZE/LIVING_AREA') || g('ESTATE_SIZE')), rooms: parseNumber(g('NUMBER_OF_ROOMS')),
      rentTotal: parseNumber(g('PRICE')), outdoorKinds: (at.FREE_AREA_TYPE_NAME || []).map((k) => (/dachterr/i.test(k) ? 'Terrasse' : k)),
      floor: g('FLOOR') || null, image: g('MMO') || null, published: g('PUBLISHED_String') || null,
      text: [g('BODY_DYN'), g('PROPERTY_TYPE')].filter(Boolean).join(' '),
    });
  });
};

// ImmoScout24: internal GraphQL API (POST JSON). primaryPrice is the Gesamtbelastung incl. heating.
const IMMOSCOUT_BADGES = { BALCONY: 'Balkon', LOGGIA: 'Loggia', TERRACE: 'Terrasse', GARDEN: 'Garten' };
PARSERS.immoscout = (body) => {
  const d = JSON.parse(body);
  expect(!d.errors, 'GraphQL error: ' + JSON.stringify(d.errors || '').slice(0, 100));
  const hits = d && d.data && d.data.findPropertiesByParams && d.data.findPropertiesByParams.hits;
  expect(Array.isArray(hits), 'no data.findPropertiesByParams.hits');
  return hits.filter((h) => !(h.meta && h.meta.hasChildren)).map((h) => { // hasChildren: project parent, not one flat
    const badges = (h.typedBadges || []).map((b) => b && b.details && b.details.value).filter(Boolean);
    const addr = String(h.addressString || '');
    const street = addr.includes(',') ? addr.split(',')[0].trim() : null;
    const loc = h.location || {};
    const fuzzy = loc.type === 'CIRCLE' && loc.radius > 150; // hidden address: the point is only roughly right
    return listing({
      id: String(h.exposeId), title: h.headline ? decodeEntities(h.headline) : null, url: (h.links && h.links.absoluteURL) || `https://www.immobilienscout24.at/expose/${h.exposeId}`,
      provider: (h.realtorContact && h.realtorContact.company) || null,
      kind: h.isPrivate ? 'privat' : badges.includes('COOPERATIVE_HOUSING') || badges.includes('SOCIAL_HOUSING') || h.isSocialHousing ? 'gemeinnuetzig' : null,
      street, plz: (addr.match(/\b(\d{4})\b/) || [])[1] || null, city: (addr.match(/\d{4}\s+(.+)$/) || [])[1] || null,
      lat: loc.lat !== undefined ? loc.lat : null, lon: loc.lon !== undefined ? loc.lon : null, locationFuzzy: fuzzy,
      areaM2: parseNumber(h.primaryArea), rooms: parseNumber(h.numberOfRooms), rentWarm: parseNumber(h.primaryPrice),
      outdoorKinds: badges.map((b) => IMMOSCOUT_BADGES[b]).filter(Boolean),
      temporary: badges.includes('TEMPORARY_RESIDENCE') || null,
      image: (h.primaryPictureImageProps && h.primaryPictureImageProps.src) || null, published: h.dateCreated || null,
    });
  });
};

// derStandard Immobilien: Next.js App Router, listings inside the RSC flight data (self.__next_f.push([1, "..."])).
// costs.main is incl. heating; TOTAL_RENT.gross is the Gesamtmiete. Image URLs need the signed form from the HTML.
const DERSTANDARD_AMENITIES = { BALCONY: 'Balkon', LOGGIA: 'Loggia', TERRACE: 'Terrasse', GARDEN: 'Garten' };
PARSERS.derstandard = (html) => {
  let flight = '';
  let pos = 0;
  const OPEN = 'self.__next_f.push(';
  const CLOSE = ')</script>';
  while ((pos = html.indexOf(OPEN, pos)) !== -1) {
    const start = pos + OPEN.length;
    const end = html.indexOf(CLOSE, start);
    if (end === -1) break;
    try {
      const arr = JSON.parse(html.slice(start, end));
      if (arr[0] === 1 && typeof arr[1] === 'string') flight += arr[1];
    } catch {
      // not a flight chunk
    }
    pos = end;
  }
  let block = null;
  const walk = (o, depth) => {
    if (block || !o || typeof o !== 'object' || depth > 60) return;
    if (o.properties && Array.isArray(o.properties.entries)) { block = o.properties; return; }
    for (const v of Array.isArray(o) ? o : Object.values(o)) walk(v, depth + 1);
  };
  for (const line of flight.split('\n')) {
    if (!line.includes('"entries"')) continue;
    try { walk(JSON.parse(line.slice(line.indexOf(':') + 1)), 0); } catch { /* other row */ }
  }
  expect(block, 'no properties.entries in the flight data');
  const title = (html.match(/<title>([^<]*)<\/title>/) || [])[1] || '';
  expect(/linz/i.test(title), 'search did not resolve to Linz (title: ' + clip(title, 60) + ')');
  return block.entries.map((e) => {
    const p = e.property || {};
    const area = {};
    const cost = {};
    for (const d of (p.areas && p.areas.details) || []) area[d.kind] = d.value;
    for (const d of (p.costs && p.costs.details) || []) cost[d.kind] = d;
    const main = p.areas && p.areas.main;
    const amen = p.amenities || [];
    const imgPath = e.media && e.media.images && e.media.images[0] && e.media.images[0].path;
    let image = null;
    if (imgPath) {
      // several signed variants per image (avif, webp, jpg, sizes); take the 335x223 jpg
      const prefix = 'https://i.prod.mp-dst.onyx60.com/plain/' + imgPath + '/~/';
      for (let k = html.indexOf(prefix); k !== -1 && !image; k = html.indexOf(prefix, k + 1)) {
        const s = html.slice(k, k + 800).match(/^[^" ,\\]+?format:jpg\/background:ffffff\/rs:fill:335:223:1/);
        if (s) image = s[0];
      }
    }
    const loc = p.location || {};
    const outdoor = amen.map((a) => DERSTANDARD_AMENITIES[a]).filter(Boolean);
    if (area.BALCONY_COUNT > 0 && !outdoor.includes('Balkon')) outdoor.push('Balkon');
    if (area.LOGGIA_COUNT > 0 && !outdoor.includes('Loggia')) outdoor.push('Loggia');
    if (area.TERRACE_COUNT > 0 && !outdoor.includes('Terrasse')) outdoor.push('Terrasse');
    const deposit = cost.DEPOSIT ? (typeof cost.DEPOSIT.net === 'number' ? cost.DEPOSIT.net : parseNumber(cost.DEPOSIT.text)) : null;
    const total = cost.TOTAL_RENT && typeof cost.TOTAL_RENT.gross === 'number' ? cost.TOTAL_RENT.gross : null;
    return listing({
      id: String(e.id), title: e.title || null, url: `https://immobilien.derstandard.at/detail/${e.id}`,
      provider: (e.advertiser && e.advertiser.company && e.advertiser.company.name) || null,
      street: loc.street && /\d/.test(loc.street) ? loc.street : null, district: loc.street && !/\d/.test(loc.street) ? loc.street : null,
      plz: loc.zipCode || null, city: loc.city || null,
      areaM2: parseNumber(area.LIVING_SPACE !== undefined ? area.LIVING_SPACE : main && main.value), rooms: parseNumber(area.ROOM_COUNT),
      rentTotal: total, rentWarm: total === null && p.costs && p.costs.main ? parseNumber(p.costs.main.value) : null,
      rentNet: cost.SUM_OF_RENT && typeof cost.SUM_OF_RENT.net === 'number' ? cost.SUM_OF_RENT.net : null,
      operatingCosts: cost.OPERATING_COSTS && typeof cost.OPERATING_COSTS.net === 'number' ? cost.OPERATING_COSTS.net : null,
      deposit, commission: amen.includes('NO_COMMISSION_FEE') ? false : cost.REALTOR_COMMISSION ? !/abgeber|provisionsfrei|keine/i.test(cost.REALTOR_COMMISSION.text || '') : null,
      outdoorKinds: outdoor, lift: amen.includes('ELEVATOR') || null,
      temporary: e.availability && e.availability.shortTermInYears ? true : null,
      availableFrom: (e.availability && e.availability.availabilityText) || null,
      image, published: (e.metaData && e.metaData.publishedAt) || null,
    });
  });
};

// ---- non-profit providers (Genossenschaften); verified with curl on 2026-12-19 ----

const m1 = (text, re) => { const m = String(text).match(re); return m ? m[1] : null; };
const plzOf = (text) => m1(text, /\b(4\d{3})\b/);

// GWG Linz (city-owned): WordPress WP-ImmoMakler list, one page. Price is the Gesamtmiete without energy costs.
PARSERS.gwg = (html) => {
  expect(/property filterergebnis|Keine Immobilien/i.test(html), 'no GWG result list');
  const cards = html.match(/<article class="[^"]*property filterergebnis[\s\S]*?<\/article>/g) || [];
  return cards.map((c) => {
    const address = stripTags(m1(c, /<\/h3>\s*<div[^>]*>([\s\S]*?)<\/div>/) || '');
    const title = stripTags(m1(c, /<h3[^>]*>([\s\S]*?)<\/h3>/) || '');
    // rooms, floor and availability are commented out in the card, but still in the HTML
    return listing({
      id: m1(c, /name="in_cart" value="([^"]+)"/) || m1(c, /href="([^"]+)"/), title, provider: 'GWG', kind: 'gemeinnuetzig',
      url: m1(c, /<a href="(https:\/\/www\.gwg-linz\.at\/immobilien\/[^"]+)"/),
      street: address.split(',')[0].replace(/\s+\d+\/\d+$/, '').trim() || null, plz: plzOf(address), city: m1(address, /\d{4}\s+([^,]+)/),
      lat: m1(c, /data-lat="([\d.]+)"/), lon: m1(c, /data-lon="([\d.]+)"/),
      areaM2: parseNumber(m1(c, /Wohnfl(?:ä|&auml;)che:\s*([\d.,]+)/)), rooms: parseNumber(m1(c, /Zimmer:\s*(\d+)/)),
      rentTotal: parseNumber(m1(c, /Gesamtmiete:?\s*(?:€|&euro;)?\s*([\d.,]+)/)),
      floor: m1(c, /Stockwerk:\s*(\d+)/), availableFrom: m1(c, /verfügbar:\s*([^<]+?)\s*<\/span>/),
      lift: /ohne lift/i.test(title) ? false : null, mietkauf: /mietkauf|kaufoption/i.test(title) || null,
      image: m1(c, /<img[^>]+src="([^"]+)"/), text: title,
    });
  });
};

// WAG (and EBS, same system): TYPO3 list of Justimmo objects, all on one page. The card price includes heating and
// hot water, so it is treated like a rent incl. heating.
PARSERS.wag = (html) => {
  expect(/Immobilien entsprechend|immobiliensuche/i.test(html), 'no WAG result list');
  const re = /<a href="\s*(https:\/\/[^"\s]+\/immobiliensuche\/detail\/(\d+))\s*" class="card[^"]*">([\s\S]*?)<\/a>/g;
  const out = [];
  for (const [, url, id, c] of html.matchAll(re)) {
    const tags = [...c.matchAll(/<span class="badge">([^<]+)/g)].map((x) => x[1].trim());
    if (tags.length && !tags.includes('Wohnung')) continue; // parking, shops
    const title = stripTags(m1(c, /card-title">([\s\S]*?)<\/h3>/) || '');
    const foot = stripTags(m1(c, /card-footer">\s*<p class="text-sm">([\s\S]*?)<\/p>/) || '');
    const srcset = m1(c, /data-srcset="\s*([^"\s]+)/);
    out.push(listing({
      id, url, title, provider: 'WAG', kind: 'gemeinnuetzig', plz: plzOf(foot), city: m1(foot, /\d{4}\s+([^,]+)/),
      rooms: parseNumber(m1(foot, /(\d+(?:,\d)?)\s*Zimmer/)), areaM2: parseNumber(m1(c, /Fläche<\/span>\s*<br>\s*<strong>(?:ca\.\s*)?([\d.,]+)/)),
      rentWarm: parseNumber(m1(c, /Miete<\/span>\s*<br>\s*<strong>€\s*([\d.,]+)/)), image: srcset,
      mietkauf: /kaufoption|mietkauf/i.test(title) || null, temporary: /mitarbeiterwohnung|möbliert/i.test(title) || null, text: title,
    }));
  }
  return out;
};

// Neue Heimat OÖ: objects as inline JS (arTrans["key"] = "value"; ... arObjekte.push(arTrans);). monatlich is without
// heating; eigenmittel is the one-off Finanzierungsbeitrag.
PARSERS.neueheimat = (html) => {
  const blocks = html.split('var arTrans = new Array();').slice(1);
  expect(blocks.length > 0 || /arObjekte/.test(html), 'no arTrans objects');
  return blocks.map((b) => {
    const o = {};
    for (const [, k, v] of b.split('arObjekte.push')[0].matchAll(/arTrans\["(\w+)"\]\s*=\s*"?([\s\S]*?)"?;\s*$/gm)) o[k] = decodeEntities(v);
    return listing({
      id: String(o.uid), title: `${o.adresse || ''}, ${o.plz || ''} ${o.ort || ''}`.trim(), provider: 'Neue Heimat OÖ', kind: 'gemeinnuetzig',
      url: o.url ? absUrl(o.url, 'https://www.neue-heimat-ooe.at/') : null,
      street: o.adresse ? o.adresse.replace(/\/\s*\d+\s*$/, '').trim() : null, plz: o.plz || null, city: o.ort || null,
      areaM2: parseNumber(o.mm2nw), rooms: parseNumber(o.topzim), rentTotal: parseNumber(o.monatlich), ownFunds: parseNumber(o.eigenmittel),
      image: o.desktop ? absUrl(o.desktop, 'https://www.neue-heimat-ooe.at/') : null,
    });
  });
};

// WSG: WordPress list, 16 cards a page (art[]=miete). The card title is "Ort, Straße"; the price includes BK.
// Known site bug: area "7.776 m²" means 77.76.
PARSERS.wsg = (html) => {
  expect(/wsg-listing-card|keine/i.test(html), 'no WSG result list');
  const cards = html.match(/<article class="wsg-listing-card">[\s\S]*?<\/article>/g) || [];
  return cards.map((c) => {
    const url = m1(c, /card__title"><a href="([^"]+)"/);
    const title = stripTags(m1(c, /card__title"><a[^>]*>([\s\S]*?)<\/a>/) || '');
    const facts = [...(m1(c, /card__facts">([\s\S]*?)<\/p>/) || '').matchAll(/<span>([\s\S]*?)<\/span>/g)].map((x) => decodeEntities(x[1]));
    let area = parseNumber((facts.find((f) => /m²/.test(f)) || '').replace(/\s/g, ''));
    if (area > 500) area = area / 100;
    const [place, street] = title.split(/,\s*/);
    return listing({
      id: url ? url.replace(/\/$/, '').split('/').pop() : null, url, title, provider: 'WSG', kind: 'gemeinnuetzig',
      street: street || null, city: place || null, district: place || null,
      rooms: parseNumber(facts.find((f) => /\bZ\b/.test(f))), areaM2: area, rentTotal: parseNumber(m1(c, /card__price"><b>([\d.,]+)/)),
      image: m1(c, /wsg-listing-card__slide" src="([^"]+)"/), text: m1(c, /<span class="wsg-tag">([^<]+)/) || '',
    });
  }).filter((l) => /^linz\b/i.test(l.city || '')); // "Altenberg bei Linz" is not Linz
};

// LAWOG and Familie: same CMS, all free flats as GeoJSON points (pointData=[...]) with "Straße Nr-Top, PLZ Ort".
// Only an index: no price or size, so they are posted as "Details auf der Website".
function parsePointData(html, base, provider) {
  const start = html.indexOf('pointData=');
  expect(start !== -1, 'no pointData');
  let depth = 0;
  let end = -1;
  const from = html.indexOf('[', start);
  for (let i = from; i < html.length; i++) {
    if (html[i] === '[') depth++;
    else if (html[i] === ']' && --depth === 0) { end = i + 1; break; }
  }
  expect(end > from, 'pointData not closed');
  return JSON.parse(html.slice(from, end)).map((f) => {
    const name = decodeEntities((f.properties && f.properties.name) || '');
    const [street, place] = name.split(/,\s*/);
    const c = (f.geometry && f.geometry.coordinates) || [];
    return listing({
      id: String(f.properties.id), title: name, provider, kind: 'gemeinnuetzig', url: `${base}/de/wohnungen/immobilie--${f.properties.id}/`,
      street: street ? street.replace(/-\d+$/, '') : null, plz: plzOf(place || ''), city: m1(place || '', /\d{4}\s+(.+)$/),
      lat: c[1], lon: c[0], indexOnly: true,
    });
  });
}
PARSERS.lawog = (html) => parsePointData(html, 'https://www.lawog.at', 'LAWOG');
PARSERS.familie = (html) => parsePointData(html, 'https://www.familie-linz.at', 'Familie');

// Baureform-Wohnstätte: WordPress REST index of rentals in Linz (property_city=171, property_action_category=59).
// Only title and link; parking is dropped by its category.
PARSERS.brw = (body) => {
  const d = JSON.parse(body);
  expect(Array.isArray(d), 'BRW answer is not a list');
  return d.filter((p) => !(p.class_list || []).some((c) => /property_category-(parkplatz|garage|tiefgarage|geschaeft|buero|lager)/.test(c)))
    .map((p) => listing({
      id: String(p.id), title: decodeEntities((p.title && p.title.rendered) || ''), url: p.link || null, provider: 'BRW', kind: 'gemeinnuetzig',
      city: 'Linz', district: ((p.class_list || []).find((c) => c.startsWith('property_area-')) || '').replace('property_area-', '') || null,
      indexOnly: true, published: p.modified || null,
    }));
};

// ---- geocoding (Nominatim) ----

const addressKey = (l) => fold([l.street, l.plz, l.city || 'Linz'].filter(Boolean).join(', '));
const needsGeocode = (l) => l.lat === null && l.street && /\d/.test(l.street);

function geocodeRequests(listings, cfg, cache) {
  if (!cfg.geocode.enabled) return [];
  const seen = new Set();
  const out = [];
  for (const l of listings) {
    if (!needsGeocode(l)) continue;
    const key = addressKey(l);
    if (seen.has(key) || (cache && cache[key])) continue;
    seen.add(key);
    const q = [l.street, [l.plz, l.city || 'Linz'].filter(Boolean).join(' '), 'Austria'].join(', ');
    out.push({
      source: 'geocode', key, label: 'geocode',
      url: `${cfg.geocode.url}?format=jsonv2&limit=1&countrycodes=at&q=${encodeURIComponent(q)}`,
      headers: { 'User-Agent': cfg.userAgent, Accept: 'application/json' },
    });
    if (out.length >= cfg.geocode.maxPerRun) break;
  }
  return out;
}

function applyGeocodes(listings, geoRequests, geoResponses, cache, now) {
  geoRequests.forEach((r, i) => {
    const res = geoResponses[i];
    if (!res || res.statusCode !== 200) return;
    try {
      const d = JSON.parse(res.body);
      if (Array.isArray(d)) {
        cache[r.key] = d[0] ? { lat: Number(d[0].lat), lon: Number(d[0].lon), at: now.getTime() } : { none: true, at: now.getTime() };
      }
    } catch {
      // a broken answer is retried by the next run
    }
  });
  for (const l of listings) {
    if (l.lat !== null) continue;
    const hit = cache[addressKey(l)];
    if (hit && !hit.none) { l.lat = hit.lat; l.lon = hit.lon; l.geocoded = true; }
  }
}

function pruneGeocache(cache, now, cfg) {
  const max = cfg.geocode.cacheDays * DAY_MS;
  for (const [k, v] of Object.entries(cache)) if (!v || now.getTime() - (v.at || 0) > max) delete cache[k];
}

// ---- location ----

function zoneOf(l, cfg) {
  if (l.lat === null) {
    const text = fold([l.district, l.street, l.title].join(' '));
    const z = cfg.zones.find((zone) => (zone.keywords || []).some((k) => text.includes(fold(k)))
      || (zone.textPattern && new RegExp(zone.textPattern).test(fold(l.text))));
    return z ? { name: z.name, inside: true, km: null, byKeyword: true } : null;
  }
  let best = null;
  for (const z of cfg.zones) {
    if (z.maxLon !== undefined && l.lon > z.maxLon + 0.002) continue;
    const km = haversineKm(l, z);
    const edge = Math.max(0, km - z.radiusKm);
    // overlapping circles (Innenstadt / Alt-Urfahr): the nearest centre wins
    if (!best || edge < best.edge || (edge === 0 && best.edge === 0 && km < best.km)) best = { name: z.name, inside: km <= z.radiusKm, km, edge };
  }
  return best;
}

function onMainStreet(l, cfg) {
  const s = fold(l.street);
  if (!s) return null;
  return cfg.mainStreets.find((m) => s.startsWith(fold(m)) || s.includes(' ' + fold(m))) || null;
}

// ---- filter and score ----

const isLargeOneRoom = (l, cfg) => l.rooms !== null && l.rooms < cfg.filter.minRooms && l.areaM2 !== null && l.areaM2 >= cfg.filter.oneRoomMinArea;

// Why a listing is dropped; null when it is kept.
function rejectReason(l, cfg) {
  const f = cfg.filter;
  if (l.notAFlat) return 'not a flat';
  if (l.plz && !f.postcodes.includes(l.plz)) return 'postcode ' + l.plz;
  if (!l.plz && l.city && !/linz/i.test(l.city)) return 'city ' + l.city;
  // non-profit flats are rare: one without size or price is kept and posted with "?" instead of dropped
  const lenient = l.kind === 'gemeinnuetzig' && (l.indexOnly || l.areaM2 === null);
  if (l.areaM2 === null && !lenient) return 'no area';
  if (l.areaM2 !== null && (l.areaM2 < f.minArea || l.areaM2 > f.maxArea)) return 'area ' + l.areaM2;
  if (l.rooms !== null && l.rooms < f.minRooms && !isLargeOneRoom(l, cfg)) return 'rooms ' + l.rooms;
  const price = l.rentTotal !== null ? l.rentTotal : l.rentNet;
  if (price === null) return lenient ? null : 'no price';
  if (price > f.maxRent) return 'rent ' + price;
  if (price < f.minRent) return 'rent too low (probably not a monthly rent): ' + price;
  if (l.ownFunds !== null && l.ownFunds > f.maxOwnFunds) return 'own funds ' + l.ownFunds;
  if (f.excludeMietkauf && l.mietkauf) return 'Mietkauf';
  if (f.excludeTemporary && l.temporary) return 'befristet';
  return null;
}

function scoreOf(l, cfg) {
  const s = cfg.score;
  const parts = [];
  const add = (points, why) => { if (points) parts.push([Math.round(points), why]); };
  const price = l.rentTotal !== null ? l.rentTotal : l.rentNet;
  const lin = (x, good, bad) => Math.max(0, Math.min(1, (bad - x) / (bad - good)));

  if (price !== null) add(s.price * lin(price, cfg.filter.targetRent, cfg.filter.maxRent), 'price');
  if (l.areaM2 && price !== null) add(s.pricePerM2 * lin(price / l.areaM2, s.goodPricePerM2, s.badPricePerM2), '€/m²');
  const zone = l.zone;
  if (zone && zone.inside) add(s.zone, 'zone ' + zone.name);
  else if (zone && zone.edge !== undefined && zone.edge <= s.zoneNearKm) add(s.zone / 2, 'near ' + zone.name);
  if (l.outdoorKinds && l.outdoorKinds.length) add(s.outdoor, l.outdoorKinds.join('/'));
  if (l.rooms !== null && (l.rooms >= 2 || isLargeOneRoom(l, cfg))) add(s.rooms, 'rooms');
  if (l.modern) add(s.modern, 'modern');
  if (l.lift) add(s.lift, 'lift');
  if (l.hbfKm !== null && l.hbfKm !== undefined && l.hbfKm <= s.hbfNearKm) add(s.hbf, 'near Hbf');
  if (l.kind === 'gemeinnuetzig') add(s.nonProfit, 'non-profit');
  if (l.mainStreet) add(-s.mainStreetPenalty, 'main street');
  if (l.commission) add(-s.commissionPenalty, 'Provision');
  if (l.temporary) add(-s.temporaryPenalty, 'befristet');
  const total = Math.max(0, Math.min(100, parts.reduce((a, [p]) => a + p, 0)));
  return { score: total, parts };
}

// ---- move-in ----
// Never a guess: what cannot be placed ("nach Vereinbarung", a month without a year, only "2027") stays unknown.

const MONTHS = ['januar|jänner|jaenner|jan', 'februar|feber|feb', 'märz|maerz|mär|mrz', 'april|apr', 'mai', 'juni|jun', 'juli|jul',
  'august|aug', 'september|sept|sep', 'oktober|okt', 'november|nov', 'dezember|dez'];
const MONTH_NAMES = ['Jänner', 'Februar', 'März', 'April', 'Mai', 'Juni', 'Juli', 'August', 'September', 'Oktober', 'November', 'Dezember'];
const SEASONS = { frühjahr: [2, 4], frühling: [2, 4], sommer: [5, 7], herbst: [8, 10] }; // month indexes
const monthIndex = (year, month) => year * 12 + month; // month 0-11
const monthName = (index) => `${MONTH_NAMES[index % 12]} ${Math.floor(index / 12)}`;

const DATE_SOURCE = [
  '\\d{4}-\\d{2}-\\d{2}', // 2026-04-01
  '\\d{1,2}\\.\\s?\\d{1,2}\\.\\s?(?:20)?\\d{2}(?!\\d)', // 15.01.2027, 1.3.27
  `(?:\\d{1,2}\\.\\s*)?(?:${MONTHS.join('|')})\\.?\\s+20\\d{2}`, // 1. März 2027, Dezember 2026
  '(?:q[1-4]|[1-4]\\.\\s*quartal)[\\s/]*20\\d{2}', // Q3 2027, 3. Quartal 2027
  '(?:frühjahr|frühling|sommer|herbst)\\s+20\\d{2}',
  '20\\d{2}',
].join('|');

// -> { start, end } as month indexes, day when known; null when it is no date
function parseMonths(text) {
  const t = String(text).toLowerCase().trim();
  let m = t.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m && (m = t.match(/^(\d{1,2})\.\s?(\d{1,2})\.\s?(\d{2}|\d{4})$/))) m = [m[0], m[3].length === 2 ? '20' + m[3] : m[3], m[2], m[1]];
  if (m) {
    const [year, month, day] = [Number(m[1]), Number(m[2]) - 1, Number(m[3])];
    if (month < 0 || month > 11 || day < 1 || day > 31) return null;
    return { start: monthIndex(year, month), end: monthIndex(year, month), day };
  }
  const year = Number((t.match(/20\d{2}$/) || [])[0]);
  if (!year) return null;
  const rest = t.slice(0, -4).trim();
  if (!rest) return { start: monthIndex(year, 0), end: monthIndex(year, 11) };
  if ((m = rest.match(/^q?([1-4])/)) && /q|quartal/.test(rest)) return { start: monthIndex(year, (m[1] - 1) * 3), end: monthIndex(year, (m[1] - 1) * 3 + 2) };
  if (SEASONS[rest]) return { start: monthIndex(year, SEASONS[rest][0]), end: monthIndex(year, SEASONS[rest][1]) };
  m = rest.match(/^(?:(\d{1,2})\.\s*)?(\D+?)\.?$/);
  const month = m ? MONTHS.findIndex((names) => names.split('|').includes(m[2])) : -1;
  return month === -1 ? null : { start: monthIndex(year, month), end: monthIndex(year, month), day: m[1] ? Number(m[1]) : undefined };
}

const FREE = '(?:verfügbar|frei|beziehbar|bezugsfertig|bezugsbereit|bezug|bezugstermin|einzug|vermietbar|mietbeginn|übergabe|fertigstellung)';
const FILLER = '(?:\\s|:|,|\\(|ist|wird|ab|am|im|zum|mit|ca\\.?|voraussichtlich|erst|frühestens|anfang|mitte|ende)';
const FREE_THEN_DATE = new RegExp(`(?<![a-zäöüß])${FREE}${FILLER}{1,8}(${DATE_SOURCE})`, 'i');
const DATE_THEN_FREE = new RegExp(`(?<![a-zäöüß])ab\\s+(?:dem\\s+)?(${DATE_SOURCE})\\s+(?:wieder\\s+|bezugs)?(?:${FREE}|fertig|zu\\s+(?:vermieten|beziehen|mieten))`, 'i');
const AT_ONCE = /(?<![a-zäöüß])(?<!nicht )(?<!nicht ab )(?:ab\s+sofort|sofort\s+(?:verfügbar|frei|beziehbar|bezugsfertig|bezug))/i;

// What a listing says about its availability: the field of the source (availableFrom), else title and text.
// -> { now: true } | { start, end, day } | { text } (said something without a usable date) | null (says nothing)
function availabilityOf(l, current) {
  const field = clip(l.availableFrom, 60);
  if (field) {
    if (/^(?:ab\s+)?sofort\b/i.test(field)) return { now: true };
    const m = field.match(new RegExp(`(${DATE_SOURCE})`, 'i'));
    return (m && parseMonths(m[1])) || { text: field };
  }
  const text = [l.title, l.text].filter(Boolean).join(' . ');
  const m = text.match(FREE_THEN_DATE) || text.match(DATE_THEN_FREE);
  const date = m && parseMonths(m[1]);
  // "Fertigstellung 2014" is the age of the house; only a completion still to come is a move-in date
  if (date && !(/^fertigstellung/i.test(m[0]) && date.end < current)) return date;
  return AT_ONCE.test(text) ? { now: true } : null;
}

const MOVE_IN = {
  near: { icon: '🎯', label: 'nah dran' },
  early: { icon: '⏪', label: 'früher frei' },
  now: { icon: '⚡', label: 'sofort frei' },
  late: { icon: '⏩', label: 'später frei' },
  unknown: { icon: '❔', label: 'unbekannt' },
};

const targetMonth = (cfg) => { const [y, m] = cfg.moveIn.target.split('-').map(Number); return monthIndex(y, m - 1); };
const monthsText = (n) => `${n} ${n === 1 ? 'Monat' : 'Monate'}`;

// kind: key of MOVE_IN; text: shown on the flat
function moveInOf(l, cfg, now) {
  const target = targetMonth(cfg);
  const today = now.toLocaleDateString('sv-SE', { timeZone: cfg.timezone }).split('-').map(Number);
  const current = monthIndex(today[0], today[1] - 1);
  const a = availabilityOf(l, current);
  const wait = (from) => `${monthsText(target - from)} vor ${monthName(target)}`;
  if (!a) return { kind: 'unknown', text: 'unbekannt' };
  if (a.text) return { kind: 'unknown', text: `${a.text} (kein genaues Datum)` };
  const past = !a.now && (a.end < current || (a.end === current && a.day !== undefined && a.day <= today[2]));
  if (a.now || past) return { kind: 'now', text: target > current ? `sofort · ${wait(current)}` : 'sofort' };
  const first = target - cfg.moveIn.monthsBefore;
  const last = target + cfg.moveIn.monthsAfter;
  const when = a.day ? `${a.day}. ${monthName(a.start)}` : a.start === a.end ? monthName(a.start) : a.end - a.start === 11 ? String(Math.floor(a.start / 12)) : `${monthName(a.start)} bis ${monthName(a.end)}`;
  if (a.start >= first && a.end <= last) return { kind: 'near', text: `${when} · passt zu ${monthName(target)}` };
  if (a.end < first) return { kind: 'early', text: `${when} · ${wait(a.end)}` };
  if (a.start > last) return { kind: 'late', text: `${when} · ${monthsText(a.start - target)} nach ${monthName(target)}` };
  return { kind: 'unknown', text: `${when} (kein genaues Datum)` };
}

// ---- criteria and colour ----

const rentOf = (l) => (l.rentTotal !== null ? l.rentTotal : l.rentNet);
const perM2Of = (l) => (rentOf(l) !== null && l.areaM2 ? Math.round((100 * rentOf(l)) / l.areaM2) / 100 : null);
const num = (n) => String(n).replace('.', ',');

// What the flat should offer. test() gives true (met), false (missing) or null (the listing does not say).
// Only the net rent is known: the Gesamtmiete is higher, so a limit can be broken but not confirmed.
const CRITERIA = [
  { name: (cfg) => `Gesamtmiete bis ${cfg.filter.targetRent} €`, test: (l, cfg) => atMost(rentOf(l), cfg.filter.targetRent, l) },
  { name: (cfg) => `bis ${num(cfg.criteria.maxPricePerM2)} €/m²`, test: (l, cfg) => atMost(perM2Of(l), cfg.criteria.maxPricePerM2, l) },
  { name: (cfg) => `Wunschlage (höchstens ${num(cfg.score.zoneNearKm)} km daneben)`, short: 'Wunschlage', test: (l, cfg) => inWantedArea(l, cfg) },
  { name: (cfg) => `${cfg.filter.minArea}-${cfg.filter.maxArea} m²`, test: (l, cfg) => (l.areaM2 === null ? null : l.areaM2 >= cfg.filter.minArea && l.areaM2 <= cfg.filter.maxArea) },
  { name: (cfg) => `ab ${cfg.filter.minRooms} Zimmern (oder 1 Zimmer ab ${cfg.filter.oneRoomMinArea} m²)`, short: 'Zimmer', test: (l, cfg) => (l.rooms === null ? null : l.rooms >= cfg.filter.minRooms || isLargeOneRoom(l, cfg)) },
  { name: () => 'modern oder saniert', test: (l) => (l.modern ? true : null) }, // listings never say "not modern"
  // Most listings do not mention a lift at all. Unknown is named on the flat, but green stays possible.
  { name: () => 'Lift (außer im Erdgeschoss)', short: 'Lift', unknownIsFine: true, test: (l) => (isGroundFloor(l) ? true : l.lift) },
];
const isGroundFloor = (l) => /^(0|eg|erdgescho(ss|ß)|parterre)\b/i.test(String(l.floor === null ? '' : l.floor).trim());
const atMost = (value, limit, l) => (value === null ? null : value > limit ? false : l.rentTotal !== null ? true : null);
const inWantedArea = (l, cfg) => {
  if (!l.zone) return null; // no coordinates and no known district
  return l.zone.inside || (l.zone.edge !== undefined && l.zone.edge <= cfg.score.zoneNearKm);
};

const LEVELS = ['green', 'yellow', 'red'];
const GROUPS = {
  green: { icon: '🟢', label: () => 'Alles erfüllt' },
  yellow: { icon: '🟡', label: (cfg) => `1-${cfg.criteria.redFrom - 1} fehlen oder unbekannt` },
  red: { icon: '🔴', label: (cfg) => `${cfg.criteria.redFrom} oder mehr fehlen` },
};

// green: everything met; red: at least redFrom criteria missing; yellow: the rest. Something unknown prevents green
// (except the lift), but is not counted as missing, so it never makes a flat red.
function rate(l, cfg) {
  const results = CRITERIA.map((c) => ({ name: c.short || c.name(cfg), result: c.test(l, cfg), unknownIsFine: c.unknownIsFine }));
  const missing = results.filter((r) => r.result === false).map((r) => r.name);
  const unknown = results.filter((r) => r.result === null).map((r) => r.name);
  const level = missing.length >= cfg.criteria.redFrom ? 'red' : missing.length || results.some((r) => r.result === null && !r.unknownIsFine) ? 'yellow' : 'green';
  return { level, missing, unknown };
}

// Order inside a colour: €/m² (0-100 points between badPricePerM2 and goodPricePerM2) and the fit score in equal parts,
// plus a fixed share for a move-in close to the target month. Everything else about the move-in changes nothing.
function rankOf(l, cfg) {
  const perM2 = perM2Of(l);
  if (perM2 === null) return null;
  const { goodPricePerM2: good, badPricePerM2: bad } = cfg.score;
  const fit = (100 * Math.max(0, Math.min(1, (bad - perM2) / (bad - good))) + l.score) / 2;
  const { weight } = cfg.moveIn;
  return Math.round((1 - weight) * fit + (l.moveIn.kind === 'near' ? 100 * weight : 0));
}

// green, yellow, red; then the best rank; without a price or size last in the colour; then the cheaper €/m²
function compareListings(a, b) {
  return LEVELS.indexOf(a.rating.level) - LEVELS.indexOf(b.rating.level)
    || (a.rank === null) - (b.rank === null)
    || b.rank - a.rank
    || (b.moveIn.kind === 'near') - (a.moveIn.kind === 'near')
    || perM2Of(a) - perM2Of(b)
    || b.score - a.score;
}

function enrich(l, cfg, now = new Date()) {
  const onPoint = (p) => Math.abs(l.lat - p.lat) < 0.0001 && Math.abs(l.lon - p.lon) < 0.0001;
  if (l.lat !== null && cfg.postcodePoints.some(onPoint)) { l.lat = null; l.lon = null; }
  l.zone = zoneOf(l, cfg);
  l.hbfKm = l.lat !== null ? haversineKm(l, cfg.hbf) : null;
  l.mainStreet = onMainStreet(l, cfg);
  const { score, parts } = scoreOf(l, cfg);
  l.score = score;
  l.scoreParts = parts;
  l.rating = rate(l, cfg);
  l.moveIn = moveInOf(l, cfg, now);
  l.rank = rankOf(l, cfg);
  return l;
}

// keys a listing is known by: per source id, and a fingerprint to spot the same flat on two portals
const keyOf = (l) => `${l.source}:${l.id}`;
// Portals differ in street (willhaben hides it) and price (some incl. heating), so the fingerprint is postcode + exact
// area + rooms. A round area (50 m²) is too common for that: then the exact Gesamtmiete must match too.
// willhaben rounds the area, but its PRICE is the exact Gesamtmiete, like derStandard's TOTAL_RENT: a rent with cents
// is a second fingerprint.
function fingerprintsOf(l) {
  const out = [];
  if (l.areaM2) {
    const base = `fp:${l.plz || ''}:${l.areaM2.toFixed(2)}`; // rooms differ between portals (2 vs 2.5)
    if (!Number.isInteger(l.areaM2)) out.push(base);
    else if (l.rentTotal !== null && !l.rentEstimated) out.push(`${base}:${l.rentTotal.toFixed(2)}`);
  }
  if (l.rentTotal !== null && !l.rentEstimated && !Number.isInteger(l.rentTotal)) out.push(`fpr:${l.plz || ''}:${l.rentTotal.toFixed(2)}`);
  return out;
}

function pruneSeen(seen, now, cfg) {
  const max = cfg.retentionDays * DAY_MS;
  for (const [k, t] of Object.entries(seen)) if (now.getTime() - t > max) delete seen[k];
  const keys = Object.keys(seen);
  if (keys.length > cfg.maxSeen) keys.sort((a, b) => seen[a] - seen[b]).slice(0, keys.length - cfg.maxSeen).forEach((k) => delete seen[k]);
}

// ---- requests ----

function buildRequests(cfg) {
  const out = [];
  for (const src of cfg.sources) {
    if (src.enabled === false) continue;
    for (const url of [].concat(src.url)) {
      out.push({
        source: src.id, label: src.label, url, method: src.method || 'GET',
        headers: { 'User-Agent': src.userAgent || cfg.browserUserAgent, 'Accept-Language': 'de-AT,de;q=0.9', Accept: src.accept || 'text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8', ...(src.headers || {}) },
        body: src.body, bodyContentType: src.bodyContentType,
      });
    }
  }
  return out;
}

// parse every response, group warnings and per-source stats
function collect(requests, responses, cfg) {
  const listings = [];
  const sources = {};
  const warnings = [];
  requests.forEach((r, i) => {
    const res = responses[i] || {};
    const st = sources[r.source] || (sources[r.source] = { label: r.label, ok: 0, failed: 0, found: 0, error: null });
    const status = res.statusCode;
    // only 200: a bot challenge answers 202 with an empty page (derStandard's AWS WAF does that to non-browsers)
    if (res.error || status !== 200) {
      st.failed++;
      const waf = res.headers && (res.headers['x-amzn-waf-action'] || res.headers['cf-mitigated']);
      st.error = res.error ? clip(res.error.message || res.error, 120) : `HTTP ${status}${waf ? ' (bot challenge)' : ''}`;
      warnings.push(`${r.label}: ${st.error}`);
      return;
    }
    try {
      const parsed = PARSERS[r.source](String(res.body || ''), r, { cfg });
      st.ok++;
      st.found += parsed.length;
      for (const l of parsed) {
        if (!l.id) continue;
        // only the rent incl. heating is known (ImmoScout, part of derStandard): estimate the Gesamtmiete without it
        if (l.rentTotal === null && l.rentWarm !== null) {
          l.rentTotal = Math.round(l.rentWarm - (l.areaM2 || 0) * cfg.filter.heatingPerM2);
          l.rentEstimated = true;
        }
        l.source = r.source;
        l.sourceLabel = r.label;
        listings.push(l);
      }
    } catch (e) {
      st.failed++;
      st.error = clip('parse: ' + e.message, 120);
      warnings.push(`${r.label}: ${st.error}`);
    }
  });
  // the same listing on two result pages of one source
  const unique = new Map();
  for (const l of listings) if (!unique.has(keyOf(l))) unique.set(keyOf(l), l);
  return { listings: [...unique.values()], sources, warnings };
}

// ---- Discord ----

const eur = (n) => (n === null || n === undefined ? '?' : '€ ' + Math.round(n).toLocaleString('de-AT'));
const yesNo = (v) => (v === true ? 'ja' : v === false ? 'nein' : '?');

const whereOf = (l) => (l.zone && l.zone.inside ? l.zone.name : { 4020: 'Linz', 4030: 'Linz-Süd', 4040: 'Urfahr' }[l.plz] || 'Linz');
const perM2Text = (l) => (perM2Of(l) === null ? '?' : perM2Of(l).toFixed(2).replace('.', ','));

// rooms first: "2 Zi · 55 m² · € 618 · 11,22 €/m² · Linz"
function titleOf(l) {
  const price = rentOf(l);
  if (price === null && !l.areaM2) return clip(`${l.provider || l.sourceLabel}: ${l.title || 'neue Wohnung'}`, LIMITS.title);
  const rooms = l.rooms === null ? '? Zi' : l.rooms < 2 ? `${num(l.rooms)} Zi (groß)` : `${num(l.rooms)} Zi`; // fewer than 2 only pass the filter when large
  return clip([rooms, `${l.areaM2 ? Math.round(l.areaM2) : '?'} m²`, `${l.rentEstimated ? '≈ ' : ''}${eur(price)}`, `${perM2Text(l)} €/m²`, whereOf(l)].join(' · '), LIMITS.title);
}

function embedOf(l, cfg) {
  const price = rentOf(l);
  const perM2 = perM2Text(l);
  const title = titleOf(l);
  const priceLine = l.rentEstimated
    ? `≈ ${eur(l.rentTotal)} gesamt (geschätzt aus ${eur(l.rentWarm)} inkl. Heizung)`
    : l.rentTotal !== null
      ? `${eur(l.rentTotal)} gesamt${l.rentNet !== null ? ` (netto ${eur(l.rentNet)}${l.operatingCosts !== null ? ` + BK ${eur(l.operatingCosts)}` : ''})` : ''}`
      : l.rentNet !== null ? `${eur(l.rentNet)} netto, BK unbekannt` : 'unbekannt: Details auf der Website';
  const once = [l.ownFunds !== null ? `Eigenmittel ${eur(l.ownFunds)}` : null, l.deposit !== null ? `Kaution ${eur(l.deposit)}` : null,
    l.commission === true ? 'Provision' : l.commission === false ? 'provisionsfrei' : null].filter(Boolean).join(' · ') || '?';
  const loc = [
    l.zone ? (l.zone.inside ? `in ${l.zone.name}` : l.zone.km !== null && l.zone.km !== undefined ? `${l.zone.edge.toFixed(1).replace('.', ',')} km außerhalb ${l.zone.name}` : '') : 'Zone ?',
    l.hbfKm !== null ? `Hbf ${l.hbfKm.toFixed(1).replace('.', ',')} km (~${Math.max(1, Math.round(l.hbfKm * 12))} min zu Fuß)` : null,
    l.mainStreet ? `⚠ ${l.mainStreet} (Hauptstraße)` : null,
  ].filter(Boolean).join(' · ');
  const flags = [l.mietkauf ? 'Mietkauf' : null, l.temporary ? 'befristet' : null, l.modern ? 'modern/saniert' : null,
    l.lift ? 'Lift' : l.lift === false ? 'kein Lift' : null, l.floor !== null ? `Stock: ${l.floor}` : null].filter(Boolean).join(' · ');
  const fields = [
    { name: 'Bezug ab', value: clip(`${MOVE_IN[l.moveIn.kind].icon} ${l.moveIn.text}`, LIMITS.field), inline: false },
    { name: 'Miete', value: clip(`${priceLine} · ${perM2} €/m²`, LIMITS.field), inline: false },
    { name: 'Einmalig', value: clip(once, LIMITS.field), inline: true },
    { name: 'Freifläche', value: clip(l.outdoorKinds && l.outdoorKinds.length ? l.outdoorKinds.join(', ') : 'keine erwähnt', LIMITS.field), inline: true },
    { name: 'Lage', value: clip(loc || '?', LIMITS.field), inline: false },
  ];
  const { level, missing, unknown } = l.rating;
  if (missing.length || unknown.length) {
    const open = [missing.length ? `Fehlt: ${missing.join(', ')}` : '', unknown.length ? `Unbekannt: ${unknown.join(', ')}` : ''];
    fields.push({ name: 'Kriterien', value: clipLines(open, LIMITS.field), inline: false });
  }
  if (flags) fields.push({ name: 'Details', value: clip(flags, LIMITS.field), inline: false });
  const e = {
    title,
    description: [clip(l.title, 200), clip([l.street, [l.plz, l.city || 'Linz'].filter(Boolean).join(' ')].filter(Boolean).join(', '), 100)].filter(Boolean).join('\n'),
    color: COLORS[level], fields,
    footer: { text: clip(`${l.rank === null ? '' : `Gesamt ${l.rank}/100 · `}Score ${l.score}/100 · ${l.sourceLabel || l.source}${l.alsoOn ? ' (auch ' + l.alsoOn.join(', ') + ')' : ''}${l.provider && l.provider !== l.sourceLabel ? ' · ' + l.provider : ''}`, 200) },
  };
  if (isHttpUrl(l.url)) e.url = l.url;
  if (isHttpUrl(l.image)) e.thumbnail = { url: l.image };
  return e;
}

function embedSize(e) {
  return [e.title, e.description, e.footer && e.footer.text, ...(e.fields || []).flatMap((f) => [f.name, f.value])]
    .reduce((a, s) => a + (s ? String(s).length : 0), 0);
}

function validatePayload(p) {
  const problems = [];
  if (p.content && p.content.length > LIMITS.content) problems.push('content too long');
  if ((p.embeds || []).length > LIMITS.embeds) problems.push('too many embeds');
  if ((p.embeds || []).reduce((a, e) => a + embedSize(e), 0) > 6000) problems.push('embeds over 6000 characters');
  for (const e of p.embeds || []) {
    if (e.title && e.title.length > LIMITS.title) problems.push('title too long');
    if (e.description && e.description.length > 4096) problems.push('description too long');
    if ((e.fields || []).length > LIMITS.fields) problems.push('too many fields');
    for (const f of e.fields || []) if (!f.name || !f.value || f.value.length > 1024 || f.name.length > 256) problems.push('bad field ' + f.name);
    if (e.url && !isHttpUrl(e.url)) problems.push('bad url');
  }
  return problems;
}

// One message per flat, so a reaction on a message belongs to one flat. Only the overview makes a notification sound.
const SUPPRESS_NOTIFICATIONS = 1 << 12;
const messageOf = (embeds, keys = [], heading = '') => ({
  payload: { ...(heading ? { content: heading } : {}), embeds, allowed_mentions: { parse: [] }, ...(keys.length ? { flags: SUPPRESS_NOTIFICATIONS } : {}) },
  keys,
});

// First message: the numbers, the best flats with links, how it is sorted
function overviewEmbeds(stats, sources, top, cfg, now, testRun) {
  const day = now.toLocaleDateString('de-AT', { timeZone: cfg.timezone, day: '2-digit', month: '2-digit', year: 'numeric' });
  const srcLines = Object.values(sources).map((s) => `${s.failed && !s.ok ? '❌' : s.failed ? '⚠️' : '✅'} ${s.label}: ${s.found}${s.error ? ' (' + s.error + ')' : ''}`);
  const desc = stats.fresh > 0
    ? `${stats.fresh} neue passende Wohnung${stats.fresh === 1 ? '' : 'en'}${stats.shown < stats.fresh ? ` (die besten ${stats.shown} hier, Rest morgen)` : ''}.`
    : 'Keine neuen passenden Wohnungen heute.';
  const colourLines = LEVELS.map((level) => `${GROUPS[level].icon} ${stats.levels[level].fresh} (${stats.levels[level].shown}): ${GROUPS[level].label(cfg)}${level === 'green' ? ', ansehen lohnt sich (Lift oft nicht angegeben)' : ''}`);
  const share = Math.round(50 * (1 - cfg.moveIn.weight));
  const target = targetMonth(cfg);
  const moveInLines = Object.entries(MOVE_IN).map(([kind, { icon, label }]) => {
    const range = kind === 'near' ? ` (${monthName(target - cfg.moveIn.monthsBefore)} bis ${monthName(target + cfg.moveIn.monthsAfter)})` : '';
    return `${icon} ${stats.moveIn[kind].fresh} (${stats.moveIn[kind].shown}): ${label}${range}`;
  });
  // failed sources on their own line, the rest together
  const okSources = srcLines.filter((x) => x.startsWith('✅'));
  const sourceLines = [...srcLines.filter((x) => !x.startsWith('✅')), okSources.length ? `✅ ${okSources.map((x) => x.slice(2)).join(' · ')}` : ''];
  const summary = {
    title: `Wohnungs-Digest Linz, ${day}`,
    description: clipLines([desc, `Gescannt: ${stats.scanned} · passend: ${stats.matching} (schon gemeldet: ${stats.alreadySeen})`], LIMITS.description),
    color: Object.values(sources).some((s) => s.failed && !s.ok) ? COLORS.warn : COLORS.info,
    fields: [
      { name: 'Gruppen (neu, davon hier gezeigt)', value: clipLines(colourLines, LIMITS.field), inline: false },
      { name: `Bezug (Ziel: ${monthName(target)})`, value: clipLines(moveInLines, LIMITS.field), inline: false },
      { name: 'Quellen', value: clipLines(sourceLines, LIMITS.field) || 'keine', inline: false },
    ],
  };
  const legend = {
    title: 'So wird sortiert',
    color: COLORS.info,
    fields: [
      { name: 'Kriterien', value: clipLines(CRITERIA.map((c) => `• ${c.name(cfg)}`), LIMITS.field), inline: false },
      { name: 'Nicht dabei', value: `Über ${eur(cfg.filter.maxRent)} gesamt, über ${eur(cfg.filter.maxOwnFunds)} Eigenmittel, andere Größe oder Zimmerzahl.`, inline: false },
      { name: 'Reihenfolge', value: `Erst Gruppe, dann Gesamtpunkte: ${share}% €/m², ${share}% Score (Lage, Miete, Freifläche, Zustand, ...), ${100 - 2 * share}% Bezug nah am Ziel.`, inline: false },
      {
        name: 'Favoriten',
        value: testRun
          ? 'Testlauf aus dem Editor: 👍 wird bei diesen Nachrichten nicht übernommen.'
          : `👍 auf eine Wohnung kopiert sie in den Favoriten-Kanal (Prüfung alle ${cfg.favourites.everyMinutes} min, 8-24 Uhr).`,
        inline: false,
      },
    ],
  };
  return [summary, ...(top.length ? [topEmbed(top)] : []), legend];
}

// The best flats with a link, one line each. A line that does not fit is left out, a link is never cut.
function topEmbed(top) {
  let text = '';
  top.forEach((l, i) => {
    const title = titleOf(l).replace(/[[\]]/g, '');
    const name = isHttpUrl(l.url) ? `[${title}](${l.url.replace(/\(/g, '%28').replace(/\)/g, '%29')})` : title;
    const line = `${i + 1}. ${GROUPS[l.rating.level].icon}${MOVE_IN[l.moveIn.kind].icon} ${name}\n`;
    if (text.length + line.length <= LIMITS.top) text += line;
  });
  return { title: `Die besten ${top.length}`, description: text.trim(), color: COLORS[top[0].rating.level] };
}

// ---- evaluate and commit ----

// testRun: started in the editor. n8n then saves no static data: flats are not marked as seen, reactions not tracked.
function evaluate(requests, responses, geoRequests, geoResponses, cfg, staticData, now, testRun = false) {
  staticData.seen = staticData.seen || {};
  staticData.geocache = staticData.geocache || {};
  const { listings, sources, warnings } = collect(requests, responses, cfg);
  applyGeocodes(listings, geoRequests, geoResponses, staticData.geocache, now);

  const rejected = {};
  const matching = [];
  for (const l of listings) {
    const why = rejectReason(l, cfg);
    if (why) { rejected[why.split(' ')[0]] = (rejected[why.split(' ')[0]] || 0) + 1; continue; }
    matching.push(enrich(l, cfg, now));
  }
  matching.sort((a, b) => b.score - a.score);

  // The same flat from two sources becomes one entry with all its keys. The listing shown is the one with the exact
  // rent (not estimated from the rent incl. heating), then the one with a street, then the best score.
  const groups = [];
  const byKey = new Map();
  for (const l of matching) {
    const keys = [keyOf(l), ...fingerprintsOf(l)];
    const g = keys.map((k) => byKey.get(k)).find(Boolean) || (groups.push({ ls: [], keys: new Set() }), groups[groups.length - 1]);
    g.ls.push(l);
    for (const k of keys) { g.keys.add(k); byKey.set(k, g); }
  }
  // willhaben rounds the area, ImmoScout24 has only the rent incl. heating: same postcode, area within 1 m², closer
  // than 350 m (ImmoScout24 blurs hidden addresses by up to ~300 m) and rents within 12 % are taken as the same flat
  const near = (a, b) => a.source !== b.source && a.plz === b.plz && a.areaM2 && b.areaM2 && Math.abs(a.areaM2 - b.areaM2) <= 1
    && a.lat !== null && b.lat !== null && haversineKm(a, b) <= 0.35
    && a.rentTotal !== null && b.rentTotal !== null && Math.abs(a.rentTotal - b.rentTotal) <= 0.12 * Math.max(a.rentTotal, b.rentTotal);
  // or both portals carry the same long title for the same size (rents differ: one may include heating)
  const sameTitle = (a, b) => a.source !== b.source && a.plz === b.plz && a.areaM2 && b.areaM2 && Math.abs(a.areaM2 - b.areaM2) <= 1
    && fold(a.title).length >= 25 && fold(a.title) === fold(b.title)
    && a.rentTotal !== null && b.rentTotal !== null && Math.abs(a.rentTotal - b.rentTotal) <= 0.25 * Math.max(a.rentTotal, b.rentTotal);
  for (let i = groups.length - 1; i > 0; i--) {
    const j = groups.findIndex((g, k) => k < i && g.ls.some((a) => groups[i].ls.some((b) => near(a, b) || sameTitle(a, b))));
    if (j === -1) continue;
    groups[j].ls.push(...groups[i].ls);
    for (const k of groups[i].keys) groups[j].keys.add(k);
    groups.splice(i, 1);
  }
  const better = (a, b) => (a.rentEstimated !== b.rentEstimated ? (a.rentEstimated ? b : a)
    : !!a.street !== !!b.street ? (a.street ? a : b) : a.score >= b.score ? a : b);
  const fresh = [];
  let alreadySeen = 0;
  for (const g of groups) {
    const keys = [...g.keys];
    if (keys.some((k) => staticData.seen[k])) { alreadySeen++; continue; }
    const l = g.ls.reduce(better);
    const others = [...new Set(g.ls.map((x) => x.sourceLabel || x.source))].filter((x) => x !== (l.sourceLabel || l.source));
    if (others.length) l.alsoOn = others;
    for (const x of g.ls) { // what only the other portal says
      if (l.lift === null) l.lift = x.lift;
      if (l.floor === null) l.floor = x.floor;
      if (l.lat === null) { l.lat = x.lat; l.lon = x.lon; }
      l.modern = l.modern || x.modern;
    }
    enrich(l, cfg, now);
    const dated = l.moveIn.kind === 'unknown' && g.ls.find((x) => x.moveIn.kind !== 'unknown');
    if (dated) { l.moveIn = dated.moveIn; l.rank = rankOf(l, cfg); } // the other portal says when it is free
    if (l.score < cfg.minScore) continue;
    fresh.push({ l, keys });
  }
  fresh.sort((a, b) => compareListings(a.l, b.l));
  const shown = fresh.slice(0, cfg.maxPerDigest);
  const countLevel = (entries, level) => entries.filter(({ l }) => l.rating.level === level).length;
  const levels = Object.fromEntries(LEVELS.map((level) => [level, { fresh: countLevel(fresh, level), shown: countLevel(shown, level) }]));
  const countMoveIn = (entries, kind) => entries.filter(({ l }) => l.moveIn.kind === kind).length;
  const moveIn = Object.fromEntries(Object.keys(MOVE_IN).map((kind) => [kind, { fresh: countMoveIn(fresh, kind), shown: countMoveIn(shown, kind) }]));
  const stats = { levels, moveIn, scanned: listings.length, matching: groups.length, alreadySeen, fresh: fresh.length, shown: shown.length, rejected, failed: Object.values(sources).filter((s) => s.failed && !s.ok).length };

  // the heading of a group is the text above its first flat: no extra message, and no empty groups
  const entries = shown.map(({ l, keys }, i) => {
    const { level } = l.rating;
    const { icon, label } = GROUPS[level];
    const first = i === 0 || shown[i - 1].l.rating.level !== level;
    return messageOf([embedOf(l, cfg)], keys, first ? `## ${icon} ${label(cfg)} · ${levels[level].shown} von ${levels[level].fresh}` : '');
  });
  const top = shown.slice(0, cfg.topList).map(({ l }) => l);
  const messages = [messageOf(overviewEmbeds(stats, sources, top, cfg, now, testRun)), ...entries];
  if (stats.fresh === 0 && !cfg.postWhenEmpty) messages.length = 0;
  for (const m of messages) {
    const problems = validatePayload(m.payload);
    if (problems.length) throw new Error('payload violates Discord limits: ' + problems.join('; '));
  }
  return { items: messages.map((json) => ({ json })), warnings, stats };
}

const accepted = (r) => !!r && r.statusCode >= 200 && r.statusCode < 300;

function commit(messages, results, staticData, now, cfg) {
  staticData.seen = staticData.seen || {};
  staticData.posts = staticData.posts || {};
  let sent = 0;
  let failed = 0;
  messages.forEach((m, i) => {
    const r = results[i];
    if (!accepted(r)) { failed++; return; }
    sent++;
    const keys = m.keys || [];
    for (const k of keys) staticData.seen[k] = now.getTime();
    const id = keys.length ? messageIdOf(r.body) : null;
    if (id) staticData.posts[id] = { at: now.getTime(), keys };
  });
  pruneSeen(staticData.seen, now, cfg);
  prunePosts(staticData, now, cfg);
  if (staticData.geocache) pruneGeocache(staticData.geocache, now, cfg);
  return { sent, failed };
}

// ---- favourites ----
// A thumbs-up on a flat in the digest channel copies it to the favourites channel, once per flat.
// staticData.posts: message id -> { at, keys } of the posted flats; staticData.favourites: listing key -> time forwarded.

const parseMessage = (body) => {
  try {
    const m = typeof body === 'string' ? JSON.parse(body) : body;
    return m && typeof m === 'object' ? m : null;
  } catch {
    return null;
  }
};
function messageIdOf(body) {
  const m = parseMessage(body);
  return m && /^\d+$/.test(m.id || '') ? m.id : null;
}

function prunePosts(staticData, now, cfg) {
  const { posts = {}, favourites = {} } = staticData;
  for (const [id, p] of Object.entries(posts)) if (now.getTime() - p.at > cfg.favourites.days * DAY_MS) delete posts[id];
  for (const [k, t] of Object.entries(favourites)) if (now.getTime() - t > cfg.retentionDays * DAY_MS) delete favourites[k];
}

const isForwarded = (staticData, post) => post.keys.some((k) => (staticData.favourites || {})[k]);

// Which messages to look at in this run: new ones every time, older ones in turn (each every olderEveryRuns runs).
function messagesToCheck(staticData, now, cfg) {
  const f = cfg.favourites;
  const turn = Math.floor(now.getTime() / (f.everyMinutes * 60000)) % f.olderEveryRuns;
  return Object.entries(staticData.posts || {}).filter(([id, p]) => {
    const age = now.getTime() - p.at;
    if (age > f.days * DAY_MS || isForwarded(staticData, p)) return false;
    // the upper bits of a Discord id are its creation time in ms: spreads the messages evenly over the turns
    return age <= f.freshDays * DAY_MS || Number((BigInt(id) >> 22n) % BigInt(f.olderEveryRuns)) === turn;
  }).map(([id]) => ({ id }));
}

// 👍 in every skin tone; custom emoji have an id
const isThumbsUp = (r) => !!r && !!r.emoji && !r.emoji.id && r.count > 0 && /^\u{1F44D}[\u{1F3FB}-\u{1F3FF}]?$/u.test(r.emoji.name || '');

// Discord adds fields to a stored embed (type, proxy_url, ...): keep only what can be posted
function copyEmbed(e) {
  const out = {};
  for (const k of ['title', 'description', 'url', 'color']) if (e[k] !== undefined && e[k] !== null) out[k] = e[k];
  out.fields = (e.fields || []).map(({ name, value, inline }) => ({ name, value, inline: !!inline }));
  if (e.footer && e.footer.text) out.footer = { text: e.footer.text };
  if (e.thumbnail && isHttpUrl(e.thumbnail.url)) out.thumbnail = { url: e.thumbnail.url };
  return out;
}

function pickFavourites(checks, results, staticData) {
  const stats = { checked: checks.length, readable: 0, gone: [], failed: {} };
  const items = [];
  const taken = new Set();
  checks.forEach(({ id }, i) => {
    const r = results[i] || {};
    const post = (staticData.posts || {})[id];
    if (!post) return;
    if (r.statusCode === 404) { stats.gone.push(id); return; } // message deleted
    const m = r.statusCode === 200 ? parseMessage(r.body) : null;
    if (!m) { const why = r.statusCode || 'error'; stats.failed[why] = (stats.failed[why] || 0) + 1; return; } // next run tries again
    stats.readable++;
    if (!(m.reactions || []).some(isThumbsUp) || !(m.embeds || []).length) return;
    if (isForwarded(staticData, post) || post.keys.some((k) => taken.has(k))) return;
    post.keys.forEach((k) => taken.add(k));
    items.push({ payload: { embeds: [copyEmbed(m.embeds[0])], allowed_mentions: { parse: [] } }, keys: post.keys });
  });
  return { items, stats };
}

// only what Discord accepted counts as forwarded; the rest is tried again by the next run
function commitFavourites(messages, results, staticData, now) {
  let sent = 0;
  let failed = 0;
  messages.forEach((m, i) => {
    if (!accepted(results[i])) { failed++; return; }
    sent++;
    staticData.favourites = staticData.favourites || {};
    for (const k of m.keys) staticData.favourites[k] = now.getTime();
  });
  return { sent, failed };
}

if (typeof module !== 'undefined') {
  module.exports = {
    parseNumber, haversineKm, detectFeatures, listing, stripTags, decodeEntities, absUrl, PARSERS,
    buildRequests, collect, geocodeRequests, applyGeocodes, zoneOf, onMainStreet, rejectReason, scoreOf, enrich,
    evaluate, commit, CRITERIA, COLORS, rate, rankOf, moveInOf, compareListings, embedOf, titleOf, messagesToCheck, isThumbsUp, pickFavourites, commitFavourites, validatePayload, fingerprintsOf, STREET_RE, LIMITS,
  };
}
