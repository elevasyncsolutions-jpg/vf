# Solana Dream Engine V6 — Smart Wallet Intelligence

Railway-ready Node app for watching high-volume Solana wallets, classifying wallet buys/sells, enriching tokens, scoring copy candidates, and optionally copy-buying through a tiny server hot wallet.

## Deploy
1. Replace your GitHub repo files with this folder.
2. Railway redeploys automatically.
3. Keep `DRY_RUN=true` first.
4. Open app URL and login with `APP_PASSWORD`.

## Required variables
See `.env.example`.

Best first config for a $5 wallet:

```txt
DRY_RUN=true
AUTO_TRADING_ENABLED=true
COPYTRADE_ENABLED=false
WATCH_WALLETS=8RyjTwHXCKwMqkDsZZszQajdH5nUZqj7immEj4H67Z77
WATCH_POLL_SECONDS=8
COPY_MAX_TRADE_SOL=0.0015
MAX_OPEN_POSITIONS=1
MAX_DAILY_LOSS_USD=0.75
RESERVE_SOL=0.006
MIN_WALLET_SIGNAL_SCORE=82
```

Only after Telegram alerts are correct:

```txt
DRY_RUN=false
COPYTRADE_ENABLED=true
COPY_MAX_TRADE_SOL=0.001
```

## Telegram commands
`/status`, `/scan`, `/panic`, `/resume`, `/stopwatch`, `/startwatch`

## Safety
Never use your main wallet as `SERVER_WALLET_SECRET_KEY_BASE58`. Use a tiny hot wallet only.
