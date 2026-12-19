// Builds ../workflows/apartment-hunt-linz.json from apartment-hunt-eval.js, so the logic exists once and is tested.
// All settings are the CONFIG block below; the generated JSON is the only thing imported into n8n, nothing is set by
// hand in the editor. Only the Discord webhook URL is a secret: env var APARTMENT_HUNT_DISCORD_WEBHOOK_URL
// (SealedSecret ../sealed-secrets/n8n-apartment-hunt-sealed.yml).
//   node src/k8s/apps/automation/n8n/apartment-hunt/build.mjs          writes the workflow
//   node src/k8s/apps/automation/n8n/apartment-hunt/build.mjs --check  fails if the committed file is out of date
import { readFileSync, writeFileSync } from 'node:fs';

const dir = new URL('.', import.meta.url);
const evalSource = readFileSync(new URL('apartment-hunt-eval.js', dir), 'utf8').trimEnd();
const WEBHOOK_ENV = 'APARTMENT_HUNT_DISCORD_WEBHOOK_URL';

// Documented in README.md next to this file. Edit, rebuild, test, commit, re-import.
const CONFIG = readFileSync(new URL('config.js', dir), 'utf8').trimEnd();
const cfg = new Function(`${CONFIG}\nreturn CONFIG;`)();

const pairing = `
// the HTTP Request node answers one item per request, in order; pairedItem tells which request an item belongs to
const pair = (requests, inputs) => {
  const out = requests.map(() => null);
  inputs.forEach((item, pos) => {
    const idx = item.pairedItem && typeof item.pairedItem.item === 'number' ? item.pairedItem.item : pos;
    out[idx] = item.json;
  });
  return out;
};
// the dummy request keeps the chain running when there is nothing to fetch; it is never evaluated
const real = (items) => items.map((i) => i.json).filter((r) => r.source !== 'none');
const NONE = { source: 'none', label: 'none', url: 'http://127.0.0.1:9/none', headers: {} };
`;

const glueBuild = `
const requests = buildRequests(CONFIG);
console.log('requests: ' + requests.length + ' (' + [...new Set(requests.map((r) => r.label))].join(', ') + ')');
return requests.map((json) => ({ json }));
`;

const glueGeocode = `${pairing}
const requests = $('Build requests').all().map((i) => i.json);
const responses = pair(requests, $input.all());
const { listings, warnings } = collect(requests, responses, CONFIG);
const cache = ($getWorkflowStaticData('global').geocache) || {};
// geocode only what can pass the filter: saves Nominatim requests
const candidates = listings.filter((l) => !rejectReason(l, CONFIG));
const geo = geocodeRequests(candidates, CONFIG, cache);
console.log('listings ' + listings.length + ', candidates ' + candidates.length + ', geocode requests ' + geo.length);
for (const w of warnings) console.warn(w);
return (geo.length ? geo : [NONE]).map((json) => ({ json }));
`;

const glueEvaluate = `${pairing}
const requests = $('Build requests').all().map((i) => i.json);
const responses = pair(requests, $('Fetch sources').all());
const geoAll = $('Geocode requests').all().map((i) => i.json);
const geoResponses = pair(geoAll, $input.all());
const geoRequests = geoAll.filter((r) => r.source !== 'none');
const geoAnswers = geoResponses.filter((_, i) => geoAll[i].source !== 'none');
const { items, warnings, stats } = evaluate(requests, responses, geoRequests, geoAnswers, CONFIG, $getWorkflowStaticData('global'), new Date());
for (const w of warnings) console.warn(w);
console.log('scanned ' + stats.scanned + ', matching ' + stats.matching + ', new ' + stats.fresh + ', failed sources ' + stats.failed + ', rejected ' + JSON.stringify(stats.rejected) + ', messages ' + items.length);
return items;
`;

const glueCommit = `${pairing}
const messages = $('Evaluate').all().map((i) => i.json);
const results = pair(messages, $input.all());
const { sent, failed } = commit(messages, results, $getWorkflowStaticData('global'), new Date(), CONFIG);
if (failed > 0) console.warn(failed + ' Discord message(s) failed: their listings stay unseen and come again tomorrow');
console.log('Discord messages sent ' + sent + ', failed ' + failed);
return [{ json: { sent, failed } }];
`;

const code = (name, id, position, body) => ({
  parameters: { jsCode: evalSource + '\n\n' + CONFIG + '\n' + body },
  id, name, type: 'n8n-nodes-base.code', typeVersion: 2, position,
});

const http = (name, id, position, parameters) => ({
  parameters, id, name, type: 'n8n-nodes-base.httpRequest', typeVersion: 4.2, position, onError: 'continueRegularOutput',
});

const fetchNode = (name, id, position, intervalMs, timeoutMs) => http(name, id, position, {
  method: '={{ $json.method || "GET" }}',
  url: '={{ $json.url || "http://127.0.0.1:9/none" }}',
  sendHeaders: true,
  specifyHeaders: 'json',
  jsonHeaders: '={{ JSON.stringify($json.headers || {}) }}',
  sendBody: '={{ !!$json.body }}',
  contentType: 'raw',
  rawContentType: '={{ $json.bodyContentType || "application/x-www-form-urlencoded" }}',
  body: '={{ $json.body || "" }}',
  options: {
    timeout: timeoutMs,
    batching: { batch: { batchSize: 1, batchInterval: intervalMs } },
    response: { response: { fullResponse: true, neverError: true, responseFormat: 'text', outputPropertyName: 'body' } },
  },
});

const discordNode = (name, id, position) => http(name, id, position, {
  method: 'POST',
  url: `={{ $env.${WEBHOOK_ENV} }}`,
  sendBody: true,
  specifyBody: 'json',
  jsonBody: '={{ JSON.stringify($json.payload) }}',
  options: {
    timeout: 20000,
    batching: { batch: { batchSize: 1, batchInterval: 2000 } },
    // neverError: a 429 or 5xx is an answer like any other; "Commit posted" leaves that message unseen, so the next
    // run posts it again. No retryOnFail: n8n retries the node with all items and would post accepted messages twice.
    response: { response: { fullResponse: true, neverError: true, responseFormat: 'text', outputPropertyName: 'body' } },
  },
});

const id = (n) => `a9a70001-${n.toString(16).padStart(4, '0')}-4a00-8000-${n.toString(16).padStart(12, '0')}`;
const TRIGGER = `Daily (cron ${cfg.schedule.cron})`;
const chain = ['Build requests', 'Fetch sources', 'Geocode requests', 'Fetch geocodes', 'Evaluate', 'Discord post', 'Commit posted'];
const connections = {
  [TRIGGER]: { main: [[{ node: 'Build requests', type: 'main', index: 0 }]] },
  'Manual run': { main: [[{ node: 'Build requests', type: 'main', index: 0 }]] },
};
chain.slice(0, -1).forEach((n, i) => { connections[n] = { main: [[{ node: chain[i + 1], type: 'main', index: 0 }]] }; });

const workflow = {
  name: 'Apartment hunt Linz',
  nodes: [
    {
      parameters: { rule: { interval: [{ field: 'cronExpression', expression: cfg.schedule.cron }] } },
      id: id(1), name: TRIGGER, type: 'n8n-nodes-base.scheduleTrigger', typeVersion: 1.2, position: [0, 0],
    },
    { parameters: {}, id: id(2), name: 'Manual run', type: 'n8n-nodes-base.manualTrigger', typeVersion: 1, position: [0, 200] },
    code('Build requests', id(3), [240, 0], glueBuild),
    fetchNode('Fetch sources', id(4), [480, 0], cfg.requestIntervalMs, cfg.requestTimeoutMs),
    code('Geocode requests', id(5), [720, 0], glueGeocode),
    fetchNode('Fetch geocodes', id(6), [960, 0], cfg.geocode.intervalMs, 30000),
    code('Evaluate', id(7), [1200, 0], glueEvaluate),
    discordNode('Discord post', id(8), [1440, 0]),
    code('Commit posted', id(9), [1680, 0], glueCommit),
  ],
  connections,
  settings: { executionOrder: 'v1', executionTimeout: 1200, timezone: cfg.timezone },
  active: false,
};

const text = JSON.stringify(workflow, null, 2) + '\n';
const target = new URL('../workflows/apartment-hunt-linz.json', dir);

if (process.argv.includes('--check')) {
  let current = '';
  try {
    current = readFileSync(target, 'utf8');
  } catch {
    // a missing file counts as out of date
  }
  if (current !== text) {
    console.error('workflows/apartment-hunt-linz.json is out of date: run node src/k8s/apps/automation/n8n/apartment-hunt/build.mjs');
    process.exit(1);
  }
  console.log('apartment hunt workflow json is up to date');
} else {
  writeFileSync(target, text);
  console.log('wrote workflows/apartment-hunt-linz.json');
}
