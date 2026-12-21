[![make.fun bounty](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a/kskbl123868/makefun-pumpfun-paper-sprint-20261221/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a/kskbl123868/makefun-pumpfun-paper-sprint-20261221/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a)

# Pump.fun 6H Paper Sprint bot

Deterministic paper-trading bot for make.fun's `pumpfun-replay` template
(`pumpfun-forward-6h`, ranked by `net_pnl`). Paper money only; it never
touches real funds, the network, the clock, or randomness.

## Strategy

Most bonding curves decay, and mild momentum or dip-buying loses after the
~1.25%-per-side curve fees. The dev window showed one pocket that paid:
violent young bursts. The bot therefore only buys a curve when all of these
hold at the decision slot:

- age 25-500 slots, at least 5 SOL of real quote reserve, a trade printed
  within the last 25 slots;
- at least 16 trades from at least 12 distinct buyers, buys making up at
  least 55% of traded SOL volume;
- price up at least 85% over the last ~120 slots (capped at +300% to avoid
  vertical blow-offs) and still within 10% of its highest seen price.

Strong signals are sized up to the harness per-order cap (1% of the curve's
real reserve, using 92% of it, ticket target 0.5 SOL). Exits let winners
run: take-profit at +120%, a trailing exit that arms at +25% and sells on a
20% give-back from the peak, a -20% stop-loss, a 1000-slot maximum hold,
and an exit if the tape goes stale for 120 slots. Each mint is entered at
most once.

Because the guardrail needs round trips on at least 20 coins and the final
window is only 6 hours, weaker bursts (+60% momentum) are taken with tiny
0.015-0.025 SOL tickets, but only once the window is well under way and the
distinct-coin count is still below 24; they stop as soon as breadth is safe,
so they never crowd out strong signals for long.

## Run

The entrypoint is `main.ts` (Node 22+, no dependencies). It speaks
`agent-fun/replay/v2`: it reads the `hello` line, answers each `batch` with
one reply line of `orders` for that slot, and exits on `done`.

```sh
node main.ts < harness-input.ndjson
```

With the competition kit, grade it locally the way the server does:

```sh
node cli/makefun.mjs grade-local --kit . --bot <this repo> --driver process --worktree
```

## Local grade (dev window)

`grade-local` (process driver, worktree) on the kit's dev dataset:
net PnL **+1.95 SOL** on 10 SOL paper capital, 43 coins / 43 round trips,
win rate 0.35, max drawdown 0.068, guardrails met. The top 3 coins made
45% of the gains; without them net PnL was still +0.57 SOL. Earlier, milder
variants of this strategy lost money on the same window, which is why the
entry bar is set so high; the final 6-hour window is unseen, so the dev
score is a sanity check, not a forecast. Two executions of the bot on the
dev window produced byte-identical action logs, as the harness requires.

## License

MIT, see `LICENSE`.
