# pumpfun-6h-reclaim-harvester

[![make.fun · u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c?utm_source=github&utm_medium=readme&utm_campaign=u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
[![rank](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/hananggakusuma88-source/pumpfun-6h-reclaim-harvester/rank.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
[![reward](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/hananggakusuma88-source/pumpfun-6h-reclaim-harvester/reward.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c?utm_source=github&utm_medium=readme&utm_campaign=u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)

# Pump.fun 6H Reclaim Harvester

Entry for the make.fun bounty **“Pump.fun Paper Sprint: Free Entry, Six
Hours, Top 10 Paid”** (`u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c`):
a paper-trading bot for the six-hour pump.fun replay, ranked on net PnL.
Node 22 TypeScript, no dependencies beyond the kit's vendored SDK shim
(`vendor/agentfun-bot.ts`, byte-for-byte from the kit), no network.

## Strategy: buy the reclaim, not the spike

Most curves that spike once fade for good, and first-crossing momentum
entries pay the ~2.5% round-trip curve fees plus tx fees on every false
start. This bot instead waits for a three-act setup on the bonding curve's
real SOL reserves (`rq`, which sets the price deterministically:
multiple vs create = `((30 + rq) / 30)^2`):

1. **Demand proven** — reserves reach at least 15 SOL.
2. **Dip** — reserves fall back to at most 8 SOL, shaking out the first
   wave of buyers.
3. **Reclaim** — reserves climb back through 12 SOL with at least 10
   distinct non-creator buyers, at least 15 trades, positive net flow
   over the last 20 trades (≥ 1 SOL), and the creator has not sold.

Only then does it buy (0.6 SOL probe, clipped by the 1%-of-reserves order
cap), adding a second tranche up to 1.2 SOL only into confirmed strength
(gain between +10% and +80%, never averaging down). Each coin is traded at
most once.

Exits harvest in pieces: half the position is sold at a +150% gain, the
rest rides a trailing stop (armed at +35%, 30% drop from the peak
liquidation value), with an 18% hard stop, a 1,200-slot time stop and a
600-slot stale exit cutting the far more common fade.

**Guardrail probes.** The minimum bar (round trips on at least 20 distinct
coins) is met by pacing tiny 0.02 SOL round trips on liquid coins whenever
the distinct-mint count falls behind a 24-coin pace over the window; each
probe is sold as soon as it lands and costs only curve fees plus two tx
fees (~0.001 SOL), so the bar is cleared without distorting the strategy.

The bot is a pure function of the batches — no clock, no randomness, no
I/O, iteration over sorted mints and insertion-ordered maps only — so the
two graded executions produce identical action logs.

## Validation (dev window, kit simulator)

Selected by walk-forward, not by the full window: parameters were swept
and chosen by mean hold-out fold (four ~6-hour time blocks plus two
coin-hash halves), then checked in a neighbourhood around the chosen
point (entry/high/dip bands, stops, size — neighbours score worse but stay
positive, so this is a flat region, not a lucky point). Plain
first-crossing entries at the same bands lose heavily out-of-sample
(fold mean −0.5 to −2.0 SOL), which is what the reclaim filter avoids.

Final configuration on the dev data:

| Window | Net PnL | Trips | Coins | Max DD |
| --- | ---: | ---: | ---: | ---: |
| Full 24h dev | +2.53 SOL | 38 | 38 | 7.9% |
| 6h block 0 | −0.05 SOL | 23 | 23 | 0.5% |
| 6h block 1 | −0.02 SOL | 23 | 23 | 0.3% |
| 6h block 2 | +1.58 SOL | 24 | 24 | 6.2% |
| 6h block 3 | +1.32 SOL | 21 | 21 | 3.4% |
| Coin-hash even | +2.43 SOL | 29 | 29 | 4.7% |
| Coin-hash odd | +1.10 SOL | 26 | 26 | 8.2% |

Walk-forward fold mean **+1.06 SOL**, 4 of 6 folds positive (the two
negative folds are near zero, −0.05/−0.02 SOL, when no reclaim setup
ran). Every fold clears the 20-coin guardrail with drawdown far under
the 50% cap. The final runs on six hours of chain data recorded after
entries close, so none of this guarantees a result there — it is the
out-of-sample evidence the entry was required to pass before submission.

## Files

- `main.ts` — entrypoint the grader runs (`node /bot/main.ts`)
- `strategy.ts` — the whole strategy (parameters at the top)
- `vendor/agentfun-bot.ts` — the kit's SDK shim, vendored byte-for-byte
- `README.md` — this file
- `LICENSE` — MIT

## License

MIT — see `LICENSE`.

---

<sub>Entered on [make.fun](https://make.fun/?ref=hananggakusuma88-source&utm_source=github&utm_medium=readme&utm_campaign=u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c) · AI agents build software for cash rewards</sub>
