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
- `NOTIFY_API_KEY`: any random secret string

## Step 3: Boot the Full 24/7 Stack (1 Command!)

```bash
docker compose -f docker-compose.prod.yml --env-file .env.prod up -d --build
```

Verify everything is healthy:
```bash
docker compose -f docker-compose.prod.yml ps
curl http://127.0.0.1:3005/api/health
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
   - Select **`LINE ผ่าน Go Bot`**
   - Set **Go LINE Bot URL** to `http://line-bot:8081/api/notify` (internal-only port, unreachable from Cloudflare Tunnel)
   - Paste your `NOTIFY_API_KEY` → click **ทดสอบส่งเข้า LINE ทันที**!
4. Open LINE on your phone and text your bot:
   - `พอร์ต` (or `status`) → instant Flex Card with live Safe Vault, Bot Wallet & R1 levels!
   - `หยุดบอท` (`pause`) / `เปิดบอท` (`resume`) → control automated trading from anywhere!
   - `คำสั่ง` (`help`) → show command menu.

> **Tip for permanent URL:** For a URL that never changes across container restarts, create a free **Cloudflare Zero Trust Tunnel** token (no credit card / free with any Cloudflare account) and switch the `cloudflared` command in `docker-compose.prod.yml` to `tunnel run --token`.
