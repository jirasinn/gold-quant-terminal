# 24/7 Production VPS Deployment Guide (5 Minutes · Zero Domain Needed)

Run the complete **2-way Microservices Stack** (`gold-quant-terminal` NestJS + `line-webhook-bot-go` Go + PostgreSQL 16 + Redis 7 + Free HTTPS Cloudflare Tunnel) on any Ubuntu 22/24 VPS ($4–$5/mo Hetzner/Vultr/DigitalOcean or Oracle Cloud Always Free).

```text
Your Phone (LINE App)
   ↕  HTTPS (Free Cloudflare Tunnel -> ONLY :8080 /webhook)
line-webhook-bot-go (Go :8080 public /webhook · :8081 internal /api/notify)
   ↕  Internal Docker Network (zero public exposure · X-Notify-Key + X-API-Key)
gold-quant-terminal (NestJS :3005 · R1/R3 Engine · True Double-Entry Ledger)
   ↕  Internal Docker Network
PostgreSQL 16 (prisma migrate deploy) + Redis 7
```

---

## Step 1: Install Docker & Tailscale on Your VPS

```bash
# Install Docker
curl -fsSL https://get.docker.com | sh

# Install Tailscale (free private VPN so you can open http://<tailscale-ip>:3005 from phone/PC safely)
curl -fsSL https://tailscale.com/install.sh | sh
sudo tailscale up
tailscale ip -4   # Note your 100.x.y.z private IP
```

## Step 2: Clone & Configure `.env.prod`

```bash
git clone https://github.com/jirasinn/gold-quant-terminal.git
cd gold-quant-terminal
cp .env.prod.example .env.prod
nano .env.prod
```

Fill in:
- `POSTGRES_PASSWORD`: strong random password
- `DASHBOARD_BIND`: your Tailscale IP (`100.x.y.z`) so ONLY your devices can open the dashboard
- `LINE_CHANNEL_SECRET`, `LINE_CHANNEL_ACCESS_TOKEN`, `LINE_DEFAULT_USER_ID` (`U...`)
- `GOLD_API_KEY`: the API key of the gold terminal (at least 16 characters). The dashboard asks for it once per browser, and `line-bot` uses it for the `พอร์ต`/`หยุดบอท`/`เปิดบอท` commands.
- `NOTIFY_API_KEY`: the key the gold terminal sends to `line-bot`'s internal `/api/notify`

Generate both with `openssl rand -hex 32`. `docker compose` refuses to start while any required secret is empty, and the gold terminal itself refuses to boot in production without a valid `API_KEY`.

## Step 3: Boot the Full 24/7 Stack (1 Command!)

```bash
docker compose -f docker-compose.prod.yml --env-file .env.prod up -d --build
```

Verify everything is healthy:
```bash
docker compose -f docker-compose.prod.yml ps
curl http://127.0.0.1:3005/api/health                                   # public: no key needed
curl -H "X-API-Key: <GOLD_API_KEY>" http://127.0.0.1:3005/api/trading/account   # every other route needs the key
```

## Step 4: Connect 2-Way LINE Commands (Free HTTPS — No Domain Required!)

1. Grab your free HTTPS tunnel URL from Cloudflare container logs:
   ```bash
   docker compose -f docker-compose.prod.yml logs cloudflared | grep trycloudflare.com
   ```
   Example output: `https://something-random.trycloudflare.com`
2. Open **LINE Developers Console → Messaging API → Webhook settings**:
   - **Webhook URL:** `https://something-random.trycloudflare.com/webhook`
   - Click **Verify** (should return `Success`) and toggle **Use webhook = ON**.
3. Open your dashboard (`http://<tailscale-ip>:3005`) → **กระเป๋า & ตั้งค่า**:
   - Select **`LINE ผ่าน Go Bot`** → click **ทดสอบส่งเข้า LINE ทันที**!
   - The bridge URL (`http://line-bot:8081/api/notify`, internal-only port) and its key come from server config (`LINE_BRIDGE_URL`, `NOTIFY_API_KEY`) and are shown read-only. They cannot be changed through the API, so a leaked dashboard key cannot redirect your alerts.
4. Open LINE on your phone and text your bot:
   - `พอร์ต` (or `status`) → instant Flex Card with live Safe Vault, Bot Wallet & R1 levels!
   - `หยุดบอท` (`pause`) / `เปิดบอท` (`resume`) → control automated trading from anywhere!
   - `คำสั่ง` (`help`) → show command menu.

> **Tip for permanent URL:** For a URL that never changes across container restarts, create a free **Cloudflare Zero Trust Tunnel** token (no credit card / free with any Cloudflare account) and switch the `cloudflared` command in `docker-compose.prod.yml` to `tunnel run --token`.

---

## Upgrading an Existing Deployment (changes of 2026-12-03)

1. **Add the new required secrets** to `.env.prod`: `GOLD_API_KEY` and `NOTIFY_API_KEY` (see Step 2). The dashboard asks for `GOLD_API_KEY` on first load.
2. **Rebuild:** `docker compose -f docker-compose.prod.yml --env-file .env.prod up -d --build`. The `db-init` step applies the new migration, which adds two ledger triggers. One rejects unbalanced journals at commit; the other blocks `UPDATE` on ledger rows. Existing rows are not re-checked. To audit them once:
   ```sql
   SELECT journal_id, SUM(amount_thb) FROM ledger_entries GROUP BY journal_id HAVING SUM(amount_thb) <> 0;
   ```
3. **Database created with `prisma db push`** (no `_prisma_migrations` table): `migrate deploy` fails with P3005. If the schema matches the first migration, mark that migration as applied once, then rebuild:
   ```bash
   docker compose -f docker-compose.prod.yml --env-file .env.prod run --rm db-init \
     npx prisma migrate resolve --applied 20261203000000_init_double_entry
   ```
4. **Practice (`SIM`) positions from older versions:** older versions locked bot-wallet margin for `SIM` trades and credited their P&L to the bot wallet. Closing such a position now only releases its margin, with no P&L. Close or clear the old `SIM` positions after upgrading. For a forward test free of past practice P&L, reset the account.
