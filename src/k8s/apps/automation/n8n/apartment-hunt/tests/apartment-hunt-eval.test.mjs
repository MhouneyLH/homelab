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
    const e = out.items[0].json.payload.embeds[1];
    assert.match(e.footer.text, /willhaben \(auch ImmoScout24\)/); // the exact rent wins
    assert.ok(out.items[0].json.keys.includes('immoscout:i') && out.items[0].json.keys.includes('willhaben:w'));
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
  assert.equal(out.items.length, 2); // header + 19 listings in two messages
  assert.ok(out.items.every((i) => i.json.payload.embeds.length <= 10));
  const embeds = out.items.flatMap((i) => i.json.payload.embeds);
  assert.match(embeds[0].title, /^Wohnungs-Digest Linz, 19\.12\.2026$/);
  assert.match(embeds[0].fields[0].value, /✅ GWG: 4/);
  // GWG Hittmairstraße and the BRW index entry (no price) are in the digest
  assert.ok(embeds.some((e) => /^€ 618 · 55 m² · 2 Zi/.test(e.title) && /GWG/.test(e.footer.text)));
  assert.ok(embeds.some((e) => /^BRW: .*Drouotstraße 8/.test(e.title)));
  // Pfarrplatz 11 Top 4 is on derStandard and ImmoScout24: shown once, with the exact rent of derStandard
  const pfarr = embeds.filter((e) => /Pfarrplatz 11/.test(e.description || ''));
  assert.equal(pfarr.length, 1);
  assert.match(pfarr[0].footer.text, /derStandard \(auch ImmoScout24\)/);
  // "1 MONAT MIETFREI" (55.07 m²) is on both too
  assert.equal(embeds.filter((e) => /MIETFREI/.test(e.description || '')).length, 1);
  for (const i of out.items) assert.deepEqual(E.validatePayload(i.json.payload), []);
  for (const i of out.items) assert.deepEqual(i.json.payload.allowed_mentions, { parse: [] });
  const scores = embeds.slice(1).map((e) => Number(e.footer.text.match(/Score (\d+)/)[1]));
  assert.deepEqual(scores, [...scores].sort((a, b) => b - a));
});

test('commit marks only accepted messages as seen; the next day posts only new listings', () => {
  const reqs = requests();
  const st = {};
  const day1 = E.evaluate(reqs, answers(reqs), [], [], ALL, st, NOW);
  const msgs = day1.items.map((i) => i.json);
  const r = E.commit(msgs, [{ statusCode: 204 }, { statusCode: 429 }], st, NOW, CONFIG);
  assert.deepEqual(r, { sent: 1, failed: 1 });
  const day2 = E.evaluate(reqs, answers(reqs), [], [], ALL, st, new Date(NOW.getTime() + 86400000));
  assert.equal(day2.stats.fresh, msgs[1].payload.embeds.length); // the failed message comes again
  E.commit(day2.items.map((i) => i.json), day2.items.map(() => ({ statusCode: 204 })), st, NOW, CONFIG);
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

// Runs the Code nodes of the built workflow like n8n does (function body with $, $input, $getWorkflowStaticData),
// so the glue between the nodes is tested too.
test('workflow: the Code nodes run end to end on the fixtures', async () => {
  const outputs = {};
  const staticData = {};
  const run = async (name, input) => {
    const fn = new Function('$', '$input', '$getWorkflowStaticData', 'console', `return (async () => {\n${node(name).parameters.jsCode}\n})();`);
    const $ = (n) => ({ all: () => outputs[n] });
    const quiet = { log() {}, warn() {} };
    outputs[name] = await fn($, { all: () => input }, () => staticData, quiet);
    return outputs[name];
  };
  const http = (items, answer) => items.map((it, i) => ({ json: answer(it.json), pairedItem: { item: i } }));

  const reqs = await run('Build requests', []);
  assert.equal(reqs.length, 11); // derStandard disabled
  outputs['Fetch sources'] = http(reqs, (r) => ({ statusCode: 200, body: FIXTURES[r.source] }));
  const geo = await run('Geocode requests', outputs['Fetch sources']);
  assert.ok(geo.length >= 1);
  outputs['Fetch geocodes'] = http(geo, (r) => (r.source === 'none' ? { error: 'none' } : { statusCode: 200, body: '[{"lat":"48.3062","lon":"14.2893"}]' }));
  const msgs = await run('Evaluate', outputs['Fetch geocodes']);
  assert.ok(msgs.length >= 1);
  assert.ok(msgs.every((m) => m.json.payload && Array.isArray(m.json.keys)));
  const res = await run('Commit posted', http(msgs, () => ({ statusCode: 204 })));
  assert.deepEqual(res[0].json, { sent: msgs.length, failed: 0 });
  assert.ok(Object.keys(staticData.seen).length > 10);
  assert.ok(Object.keys(staticData.geocache).length >= 1);
});

test('workflow: Discord URL comes from the env var, never inline', () => {
  const text = JSON.stringify(workflow);
  assert.ok(!/discord(app)?\.com\/api\/webhooks/.test(text));
  assert.equal(node('Discord post').parameters.url, '={{ $env.APARTMENT_HUNT_DISCORD_WEBHOOK_URL }}');
  assert.equal(workflow.settings.timezone, 'Europe/Vienna');
});
