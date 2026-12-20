const CONFIG = {
  timezone: 'Europe/Vienna',
  schedule: { cron: '30 7 * * *' }, // one digest a day, 07:30
  postWhenEmpty: true, // also post the header (source status) when nothing new matched, so a broken run is noticed
  topList: 5, // the best new flats, linked in the overview
  maxPerDigest: 25, // best new listings per digest; the rest stays unseen and comes the next day
  minScore: 0, // drop new listings scoring below this (0-100)
  retentionDays: 120, // seen listings are forgotten after this (a relisted flat is posted again)
  maxSeen: 8000,
  requestIntervalMs: 2500, // pause between two source requests (be gentle with the portals)
  requestTimeoutMs: 90000, // Neue Heimat and BRW answer slowly
  userAgent: 'homelab-apartment-hunt/1.0', // for Nominatim (its usage policy wants an identifying agent)
  browserUserAgent: 'Mozilla/5.0 (X11; Linux x86_64; rv:133.0) Gecko/20100101 Firefox/133.0',

  // A thumbs-up on a flat copies it to the favourites channel. Polled, because webhooks get no reaction events.
  // Keep the hours clear of the digest (07:30): both runs save the same static data, the later one would win.
  favourites: {
    cron: '*/10 8-23 * * *',
    everyMinutes: 10, // same as in cron
    days: 14, // reactions on older messages are ignored
    freshDays: 2, olderEveryRuns: 12, // messages older than 2 days are read every 12th run (2 h)
  },

  filter: {
    postcodes: ['4020', '4040'], // 4020 Linz south of the Danube, 4040 Urfahr; add '4030' for Ebelsberg/Kleinmünchen/Pichling
    minArea: 45, maxArea: 65,
    oneRoomMinArea: 48, // a flat with fewer rooms is fine from this size on ("about 50 m²")
    minRooms: 2, // listings without a room count are kept (scored lower)
    targetRent: 800, // full points up to this Gesamtmiete (net + Betriebskosten + USt, without heating/electricity)
    maxRent: 900, // hard limit; above is dropped
    minRent: 250, // below this the "price" is not a monthly rent (parking, Genossenschaftsanteil, ...)
    maxOwnFunds: 10000, // Finanzierungsbeitrag / Eigenmittel; unknown is kept and shown as "?"
    excludeMietkauf: false, // Mietkauf is flagged, not dropped
    excludeTemporary: false, // befristet is flagged and scored lower, not dropped
    heatingPerM2: 1.7, // when a portal gives only the rent incl. heating (ImmoScout24): Gesamtmiete ≈ that - area x this
  },

  // The criteria behind the colours (list: CRITERIA in apartment-hunt-eval.js). Limits not set here come from filter
  // (targetRent, area, rooms) and score (zoneNearKm).
  criteria: {
    maxPricePerM2: 14, // where the score still gives half of the €/m² points
    redFrom: 3, // this many missing criteria make a flat red
  },

  // Wanted move-in month. Only marker and order: never a filter, never a missing criterion.
  moveIn: {
    target: '2027-10',
    monthsBefore: 2, monthsAfter: 2, // August to December 2027 still counts as close
    weight: 0.2, // share of "Gesamt" that only flats close to the target get
  },

  // Points add up to at most 100.
  score: {
    price: 25, // Gesamtmiete <= targetRent: full, maxRent: 0
    pricePerM2: 20, goodPricePerM2: 11, badPricePerM2: 17, // EUR/m² Gesamtmiete
    zone: 20, zoneNearKm: 0.7, // inside a zone: full, up to zoneNearKm outside: half
    outdoor: 12, // Balkon / Loggia / Terrasse / Garten
    rooms: 5,
    modern: 8, // Neubau, Erstbezug, saniert, ... in the text
    lift: 3,
    hbf: 5, hbfNearKm: 1.6, // walking distance to Linz Hbf (trains to Wels / Thalheim)
    nonProfit: 2,
    mainStreetPenalty: 10, commissionPenalty: 5, temporaryPenalty: 5,
  },

  // Wanted areas: circles around points (coordinates from OpenStreetMap / Nominatim, checked 2026-12-19).
  // keywords match the address or district text when a listing has no coordinates, textPattern its description.
  hbf: { lat: 48.29047, lon: 14.29116 },
  // willhaben puts every flat with a hidden address on one point per postcode (seen on 2026-12-20: 17 of 95 flats).
  // That is no location: the flat then counts as "location unknown" unless the text names an area.
  postcodePoints: [{ lat: 48.28815, lon: 14.29235 }, { lat: 48.32677, lon: 14.29102 }, { lat: 48.25, lon: 14.32567 }],
  zones: [
    { name: 'Innenstadt', lat: 48.30576, lon: 14.28680, radiusKm: 0.8, textPattern: 'innenstadt\\s?-?\\s?(wohnung|lage)', keywords: ['Innere Stadt', 'Innenstadt', 'Altstadt', 'Hauptplatz', 'Linz-Zentrum'] },
    { name: 'Landstraße West', lat: 48.29900, lon: 14.28620, radiusKm: 0.6, maxLon: 14.2920, keywords: ['Neustadtviertel', 'Römerberg', 'Volksgarten'] },
    { name: 'Froschberg', lat: 48.28945, lon: 14.27802, radiusKm: 1.0, keywords: ['Froschberg'] },
    { name: 'Ars Electronica / Alt-Urfahr', lat: 48.30989, lon: 14.28460, radiusKm: 0.8, keywords: ['Alt-Urfahr', 'Urfahr Zentrum', 'Ars Electronica'] },
    { name: 'Magdalena', lat: 48.33647, lon: 14.30041, radiusKm: 1.1, keywords: ['Magdalena', 'St. Magdalena', 'Katzbach'] },
  ],

  // Busy roads (arterials, B-roads, heavy tram/bus); a listing on one gets a warning and fewer points. Heuristic.
  mainStreets: [
    'Wiener Straße', 'Waldeggstraße', 'Unionstraße', 'Kärntnerstraße', 'Humboldtstraße', 'Gruberstraße', 'Dinghoferstraße',
    'Landwiedstraße', 'Salzburger Straße', 'Untere Donaulände', 'Obere Donaulände', 'Rudolfstraße', 'Freistädter Straße',
    'Leonfeldner Straße', 'Mühlkreisbahnstraße', 'Hauptstraße', 'Linke Brückenstraße', 'Wildbergstraße', 'Prinz-Eugen-Straße',
    'Hafenstraße', 'Goethestraße', 'Blütenstraße', 'Ferihumerstraße', 'Bahnhofstraße', 'Wienerstraße', 'Kapuzinerstraße',
    'Römerstraße', 'Muldenstraße', 'Ziegeleistraße',
  ],

  geocode: {
    enabled: true,
    url: 'https://nominatim.openstreetmap.org/search', // usage policy: max 1 request/s, identifying User-Agent, results cached
    intervalMs: 1200,
    maxPerRun: 40,
    cacheDays: 180,
  },

  // One request each (all results fit one page). The portals filter on the server; Evaluate filters again.
  // ImmoScout24 and derStandard filter on the rent incl. heating, so their limits are looser.
  sources: [
    // non-profit providers (Genossenschaften). One list page each, no detail pages.
    { id: 'gwg', label: 'GWG', url: 'https://www.gwg-linz.at/immobilien/?post_type=immomakler_object&vermarktungsart=miete&typ=wohnung' },
    { id: 'wag', label: 'WAG', url: 'https://www.wag.at/aktuelle-projekte/immobiliensuche?filters%5BtransferTypes%5D%5B%5D=rent&filters%5BestateTypes%5D%5B%5D=2&filters%5Bcities%5D%5B%5D=4020%7C4030%7C4040' },
    { id: 'neueheimat', label: 'Neue Heimat OÖ', url: 'https://www.neue-heimat-ooe.at/immobilien/aktuelle-wohnungsangebote' },
    { id: 'wsg', label: 'WSG', url: [1, 2, 3].map((n) => `https://www.wsg.at/zuhause-finden/wohnung-suchen/?art%5B%5D=miete&seite=${n}`) },
    { id: 'familie', label: 'Familie', url: 'https://www.familie-linz.at/de/wohnungen/' },
    { id: 'lawog', label: 'LAWOG', url: 'https://www.lawog.at/de/wohnungen/' },
    { id: 'brw', label: 'BRW', accept: 'application/json', url: 'https://www.brw.at/wp-json/wp/v2/estate_property?per_page=100&property_city=171&property_action_category=59&_fields=id,link,title,modified,class_list' },
    // private portals
    {
      id: 'willhaben', label: 'willhaben',
      url: 'https://www.willhaben.at/iad/immobilien/mietwohnungen/oberoesterreich/linz?rows=200&page=1&sort=1&PRICE_TO=900&ESTATE_SIZE/LIVING_AREA_FROM=45&ESTATE_SIZE/LIVING_AREA_TO=65&NO_OF_ROOMS_BUCKET=1X1&NO_OF_ROOMS_BUCKET=2X2&NO_OF_ROOMS_BUCKET=3X3&NO_OF_ROOMS_BUCKET=4X4&NO_OF_ROOMS_BUCKET=5X5',
    },
    {
      id: 'immoscout', label: 'ImmoScout24', method: 'POST', accept: 'application/json', bodyContentType: 'application/json',
      url: 'https://www.immobilienscout24.at/portal/graphql',
      // internal GraphQL API of the site; from/size/prices must be strings
      body: JSON.stringify({
        operationName: 'findPropertiesByParams',
        query: 'query findPropertiesByParams($params: SearchParamsInput) { findPropertiesByParams(params: $params) { hits { displayType exposeId links { absoluteURL } addressString primaryPrice primaryArea numberOfRooms headline isPrivate isSocialHousing dateCreated meta typedBadges { ... on BadgeRegular { type details { value } } } location { ... on CircleLocation { type lat lon radius } ... on PointLocation { type lat lon } } realtorContact { company } ... on RegularListing { primaryPictureImageProps(aspectRatio: 1.4) { src } } ... on TopListing { primaryPictureImageProps(aspectRatio: 1.4) { src } } ... on DeveloperLightListing { primaryPictureImageProps(aspectRatio: 1.4) { src } } ... on SmartPremiumListing { primaryPictureImageProps(aspectRatio: 1.4) { src } } ... on DeveloperPremiumListing { primaryPictureImageProps(aspectRatio: 1.4) { src } } ... on DeveloperTopListing { primaryPictureImageProps(aspectRatio: 1.4) { src } } } } }',
        variables: { params: { countryCode: 'AT', estateType: 'APARTMENT', transferType: 'RENT', useType: 'RESIDENTIAL', region: '004001', primaryPriceTo: '1000', primaryAreaFrom: '45', primaryAreaTo: '65', numberOfRoomsFrom: '1', sort: '-dateCreated', from: '0', size: '100' } },
      }),
    },
    {
      // Disabled: on 2026-12-19 its AWS WAF answered Node clients (and so n8n) with a bot challenge (HTTP 202,
      // x-amzn-waf-action: challenge), while curl got the page. Its flats are mostly on willhaben/ImmoScout24 too.
      // The parser stays tested; enable again if a run from n8n shows a 200.
      id: 'derstandard', label: 'derStandard', enabled: false,
      url: 'https://immobilien.derstandard.at/suche/linz/mieten-wohnung?priceTo=1000&areaFrom=45&areaTo=75&roomCountFrom=1&sorting=latest',
    },
  ],
};
