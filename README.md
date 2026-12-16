# NFT holder puller

Paste an OpenSea link, pick top 5, 10, 25 or all, and copy the holder wallets.

- `server.js` serves the page and talks to Blockscout and OpenSea. It has no dependencies.
- `public/index.html` is the whole page.

## Settings

| Variable | Needed | What it does |
| --- | --- | --- |
| `BLOCKSCOUT_API_KEY` | Yes | Free key from dev.blockscout.com. Never put it in the code. |
| `OPENSEA_API_KEY` | No | Without it, the server gets OpenSea's free 7-day key by itself. |
| `DAILY_LIMIT` | No | Blockscout lookups a day for everyone together. Default 4500. |
| `VISITOR_LIMIT` | No | Blockscout lookups a day for one visitor. Default 600. |

Run it with `BLOCKSCOUT_API_KEY=... npm start`.
