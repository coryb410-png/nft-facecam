# Cheek Beat (web version)

Rhythm game plus a small Node server that checks song runs, keeps the high scores
and saves whitelist wallets for runs scoring 300,000 or more.

Environment: `DATABASE_URL`, `ADMIN_KEY`, `HASH_SALT`, optional `QUALIFY_SCORE`.
Wallet list: `/admin?key=ADMIN_KEY` (CSV at `/admin/wallets.csv?key=ADMIN_KEY`).
