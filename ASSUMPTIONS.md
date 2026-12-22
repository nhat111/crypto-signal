# ASSUMPTIONS.md

This file records every assumption made while implementing the Market Health
Monitor spec (`crypto_market_health_monitor_spec.md`). Read this before
trusting any number the app produces — it explains where the app is precise
(backed by an exchange field) and where it is a deliberate, documented
approximation.

## 1. Binance API verification (Phase 0 findings)

Verified via Binance public API docs / connector source before writing any
collector code. Nothing below is guessed.

| Need | Endpoint | Verified fact |
|---|---|---|
| Spot OHLCV | `GET /api/v3/klines` | Response array per candle: `[openTime, open, high, low, close, volume, closeTime, quoteAssetVolume, numberOfTrades, takerBuyBaseVolume, takerBuyQuoteVolume, ignore]`. |
| Futures OHLCV | `GET /fapi/v1/klines` | Same 12-field shape as spot. |
| Spot/Futures taker buy volume | Same kline endpoints, field index 9/10 | Binance computes this itself from the tape; we do **not** derive it from candle color or reconstruct it from `aggTrades`. |
| Spot/Futures kline WS | `wss://stream.binance.com:9443/ws/<symbol>@kline_<interval>` / `wss://fstream.binance.com/ws/<symbol>@kline_<interval>` | Payload's `k` object carries `V` (taker buy base volume), `Q` (taker buy quote volume), `x` (is this kline closed). We only act on `x === true`. |
| Futures Open Interest history | `GET /futures/data/openInterestHist` | `period` ∈ {5m,15m,30m,1h,2h,4h,6h,12h,1d} — **covers all four of our timeframes exactly**. `limit` default 30 / max 500. **Only the last 30 days are available** — this bounds how far back we can backfill OI on a cold start. |
| Futures current Open Interest | `GET /fapi/v1/openInterest` | Single latest snapshot, used only for the live "current OI" display, not for history. |
| Futures Funding Rate history | `GET /fapi/v1/fundingRate` | `limit` max 1000 per call; paginate with `startTime`/`endTime` for older history. |
| Futures current funding + mark price | `GET /fapi/v1/premiumIndex` | Returns `markPrice`, `indexPrice`, `lastFundingRate`, `nextFundingTime`. Polled on an interval; funding itself only *settles* every 8h, so the value is carried forward between settlements. |
| Futures liquidations | WS `<symbol>@forceOrder` / `!forceOrder@arr` | **Real-time only.** Confirmed there is no market-wide historical REST endpoint — `/fapi/v1/forceOrders` (account-scoped, requires API key) returns only the caller's own orders, not market liquidations. **We cannot backfill liquidation history on startup; the liquidation table only fills from the moment the collector first connects.** This is a hard exchange limitation, not a shortcut we took — see TODO.md. |
| Basis | Not a single field | Computed as `futuresClose - spotClose` from the two kline streams at matching candle close, not from a dedicated Binance "basis" endpoint (none exists for this pairing). |

## 2. CVD definition

The spec explicitly forbids `green candle = buy`. We use Binance's own
taker-buy-volume field from the kline response, which reflects real
aggressor-side trade classification (`isBuyerMaker` aggregated by Binance),
not candle color:

```
delta(candle) = takerBuyVolume - takerSellVolume
              = takerBuyVolume - (volume - takerBuyVolume)
              = 2*takerBuyVolume - volume
CVD(t) = CVD(t-1) + delta(t)
```

Spot and Futures CVD are stored and charted as **separate series**, never
merged, per spec section 6.

**Assumption:** for the *signal engine's* threshold comparisons we don't use
the raw delta (which scales with a symbol's absolute volume and would need a
different threshold per symbol/timeframe). We normalize it into a
**buy-skew ratio** `delta / volume ∈ [-1, 1]` and threshold that instead. The
raw cumulative CVD (unnormalized) is still what gets stored and charted,
matching the spec's dashboard mockup (`Spot CVD ▼ -1.8M`).

## 3. Timeframe candle source

We do not run a separate 1m aggregator. Each of the four required timeframes
(5m/15m/1h/4h) is collected as its **own native Binance kline stream**
(`@kline_5m`, `@kline_15m`, `@kline_1h`, `@kline_4h`), so a "5m candle" and a
"1h candle" both come directly from Binance's own bucketing, not from us
re-aggregating 1m bars. This avoids a whole class of aggregation-boundary
bugs at the cost of 4x the kline subscriptions per symbol/market — an
acceptable trade for MVP correctness.

## 4. Funding rate applied per timeframe row

Funding only *settles* every 8h (funding interval is itself configurable per
symbol on Binance, but 8h is the default/common case). For 5m/15m/1h rows we
store the **latest known funding rate at that timestamp** (carried forward
from the last settlement/poll), not a value that changes every candle. This
matches how the spec's dashboard mock shows a single funding value per
timeframe row.

## 5. Open Interest change basis

"OI change %" is computed against the **previous closed bucket of the same
timeframe** returned by `openInterestHist` (e.g., 15m OI change = this 15m
bucket vs the prior 15m bucket), not against a fixed rolling window.

## 6. Liquidation anomaly baseline

Spec section 10 wants `current_liquidation / rolling_average_24h`. Because
liquidation history cannot be backfilled (see §1), the rolling 24h average is
only meaningful after the collector has been running for 24h. **Assumption:**
until 24h of same-process liquidation data exists, liquidation anomaly is
reported as `DATA_QUALITY = LOW` and excluded from confidence-boosting —
never fabricated from a shorter window pretending to be 24h.

## 7. Health score & Leverage Risk score formulas

The spec gives an explicit **Health Score** weight table (§13) but does
**not** give a Risk Score formula — it only says the two scores must be
independent (§14). We designed the Risk Score weighting ourselves, using the
same "component 0-100, weighted sum" pattern as Health, built from: funding
extremity, OI velocity, basis extremity, liquidation anomaly, volume
extremity, and active crowding signals. Both weight tables live in
`packages/health-engine/src/weights.ts` and are overridable via env vars —
nothing is hard-coded in the scoring logic itself.

## 8. Confidence formula historical_score term

Spec §30: `confidence = 0.25*data_quality + 0.30*confirmation + 0.25*magnitude + 0.20*historical`.
`historical_score` requires backtest evidence (Phase 9) per signal type.
**Assumption:** until a signal type has ≥30 recorded outcomes with a known
`price_after_1h`, `historical_score` defaults to a neutral `50`, and the
signal's `reasons[]` array says so explicitly (e.g. "Historical performance:
not yet enough data (12/30 samples)") rather than silently presenting a
possibly-misleading number.

## 9. Signal rule thresholds

All numeric thresholds referenced in the spec (funding elevated/extreme,
volume anomaly multipliers, OI change %, price change %, liquidation spike
multiplier) are implemented as configurable values in
`packages/shared/src/config.ts`, seeded with the exact example numbers given
in the spec where the spec gives one (funding ±0.01%/±0.03%, volume 1.5x/2x/3x),
and with our own reasonable defaults where the spec only says "threshold
configurable" without a number (price change, spot/futures CVD skew, OI
change). These are documented inline in that file, not buried.

## 10. Data quality → confidence

Per spec §29/§30, a signal cannot get high confidence off incomplete data.
Our data-quality score per `(symbol, timeframe)` combination degrades when:
the WS collector has been disconnected/reconnecting recently, a kline gap is
detected (missing expected bucket), or a required indicator input (OI /
funding / liquidation) is stale beyond its expected refresh interval. This
score directly feeds the confidence formula's `data_quality` term (§8 above).

## 11. Exchange abstraction

Spec asks for an abstraction layer "for later Bybit/OKX". We defined a
minimal `ExchangeAdapter` interface in `packages/market-data/src/types.ts`
with only the methods the pipeline actually calls today (kline stream
subscribe, OI history, funding history, liquidation stream). We did **not**
build a full multi-exchange plugin system now (rule 14: don't over-engineer)
— only Binance is implemented; the interface exists so a second exchange is
additive, not a rewrite.

## 12. Redis usage

Used narrowly as a **latest-snapshot cache** (`ioredis`), written by the
worker after each pipeline pass and read by the API for low-latency
dashboard/bot reads. Postgres remains the source of truth for everything
historical (candles, metrics, signals, outcomes). We did not implement
Redis pub/sub or streams — not needed for MVP polling-frequency freshness.

## 13. "Không lưu mọi tick" (retention)

We never persist raw trades/aggTrades at all (we don't need them — see §2,
we get taker volume from klines directly). What we persist is one row per
`(symbol, market, timeframe, candle open time)` for candles/metrics — i.e.
already aggregated at the timeframe level, satisfying the "aggregate by
1m/5m/15m/1h/4h" instruction without a separate raw tick table.

## 14. AI layer (spec §32)

Not implemented in this MVP pass — explicitly marked optional in the spec
and last in the build order ("AI last"). `TODO.md` tracks it. The
architecture already isolates it correctly: an AI summarizer would sit
strictly downstream of the signal engine's JSON output and would only ever
receive already-computed deterministic numbers, never produce them.

## 15. Futures-only symbols (no Binance Spot listing — e.g. HYPEUSDT)

Some symbols (confirmed for HYPEUSDT at time of writing, via
`https://www.binance.com/en/futures/hypeusdt`) trade on Binance USDⓈ-M
Futures but have no Binance Spot listing. The spec's whole methodology is
built on comparing Spot vs Futures — without a Spot leg that comparison is
simply impossible, not something to approximate.

Added via the `FUTURES_ONLY_SYMBOLS` env var (disjoint from `SYMBOLS`),
these symbols get a **reduced** feature set rather than being silently
skipped or silently faked:

- **Available**: price, Futures CVD, OI (level/change/velocity), funding,
  liquidations, volatility, and the 5 signals that don't need Spot data
  (`SHORT_COVERING_POSSIBLE`, `LONG_LIQUIDATION`, `SHORT_LIQUIDATION`,
  `LONG_CROWDING`, `SHORT_CROWDING`) — verified none of these rules read
  `snapshot.spot` anywhere in `packages/signal-engine`.
- **Unavailable, reported as `null`/absent rather than guessed**: Spot CVD,
  basis (needs both a spot and futures close price), Health Score (spec
  §13's entire premise is spot-confirmed vs leverage-driven, which is
  unanswerable without spot), and the 4 spot-dependent signals
  (`LEVERAGED_RALLY`, `SPOT_CONFIRMED_RALLY`, `BULLISH_SPOT_DIVERGENCE`,
  `SELLING_ABSORPTION_POSSIBLE`).
- **Still fully computed**: Leverage Risk Score — it never depended on spot
  data in the first place (`packages/health-engine/src/riskScore.ts` has no
  `snapshot.spot` reference).

Mechanically: `MarketSnapshot.spot` is `SpotSnapshot | null`
(`packages/indicators/src/types.ts`); `computeFuturesOnlySnapshot` builds a
snapshot with `spot: null` and `basisPct/basisAbsolute` at `0` (not derived,
since there's no spot price to derive it from); every spot-dependent
signal rule starts with `if (!s.spot) return null;`; `computeHealth`
returns `null` when `snapshot.spot` is `null`; the worker never subscribes
these symbols on the Spot WebSocket at all (avoids the real operational
risk that one invalid stream name in a combined-stream subscription could
reject the whole connection, taking BTC/ETH/SOL spot data down with it) and
routes their futures candles straight to `processFuturesOnlyCandle`,
bypassing the spot/futures candle-pairing buffer entirely since there's
nothing to pair.

## 16. Small-cap discovery scanner ("hidden gems")

A second, opt-in product in the same codebase (`GEM_SCAN_ENABLED`). It
shares infrastructure with the market-health monitor — worker, database,
API, bot, web — and its discipline, but none of its data model: these
tokens trade only on DEXes, so there is no funding, no open interest, and
no spot-vs-futures divergence to compute.

### Data sources, and what could not be verified

| Need | Source | Status |
|---|---|---|
| Pair data (liquidity, volume, txn counts, price change, pool age) | DexScreener REST (`/tokens/v1/{chainId}/{addresses}`, documented cap 30 addresses/call) | **Not verified live.** The build environment's egress proxy blocks `api.dexscreener.com`, so endpoint paths and field names come from public documentation only. |
| Candidate discovery | DexScreener `/token-profiles/latest/v1`, `/token-boosts/latest/v1`; GeckoTerminal `/networks/{network}/pools` | Same — documented, not probed. |
| Solana token safety | RugCheck `/v1/tokens/{mint}/report` | Same. Documented to accept a per-developer `X-API-KEY`. |

Because none of it could be probed, **every response is validated against a
zod schema at the boundary** (`sources/http.ts`). A changed or misremembered
field name raises `UpstreamShapeError` with the actual payload logged,
rather than silently scoring `undefined`. A scanner quietly ranking tokens
on garbage numbers would be far worse than one that refuses to run.

### The sampling limitation (important)

DexScreener's public API has **no endpoint that lists or filters every pair
on a chain** — the website's screener filters aren't exposed. Discovery is
therefore candidate-feed + enrichment, and each feed is a biased sample:

- Profile/boost feeds list tokens whose teams **paid for marketing** — a
  self-selecting slice.
- GeckoTerminal top-pools is **volume-ranked**, which misses quiet tokens.

So the scanner sees *a sample of the chain, never all of it*. It cannot
claim to have found "the best" small cap, only the best among what it
looked at. Scan results record how many candidates each feed produced so
that coverage stays visible rather than implied.

How lopsided that first bias is only became measurable once `/status`
reported candidates per source per chain. On one pass, `bsc` — the largest
DEX chain in the set — produced **2** candidates while a chain launched
weeks earlier produced 52. Nothing was broken: `bsc` had no GeckoTerminal
mapping, so it ran on the paid feeds alone, and those feeds happened to
carry two BNB Chain tokens that day. A chain missing its volume-ranked
feed does not look under-covered; it looks like a quiet chain. Which is
why "chỉ 1/2 nguồn phủ chain này" is an amber state on the status page
rather than a log line.

### The scanner found a gold ETF

Robinhood Chain mints wrappers for listed equities and funds, and they walk
straight through the market gate: inside the liquidity band, real volume, a
pool genuinely weeks old. Two of them — SPDR Gold Trust and SpaceX Class A
— were the entire /gems list on one pass, scoring 53 and 52.

Nothing was broken. Every input was read correctly and every number meant
something other than what the model assumed:

- `survivalScore` read the wrapper's age. The fund behind GLD dates from 2004.
- `momentumStructure` and `buyPressure` read flow that is largely
  arbitrage holding a peg, not discovery.
- `maxFdvUsd` never bound, because FDV here is minted supply on one chain,
  not the market cap of the asset.

So the score was well-formed and carried no information — the failure this
codebase is otherwise built to refuse. Worse, they were also filling the
**control group**: the baseline is what decides whether the scanner is
worth using, and stuffing both sides with assets no model can have edge on
drags the comparison toward "no difference" for reasons that say nothing
about the scanner.

`gem-scanner/src/tokenizedSecurity.ts` now rejects them before scoring, as
a failure that is a statement about what the token IS rather than where its
numbers sit — which is why it is deliberately not a *comparable* reject:
the control group is for tokens that could have qualified.

The filter's own failure mode is the invisible one — a rule slightly too
broad deletes a real candidate and the list just gets shorter. So signals
are tiered by how impossible they are in a memecoin name (`common stock`
and a terminal `Inc` qualify; a name merely ending in `Trust` does not),
weak issuer names that double as plausible memes are excluded on purpose
(`Vanguard`, `Blackrock`), and every catch is stored with the rule that
made it and shown on /status by name. Reading `GLD, SPCX, TSLA` there is
the filter working; a memecoin's name in that list is the bug.

Known gap, accepted: a fund named `<something> Trust` with no recognised
issuer word still gets through. Under-catching is the cheap direction.

### Upper-casing a symbol destroyed the address it was meant to store

The journal form did `symbol.trim().toUpperCase()`, which is right for
`btcusdt` and wrong for everything the gem scanner surfaces. A Solana
address is base58 and case-sensitive: `bdm98av7…` upper-cased is not that
token, and is very likely no token at all. The row then names something
that was never bought, and pasting it into an explorer fails.

Nothing crashed, which is why it survived: the entry looked like a logged
trade, in a table whose whole job is being a faithful record.

`normalizeTradeSymbol` now splits by SHAPE rather than by chain — a ticker
is short and alphanumeric (≤12), an address is not — and it runs
server-side so the web form, the bot and the API cannot disagree. Lookups
go through it too, or `/close btcusdt` would miss the row `/trade BTCUSDT`
wrote.

The same class of damage sat one column over: `formatUsd(price, false)`
rounds to cents, so a gem bought at $0.00042 rendered as **$0.00** — which
does not read as rounding, it reads as a recorded zero, next to the P&L
the user opened the page to check.

### An open position had no number at all until it was closed

The journal showed "open" and a dash where the P&L goes, so a spot buy
held for a week said nothing about itself — which is most of what a spot
buyer wants from a journal.

It now prices open positions, under the same rule the rest of the system
runs on: **estimates never mix with facts**. A closed trade's P&L was
computed once, from the exit the user actually got; an open one is
recomputed on every poll from a price nobody transacted at. They sit in
the same column, so the estimate is prefixed `≈`, dimmed, and titled
"tạm tính", and the summary gives it its own tile rather than adding it to
Total P&L — the same reason Health is never netted against Leverage Risk.

Three refusals are deliberate:

- **A ticker two tokens share resolves to no price.** Tickers are not
  unique across chains. Picking the newest scan would put a confident
  wrong number in front of somebody deciding whether to sell, so the row
  says why and how to fix it (log the contract address).
- **A mark price of 0 or less is refused**, not used. It would render every
  long as -100%, an alarm far worse than a blank.
- **The summary reports how many open positions its total covers.** A
  total over three of five is not a total, and looks exactly like one.

### The data stopped exactly where the interesting part starts

The scanner only ever recorded a token on scans where it passed the gate.
A token that was surfaced and then fell — through the liquidity floor, out
of the discovery feeds — simply stopped being observed. Its 24h and 7d
outcomes were still priced, and after that: nothing.

That is survivorship bias inside our own data, and it is not neutral about
which rows it deletes. It deletes the population any "what happened after
the crash" question is about. The claim that prompted this — a token
dumps 60-95%, weak hands leave, then it recovers — was untestable here for
a structural reason: the dump is the moment we looked away.

`gem_price_observations` now records one row per tracked token per scan,
eligible or not, with an `eligible` flag so a gap in the series never has
to be interpreted. Only tokens that qualified at least once are tracked —
those are the ones the scanner made a claim about; a token that never
qualified has a baseline control row instead.

Bounded on both axes, because it runs forever at one API call per 30
addresses: `GEM_HISTORY_MAX_TOKENS` (120) and `GEM_HISTORY_MAX_AGE_DAYS`
(120). Retention is a year, far longer than the scans' 30 days, since
pruning on their schedule would recreate the hole.

None of this can be backfilled, which is why it went in before any
analysis that would use it.

### A rule written in a comment is not a rule

`lib/types.ts` opens with the split-deploy rule: a field added to an API
response must be declared optional here, because Vercel and Railway finish
at different times and a new client meets an old payload on every release.
The rule was correct and nothing enforced it — a required-but-missing
field had already taken out /gems.

The enforcement reads the optional fields out of the type definitions with
the TypeScript AST, so it covers fields nobody has written yet. Two things
it taught immediately:

- **Stripping every optional field at once covers less than it looks.** A
  guard on one field shields an unguarded second one by never letting its
  branch run, so the all-missing payload takes an early exit and the
  unsafe line is never reached. Each field also has to be removed on its
  own.
- **A cast in a fixture switches off the check that keeps the fixture
  honest.** The first `GemPerformance` fixture was written with `as
  unknown as`, invented half the shape, and failed three tests against
  perfectly good code. Fixtures are typed now, with no `as` anywhere.

### The bot listed signals it would never alert about

`/signals` returned the ten most recent signals across every timeframe.
The short frames fire far more often, so in practice the list was 5m and
15m — while alerts were armed on 1h and 4h. The bot was showing a list
with no relationship to what it would actually message about, and the
obvious reading of that list ("so it alerts on 5m?") was wrong. That
question was asked.

`/signals` now defaults to the armed set, read from `/api/status` rather
than from a second copy of ALERT_TIMEFRAMES in the bot's own environment —
a second copy could disagree with the worker, which is the confusion being
fixed. `/signals all` and `/signals 4h` override it, and every reply says
which frames it used.

Two states are kept apart because they need different fixes and both
would otherwise render as an unexplained list: the arming could not be
read (worker down, or too old to report it), and the worker is armed on
nothing (ALERT_TIMEFRAMES naming frames the collector does not produce).

### Analysing something the collector never tracked

A lookup answers about a symbol nobody subscribed to and a token nobody
scanned, so it cannot read the pipeline — no CVD, no open interest, no
funding, no health score. What it can read is OHLCV for an exchange
ticker, and a pool plus a contract for an address.

Three things this constrains, all of them deliberate:

- **The split is by shape, not by trying one then the other.** A ticker and
  a contract address are different data, so guessing wrongly does not give
  a worse answer, it gives the wrong KIND of answer. A truncated `0x`
  paste is refused with a reason rather than searched for as a ticker and
  blamed on the token.
- **On-chain has no chart.** DexScreener's free API returns no candle
  history, so `technical` is null for an address and says so. Deriving RSI
  or a trend from the four percentage changes it does return would be
  making up a series.
- **Exchange has no fundamentals worth the name.** Circulating supply and
  market cap need a data source this project has not wired; deriving a
  market cap from a price is exactly the confident wrong number the rest
  of this codebase refuses to print. The gaps are listed by name instead.

Nothing a lookup produces is persisted. It is a question, not an
observation the scanner made, and writing it anywhere would put unscreened
tokens into the tables the performance numbers are computed from.

The wording is held to description: "RSI is 72" is measurable, "RSI is 72
so it will fall" is a claim with no recorded outcomes behind it. A test
asserts the generated text never recommends an action, because a technical
panel is exactly where that creeps in.

### A number without its own distribution is generic

The first lookup printed RSI 75.7, ATR 4.09%, range position 93/100 — all
correct, all unusable. 75.7 says nothing until you know whether the thing
lives at 70 or has not been above 60 in months, and that is a question
about the instrument, not about RSI.

Every reading now carries where it sits in its own window: "higher than
94% of the last 200 bars". Levels carry the distance, not just the price,
because \$2.16 is a number and "11% below" is something a size can be
built from. Volume is measured against the twenty bars BEFORE the latest
one — including it pulls the baseline toward the very thing being
measured.

Two states that looked identical are now separated. A dash under
"nearest high" meant both "no swing has formed" and "price cleared every
one of them", which are opposite facts; the second says "cleared all".

And one frame in isolation is the most generic thing a chart can say, so
the other frames are read alongside it. When 4h and 1d disagree, that
disagreement is usually the half that matters — and it cannot be seen
from either one alone.

None of this changes the rule: still descriptions, still no forecast, and
the test asserting the wording never recommends an action still runs.

### Scoring

Two independent 0-100 scores, mirroring Health vs Leverage Risk on the
market-health side and never blended into one number:

- **Gem Score** — liquidity quality (25), volume conviction (25), buy
  pressure (20), survival/age (20), momentum structure (10).
- **Risk Score** — safety (35), concentration (20), liquidity fragility
  (20), age risk (10), pump exhaustion (15).

Weights and every threshold live in `packages/gem-scanner/src/config.ts`
and are env-overridable, same rule as the rest of the project. **They are
starting points, not tuned values** — nothing here has been validated
against recorded outcomes yet.

Buy pressure uses DexScreener's counted buy/sell **transaction counts** —
real per-side trade data, consistent with the project's rule against
inferring flow from candle color. It counts transactions, not size, so many
tiny buys can skew it; it is one component of five, weighted accordingly.

### Safety is a gate, not a weight

- A `danger` verdict **disqualifies outright**, regardless of how good the
  market data looks.
- A screen that could not run reports `unknown`, **never `safe`**.
- Individual checks are `null` when unreported, never `false`: "we couldn't
  read whether the mint authority is revoked" and "the mint authority is
  NOT revoked" mean opposite things to a buyer.
- Chains with no safety source (i.e. anything that isn't Solana today) get
  no screen at all — surfaced as "no screen", scored as unverified.

### Outcome tracking

`gem_outcomes` records price at +24h and +7d, plus **liquidity at +7d**,
for the scans the scanner actually *called* (score ≥ alert threshold) — not
every routine rescan, which would flood the sample with duplicates. The
liquidity figure exists because "how often did this point at something
whose liquidity then vanished" is the number that matters most here, and an
average return would hide exactly that. The performance surface reports
"not enough data yet" below 20 recorded outcomes rather than quoting a win
rate off a handful of samples.

**Rugs are outcomes, not gaps** (migration 033). Each priced outcome
carries an `outcome_basis_<horizon>`:
- `observed`: a quote with liquidity still there. The move is real.
- `pool_gone`: no pair a full day (`GEM_POOL_GONE_GRACE_MS`) past the
  horizon. Written off at −100%, price 0. Never on a pass where the feed
  returned nothing for the whole chain, which is a feed problem, not a
  chain-wide rug.
- `liquidity_collapsed`: liquidity under a fifth of what it was at scan,
  the same line `liquidityCollapsePct` uses. Written off at −100%; the
  quote is kept in `price_after_*`.

Before this, a vanished pool stayed pending forever and a drained one
counted at its last quote. Doing that to both sides is only fair if the
picks and the controls rug at the same rate, which is the thing being
measured. It also clogged the oldest-first pending queue: dead rows sat
at its head and newer outcomes behind them waited. The rule applies to
both the scanner's picks and the control group. The migration re-applies
the collapse rule to 7d rows already recorded (their liquidity was stored).
24h rows from before it stay as recorded.

### Known limitations

- Solana only for safety screening. HyperEVM pair data is available through
  DexScreener (chain id `hyperevm`), but no EVM safety source is wired up,
  so those tokens would be surfaced unverified — which is why only
  `solana` is enabled by default.
- Honeypot and contract screening on EVM chains comes from GoPlus
  (`sources/goplus.ts`), under the same two rules RugCheck follows: a
  screen that could not run reports `unknown` and never `safe`, and an
  individual check is `null` when unreported rather than `false`. GoPlus
  sends its booleans as the strings "0"/"1" and omits keys it has no
  answer for, so anything that is neither string reads as null — coercing
  it to false would turn "we could not tell whether this is a honeypot"
  into "this is not a honeypot".
- `CompositeSafetySource` routes each chain to whichever source covers it
  (RugCheck for Solana, GoPlus for EVM). A chain neither covers still
  produces a report — `unknown`, with the chain named — because the rule
  each source follows has to survive being composed.
- The GoPlus chain table lists only chains it is known to index. Notably
  **absent: `robinhood`**. Its EVM id is known (4663), but whether GoPlus
  covers a chain that new is not, and a screen that returns nothing while
  looking like it ran is worse than no screen at all.
- No holder-growth or social signals.
- Token names and symbols come from on-chain metadata that anyone can set;
  they are HTML-escaped before display but are not otherwise trustworthy.
- On a chain with no safety source, the gem alert leads with the fact that
  nothing screened the token, **above** the Gem Score. The sentence had
  always been in the message, at position six of the reasons list under a
  headline score — where it read as a footnote to a recommendation. An
  alert's default reading is "worth acting on", so the fact that
  contradicts it has to arrive before the number, not after.

### The control group (added later)

`gem_outcomes` answers "when the scanner called something, what happened",
and the score bands answer "did a higher score precede a better outcome".
Neither can answer the question the money depends on — **was passing the
filter worth anything at all** — because every row in both went through
the same filter. A hit rate with no control is the one thing this codebase
refuses to publish, and the gem page was publishing one.

So each scan keeps a bounded random sample (5) of the candidates it
**rejected** and prices them over the same horizons, from the same source,
against the same 3% round-trip cost floor. `gem_baseline_candidates` holds
both the observation and its outcome; there is no "did the scanner call
this one" question to answer for a control, so there is nothing for a
second table to hold.

**Only some rejections qualify**, and picking the wrong ones would flatter
the scanner rather than test it:

- `liquidity_too_low` / `volume_too_low` — a pool nobody trades. Its
  printed move is an artefact you could not have transacted at, so
  counting it as the alternative is fiction.
- `missing_*_data` — unreadable then, unpriceable honestly now.
- Anything the safety screen rejected never reaches the list at all:
  screening runs only after the market gate passes, and "you could have
  bought the rug instead" is not a comparison worth making.

What remains is tokens that were simply the wrong **profile** — too big,
too new, or already pumped — each of which was something a person could
genuinely have bought that day. The sample is random rather than the first
N, because candidates arrive in discovery order and that order correlates
with volume and recency on every feed we read; taking the head would
quietly build a control group of the biggest, newest rejects.

`failureCounts` is reported alongside, so a "market baseline" that turned
out to be entirely already-pumped tokens is visible rather than implied.

### Agresti-Caffo, and the hole it closed

The two-proportion margin used to be a plain Wald interval, which has a
hole at exactly the values this system produces early on: at 0% or 100%
the variance term for that arm is **zero**, so a *single* observation that
happened to go the right way produced a 9,8pp margin against a 50pp gap
and the page said "beats" — a rule against claiming edge without evidence,
defeated by having almost none.

One notional win and one notional loss are now added to each arm before
the variance is computed, and the verdict is decided on the correspondingly
shrunk difference (the raw difference is still what gets *reported* — that
is what actually happened). On production sample sizes this changes
nothing: 1,081pp against 1,081pp on the real signal counts. On thin ones it
refuses, which is the only direction worth erring in here.

`samplesNeeded` walks up from the closed-form estimate to the smallest
count that actually produces a verdict, rather than inverting the adjusted
formula in closed form — a function that promises a sample size which then
fails to deliver one is worse than a function that promises nothing.

### A watchdog that could not see the failure it was for

The WebSocket client had one staleness timer per *connection*, reset by any
traffic on it. BTC, ETH, SOL and HYPE share a single futures socket, and
BTC alone pushes something every couple of seconds — so the timer was fed
continuously while HYPEUSDT delivered nothing for seventeen hours, and
`/status` correctly reported every connection open the whole time. The only
self-healing mechanism in the collector was structurally blind to a
per-symbol outage inside a healthy socket.

Staleness is now tracked per subscribed stream as well, and the log names
which streams went quiet. It is **opt-in**, set for klines only: Binance
pushes kline updates every second or two on every timeframe, but
`@forceOrder` is genuinely sparse — nobody being liquidated is the normal
state — and a per-stream timeout there would terminate a healthy socket on
a fixed cycle forever.

It also **gives up after three reconnects**. A reconnect rebuilds the whole
socket, so every symbol on it takes a gap; doing that every five minutes
because one symbol is delisted and never coming back would trade a silent
one-symbol outage for a repeating all-symbol one. After three tries the
conclusion is upstream, the socket is left alone, and the symbol reads as
stale on `/status` — which is the honest answer.

### The evidence was being erased on every deploy

`symbolIngest` — the map that separates "no candle is arriving" (a
connection fault) from "candles arrive and nothing comes out" (our bug) —
lived only in worker memory, and the heartbeat overwrites the stored copy
wholesale. So every restart replaced it with `{}`, and anyone looking at
`/status` within fifteen minutes of a deploy saw "chưa rõ" for every
symbol. That is why HYPEUSDT went days without a diagnosis: the
instrumentation existed and was destroyed by the very deploys that
prompted people to look.

The worker now seeds the map from the last run at boot. Honest, because
the question is "when did a candle for this symbol last arrive", and that
does not reset because a process did. A seeded stamp can be newer than
anything the current process has seen, so the collector card's warming-up
rule is what keeps a young deploy from reading it as a pipeline fault.

### A confidence term that measured nothing

`SPOT_CONFIRMED_RALLY` passed `confirmed: 2, totalChecks: 2` — a hardcoded
full mark. The confirmation term is 30% of the confidence formula, so
every instance of this signal type received a constant 30 points however
weak the rally was, and the number could not distinguish one instance from
another through that term at all.

The visible harm was cross-type: `confirmed`/`totalChecks` is documented as
counting the rule's *optional* checks, so a rule with a real check that
failed scores 0 there. The same market state therefore read **68%** under
this rule and **38%** under one whose check did not hold, purely because
this rule had nothing able to fail — and the Signals page shows the two
side by side.

The rule now has two genuine optional checks, both conditions the trigger
permits either way: spot buying clearing the meaningful skew threshold
(the trigger only asks for *above zero*), and volume above its normal
band.

Its magnitude term was wrong in the same spirit: it scored the spot CVD
skew against `cvdSkewRatio` (0,15), **a threshold this rule never
applies**. Everything from skew 0 to 0,15 therefore sat on the magnitude
floor of 20 regardless of how it differed — the opposite of what
`magnitudeFromRatio` documents ("~20 right at the threshold, 100 at 3x").
Magnitude is now the price move against `priceChangePct`, which is the
quantity the rule actually gates on.

`SHORT_COVERING_POSSIBLE` has the same hardcoded 1-of-1, and is left as
is: its `confidenceCap` of 65 bounds the inflation, so the number cannot
run away. Worth revisiting, not urgent.

Stored confidences from before this change were computed under the old
definition. Nothing aggregates them — the value is read back only for the
alert re-trigger comparison — so no version column is needed, but the
first signal of each type after the deploy may re-alert once as the value
steps down past `ALERT_CONFIDENCE_DELTA_RETRIGGER`.

### A wrong chain id looked exactly like a quiet chain

`GEM_CHAINS` takes DexScreener `chainId` strings, and getting one wrong
produced zero candidates forever with nothing said. Worse,
`GECKO_NETWORK_BY_CHAIN` maps exactly one chain (`solana`), so every other
chain silently ran on **one** discovery feed instead of two — GeckoTerminal
returned an empty array, which recorded as `0`, identical to having run and
found nothing. Half the discovery could be switched off and the logs read
as a slow market. This had been true in production for days.

Three things now separate those states:

- A discovery source can declare `supportsChain`, so a skipped feed records
  `'unsupported'` rather than `0`. Failure still records `0` — an upstream
  having a bad minute is not the same as a missing mapping, and conflating
  them sends the reader to the wrong fix.
- A chain no feed covers is logged at **error** on the first scan. That is
  knowable with no network call and permanent until the config changes.
- `gem_chain_health` accumulates consecutive empty scans per chain, and
  `/status` names a chain that has found nothing for hours — pointing at
  the chain id, since that is usually what is wrong.

Six empty scans, at one scan per thirty minutes, is three hours: long
enough not to fire on a genuinely slow afternoon, short enough to catch a
typo the same day. Severity wins over the lesser fault: a chain silent for
hours reads as broken even when a feed is also unmapped, since labelling
that merely "missing a source" buries the bigger problem — and the missing
feed still shows on the sources line.

A table rather than worker memory, for the reason `symbolIngest` taught: a
scan runs every thirty minutes, so an in-memory record would be empty for
half an hour after every deploy, which is exactly when somebody looks.

## 17. Price-shock signals (`PRICE_SPIKE_UP` / `PRICE_SPIKE_DOWN`)

Not from the spec. Added because every other rule describes *structure* —
who is buying, with whose money, against what positioning — and none of
them answers the question a holder asks first: did the price just do
something violent? A large candle can pass every structural filter and
still be the only thing worth being woken up for.

**"Abnormal" is measured against the symbol's own recent range, not a
fixed percentage.** A fixed percentage is wrong for everything: 3% is a
crash for BTC on a quiet week and a rounding error for a small cap in a
bull run. The comparison is `|changePct| / baselineAtrPct`, where the
baseline is the mean true range of the **14 candles before this one**.

Three choices in there are deliberate and each has a test:

- **The baseline excludes the candle being judged.** `price.atrPct`
  includes it, which is right for describing a market and wrong for
  detecting a shock: a candle that moves five times the usual amount
  inflates its own denominator, so the biggest moves would be the ones
  that quietly stop qualifying.
- **No baseline means no signal, not a signal against zero.**
  `baselineAtrPct` is `null` below ten prior candles, and null below any
  movement at all. Read as 0 it would make every tick infinitely
  abnormal — an alert storm on every cold start, which is how a channel
  gets muted.
- **Up and down are separate types.** Their follow-through is different,
  and blending them would produce one hit rate that averages the two into
  a meaningless coin flip on `/performance`.

Defaults: `THRESH_PRICE_SHOCK_ATR_MULT=3` (severity escalates at 1,5× and
2× that) and `THRESH_PRICE_SHOCK_MIN_MOVE_PCT=1`, an absolute floor so a
flat market cannot manufacture a shock out of noise. Both are guesses at
"rare enough to be worth reading", not measured thresholds — the
`/performance` tab is what will eventually say whether either number is
right, and until it has 30 recorded outcomes per type it will say so.

## 18. Wide coin scan (`/coins`)
The deep pipeline (WebSocket klines on every timeframe, OI, funding,
liquidations) costs memory per symbol, and the free host has 512 MB. So the
wider list is a separate, REST-only read: once a day, for the top
`COIN_SCAN_TOP_N` (default 30) USDT spot pairs by 24h quote volume — about
three requests per coin plus two ticker calls. Decisions:

- **Universe by spot volume**, not market cap: Binance has no market-cap
  endpoint, and volume is what makes a coin readable at all. Stablecoins,
  fiat and wrapped tokens are excluded by name; anything whose last 30
  closes stayed within 2% is skipped as pegged (this caught `UUSDT`, which
  no list had). BTC is always included — it is the yardstick.
- **Perp matching** tries `X`, `1000X`, `1000000X`. Binance's OI on a
  1000x perp is in those units; it is scaled back to coins before it is
  summed with other venues (below).
- **Relative strength, not a score.** RS vs BTC (7d/30d), the ratio against
  its 20-day mean, and the average excess return on BTC's red days are
  separate columns. Ranking defaults to 30-day RS.
- **Flow label from 7 days**: price direction (±3%) first, then spot taker
  skew, OI change in contracts and funding scaled to 8h. Thresholds live in
  `CoinScanThresholds` (shared config) and are first guesses; the taker
  skew threshold (3%) is set just outside the −3.1%…+1.0% that ten majors'
  30-day skew drifted within when measured (2026-10).
- **`short_squeeze` ("Short bị ép")**: a rise with OI up ≥ `oiRisePct` and
  average funding ≤ `fundingShortsPayPct` (−0.005%/8h). With shorts paying,
  the new positions are mostly shorts leaning against the move, the
  opposite risk to longs crowding in, so it is no longer folded into
  `leverage_led` or `spot_and_leverage`. Checked after `short_covering`
  (OI falling) and before the spot branches. Added after BAT on 13/10
  (OI +251%, funding −0.037%) read as "Spot + đòn bẩy" on a 3.5% skew.
- **Thin spot is relative** (`flagThinSpot`): a coin whose spot/perp
  volume ratio is under half of the day's median gets an `unknowns` note.
  A fixed 10% flagged BTC and ETH on OKX, where perps out-trade spot on
  almost every coin; the note is for coins thin *next to their peers*.
- **Futures refused ≠ scan failed.** A 418 ban or a 451/403 region block on
  the futures host leaves the spot read intact and says so per coin; the
  sandbox this was built in gets 451 from `fapi.binance.com`, which is how
  this case was found. A refused spot host fails the run, and the hourly
  tick retries it.
- **…but a spot-only day is the last resort (2026-10-21).** Production's
  Render IP got spot from Binance and 451 from its futures host, so whole
  days were stored with no OI or funding for any coin: seven of the
  fourteen labels (leverage_led, short_squeeze, short_covering,
  spot_and_leverage, shorts_building, long_unwind, leverage_building)
  cannot be reached without them, and the exit alert's funding flip was
  blind. On 20/10 ZEC and WLD read "Tăng, spot chưa xác nhận" from Binance
  spot alone and "Đòn bẩy kéo" from OKX (OI +20% and +25%). Now a Binance
  day whose futures were refused is re-read whole from OKX, still one
  exchange a day; the Binance spot-only day is kept only when OKX cannot
  read futures either or fails.
- **OKX when Binance refuses the server.** Production's shared Render IP is
  banned by Binance spot for hours at a time (the setup scan had failed 68
  runs in a row before this shipped), so a refused Binance scan is re-run
  whole from OKX: tickers (`instCategory` "1" only, which drops tokenized
  stocks and gold), `1Dutc` candles, the `rubik` taker split, OI in coins
  and funding. A day is one exchange, never a mix, and is stored with its
  `exchange` (migration 029). OKX's taker volume is per coin across all its
  spot pairs and on Hong Kong days, assigned to the UTC day it overlaps by
  16 hours; only its buy/sell ratio is read. Measured the same week, the
  two venues' 7-day skew agreed in sign on SOL, LINK, ZEC, ETH and DOGE
  and disagreed on BNB and TRX — a real difference between venues, which
  is why the days are kept apart. Any other Binance failure is rethrown,
  not covered by OKX.
- **OI summed across venues, the one exception to "one exchange a day".**
  The 7-day OI change is the scan's own exchange (Binance, or OKX on a
  fallback day) plus every venue in `COIN_SCAN_OI_VENUES` (default Bybit
  and Gate; OKX too on a Binance day), all free public endpoints, summed
  in coins per UTC day (`sumDailyOpenInterest`). One venue's OI is one
  venue's crowd: leverage moving from OKX to Bybit read as "OI falling".
  OI in coins adds up across venues in a way taker skew does not, which
  is why only OI is mixed. A venue is in a coin's sum only if it covers
  every day of the window; otherwise it is dropped for that coin (one
  missing only the forming day shifts the window back a day instead), so
  a listing that starts mid-week never reads as new positions. Another
  venue failing never fails the coin: it is just left out; the scan's
  own exchange failing still stops futures reads as before. OKX's OI
  moved from Hong Kong days (`1D`) to UTC days (`1Dutc`) to line up.
  Gate's figures are large next to OKX's (BTC ~1.7x, PEPE ~3x in coins
  on 2026-10-19), so its moves weigh heavily; drop it from the env var if
  that reads wrong. Bybit's shape is from its docs only: the build
  environment's region is blocked by Bybit's CDN. The worker log line
  `coin scan stored` has `oiVenues`, the number of coins each venue was
  summed into, which says whether a venue actually answers from Render.
- **Stored per day** (`coin_scan_rows`, migration 028) with the close on
  every row, so the labels and the RS ranking can later be judged against
  the next 7–30 days the same way signals are. Not judged yet: there is no
  claim here that a label or a high RS predicts anything.

## 19. 4H setups when Binance refuses the server
The setup scan used to skip any symbol whose daily bars came from the OKX
fallback, on the grounds that a scored plan must come from the exchange
the scores are about. On the shared Render IP that meant no setup scan at
all from 10/10 to 13/10 (68 failed runs), with nothing in Telegram to say
so. Now:

- When the daily bars come from OKX, the 4H bars do too
  (`OkxSpotCandles.fetchClosedBars`; OKX's 4H grid is the same UTC grid as
  Binance's), and the setup is stored with `exchange = 'okx'`
  (migration 030). The alert, `/setups` and the web panel say so.
- A setup is resolved only on bars from the exchange that found it: a
  stop is judged on that venue's wicks. A Binance setup found before a ban
  waits for Binance bars; 120 4H bars reach back 20 days, past the 14-day
  expiry, so its first touch is still found when Binance answers again.
- The per-kind stats still pool both exchanges. For BTC/ETH/SOL the gap
  between venues is a few basis points against ATR-sized stops; the
  column exists so the stats can be split if that ever stops being true.

## 20. Coin fundamentals (DefiLlama)
"Why would this coin go up" is answered only with what can be measured
for free: fees paid to the chain or protocol the token belongs to, TVL,
and stablecoins on the chain — each as a change against its own recent
past (fees: 30 days vs the 30 before; protocol TVL: 7 days; chain TVL and
stablecoins: 30 days).

- **Matching**: a chain by its gas token (`tokenSymbol`, the biggest chain
  when several claim it); a protocol by ticker, summed across its family
  (DefiLlama's `parentProtocol`: Uniswap V2/V3/V4 are one). When a ticker
  is shared, the family with the most fees wins, and one under $100K fees
  and $50M TVL is not a match. CEX rows are skipped (OKB is not "OKX's
  reserves"). A chain's own fee row is never counted again as a protocol of
  the same name (SOL). When the coin is a chain token, a protocol under the
  same ticker counts only if it earns more than the chain — which keeps
  Hyperliquid's exchange for HYPE and drops "Binance Alpha" for BNB.
- **Thresholds** (first guesses, in `FUNDAMENTAL_THRESHOLDS`): fees ±20%,
  TVL ±10%, stablecoins ±5%, and nothing on a base under $50M (TVL,
  stablecoins) or $100K (30-day fees). DOGE's $1.8M of TVL doubling is not
  a thesis.
- **No unlocks.** Every unlock calendar checked (DefiLlama emissions,
  Tokenomist) is paid. The page says so instead of guessing.
- **Failure isolation**: DefiLlama down costs a day its fundamentals
  (stored null), never its scan. The three big lists (~15 MB of JSON) are
  fetched one after another to keep the peak small on a 512 MB host; a run
  over 30 coins took 6 s and ~25 requests.
- Stored per coin per day (`coin_scan_rows.fundamentals`, migration 031),
  so the drivers can later be judged like the flow labels.

## 21. Setups on the scanned coins: watchlist and baseline

- **Question.** Knowing which coins are strong says nothing about when to
  buy one. The 4H setup detector (pullback, breakout-retest, ≥1:2 R:R,
  §setups) already turns a chart into entry/stop/target for BTC/ETH/SOL;
  it now also runs over the scanned coins, so "strong coin + setup" can be
  told apart from "any coin + setup".
- **Watchlist** (`pickWatchlist`, pure): RS vs BTC over 30 days > 0 and the
  RS line above its 20-day average; no selling flow label (`spot_selling`,
  `shorts_building`, `distribution`); not a coin whose DefiLlama drivers are
  all bearish. Strongest by 30-day RS first, 6 by default. Gates and one
  ordering, no score. The core symbols are excluded (the trend cycle reads
  them).
- **Baseline.** Every other scanned coin goes through the same detector on
  the same hours and is stored as cohort `scan`, never alerted. Comparing
  watchlist setups with *those* (not with BTC/ETH/SOL) holds the detector,
  the period and the universe fixed, so only the watchlist rule differs.
  Win = target reached; same Agresti-Caffo test as signals, both kinds
  pooled, no verdict under 20 resolved setups per side.
- **Alerts** carry ⭐ and the reason the coin was listed, and say plainly
  that the setup is being tested and not to put real money on it until the
  comparison has a verdict.
- **Survivorship.** A coin that leaves the top 30 keeps being read until its
  open setups resolve (no new ones are looked for), or the record would keep
  only the coins that stayed popular.
- **Cost on a rationed IP.** Daily bars are read once per UTC day per coin
  (cached in memory), 4H bars hourly; one Binance refusal moves the rest of
  the run to OKX instead of asking ~30 more times. 250 ms between coins.
  A scan older than 3 days stops new detections (its watchlist is stale).
- **Context** (scan day, 30-day RS, flow label) is stored with each setup,
  because the next day's scan may list the coin differently.
- **BTC's daily trend** (migration 041). The detector reads only the coin's
  own structure, so a NEAR pullback was offered on 23/10 with BTC's 1D
  in a downtrend, and the card could only say "check BTC first". Whether
  that matters is now measured instead of assumed: BTC's stored trend is
  written on each setup at detection (it is overwritten daily, so it
  cannot be recovered later; older rows stay null and are left out), and
  resolved setups are split into "BTC down" against the rest, every
  cohort pooled, BTC's own left out (the detector never offers one while
  BTC is down). Same test and 20-per-side floor as the watchlist
  comparison. The detector and the alerts are unchanged until it has a
  verdict; the alert and card only say when BTC was down.
- **Live price on the card.** The entry is a closed 4H bar's close, often
  hours old by the time anyone reads it. The card now reads OKX's last
  price (`/api/coins/live`, which also prices open setups' symbols) and
  says how far it is from the entry, the R:R if entered now with the same
  stop and target, and flags under 1:1.5 ("đã chạy xa"), within a quarter
  of the risk from the stop (the journal's "near" line), or already past
  either level. OKX for a Binance-found setup differs by basis points.
  Nothing is stored; the setup is still resolved on its own exchange's bars.
- **Replay, 24/10/2026: no edge; filters tightened and alerts off.** The
  NEAR pullback of 23/10 stopped out (−1R, a reader's real 10.5$), so the
  production detector was replayed walk-forward on OKX spot: 41 liquid
  coins, ~950 daily and 3,300 4H bars each (May 2025 – Oct 2026, BTC
  102k → 81k), the worker's own rules (daily bars closed before each 4H
  close, outcome by `resolveSetupOutcome`, 14-day expiry), scored one
  position per coin at a time:
  | Variant | Setups | Target hit | Avg R |
  |---|---|---|---|
  | Detector as it was | 155 | 13% | −0.39 |
  | Touch within one 4H ATR (not ½ daily ATR) | 137 | 13% | −0.34 |
  | Stop ≤ 7% of entry | 150 | 13% | −0.34 |
  | Coin ≥ BTC over the last 3 days | 60 | 18% | −0.28 |
  | Wider stop (1–3 × ATR under the level) | 42–129 | 10–14% | −0.32 … −0.43 |
  | 4H-ATR touch + coin ≥ BTC (shipped) | 48 | 19% | −0.27 |
  | Random long whenever 1D is up (4.5% stop, 2R) | 814 | 28% | −0.13 |
  The losses were stops, not expiries: 128 of 155, median 1.3 days, at a
  median 4.5% stop — price takes the swing low before any bounce. The
  NEAR card's "sát đáy 1D" was a wick 6.6% above the level, let in by the
  half-daily-ATR zone, which is why the touch is now one 4H ATR. Both
  shipped filters cut the loss and both halves of the sample agree on the
  direction, but nothing replayed positive, and the detector did worse
  than a random entry in the same regime. So `SETUP_ALERTS` now defaults
  to off (setups are still recorded and scored, so the cohort and BTC
  comparisons keep filling), and every card, `/setups` and the AI prompt
  carry the replay result (`SETUP_REPLAY_NOTE`). The breakout-retest kind
  was the worst slice (12 setups, −0.73R) but too few to judge alone.
  A falling market is the hardest test for a long-only scanner; turning
  alerts back on wants a replay that is positive, not just less negative.
  Setups stored before the new detector ran in production (worker boot
  with PR #50, 24/10/2026 11:09:50 UTC, `SETUP_FILTER_SINCE_MS`) are kept
  and resolved as before, never re-judged, but every screen labels them
  "bộ dò cũ" so an open one is not read as passing the new filters.

## 22. Exit-side alert for held and ⭐ coins (`coinWatch.ts`)

- **Question.** The watchlist and 4H setups say when a coin is worth
  entering; nothing said when the reason to hold it had gone.
- **Who is watched.** Open long/spot trades in the journal (any chat,
  symbols normalized `bat` → `BATUSDT`) and the previous day's ⭐ coins.
  Shorts are left out: a coin weakening is good news for them.
- **What counts as a change**, between the newly stored day and the one
  before, both from the same exchange: a turn into `short_covering`,
  `long_unwind`, `spot_selling`, `shorts_building` or `distribution`;
  funding from ≤ `fundingShortsPayPct` to positive (a squeeze ending); the
  RS line falling under its 20-day average; `short_squeeze` read on a
  second day running (§28, the one label the replay found to lead
  anything; it repeats daily while the squeeze lasts); losing the ⭐; or
  dropping out of the scanned universe entirely (found in a dry run: BAT, S and TIA
  left the top 30 on 14/10 and would otherwise have been silent).
- **When.** Once, right after `runCoinScanCycle` stores a new day (the
  hourly ticks return early once a day is in). One message to the alert
  chats, held coins first; nothing is sent without a change. A failed
  send is logged and never marks the scan job failed.
- **Between closes** (`coinWatchIntraday.ts`, hourly, job
  `coin_watch_intraday`). The same held and ⭐ coins (today's ⭐), read on
  OKX against their own value at the last daily close: spot price
  (`sodUtc0`), OI in coins (the `1Dutc` series, whose closed-day point is
  that day's last hourly value) and funding. Reported: price ≤ −3% with OI
  ≤ −5% (long unwind), price ≤ −3% with OI ≥ +5% (shorts building), price
  ≥ +3% with OI ≤ −5% (short covering), and the funding flip when the
  stored 7-day average was ≤ `fundingShortsPayPct` and every print settled
  since the close is positive, the running one not negative. The running
  estimate alone does not count: it swings within a period. Thresholds are
  `coinScan.intraday` in config, smaller than the 7-day ones because they
  cover hours; guesses like the rest, no verdict yet. Taker skew is not
  read (the daily bar is still forming), and OI is OKX's alone, not the
  multi-venue sum. Each coin and kind is claimed once per UTC day in
  `coin_watch_intraday_sent` (migration 039) before the send, so the hourly
  runs and a restart do not repeat it; a failed send loses that message.
- **Framing.** The message says it describes the last 7–30 days and is
  not a sell order; the decision stays with the thesis written in the
  journal.

## 23. Position size from the reader's account (`/risk`)

- **Question.** Neither the setups nor the coin scan has a verdict yet, so
  the one decision that protects the account whether or not they work is
  how much goes into each trade. The setup alert printed a size for a
  round 1,000$ / 1% example; anyone with a different account had to redo
  the arithmetic, or skip it.
- **Rule.** `units = account × risk% ÷ |entry − stop|`, so hitting the stop
  loses exactly the chosen share of the account
  (`packages/shared/src/sizing.ts`, pure, shared by the worker alert and
  the bot so they cannot disagree).
- **Stored per chat** on `bot_settings` (migration 035): `account_usd`
  (null until set, so an unset chat keeps the labelled example rather than
  a guess) and `risk_pct` (default 1). Set with `/risk VỐN [%RỦI_RO]`,
  cleared with `/risk off`.
- **Bounds.** Account ≥ 10$ (it also catches "1.000" typed with a thousands
  dot, which parses as 1). Risk 0.1–5%: above 5%, five stops in a row —
  routine for a setup with a sub-50% hit rate — cost over a quarter of the
  account. Enforced by the bot, the API and a database check.
- **When the size exceeds the account** (a stop very close to entry), the
  message gives the spot maximum and the smaller loss it implies, and
  says not to add leverage to reach the size. It never prints a leverage
  figure on its own, which would read as advice to borrow.
- **Not done.** The web dashboard has no login, so it has no account to
  size for and keeps the guide's 1% rule as text. The journal does not
  store a stop yet, so a trade's result is not expressed in R.

- **Stop on journal trades** (migration 040). Optional, set on `/trade …
  sl 140`, with `/stop SYMBOL GIÁ|off`, or on the web form; it must sit on
  the losing side of the entry. With a size, the bot prices the stop
  (`size × |entry − stop|`) against the chat's `/risk` rule and says when
  a trade risks more than 1.1× it, and when `/stop` moves a stop further
  from the entry. At close the result is stored in R
  (`(exit − entry) ÷ |entry − stop|`, sign flipped for a short) beside
  `pnl_pct`, never recomputed; under −1.1R is called out as a stop not
  honoured. The journal average in R covers only trades with a stop; the
  % figures still cover all. Never backfilled: a stop not written at
  entry cannot be recovered.
- **Stop alert** (`coinWatchIntraday.ts`, hourly). Open trades with a stop,
  shorts included, read on OKX spot: "hit" when the price is at or past
  the stop, "near" when under a quarter of the entry-to-stop distance is
  left. Sent to the chat that logged the trade (web trades to the alert
  chats), once per trade and kind a UTC day. Read at the hour: a wick
  through the stop between reads is missed, and a coin OKX does not list
  is never checked. It is a reminder of the plan, not an order.

## 24. The digest's "Của bạn" section and `/digest`

- **Question.** The morning digest was one text for every chat: the core
  symbols, 4h signals and the top coins. Nothing in it said how the
  reader's own positions stood, and the exit alert (§22) is silent on a
  quiet day by design. A missed message was gone for good.
- **"Của bạn"** (`apps/worker/src/personalDigest.ts`, pure), right under
  the title, per chat: its open journal trades priced at the same daily
  close the digest reads (trend read for the core symbols, coin scan for
  the rest), P&L in % and in $ when a size was logged, the scan's flow
  label and yesterday's when it changed on the same exchange; then the
  open setups from the core and ⭐ cohorts (never the baseline), newest
  first, sized for the chat's `/risk` account. Capped at 8 trades and 3
  setups. A trade outside the scan says it has no price rather than
  guessing one. A failed read sends everyone the shared text.
- **Stored** (migration 036): the shared text on `daily_digests.body`,
  each chat's full message in `daily_digest_chats`. Write failures are
  logged and never cost the send.
- **`/digest`** shows the stored message as sent, not a rebuild: one
  builder (the worker), so what was asked for and what arrived cannot
  drift apart. It says when the stored one is older than this morning
  (worker down past the 12h window) or not the chat's own.
- **Not done.** The section is a morning snapshot: a trade logged at noon
  shows from the next digest.

## 25. Airdrop research (`/airdrops`, `/farm`)

- **Question.** Which projects are worth farming for an airdrop, and has
  farming them paid for itself? Asked for directly; it is a research aid
  next to the gem scanner, not a signal.
- **Source.** DefiLlama `/protocols` (free, keyless, ~9 MB, ~9,000 rows),
  every six hours, first pass five minutes after boot
  (`apps/worker/src/airdropScan.ts`). Funding rounds (`/raises`) would be
  the other obvious input but answer HTTP 402 (paid plan), so the page
  sends the reader to look them up. Rows that do not parse are dropped and
  counted, not fatal.
- **Screen** (`packages/indicators/src/airdrop.ts`, pure). Kept: TVL ≥
  `AIRDROP_MIN_TVL_USD` (10M), no token (symbol `-`, no CoinGecko or CMC
  id), not deprecated/rugged/dead, not a stablecoin issuer, not a child of
  a parent that already has a token (read from its siblings). Dropped as
  never-airdrop: custodial and infrastructure categories (CEX, chains,
  canonical bridges, risk curators, capital allocators, stablecoin
  wrappers, RWA funds…) and products named after an exchange or a
  custodian ("Binance staked ETH", "WBTC"). Largest TVL first, capped at
  `AIRDROP_MAX_CANDIDATES` (150). On 2026-10-21 that was 133 of 8,784.
- **No score.** Each candidate carries reasons (TVL, +7d/+30d growth,
  listed within 180 days, ≥3 chains, audited) and unknowns (money leaving,
  no audit, no X account, no 30-day history yet). The web sorts by four
  separate questions (TVL, 7d, 30d, newest) and the bot shows two lists
  (largest, fastest-rising) rather than ranking them into one number.
- **What it cannot know.** Whether a token will ever launch, whether users
  get any of it, and a launch DefiLlama has not recorded yet: said once on
  the page and in every bot reply, not on each card.
- **30-day change** comes from our own stored rows (newest between 30 and
  37 days back) since DefiLlama only gives 1d/7d; null until that history
  exists. Rows are kept 120 days. A rerun replaces the day, so a protocol
  that launched a token since the last pass drops off.
- **Farm log** (migration 037): `airdrop_farms` (one active farm per
  project per chat, keyed by the folded name so `/farm Symbiotic` and the
  web button meet), `airdrop_farm_actions` (each interaction and its cost,
  ≥ 0). Activity is counted as distinct Monday-based UTC weeks and
  calendar months, because that is what recent airdrop criteria counted
  and what sybil filters look for the lack of. A farm untouched for 14
  days is called out. A claimed farm's net = reward − all costs logged.
  `wallet` is a label only; nothing here asks for an address or a key.
- **Strategy guide** (`/guide/airdrop`): choosing projects, a monthly gas
  budget, steady activity over bursts, sybil patterns, wallet security,
  what to record when the airdrop lands. It does not say to sell or hold.

## 27. Spot breakouts on the daily chart (`/breakouts`, Overview)

- **Why.** After the 4H setups replayed negative (§21) and the user gave
  up futures, the question was whether any simple spot rule on these
  coins had held up. Replayed on OKX daily bars of 41 liquid coins,
  27/08/2024 – 23/10/2026 (the first 200 days of data go to EMA200), spot
  only, 0.1% fee per side, one position per coin:
  | Rule | Trades | Win | Avg R | 1,000$ at 1% risk | Max drawdown |
  |---|---|---|---|---|---|
  | **20-day high, trail 10-day low, BTC up** (shipped) | 172 | 38% | +0.20 | 1,259$ | 13% |
  | 20-day high, trail 10-day low, no BTC gate | 225 | 36% | +0.17 | 1,227$ | 22% |
  | 50-day high, trail 20-day low, BTC up | 117 | 31% | +0.15 | 1,039$ | 14% |
  | EMA50 crosses above EMA200, exit under EMA50 | 83 | 25% | +0.05 | 1,026$ | 8% |
  | Hold BTC | | | | 1,367$ | 53% |
  | Weekly DCA into BTC | | | | 972$ | |
- **Why it is only a list.** Replaying the shipped module itself (400-bar
  windows, as the worker sees them) gives 175 trades, 36%, +0.17R, and by
  year: 2024 +1.53R (41 trades), 2025 −0.26R (100), 2026 −0.22R (34).
  All of the gain came from the rise of late 2024, one trade alone made
  +20.6R (without it the average is about +0.05R), the coins are today's
  survivors, and the rule was the best of six tried. So: no alert, the
  replay result on every screen that shows it, and the live record
  withheld until 30 closed trades.
- **Rule** (`packages/indicators/src/breakouts.ts`). BTC's daily close
  above its EMA200 and EMA50 above EMA200, or nothing is entered. A coin
  closing above the highest high of the 20 days before, and above its own
  EMA200, is entered at that close. Stop: the lowest low of the last 10
  days, entry day included, fixed — the order on the exchange. Exit: a
  daily close under the trail, the lowest low of the 10 days before that
  day, only raised. The stop is checked first each day, filled at the
  worse of the open and the stop. No target: the replay's winners were the
  ones left to run.
- **Worker** (`apps/worker/src/spotBreakouts.ts`, job `spot_breakouts`).
  Hourly tick, one run per UTC day after the close. OKX daily bars, 400
  per coin, for the 41 replayed pairs (`SPOT_BREAKOUT_SYMBOLS`,
  `DEFAULT_BREAKOUT_SYMBOLS`) plus any coin still open. Positions are
  walked forward from their entry bar every day, statelessly, so a missed
  day cannot leave the trail behind. A new breakout is taken only on the
  day BTC's regime was read on; a missed day's breakouts are lost rather
  than entered late. A coin that exited today is not re-entered today.
  Each run writes BTC's regime to `spot_breakout_runs` so the read-only
  API can say why the list is empty (migration 042).
- **Sizing.** Stops sit 10–15% away on these coins, so 1% risk on a small
  account is a few dollars per position; the bot sizes from `/risk` and
  says when spot cannot hold the size.

## 26. Sectors and flywheel (`/narratives`, `/sectors`, `/flywheel`)

- **Question.** Two reads from a trading course the user shared: "only one
  or two sectors pump at a time, the market tells you where money is",
  and "a project whose own cash flow buys its token (Hyperliquid's
  buyback) is the long-term sign". Both measured with free data.
- **Sectors** (`packages/indicators/src/sectors.ts`, worker
  `sectorScan.ts`). CoinGecko `/coins/markets` per category, the 30
  largest by market cap (`SECTOR_CATEGORIES`, default 20 categories in
  `DEFAULT_SECTOR_CATEGORIES`, `SECTOR_COINS_PER_CATEGORY`). Left out:
  stablecoins (CoinGecko's own list), coins under $10M market cap (a small
  category's top 30 reaches illiquid tokens), and coins up over 1,000% in
  7 days (listed that week, measured from launch). At least 5 coins or the
  sector is skipped for the day.
  - The median coin's 7d/30d return minus BTC's (`rs7d`, `rs30d`), so one
    big coin cannot speak for the sector; the market-cap weighted 7d return
    is kept beside it and a ≥10-point gap is called out.
  - Breadth: % of the coins beating BTC over the window. A plain average
    ≥5 points over BTC with breadth under 35% reads "Hẹp" (a few coins
    carry it); the median cannot show that, since a median above BTC
    already means half the coins beat it.
  - Labels from the two windows: leading (both beat BTC), emerging (7d
    only), fading (30d only), lagging (neither). No score.
  - Hourly ticks, incremental: only categories missing for the UTC day are
    fetched, BTC first (one failed call stops the run). Keyless CoinGecko
    allows a few calls a minute per IP, shared on Render, so calls are 6 s
    apart (2.5 s with `COINGECKO_API_KEY`, a free demo key).
- **Flywheel** (`packages/indicators/src/flywheel.ts`, worker
  `flywheelScan.ts`). DefiLlama `overview/fees?dataType=dailyHoldersRevenue`:
  what reached token holders in 30 days (buyback, burn, fee share), summed
  per parent protocol, against the 30 days before. Token and market cap
  from `lite/protocols2` (protocols and parents with CoinGecko ids) and
  `/v2/chains`; price and market cap preferably from CoinGecko, falling
  back to DefiLlama's. Kept: ≥ $100K in 30 days
  (`FLYWHEEL_MIN_HOLDERS_REVENUE_30D`) and a token to hold; top 100.
  - "%/năm vốn hoá" = 30 days × 365/30 ÷ market cap, like a dividend
    yield at today's price. Over 50% is flagged: usually a one-off payout
    or a tiny circulating cap.
  - "Lệch pha" when holders revenue is up ≥20% on the month while the
    price is down ≥10%: the loop and the price disagree.
  - DefiLlama's own `methodology.HoldersRevenue` sentence is shown as the
    mechanism, in English, rather than paraphrased.
  - On 2026-10-21: 1,230 holders-revenue rows → 73 families, 67 priced.
- Both kept 120 days, one row per item per UTC day (migration 038).
- **Not done.** Sector history is stored but not yet charted; flywheel is
  not yet shown on `/lookup` for the coin being looked up.

## 28. Replaying the flow labels (`scripts/flow-replay/`)

- **Why.** The coin-scan edge report needs months of stored scans (TODO),
  and after Kronos and TimesFM 3.0 found no direction in price alone
  (`scripts/kronos/`), the labels built on spot taker flow, OI and funding
  were the remaining candidate. The history was rebuilt instead of waited
  for: Binance's archive for daily spot bars with the taker split and for
  funding, OKX for OI in coins (from about April 2024), the production
  `readCoin` over every coin-day, timed like the 00:45 UTC scan. Not the
  stored labels: production mixes venues.
- **Result.** 41 coins, 2/4/2024 – 5/10/2026, 35,588 coin-days. Each
  label's 3/7/14-day return against the day's average coin, by year, with
  a within-day label shuffle as the test (42 tests, so ~2 at p < 0.05 by
  chance). Only `short_squeeze` holds: 14 days on −2.6% (p 0.001, 394
  coin-days, 30 coins; 7 days −1.3%, p 0.002), 2024 −5.1%, 2025 −4.6%,
  2026 −2.4% on the median (+2.2% on the mean, Q2 2026 the exception).
  The first day of a squeeze is only −0.6%; the weakness is in coins that
  stay labelled. No buy-side label clears the bar: `spot_led` +0.3–0.4%
  at 3–7 days (p 0.09–0.17), nothing at 14.
- **Use.** The user buys spot only, so this is an exit reason, not a
  trade: the held/⭐ alert (§22) reports a second day of `short_squeeze`,
  and the label's text on the web and in the AI guide carries the result.
  The labels stay descriptions; none is a buy signal.
- **As a short** (`scripts/flow-replay/short.py`, 2026-10-27). Short the
  perpetual at the open after the second labelled day, ATR(14) stop,
  14 days, 0.05% per side and funding: 77 trades, 1.5 × ATR +0.05R vs
  +0.04R for a blind short (p 0.42); 2 × ATR +0.15R (p 0.06), 2024 and
  2026 negative. Unstopped +3.7% but with −62% (WLD) and −30% squeezes.
  Hedged with a BTC long +3.0% in 2024–2025, −0.4% in 2026. The relative
  weakness is real, the stop eats it: no short signal is added.

## 29. Access key for personal data

- **Why.** The API was written as read-only market data, then gained the
  journal, farms, watches and per-chat settings with no check on who asks.
  On 2026-12-22 production `/api/journal` answered any caller, and the
  matching PATCH/DELETE routes had no check either.
- **One shared key, not accounts.** There is one owner. `API_ACCESS_KEY`
  guards the personal prefixes and every write by method, so a new write
  route is closed by default (`apps/api/src/accessGuard.ts`).
- **Open when unset**, with a warning in the API log, so a deploy cannot
  lock the owner out. The lock starts when the variable is set.
- **Not covered.** The Telegram bot answers whoever messages it, each with
  their own chat's data.
