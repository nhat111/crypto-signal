# API Contract (apps/api)

Base URL: `NEXT_PUBLIC_API_BASE_URL` (default `http://localhost:4000` in dev).
All responses are JSON. Market data is open.

**Access key.** When the API has `API_ACCESS_KEY` set, personal routes
(`/api/journal*`, `/api/airdrops/farms*`, `/api/bot/*`, `/api/watches*`) and
every non-GET request need the header `x-api-key: <key>`, else `401 { error }`.
Unset, everything is open. The bot sends the key from the same variable; the
web asks for it once and keeps it in that browser.

## `GET /health`
Returns `{ status: 'ok'|'degraded', version, checks }`. HTTP 200 or 503.

`version` carries `commit` (the build serving, short sha, `null` when no
platform variable is set), `commitSource` (which variable it came from),
`startedAt`, `uptimeMs`, and `schema` (`latest` migration filename,
`appliedAt`, `count`). It is deliberately outside `checks` — a missing
commit variable says nothing about health and must never turn the endpoint
red. This is how you confirm a deploy landed; see DEPLOY.md.

`checks` carries `database`, `symbols`, `symbolFreshness` and `collector`.

`checks.worker` is the collector's heartbeat, republished every 60
seconds into `worker_runtime` because the worker has no HTTP surface:

| `status` | meaning | HTTP |
|---|---|---|
| `no_heartbeat_yet` | never reported — a cold start, not a fault | 200 |
| `ok` | beat is fresh, all three sockets open | 200 |
| `degraded` | beat is fresh, a socket is not open | 200 |
| `stale` | no beat for over 180s — the process may be gone | **503** |
| `error` | the row could not be read | **503** |

Only `stale` and `error` turn the endpoint red. A socket that is
reconnecting is a real problem but a different one, and a probe that goes
red for it stops being believed. When `status` is `stale`, `connections`
is the last thing the worker said rather than what is true now — the row
simply stopped being updated.

Note that this endpoint reports on the whole system, not on the api
process, so it is for external uptime monitoring and not for a platform
healthcheck. See DEPLOY.md.

## `GET /api/status`
Everything needed to answer "is this thing working?" — read by the
dashboard's `/status` page, on demand rather than on a poll, because its
aggregates have no business running on an uptime probe.

```json
{
  "version": { "commit": "ff17908", "commitSource": "RAILWAY_GIT_COMMIT_SHA",
               "startedAt": 0, "uptimeMs": 0,
               "schema": { "latest": "010_job_health.sql", "appliedAt": 0 } },
  "services": [{ "service": "worker", "commit": "aaa1111",
                 "commitSource": "RAILWAY_GIT_COMMIT_SHA", "startedAt": 0 }],
  "collector": [{ "symbol": "BTCUSDT", "lastSnapshotAt": 0, "ageMs": 0 }],
  "outcomes": [{ "horizon": "1h", "resolved": 120, "pending": 8,
                 "resolvableNow": 8, "oldestPendingAt": 0 }],
  "jobs": [{ "jobName": "stablecoin_flow", "lastAttemptAt": 0,
             "lastSuccessAt": null, "consecutiveFailures": 14,
             "lastError": "totalCirculatingUSD: Required" }],
  "worker": { "service": "worker", "lastHeartbeatAt": 0, "ageMs": 12000,
              "connections": { "spot": "open", "futures": "open",
                               "liquidation": "closed" },
              "symbolIngest": { "BTCUSDT": 0, "HYPEUSDT": 0 },
              "memory": { "workerRssMb": 140, "workerPeakRssMb": 230,
                          "containerUsedMb": 380, "containerLimitMb": 512,
                          "containerPeakMb": 470 } | null },
  "serverTime": 0
}
```

`worker.memory` (MB) comes with each heartbeat: the container's cgroup
usage and limit (null where the host exposes no cgroup; the limit falls back
to `MEMORY_LIMIT_MB`), cgroup v2's peak when the kernel has it, and the
worker's own RSS with its highest value since boot. Null from a worker that
predates it.

`version` is the build of the process answering the request — the api.
`services` is every other service, each writing its own build into the
database at boot, because none of them has an HTTP surface to ask. They are
deployed separately, so a commit here that differs from `version.commit`
means that service has not rolled over yet. An empty array means nothing
has started since this was added.

`worker` is the collector's live state, republished every 60 seconds for
the same reason `services` exists — it has no HTTP surface to ask. It is
`null` until the first heartbeat, which is a cold start rather than a
fault. `symbolIngest` is when a candle was last *received* per symbol, stamped
in the websocket handler before any processing. Read against the matching
`collector` entry it separates two failures that look identical from
outside: a recent candle with a stale snapshot puts the fault in the
pipeline, no candle at all puts it upstream. A symbol missing from this
map means the worker has not reported one — an older build, not a dead
feed.

Read `ageMs` first: past three missed beats the row describes a
process that may no longer exist, so its `connections` must be shown as
unknown rather than as fact. An open socket beside a symbol that has gone
quiet in `collector` puts the fault in the pipeline, not the network —
which is the distinction the whole field exists to make.

`GET /api/status/outcomes` answers *why* a backlog is stuck, on demand
rather than on the page's poll because it scans. Alongside a sample of the
oldest unpriced rows it returns `census` — an exact count per horizon of
`withCandles`, `predateCandles` and `insideCoverageNoCandle`, which sum to
`pending`. Read the census, not the sample: the sample is oldest-first and
the oldest rows are the permanently dead ones, so it cannot tell you what
the bulk of the backlog is doing.

Two fields carry most of the diagnostic weight:

- **`outcomes[].resolvableNow`** against `pending`. A backlog being worked
  through and one that can never be priced both look like "lots pending";
  only this separates them. Zero resolvable against a large pending count
  means those signals have no futures 5m candle to price against — usually
  a backfill run without `5m` in `BACKFILL_TIMEFRAMES` — and waiting will
  not fix it.
- **`jobs[].lastSuccessAt: null`** with `consecutiveFailures > 0`. The job
  has never once worked. That is broken, not slow to start.

`collector[].lastSnapshotAt` is `null` when a symbol has never produced a
snapshot, which is a different state from a very old one.

## `GET /api/overview`
```json
{
  "symbols": ["BTCUSDT", "ETHUSDT", "SOLUSDT"],
  "timeframes": ["5m", "15m", "1h", "4h"],
  "rows": [
    {
      "symbol": "BTCUSDT",
      "timeframe": "15m",
      "timestamp": 1700000000000,
      "priceClose": 65000.5,
      "priceChangePct": 0.72,
      "healthScore": 62,
      "healthStatus": "NEUTRAL",
      "riskScore": 81,
      "dataQualityScore": 95
    }
  ]
}
```
`healthStatus` is one of `VERY_HEALTHY | HEALTHY | NEUTRAL | WEAK | VERY_WEAK`.
`rows` has up to `symbols.length * timeframes.length` entries (one per
symbol×timeframe combo that has data so far — may be fewer right after
startup). This single payload backs both the health/risk overview cards
**and** the heatmap grid (group by `timeframe` for the heatmap columns).

## `GET /api/symbols/:symbol?timeframe=15m&limit=200`
`symbol` uppercase e.g. `BTCUSDT`. `timeframe` one of `5m|15m|1h|4h`, default `15m`. `limit` max 1000, default 200 (number of historical points for the charts).
```json
{
  "symbol": "BTCUSDT",
  "timeframe": "15m",
  "latest": {
    "symbol": "BTCUSDT", "timeframe": "15m", "timestamp": 1700000000000,
    "priceClose": 65000.5, "priceChangePct": 0.72,
    "healthScore": 62, "healthStatus": "NEUTRAL", "riskScore": 81, "dataQualityScore": 95,
    "spotCvd": -1800000, "futuresCvd": 4200000,
    "openInterest": 55000, "fundingRatePct": 0.021,
    "liquidationLongUsd": 1200000, "liquidationShortUsd": 300000
  },
  "series": [
    {
      "timestamp": 1700000000000,
      "priceClose": 65000.5,
      "spotCvdCumulative": -1800000,
      "futuresCvdCumulative": 4200000,
      "openInterest": 55000,
      "fundingRatePct": 0.021,
      "liquidationLongUsd": 1200000,
      "liquidationShortUsd": 300000,
      "healthScore": 62,
      "riskScore": 81
    }
  ],
  "signals": [
    {
      "signalId": "uuid",
      "symbol": "BTCUSDT", "timeframe": "15m",
      "signalType": "LEVERAGED_RALLY",
      "severity": "HIGH", "confidence": 78,
      "timestamp": 1700000000000,
      "reasons": ["Price +0.80% (>= 0.3% threshold)", "..."],
      "metrics": { "priceChangePct": 0.8, "spotCvdSkewRatio": -0.21 }
    }
  ],
  "priceLevels": { "upper": 66200.0, "middle": 65100.0, "lower": 64000.0 }
}
```
`series` is ordered oldest→newest, one point per closed candle for that
(symbol, timeframe). `latest` is `null` if there's no data yet (collector
still warming up) — render an empty/loading state, not an error.
`signals` is the most recent 20 signals for this symbol+timeframe (any
type/severity) — use these as chart markers and/or a list under the charts.

`priceLevels` is a 20-period Bollinger Band (2 standard deviations) computed
fresh from the last 20 closed futures candles on this (symbol, timeframe) —
`upper`/`lower` are reference range edges (recent resistance/support-ish
levels), not a buy/sell instruction. `null` until 20 closed candles exist
for that timeframe.

Charts required (spec §18), all sourced from `series`:
1. Price (+ can overlay `signals` as markers)
2. Spot CVD (`spotCvdCumulative`)
3. Futures CVD (`futuresCvdCumulative`)
4. Open Interest (`openInterest`)
5. Funding (`fundingRatePct`)
6. Liquidations (`liquidationLongUsd` vs `liquidationShortUsd`, e.g. stacked/diverging bars)
7. Health (`healthScore`)
8. Risk (`riskScore`)

## `GET /api/lookup?q=&timeframe=`

On-demand analysis of a symbol or a contract address — the one route that
calls out to Binance and DexScreener while the request is open, because
its whole purpose is answering about things the collector never tracked.
Nothing is persisted: a lookup is a question, not an observation, and
writing it anywhere would mix unscreened tokens into the tables the
performance numbers are computed from.

`q` is split by **shape**, not by trying one and then the other:

- `0x` + 40 hex → EVM contract address
- 32-44 base58 characters → Solana contract address
- 2-20 letters/digits → exchange ticker
- anything else → `404` with a reason, before any request is spent

A bare ticker is completed with `USDT`, `USDC`, `BTC` in that order and the
first that returns candles wins; `triedSymbols` reports the attempts. A
request that throws does not end the search — an unlisted symbol and a
transient failure both come back 4xx from Binance, so one bad response
must not declare a token unlisted.

An address is searched across chains; the pair whose BASE token matches is
kept (a pool where the address is the quote side is a different token
being priced against it), and the deepest pool wins — the same rule the
scanner uses, so the two cannot disagree. Other pools are listed in
`otherPools`.

`timeframe` must be one the collector configures; anything else silently
falls back to `4h` rather than erroring, since it only changes the
resolution of the answer.

An exchange result also carries `result.daily`: the 1D levels the 4H setup
detector watches, read the way the worker reads them (400 closed daily
bars, pivots three bars wide, EMA200). `null` when the daily bars could
not be read or are too few for EMA200; absent from older APIs.
```json
{
  "daily": {
    "trend": "sideways", "aboveEma": true, "emaPeriod": 200,
    "swingLow": { "price": 6.417, "distancePct": -26.6 },
    "swingHigh": { "price": 9.413, "distancePct": 7.6 },
    "watch": ["Hồi về đáy: chỉ xét khi 1D đang tăng …", "Phá đỉnh: chờ nến 4H đóng trên 9.413 …"]
  }
}
```
These differ from `technical.support`/`resistance`, which come from the
frame being looked at. The 1D glance reuses the same daily bars, so this
costs one request, not two.

For an exchange result the response also carries `context`: what the
worker already stored about the coin, read from the database only (no
extra outside request), matched by base ticker (`INJUSDC` → `INJ`).
`null` when the database could not be read; absent from older APIs.
```json
{
  "context": {
    "coinScan": { "…": "the coin's row from GET /api/coins, or null when it is outside the scan" },
    "coinScanDay": "2026-10-20",
    "coinScanSize": 29,
    "sectors": [{ "categoryId": "real-world-assets-rwa", "name": "RWA", "label": "emerging", "rank": 2, "change7dPct": 7.4 }],
    "flywheel": { "name": "Injective", "symbol": "INJ", "holdersRevenue30dUsd": 245195, "holdersRevenueChangePct": 18,
                  "yieldPct": null, "priceChange30dPct": null, "mechanism": "…" }
  }
}
```
`sectors` lists only the sectors whose top three over 7 days include the
coin (`rank` 1–3), not every category it belongs to. `flywheel` matches by
ticker; when two projects share one, the larger payout is shown.

An on-chain result also carries links: `explorer` (null for a chain whose
explorer URL shape has not been verified — a wrong link makes the reader
doubt the address), `dexScreenerUrl`, and `websites`/`socials` exactly as
the token submitted them to the data source. An exchange result carries
`exchangeUrl`, the venue the candles came from. A missing explorer or
website is listed in `unknowns` rather than silently omitted: a blank
space reads as the token having nothing to show, when the fact is that we
have no verified explorer for that chain.

Returns `{ query, timeframe, result }` where `result.kind` is `exchange`
or `onchain`, or `404 { error, query }`. Failure reasons are English, like every other user-facing string in the web app and the API. `technical` is null for the
on-chain kind: DexScreener's free API returns no candle history, so there
is no chart to read, and that is stated rather than approximated from the
handful of percentage changes it does return.

## `GET /api/signals?symbol=&timeframe=&signalType=&limit=`
All filters optional. Returns `{ signals: [...] }`, same shape as the
`signals` array above but across all symbols/timeframes matching the
filter, most recent first, default limit 50, max 500.

`timeframe` accepts a **comma-separated list** (`timeframe=1h,4h`) as well
as a single value. An empty or absent value means no filter — never "match
nothing", which is what `= ANY('{}')` would do and what would make a
caller resolving an empty set report a quiet market that isn't. The
Telegram bot uses this to list only the frames the worker is armed to
alert on.

Valid `signalType` values (spec §7/§15, exactly 9):
`LEVERAGED_RALLY | SPOT_CONFIRMED_RALLY | SHORT_COVERING_POSSIBLE | SELLING_ABSORPTION_POSSIBLE | BULLISH_SPOT_DIVERGENCE | LONG_LIQUIDATION | SHORT_LIQUIDATION | LONG_CROWDING | SHORT_CROWDING | PRICE_SPIKE_UP | PRICE_SPIKE_DOWN`

Valid `severity` values: `INFO | LOW | MEDIUM | HIGH | EXTREME`.

## `GET /api/performance?horizon=1h&source=live`
`horizon` one of `15m|1h|4h|24h`, default `1h`.
`source` one of `live|backfill|all`, default `live` — see **Provenance** below.
```json
{
  "horizon": "1h",
  "results": [
    {
      "signalType": "LEVERAGED_RALLY",
      "sampleCount": 382,
      "horizon": "1h",
      "positiveMovePct": 61.0,
      "negativeMovePct": 39.0,
      "medianMovePct": -0.42,
      "sufficientData": true,
      "firingCount": 4120
    }
  ]
}
```
The response also carries a `baseline` — the control every result must be
read against:
```json
{
  "baseline": {
    "horizon": "1h",
    "sampleCount": 34210,
    "positiveMovePct": 51.4,
    "medianMovePct": 0.02,
    "fromMs": 1700000000000,
    "toMs": 1700600000000
  }
}
```
It is what price did over the same horizon starting from an *arbitrary*
moment: one window per horizon per symbol (starting on the horizon's own
UTC grid, so windows never overlap) in the window the recorded outcomes span,
measured the same way signal outcomes are (first candle at or after
T + horizon, 30-minute tolerance). Without it a hit rate is unreadable — a
signal at 55% has no edge if price rose 55% of the time anyway. All fields
are `null`/0 until outcomes exist to bound the window.

### Provenance (`source`)
Every stored row records whether the collector **observed** it (`live`) or
whether it was **replayed** — the signal engine re-run over historical
market data (`backfill`). The two are reported separately by default
because they are not equal evidence:

- Binance publishes **no history for liquidations at all**; they exist only
  from the moment a websocket connected. `LONG_LIQUIDATION` and
  `SHORT_LIQUIDATION` therefore **cannot fire in replayed history**, and a
  count of 0 there means unmeasurable, not "never happened". Replayed
  `futures_metrics` rows store `NULL` liquidation figures, never `0`.
- Open interest history reaches back **30 days**, which bounds how far a
  replay can go for the five rules that read it.
- Replayed signals score a lower `dataQuality`, so their confidence is
  lower than a live signal in the same market state. That is intended.

A replay never overwrites a live row; a live observation does upgrade a
replayed one. Run it with `npm run backfill -w @crypto-signal/worker` locally, or
`node backfill.cjs` inside the deployed worker container (the image ships
bundles, not a workspace). `BACKFILL_DAYS` is the same variable either way; `BACKFILL_SYMBOLS`
and `BACKFILL_TIMEFRAMES` narrow it further. It is a one-shot job, not a scheduled one, and is safe to re-run.

**Samples are episodes, not rows.** A rule that stays true writes a signal
on every candle close and every timeframe, and those rows are priced off
almost the same future candles. Counting them separately shrank the
significance margin without adding information. So a firing only counts
when the same type has been quiet on that symbol for at least one horizon;
`sampleCount` is the number of such episodes and `firingCount` is how many
resolved rows they were folded from. Episodes on different symbols at the
same moment are still correlated (BTC, ETH and SOL move together), so the
margin stays somewhat optimistic.

`positiveMovePct`/`negativeMovePct` are percentages of samples that moved
up/down (spec §24 "Positive move: 61%"), NOT the average magnitude.
`medianMovePct` is the median price move in %. **When `sufficientData` is
false (fewer than 30 recorded outcomes), the UI must show "not enough data
yet" instead of the numbers** — spec §24/§12 forbid claiming a signal has
edge without real historical evidence. `sampleCount` may be 0 early on;
render that as "no signals of this type yet", not a chart with a zero bar.

## `GET /api/performance/:signalType?horizon=1h`
Same shape as one entry of `results` above, for a single signal type. 404
if `signalType` isn't one of the 9 valid values.

## Trade journal — `POST /api/journal`, `GET /api/journal`, `PATCH /api/journal/:id`, `DELETE /api/journal/:id`, `GET /api/journal/summary`, `GET /api/journal/sources`
A manual log of trades a person actually took — separate from both the
signal engine and the gem scanner, which never write here. `chatId` scopes
entries to whoever logged them (a Telegram chat id, or the fixed string
`"web"` for entries made on the dashboard, which has no login).

`POST /api/journal` body: `{ chatId, symbol, side: "spot"|"long"|"short", entryPrice, size?, note?, source?, thesis?, stopPrice? }`

`stopPrice` is the cut-loss price. It must sit on the losing side of the
entry (below it for spot/long, above it for a short), else 400. Every
trade row carries `stopPrice` (null when none), `riskUsd` (`size ×
|entry − stop|`, null without both) and `rMultiple` (the result in R,
stored at close, null while open or without a stop).

`source` (≤80 chars) is where the idea came from — an account, a group,
"tự phân tích"; `thesis` (≤2000) is why it was taken. Both are trimmed and
a blank one is stored as `null`, so a cleared field does not become a
source of its own. They are separate from `note` because they are
counted: see `/api/journal/sources`. 400 if either is not text or too long.

`spot` prices identically to `long` — it exists so the row records the
position that was actually taken rather than the nearest futures word.
Rows written before it are `long` and stay that way; re-labelling them
would invent history, and this table is the one place that is only ever
what the user typed.

`symbol` is stored as sent, with one server-side rule
(`normalizeTradeSymbol`): a **ticker** (≤12 alphanumeric characters) is
upper-cased so `/close btcusdt` finds what `/trade BTCUSDT` stored, and
anything longer — a contract address — is left byte-for-byte. Solana
addresses are base58 and case-SENSITIVE, so upper-casing one names a
different token. Lookups normalise the same way, so both directions agree.
→ `{ trade }`, status `open`.

`GET /api/journal` → `{ trades, serverTime }`. `serverTime` is the API's
clock, sent so the page can age a mark price without calling `Date.now()`
during render (impure) or trusting the phone's clock.

Every **open** trade also carries an estimated P&L; a closed one never
does, because its stored `pnlPct`/`pnlUsd` were priced from the exit the
user actually got and re-pricing them against today's market would rewrite
history on every poll:

```
markPrice, markPriceAt, markPriceSource: "snapshot" | "gem_scan",
markPriceUnknownReason: "not_found" | "ambiguous_ticker" | null,
unrealizedPnlPct, unrealizedPnlUsd
```

The price is resolved from `market_health_snapshots` first, then the last
`gem_scans` row — matched by contract address (case-insensitive, but only
when exactly one token matches) before ticker. A ticker two different
tokens share resolves to `ambiguous_ticker` and **no price**: tickers are
not unique across chains, and a confident wrong number is one somebody
sells on. `unrealizedPnlUsd` is null without a recorded size; both are
null, never 0, when there is no usable price.

`GET /api/journal/summary` adds `unrealizedPnlUsd` and
`unrealizedPricedCount` alongside the realized figures, never folded into
them. The count is there because a total covering three of five open
positions is not a total, and looks like one.

`GET /api/journal?chatId=&status=open|closed&limit=` — all filters
optional; omit `chatId` to get every chat's entries (what the web
dashboard does). Returns `{ trades: [...] }`, most recent first.
```json
{
  "id": "42", "chatId": "web", "symbol": "BTCUSDT", "side": "long",
  "entryPrice": 78000, "exitPrice": 79200, "size": 0.1,
  "pnlPct": 1.54, "pnlUsd": 120,
  "status": "closed", "note": "bullish divergence signal",
  "source": "@CryptoCred", "thesis": "reclaimed the 1D range high",
  "openedAt": 1700000000000, "closedAt": 1700003600000
}
```
`pnlPct`/`pnlUsd` are `null` until `exitPrice` is set — `pnlUsd` stays
`null` forever if `size` was never given. Both are computed server-side and
stored, not derived on read.

`PATCH /api/journal/:id` body: any subset of `{ symbol, side, entryPrice,
exitPrice, size, note, source, thesis, stopPrice }`. `stopPrice: null`
clears the stop; a stop is checked against the trade as patched (a new
side or entry can put an old stop on the wrong side: 400). Setting `exitPrice` to a number is how a trade
gets closed (recomputes `pnlPct`/`pnlUsd`, sets `status: "closed"`);
setting it to `null` reopens the trade. 404 if the id doesn't exist.

`DELETE /api/journal/:id` → `{ deleted: true }`, or 404.

`GET /api/journal/summary?chatId=` → aggregate over **closed** trades only:
```json
{
  "openCount": 2, "closedCount": 14, "wins": 9, "losses": 5,
  "winRatePct": 64.3, "totalPnlUsd": 812.40, "avgPnlPct": 3.1,
  "avgR": 0.8, "rCount": 6
}
```
`avgR` averages `rMultiple` over the closed trades that had a stop
(`rCount` of them); `null` when none did.
`winRatePct`/`avgPnlPct` are `null` when `closedCount` is 0, and
`totalPnlUsd` is `null` when no closed trade recorded a `size` — render
those as "—"/"not enough data" rather than a misleading `0%`/`$0.00`, same
rule as `/api/performance`.

`GET /api/journal/sources?chatId=` → the journal grouped by `source`:
```json
{
  "sources": [
    { "source": "@CryptoCred", "openCount": 1, "closedCount": 12, "wins": 7,
      "winRatePct": 58.3, "avgPnlPct": 2.4, "totalPnlUsd": 140.5 },
    { "source": null, "openCount": 0, "closedCount": 20, "wins": 9,
      "winRatePct": 45, "avgPnlPct": -0.3, "totalPnlUsd": -12 }
  ],
  "minClosed": 10
}
```
Grouped case- and whitespace-insensitively, so `@cryptocred` and
`@CryptoCred` are one row, labelled with the most recently typed spelling.
`source: null` is the "not recorded" group and is kept, not dropped: it is
the baseline a named source has to beat. `minClosed` is the sample size
below which a win rate is noise; clients withhold it under that line.
Sorted by closed count, most first.

## `GET /api/trend`
The daily market-structure read per symbol, from the last **closed** 1D bar.
The worker refreshes it hourly; the label only moves on a new daily close.
```json
{
  "trends": [{
    "symbol": "BTCUSDT", "lastCloseTime": 1790640000000, "lastClose": 83664,
    "trend": "up" | "down" | "sideways",
    "event": "up_broken" | "down_broken" | null,
    "previousTrend": "up", "changedAt": 1790726400000,
    "ema": 75198, "emaPeriod": 200, "aboveEma": true,
    "swingHighs": [{ "openTime": 0, "price": 79600 }, { "openTime": 0, "price": 87395 }],
    "swingLows":  [{ "openTime": 0, "price": 74968 }, { "openTime": 0, "price": 82875 }],
    "reasons": ["Đỉnh gần nhất … cao hơn đỉnh trước …", "Giá đóng trên EMA200 (…)."],
    "computedAt": 1790730000000
  }],
  "fetch": { "lastAttemptAt": 0, "lastSuccessAt": 0, "consecutiveFailures": 0, "lastError": null }
}
```
`up` = the last two swing highs and the last two swing lows are each higher
(fractal pivots, 3 bars each side); `down` = both lower; anything else is
`sideways`. `event` is set when the last close is below the latest swing low
while lows were rising (`up_broken`), or above the latest swing high while
highs were falling (`down_broken`) — closes only, never wicks. `ema` is null
with fewer than `emaPeriod` daily bars. `previousTrend`/`changedAt` move only
when the label changes on a new close. `fetch` says whether the job is
running at all, as on `/api/flow`.

## `GET /api/coins`
The wide coin scan: the latest day's read of the most-traded coins (top
`COIN_SCAN_TOP_N` USDT spot pairs by 24h quote volume, stablecoins and
wrapped tokens excluded, BTC always included). REST only, once a day after
the daily close; most-traded first.
```json
{
  "enabled": true,
  "day": "2026-10-12",
  "exchange": "binance" | "okx" | null,
  "rows": [{
    "day": "2026-10-12", "symbol": "SOLUSDT", "volumeRank": 3, "futuresSymbol": "SOLUSDT",
    "close": 152.3, "spotQuoteVolume24h": 512000000,
    "ret7d": -12.4, "ret30d": -1.9, "rs7d": -8.1, "rs30d": -1.9, "rsAboveSma20": false,
    "downDayExcess": -0.4, "downDays": 14,
    "takerSkew7d": -0.023, "takerSkew30d": 0.006,
    "oiChange7dPct": 4.2, "fundingAvg7dPct": 0.0071, "spotPerpVolumeRatio": 0.31,
    "flow": "spot_led" | "spot_and_leverage" | "leverage_led" | "short_squeeze" | "short_covering" | "up_unconfirmed"
          | "spot_selling" | "shorts_building" | "long_unwind" | "down_unconfirmed"
          | "accumulation" | "distribution" | "leverage_building" | "quiet",
    "reasons": ["Giá 7 ngày -12.4%.", "…"],
    "unknowns": [],
    "exchange": "binance",
    "fundamentals": {
      "chain": { "name": "Near", "tvlUsd": 245177632, "tvlChange30dPct": 84.1, "stablecoinsUsd": 128900000, "stablecoinsChange30dPct": 61.2, "fees30dUsd": 189371, "feesChangePct": 12.0 } | null,
      "protocol": { "name": "near-protocol", "tvlUsd": 365920111, "tvlChange7dPct": 4.2, "fees30dUsd": 8000000, "feesChangePct": 63.0 } | null,
      "bull": ["TVL trên chain Near 30N +84% ($245.2M).", "…"], "bear": [], "unknowns": []
    } | null,
    "computedAt": 1791000000000
  }],
  "watchlist": ["STRKUSDT", "OPUSDT"],
  "thresholds": { "priceMovePct": 3, "takerSkew": 0.03, "oiRisePct": 10, "oiFallPct": -10, "fundingElevatedPct": 0.03, "fundingShortsPayPct": -0.005 },
  "fetch": { "lastAttemptAt": 0, "lastSuccessAt": 0, "consecutiveFailures": 0, "lastError": null }
}
```
Returns and `rs*` are percent; `rs` = (1 + coin) / (1 + BTC) − 1 over the
same days, 0 for BTC itself. `rsAboveSma20`: the coin/BTC ratio closed above
its 20-day mean. `downDayExcess`: mean daily return over BTC on the days BTC
closed red in the last 30 (null under 5 such days). `takerSkew*` is
(taker buy − taker sell) / spot quote volume, −1…1. `oiChange7dPct` is in
coins, so price alone cannot move it, and summed over the scan's exchange
plus Bybit and Gate (OKX too on a Binance day) where each covers the whole
week (ASSUMPTIONS §18); `fundingAvg7dPct` is scaled to 8h
whatever the perp's settlement interval. `flow` is the 7-day label (price
direction first, then spot vs leverage); missing futures data never selects
a leverage label and is listed in `unknowns`. `exchange` says where the
whole day was read from: `okx` when Binance refused the server (volume
ranks, taker flow, OI and funding are then OKX's). `fundamentals` is
DefiLlama's read for the coin (ASSUMPTIONS §20): the matched chain and/or
protocol family, and the changes that cleared their thresholds as `bull` /
`bear` sentences; null for days before it existed or when DefiLlama could
not be read. No composite score. Empty
`rows` with `enabled: true` means not run yet or failing — `fetch` says which.

## `GET /api/coins/live`

The latest scan's coins, and every open setup's symbol, at their price now, read from OKX on request
(whichever exchange the scan day used; Binance refuses the server).
Cached 30 s server-side; nothing is stored.

```json
{ "source": "okx", "at": 1792041468000, "prices": { "NEARUSDT": 5.287, "BTCUSDT": 82243.7 } }
```

A coin OKX does not list is absent from `prices`. OKX unreachable →
`502 { error }`; clients then show the scan's close alone. The scan's
own `close` is the daily close of `day`, and every other figure in
`/api/coins` is computed up to it; this price changes none of them.

## `GET /api/coins/edge?horizon=7|30`
Whether the coin scan's groups went on to beat BTC over the next `horizon`
days, per exchange.
```json
{
  "horizonDays": 7, "minSamples": 20,
  "reports": [{
    "exchange": "binance" | "okx", "horizonDays": 7, "cohortDays": 12,
    "relativeStrength": {
      "group":    { "samples": 24, "hitPct": 62.5, "meanExcessPct": 3.1 },
      "baseline": { "samples": 24, "hitPct": 41.7, "meanExcessPct": -2.0 },
      "verdict": "beats" | "worse" | "indistinguishable" | null,
      "deltaPp": 20.8, "marginPp": 25.0
    },
    "flows": [{ "flow": "spot_led", "group": { … }, "baseline": { … }, "verdict": null, "deltaPp": null, "marginPp": null }]
  }]
}
```
A win is beating BTC over the horizon (coin return − BTC return > 0).
`relativeStrength` compares the top fifth by 30-day RS with the bottom fifth,
picked within each cohort day; each flow label is compared with every coin
on the same days. Cohort days sit on a fixed grid `horizon` days apart, so
windows never overlap; a sample needs the same exchange at both ends.
`verdict` is the same Agresti-Caffo / Šidák test as `/api/performance`,
with the family being the RS comparison plus every label in the report, and
is null while either side is under `minSamples`. 400 for any other horizon.

## `GET /api/setups?limit=&cohort=`
4H entry setups, most recent first (limit 1–100, default 30), with stats
per cohort and kind, the watchlist-vs-baseline comparison, and both setup
jobs' health. `cohort` is `all` or a comma list of `core`, `watchlist`,
`scan`; the default is `core,watchlist` (the setups anyone is alerted to).
Anything else is a 400.
```json
{
  "setups": [{
    "id": "7", "symbol": "ETHUSDT", "kind": "pullback" | "breakout_retest",
    "barOpenTime": 0, "detectedAt": 0, "level": 2600.15,
    "entry": 2416.65, "stop": 2335.72, "target": 2665.99, "rr": 3.1, "atr": 40.2,
    "reasons": ["…", "Kế hoạch: …"],
    "status": "open" | "target" | "stop" | "expired",
    "resolvedAt": null, "rMultiple": null,
    "exchange": "binance" | "okx",
    "cohort": "core" | "watchlist" | "scan",
    "context": { "scanDay": "2026-10-13", "rs30d": 54.5, "flow": "leverage_led" } | null,
    "btcTrend": "up" | "down" | "sideways" | null
  }],
  "stats": [{ "cohort": "core", "kind": "pullback", "total": 3, "open": 1, "resolved": 2, "targets": 1, "stops": 1, "expired": 0, "avgR": 1.05 }],
  "cohortComparison": {
    "watchlist": { "resolved": 4, "targets": 2, "hitPct": 50, "avgR": 0.8 },
    "scan": { "resolved": 30, "targets": 9, "hitPct": 30, "avgR": -0.1 },
    "verdict": null, "deltaPp": null, "marginPp": null
  },
  "btcTrendComparison": {
    "btcDown": { "resolved": 3, "targets": 0, "hitPct": 0, "avgR": -1 },
    "btcNotDown": { "resolved": 25, "targets": 10, "hitPct": 40, "avgR": 0.3 },
    "verdict": null, "deltaPp": null, "marginPp": null
  },
  "minResolved": 20,
  "fetch": { "lastAttemptAt": 0, "lastSuccessAt": 0, "consecutiveFailures": 0, "lastError": null },
  "coinFetch": { "lastAttemptAt": 0, "lastSuccessAt": 0, "consecutiveFailures": 0, "lastError": null } | null
}
```
`cohort`: `core` for the tracked symbols, `watchlist` for a scanned coin on
that day's watchlist (alerted), `scan` for every other scanned coin (never
alerted; the baseline). `context` is what put a scanned coin in its cohort
at detection. `cohortComparison` pools both kinds and judges watchlist hit
rate (target reached) against the baseline with the same test as signals;
`verdict` is null until each side has `minResolved` resolved setups.
`btcTrend` is BTC's daily trend when the setup was found (null before
migration 041 or when it could not be read). `btcTrendComparison` pools
every cohort except BTC's own setups and judges the hit rate of setups
found while BTC was down against the rest; `verdict: "worse"` means they
hit the target less often. Null rows are left out; same floor and test.
`fetch` is the core setup job, `coinFetch` the scanned coins' one.
`exchange`: whose bars found the setup (`okx` when Binance refused the
server); a setup is resolved only on that exchange's bars.
`rMultiple` is in units of the planned risk (entry − stop): `+rr` at the
target, `-1` at the stop, the last close's distance for `expired`. A bar
that touched both levels is scored as the stop. Clients withhold hit rates
below `minResolved` resolved setups. The last element of `reasons` is the
plan as one sentence; clients that show entry/stop/target as fields drop it.

## `GET /api/flow`
Macro context: total stablecoin circulating supply and how fast it's
growing, as a proxy for money entering or leaving crypto as a whole.
```json
{
  "stablecoin": {
    "latestUsd": 243100000000,
    "asOfDay": "2026-03-10",
    "change7d": { "changeUsd": 1800000000, "changePct": 0.75, "fromDay": "2026-03-03" },
    "change30d": { "changeUsd": -4200000000, "changePct": -1.70, "fromDay": "2026-02-08" }
  }
}
```
The response also carries `fetch` — whether the refresh behind those
numbers is actually working:
```json
{
  "fetch": {
    "lastAttemptAt": 1788017553473,
    "lastSuccessAt": null,
    "consecutiveFailures": 14,
    "lastError": "totalCirculatingUSD: Required"
  }
}
```
`stablecoin: null` on its own cannot say **why** it is empty, and the two
reasons are not remotely the same problem:

- `fetch: null` — the job has never run. Genuinely a fresh start.
- `lastSuccessAt: null` with `consecutiveFailures > 0` — it has run and
  **never once succeeded**. This is broken, not early, and the UI says so
  in those words rather than showing the reassuring "no data yet".
- `consecutiveFailures > 0` while `stablecoin` is present — the reading is
  real but going stale, which otherwise looks identical to a live one.

One or two failures after a good run is an upstream hiccup; the dashboard
only raises it from three in a row. `lastError` is truncated to 500 chars.

`stablecoin` is `null` until the worker's first refresh lands; each window
is `null` when history doesn't reach back far enough — render "no data yet"
rather than a zeroed reading, same rule as `/api/performance`.

`fromDay` is the day actually compared against, which is rarely exactly N
days back (the upstream series has gaps), so the UI can state what the
number really covers. `asOfDay` is the most recent data point — this is
**daily data and lags the market**.

Source is DefiLlama, refreshed a few times a day by the worker. It says
nothing about *which* asset the money buys, so it is context only — never
render it as trend confirmation or as a signal.

## Airdrop research — `GET /api/airdrops`
The worker's latest stored day of tokenless protocols (ASSUMPTIONS §25),
largest TVL first. `limit` 1–500, default 200.
```json
{
  "enabled": true,
  "day": "2026-10-21",
  "candidates": [
    {
      "day": "2026-10-21", "slug": "curvance", "name": "Curvance", "category": "Lending",
      "chains": ["Monad", "Ethereum"], "tvlUsd": 132000000,
      "change1dPct": 1.2, "change7dPct": 31.0, "change30dPct": null,
      "url": "https://curvance.com", "twitter": "Curvance", "logo": "https://…",
      "listedAtMs": 1789000000000, "audits": 2, "parentSlug": null,
      "reasons": ["Chưa có token, đang giữ $132M TVL", "TVL +31% trong 7 ngày: tiền đang chảy vào"],
      "unknowns": ["Chưa đủ 30 ngày lịch sử để tính TVL 30 ngày"]
    }
  ],
  "fetch": { "lastAttemptAt": 0, "lastSuccessAt": 0, "consecutiveFailures": 0, "lastError": null },
  "serverTime": 1792552544954
}
```
`day: null` and an empty list until the first scan lands; `fetch` reads
the same way as on `/api/flow`. `change30dPct` is null until 30 days of
our own history exist. `enabled: false` when the worker's `AIRDROP_SCAN`
is off (read from the API's own environment, same variable).

## Airdrop farms — `GET/POST /api/airdrops/farms`, `POST /api/airdrops/farms/log`, `POST /api/airdrops/farms/:id/actions`, `PATCH /api/airdrops/farms/:id`, `DELETE /api/airdrops/farms/:id`
A hand-kept log, like the journal: the web sends `chatId: "web"`, the bot
its chat id.

- `GET ?chatId=` → `{ farms: Farm[], serverTime }`, active first.
- `POST /farms` `{ chatId, name, slug?, wallet?, note? }` → `{ farm }`.
  Returns the existing active farm for that project (name folded to
  lowercase, single spaces) instead of a duplicate.
- `POST /farms/log` `{ chatId, name, costUsd, note? }` → `{ farm }`: starts
  the farm if needed and logs one action (the `/farm` command).
- `POST /farms/:id/actions` `{ costUsd, note? }` → `{ farm }`.
- `PATCH /farms/:id` `{ status?: "active"|"claimed"|"dropped", rewardUsd?, wallet?, note? }`
  → `{ farm }`; 409 when reopening while another farm on the same project
  is active.
- `DELETE /farms/:id` → `{ deleted: true }` (actions go with it).

`costUsd`/`rewardUsd` must be finite numbers ≥ 0; `name` 1–80 chars,
`note` ≤ 500. `Farm`:
```json
{
  "id": "9", "chatId": "web", "projectKey": "symbiotic", "name": "Symbiotic", "slug": "symbiotic",
  "status": "active", "wallet": "ví 2", "note": null, "rewardUsd": null,
  "createdAt": 1792552551037, "closedAt": null,
  "activity": { "actionCount": 3, "totalCostUsd": 4.5, "activeWeeks": 2, "activeMonths": 1,
                "firstActionAt": 1792000000000, "lastActionAt": 1792552551037, "daysSinceLast": 0 },
  "netUsd": null,
  "recentActions": [{ "id": "12", "at": 1792552551037, "costUsd": 1.2, "note": "restake" }]
}
```
`netUsd` = `rewardUsd − activity.totalCostUsd`, null until a reward is
recorded. `recentActions` is the newest 20.

## Sectors — `GET /api/sectors`
The latest stored day of the sector read (ASSUMPTIONS §26), strongest
7-day relative strength first.
```json
{
  "enabled": true,
  "day": "2026-10-21",
  "sectors": [
    {
      "day": "2026-10-21", "categoryId": "real-world-assets-rwa", "name": "RWA", "coinCount": 28,
      "median7dPct": 0.0, "median30dPct": 0.3, "rs7d": 1.1, "rs30d": -1.4,
      "breadth7dPct": 61, "breadth30dPct": 43, "weighted7dPct": 1.8,
      "btc7dPct": -1.1, "btc30dPct": 1.7,
      "label": "emerging", "previousLabel": "lagging",
      "leaders": [{ "symbol": "CARDS", "name": "Collector Crypt", "change7dPct": 35.2 }],
      "reasons": ["Coin trung vị +0.0% 7 ngày, …", "61% số coin thắng BTC trong 7 ngày (28 coin)"]
    }
  ],
  "fetch": { "lastAttemptAt": 0, "lastSuccessAt": 0, "consecutiveFailures": 0, "lastError": null },
  "serverTime": 0
}
```
`label` is one of `leading | emerging | fading | lagging`; `previousLabel`
is the label on the previous stored day (null when the sector was not
stored then). `rs*` are percentage points against BTC. The first two
`reasons` restate the numbers; the rest are notes (narrow, broad, big
coins vs median). `fetch` reads as on `/api/flow`.

## Flywheel — `GET /api/flywheel?limit=`
The latest stored day of protocols and chains paying revenue to token
holders, largest 30-day amount first. `limit` 1–200, default 100.
```json
{
  "enabled": true,
  "day": "2026-10-21",
  "rows": [
    {
      "day": "2026-10-21", "familyKey": "parent#hyperliquid", "name": "Hyperliquid", "symbol": "HYPE",
      "geckoId": "hyperliquid", "category": "Derivatives",
      "holdersRevenue30dUsd": 68501337, "holdersRevenuePrev30dUsd": 78597650, "holdersRevenueChangePct": -12.8,
      "annualizedUsd": 833432933, "marketCapUsd": 18038338673, "yieldPct": 4.6, "priceChange30dPct": -12.9,
      "mechanism": "99% of fees go to Assistance Fund for buying HYPE tokens, …",
      "sources": ["Hyperliquid Perps", "Hyperliquid Spot Orderbook", "Hyperliquid Outcomes"],
      "reasons": ["Trả $68.5M cho holder trong 30 ngày (buyback, burn hoặc chia phí)", "…"],
      "unknowns": []
    }
  ],
  "fetch": null,
  "serverTime": 0
}
```
`yieldPct` = `annualizedUsd / marketCapUsd × 100`; null without a market
cap. `holdersRevenueChangePct` null when the prior 30 days are unknown or
zero. `mechanism` is DefiLlama's text, in English.

## Spot breakouts — `GET /api/breakouts?limit=`
The daily spot breakout list (ASSUMPTIONS §27): open positions, the most
recent exits (`limit` 1–100, default 20), the live record and the replay
it is compared with.
```json
{
  "enabled": true,
  "run": {
    "day": "2026-10-23", "regimeUp": false, "btcClose": 81188.2, "btcEma50": 84210.5, "btcEma200": 76903.0,
    "coinsRead": 41, "found": 0, "closed": 0, "ranAt": 0
  },
  "open": [
    {
      "id": "1", "symbol": "NEARUSDT", "exchange": "okx", "barOpenTime": 0, "detectedAt": 0,
      "entry": 5.26, "stop": 4.63, "high20": 5.13, "trail": 4.63, "status": "open",
      "exitPrice": null, "exitTime": null, "returnPct": null, "rMultiple": null
    }
  ],
  "closed": [],
  "stats": { "closed": 0, "wins": 0, "avgR": null, "sumR": 0, "avgReturnPct": null },
  "minClosed": 30,
  "replay": { "trades": 175, "winPct": 36, "avgR": 0.17, "from": "2024-08-27", "to": "2026-10-23", "coins": 41 },
  "fetch": null
}
```
`run` is the latest daily run (null before the first); `regimeUp` false
means no new position is entered. `stop` is fixed (the order on the
exchange); `trail` is the exit line, out on a daily close below it, only
ever raised. `status` `stop` | `trail` once closed; `returnPct` and
`rMultiple` are after 0.1% fee per side. Clients withhold a verdict on
`stats` below `minClosed`.

## Bot settings — `POST /api/bot/register`, `GET /api/bot/settings/:chatId`, `POST /api/bot/settings/:chatId`

Telegram only. `settings`:

```json
{ "chatId": "123", "alertsEnabled": true, "minSeverity": "MEDIUM", "symbols": [],
  "accountUsd": 1500, "riskPct": 1 }
```

`accountUsd` is `null` until the chat sets it with `/risk`; `riskPct`
defaults to 1. Both are absent from APIs older than migration 035, so
clients treat a missing `accountUsd` as unset.

`POST /api/bot/settings/:chatId` body, every field optional but at least
one required: `{ alertsEnabled?: boolean, accountUsd?: number | null,
riskPct?: number }`. `accountUsd` must be ≥ 10 or `null` (clears it);
`riskPct` must be 0.1–5. A refused body is `400 { error }`, an unknown
chat `404`. Returns the stored `settings`.

## Morning digest — `GET /api/bot/digest/:chatId`

Telegram only (`/digest`). The last morning digest as the worker sent it:

```json
{ "digest": { "day": "2026-10-20", "sentAt": 1792458367389, "text": "☀️ <b>Tóm tắt…</b>", "personal": true } }
```

`text` is Telegram HTML, built by the worker alone. `personal` is true when
it is this chat's own message (with its "Của bạn" section: open journal
trades, open setups sized for its `/risk` account); false means the chat
was not a recipient that morning and gets the shared part. `day` is the
UTC day it was sent for. `digest` is `null` until a digest has been stored
(migration 036).

## Notes for the web app
- This API is the **only** thing apps/web talks to — never Binance, never
  Postgres directly (rule: "Không để Telegram/web gọi trực tiếp Binance",
  "Collector là source duy nhất cho market data").
- Poll `/api/overview` and the active symbol's `/api/symbols/:symbol` on an
  interval (e.g. every 15-30s) for a "live-ish" feel — there's no
  WebSocket/SSE from the API in this MVP.
- Color is UI-only (spec §19 "Màu chỉ dùng ở UI để biểu thị trạng thái.
  Không dùng màu để tính toán.") — never derive a number from a color or
  vice versa in application logic.
