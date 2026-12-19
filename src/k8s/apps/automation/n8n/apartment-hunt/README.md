# Apartment hunt Linz

n8n workflow [`../workflows/apartment-hunt-linz.json`](../workflows/apartment-hunt-linz.json) ("Apartment hunt Linz").
Once a day at 07:30 (Europe/Vienna) it collects rental flats in Linz from the non-profit housing providers
(Genossenschaften) and the large portals. It keeps the flats that match the filter, scores them, and posts the new ones as
a digest to a Discord channel.

The workflow JSON is generated. Do not edit it in the n8n editor:

```bash
node src/k8s/apps/automation/n8n/apartment-hunt/build.mjs          # writes the workflow JSON
node src/k8s/apps/automation/n8n/apartment-hunt/build.mjs --check  # fails if the JSON is out of date
node --test src/k8s/apps/automation/n8n/apartment-hunt/tests/      # offline tests on captured responses
```

| File | What |
|---|---|
| [`config.js`](./config.js) | All settings: schedule, filter, scoring, wanted areas, busy streets, sources |
| [`apartment-hunt-eval.js`](./apartment-hunt-eval.js) | Logic: source parsers, filter, score, dedupe, Discord payloads. Pure functions, pasted into the Code nodes |
| [`build.mjs`](./build.mjs) | Builds the workflow JSON from the two files above |
| [`tests/`](./tests) | `node:test` tests, fixtures trimmed from the real responses of 2026-12-19 (listing data only, no contact data) |

## Flow

```text
Daily 07:30 / Manual run
  -> Build requests      one item per source URL
  -> Fetch sources       HTTP Request, one request every 2.5 s, never throws
  -> Geocode requests    candidates with a street and house number but no coordinates (cached 180 days)
  -> Fetch geocodes      Nominatim (OpenStreetMap), one request every 1.2 s
  -> Evaluate            parse, filter, score, dedupe across sources, pack Discord messages
  -> Discord post        $env.APARTMENT_HUNT_DISCORD_WEBHOOK_URL
  -> Commit posted       marks the listings of accepted messages as seen
```

Code nodes in n8n 2.x cannot make HTTP requests, so all fetching happens in HTTP Request nodes. Listings count as seen
only after Discord accepted their message, so a failed post comes again the next day. Seen keys and the geocode cache
are stored in the workflow static data. Static data is saved only by production executions, not by manual test runs.

## Digest

- The first embed is a header: counts, and one line per source (✅ ok, ❌ failed with the reason). A site that changes its
  HTML or blocks the request shows up here instead of failing silently. The header is posted even on days with
  nothing new (`postWhenEmpty`).
- Then up to 25 new flats (`maxPerDigest`), best score first. The rest stays unseen and is posted the next day. The first
  run therefore takes a few days to work through what is already online.
- Each flat shows:
  - Gesamtmiete and EUR/m²
  - one-off money: Eigenmittel, Kaution, Provision
  - outdoor space
  - area, or the distance to it
  - walking distance to Linz Hbf
  - a busy-street warning, and flags such as Mietkauf, befristet and Lift
- The same flat on two portals is posted once, with "(auch …)". It is matched by postcode and area, by the exact rent, or
  by being close with a similar rent.

## Filter and score (`config.js`)

- **Hard filter:**
  - postcode 4020 or 4040
  - 45-65 m² and at least 2 rooms (listings without a room count are kept)
  - Gesamtmiete up to €900
  - known Eigenmittel up to €10,000
- **Gesamtmiete** means net rent + Betriebskosten + USt, without heating or electricity. ImmoScout24 and WAG give only the
  rent incl. heating. For those the Gesamtmiete is estimated as that minus 1.70 €/m² (`heatingPerM2`) and shown with "≈".
- **Non-profit flats** without size or price are kept and posted with "?", because there are few of them. This applies to
  LAWOG, Familie and BRW, which publish only an index.
- **Score (0-100):**
  - rent up to €800 gets full points
  - EUR/m²
  - inside a wanted area (half points up to 700 m outside it)
  - balcony, loggia or terrace
  - modern or renovated
  - lift
  - near Hbf
  - non-profit provider
  - points off for a busy street, Provision and befristet
- **Areas:** circles around points checked on OpenStreetMap: Innenstadt, Landstraße West, Froschberg, Ars Electronica /
  Alt-Urfahr, Magdalena. Listings without coordinates are matched by district keywords.
- **Busy streets:** a hand-made list of arterial roads. It is a heuristic: it checks the street name only, not the side of
  the building.

## Sources

All checked with curl and Node on 2026-12-19. One list page per source, no detail pages.

| Source | Request | Data |
|---|---|---|
| GWG | WP-ImmoMakler list `/immobilien/?vermarktungsart=miete&typ=wohnung` | Gesamtmiete, area, rooms, coordinates |
| WAG | Justimmo list, cities 4020/4030/4040 | rent incl. heating, area, rooms (no street) |
| Neue Heimat OÖ | inline `arTrans` JS objects (slow, 90 s timeout) | monthly without heating, Eigenmittel, area, rooms |
| WSG | list pages 1-3 (`art[]=miete`), Linz only | price incl. BK, area (site bug 7.776 = 77.76 handled), rooms |
| Familie, LAWOG | GeoJSON `pointData` of all free flats | index only: address, coordinates |
| BRW | WordPress REST `estate_property` (Linz, Miete) | index only: title, link |
| willhaben | search page `__NEXT_DATA__` (server-side filter) | Gesamtmiete, area, rooms, coordinates, outdoor space |
| ImmoScout24 | internal GraphQL `/portal/graphql` | rent incl. heating, area, rooms, blurred coordinates, badges |
| derStandard | **disabled** | see below |

Not included:

- **derStandard Immobilien:** its AWS WAF answers Node clients (and so n8n) with a bot challenge: HTTP 202,
  `x-amzn-waf-action: challenge`. The workflow does not try to get around that. The parser and its tests stay; set
  `enabled: true` if a run from n8n ever gets a 200. Its flats are mostly on willhaben and ImmoScout24 too.
- **OÖ Wohnbau:** in Linz it currently has only Mietkauf and Eigentum. Its search is a signed TYPO3 POST. Its flats also
  show up on ImmoScout24.
- **EBS:** different list markup, and nothing in Linz on 2026-12-19.
- **GIWOG, Lebensräume:** nothing in Linz on 2026-12-19. GIWOG's filter form is HMAC-signed.

Fragility: willhaben and ImmoScout24 forbid automated access in their terms. The workflow makes one request each per
day. ImmoScout24's GraphQL schema is internal and can change without notice. When a parser breaks, the header shows
`parse: …`. Capture a new response, update the parser and the fixture, then rebuild.

## Setup

1. Secret: `n8n-apartment-hunt` (SealedSecret
   [`../sealed-secrets/n8n-apartment-hunt-sealed.yml`](../sealed-secrets/n8n-apartment-hunt-sealed.yml), env var
   `APARTMENT_HUNT_DISCORD_WEBHOOK_URL`) is synced by ArgoCD. n8n reads it through `main.extraSecretNamesForEnvFrom` in
   [`../values.yml`](../values.yml). After the first sync: `kubectl -n automation rollout restart deploy/n8n`.
2. Import the workflow once: n8n editor, Workflows, Import from file, `workflows/apartment-hunt-linz.json`.
3. Run it once with "Manual run" to check it, then activate it. Only activated (production) runs save the seen list, so
   manual runs post the same flats again.
