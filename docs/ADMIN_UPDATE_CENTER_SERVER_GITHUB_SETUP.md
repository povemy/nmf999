# Admin Update Center — Server & GitHub Setup Guide

**Audience:** you understand basic VPS use (ssh, editing files, restarting services) but you are not an infrastructure specialist. Every technical term is explained. Every command can be copied.

**What this guide is for:** the Admin Update Center is fully implemented inside NOMOFEE (see `docs/ADMIN_UPDATE_CENTER_IMPLEMENTATION_REPORT.md`). Before it can perform a **real** deployment it needs three things wired up on your VPS: GitHub read access, a deployment directory, and permission to restart your services. This guide walks you through exactly that — in the right order, with verification at every step.

> **Placeholders.** Anything written like `<this>` must be replaced with your own value. Nothing server-specific is invented here. Values that were **actually discovered** in the repository (repository name, branch, ports, scripts) are stated as facts and marked as such.

---

## A. Overview — how the pieces communicate

Everything runs on **one VPS**. There is no second machine and no SSH-between-processes: the web application and the deployment runner live side by side and talk through the **filesystem** (state files), not the network.

```mermaid
flowchart TB
    subgraph VPS["Your VPS (one machine)"]
        subgraph Browser["Administrator's browser"]
            UI["Admin Update Center<br/>(web page served by the app)"]
        end
        subgraph App["NOMOFEE application"]
            API["Next.js app on port 3000<br/>/api/admin/updates/* endpoints"]
        end
        subgraph Runner["Deployment runner (separate process)"]
            SH["scripts/system-update.sh<br/>(detached — survives app restarts)"]
            ORCH["scripts/update-deploy-runner.ts<br/>(does the actual work)"]
        end
        subgraph DeployRoot["Deployment root (its own directory)"]
            MIRROR["repository/ — read-only copy of GitHub"]
            REL["releases/&lt;commit&gt;/ — built versions"]
            CUR["current → the active release"]
            STATE["state/ — job status, history, lock"]
        end
        subgraph Services["Production services"]
            APPS["App :3000"]
            CHAT["Chat Hub :3003"]
            SCHED["Scheduler :3005"]
        end
    end
    GH[("GitHub<br/>povemy/nmf999 (discovered)<br/>branch: main (discovered)")]

    UI -->|"check for updates / approve deploy<br/>(HTTPS via the normal admin login)"| API
    API -->|"writes the job file,<br/>then starts the runner"| SH --> ORCH
    ORCH -->|"git fetch (read-only)"| GH
    ORCH -->|"build + activate + restart"| DeployRoot
    ORCH -->|"restart via systemd/pm2"| Services
    ORCH -->|"writes progress"| STATE
    API -->|"reads progress (the UI polls)"| STATE
```

In words:

1. **Check for updates** — the app makes a *read-only* copy of GitHub's branch inside the deployment root (a "mirror"), compares it with the running version, and shows you the changelog. Nothing is installed yet.
2. **Approve a deployment** — you confirm the exact commit. The app writes a job file, starts the **detached runner**, and immediately answers "202 Accepted". The runner is its own process (started with `setsid`), so restarting the app during the deployment does **not** kill the deployment.
3. **The runner works** — downloads the exact approved commit into a new `releases/<commit>/` folder, installs dependencies, builds, flips the `current` pointer to the new folder, restarts the app/chat/scheduler through your process manager, and then **health-checks everything**.
4. **If health checks fail** — the runner flips `current` back to the previous release, restarts again, and re-checks. You see either "previous version restored" (rollback worked) or a critical "rollback failed — manual intervention required" screen.
5. **The whole time** — your browser polls the app, which reads the job file. If the app itself is mid-restart, the page shows "System restarting — waiting for services to reconnect…" and keeps retrying (it never treats that as an error or a logout).

---

## B. VPS requirements

### B.1 Services that must already be running

The Update Center does **not** create your services — it restarts the ones you already have. Discovered layout (ports are fixed by the project's gateway configuration):

| Service | Port | What it is |
|---|---|---|
| NOMOFEE app | 3000 | The Next.js production server (the marketplace itself) |
| Chat Hub | 3003 | Socket.IO service (`mini-services/chat-service` in the repo) |
| Scheduler | 3005 | Cron rail for expiry/courier sweeps (`mini-services/expiry-scheduler`) |
| Dev server | 3002 | **Must NOT run** on the production VPS. The Update Center treats :3002 being online as a problem. |

### B.2 Software the VPS needs

| Requirement | Check command | Notes |
|---|---|---|
| Linux with systemd (any current Debian/Ubuntu) | `systemctl --version` | Used to run + restart services. pm2 works too (§F.3) |
| `git` | `git --version` | Any 2.x |
| **Bun** runtime | `bun --version` | The runner and the install stage are bun scripts. Install: `curl -fsSL https://bun.sh/install | bash` |
| The NOMOFEE repository checked out | `ls <your-project-path>/package.json` | e.g. `/opt/nomofee` — your choice, used consistently below as `<project-path>` |
| PostgreSQL connection | `SUPABASE_DATABASE_URL` set in `.env` | Your existing database; nothing new to install |
| Outbound HTTPS + SSH to github.com | `curl -I https://github.com` | For fetches and the deploy key |

### B.3 Directories that need to exist

The runner creates its own layout on first use, but the **parent location** must be on a disk that is **not** wiped by backups/cleanups, and must be writable by the deployment user:

```
<deployment-root>/          ← you choose (e.g. /opt/nomofee-deployments)
├── repository/             created automatically (git mirror)
├── releases/<sha>/         created automatically per deployment
├── current -> releases/…   created automatically (symlink)
├── shared/environment/     created automatically (.env is seeded once)
├── state/                  created automatically (job status/history/lock)
└── logs/                   created automatically
```

> **Why outside the project tree:** the default is `<project-path>/../.nomofee-deployments`. In this project's development sandbox the platform restores the project from a git snapshot on reboots, which would wipe gitignored runtime data; keeping the deployment root outside the tree protects release state from that. On your VPS the same logic protects it from any backup/restore tooling that only knows about the checkout.

### B.4 Linux user & permissions

- Create a dedicated **deployment user** (recommended name: `nomofee`), which owns the project checkout and the deployment root:
  ```bash
  sudo adduser --disabled-password --gecos "NOMOFEE deployment" nomofee
  sudo chown -R nomofee:nomofee <project-path>
  ```
- The web app and the runner both run as this user — **no root**, and the web app gets no SSH keys of its own.
- The only elevated permission needed is restarting the three services (§F), granted narrowly via sudoers.

### B.5 Process manager actually used

- In the **development sandbox** the stack is managed by the project's own scripts (`preview-supervisor.sh` for :3000, mini-service supervisors for :3003/:3005). The runner supports this via the `preview-supervisor` adapter — but that adapter restarts the sandbox's stack, which runs from the checkout, **not** from the release directory.
- On a **production VPS** you should use **systemd** (§F.1) or pm2 (§F.3). This is required so the services actually boot from `<deployment-root>/current` — which is what makes a deployment real.

---

## C. GitHub connection (step by step)

The deployment runner only needs **read** access to the repository. The safest mechanism is a **deploy key**: an SSH key that can read exactly one repository and nothing else. (A "deploy key" is GitHub's name for a per-repository SSH public key.)

Discovered facts about your repository (from the checkout's git remote — verify on your VPS with `git remote -v`):

- Repository: **`povemy/nmf999`** on github.com
- Branch: **`main`**

### C.1 Identify the repository and branch (verify, don't trust)

```bash
cd <project-path>
git remote -v          # expect: …github.com/povemy/nmf999.git
git branch --show-current   # expect: main
```

If your VPS checkout points elsewhere, use **that** repository everywhere below.

### C.2 Generate a deployment SSH key **on the VPS**

Run as the deployment user (`sudo -u nomofee -H bash`), with **no passphrase** (unattended fetches cannot answer a passphrase prompt):

```bash
sudo -u nomofee -H ssh-keygen -t ed25519 -C "nomofee-deploy@<your-server-name>" -f /home/nomofee/.ssh/id_ed25519_deploy -N ""
sudo chmod 700 /home/nomofee/.ssh
sudo chmod 600 /home/nomofee/.ssh/id_ed25519_deploy
sudo chmod 644 /home/nomofee/.ssh/id_ed25519_deploy.pub
```

What this does: creates a private key (`id_ed25519_deploy` — stays on the VPS, never leaves it) and a public key (`….pub` — the half you paste into GitHub).

### C.3 Add the public key to GitHub as a **read-only** deploy key

1. Open the repository in a browser → **Settings → Deploy keys → Add deploy key**.
2. Title: `nomofee-vps-deploy` (anything you like).
3. Key: paste the contents of `/home/nomofee/.ssh/id_ed25519_deploy.pub`:
   ```bash
   sudo cat /home/nomofee/.ssh/id_ed25519_deploy.pub
   ```
4. **Leave "Allow write access" UNCHECKED.** Read-only is all the runner needs.

> You need **repository-owner (admin) access** on GitHub for this step.

### C.4 Keep the private key only on the VPS

- It lives at `/home/nomofee/.ssh/id_ed25519_deploy` with permission `600` (done above).
- Never commit it, never paste it into chats/documents, never download it. GitHub only ever sees the `.pub` half.

### C.5 Configure SSH host-key verification (one-time)

This prevents anyone from impersonating github.com to your server. GitHub's published Ed25519 fingerprint is `SHA256:uNiVztksCsDhcc0u9e8BujQXVUpKZIDTMczCvj3tD2s` — **verify it against GitHub's official docs** (docs.github.com → "GitHub's SSH key fingerprints") before trusting the copy below:

```bash
sudo -u nomofee -H bash -c 'cat >> /home/nomofee/.ssh/config <<EOF
Host github.com
    User git
    IdentityFile /home/nomofee/.ssh/id_ed25519_deploy
    IdentitiesOnly yes
    StrictHostKeyChecking accept-new
EOF'
chmod 600 /home/nomofee/.ssh/config
```

`accept-new` accepts github.com's key on first contact and **rejects any later change** — the safe middle ground for a first setup. After the first successful connection, verify what was stored:

```bash
ssh-keygen -lf /home/nomofee/.ssh/known_hosts | grep github.com
# compare the fingerprint with GitHub's published value
```

### C.6 Configure the Git remote for the Update Center

Do **not** change your checkout's `origin`. The Update Center has its own setting and builds its mirror from it. Add to `<project-path>/.env` (see §E):

```
GITHUB_REMOTE_URL=git@github.com:povemy/nmf999.git
```

(The runner also honours `GITHUB_REPO_OWNER=povemy`, `GITHUB_REPO_NAME=nmf999`, `GITHUB_BRANCH=main` — these are the discovered defaults and only need setting if your fork differs.)

### C.7 Test SSH authentication

```bash
sudo -u nomofee -H ssh -T git@github.com
```

Expected output (this "failure" is success — GitHub always refuses a shell):

```
Hi povemy/nmf999! You've successfully authenticated, but GitHub does not provide shell access.
```

### C.8 Test repository read access

```bash
sudo -u nomofee -H git ls-remote git@github.com:povemy/nmf999.git refs/heads/main
```

Expected: one line starting with a 40-character commit id (the current tip of `main`), e.g. `<40-hex-sha>\trefs/heads/main`.

> **Private-repository alternative (token):** if you cannot use a deploy key, create a fine-grained PAT with **Contents: Read-only** on exactly this repository, and set `GITHUB_TOKEN=<token>` instead of `GITHUB_REMOTE_URL`. The deploy key is preferred — it cannot be leaked through API responses the way a token value could theoretically be, and it is scoped to one repo by design.

---

## D. VPS ↔ web application connection (how a deployment is triggered)

**Same machine.** The Admin Update Center (the web page) and the deployment runner are both on your VPS:

- The **web app** (Next.js, port 3000) validates your admin session, checks permissions, writes the job file into `<deployment-root>/state/`, and starts the runner with `setsid` — a Linux facility that puts the runner in its own session, so it is **not a child of the web app** and survives the app restarting.
- The **runner** (`scripts/system-update.sh` → `scripts/update-deploy-runner.ts`) does all the heavy work: fetch, build, activate, restart, verify, roll back if needed. It never exposes a network port; it can only be started by the app's install endpoint or by you, from a shell.
- **Reconnection:** the runner writes progress to `state/update-state.json`; the app's `/api/admin/updates/status` endpoint reads that file. Your browser polls it every 2 s during a deployment. If the app is restarting, the polls fail temporarily — the page shows the reconnect banner, slows its polling (2 s → 4 s → 8 s → max 15 s), and resumes automatically. A refresh restores monitoring because the job id is also kept in the browser's localStorage and the server state is the source of truth.
- **No SSH is involved anywhere** — the app never holds SSH credentials, and the deploy key is only used by the runner's `git fetch`.

Service account summary:

| Question | Answer |
|---|---|
| Who runs the deployment runner? | The `nomofee` user (same as the app) |
| Which directories can it touch? | `<deployment-root>` (owns it) + the project checkout for its scripts |
| Which services can it restart? | Exactly the units in `UPDATE_SYSTEMD_UNITS` (§F) — nothing else |
| How does it survive app restarts? | `setsid` detached session; the app only spawns it |
| How does the UI reconnect? | Filesystem state + polling with backoff (above) |

---

## E. Environment variables

All optional in development (safe defaults — nothing was silently added). Set them in `<project-path>/.env` on the VPS. **Never** write secret values into documentation or commit the `.env`.

| Variable | Purpose | Example | Mandatory on VPS? |
|---|---|---|---|
| `GITHUB_REPO_OWNER` | Repository owner | `povemy` | No (defaults to the checkout's origin) |
| `GITHUB_REPO_NAME` | Repository name | `nmf999` | No (same) |
| `GITHUB_BRANCH` | Branch to check/deploy | `main` | No (default `main`) |
| `GITHUB_REMOTE_URL` | Clone URL for the deployment mirror | `git@github.com:povemy/nmf999.git` | **Yes** (deploy-key setups) |
| `GITHUB_TOKEN` | Read-only token (private repos, HTTPS fetch) | *(secret — never in docs)* | Only if not using a deploy key |
| `DEPLOYMENT_ROOT` | Where releases/state/logs live | `/opt/nomofee-deployments` | Recommended (default `<project>/../.nomofee-deployments`) |
| `UPDATE_CENTER_SAFE_MODE` | `1` = drill mode (activation/restarts simulated), `0` = live | `0` | **Yes** — deliberately set `0` only after §F is done |
| `UPDATE_RESTART_ADAPTER` | `systemd` / `pm2` / `preview-supervisor` / `simulate` | `systemd` | **Yes** for live deploys |
| `UPDATE_SYSTEMD_UNITS` | Comma list of systemd units to restart | `nomofee-app.service,nomofee-chat.service,nomofee-scheduler.service` | Yes (systemd adapter) |
| `UPDATE_PM2_PROCESSES` | Comma list of pm2 process names | `nomofee-app,nomofee-chat,nomofee-scheduler` | Yes (pm2 adapter) |
| `UPDATE_HEALTH_TIMEOUT_MS` | Restart→healthy deadline (default `180000`) | `180000` | No |
| `UPDATE_HEALTH_INTERVAL_MS` | Retry interval (default `5000`) | `5000` | No |
| `UPDATE_RELEASE_RETENTION` | Releases kept on disk (default `5`; active+previous always kept) | `5` | No |
| `UPDATE_VERIFY_DEV_OFFLINE` | Require :3002 offline during verification (default `1`) | `1` | No — keep `1` in production |
| `NMF_PROJECT_ROOT` | Where the project checkout is (set automatically by the runner wrapper; set it in the app's service unit if non-standard) | `/opt/nomofee` | Rarely |

**Test-only:** `UPDATE_SIMULATE_FAILURE` injects a failure at a named stage for drills. **Never set it in production.**

---

## F. Process manager configuration (how services actually restart)

The runner never invents restart commands — it calls your process manager through a fixed adapter. Pick **one**:

### F.1 systemd (recommended)

Create three units (adjust paths/ports to your setup; `<deployment-root>` from §E). The **key line** is `WorkingDirectory`/`ExecStart` pointing at `current` — that is what makes the release switch real:

`/etc/systemd/system/nomofee-app.service`
```ini
[Unit]
Description=NOMOFEE web app (port 3000)
After=network.target

[Service]
User=nomofee
WorkingDirectory=<deployment-root>/current
EnvironmentFile=<deployment-root>/shared/environment/.env
Environment=NMF_PROJECT_ROOT=<project-path>
Environment=NODE_ENV=production
Environment=PORT=3000
ExecStart=/home/nomofee/.bun/bin/bun <deployment-root>/current/.next-preview/standalone/server.js
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
```

`/etc/systemd/system/nomofee-chat.service`
```ini
[Unit]
Description=NOMOFEE chat hub (port 3003)
After=network.target

[Service]
User=nomofee
WorkingDirectory=<deployment-root>/current/mini-services/chat-service
EnvironmentFile=<deployment-root>/shared/environment/.env
ExecStart=/home/nomofee/.bun/bin/bun run dev
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
```

`/etc/systemd/system/nomofee-scheduler.service`
```ini
[Unit]
Description=NOMOFEE expiry scheduler (port 3005)
After=network.target

[Service]
User=nomofee
WorkingDirectory=<deployment-root>/current/mini-services/expiry-scheduler
EnvironmentFile=<deployment-root>/shared/environment/.env
ExecStart=/home/nomofee/.bun/bin/bun run dev
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
```

Then grant the `nomofee` user permission to restart **exactly these three units** — create `/etc/sudoers.d/nomofee-deploy`:

```
nomofee ALL=(root) NOPASSWD: /usr/bin/systemctl restart nomofee-app.service, /usr/bin/systemctl restart nomofee-chat.service, /usr/bin/systemctl restart nomofee-scheduler.service
```

```bash
sudo visudo -c        # syntax check
sudo systemctl daemon-reload
sudo systemctl enable --now nomofee-app nomofee-chat nomofee-scheduler
```

> The runner invokes `sudo systemctl restart <unit>` with the unit names from `UPDATE_SYSTEMD_UNITS` — nothing broader, and unit names are validated against a strict pattern before use.

### F.2 The sandbox adapter (for reference)

`UPDATE_RESTART_ADAPTER=preview-supervisor` restarts the development sandbox's own stack (`scripts/preview-supervisor.sh` + `bun run preview:start`). That stack serves from the checkout, so on a production VPS use systemd/pm2 instead.

### F.3 pm2

```bash
sudo npm i -g pm2
pm2 start "/home/nomofee/.bun/bin/bun <deployment-root>/current/.next-preview/standalone/server.js" --name nomofee-app
pm2 start "/home/nomofee/.bun/bin/bun" --name nomofee-chat --cwd <deployment-root>/current/mini-services/chat-service -- run dev
pm2 start "/home/nomofee/.bun/bin/bun" --name nomofee-scheduler --cwd <deployment-root>/current/mini-services/expiry-scheduler -- run dev
pm2 save && pm2 startup
```

Set `UPDATE_RESTART_ADAPTER=pm2` and `UPDATE_PM2_PROCESSES=nomofee-app,nomofee-chat,nomofee-scheduler`. Note: with pm2, ensure the deployment user can run `pm2 restart` for those names (usually by running pm2 as the same user).

---

## G. First-time setup checklist (in execution order)

**Already done by the AI IDE (in the repository):**
- [x] All Update Center code: UI, six API endpoints, detached runner, nine-stage pipeline, automatic rollback, retention, selftest
- [x] RBAC: `system.update` capability (superadmin/ops) + MFA gate; moderator is read-only
- [x] Log sanitization, path-traversal guards, rate limits, audit logging
- [x] Safe defaults so the module is inert without configuration (safe mode ON)
- [x] `.env.example` documentation; this guide + the implementation report
- [x] Hermetic failure-simulation suite (7 scenarios) — passing

**You must do manually (needs VPS access — `ssh <your-user>@<your-server-ip>`):**
- [ ] 1. Create the `nomofee` user (§B.4)
- [ ] 2. Install bun + verify git (§B.2)
- [ ] 3. Place the project checkout at `<project-path>` and set its `.env` (database, auth — your existing values)
- [ ] 4. Generate the deploy key (§C.2) and verify SSH + read access (§C.7, §C.8)
- [ ] 5. Create/choose `<deployment-root>` owned by `nomofee` (§B.3)
- [ ] 6. Create the three systemd units + sudoers entry (§F.1) and start them
- [ ] 7. Add §E variables to `<project-path>/.env` — **keep `UPDATE_CENTER_SAFE_MODE=1` for now**
- [ ] 8. Copy your production `.env` to `<deployment-root>/shared/environment/.env` (the first deployment also seeds this automatically, but doing it now avoids surprises)

**Needs GitHub repository-owner access:**
- [ ] 9. Add the deploy key (read-only) (§C.3)

**Needs administrator approval (deliberate go-live steps):**
- [ ] 10. Run the staging drill (§I) — safe mode, real build, simulated activation
- [ ] 11. First live deployment (§I) — set `UPDATE_CENTER_SAFE_MODE=0` only when you are satisfied

---

## H. Connection verification (safe commands + expected results)

Run each as the deployment user. Every check is read-only.

| # | What | Command | Expected |
|---|---|---|---|
| 1 | VPS access | `whoami` / `hostname` | You are `nomofee` on the right server |
| 2 | Git available | `git --version` | `git version 2.x` |
| 3 | Bun available | `bun --version` | `1.x` |
| 4 | GitHub SSH auth | `ssh -T git@github.com` (§C.7) | `Hi povemy/nmf999! …` |
| 5 | Repository read | `git ls-remote git@github.com:povemy/nmf999.git refs/heads/main` (§C.8) | One 40-hex SHA line |
| 6 | Branch exists | (same command) | The line ends `refs/heads/main` |
| 7 | Commit retrieval | `git ls-remote … | cut -f1` then compare with the commit shown in the Update Center | Same SHA |
| 8 | Deployment dir permissions | `touch <deployment-root>/.perm-test && rm <deployment-root>/.perm-test` | No error |
| 9 | Runner execution permission | `bun --print "1+1"` in `<project-path>` | `2` (bun works as this user) |
| 10 | Service restart permission | `sudo -n systemctl restart nomofee-app.service` | No password prompt, no error; app stays up (`curl -s http://127.0.0.1:3000/api/health/live`) |
| 11 | Health endpoints | `curl -s http://127.0.0.1:3000/api/health/live` → `{"data":{"status":"live",…}}`; chat: `curl -s "http://127.0.0.1:3003/socket.io/?EIO=4&transport=polling"` → contains `"sid"`; scheduler: `curl -s http://127.0.0.1:3005/` → status page | All answer |
| 12 | Dev server offline | `curl -s -m 2 http://127.0.0.1:3002/ || echo "offline (correct)"` | `offline (correct)` |

---

## I. First deployment procedure (do it safely)

**Phase 0 — pre-deployment checks (5 minutes)**
1. All of §H passes.
2. In the admin backend → System Update Center: the service board shows app/chat/scheduler **online** and dev **offline (expected)**.
3. "Check for Updates" shows the changelog you expect. **Read it.** Note the short SHA of the newest commit.

**Phase 1 — staging drill in safe mode (recommended first run)**
1. Keep `UPDATE_CENTER_SAFE_MODE=1`.
2. Click **Deploy Update & Restart Services**, confirm the dialog (it shows the exact SHA and a "safe-mode drill" badge).
3. Watch the nine stages complete: fetching → … → completing. Stages "Activating" and "Restarting" are marked *simulated* — everything else (fetch, install, **build**) is real.
4. Verify the release actually exists: `ls <deployment-root>/releases/<full-sha>/.next-preview/standalone/server.js` → the file is there.
5. Success screen appears; acknowledge it. This proves GitHub access, the build pipeline, state persistence and the UI — without touching live traffic.

**Phase 2 — go live**
1. Set `UPDATE_CENTER_SAFE_MODE=0` (and `UPDATE_RESTART_ADAPTER=systemd` + `UPDATE_SYSTEMD_UNITS=…` if not already) in `<project-path>/.env`, then restart the app service once so it picks the values up.
2. Take a known-good backup of your own making first (the pipeline keeps the previous release, but an extra DB backup before your first live deployment is cheap insurance):
   ```bash
   # example — use your usual Supabase/pg backup method
   pg_dump "$SUPABASE_DATABASE_URL" > /root/backup-pre-first-update.sql
   ```
3. In the Update Center: check → review → **deploy**. Expect ~1 minute of downtime while services restart — the page shows the reconnect banner and resumes automatically.
4. Health verification runs by itself (app + chat + scheduler + dev-offline + active SHA match, up to 3 minutes).
5. **If anything fails:** rollback fires automatically. You will see either "previous version restored" (nothing to do) or the critical rollback-failed card — follow §J's rollback-failure entry.

**Phase 3 — post-deployment confirmation**
- Success card shows: installed SHA, previous SHA, duration, changelog, current health. Compare the installed SHA with what you reviewed in Phase 0 — they must be identical.
- `readlink <deployment-root>/current` → points at `releases/<that-sha>`.
- Acknowledge to clear the notification (history keeps the record).

**How automatic rollback behaves (what to expect):** if the new release does not become healthy within `UPDATE_HEALTH_TIMEOUT_MS` (default 180 s), the runner restores the previous release, restarts the services again, and re-verifies them. Only when the *previous* version answers healthy does it report `failed_rolled_back` ("Update failed — previous version restored"). If even that fails, you get `rollback_failed` — treat it as an incident (§J).

---

## J. Troubleshooting

| Symptom | Likely cause | Fix |
|---|---|---|
| Check for Updates shows "degraded" / "git fetch failed" | Deploy key not set up, or `GITHUB_REMOTE_URL` wrong | §C.7 must greet you with `Hi povemy/nmf999!`; verify §C.8; check the env var is in the **app's** environment (restart the app after editing `.env`) |
| `Permission denied (publickey)` from git | Wrong key file, wrong user, or key has a passphrase | Key must belong to the user running the app/runner; regenerate without a passphrase (§C.2) |
| GitHub: "Repository not found" or 403 | Deploy key not added / added to the wrong repo / write-key confusion | Re-add the **public** half to `povemy/nmf999` → Settings → Deploy keys (§C.3) |
| `TARGET_NOT_ON_BRANCH` on deploy approval | The reviewed commit was force-pushed off the branch | Re-check updates, review the current branch tip, approve the new commit |
| Deployment fails at **fetching** | GitHub unreachable or credential issue | See the deployment log (View log); run §H.4–H.5 |
| Fails at **dependencies** | Lockfile mismatch in the target commit | Fix the lockfile on the branch (commit `bun.lock`); the failure never touches live services |
| Fails at **building** | A broken commit — exactly what this stage is for | Fix the code on GitHub; live traffic was never affected; re-run |
| Fails at **restarting** | sudoers/pm2 permissions or unit names wrong | `sudo -n systemctl restart nomofee-app.service` as the deployment user must work without a password (§H.10); unit names must match `UPDATE_SYSTEMD_UNITS` exactly |
| Fails at **verifying** after a correct deploy | A service crashed on boot (bad env, missing migration) | Check `journalctl -u <unit> -n 100`; rollback should have restored the previous version — verify the service board, fix, redeploy |
| **Rollback failed** (critical card) | Previous release also unhealthy | Do not assume anything is serving. 1) Check the service board; 2) `readlink <deployment-root>/current`; 3) `sudo systemctl status nomofee-app nomofee-chat nomofee-scheduler`; 4) restore manually: `sudo systemctl restart <units>` after pointing `current` at the last good release: `ln -sfn <deployment-root>/releases/<previous-sha> <deployment-root>/current && sudo systemctl restart nomofee-app.service nomofee-chat.service nomofee-scheduler.service`; 5) page stays honest — it will keep showing the failure until acknowledged |
| UI stuck on "System restarting…" | App not coming back | The runner will roll back automatically at the deadline; if past the deadline, check the app unit (`journalctl -u nomofee-app -n 100`) |
| Lock refusal: `409 DEPLOYMENT_ACTIVE` | A deployment is genuinely running (or a stale lock after a hard crash) | Watch it finish. If no runner process exists (`pgrep -f update-deploy-runner` empty) the lock self-reclaims after the runner's pid is dead — or remove `<deployment-root>/state/deployment.lock` manually after confirming no runner runs |
| Scheduler shows "degraded" (process up, heartbeat stale) | Cron ticks not flowing | `journalctl -u nomofee-scheduler -n 50`; DB connectivity from the scheduler env |

---

## K. Production safety — what must never happen

**Never (automatically or manually):**
- `git pull` inside the live checkout or any release directory — the pipeline uses `git archive` of a pinned SHA into a fresh directory, and nothing else should move the checkout.
- Deleting `releases/<sha>` for the **active** or **immediately-previous** release. The retention cleanup refuses to; keep it that way.
- Running the dev server (:3002) on the production VPS — verification treats it as a failure.
- Restoring a database snapshot automatically over the live database. Rollback is application-code-only; the DB is untouched by design (new user transactions between deploy and rollback would otherwise be lost).
- Setting `UPDATE_SIMULATE_FAILURE` in production (test-only failure injection).
- Putting the deploy key, tokens, or `.env` values in documentation, chats, or commits.
- Giving the web app general sudo, root, or SSH access to other machines. The sudoers entry covers **three exact restart commands** — nothing more.
- Deploying a commit you have not reviewed in the UI. The dialog exists so the exact SHA is a conscious decision.

**Requires human approval, always:**
- Any deployment (a logged-in superadmin/ops with confirmed MFA clicks the button).
- Turning safe mode off (`UPDATE_CENTER_SAFE_MODE=0`) — the deliberate go-live step.
- Destructive or non-backward-compatible database migrations — these must be a separate, documented maintenance procedure, not an automatic deployment. If a migration cannot be rolled back, do not deploy it through the Update Center.
- Deleting deployment history or audit logs (existing NOMOFEE purge rules apply).

**Human-in-the-loop guarantees:** the system never deploys anything on a schedule or webhook by itself — GitHub pushes do not trigger anything. Every deployment starts with an administrator's explicit approval of a specific commit, and the outcome (success, rolled back, or rollback failed) is always reported honestly — a deployment that merely "finished running" is never shown as a success.

---

## L. GitHub Connection Manager — manage the connection from the Admin UI (2026-12-15)

Everything in §C–§E configures the connection **through server-side files** (env, deploy key). The **GitHub Connection Manager** adds the day-to-day path: change repository, change branch, replace the Personal Access Token, test the connection and inspect connection logs — **entirely from the Admin backend** (`Admin → System Update Center → GitHub Connection` tab) without editing source code or `.env`.

### L.1 One-time VPS configuration vs. normal management

| One-time VPS setup (this guide §C/§E) | Normal management (Admin UI, repeatable) |
|---|---|
| Set `GITHUB_CONNECTION_ENC_KEY` (the AES key that encrypts the PAT in the database) | Switch repository |
| Create the first fine-grained PAT (Contents: Read, Metadata: Read) | Change production branch |
| (Optional) seed `GITHUB_REPO_OWNER` / `GITHUB_REPO_NAME` / `GITHUB_BRANCH` / `GITHUB_TOKEN` env as the starting connection | Replace the PAT |
| --- | Test the connection, view logs, review change history |

The env-based connection (or the checkout's origin) keeps working until an administrator **activates** a connection through the UI — the manager never disturbs a working connection before its replacement has passed a real test.

### L.2 How to use it

1. **Test** — enter owner/name/branch (PAT optional: leave empty to test with the retained credential) → `Test Connection`. The server performs the real staged checks: API reachable → PAT accepted → repository accessible → branch found → latest commit readable. The result (with the retrieved commit SHA, HTTP statuses, duration) displays inline and is recorded.
2. **Activate** — `Save & Activate Connection` persists the *tested* configuration (encrypted at rest) and switches the Update Checker and Deployment Runner to it. A matching successful test from the last 60 minutes is **required** — testing and saving are deliberately separate actions.
3. **Switching repositories** triggers a typed-confirmation dialog (re-type the new `owner/name`) — the admin's explicit confirmation is mandatory before the production repository changes.
4. **PAT replacement** — type the new token in the form (it is never pre-filled, never displayed after saving, and never leaves the server decrypted). Leave it empty to keep the current token.
5. **Logs** — `View Connection Logs` opens the activity drawer: every test stage, activation and preservation event, newest first, with HTTP statuses, durations and error text (never credential material).

### L.3 Fine-grained PAT requirements (minimum)

Repository → *Contents: Read-only* and *Metadata: Read-only*. Request **no write permissions** — the pipeline only reads.

### L.4 What still requires one-time VPS work

- `GITHUB_CONNECTION_ENC_KEY` must be set once in `.env` (any strong passphrase ≥16 chars) — until it is, the manager fails closed (503) rather than storing credentials under a derivable key.
- Rotating that key later requires re-saving the PAT through the UI during a short maintenance moment (old ciphertext becomes unreadable).

### L.5 Recovery if a new connection misbehaves

- **A failed test changes nothing** — the active connection is untouched; just keep using the previous one.
- **A failed activation preserves the previous configuration** — the log records the failed save.
- If a wrong repository was activated and the Update Checker now degrades: open the GitHub Connection tab, set the fields back to the known-good repository/branch, `Test Connection`, then `Save & Activate` — the switch back is the same guarded flow.
- Deployment history is never rewritten: every historical deployment row retains the repository/branch it was approved against.
