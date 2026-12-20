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
  -> Commit posted       marks the listings of accepted messages as seen, keeps the message ids

Every 10 minutes, 08:00-23:50
  -> Favourite checks    messages to look at
  -> Read reactions      one GET per message, every 1.2 s
  -> Pick favourites     the ones with a thumbs-up
  -> Favourites post     $env.APARTMENT_HUNT_FAVOURITES_WEBHOOK_URL
  -> Commit favourites   marks them as forwarded
```

The HTTP Request nodes need a static `sendBody: true`: n8n allows no expression there and drops the body fields otherwise.

Code nodes in n8n 2.x cannot make HTTP requests, so all fetching happens in HTTP Request nodes. Listings count as seen
only after Discord accepted their message, so a failed post comes again the next day. Seen keys and the geocode cache
are stored in the workflow static data. Static data is saved only by production executions, not by manual test runs.

## Digest

- The first message is the overview:
  - flats per group, per move-in marker, and the sources (✅ ok, ❌ failed with the reason). A site that changes its HTML or
    blocks the request shows up here instead of failing silently
  - the best 5 new flats with links (`topList`)
  - the criteria and how the flats are sorted
- It is posted even on days with nothing new (`postWhenEmpty`).
- Then up to 25 new flats (`maxPerDigest`), one message each, in the groups green, yellow, red. The heading of a group is
  the text above its first flat. The rest stays unseen and is posted the next day, so the first run takes a few days to
  work through what is already online. See [Colours and order](#colours-and-order).
- Each flat shows (title: rooms, size, Gesamtmiete, EUR/m², area):
  - when it is free ("Bezug ab"), see [Move-in](#move-in)
  - the missing and unknown criteria (yellow and red)
  - Gesamtmiete and EUR/m²
  - one-off money: Eigenmittel, Kaution, Provision
  - outdoor space
  - area, or the distance to it
  - walking distance to Linz Hbf
  - a busy-street warning, and flags such as Mietkauf, befristet and Lift
- The same flat on two portals is posted once, with "(auch …)". It is matched by postcode and area, by the exact rent, by being close with a similar rent, or by the same long title.

## Colours and order

| Colour | Meaning |
|---|---|
| 🟢 green | all criteria met |
| 🟡 yellow | 1 or 2 missing, or something is unknown |
| 🔴 red | 3 or more missing (`criteria.redFrom`) |

- **Criteria:**
  - Gesamtmiete up to €800 (`filter.targetRent`)
  - up to 14 €/m² (`criteria.maxPricePerM2`)
  - in a wanted area, or at most 0.7 km outside it (`score.zoneNearKm`)
  - 45-65 m²
  - at least 2 rooms, or 1 room from 48 m² (`filter.oneRoomMinArea`)
  - modern or renovated
  - a lift, unless the flat is on the ground floor
- **Unknown** means the listing does not say. It is named on the flat and prevents green, but does not count as missing, so
  it never makes a flat red. Most list pages say nothing about the condition, so "modern" is often unknown.
- The lift is the exception: few listings mention one, so an unknown lift is named but does not prevent green. "ohne Lift"
  counts as missing.
- willhaben puts flats with a hidden address on one point per postcode (`postcodePoints`). These count as location unknown,
  unless the text names an area.
- **Order:** green, yellow, red. Inside a colour by "Gesamt": 40 % €/m² (11 €/m² or less = 100 points, 17 or more = 0),
  40 % the score below, 20 % for a move-in close to the target. Flats without a price or size come last in their colour.
- Outdoor space, lift, distance to Hbf, a busy street, Provision and befristet change the score, not the colour.

## Move-in

The target is October 2027 (`moveIn.target`).

| Marker | Meaning |
|---|---|
| 🎯 | close: August to December 2027 (`monthsBefore`, `monthsAfter`) |
| ⏪ | free earlier, with the number of months before the target |
| ⚡ | free now |
| ⏩ | free later |
| ❔ | unknown |

- Close flats get 20 % of "Gesamt" (`moveIn.weight`). Nothing is filtered out, and the colour does not depend on it.
- Nothing is guessed. "nach Vereinbarung", a month without a year or only "2027" stays unknown and is shown as written.
- Only GWG lists a date for every flat. willhaben, ImmoScout24 and WAG only have what the title or the teaser text says
  (the ImmoScout24 search has no availability field). The other lists say nothing, so most flats are ❔.

## Favourites

A 👍 (any skin tone, from anyone) on a flat copies it to the favourites channel, once per flat.

- Each flat is its own message, so a reaction belongs to one flat. Only the overview notifies; flats are posted silently.
- Webhooks get no reaction events. Every 10 minutes between 08:00 and 23:50 the workflow reads its own messages back
  (`GET /webhooks/{id}/{token}/messages/{message id}`) and looks at `reactions`. No bot is needed.
- Messages of the last 2 days are read every time, older ones every 2 hours, up to 14 days (`favourites` in `config.js`).
- A flat counts as forwarded only after Discord accepted the copy. A failed one is tried again by the next run.
- The message ids are in the same workflow static data as the seen list, and the later of two overlapping runs would win.
  So the polling hours stay clear of the digest. Start a CLI run of the digest between two polls.
- Runs started in the editor save no static data: 👍 on their messages does nothing, and the overview says so.

## Filter and score (`config.js`)

- **Hard filter:**
  - postcode 4020 or 4040
  - 45-65 m² and at least 2 rooms, or 1 room from 48 m² (listings without a room count are kept)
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
   [`../sealed-secrets/n8n-apartment-hunt-sealed.yml`](../sealed-secrets/n8n-apartment-hunt-sealed.yml), env vars
   `APARTMENT_HUNT_DISCORD_WEBHOOK_URL` and `APARTMENT_HUNT_FAVOURITES_WEBHOOK_URL`) is synced by ArgoCD. n8n reads it through `main.extraSecretNamesForEnvFrom` in
   [`../values.yml`](../values.yml). After the first sync: `kubectl -n automation rollout restart deploy/n8n`.
2. Import the workflow once: n8n editor, Workflows, Import from file, `workflows/apartment-hunt-linz.json`.
3. Run it once with "Manual run" to check it, then activate it. Only activated (production) runs save the seen list, so
   manual runs post the same flats again.
