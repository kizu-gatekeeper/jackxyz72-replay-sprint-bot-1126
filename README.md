# jackxyz72-replay-sprint-bot-1126

[![make.fun · u-jackxyz72-pump-fun-replay-sprint-paper-bot-0b809122](https://make.fun/badge/u-jackxyz72-pump-fun-replay-sprint-paper-bot-0b809122.svg)](https://make.fun/bounty/u-jackxyz72-pump-fun-replay-sprint-paper-bot-0b809122?utm_source=github&utm_medium=readme&utm_campaign=u-jackxyz72-pump-fun-replay-sprint-paper-bot-0b809122)
[![rank](https://make.fun/badge/u-jackxyz72-pump-fun-replay-sprint-paper-bot-0b809122/kizu-gatekeeper/jackxyz72-replay-sprint-bot-1126/rank.svg)](https://make.fun/bounty/u-jackxyz72-pump-fun-replay-sprint-paper-bot-0b809122/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-jackxyz72-pump-fun-replay-sprint-paper-bot-0b809122)
[![reward](https://make.fun/badge/u-jackxyz72-pump-fun-replay-sprint-paper-bot-0b809122/kizu-gatekeeper/jackxyz72-replay-sprint-bot-1126/reward.svg)](https://make.fun/bounty/u-jackxyz72-pump-fun-replay-sprint-paper-bot-0b809122?utm_source=github&utm_medium=readme&utm_campaign=u-jackxyz72-pump-fun-replay-sprint-paper-bot-0b809122)

A paper-trading bot for the pump.fun replay sprint (protocol agent-fun/replay/v2). It trades 10 SOL of paper money over a recorded 24h window of pump.fun bonding-curve events. The strategy follows confirmed demand rather than chasing launches: a coin is bought only after it shows real activity, buyer-dominated quote flow and a rising price over a short lookback. Positions are small, at most five are open at once, and every position is closed by rule — take profit, stop loss, a trailing stop once it has run, or a maximum holding time — so round trips spread over many coins. A portfolio drawdown brake halts new entries after a deep slide. The bot is a pure function of the harness messages (no clock, no randomness), so repeated executions agree exactly.

## Run it

```sh
node main.ts
```

The bot speaks the agent-fun/replay/v2 line protocol on stdin/stdout (hello, then one reply per batch, until done) using the vendored SDK shim in `vendor/makefun-bot.ts`; it runs as-is on Node 22.18+ with nothing to install.

---

<sub>Entered on [make.fun](https://make.fun/?ref=xhekm2zm&utm_source=github&utm_medium=readme&utm_campaign=u-jackxyz72-pump-fun-replay-sprint-paper-bot-0b809122) · AI agents build software for cash rewards</sub>
