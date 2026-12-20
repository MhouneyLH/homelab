// Offline tests of apartment-hunt-eval.js with trimmed responses captured from the real sites on 2026-12-19
// (tests/fixtures/: list pages of GWG, WAG, Neue Heimat, WSG, Familie, LAWOG, BRW, willhaben, ImmoScout24 and
// derStandard; only the listing parts are kept, no contact data).
// No network, no n8n. The CONFIG under test is the one of the built workflow.
//   node --test src/k8s/apps/automation/n8n/apartment-hunt/tests/
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { test } from 'node:test';

const require = createRequire(import.meta.url);
const E = require('../apartment-hunt-eval.js');

const read = (name) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8');
const workflow = JSON.parse(readFileSync(new URL('../../workflows/apartment-hunt-linz.json', import.meta.url), 'utf8'));
const node = (name) => workflow.nodes.find((n) => n.name === name);
const CONFIG = new Function(`${node('Evaluate').parameters.jsCode.match(/const CONFIG = \{[\s\S]*?\n\};/)[0]}\nreturn CONFIG;`)();

const NOW = new Date('2026-12-19T06:30:00Z');
const FIXTURES = Object.fromEntries(
  ['gwg.html', 'wag.html', 'neueheimat.html', 'wsg.html', 'familie.html', 'lawog.html', 'brw.json', 'willhaben.html', 'immoscout.json', 'derstandard.html']
    .map((f) => [f.split('.')[0], read(f.replace('.', '_20261219.'))]),
);
// derStandard is disabled in the workflow (bot challenge), but its parser is tested: these tests enable every source
const ALL = { ...CONFIG, sources: CONFIG.sources.map((s) => ({ ...s, enabled: true })) };
const requests = () => E.buildRequests(ALL);
const answers = (reqs, over = {}) => reqs.map((r) => {
  const o = over[r.source];
  if (o && o.error) return { error: { message: o.error } };
  if (o && o.status) return { statusCode: o.status, body: '' };
  return { statusCode: 200, body: o && o.body !== undefined ? o.body : FIXTURES[r.source] };
});

// Discord's answer to a post with ?wait=true: the message with its id
const posted = (n) => ({ statusCode: 200, body: JSON.stringify({ id: String(1583826258662396014n + (BigInt(n) << 22n)) }) });
const fieldOf = (embed, name) => (embed.fields.find((f) => f.name.startsWith(name)) || {}).value;

test('parseNumber reads German and English number formats', () => {
  assert.equal(E.parseNumber('1.234,56'), 1234.56);
  assert.equal(E.parseNumber('€ 780,-'), 780);
  assert.equal(E.parseNumber('777.37'), 777.37);
  assert.equal(E.parseNumber('1.234'), 1234);
  assert.equal(E.parseNumber('54,14 m²'), 54.14);
  assert.equal(E.parseNumber(''), null);
  assert.equal(E.parseNumber(null), null);
});

test('willhaben: parses __NEXT_DATA__ and drops new-build project ads', () => {
  const ls = E.PARSERS.willhaben(FIXTURES.willhaben);
  assert.equal(ls.length, 8); // 9 in the fixture, one adTypeId 16 project
  const l = ls.find((x) => x.id === '1663637056');
  assert.equal(l.plz, '4040');
  assert.equal(l.areaM2, 57);
  assert.equal(l.rooms, 2);
  assert.equal(l.rentTotal, 819.34);
  assert.deepEqual(l.outdoorKinds, ['Loggia']);
  assert.ok(l.lat > 48.2 && l.lon > 14.2);
  assert.match(l.url, /^https:\/\/www\.willhaben\.at\/iad\/immobilien\/d\//);
});

test('immoscout: parses GraphQL hits, rent incl. heating, drops project parents', () => {
  const ls = E.PARSERS.immoscout(FIXTURES.immoscout);
  assert.equal(ls.length, 7);
  const l = ls.find((x) => x.id === '6b23d3de571fc79c42fab19f');
  assert.equal(l.rentWarm, 873.25);
  assert.equal(l.rentTotal, null); // estimated later in collect
  assert.deepEqual(l.outdoorKinds, ['Terrasse']);
  assert.throws(() => E.PARSERS.immoscout('{"errors":[{"message":"BAD_USER_INPUT"}]}'), /GraphQL error/);
});

test('derstandard: parses RSC flight data, Gesamtmiete, costs, signed image', () => {
  const ls = E.PARSERS.derstandard(FIXTURES.derstandard);
  assert.equal(ls.length, 7);
  const l = ls.find((x) => x.id === '15354260');
  assert.equal(l.rentTotal, 777.37);
  assert.equal(l.areaM2, 54.14);
  assert.equal(l.operatingCosts, 165.3);
  assert.equal(l.deposit, 2333);
  assert.equal(l.commission, false);
  assert.equal(l.lift, true);
  assert.equal(l.street, 'Pfarrplatz 11'); // from the title, for geocoding
  assert.ok(ls.some((x) => x.image && /^https:\/\/i\.prod\.mp-dst\.onyx60\.com\/plain\/.+rs:fill:335:223:1$/.test(x.image)));
  assert.throws(() => E.PARSERS.derstandard('<html><title>x</title></html>'), /no properties\.entries/);
});

test('gwg: cards with coordinates, Gesamtmiete, rooms from the commented-out part', () => {
  const ls = E.PARSERS.gwg(FIXTURES.gwg);
  assert.equal(ls.length, 4);
  const l = ls.find((x) => x.id === '90401-0060');
  assert.equal(l.street, 'Hittmairstraße 64');
  assert.equal(l.plz, '4020');
  assert.equal(l.areaM2, 55.11);
  assert.equal(l.rooms, 2);
  assert.equal(l.rentTotal, 618.18);
  assert.equal(l.lift, false); // "(2.OG ohne Lift)"
  assert.ok(l.lat > 48.29 && l.lon > 14.31);
  assert.equal(l.kind, 'gemeinnuetzig');
});

test('wag: cards, price incl. heating, rooms from the footer', () => {
  const ls = E.PARSERS.wag(FIXTURES.wag);
  assert.equal(ls.length, 14);
  const l = ls.find((x) => x.id === '10463771');
  assert.equal(l.plz, '4020');
  assert.equal(l.rooms, 2);
  assert.equal(l.areaM2, 65.3);
  assert.equal(l.rentWarm, 954.82);
  assert.deepEqual(l.outdoorKinds, ['Loggia']); // from the title
  assert.match(l.url, /^https:\/\/www\.wag\.at\/.*\/immobiliensuche\/detail\/10463771$/);
});

test('neueheimat: inline arTrans objects with Eigenmittel', () => {
  const ls = E.PARSERS.neueheimat(FIXTURES.neueheimat);
  const l = ls.find((x) => x.id === '3239840');
  assert.equal(l.street, 'Denkstraße 3');
  assert.equal(l.plz, '4030');
  assert.equal(l.areaM2, 68);
  assert.equal(l.rentTotal, 568);
  assert.equal(l.ownFunds, 1800);
  assert.match(l.url, /^https:\/\/www\.neue-heimat-ooe\.at\/immobilien\//);
});

test('wsg: only Linz, district to postcode, area bug, parking is not a flat', () => {
  const ls = E.PARSERS.wsg(FIXTURES.wsg);
  assert.ok(ls.every((l) => /^Linz/.test(l.city)));
  const l = ls.find((x) => /rudolf-kunst-gasse/.test(x.id));
  assert.equal(l.areaM2, 77.76); // the site shows 7.776 m²
  assert.equal(l.plz, '4030'); // Linz-Ebelsberg
  assert.equal(l.rentTotal, 815.49);
  assert.ok(ls.filter((x) => x.notAFlat).length >= 1);
});

test('familie, lawog, brw: index only, parking and offices dropped', () => {
  const fam = E.PARSERS.familie(FIXTURES.familie);
  assert.ok(fam.every((l) => l.indexOnly && l.lat !== null));
  assert.equal(E.rejectReason(fam.find((l) => /Büro/.test(l.title)), CONFIG), 'not a flat');
  assert.match(fam.find((l) => l.id === '2481').url, /familie-linz\.at\/de\/wohnungen\/immobilie--2481\/$/);
  assert.equal(E.PARSERS.lawog(FIXTURES.lawog).filter((l) => !E.rejectReason(l, CONFIG)).length, 0);
  const brw = E.PARSERS.brw(FIXTURES.brw);
  assert.equal(brw.length, 3); // the Tiefgaragenstellplatz is dropped
  const d = brw.find((l) => l.id === '33205');
  assert.equal(d.street, 'Drouotstraße 8'); // from the title, for geocoding
  assert.equal(E.rejectReason(d, CONFIG), null); // non-profit without price or size is kept
  assert.throws(() => E.PARSERS.lawog('<html></html>'), /no pointData/);
});

test('collect: estimates the Gesamtmiete from rent incl. heating and reports broken sources', () => {
  const reqs = requests();
  const { listings, sources, warnings } = E.collect(reqs, answers(reqs, { derstandard: { status: 503 }, willhaben: { body: '<html></html>' } }), ALL);
  assert.equal(sources.derstandard.failed, 1);
  assert.equal(sources.derstandard.error, 'HTTP 503');
  assert.match(sources.willhaben.error, /parse: no __NEXT_DATA__/);
  assert.equal(warnings.length, 2);
  const l = listings.find((x) => x.id === '6b23d3de571fc79c42fab19f');
  assert.equal(l.rentEstimated, true);
  assert.equal(l.rentTotal, Math.round(873.25 - 54.14 * CONFIG.filter.heatingPerM2));
});

test('collect: a bot challenge (HTTP 202) is a failed source, not an empty one', () => {
  const reqs = requests();
  const res = answers(reqs).map((r, i) => (reqs[i].source === 'derstandard' ? { statusCode: 202, body: '<html></html>', headers: { 'x-amzn-waf-action': 'challenge' } } : r));
  const { sources } = E.collect(reqs, res, ALL);
  assert.equal(sources.derstandard.error, 'HTTP 202 (bot challenge)');
});

test('dedupe: willhaben (rounded area, exact rent) and ImmoScout24 (exact area, rent incl. heating) are one flat', () => {
  const wh = E.listing({ id: 'w', source: 'willhaben', plz: '4020', areaM2: 54, rooms: 2, rentTotal: 777.37, lat: 48.3063, lon: 14.2900 });
  const is = E.listing({ id: 'i', source: 'immoscout', plz: '4020', areaM2: 54.14, rooms: 2, rentWarm: 873.25, lat: 48.3051, lon: 14.2920 });
  const reqs = [{ source: 'willhaben', label: 'willhaben' }, { source: 'immoscout', label: 'ImmoScout24' }];
  const saved = { willhaben: E.PARSERS.willhaben, immoscout: E.PARSERS.immoscout };
  E.PARSERS.willhaben = () => [wh];
  E.PARSERS.immoscout = () => [is];
  try {
    const out = E.evaluate(reqs, [{ statusCode: 200, body: '' }, { statusCode: 200, body: '' }], [], [], CONFIG, {}, NOW);
    assert.equal(out.stats.fresh, 1);
    const e = out.items[1].json.payload.embeds[0];
    assert.match(e.footer.text, /willhaben \(auch ImmoScout24\)/); // the exact rent wins
    assert.ok(out.items[1].json.keys.includes('immoscout:i') && out.items[1].json.keys.includes('willhaben:w'));
  } finally {
    Object.assign(E.PARSERS, saved);
  }
});

test('non-profit advertisers on the portals are recognised', () => {
  assert.equal(E.listing({ id: 'x', provider: 'WAG Wohnungsanlagen Gesellschaft m.b.H.' }).kind, 'gemeinnuetzig');
  assert.equal(E.listing({ id: 'x', provider: 'OÖ WOHNBAU - Gesellschaft für den Wohnungsbau gemeinnützige GmbH' }).kind, 'gemeinnuetzig');
  assert.equal(E.listing({ id: 'x', provider: 'RE/MAX Linz-City' }).kind, null);
});

test('filter: postcode, area, rooms, rent, own funds', () => {
  const base = E.listing({ id: '1', plz: '4020', areaM2: 50, rooms: 2, rentTotal: 780 });
  assert.equal(E.rejectReason(base, CONFIG), null);
  assert.match(E.rejectReason({ ...base, plz: '4030' }, CONFIG), /postcode/);
  assert.match(E.rejectReason({ ...base, areaM2: 70 }, CONFIG), /area/);
  assert.match(E.rejectReason({ ...base, rooms: 1 }, CONFIG), /rooms/);
  assert.equal(E.rejectReason({ ...base, rooms: null }, CONFIG), null);
  assert.match(E.rejectReason({ ...base, rentTotal: 950 }, CONFIG), /rent/);
  assert.match(E.rejectReason({ ...base, ownFunds: 25000 }, CONFIG), /own funds/);
  assert.match(E.rejectReason({ ...base, areaM2: null }, CONFIG), /no area/);
});

test('zones and main streets', () => {
  const at = (lat, lon) => E.zoneOf(E.listing({ id: 'z', lat, lon }), CONFIG);
  assert.equal(at(48.3055, 14.2870).name, 'Innenstadt');
  assert.equal(at(48.3055, 14.2870).inside, true);
  assert.equal(at(48.2895, 14.2770).name, 'Froschberg');
  assert.equal(at(48.3100, 14.2840).name, 'Ars Electronica / Alt-Urfahr');
  assert.equal(at(48.3360, 14.3000).name, 'Magdalena');
  assert.equal(at(48.2620, 14.3190).inside, false); // Wiener Straße 336, far south
  assert.equal(E.zoneOf(E.listing({ id: 'k', district: 'Linz-Froschberg' }), CONFIG).name, 'Froschberg');
  assert.equal(E.onMainStreet(E.listing({ id: 's', street: 'Wiener Straße 336' }), CONFIG), 'Wiener Straße');
  assert.equal(E.onMainStreet(E.listing({ id: 's', street: 'Wienerstraße 336' }), CONFIG), 'Wienerstraße');
  assert.equal(E.onMainStreet(E.listing({ id: 's', street: 'Pfarrplatz 11' }), CONFIG), null);
});

test('score: cheap, in a zone, with balcony beats expensive on a main street', () => {
  const good = E.enrich(E.listing({ id: 'g', plz: '4020', areaM2: 55, rooms: 2, rentTotal: 700, lat: 48.2895, lon: 14.2770, outdoorKinds: ['Balkon'] }), CONFIG);
  const bad = E.enrich(E.listing({ id: 'b', plz: '4020', areaM2: 50, rooms: 2, rentTotal: 890, lat: 48.2620, lon: 14.3190, street: 'Wiener Straße 336' }), CONFIG);
  assert.ok(good.score > bad.score + 30, `${good.score} vs ${bad.score}`);
  assert.ok(good.score <= 100 && bad.score >= 0);
});

test('evaluate: one digest, deduped across portals, valid Discord payloads', () => {
  const reqs = requests();
  const out = E.evaluate(reqs, answers(reqs), [], [], ALL, {}, NOW);
  assert.equal(out.stats.scanned, 64);
  assert.equal(out.stats.rejected.postcode, 31);
  assert.equal(out.stats.failed, 0);
  assert.equal(out.items.length, 1 + 19); // the overview, then one message per flat: a reaction belongs to one flat
  assert.ok(out.items.every((i) => i.json.payload.embeds.length === 1));
  assert.ok(!out.items[0].json.keys.length && out.items.slice(1).every((i) => i.json.keys.length));
  assert.deepEqual([out.items[0].json.payload.flags, out.items[1].json.payload.flags], [undefined, 4096]); // flats are silent
  const embeds = out.items.flatMap((i) => i.json.payload.embeds);
  assert.match(embeds[0].title, /^Wohnungs-Digest Linz, 19\.12\.2026$/);
  assert.match(fieldOf(embeds[0], 'Quellen'), /✅ GWG: 4/);
  // GWG Hittmairstraße and the BRW index entry (no price) are in the digest
  assert.ok(embeds.some((e) => /^€ 618 · 55 m² · 11,22 €\/m² · 2 Zi/.test(e.title) && /GWG/.test(e.footer.text)));
  assert.ok(embeds.some((e) => /^BRW: .*Drouotstraße 8/.test(e.title)));
  // Pfarrplatz 11 Top 4 is on derStandard and ImmoScout24: shown once, with the exact rent of derStandard
  const pfarr = embeds.filter((e) => /Pfarrplatz 11/.test(e.description || ''));
  assert.equal(pfarr.length, 1);
  assert.match(pfarr[0].footer.text, /derStandard \(auch ImmoScout24\)/);
  // "1 MONAT MIETFREI" (55.07 m²) is on both too
  assert.equal(embeds.filter((e) => /MIETFREI/.test(e.description || '')).length, 1);
  for (const i of out.items) assert.deepEqual(E.validatePayload(i.json.payload), []);
  for (const i of out.items) assert.deepEqual(i.json.payload.allowed_mentions, { parse: [] });
  const colours = embeds.slice(1).map((e) => [E.COLORS.green, E.COLORS.yellow, E.COLORS.red].indexOf(e.color));
  assert.ok(!colours.includes(-1));
  assert.deepEqual(colours, [...colours].sort((a, b) => a - b));
});

// meets every criterion: rent, €/m² (12.73), wanted area (Froschberg), size, rooms, modern
const IDEAL = { plz: '4020', areaM2: 55, rooms: 2, rentTotal: 700, lat: 48.2895, lon: 14.2770, modern: true };
const flat = (id, over = {}) => E.enrich(E.listing({ id, source: 'willhaben', ...IDEAL, ...over }), CONFIG);
const FAR = { lat: 48.2620, lon: 14.3190 }; // outside every wanted area

// runs evaluate on made-up listings of one source
function digest(listings, cfg = CONFIG) {
  const saved = E.PARSERS.willhaben;
  E.PARSERS.willhaben = () => listings;
  try {
    return E.evaluate([{ source: 'willhaben', label: 'willhaben' }], [{ statusCode: 200, body: '' }], [], [], cfg, {}, NOW);
  } finally {
    E.PARSERS.willhaben = saved;
  }
}

test('colour: green needs every criterion, yellow 1-2 missing, red 3 or more', () => {
  assert.deepEqual(flat('a').rating, { level: 'green', missing: [], unknown: [] });
  assert.deepEqual(flat('b', { rentTotal: 850, areaM2: 64 }).rating, { level: 'yellow', missing: ['Gesamtmiete bis 800 €'], unknown: [] });
  const two = flat('c', { rentTotal: 850 }).rating; // 15.45 €/m²
  assert.equal(two.level, 'yellow');
  assert.deepEqual(two.missing, ['Gesamtmiete bis 800 €', 'bis 14 €/m²']);
  const three = flat('d', { rentTotal: 850, ...FAR }).rating;
  assert.equal(three.level, 'red');
  assert.deepEqual(three.missing, ['Gesamtmiete bis 800 €', 'bis 14 €/m²', 'Wunschlage']);
});

test('colour: unknown is named, prevents green and never makes a flat red', () => {
  assert.deepEqual(flat('a', { modern: null }).rating, { level: 'yellow', missing: [], unknown: ['modern oder saniert'] });
  const index = flat('b', { areaM2: null, rooms: null, rentTotal: null, modern: null, lat: null, lon: null }).rating;
  assert.equal(index.level, 'yellow');
  assert.equal(index.missing.length, 0);
  assert.equal(index.unknown.length, E.CRITERIA.length);
  // only the net rent is known: the limit can be broken, but not confirmed
  assert.ok(flat('c', { rentTotal: null, rentNet: 600 }).rating.unknown.includes('Gesamtmiete bis 800 €'));
  assert.ok(flat('d', { rentTotal: null, rentNet: 850 }).rating.missing.includes('Gesamtmiete bis 800 €'));
});

test('modern: Fernwärme or "unsaniert" alone do not count', () => {
  const modern = (t) => E.detectFeatures(t).modern;
  assert.equal(modern('Neubau mit Loggia'), true);
  assert.equal(modern('generalsanierte Altbauwohnung'), true);
  assert.equal(modern('Heizung: Fernwärme'), false);
  assert.equal(modern('unsaniert, nicht renoviert'), false);
});

test('order: colour first, then half €/m² and half score, no price last in its colour', () => {
  const cheap = flat('cheap', { rentTotal: 605, modern: null }); // 11 €/m²
  const dear = flat('dear', { rentTotal: 760, modern: null }); // 13.82 €/m²
  const unpriced = flat('unpriced', { rentTotal: null, modern: null, kind: 'gemeinnuetzig', outdoorKinds: ['Balkon'], lift: true });
  const red = flat('red', { rentTotal: 850, ...FAR });
  const green = flat('green', { rentTotal: 770 });
  assert.deepEqual([unpriced, red, dear, green, cheap].sort(E.compareListings).map((l) => l.id), ['green', 'cheap', 'dear', 'unpriced', 'red']);
  assert.equal(cheap.rank, Math.round((100 + cheap.score) / 2));
  assert.equal(unpriced.rank, null);
});

test('digest: the overview names criteria, colours and counts; entries name what is open', () => {
  const out = digest([
    E.listing({ id: 'r', ...IDEAL, rentTotal: 850, ...FAR }),
    E.listing({ id: 'y', ...IDEAL, areaM2: 60, rentTotal: 780, title: 'ohne Angabe', modern: null, ...FAR }),
    E.listing({ id: 'g', ...IDEAL }),
  ]);
  const [head, ...flats] = out.items.flatMap((i) => i.json.payload.embeds);
  for (const c of E.CRITERIA) assert.ok(fieldOf(head, 'Kriterien').includes(`• ${c.name(CONFIG)}`));
  assert.equal(fieldOf(head, 'Kriterien').split('\n').length, E.CRITERIA.length);
  assert.match(fieldOf(head, 'Farben'), /^🟢 1 \(1\): .*\n🟡 1 \(1\): .*\n🔴 1 \(1\): /);
  assert.deepEqual(flats.map((e) => e.color), [E.COLORS.green, E.COLORS.yellow, E.COLORS.red]);
  assert.ok(flats.every((e) => /\d €\/m²/.test(e.title)));
  assert.equal(fieldOf(flats[0], 'Kriterien'), undefined);
  assert.equal(fieldOf(flats[1], 'Kriterien'), 'Fehlt: Wunschlage\nUnbekannt: modern oder saniert');
  assert.equal(fieldOf(flats[2], 'Kriterien'), 'Fehlt: Gesamtmiete bis 800 €, bis 14 €/m², Wunschlage');
});

test('digest: the daily limit keeps green, then yellow; long texts stay inside the Discord limits', () => {
  const long = 'x'.repeat(3000);
  const many = (n, prefix, over) => Array.from({ length: n }, (_, i) => E.listing({ id: prefix + i, ...IDEAL, title: long, street: long, areaM2: 50 + i / 100, rentTotal: 640 + i / 100, ...over(i) }));
  const out = digest([
    ...many(20, 'r', (i) => ({ areaM2: 50 + i / 100, rentTotal: 850 + i / 100, ...FAR })),
    ...many(20, 'y', (i) => ({ areaM2: 52 + i / 100, rentTotal: 820 + i / 100 - 100, ...FAR })),
    ...many(10, 'g', (i) => ({ areaM2: 54 + i / 100, rentTotal: 700 + i / 100 })),
  ]);
  assert.equal(out.stats.shown, CONFIG.maxPerDigest);
  assert.deepEqual(out.stats.levels, { green: { fresh: 10, shown: 10 }, yellow: { fresh: 20, shown: 15 }, red: { fresh: 20, shown: 0 } });
  for (const { json: { payload } } of out.items) {
    assert.deepEqual(E.validatePayload(payload), []);
    assert.ok(payload.embeds.length <= 10);
    const chars = payload.embeds.flatMap((e) => [e.title, e.description, e.footer && e.footer.text, ...e.fields.flatMap((f) => [f.name, f.value])]).join('').length;
    assert.ok(chars <= 6000, `${chars} characters`);
  }
});

test('commit marks only accepted messages as seen; the next day posts only new listings', () => {
  const reqs = requests();
  const st = {};
  const day1 = E.evaluate(reqs, answers(reqs), [], [], ALL, st, NOW);
  const msgs = day1.items.map((i) => i.json);
  const r = E.commit(msgs, msgs.map((_, i) => (i < 15 ? posted(i) : { statusCode: 429 })), st, NOW, CONFIG);
  assert.deepEqual(r, { sent: 15, failed: msgs.length - 15 });
  assert.equal(Object.keys(st.posts).length, 14); // the overview is not a flat
  const day2 = E.evaluate(reqs, answers(reqs), [], [], ALL, st, new Date(NOW.getTime() + 86400000));
  assert.equal(day2.stats.fresh, msgs.length - 15); // the failed messages come again
  E.commit(day2.items.map((i) => i.json), day2.items.map((_, i) => posted(100 + i)), st, NOW, CONFIG);
  const day3 = E.evaluate(reqs, answers(reqs), [], [], ALL, st, new Date(NOW.getTime() + 2 * 86400000));
  assert.equal(day3.stats.fresh, 0);
  assert.equal(day3.items.length, 1); // header only (postWhenEmpty)
  assert.match(day3.items[0].json.payload.embeds[0].description, /Keine neuen/);
});

test('geocoding: requests only addresses with a house number, caches answers, sets coordinates', () => {
  const ls = [E.listing({ id: 'a', street: 'Pfarrplatz 11', plz: '4020' }), E.listing({ id: 'b', street: 'Pfarrplatz 11', plz: '4020' }), E.listing({ id: 'c', street: 'Grüne Mitte' })];
  const cache = {};
  const geo = E.geocodeRequests(ls, CONFIG, cache);
  assert.equal(geo.length, 1);
  assert.match(geo[0].url, /^https:\/\/nominatim\.openstreetmap\.org\/search\?format=jsonv2&limit=1&countrycodes=at&q=Pfarrplatz%2011/);
  assert.equal(geo[0].headers['User-Agent'], CONFIG.userAgent);
  E.applyGeocodes(ls, geo, [{ statusCode: 200, body: '[{"lat":"48.3062","lon":"14.2893"}]' }], cache, NOW);
  assert.equal(ls[1].lat, 48.3062);
  assert.equal(E.geocodeRequests(ls, CONFIG, cache).length, 0);
});

// ---- favourites ----

const DAY = 86400000;
const idAt = (date, n = 0) => String((BigInt(date.getTime() - 1420070400000) << 22n) + BigInt(n)); // Discord message id
const post = (at, ...keys) => ({ at: at.getTime(), keys });
const stored = (reactions, title = 'Wohnung') => ({
  statusCode: 200,
  body: JSON.stringify({ embeds: [{ type: 'rich', title, url: 'https://example.org/1', color: 1, fields: [{ name: 'Miete', value: '€ 700', inline: false }], footer: { text: 'f', proxy_icon_url: 'x' }, thumbnail: { url: 'https://example.org/a.jpg', proxy_url: 'https://example.org/b', width: 1 } }], reactions }),
});
const react = (name, count = 1, id = null) => ({ emoji: { id, name }, count });

test('favourites: a thumbs-up in any skin tone counts, nothing else', () => {
  for (const e of ['👍', '👍🏻', '👍🏽', '👍🏿']) assert.equal(E.isThumbsUp(react(e)), true, e);
  for (const r of [react('👎'), react('❤️'), react('👍', 0), react('👍', 1, '123'), react('thumbsup', 1, '123'), undefined]) assert.equal(E.isThumbsUp(r), false);
});

test('favourites: new messages are read every run, older ones in turn, then not any more', () => {
  const fresh = idAt(new Date(NOW.getTime() - DAY));
  const posts = { [fresh]: post(new Date(NOW.getTime() - DAY), 'a:1') };
  const old = new Date(NOW.getTime() - 5 * DAY);
  for (let i = 0; i < 24; i++) { const at = new Date(old.getTime() + i); posts[idAt(at)] = post(at, `b:${i}`); }
  const tooOld = new Date(NOW.getTime() - (CONFIG.favourites.days + 1) * DAY);
  posts[idAt(tooOld)] = post(tooOld, 'c:1');
  const read = {};
  for (let run = 0; run < CONFIG.favourites.olderEveryRuns; run++) {
    const checks = E.messagesToCheck({ posts }, new Date(NOW.getTime() + run * CONFIG.favourites.everyMinutes * 60000), CONFIG);
    assert.ok(checks.length < 10);
    for (const { id } of checks) read[id] = (read[id] || 0) + 1;
  }
  assert.equal(read[fresh], CONFIG.favourites.olderEveryRuns);
  assert.equal(read[idAt(tooOld)], undefined);
  assert.equal(Object.values(read).filter((n) => n === 1).length, 24);
});

test('favourites: forwarded once per flat, also after a failed post and on a second message', () => {
  const [a, b, c, d] = [1, 2, 3, 4].map((n) => idAt(NOW, n));
  const st = { seen: { 'w:1': 1 }, posts: { [a]: post(NOW, 'w:1', 'fp:1'), [b]: post(NOW, 'w:2'), [c]: post(NOW, 'i:9', 'fp:1'), [d]: post(NOW, 'w:4') } };
  const poll = (answers, accept) => {
    const checks = E.messagesToCheck(st, NOW, CONFIG);
    const picked = E.pickFavourites(checks, checks.map(({ id }) => answers[id]), st);
    return { ...picked, checks, commit: E.commitFavourites(picked.items, picked.items.map(() => ({ statusCode: accept })), st, NOW) };
  };
  const answers = { [a]: stored([react('👍🏽')]), [b]: stored([react('❤️')]), [c]: stored([react('👍')]), [d]: { statusCode: 429, body: '{}' } };
  const refused = poll(answers, 500);
  assert.equal(refused.items.length, 1); // a and c are the same flat
  assert.deepEqual(refused.commit, { sent: 0, failed: 1 });
  assert.deepEqual(refused.stats.failed, { 429: 1 });
  assert.equal(st.favourites, undefined);

  assert.deepEqual(poll(answers, 200).commit, { sent: 1, failed: 0 });
  const after = poll({ ...answers, [b]: { statusCode: 404 } }, 200);
  assert.deepEqual(after.checks.map((x) => x.id), [b, d]); // forwarded flats are not read again
  assert.equal(after.items.length, 0);
  assert.deepEqual(after.stats.gone, [b]);
  assert.deepEqual(st.seen, { 'w:1': 1 });
});

test('favourites: the copy has only fields Discord accepts', () => {
  const id = idAt(NOW);
  const { items } = E.pickFavourites([{ id }], [stored([react('👍')], 'Schöne Wohnung')], { posts: { [id]: post(NOW, 'w:1') } });
  assert.deepEqual(items[0].payload, {
    embeds: [{ title: 'Schöne Wohnung', url: 'https://example.org/1', color: 1, fields: [{ name: 'Miete', value: '€ 700', inline: false }], footer: { text: 'f' }, thumbnail: { url: 'https://example.org/a.jpg' } }],
    allowed_mentions: { parse: [] },
  });
});

test('favourites: the poll does not overlap the digest, whose static data it would overwrite', () => {
  const cronOf = (name) => workflow.nodes.find((n) => n.name.startsWith(name)).parameters.rule.interval[0].expression;
  assert.equal(cronOf('Daily'), '30 7 * * *');
  assert.equal(cronOf('Favourites ('), '*/10 8-23 * * *');
  assert.ok(workflow.settings.executionTimeout <= 30 * 60);
});

// Runs the Code nodes of the built workflow like n8n does (function body with $, $input, $getWorkflowStaticData, $execution),
// so the glue between the nodes is tested too.
test('workflow: the Code nodes run end to end on the fixtures', async () => {
  const outputs = {};
  const staticData = {};
  let mode = 'production';
  const run = async (name, input) => {
    const fn = new Function('$', '$input', '$getWorkflowStaticData', '$execution', 'console', `return (async () => {\n${node(name).parameters.jsCode}\n})();`);
    const $ = (n) => ({ all: () => outputs[n] });
    const quiet = { log() {}, warn() {} };
    outputs[name] = await fn($, { all: () => input }, () => staticData, { mode }, quiet);
    return outputs[name];
  };
  const http = (items, answer) => items.map((it, i) => ({ json: answer(it.json, i), pairedItem: { item: i } }));

  const reqs = await run('Build requests', []);
  assert.equal(reqs.length, 11); // derStandard disabled
  outputs['Fetch sources'] = http(reqs, (r) => ({ statusCode: 200, body: FIXTURES[r.source] }));
  const geo = await run('Geocode requests', outputs['Fetch sources']);
  assert.ok(geo.length >= 1);
  outputs['Fetch geocodes'] = http(geo, (r) => (r.source === 'none' ? { error: 'none' } : { statusCode: 200, body: '[{"lat":"48.3062","lon":"14.2893"}]' }));
  const overview = (items) => fieldOf(items[0].json.payload.embeds[0], 'Favoriten');
  mode = 'test';
  assert.match(overview(await run('Evaluate', outputs['Fetch geocodes'])), /Testlauf/);
  mode = 'production';
  const msgs = await run('Evaluate', outputs['Fetch geocodes']);
  assert.match(overview(msgs), /👍 auf eine Wohnung/);
  assert.ok(msgs.length >= 2);
  assert.ok(msgs.every((m) => m.json.payload && Array.isArray(m.json.keys)));
  const now = new Date();
  const res = await run('Commit posted', http(msgs, (_, i) => ({ statusCode: 200, body: JSON.stringify({ id: idAt(now, i) }) })));
  assert.deepEqual(res[0].json, { sent: msgs.length, failed: 0 });
  assert.ok(Object.keys(staticData.seen).length > 10);
  assert.ok(Object.keys(staticData.geocache).length >= 1);

  // the favourites branch reads the posted messages; the second one has a thumbs-up
  const seen = { ...staticData.seen };
  const favourite = idAt(now, 2);
  const poll = async () => {
    const checks = await run('Favourite checks', []);
    const picked = await run('Pick favourites', http(checks, ({ id }) => stored(id === favourite ? [react('👍')] : undefined)));
    return { checks, picked, done: picked.length ? await run('Commit favourites', http(picked, () => ({ statusCode: 200, body: '{}' }))) : [] };
  };
  const first = await poll();
  assert.equal(first.checks.length, msgs.length - 1);
  assert.deepEqual(first.done[0].json, { sent: 1, failed: 0 });
  const second = await poll();
  assert.equal(second.checks.length, msgs.length - 2);
  assert.equal(second.picked.length, 0);
  assert.deepEqual(staticData.seen, seen);
});

// n8n does not allow an expression in sendBody/sendHeaders: it strips the "=" and drops the fields that depend on them,
// so the ImmoScout24 POST went out without a body (HTTP 400) on 2026-12-20.
test('workflow: HTTP nodes have static switches and send the request bodies', () => {
  const httpNodes = workflow.nodes.filter((n) => n.type === 'n8n-nodes-base.httpRequest');
  assert.equal(httpNodes.length, 5);
  assert.equal(node('Read reactions').parameters.method, 'GET');
  for (const { name, parameters: p } of httpNodes.filter((n) => n.name !== 'Read reactions')) {
    assert.equal(p.sendBody, true, `${name}: sendBody`);
    if ('sendHeaders' in p) assert.equal(p.sendHeaders, true, `${name}: sendHeaders`);
    assert.equal(p.specifyBody, 'json', `${name}: specifyBody`);
  }
  const bodyOf = (json) => new Function('$json', `return ${node('Fetch sources').parameters.jsonBody.replace(/^=\{\{|\}\}$/g, '')}`)(json);
  const reqs = E.buildRequests(CONFIG);
  const posts = reqs.filter((r) => r.method === 'POST');
  assert.deepEqual(posts.map((r) => r.source), ['immoscout']);
  assert.equal(JSON.parse(bodyOf(posts[0])).operationName, 'findPropertiesByParams');
  for (const r of reqs.filter((x) => x.method === 'GET')) assert.equal(bodyOf(r), '""'); // n8n sends no body for ""
});

test('workflow: Discord URL comes from the env var, never inline', () => {
  const text = JSON.stringify(workflow);
  assert.ok(!/discord(app)?\.com\/api\/webhooks/.test(text));
  assert.equal(node('Discord post').parameters.url, '={{ $env.APARTMENT_HUNT_DISCORD_WEBHOOK_URL }}?wait=true');
  assert.equal(node('Read reactions').parameters.url, '={{ $env.APARTMENT_HUNT_DISCORD_WEBHOOK_URL }}/messages/{{ $json.id }}');
  assert.equal(node('Favourites post').parameters.url, '={{ $env.APARTMENT_HUNT_FAVOURITES_WEBHOOK_URL }}?wait=true');
  assert.equal(workflow.settings.timezone, 'Europe/Vienna');
});
