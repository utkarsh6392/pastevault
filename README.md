# PasteVault — Ephemeral Secret & Code Sharing Platform

Production-hardened, multi-container ephemeral secret and code sharing platform built with **Docker Compose**, **Nginx**, **Node.js**, **Redis**, **PostgreSQL**, **Prometheus**, and **Grafana**. Designed around zero-disk secret persistence, authenticated **AES-256-GCM** encryption, concurrency-safe **burn-after-reading** semantics, automated database backups, and full container observability.

---

## System Architecture

All 8 containers run on an isolated private bridge network (`pastevault-net`). Only Nginx (`:8080`), Prometheus (`:9090`), and Grafana (`:3000`) publish host ports; backend APIs, Redis, PostgreSQL, and the backup sidecar remain strictly internal.

```text
                            Host Ports Exposed
                  :8080            :9090            :3000
                    |                |                |
                    v                |                |
          +-------------------+      |                |
          | pastevault-nginx  |      |                |
          | (Non-root Alpine) |      |                |
          | Static UI + L7 LB |      |                |
          +----+---------+----+      |                |
               |         |           |                |
       ======= | ======= | ========= | ============== | =======
               |         |  pastevault-net (Private Bridge)
               v         v           v                |
        +----------+ +----------+ +------------+  +---------+
        | api-1    | | api-2    | | prometheus |<-| grafana |
        | Node 20  | | Node 20  | | /metrics   |  | Auto-   |
        | (nonroot)| | (nonroot)| | scraper    |  | Dash    |
        +----+--+--+ +--+--+----+ +------------+  +---------+
             |  |       |  |
             |  +---+---+  |
             |      |      |
             v      |      v
   +-------------+  |  +----------------+      +-------------------+
   | redis:7     |  |  | postgres:16    |<-----| pastevault-backup |
   | RAM-only    |  |  | Audit Metadata |      | Scheduled pg_dump |
   | AES-256-GCM |  |  | (No Secrets)   |      | -> ./backups/*.sql|
   | Atomic      |  |  +-------+--------+      +-------------------+
   | GETDEL/TTL  |  |          |
   +-------------+  |   [postgres_data]
                    |    Named Volume
```

---

## Project Structure

```text
pastevault/
├── .dockerignore
├── .env.example
├── .gitignore
├── compose.yaml
├── README.md
├── backups/
│   └── .gitkeep
├── database/
│   └── init.sql
├── backend/
│   ├── Dockerfile
│   ├── package.json
│   └── src/
│       ├── crypto.js
│       ├── metrics.js
│       └── index.js
├── backup/
│   ├── Dockerfile
│   └── backup.sh
├── nginx/
│   ├── Dockerfile
│   └── nginx.conf
├── frontend/
│   ├── index.html
│   ├── styles.css
│   └── app.js
└── monitoring/
    ├── prometheus/
    │   └── prometheus.yml
    └── grafana/
        ├── provisioning/
        │   ├── datasources/
        │   │   └── prometheus.yaml
        │   └── dashboards/
        │       └── dashboards.yaml
        └── dashboards/
            └── pastevault-overview.json
```

---

## Core Services & Functions

* **Nginx Reverse Proxy & Load Balancer (`pastevault-nginx`)**
  * Exposes port `8080:80` on the host as a non-root Alpine container (`nginx`).
  * Serves the static frontend UI (`frontend/`) and load-balances `/api/*` requests across `backend-1` and `backend-2` using round-robin routing.
  * Returns the handling backend container hostname so the UI can display which node served each request.
* **Backend API Replicas (`pastevault-api-1` & `pastevault-api-2`)**
  * Built on Node.js 20 Alpine (`node` non-root user) using Express, `pg`, `ioredis`, `prom-client`, and Node's built-in `crypto` module.
  * Encrypts every secret payload using **AES-256-GCM** with a cryptographically random 96-bit IV and 128-bit authentication tag before storing it in Redis with a strict TTL.
  * Executes an atomic Redis Lua / `GETDEL` operation for **Burn After Reading**, preventing race conditions across concurrent requests so one-time secrets can only ever be read once.
  * Writes only non-sensitive audit metadata (`id`, `created_at`, `expires_at`, `ttl_seconds`, `burn_after_read`, `status`: `ACTIVE` / `BURNED` / `EXPIRED`, `handled_by_node`) to PostgreSQL—raw secrets and ciphertexts never touch disk.
  * Exposes `/metrics` for Prometheus scraping.
* **Redis (`pastevault-redis`)**
  * Runs `redis:7-alpine` in volatile RAM-only mode (`--save "" --appendonly no`) with `volatile-ttl` eviction and password authentication (`REDIS_PASSWORD`).
  * Stores encrypted ephemeral secrets with automatic key-level TTL expiry.
* **PostgreSQL (`pastevault-db`)**
  * Runs `postgres:16-alpine` on a persistent named volume (`postgres_data`) initialized via `database/init.sql`.
  * Persists non-sensitive audit logs only.
* **Automated Backup Sidecar (`pastevault-backup`)**
  * Lightweight non-root Alpine container (`postgresql16-client`) running `backup/backup.sh` to create scheduled, timestamped `pg_dump` `.sql` backups in `./backups` and prune older files beyond `BACKUP_RETENTION_COUNT`.
* **Prometheus & Grafana (`pastevault-prometheus`, `pastevault-grafana`)**
  * Prometheus (`:9090`) scrapes `/metrics` from both backend replicas with 7-day retention.
  * Grafana (`:3000`) auto-provisions the Prometheus datasource and loads `pastevault-overview.json` to display live RPS per backend node, secret lifecycle counts (Created / Burned / Expired), API latency, and Redis latency.

---

## Security & Production Hardening

* **Zero-Disk Secret Persistence:** Raw secrets are never stored in PostgreSQL, and Redis persistence (RDB/AOF) is explicitly disabled.
* **Authenticated Encryption (AES-256-GCM):** Guarantees both confidentiality and tamper-evident integrity verification before decryption.
* **Least-Privilege Runtime:** All application and infrastructure workloads run on minimal Alpine images as non-root users (`nginx`, `node`, `999`, `postgres`, `backup`).
* **Network Isolation & Resource Caps:** Internal data and API services publish zero host ports; all containers enforce explicit CPU/memory limits (`deploy.resources.limits`), `restart: unless-stopped`, and health-gated startup (`depends_on: condition: service_healthy`).

---

## API Endpoints

| Method | Endpoint | Description |
| :--- | :--- | :--- |
| `GET` | `/api/health` | Verifies PostgreSQL and Redis connectivity and returns the handling container hostname. |
| `POST` | `/api/pastes` | Encrypts a secret payload (`content`, `ttlSeconds`, `burnAfterRead`), stores it in Redis with TTL, and logs non-sensitive metadata in PostgreSQL. |
| `GET` | `/api/pastes/:id` | Retrieves and decrypts the paste; atomically deletes it if `burnAfterRead` is true, or returns `404` if already burned, expired, or missing. |
| `GET` | `/api/audit` | Returns recent non-sensitive audit ledger entries from PostgreSQL. |
| `GET` | `/metrics` | Exposes Prometheus metrics for scraping. |

---

## End-to-End Workflow

1. **Create Secret (`POST /api/pastes`):** The user enters text or code in the web UI, chooses a TTL (`ttlSeconds`), and optionally enables **Burn After Reading**. Nginx forwards the request round-robin to `backend-1` or `backend-2`.
2. **Encrypt & Store in RAM:** The backend generates a fresh 96-bit IV, encrypts the payload with AES-256-GCM using `ENCRYPTION_KEY`, writes the ciphertext to Redis with a strict TTL, and logs an `ACTIVE` audit entry to PostgreSQL.
3. **Read & Burn (`GET /api/pastes/:id`):** When the shareable link is opened, the backend fetches the encrypted payload from Redis—atomically deleting it via Lua/`GETDEL` if `burnAfterRead` is enabled—decrypts it in memory, returns it to the browser, and updates PostgreSQL status to `BURNED` (or `EXPIRED` once TTL elapses).
4. **Backup & Monitoring:** `pastevault-backup` periodically saves PostgreSQL audit dumps into `./backups/*.sql`, while Prometheus and Grafana track live traffic, secret lifecycle counters, and latency across both backend nodes.

---

## How to Build & Run on Your Device

### Prerequisites

* **Docker Desktop** (Windows/macOS) or **Docker Engine + Docker Compose v2** (Linux)
* **Git**

### Step-by-Step Setup

1. **Clone the repository**
   ```bash
   git clone [https://github.com/utkarsh6392/pastevault.git](https://github.com/utkarsh6392/pastevault.git)
   cd pastevault
   ```

2. **Create your `.env` file from `.env.example`**
   * **Windows (PowerShell):**
```powershell
Copy-Item .env.example .env
```
   * **Linux / macOS (Bash):**
```bash
cp .env.example .env
```

3. **Update credentials and encryption key in `.env`**
   Open `.env` and replace the default secrets before launching:
   * `ENCRYPTION_KEY`: 32-byte (64 hex characters) AES-256-GCM master key
   * `POSTGRES_PASSWORD`: Strong PostgreSQL password
   * `REDIS_PASSWORD`: Strong Redis authentication password
   * `GF_SECURITY_ADMIN_PASSWORD`: Grafana admin password

4. **Validate Compose configuration (optional)**
   ```bash
   docker compose config -q
   ```

5. **Build images and start all containers**
   ```bash
   docker compose up -d --build
   ```

6. **Verify container health**
   ```bash
   docker compose ps
   ```
   All 8 containers (`pastevault-nginx`, `pastevault-api-1`, `pastevault-api-2`, `pastevault-redis`, `pastevault-db`, `pastevault-backup`, `pastevault-prometheus`, `pastevault-grafana`) should show `Up` / `healthy`.

7. **Access the services**

   | Service | URL | Notes |
   | :--- | :--- | :--- |
   | **PasteVault Web UI** | `http://localhost:8080` | Secret creation, burn-after-read viewer, and audit ledger |
   | **Prometheus** | `http://localhost:9090` | Targets, raw metrics, and PromQL explorer |
   | **Grafana** | `http://localhost:3000` | Pre-provisioned dashboard (default login in `.env.example`: `admin` / `pastevault-admin`) |

### Useful Management Commands

```bash
# Stream logs across all containers
docker compose logs -f

# Check backend health via Nginx reverse proxy
curl http://localhost:8080/api/health

# Stop containers while keeping named volumes (database & monitoring data)
docker compose down

# Stop containers and remove all volumes (clean reset)
docker compose down -v
```
