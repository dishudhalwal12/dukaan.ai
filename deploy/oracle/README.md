# Dukaan Stack -> Oracle Cloud ARM64 VPS Migration Guide

Move your Mac Mini Docker stack to an **Oracle Cloud Always Free Ampere A1 (`linux/arm64`)** VM with zero code or architecture changes.

## 1. Open Ports 80 & 443 on the Oracle VM
1. In **Oracle Cloud Console -> Networking -> VCN -> Security Lists**, add Ingress Rules for TCP `80` and `443` from `0.0.0.0/0` (never open `5055` publicly!).
2. SSH into the Ubuntu VM and allow HTTP/HTTPS in `iptables` / `ufw`:
   ```bash
   sudo iptables -I INPUT 6 -m state --state NEW -p tcp --dport 80 -j ACCEPT
   sudo iptables -I INPUT 6 -m state --state NEW -p tcp --dport 443 -j ACCEPT
   sudo netfilter-persistent save
   ```

## 2. Rsync Code, Live WhatsApp Session, `.env`, and `.secrets/` from Mac Mini
```bash
rsync -avz --exclude node_modules --exclude src-tauri --exclude dist --exclude .git \
  /Users/dishu/Downloads/dukan/dukaan.ai/ ubuntu@<ORACLE_PUBLIC_IP>:~/dukaan.ai/
```
*(This preserves `whatsapp/auth_info/`, `whatsapp/store/`, `.env`, and `.secrets/firebase-admin.json` without scanning a new WhatsApp QR code.)*

## 3. Set Domain & Launch Fail-Closed Production Stack with Auto-HTTPS
1. Point your DNS `A` record (e.g., `api.yourdomain.com`) to `<ORACLE_PUBLIC_IP>`.
2. Add `DUKAAN_DOMAIN=api.yourdomain.com` and `DUKAAN_BOT_BIND=127.0.0.1` to `~/dukaan.ai/.env` on the VM so external traffic enters only via Caddy HTTPS (`443`).
3. Start the verified container + Caddy TLS proxy:
   ```bash
   cd ~/dukaan.ai && ./start-dukaan.sh --prod
   ```
4. Open the **Boss Admin Panel** safely from your Mac over an SSH tunnel (port `5055` remains bound strictly to `127.0.0.1` on the server):
   ```bash
   ssh -L 5055:127.0.0.1:5055 ubuntu@<ORACLE_PUBLIC_IP>
   ```
   Then open `http://127.0.0.1:5055` locally on your Mac.
