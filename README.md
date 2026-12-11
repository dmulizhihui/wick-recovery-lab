# Wick Recovery Lab

A research workbench for a specific execution question: after a downside wick in a Solana liquidity pool, when did an observed sell of sufficient size first cover the modeled buy, fees and slippage?

[Open the live replay](https://wick-recovery-lab.ardent-auk-4840.chatgpt.site/) · [96-second demo on X](https://x.com/zhih85608446/status/2131216889338855909) · [Direct video player](https://wick-recovery-lab.ardent-auk-4840.chatgpt.site/demo.html) · [Methodology](docs/METHODOLOGY.md) · [Sources and transaction receipts](docs/SOURCES.md)

Built from scratch in December 2026 for the CoinGecko × Superteam Long Tail hackathon, Analytics, Data & Media track. The public project uses a reproducible snapshot. It requires no wallet, exchange account or credentials to run.

## Try it

Open the replay, select **SOL/USDC**, **10 USDC**, **0.05% wick depth**, **Standard friction**, **Post-wick buy**. Inspect the buy and sell signatures next to the chart. Switch the cost to **Stressed friction**, then change the pool to **JUP/USDC**. Switch to **Posted limit** to see what the tape actually supports for a resting buy.

| Shipped snapshot · 11 Dec 2026, 02:14 UTC | Result |
| --- | --- |
| Four Solana USDC pools | JUP, BONK, PYTH, SOL |
| Data retained | 731 traded minute candles and 1,054 observed swaps |
| Post-wick buy, 10 USDC, 5 bp depth, standard costs | 17 qualifying wicks, 3 size-qualified buys, 1 of 3 fully observed entries recovered within 60 minutes |
| SOL case, 10 Dec 15:04 UTC | Recovered after 6m 02s under standard costs. The stressed-cost scenario had no qualifying recovery within the hour. |
| JUP cases | Neither of the two witnessed entries recovered within the hour under standard costs. |
| Pre-positioned limit, same ticket and standard costs | 15 qualifying touches, zero size-qualified buy witnesses. Its wick definition and timing differ from post-wick buy. |

The cases are observed opportunities for a hypothetical ticket. The sample is small. Different market conditions, amounts, order priority or actual network fees can change the result.

## Screenshots

![SOL after-cost recovery replay](docs/images/replay.png)

![JUP swap evidence and the unrecovered case](docs/images/evidence.png)

![Impact of additional execution friction](docs/images/friction.png)

## Run locally

Node.js 20 or newer. No packages to install.

~~~sh
npm test
npm start
~~~

Open http://127.0.0.1:8427/. To make a deployable static directory:

~~~sh
npm run build
~~~

Serve the resulting `dist/` over HTTP. All runtime data comes from same-origin JSON. Every pool, ticket, entry rule, wick depth and cost combination is already included in the snapshot.

## Rebuild evidence with current public data

Python 3.10+ (standard library) and Node 20+. The following example uses your own private working directory. Set `--output` outside the repository so raw observations cannot be accidentally published.

~~~sh
python scripts/collect.py --mode keyless --output ../wick-private/observations.json --raw ../wick-private/raw
node scripts/compile-evidence.mjs --input ../wick-private/observations.json
npm test
npm run build
~~~

For CoinGecko Demo or Pro, set the appropriate environment variable shown in [.env.example](.env.example), then run with `--mode demo` or `--mode pro`. Refreshing the latest public endpoints produces a different historical window. A saved raw capture is necessary to reproduce the exact same input. Checked-in outputs contain derived measurements and links to supporting transactions. Individual provider responses stay private.

## How CoinGecko API is used

CoinGecko USD market charts for the base token and USDC supply an external market reference. Their ratio gives the base/USDC benchmark. Only samples available at or before the event, within the permitted freshness range, are used. The ledger reports local price deviation in basis points. Per-pool Solana minute OHLCV and recent swaps come from CoinGecko on-chain endpoints or the public GeckoTerminal route. Removing these inputs removes the wick detector, recovery clock and benchmark comparison. [CoinGecko API](https://www.coingecko.com/en/api) · [GeckoTerminal](https://www.geckoterminal.com/)

## How Solana is used

Pool and token mints identify the exact on-chain pair. Swap direction and effective price come from the observed base and quote amounts. Click a buy or sell receipt to inspect the transaction on Solscan. The source notes include independent Solana RPC confirmations. The replay sends no transactions.

## Interpreting the results

- **Posted limit** sets a passive price from the previous completed minute. A candle can breach the hypothetical level without a size-qualified buy at that price.
- **Post-wick buy** detects a completed lower wick, then looks for the first subsequent buy of sufficient size within 15 minutes. This entry may occur above the wick low.
- A different, strictly later sell in the same pool must be large enough and return the full modeled ticket after costs. Each cost profile specifies extra fees, adverse slippage and per-side network costs. The observed pool fee is already reflected in the effective print.
- Full-window rates include the observed entries that never returned their original ticket. Right-censored windows, tape gaps and events without an entry witness are disclosed separately. Median time is conditional on an observed recovery.
- Only public research outputs are committed. Code is MIT licensed. CoinGecko and GeckoTerminal data remain subject to their respective terms. [Full methodology](docs/METHODOLOGY.md)
