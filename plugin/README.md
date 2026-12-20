# FlySto Logs (unofficial)

A community plugin for the [FlySto](https://www.flysto.net) Public API. It is not made or endorsed by FlySto.

It lets Claude list your flights, upload new avionics logs, summarize engine data and review flags. You need your own FlySto account and an API token from <https://www.flysto.net/account/api>; the plugin asks for it on install.

Try asking:

- "Upload the new flights from the Dynon export on my USB stick."
- "For my last flight, summarize CHT, EGT and oil temperature."
- "Show unreviewed flags from this week and explain each one."

**Data sent:** requests and the log files you choose to upload go to `www.flysto.net`. Results go to Claude. The author collects nothing. See the [privacy policy](https://github.com/k3it/flysto-mcp#privacy-policy) and [full documentation](https://github.com/k3it/flysto-mcp#readme).

`server/index.mjs` is generated from [src/](https://github.com/k3it/flysto-mcp/tree/main/src) with `npm run build:bundles`.
