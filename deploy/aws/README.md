# Running the API on AWS (EC2, Mumbai)

One server runs everything the apps talk to:

| Part | Where | Port |
|---|---|---|
| API (Node 24, systemd `lcj-api`) | `https://API_HOST` → `127.0.0.1:4000` | 443 |
| LiveKit live classes (systemd `livekit`) | `wss://LIVE_HOST` → `127.0.0.1:7880`; media UDP 7882 / TCP 7881 | 443, 7881, 7882 |
| Caddy (automatic HTTPS) | — | 80, 443 |
| Uploads (videos, PDFs) | S3 bucket `lcj-uploads-<account>`, written through presigned links | — |

MongoDB stays on Atlas; add the server's fixed IP under **Network Access**.

## First time

1. `aws configure` with an IAM user that may manage EC2, S3 and IAM (region `ap-south-1`).
2. `deploy/aws/provision.sh` creates the SSH key (`~/.ssh/lcj-ec2.pem`), firewall, bucket, server role,
   a `t3.medium` Ubuntu 24.04 server with a fixed IP, and `deploy/aws/server.env`.
   With no DNS it uses `api-<ip>.sslip.io` / `live-<ip>.sslip.io`, which already work with HTTPS.
   For our own names, add GoDaddy **A records** `api` and `live` → the IP, then run
   `API_HOST=api.littlechampjunior.com LIVE_HOST=live.littlechampjunior.com deploy/aws/provision.sh` again (it only updates `server.env`).
3. Create `.env.production` from `.env.example` with the production values (Atlas URI, JWT secrets, SMS, Razorpay,
   `FRONTEND_URL`, `ADMIN_FRONTEND_URL`, `AWS_REGION=ap-south-1`, `S3_UPLOAD_BUCKET`, `S3_PUBLIC_BASE_URL` from `server.env`).
   Leave out AWS keys: the server role is used. LiveKit values are filled in by `deploy.sh`.
4. `deploy/aws/deploy.sh` builds, uploads, writes the server settings and restarts. It ends with the health check.

## Every update

`deploy/aws/deploy.sh` — about a minute; classes in progress reconnect by themselves.

## Looking at the server

```bash
source deploy/aws/server.env
ssh -i $KEY ubuntu@$HOST
sudo journalctl -u lcj-api -f      # API logs
sudo journalctl -u livekit -f      # live class logs
```

Cost: about $35/month for the server (t3.medium) plus S3 storage and data transfer.
A larger class load (several hundred children live at once) needs `INSTANCE_TYPE=c6i.xlarge` or a second LiveKit server.
