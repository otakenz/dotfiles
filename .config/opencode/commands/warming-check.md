---
description: Is prompt-cache warming working? Cold rewrites, broken keep-alive chains, cost (last 3 days)
---

Warming report for the last $1 days (default 3):

!`bun "$HOME/.config/opencode/scripts/warming-check.ts" $1 2>&1`

Answer in a few lines, in this order: what share of the Claude spend went to cold
rewrites, which idle gaps went cold *below* the 30-minute window and why (broken
keep-alive chain, warming stopped after a cache miss, model unavailable during an
llmi catalog refresh, config or skills edited), and what to change. Say plainly
whether warming is working; do not soften it.

If I ask to compare with an earlier run, use the per-day rows and the counts.

Do not redo the analysis by hand, with ccusage, or by querying the database: the
report has the evidence.
