# How Wick Recovery Lab measures break-even

Wick Recovery Lab asks how long a hypothetical ticket took to recover its initial USDC outlay in a single Solana pool. It uses two types of observations. Another trader's swap can establish that a given quantity changed hands. A later minute close can show that a price crossed a modeled threshold. The dashboard reports both with their own clocks and denominators. Each event gets an independent hypothetical ticket. The study sends no transactions.

## Two entry rules

| Setting | Posted limit | Post-wick buy |
| --- | --- | --- |
| When the setup becomes observable | The preceding contiguous minute has closed. Set a ceiling at its close times `1 − depthBps / 10,000`. | The wick minute has closed. Measure its lower shadow from the lower of its open and close to its low. |
| Which candles enter the sample | A completed, positive-volume candle touched the ceiling and had a low below its open and close. The qualifying wick label is known only afterward. | A completed, positive-volume candle had a lower shadow at least as deep as requested. |
| Entry evidence | In that same minute, a buy transferred enough base units and its adverse-adjusted execution price fit the pre-existing ceiling. | In the next 15 minutes, the first buy transferred at least the ticket's quote notional and enough base units. The 15-minute interval includes its start and excludes its end. |
| Event without a witnessed buy | A secondary chart can illustrate the close-price path assuming a full ticket at the posted ceiling. | The event remains without a priced entry. |

The posted limit describes a conditional sample of prior quotes. A trader placing the ceiling could not know in advance that the next candle would close as a wick. The post-wick rule uses only information available at each decision point. These rules produce different wick samples. Direct comparisons should include the sample counts.

The entry evidence requires one same-direction, sufficient-size transaction in the selected pool. Each post-wick buy signature can supply one hypothetical entry per pool and scenario. If two qualifying buys share the earliest second, that post-wick case is marked ambiguous. Increasing the hypothetical ticket can exclude one of those buys and resolve an ambiguity, so the witnessed count can increase with ticket size. For posted limits the model uses the least favorable qualifying buy price in the earliest qualifying second.

## Cash and trade direction

All prices in the published capture are **USDC per base token**. Direction comes from the actual tokens transferred. A buy spends USDC and receives base. A sell spends base and receives USDC. `ticketUSD` and `networkFeeUSD` are model field names for amounts in the quote unit, USDC here.

Let `f` be the incremental fee per side, `s` the adverse execution rate, and `nBuy` and `nSell` the fixed network charges, all specified by the scenario. The ticket includes its buy-side costs.

```text
entry execution price = observed buy price × (1 + s)
acquired base units   = (ticket − nBuy) / [(1 + f) × entry execution price]
net sell proceeds     = units × observed sell price × (1 − s) × (1 − f) − nSell
break-even sell price = (ticket + nSell) / [units × (1 − s) × (1 − f)]
```

| Scenario | Additional execution slippage per side | Additional fee per side | Network charge per side |
| --- | ---: | ---: | ---: |
| Reference | 0 bp | 0 bp | 0 USDC |
| Standard | 5 bp | 0 bp | 0.0003 USDC |
| Stress | 15 bp | 5 bp | 0.005 USDC |

The historical exchange ratio already includes the economic effects present in the user's transfer amounts. These scenarios charge incremental friction only. Network costs in actual transactions vary with priority fees, routes and the exchange rate of SOL. The generic model also accepts different charges on the two legs.

## Recovery and coverage

Start the clock at the signed buy witness. Examine sells strictly later than its timestamp, in another transaction, selling at least the entire modeled base quantity. The first observed sell whose net proceeds cover the ticket gives the recovery time. Different transactions in the entry second cannot prove execution order. The model never uses the wick candle's high to infer a sale.

| Result | Interpretation |
| --- | --- |
| Recovered | At least one later, size-qualified sell supports modeled recovery. A missing earlier interval makes this an upper bound on elapsed time to a possible earlier crossing. |
| Unrecovered | The selected window elapsed with complete declared provider coverage and yielded no qualifying exit. |
| Data gap | The clock elapsed but the provider tape did not cover every required second. |
| Censored | The snapshot ended before the chosen window elapsed. |
| Unwitnessed | Available buys did not establish an entry under this rule. Partial entry coverage can hide earlier trades. |

For each of 10, 30 and 60 minutes, the main rate is `recovered / mature`. A mature window requires an observed entry, a fully elapsed horizon and continuous declared tape through the deadline's final second. A mature failure contributes to the denominator. An observed success on incomplete coverage remains inspectable and is excluded from this rate. An empty denominator returns `null`.

The collector reads up to 300 recent pool swaps per snapshot. It excludes the earliest incomplete minute on saturated pages, clips to the common cutoff, and conservatively ends a tape at the last returned swap when it occurs earlier. An anomalous or unidentified trade invalidates the compiler's continuous-coverage declaration. Older swaps may already have left the public endpoint. Coverage describes the provider's eligible returned swaps. It cannot establish perfect indexing of the chain, a block producer's ordering of a hypothetical transaction or the outcome of adding an extra trade to a thin pool. [GeckoTerminal pool trades](https://docs.coingecko.com/reference/pool-trades-contract-address)

## Chart and CoinGecko reference

Signed-sell chart points show modeled net return as a percentage of the starting ticket. Each five-minute bucket contributes its last observed qualifying sell. The chart also preserves the first observed break-even witness. The mark-only series uses later completed, positive-volume minute closes. It excludes the entry minute. Missing bars stay missing. A close provides no evidence of sell direction, order priority or size at that price. [CoinGecko pool OHLCV](https://docs.coingecko.com/demo/reference/pool-ohlcv-contract-address)

The market comparison divides the CoinGecko base token's USD price by the latest preceding USDC/USD observation. The base and USDC observations must be within ten minutes. The dashboard uses the resulting benchmark only when it predates or coincides with the event and is at most ten minutes old. The displayed basis equals `(pool exchange ratio / benchmark − 1) × 10,000`. For an unwitnessed event the pool reference is the wick close. This comparison gives cross-market context. API publication time, revision history, transfer latency and executable cross-market liquidity are outside its scope. [CoinGecko historical charts](https://docs.coingecko.com/demo/reference/coins-id-market-chart)

## Reproducing a capture

The collector defaults to the public GeckoTerminal pool API and CoinGecko global market charts. Demo mode accepts a locally set `COINGECKO_DEMO_API_KEY`. Pro mode accepts `COINGECKO_PRO_API_KEY`. Access depends on the account's API plan. Commands work from the project root with Python 3.10+ and Node 22+.

```sh
python scripts/collect.py --mode keyless
node scripts/compile-evidence.mjs --input "$HOME/.wick-recovery-lab/private/observations.json"
node --test lib/replay.test.mjs tests/compile.test.mjs
```

The compiler records the SHA-256 of its private input. A new collection produces a new rolling capture. The public snapshot keeps original derived metrics, at most eight selected events per rule and scenario, aggregated relative traces, and transaction links. Events are sampled round-robin across outcomes, earliest first within an outcome. The summary uses every eligible event. Public files live in `web/data/`. Raw responses and the normalized input stay outside the repository. Solscan receipts identify the historical transactions associated with each sample. [GeckoTerminal](https://www.geckoterminal.com/) · [CoinGecko](https://www.coingecko.com/)

To enable an offline rebuild of your own capture, add `--raw "$HOME/.wick-recovery-lab/private/raw"` on collection. The following command checks the source URL and SHA-256 of every locally retained response and reconstructs the input at the original cutoff. On the published snapshot, all 17 private response receipts reproduced the original input bytes and all five public JSON files.

```sh
python scripts/collect.py --replay-from "$HOME/.wick-recovery-lab/private/observations.json" \
  --raw "$HOME/.wick-recovery-lab/private/raw" --output "$HOME/.wick-recovery-lab/private/rebuilt.json"
node scripts/compile-evidence.mjs --input "$HOME/.wick-recovery-lab/private/rebuilt.json" --out "$HOME/.wick-recovery-lab/rebuilt-public"
```

## Module contract

`analyzePool(pool, settings)` accepts `candles: [{t,o,h,l,c,v}]`, `trades: [{t,side,price,usd,tx,baseAmount?}]`, an exclusive UTC-second cutoff `asOf`, and half-open `tradeCoverage: [{start,end}]`. The optional `baseAmount` takes precedence over size inferred from the quote notional. Times are UTC Unix seconds. `settings.mode` accepts `posted` or `confirmed`. Without explicit trade coverage, evidence-backed recoveries remain inspectable and complete-case rates are unavailable.

`summary.rates` has one row per horizon with `mature`, `recovered`, `unrecovered`, `censored`, `dataGaps`, `observedRecoveries` and a fractional `rate`. Each sampled event exposes its modeled entry, signed observations, recovery time, coverage and separate close-only estimate. `summarizeEvents(events)` combines the outputs of matching experimental settings when all events are supplied.
