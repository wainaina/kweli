# Running Kweli with Docker

One image (the root `Dockerfile`) runs as any of three roles, set by `KWELI_ROLE`:

| Role | What it runs | Copies |
|---|---|---|
| `web` | the websites and API | as many as you like |
| `worker` | background jobs (holds, Clik sync and webhooks, rent, messages, billing, GPU dispatcher) | one is enough; more are safe |
| `all` (default) | both in one process | a single box, or `npm start` |

Every background job takes its own Postgres advisory lock for each pass (`pg_try_advisory_lock`), so a pass
runs once however many processes run jobs. The schema is brought up to date on start by whichever process
comes first, under another lock (`schema_versions` records each step; see `STEPS` in `src/db.js`).
Without `DATABASE_URL` (the embedded database, for development) everything runs in one process as before.

## One box with compose

`deploy/docker-compose.yml` runs Postgres 16, `web`, `worker` and Caddy (HTTPS with on-demand certificates).

1. DNS: `*.<your base domain>` and the platform host point at this box. Custom domains point here too, once verified in Kweli.
2. `cp deploy/.env.example deploy/.env` and fill in the uncommented names (`openssl rand -hex 32` for secrets).
3. `docker compose -f deploy/docker-compose.yml up -d --build`
4. Check: `docker compose -f deploy/docker-compose.yml ps` shows `web` and `worker` healthy (their health check is `/ready`).

Caddy only asks Let's Encrypt for a certificate when Kweli's `/api/platform/domain-check` says yes: the
platform host and verified custom domains. To try it without public DNS, set `CADDY_GLOBAL_EXTRA=local_certs`
(Caddy's own CA; browsers will warn).

Media (logos, photos, scan uploads) goes to the `kweli-data` volume. For a bucket instead, set `MEDIA_STORE=s3`
and the `S3_*` names. Back up the `pg-data` and `kweli-data` volumes, and keep a copy of `KWELI_SECRET_KEY`.

## Health

- `GET /health`: the process is up (no database call). Use for restarts.
- `GET /ready`: the database answers and its schema is at the version this code needs (503 otherwise). Use for traffic.

Both answer on any host name and say nothing about tenants.

## Behind a proxy

`KWELI_TRUST_PROXY=1` (compose sets it for `web`) takes the scheme from `X-Forwarded-Proto` and the visitor's
address from the last `X-Forwarded-For` entry (the one Caddy adds). On DigitalOcean App Platform also set
`KWELI_CLIENT_IP_HEADER=do-connecting-ip`.
