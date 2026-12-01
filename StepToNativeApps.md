# NOMOFEE: From Web App to Native Android & iOS Apps
### A complete, no-skip, click-by-click tutorial for total beginners

> **What this file is:** The newbie-expanded version of the two runbooks already in the repo:
> `docs/native/README.md` (build loop) and `docs/native/store-prep.md` (store questionnaires).
> Read this one first; it explains every click the runbooks assume you know.
>
> **Where to do this:** On YOUR OWN computer. Do NOT run the production builds inside the
> z.ai sandbox (production builds are intentionally blocked there). The sandbox is for previewing
> the web app only.
>
> **What you end up with:** NOMOFEE in the Google Play Store and in the Apple App Store, with the
> app on real phones talking to your live HTTPS backend.

---

## Table of contents

- Part 0 — Understand how this app works (read this first)
- Part A — Install the tools (Node, Bun, Android Studio, Xcode)
- Part B — Create the store accounts (Google Play, Apple Developer)
- Part C — Put the backend online (the app is useless without this)
- Part D — Build the native app bundle (build:native, cap sync)
- Part E — Android: run, sign, build the release file
- Part F — Publish to Google Play
- Part G — iOS: run, sign, archive, upload (Mac required)
- Part H — Publish to the App Store
- Part I — Shipping updates after launch
- Part J — Troubleshooting
- Part K — Master checklists, costs, timeline
- Glossary

---

# Part 0 — Understand how this app works

## 0.1 The architecture in one picture

```
+-------------------------------------+          +----------------------------------+
|  THE PHONE APP (what you build)     |          |  YOUR SERVER (what it talks to) |
|                                     |          |                                  |
|  NOMOFEE store app                  |  HTTPS   |  Next.js web tier (API routes)  |
|  - full UI packed inside the app    | -------> |  + Prisma over Supabase Postgres|
|  - Capacitor native shell           |          |  + chat hub (socket.io, :3003)   |
|    (splash, status bar, back btn)   |  WSS     |  + expiry scheduler              |
|                                     | <------- |                                  |
+-------------------------------------+   chat   |  Behind HTTPS on your domain    |
                                               |  (e.g. https://nomofee.io)      |
                                               +----------------------------------+
```

Key facts you must internalize before touching anything:

1. **The app's user interface is bundled inside the native app.** The project has a special
   static build (`bun run build:native`) that produces a folder `out/` with the whole storefront.
   Capacitor copies that folder into the Android/iOS project. The app does NOT load pages from
   the internet — the UI runs offline.
2. **All data still comes from your server.** Login, products, cart, checkout, chat — these are
   HTTPS requests to a backend you must host on a real domain with a real HTTPS certificate.
   If your backend is not live, the native app will boot (splash, navigation) but show empty
   screens and errors. **This is not a bug; it is the design.**
3. **This is why Part C (backend online) exists in this tutorial.** You cannot skip it.

## 0.2 What is already prepared in this repo

| Already done for you | Where it lives |
|---|---|
| Capacitor installed, native projects scaffolded | `android/` and `ios/` folders |
| Native build script (static export in "native variant") | `scripts/build-native.ts` (`bun run build:native`) |
| Endpoint config file for the native build | `.env.native.example` (copy to `.env.native`) |
| App icon generation script (from `public/logo.svg`) | `scripts/generate-native-icons.ts` |
| Splash screen, status bar, hardware-back-button handling | `src/lib/native/`, `capacitor.config.ts` |
| In-app account deletion (required by Apple) | Settings → "Your data (PDPA)" |
| Store questionnaire answer keys | `docs/native/store-prep.md` sections 3.4 and 4.2 |

What is NOT done (only you can do these, they need your accounts/money/computer):
hosting the backend, filling `.env.native`, running the build, signing, and every click in the
Google Play Console / App Store Connect websites.

## 0.3 One thing you must decide FIRST: the app ID

Open `capacitor.config.ts`. You will see:

```ts
appId: "io.nomofee.app",   // PLACEHOLDER
appName: "NOMOFEE",
```

The `appId` is the permanent identity of the app on both stores (Android calls it the
"package name", Apple calls it the "bundle identifier").

- **On Google Play it is IMPOSSIBLE to change after your first upload. Ever.**
- **On the App Store it locks after your first build upload.**

If you own the domain `nomofee.io`, keep `io.nomofee.app` as is. If your real brand is
something else, change `appId` NOW (format: reverse domain you control, e.g.
`com.mybrand.shop`), BEFORE you do Part D. Changing it later means re-creating the native
projects by hand.

Everything else in this tutorial assumes `io.nomofee.app`.

---

# Part A — Install the tools

## A.1 What hardware you need

| Task | Computer needed |
|---|---|
| Build and publish the ANDROID app | Any Windows, macOS, or Linux computer, 8 GB RAM or more |
| Build and publish the iOS app | **A Mac. Only a Mac. Apple forbids building iOS apps on Windows/Linux.** There is no workaround. |

If you only have a Windows PC: you can publish to Google Play now, and do iOS later on any
Mac (borrowed, work, a cheap used Mac mini works fine — Xcode runs on anything recent).

## A.2 Software you will install

| Software | Needed for | Approximate download size |
|---|---|---|
| Node.js LTS | build tooling | ~80 MB |
| Bun | this repo's build commands | ~90 MB |
| Android Studio | Android builds | ~1.2 GB installed |
| Xcode (Mac only) | iOS builds | ~10 GB installed |
| A terminal | everything | built into your OS |

## A.3 Install Node.js (all computers)

1. Open your web browser and go to **https://nodejs.org**.
2. Click the big button that says **"LTS"** (Long Term Support — currently 22.x). Do not click "Current".
3. The download starts (`.msi` for Windows, `.pkg` for Mac).
4. Run the downloaded file. On Windows: click **Next** → accept license → **Next**, **Next**, **Next** → **Install** → **Finish**. On Mac: click **Continue** → **Continue** → **Agree** → **Install**.
5. Open a terminal (Windows: press the Windows key, type `cmd`, press Enter. Mac: `Terminal` from Spotlight).
6. Type `node -v` and press Enter. You should see something like `v22.x.x`.
7. Type `npm -v` and press Enter. A version number should appear.

If both show numbers, Node is installed correctly.

## A.4 Install Bun (all computers)

Bun is the package runner this project uses (`bun run`, `bunx`).

1. Go to **https://bun.sh**.
2. Find the install command for your OS and copy it:
   - Mac/Linux: `curl -fsSL https://bun.sh/install | bash`
   - Windows (PowerShell): `powershell -c "irm bun.sh/install.ps1 | iex"`
3. Open a terminal, paste the command, press Enter, wait for it to finish.
4. **Mac/Linux only:** the installer says to restart your shell — close the terminal, open a new one.
5. Type `bun -v` and press Enter. A version number should appear.

## A.5 Install Android Studio (all computers)

1. Go to **https://developer.android.com/studio**.
2. Find the dropdown that shows your OS (Windows / macOS / Linux) and click it.
3. Scroll to the download button, **tick the checkbox "I have read and agree to the above terms and conditions"**, then click **Download**.
4. Run the installer:
   - Windows: **Next** → choose **Standard** → **Next** → **Next** → **Install** (this part downloads ~1 GB, go get coffee) → **Finish**.
   - Mac: open the `.dmg`, drag **Android Studio** into **Applications**, then launch it from Launchpad.
5. First launch: a "Welcome to Android Studio" wizard appears → click through, choose **Standard** again if asked → accept all license agreements (click each, tick "I accept", click **Finish**) → it downloads SDK components → wait for **Android Studio is ready**.
6. You should now see the "Welcome to Android Studio" window (projects list + menus).

Android Studio ships with its own Java JDK — you do NOT need to install Java separately.

## A.6 Verify the Android SDK and accept licenses

1. In the Welcome window, click the **More Actions** dropdown (three-dots menu on newer versions) → **SDK Manager**.
2. Tab **SDK Platforms**: tick the newest Android version (the highest API level, e.g. API 36). If already ticked, leave it.
3. Tab **SDK Tools**: make sure these are ticked:
   - Android SDK Command-line Tools (latest)
   - Android Emulator
   - Android SDK Platform-Tools
4. Click **Apply** → accept any license → **OK** → wait for downloads.
5. Accept every SDK license from the terminal. Windows (cmd):
   `"%LOCALAPPDATA%\Android\Sdk\cmdline-tools\latest\bin\sdkmanager" --licenses`
   Mac/Linux:
   `yes | ~/Library/Android/sdk/cmdline-tools/latest/bin/sdkmanager --licenses`
   (Linux path may be `~/Android/Sdk/...`). Answer `y` to everything.

## A.7 Set the ANDROID_HOME environment variable

**Windows (GUI way):**
1. Press Windows key, type **"environment"**, click **"Edit the system environment variables"**.
2. Click **Environment Variables…** button (bottom right of the window that opens).
3. Under "User variables" click **New…**:
   - Variable name: `ANDROID_HOME`
   - Variable value: `C:\Users\YOURNAME\AppData\Local\Android\Sdk` (replace YOURNAME; this is the default SDK path — check it in SDK Manager → the box at the top of the window shows the exact path).
4. Still in User variables, select **Path** → **Edit…** → **New** → add these three lines:
   - `%ANDROID_HOME%\platform-tools`
   - `%ANDROID_HOME%\emulator`
   - `%ANDROID_HOME%\cmdline-tools\latest\bin`
5. Click OK on every window. **Close ALL terminals and open a new one** (terminals only read these at startup).

**Mac:**
1. Terminal: `nano ~/.zshrc` (or `~/.bash_profile` if your Mac is old).
2. Add at the bottom:
   ```sh
   export ANDROID_HOME="$HOME/Library/Android/sdk"
   export PATH="$ANDROID_HOME/platform-tools:$ANDROID_HOME/emulator:$ANDROID_HOME/cmdline-tools/latest/bin:$PATH"
   ```
3. Save (Ctrl+O, Enter, Ctrl+X), then `source ~/.zshrc`.

**Verify (new terminal, any OS):** `adb version` should print a version. If it does, Android is ready.

## A.8 Install Xcode (Mac ONLY — skip entirely on Windows)

1. Open the **App Store** app on the Mac (Apple menu → App Store…).
2. Search for **"Xcode"**.
3. Click **Get**, then **Install** (10 GB+ download — plug in power and leave it for a while).
4. When done, open Xcode from Launchpad. It shows a license dialog → click **Agree** → type your Mac password.
5. It installs "additional required components" — wait for it to finish.
6. Verify in Terminal: `xcodebuild -version` should print something like `Xcode 16.x`.

**CocoaPods:** this repo's `ios/` folder was scaffolded with Capacitor v8's **Swift Package
Manager** integration (that's the `CapApp-SPM` folder inside `ios/App`), so you normally do
NOT need CocoaPods. Install it only if you ever see a `Podfile` inside `ios/App`:
Mac Terminal → `sudo gem install cocoapods` (or `brew install cocoapods` if you use Homebrew).

---

# Part B — Create the store accounts (do this EARLY — approvals take days)

Start these NOW, in parallel with Part C. Google's identity verification alone can take
24–48 hours, sometimes longer.

## B.1 Costs you will pay

| Account | Price | One-time or yearly |
|---|---|---|
| Google Play developer account | USD 25 | once, forever |
| Apple Developer Program | USD 99 | every year |
| Domain name (for your backend) | ~USD 12–15 | every year |
| VPS server (backend hosting) | ~USD 5–8 | every month |

Total to get both stores: roughly **USD 200 in year one**, then ~USD 120/year + hosting.

## B.2 Create the Google Play developer account

1. If you do not have a Google account you want to use publicly, create one:
   go to **https://accounts.google.com** → **Create account** → **For my personal use** → follow
   the steps (name, birthdate, choose a username, strong password, add recovery email/phone).
2. Go to **https://play.google.com/console** — you may land on a "Learn about Play Console"
   page; look for **"Create developer account"** / the option to **Get started** and sign in
   with the Google account from step 1.
3. Choose account type:
   - **Personal** — fastest, fine for a solo founder. Note: brand-new personal accounts must
     pass an extra "closed testing" requirement before they can publish to production
     (see Part F.6 — this is the biggest schedule risk; read it now so you can plan).
   - **Organization** — needs a D-U-N-S business registration number; only pick this if you
     have a registered company and want the company name shown on listings.
4. Pay the **USD 25** registration fee (credit/debit card; Google's checkout page).
5. **Identity verification** (personal accounts): follow the prompts — typically a photo of a
   government ID (passport/IC) and possibly a short video selfie. Do it carefully: glare on the
   ID and blurry videos are the #1 cause of rejection and delay.
6. Wait for Google's email — usually **48 hours**, can be up to a week. The console dashboard
   will show a green banner when verified.
7. In the console, left menu → **Settings → Developer account → Account details** → set your
   **Developer name** (shown publicly on all listings) and **contact email**.

## B.3 Create the Apple ID and join the Apple Developer Program

1. On your Mac (or iPhone): **https://appleid.apple.com** → **Create yours now** / "Don't have
   an Apple ID? Create one." Use an email you check DAILY — every App Store review notice,
   rejection, and fix-it email goes there.
2. During creation, Apple asks to enable **two-factor authentication** — accept and finish it
   (a trusted phone number gets a 6-digit code). Apple Developer Program REQUIRES 2FA.
3. Now go to **https://developer.apple.com/programs/** → click **"Enroll"** / **"Learn more"** →
   sign in with that Apple ID → click **"Start your Enrollment"**.
4. Choose entity type:
   - **Individual / Sole Proprietor** — your personal name shows as the seller. Recommended
     to start. USD 99/year.
   - **Organization** — needs a D-U-N-S number (free from Dun & Bradstreet, but takes 1–4
     weeks to obtain). Only do this if you must publish under a company name.
5. Pay the **USD 99** fee with the payment method Apple offers.
6. Apple then verifies your identity (often a photo of your ID through a guided flow on
   iPhone/Mac). Wait for the **"Your Apple Developer Program membership is active"** email
   — typically 24–48 hours.
7. Verify: go to **https://appstoreconnect.apple.com** and sign in — you should get in
   without a "no access" screen.

From now on: Apple ID = your key to Xcode signing + App Store Connect.

---

# Part C — Put the backend online (MANDATORY — the app is dead without it)

The phone app will send every request to an HTTPS address like `https://nomofee.io`.
localhost and sandbox URLs do not exist on a phone. You need:

- a **domain** you own
- a **server** (VPS) running the app's web tier + chat hub + scheduler
- a **TLS certificate** (the padlock) — handled automatically by Caddy below

## C.1 Buy the domain

1. Go to a registrar: **https://www.namecheap.com** (or Cloudflare Registrar, GoDaddy, etc.).
2. Create an account (email, password, 2FA if offered).
3. Search for your brand name (e.g. `nomofee.io`). Pick one that is available and cheap.
4. **Add to cart → Checkout → pay** (~USD 12–15/year for `.io` prices vary; `.com` is cheaper).
5. In the registrar's **Domain / DNS** panel later (C.3) you will add records — keep this tab
   in mind, do not close the account.

## C.2 Rent the server (VPS)

1. Pick a provider — **https://www.hetzner.com** (cheapest, has Singapore location) or
   **https://www.digitalocean.com** (very beginner-friendly panels). DigitalOcean is used in
   this walkthrough.
2. Create an account → verify email → add a payment method (credit/debit card or PayPal).
3. Click the green **Create** button (top right) → **Droplets**.
4. Choose:
   - **Region:** Singapore (closest to Malaysia — low latency).
   - **OS:** **Ubuntu 24.04 LTS** (the "Distribution" tab).
   - **Plan:** Basic → Regular → the **USD 6/mo, 1 vCPU / 1 GB RAM** droplet works to start
     (the DATABASE stays on Supabase — the droplet only runs stateless app processes:
     Next.js web tier + chat hub + scheduler, so 1 GB is comfortable; pick 2 GB if
     budget allows for headroom).
   - **Authentication:** Password is fine for beginners (set a strong one, you will use it
     every login) — or SSH key if you know what that is.
   - **Hostname:** `nomofee-prod` (any label).
5. Click **Create Droplet** → wait ~60 seconds → the dashboard shows a **public IP address**
   (e.g. `203.0.113.10`). Write it down.

## C.3 Point your domain at the server

1. Back at your registrar's DNS panel for the domain:
2. Find **"Add record"** / **"Host records"**:
   - Type **A**, Host `@`, Value: your droplet IP, TTL: Automatic → **Save**.
   - Type **A**, Host `www`, Value: your droplet IP → **Save**.
   - (Optional, cleaner API URL) Type **A**, Host `api`, Value: your droplet IP → **Save**.
3. DNS takes 5–30 minutes to activate. You can check with `ping nomofee.io` from any
   terminal — when it replies from your droplet IP, it is live.

This tutorial assumes everything runs on ONE domain, e.g. `https://nomofee.io`
(web + API) and `https://chat.nomofee.io` (chat hub, optional subdomain).
Adjust names to taste — just stay consistent everywhere below.

## C.4 Log into the server and install the runtime

1. Open a terminal on YOUR computer:
   `ssh root@YOUR_DROPLET_IP` → first time it asks about a fingerprint → type `yes` → Enter → enter the password.
2. You are now INSIDE the server (prompt changes to `root@nomofee-prod`). Run, one line at a time:
   ```sh
   apt update && apt upgrade -y
   apt install -y unzip git caddy
   curl -fsSL https://bun.sh/install | bash
   exit
   ```
3. `exit` closes the SSH session. Reconnect: `ssh root@YOUR_DROPLET_IP`.
4. `bun -v` — should print a version now (the installer put it in your profile).

## C.5 Put the project on the server

1. On your OWN computer, push the project to a **private GitHub repo**:
   1. **https://github.com** → sign up / sign in → click **+** (top right) → **New repository**.
   2. Name: `nomofee` → select **Private** → **Create repository**. GitHub shows you commands.
   3. In your local project folder terminal:
      ```sh
      git init
      git add -A
      git commit -m "nomofee"
      git remote add origin https://github.com/YOURNAME/nomofee.git
      git push -u origin main
      ```
      (GitHub will ask you to authenticate in the browser — click **Sign in** and allow.)
   Alternative without GitHub: zip the project WITHOUT `node_modules` and upload:
   `scp nomofee.zip root@YOUR_DROPLET_IP:/root/` then on the server `unzip nomofee.zip -d /opt/nomofee`.
2. On the SERVER: `git clone https://github.com/YOURNAME/nomofee.git /opt/nomofee`
   (private repo: clone will ask for a GitHub access token — GitHub → Settings → Developer
   settings → Personal access tokens → Generate new token, tick "repo" scope, copy the
   token, paste it as the password when git asks).
3. `cd /opt/nomofee && bun install` — installs all dependencies on the server.

## C.6 Configure and build the server side

Still on the server, inside `/opt/nomofee`:

1. `cp .env.example .env` (if `.env.example` does not exist, create `.env` following the
   comments in the repo's `.env.example` / the config module docs).
   Set production values: the database location, secrets (long random strings — generate
   with `openssl rand -hex 32`), the domain, and the CORS entries:
2. **THE CORS STEP — DO NOT SKIP.** The phone app's internal browser (WebView) identifies
   itself to your server with the special origins `capacitor://localhost` (iOS) and
   `https://localhost` (Android). Without these two entries on the server allowlist, EVERY
   login, cart, and chat request from the native app is rejected as "cross-origin".
   In the server's `.env`:
   ```sh
   # append/merge these two origins into the EXISTING values (comma-separated):
   CORS_ALLOWED_ORIGINS=https://nomofee.io,https://localhost,capacitor://localhost
   CHAT_CORS_ALLOWED_ORIGINS=https://nomofee.io,https://localhost,capacitor://localhost
   ```
   (If those variables already have values, ADD the two origins to the list — do not delete
   what is there. If the chat hub reads them from its own env file in
   `mini-services/chat-service`, set them there too.)
3. `bun run db:push` — pushes `prisma/schema.prisma` to the database. IMPORTANT: the
   database is NOT on the VPS — the project's Postgres is hosted at **Supabase**
   (the SQLite→Supabase migration already happened; see `src/lib/supabase.ts`).
   The server's `.env` must carry the SAME database credentials your app already
   uses: `DATABASE_URL` (Supabase Postgres connection string),
   `SUPABASE_DATABASE_URL`, plus `SUPABASE_URL` / `SUPABASE_ANON_KEY` /
   `SUPABASE_SERVICE_ROLE_KEY` (used for Storage — chat image attachments — and
   admin APIs). Copy them from your existing `.env`; NEVER create a fresh Supabase
   project for production — one project = one source of truth.
4. `bun run build:server` — builds the production web tier (a few minutes).
5. Test-run it: `bun run start` → it should listen on port 3002 (repo default).
   From your OWN computer's browser visit `http://YOUR_DROPLET_IP:3002` — if you see the
   marketplace, the server works. Stop it with Ctrl+C.

## C.7 Keep it running forever (pm2)

```sh
npm install -g pm2
cd /opt/nomofee
pm2 start "node .next/standalone/server.js" --name nomofee-web
cd mini-services/chat-service && pm2 start "bun run dev" --name nomofee-chat; cd ../..
cd mini-services/expiry-scheduler && pm2 start "bun run dev" --name nomofee-scheduler; cd ../..
pm2 save
pm2 startup   # copy the command it prints, run that command once
```

`pm2 ls` should show all three as "online". They now survive reboots.

## C.8 HTTPS with Caddy (automatic certificates)

Caddy was installed in C.4. Configure it:

1. On the server: `nano /etc/caddy/Caddyfile` — make it contain (replace the domain):
   ```caddyfile
   nomofee.io, www.nomofee.io {
       reverse_proxy 127.0.0.1:3002
   }

   chat.nomofee.io {
       reverse_proxy 127.0.0.1:3003
   }
   ```
   (The repo's own `Caddyfile` contains a commented TLS template you can crib from.)
   Save: Ctrl+O, Enter, Ctrl+X.
2. `systemctl reload caddy` (or `systemctl restart caddy`).
3. Caddy automatically obtains Let's Encrypt certificates — this needs DNS (C.3) to be live.
   Wait ~1 minute, then open `https://nomofee.io` in your browser. The padlock should show.
4. Open firewall only for web traffic:
   ```sh
   ufw allow 22/tcp; ufw allow 80/tcp; ufw allow 443/tcp; ufw enable
   ```

## C.9 The launch-day smoke test (also creates your reviewer account)

1. On your phone or laptop browser: `https://nomofee.io` → register a shopper account
   (an email you control, a strong password) → log in → browse.
2. **Write down those credentials.** Apple review requires a demo login — you will type this
   into App Store Connect in Part H. Also give the account a filled profile if handy.
3. Quick chat check: the chat hub must be reachable — if the app uses
   `https://chat.nomofee.io` for sockets, open that URL in a browser; any HTTP response
   (even a "file not found" page) proves the subdomain and TLS work.

Your backend is now live. Everything from here is purely local + the stores.

---

# Part D — Build the native app bundle (on YOUR computer)

## D.1 Get the project onto your machine

- Download the project archive (the one WITHOUT `node_modules`) and extract it to e.g.
  `C:\Projects\nomofee` (Windows) or `~/Projects/nomofee` (Mac), or `git clone` your private
  repo from C.5.
- Open a terminal IN that folder.

## D.2 Install dependencies

```sh
bun install
```
(takes a few minutes; downloads ~1 GB into `node_modules/`).

## D.3 Finalize the appId (only if you did not in Part 0.3)

If you decided `io.nomofee.app` is wrong for you: edit `capacitor.config.ts` → `appId` NOW,
then regenerate the platform folders so the new id is baked in:
```sh
rm -rf android ios
bunx cap add android
bunx cap add ios
bun run db:generate   # keep prisma types present for later builds
```
If you keep `io.nomofee.app`, do nothing.

## D.4 Generate the app icons (once, and after any logo change)

```sh
bun scripts/generate-native-icons.ts
```
This rasterizes `public/logo.svg` into all the Android launcher icons
(`android/app/src/main/res/mipmap-*`) and the iOS 1024px App Icon
(`ios/App/App/Assets.xcassets/AppIcon.appiconset`).
Check a couple of files exist in those folders.

## D.5 Fill `.env.native` (the app's knowledge of your server)

```sh
cp .env.native.example .env.native
```
Open `.env.native` in any editor and set your REAL endpoints:
```sh
NEXT_PUBLIC_API_BASE_URL=https://nomofee.io
NEXT_PUBLIC_WS_URL=https://chat.nomofee.io
```
Rules enforced by the build script:
- MUST start with `https://` (no `http://`, no `localhost`, no IP — phones reject plain
  HTTP and your Caddy is HTTPS anyway).
- `NEXT_PUBLIC_WS_URL` may be `https://…` (socket.io upgrades to wss automatically) or `wss://…`.
- If web+API+chat are all on the one domain `nomofee.io`, both lines can be `https://nomofee.io`.

## D.6 Build the bundle

```sh
bun run build:native
```
What happens: the script validates `.env.native`, builds the static native-variant SPA into
`out/` (1–3 minutes), and checks `out/index.html` exists. Success looks like:
```
[build-native] API base: https://nomofee.io
[build-native] WS url:   https://chat.nomofee.io
[build-native] variant:  native · target: static → out/
[build-native] out/index.html present — next: `bunx cap sync` ...
```

## D.7 Sync into the native projects

```sh
bunx cap sync
```
Copies `out/` into `android/app/src/main/assets/public/` and
`ios/App/App/public/`, and registers the Capacitor plugins.

**Repeat D.6 + D.7 after EVERY web-side change.** (This is the whole "deploy" for the app UI.)

---

# Part E — Android: run it, sign it, build the release file

## E.1 Open the project in Android Studio

1. Launch Android Studio → **Open** (or File → Open).
2. Select the `android` FOLDER inside the project (the folder, not any file) → **OK**.
3. If a "Trust project?" dialog appears → **Trust**.
4. **Wait for "Gradle sync"** (progress in the bottom status bar). The FIRST sync downloads
   Gradle + dependencies: 5–15 minutes on decent internet. Let it finish completely.
5. If sync stops with clickable links like "Install missing platform(s) and sync project" →
   click the link → **Accept** the license → wait again. Repeat until the status bar is calm.

## E.2 Run on the Android emulator (your first look at the native app)

1. **Create the virtual phone:** right-edge toolbar → click the **Device Manager** icon
   (a phone over a gear; or menu **Tools → Device Manager**).
2. Click **+ Create Virtual Device** ("Add Device" / plus button).
3. **Phone** tab → pick **Pixel 8** → **Next**.
4. Select the newest **Release** system image (highest API level) → click the small
   **download arrow** next to it → wait → select it → **Next**.
5. Name it anything → **Finish**.
6. In Device Manager, press the **Play (▶)** button next to "Pixel 8". An emulator window
   opens and boots to the Android home screen (1–2 min first time).
7. Android Studio top toolbar: set the first dropdown to **app** and the second (device)
   dropdown to **Pixel 8...**. Press the green **Run ▶** button.
8. The app installs and launches: dark splash (`#0b2229`) → the NOMOFEE storefront loads
   **live data from your server**.
9. Log in with the account from C.9. Browse, add to cart. This is your app.

If it boots but shows errors/empty screens: 99% it is the CORS entries (C.6 step 2) or the
backend being down — see Part J before panicking.

## E.3 Run on a REAL Android phone

1. On the phone: **Settings → About phone** → find **Build number** → tap it **7 times**.
   A toast says "You are now a developer!".
2. **Settings → System → Developer options** → toggle **USB debugging** ON.
3. Connect the phone to the computer with USB. The phone pops up **"Allow USB debugging?"**
   → tick **Always allow from this computer** → **Allow**.
4. The phone now appears in Android Studio's device dropdown → select it → **Run ▶**.
5. On the phone, if asked, tap **Install/OK**. The app opens — same as the emulator.

## E.4 Set the version numbers (every release)

Open the file `android/app/build.gradle` in Android Studio (double-click it in the Project
panel: `Gradle Scripts → app → build.gradle`, or the file path). Find inside `defaultConfig`:

```gradle
versionCode 1        // integer — MUST be +1 on every Play upload, Play rejects duplicates
versionName "1.0"    // the text users see ("1.0.0" is fine too — cosmetic)
```

Leave them at 1 / "1.0" for the first release. Bump BOTH on every future update.

## E.5 Create your signing key (the keystore) — the GUI way

This one file proves to Google that future updates come from you. Do this ONCE.

1. In Android Studio menu: **Build → Generate Signed Bundle / APK…**
2. Choose **Android App Bundle** → **Next**.
3. Under "Key store path" click **CREATE NEW…**.
4. Pick a location OUTSIDE the project repo (recommended: make a folder like
   `C:\Keys` / `~/Keys` first) → filename `nomofee-upload.jks` → **OK**.
5. Fill the dialog carefully:
   - **Key store password:** a LONG password → **Confirm**.
   - **Key alias:** `nomofee`.
   - **Key password:** another long password → **Confirm**.
   - **Validity:** at least 25 (years — must outlive your app's lifetime).
   - **Certificate:** First and Last Name at minimum (City/State/Country optional).
6. Click **OK**, then **Next**.
7. On the next screen choose **release** → **Create/Finish** → wait for the build.
8. A popup appears with a **"locate"** hyperlink → click it → you see
   `app-release.aab` (this is the file Google Play wants). Remember this folder:
   `android/app/release/`.

**CRITICAL — keystore custody (read this twice):**
- The `.jks` file + the two passwords + alias = your ability to ever update the app.
- Save them in a password manager AND a copy on a USB drive / encrypted cloud backup.
- Never commit the keystore to git, never email it.
- Losing it after publishing is recoverable only via Google's upload-key reset support flow
  (days of pain) — if you did not enroll in Play App Signing. So next step matters.

## E.6 (Recommended) wire the keystore into Gradle for repeat builds

So `./gradlew bundleRelease` produces signed `.aab`s without clicking dialogs:

1. Create the file `android/app/keystore.properties`:
   ```properties
   storeFile=../../keys-outside-repo/nomofee-upload.jks
   storePassword=YOUR_STORE_PASSWORD
   keyAlias=nomofee
   keyPassword=YOUR_KEY_PASSWORD
   ```
   (Adjust `storeFile` to the real path of the `.jks` from E.5. Relative or absolute both work.)
2. Open `android/app/build.gradle` and add BEFORE the `apply plugin: 'com.android.application'`
   line — no, add at the TOP of the file, above everything:
   ```gradle
   def keystorePropertiesFile = rootProject.file("app/keystore.properties")
   def keystoreProperties = new Properties()
   if (keystorePropertiesFile.exists()) {
       keystoreProperties.load(new FileInputStream(keystorePropertiesFile))
   }
   ```
3. Inside the `android { ... }` block, add above `buildTypes`:
   ```gradle
   signingConfigs {
       release {
           if (keystorePropertiesFile.exists()) {
               storeFile file(keystoreProperties['storeFile'])
               storePassword keystoreProperties['storePassword']
               keyAlias keystoreProperties['keyAlias']
               keyPassword keystoreProperties['keyPassword']
           }
       }
   }
   ```
4. In `buildTypes { release { ... } }` add the line `signingConfig signingConfigs.release`.
5. Add `keystore.properties` to `.gitignore`.
6. Command-line release build from now on:
   - Windows: `cd android && gradlew.bat bundleRelease`
   - Mac/Linux: `cd android && ./gradlew bundleRelease`
   Signed `.aab` lands in `android/app/release/`.

## E.7 You now have a release file

`app-release.aab` — an "Android App Bundle". That is the format both stores now require for
new apps. (The older `.apk` format is only for internal sideloading tests.)

---

# Part F — Publish to Google Play

All of this happens in your browser at **https://play.google.com/console** (signed in with
the developer account from Part B.2). New consoles redesign constantly — menu names below are
the current ones; if a label differs slightly, it is the same thing.

## F.1 Create the app entry

1. Play Console home → **"Create app"** button.
2. **App name:** `NOMOFEE` (or "NOMOFEE — Marketplace"; you can change this later, unlike the package id).
3. **Default language:** English (United States) (or Bahasa Malaysia — pick the language of
   your listing copy).
4. **App or Game:** **App**.
5. **Free or paid:** **Free** (the app itself costs nothing — your revenue is merchant-side).
6. Click **Create app**.
7. You land on the app dashboard with a left menu and a "Set up your app" checklist.
   The left menu **App content** section must be ALL GREEN before production releases.
   That is what F.2 does.

## F.2 Fill the "App content" declarations (with the correct answers for THIS app)

Open each item from the left menu → **App content** (or the dashboard checklist). The
authoritative mapping is `docs/native/store-prep.md` §4; the answers are:

1. **Privacy policy — REQUIRED.** Google blocks everything without a hosted URL.
   Free hosting via GitHub Pages:
   1. **https://github.com** → your account → **+** → **New repository**.
   2. Name: `privacy` → **Public** → **Create repository**.
   3. **Add file → Create new file** → name it `privacy.md` (with the Create-new-file flow
      it becomes `privacy.md`).
   4. Paste a real privacy policy. It must say, in plain words:
      - What you collect: shopper account (name, email, shipping address, optional phone),
        order history, wallet/voucher/affiliate ledger, product reviews, chat messages and
        images users upload, a random device token for guest carts, first-party page views.
      - No third parties, no ads, no tracking SDKs, no selling of data. Payments run on the
        PSP's own page (card data never touches your servers).
      - How users delete their data: in-app — Settings → "Your data (PDPA)" → export and
        delete-account. Seller accounts: contact support email.
      - A contact email.
   5. **Commit changes** → tab **Settings** → **Pages** → Source: **Deploy from a branch** →
      Branch: `main`, folder `/ (root)` → **Save**.
   6. Wait ~1 minute → your policy is live at `https://YOURGITHUBNAME.github.io/privacy/`.
      Paste THAT url into Play Console's privacy policy field.
2. **Data safety — "Start" the questionnaire:**
   - "Does your app collect or share any of the required user data types?" → **Yes**.
   - For each data type below, answer Collected = Yes, Shared = No, and mark Optional where noted:
     | Play data type | Collected | Shared | Optional | Purpose you select |
     |---|---|---|---|---|
     | Personal info — Name | Yes | No | No | App functionality |
     | Personal info — Email | Yes | No | No | App functionality, Account management |
     | Personal info — Address | Yes | No | No | App functionality (fulfilment), Account management |
     | Personal info — Phone number | Yes | No | **Yes** | App functionality |
     | Financial info — Purchase history | Yes | No | No | App functionality |
     | Financial info — Stored value / wallet | Yes | No | No | App functionality |
     | Photos and videos | Yes | No | **Yes** | App functionality (chat attachments) |
     | Device or other IDs | Yes | No | **Yes** | App functionality (first-party, NOT advertising) |
     | App activity — page views / other actions | Yes | No | **Yes** | App functionality, Analytics |
   - Security practices: "Is data encrypted in transit?" → **Yes**. "Can users request data
     deletion?" → **Yes** (in-app flow + your policy page). Provide the deletion URL when
     asked (your privacy policy page, which describes the in-app flow).
   - No ads SDK, no analytics SDK, no third-party sharing — answer every "shared/tracking"
     question honestly NO.
3. **Ads:** "Does your app contain ads?" → **No**.
4. **Content rating:** Start the IARC questionnaire → answer honestly (e-commerce app,
   user-generated product reviews and chat, no violence/gambling/sexual content, interactive
   chat with user photos) → Submit → it assigns a rating (typically Everyone or Teen).
   Wrong answers here get apps REMOVED later — do not fudge.
5. **Target audience:** select age groups **18 and above only**, and "No" to child-directed
   questions. (This app has commerce + wallet; `store-prep.md` §2 recommends 18+. This also
   keeps you out of the strict children's policies entirely.)
6. **Government apps / News apps / COVID apps / Health apps:** all **No / Not applicable**.
7. **Financial features / declarations:** YES — this app is a marketplace with user-to-user
   transactions and affiliate payouts. Answer "Yes" where the form asks about earning money /
   payouts / user-to-user payments. **Expect Google to run extra review and follow-up
   questions on first submission — this is normal for marketplaces; budget days, not hours.**
8. **Account deletion (app provides account creation):** Google asks for a web URL that
   explains how users can delete accounts → use your privacy policy page (it documents the
   in-app Settings → Your data (PDPA) → delete-account flow).

## F.3 Fill the Main store listing

Left menu → **Grow → Store presence → Main store listing**:

- **App name** (30 chars): e.g. `NOMOFEE — Marketplace`.
- **Short description** (80 chars): one punchy line, e.g. "Shop thousands of products from
  independent stores — with live seller chat and rewards."
- **Full description** (4000 chars): 5–10 lines covering: multi-vendor marketplace,
  categories, live seller chat, order tracking, wallet/vouchers/affiliate rewards, secure
  checkout, account-deletion control.
- **Contact details:** your email (support@yourdomain…).
- **Graphics:**
  - **App icon:** 512×512 PNG (32-bit) — export your logo at that size.
  - **Feature graphic:** 1024×500 PNG/JPG — any on-brand banner.
  - **Screenshots:** at least 2 for "Phone" (min 1080 wide; 1080×1920 recommended).
    HOW to capture: run the emulator (E.2), navigate to Home / product page / cart / chat,
    and each time click the **camera (screenshot) icon in the emulator's right-side toolbar**
    → the PNG lands in your Downloads folder. Upload the best 4–8.

## F.4 Upload to Internal testing first (never straight to production)

1. Left menu → **Testing → Internal testing** → **Create new release**.
2. If a **Play App Signing** notice appears → read and **Continue/Enroll** (recommended:
   Google holds the FINAL signing key and can help recover a lost UPLOAD key — say yes).
3. Upload your `app-release.aab` (drag it into the box).
4. **Release name:** `1.0.0`. Scroll → **Save** → **Review release** → **Roll out release**
   → confirm. (Internal track needs no review — live within minutes.)
5. Tab **Testers** → **Add testers** → "Add email addresses" → put your own Gmails and a few
   friends' (comma-separated) → **Save** → copy the **opt-in link** shown on that page.
6. On each tester's Android phone: open the opt-in link → **Join programme** → then open the
   Play Store app → search NOMOFEE → **Install**. Now they run your signed release build.
7. On that phone, run the full ladder: login → browse → product page → add to cart →
   checkout to the PSP page → complete → order history shows it → chat with a seller,
   send an image. **All of this must work on the internal build before you go further.**

## F.5 The closed-testing gate for BRAND-NEW personal accounts

If your Play account is a new **personal** one, current Google policy requires running a
**closed test** before your first production release (a minimum number of testers who stay
opted-in for a minimum number of days — the exact current numbers are shown on YOUR console
dashboard under "Access to production"; typical figures are around 12–20 testers for ~14 days).
Plan for it:

1. Left menu → **Testing → Closed testing** → **Create track** → name it "Beta" → upload the
   SAME `.aab` (or a newer versionCode) → add testers by email → **Roll out**.
2. Keep them opted in for the required duration, gather real feedback, fix what breaks.
3. When the console shows the requirement satisfied, production unlocks.

This is the single biggest schedule risk in the whole Play path — start the clock EARLY.

## F.6 Production release (staged rollout)

1. Left menu → **Production** → **Create new release**.
   (If you see the closed-testing requirement instead — finish F.5 first.)
2. Upload a NEW `.aab` with `versionCode` bumped (e.g. 2) if you made changes since internal
   testing — or the same one if you made none. Play rejects duplicate versionCodes.
3. **Release notes:** what's new — "Initial release." for v1.
4. **Save → Review release → Rollout.** You can choose **Staged rollout** percentages:
   start at, say, 5% of your chosen countries → watch the console's **Statistics / Android
   vitals** (crash rate, ANRs) and your own checkout funnel for a few days → raise 10% → 50%
   → 100% (edit the rollout percentage on the release page). Halt is available at any step.
5. Review on production for a first release with financial features: expect **hours to a few
   days**, possibly follow-up questions through the console's email/messages — answer them.
6. When approved and rolled out: search NOMOFEE in the Play Store — you are LIVE.

---

# Part G — iOS: run it, sign it, archive, upload (Mac ONLY)

## G.1 Open the iOS project in Xcode

1. If not already: run Part D fully (build:native + cap sync on the Mac).
2. In Finder, open the folder `ios/App` → double-click **`App.xcodeproj`**.
   (This repo uses Capacitor 8's Swift Package Manager integration — there is no
   `.xcworkspace` and no CocoaPods step. IF you ever see a `Podfile` in `ios/App`, then instead:
   `sudo gem install cocoapods`, `cd ios/App && pod install`, and open the `.xcworkspace`.)
3. First open: Xcode resolves "package dependencies" (a small progress bar bottom-middle:
   "Resolving package graph") — wait until it finishes.

## G.2 Sign the app (once per Mac)

1. Add your Apple ID to Xcode: menu **Xcode → Settings… (Preferences)** → tab **Accounts**
   → **+** (bottom-left) → **Apple ID** → sign in with the Apple ID from Part B.3.
2. In the file panel (left), click the blue **App** icon at the very top (the project node).
3. Middle editor: **TARGETS → App** → tab **Signing & Capabilities**.
4. Tick **"Automatically manage signing"**.
5. **Team:** dropdown → your paid team (e.g. "Your Name (Personal Team)" shows even without
   the paid program, but you NEED the paid team for App Store builds — B.3).
6. Xcode thinks for a few seconds → "Signing Certificate" and "Provisioning Profile" rows
   should show valid values, no red errors.
7. Confirm **Bundle Identifier** is exactly `io.nomofee.app`. If Xcode errors "bundle
   identifier is not available" (another developer globally owns it), you must change your
   appId EVERYWHERE (capacitor.config.ts → `bunx cap sync` → reopen) — see Part 0.3.

## G.3 Run on the iPhone Simulator

1. Top toolbar of Xcode: left side says scheme **App**; right side (destination) — click it
   → choose **iPhone 16 Pro** (any recent iPhone).
2. Press **Run (▶)** → the Simulator app launches, boots an iPhone, installs NOMOFEE →
   splash → storefront with live data.
3. Same test as Android: log in with the C.9 account, browse, cart, chat.

## G.4 Run on a REAL iPhone

1. Connect the iPhone to the Mac with a USB cable.
2. On the iPhone: **Settings → Privacy & Security → Developer Mode** → toggle **ON** →
   the phone asks to restart → **Restart** → enter passcode.
   (If "Developer Mode" is missing: do step 3–4 once with Xcode first, then it appears.)
3. Phone popup **"Trust This Computer?"** → **Trust** (enter passcode).
4. Xcode destination dropdown (top) now lists your real iPhone → select it → **Run ▶**.
5. First launch shows **"Untrusted Developer"** on the phone → go to
   **Settings → General → VPN & Device Management** → tap **Apple Development: your…** →
   **Trust** → relaunch the app from the home screen.
6. Run the full ladder on real hardware. Test hardware BACK button behavior (this repo
   implements native back handling — modals should close, not exit the app).

## G.5 Version and Build numbers

1. Click the blue **App** project node → **TARGETS → App** → tab **General**.
2. **Version:** `1.0.0`. **Build:** `1`.
3. Rule: **every upload to App Store Connect needs a new Build number** (1, then 2, then 3…).
   The Version can stay `1.0.0` while you iterate during review.

## G.6 (One-time visual check) the app icon

Xcode → left panel → `App → Assets.xcassets → AppIcon` — the 1024×1024 slot should be filled
(generated in Part D.4). If empty, re-run `bun scripts/generate-native-icons.ts`, then
`bunx cap sync ios`, then reopen Xcode.

## G.7 Create the app record in App Store Connect

1. Browser → **https://appstoreconnect.apple.com** → sign in.
2. **My Apps** (blue) → **+** (top-left) → **New App…**
3. **Platforms:** iOS. **Name:** `NOMOFEE` — must be unique across the WHOLE App Store; if
   taken, try "NOMOFEE Marketplace".
4. **Primary language:** English (U.S.) / Malay — your listing language.
5. **Bundle ID:** `io.nomofee.app` — appears in the dropdown ONLY IF G.2 signing worked
   (Xcode must have created the provisioning profile; if missing, fix G.2 first).
6. **SKU:** anything unique you never need to remember, e.g. `nomofee-ios-001`.
7. **Full access:** enabled → **Create**.
8. You are on the app's dashboard. The "1.0.0" iOS version page is where Part H happens.

## G.8 Archive and upload the build

1. In Xcode, top toolbar destination dropdown → click → choose **Any iOS Device (arm64…)** —
   a generic "real device" destination (archives cannot be made for the Simulator).
2. Menu **Product → Archive**. Xcode builds the release (progress bar; 2–10 min).
3. When done the **Organizer** window opens with your archive listed.
4. Click the archive → button **Distribute App**.
5. Choose **App Store Connect** → **Upload** → **Next**.
6. Keep the default options (strip symbols etc.) → **Next** → **Upload** (automatic signing —
   if it asks which team: yours).
7. Validation runs → **"Done"** → your build is on Apple's servers.
8. Wait **10–30 minutes** → refresh the app's page in App Store Connect → tab **TestFlight**
   → the build 1.0.0 (1) appears, with processing → ready.

## G.9 TestFlight QA (your real-device testing phase)

1. App Store Connect → your app → **TestFlight** tab (internal testing group is pre-created).
2. Internal testers = people who exist under **Users and Access** in App Store Connect
   (you can add yourself: Users and Access → + → your Apple ID email → role at least
   "Developer" — wait a few minutes for the invite email, accept it).
3. On your iPhone: install the **TestFlight** app from the App Store.
4. In TestFlight: accept the NOMOFEE invite (email link or code) → **Install** the app.
5. Run the FULL QA ladder on your own physical iPhone. Internal TestFlight builds need NO
   Apple review — this is the fastest way to test real releases.

---

# Part H — Publish to the App Store

All in **App Store Connect → your app → the 1.0.0 version page**, in your browser.

## H.1 App Information / listing fields

- **Name** (30 chars): `NOMOFEE — Marketplace` (set in G.7; adjustable).
- **Subtitle** (30 chars): e.g. "Multi-vendor marketplace & chat".
- **Primary category:** **Shopping** (secondary: Lifestyle). (Recommended mapping: store-prep §2.)
- **Privacy Policy URL (REQUIRED):** your GitHub Pages policy from F.2 — same URL.
- **Support URL (REQUIRED):** also required — easiest: another GitHub Pages page
  (repeat the F.2 recipe, repo `support`, file `support.md`, one or two paragraphs: how to
  reach you, in-app Settings → Your data (PDPA)) → `https://YOURGITHUBNAME.github.io/support/`.
- **Description:** your 4000-char marketing copy (reuse the Play full description).
- **Keywords** (100 chars, comma-separated, no spaces): `marketplace,shopping,mall,deals,chat,orders,stores,rewards`.
- **Promotional text / What's New:** optional ("Initial release.").
- **Screenshots:** min 3–5 recommended per required display.
  HOW to capture: Simulator → app open → menu **File → Save Screenshot** (keyboard Cmd+S) →
  PNG lands on your Desktop → upload for the iPhone 6.9"/6.5" sets (capture on the iPhone 16
  Pro Max simulator so sizes match the required set).
  **iPad note:** if the Xcode target is Universal, iPad screenshots are ALSO required.
  To ship iPhone-only (avoids that), in Xcode: App target → **General** → **Devices**:
  **iPhone**. Choose one path deliberately before submitting.
- **App icon (1024 marketing):** comes from your uploaded build automatically (the AppIcon
  asset) — verify it shows.

## H.2 App Privacy "nutrition labels"

Left side → **App Privacy** (blue "Get Started") — the answer key is
`docs/native/store-prep.md` §3.4; posture: **no tracking, no third-party sharing**:

- "Do you or your third-party partners collect data from this app?" → **Yes, we collect data
  from this app**.
- "Is data linked to the user's identity?" → **Yes** (for the types below).
- "Used for tracking you across other companies' apps or websites?" → **None** for every type.
- Add data types with these purposes:
  | Apple label | Data | Purpose |
  |---|---|---|
  | Contact Info | Email, name, physical address, phone (optional marker) | App Functionality |
  | Identifiers | device token, utm attribution ids | App Functionality (first-party) |
  | Purchases | purchase history | App Functionality |
  | Financial Info | wallet balance, vouchers, affiliate rewards | App Functionality |
  | User Content | product reviews, chat messages, photos user attaches | App Functionality |
- **Not collected:** health, location, contacts, browsing history, search history, diagnostics,
  sensitive info — this app genuinely collects none of those (CSP even disables
  camera/mic/geo permissions).
- Publish the answers. Note: card data NEVER — the PSP page owns payments.

## H.3 Pricing and availability

1. Version page → **Pricing and Availability** (or left menu "Monetization → Pricing").
2. **Setup** → **Price:** select **Free** → **Save** → confirm (no IAP exists — the app sells
   physical goods via an external PSP, which Apple explicitly allows for physical goods).
3. **Availability:** choose countries — start with Malaysia + Singapore, add more later → Save.

## H.4 Review Information (the stuff reviewers need)

Version page → **App Review Information**:

- **Contact:** your name, email, phone.
- **Demo account (REQUIRED because the app has login):** enter the shopper credentials you
  created in C.9 and verified in F.4/G.9. Make sure the account has a filled profile, maybe
  one past order — reviewers appreciate a living app.
- **Notes:** 2–3 sentences:
  "NOMOFEE is a multi-vendor marketplace for physical goods. Payments are processed by an
  external payment provider on its own page; no in-app purchases. Account deletion is
  available in-app: Settings → Your data (PDPA)."

## H.5 Submit for review

1. Version page top: **Add for Review** (selects the uploaded build) → **Submit to Review**
   → confirm the popups (export compliance: this app uses only standard HTTPS — choose
   "does not use encryption exempt…" answer: standard encryption only / yes exempt).
2. Status flips to **Waiting for Review** → typically **24–48 hours** (up to a week in busy
   periods; marketplaces sometimes get an extra look).
3. While waiting: fix nothing, ship nothing. Watch the email inbox tied to the Apple ID.

## H.6 Outcomes

- **Approved** → status "Ready for Sale" → you are LIVE on the App Store (release
  automatically, or manually if you chose manual release).
- **Rejected** → App Store Connect → the version page shows the rejection, plus a message in
  **Resolution Center** naming the exact guideline. The realistic risks for THIS app, ranked:
  1. **Guideline 3.1.1 (IAP):** only if you ever sell digital goods, vouchers, wallet
     top-ups, or subscriptions IN-app. Physical goods via external PSP are fine. Re-confirm
     each submission (store-prep §3.2).
  2. **Guideline 4.2 (minimum functionality / "repackaged website"):** mitigated by design —
     the whole UI is bundled in the app (airplane-mode cold start still boots the shell),
     native back/splash/status-bar behave natively. If asked, send the airplane-mode
     screenshot + describe the native behavior.
  3. **Guideline 5.1.1(v) (account deletion):** already built in-app
     (Settings → Your data (PDPA) → delete account) — nothing to do.
  Fix whatever is named → bump the **Build** number (G.5) → re-Archive (G.8) → re-select the
  build → **Submit for Review** again.

---

# Part I — Shipping updates after launch

The loop for every future release (web change):

1. Edit the web code on your machine.
2. `bun run build:native` → `bunx cap sync` (D.6–D.7).
3. Bump versions:
   - Android: `android/app/build.gradle` → `versionCode 2`, `versionName "1.1"`.
   - iOS: Xcode General tab → Version `1.1.0`, Build `2`.
4. Rebuild the artifacts:
   - Android: `cd android && ./gradlew bundleRelease` (or the Generate Signed Bundle GUI).
   - iOS: destination "Any iOS Device" → Product → Archive → Distribute App → Upload.
5. Upload as a NEW release on the SAME app record:
   - Play Console → Production (or internal first) → Create new release → upload `.aab` →
     release notes → rollout.
   - App Store Connect → create a new version (e.g. 1.1.0) → fill What's New → add the new
     build → Submit for Review.
6. Keep using the SAME keystore and the SAME team forever — identity continuity is everything.

Backend-only changes (server code, no app UI change): deploy to the VPS (git pull →
build:server → pm2 restart) — no store update needed. The app reads live data.

---

# Part J — Troubleshooting

| Symptom | Likely cause | Fix |
|---|---|---|
| Gradle sync error "Unsupported class file major version" or JDK complaints | wrong Gradle JDK | Android Studio → File → Settings (Preferences) → Build, Execution, Deployment → Build Tools → Gradle → **Gradle JDK** → choose **Embedded JDK (21)** → re-sync |
| Gradle sync error "SDK location not found" | `local.properties` missing / moved repo | In Studio: File → Project Structure… → SDK Location → set it; or create `android/local.properties` with `sdk.dir=C:\\Users\\YOU\\AppData\\Local\\Android\\Sdk` (Windows doubles the backslashes; Mac: `sdk.dir=/Users/YOU/Library/Android/sdk`) |
| First Gradle sync runs forever | downloading Gradle on slow network | Let it run; check the Build tab; retry with a VPN if the CDN is blocked in your region |
| App installs and boots, but screens are empty / "warming up"-style errors | backend down, or CORS entries missing | 1) Phone browser → `https://nomofee.io` must work. 2) Server `.env` must contain `CORS_ALLOWED_ORIGINS=…,https://localhost,capacitor://localhost` AND `CHAT_CORS_ALLOWED_ORIGINS` same → restart web + chat hub (pm2 restart all). 3) rebuild app only if `.env.native` was wrong (D.5→D.7) |
| "Failed to connect to https://…" on app launch | `.env.native` domain typo / cert not issued / DNS not propagated | re-check D.5, re-check C.3/C.8, `bun run build:native` + `bunx cap sync` again |
| Chat connects in browser but not in the app | `CHAT_CORS_ALLOWED_ORIGINS` missing the two WebView origins on the chat hub | C.6 step 2 — the chat hub (mini-services/chat-service) has its own allowlist env var |
| Android login works, checkout "connection" errors at the PSP | PSP sandbox keys on server / PSP callback URL not set to your domain | configure the PSP dashboard for your live domain (operator task, outside this tutorial) |
| iPhone: "Untrusted Developer" | first side-load | Settings → General → VPN & Device Management → Trust your developer profile |
| Xcode signing: "No profiles" / "Failed to register bundle identifier" | wrong team, bundle id mismatch, or Apple enrollment not yet approved | G.2 again; confirm B.3 active; bundle id must equal appId exactly |
| Xcode: "bundle identifier is not available" | globally taken by another developer | change appId per Part 0.3 (remember: on Play the old id could still be burnt if you already uploaded) |
| Xcode: "Signing requires a development team" on a test Mac | no Apple ID in Accounts | Xcode → Settings → Accounts → + |
| `pod: command not found` / CocoaPods complaints | only if a Podfile exists (this repo normally uses SPM) | `sudo gem install cocoapods` → `cd ios/App && pod install` → open the `.xcworkspace` |
| App Store Connect upload "bundle id mismatch" | archived a build built from a different appId | re-run `bunx cap sync`, verify G.2, re-Archive |
| Play upload rejects: "versionCode already used" | you re-uploaded the same versionCode | bump `versionCode` (E.4) → rebuild `.aab` |
| Play: "You can't rollout to production" | new personal account closed-testing gate | finish F.5 (closed track, required testers/duration) |
| Apple review metadata error on submit: missing privacy policy/support URL | blank fields | F.2 GitHub Pages URLs must be live and public (test in an incognito tab) |
| Splash shows long / stays dark | JS glue error or slow first load | it is a safety net — the app shell reports ready and hides it; if it NEVER hides, check the WebView console via Chrome `chrome://inspect` (Android) for JS errors |
| Everything else | — | repo docs: `docs/native/README.md` (build loop + CORS), `docs/native/store-prep.md` (store answers) |

Debug tip (Android): with the app running on a device/emulator, open Chrome on your computer →
`chrome://inspect` → your WebView appears → **inspect** → full DevTools on the app (console,
network). This is how you SEE the CORS/network errors from inside the native app.

---

# Part K — Master checklists, costs, timeline

## K.1 Before the first Android upload

- [ ] Backend live on HTTPS (C.8 padlock verified in a phone browser).
- [ ] `CORS_ALLOWED_ORIGINS` AND `CHAT_CORS_ALLOWED_ORIGINS` contain
      `https://localhost,capacitor://localhost` (C.6 step 2) — the #1 native gotcha.
- [ ] `.env.native` points at the live domain (D.5).
- [ ] `bun run build:native` then `bunx cap sync` completed (D.6–D.7).
- [ ] Icons generated and look right on a real device (D.4).
- [ ] appId decided and FINAL (Part 0.3) — package name is permanent on Play.
- [ ] Full QA ladder on a real Android phone (login → PDP → cart → checkout → chat).
- [ ] Keystore + passwords backed up OUTSIDE the repo (E.5).
- [ ] Privacy policy URL live and public.

## K.2 Before the first iOS submission

- [ ] Everything in K.1 (same CORS entries, same QA ladder — run it on a real iPhone).
- [ ] Paid Apple Developer Program ACTIVE (B.3).
- [ ] Xcode signing green under your team (G.2).
- [ ] TestFlight build ran on your physical iPhone (G.9).
- [ ] Demo shopper account created and verified (C.9) — credentials ready for H.4.
- [ ] Privacy policy URL + Support URL live (H.1).
- [ ] App Privacy labels filled from H.2 mapping.
- [ ] Screenshots uploaded (H.1) + icon verified (G.6).
- [ ] Devices setting decided (iPhone-only vs Universal) before screenshots are required.

## K.3 Launch-day order (do it in this order)

1. Server CORS entries in place and services restarted (they must be there BEFORE the first
   native login attempt, including your own emulator test).
2. Build + sync the app bundle.
3. Internal test track (Play) + TestFlight (Apple).
4. QA ladder on real hardware, both platforms.
5. Store forms + listings complete.
6. Production submissions (Play: mind the new-account closed-testing gate F.5).
7. Monitor vitals / crash rate for the first days; staged rollout on Play.

## K.4 All costs

| Item | Cost | Frequency |
|---|---|---|
| Google Play Console | USD 25 | once |
| Apple Developer Program | USD 99 | per year |
| Domain | ~USD 12–15 | per year |
| VPS (1–2 GB) | ~USD 5–8 | per month |
| Test devices | your current phones | — |

## K.5 Realistic timeline

| Milestone | Elapsed |
|---|---|
| Tools installed (Part A) | day 1 |
| Accounts submitted (Part B) | day 1 (approval: 1–7 days later) |
| Backend live on HTTPS (Part C) | day 1–2 |
| Native bundle building + emulator run (Parts D–E) | day 2 |
| Internal testing QA on real phones | day 2–3 |
| Play: first production-ready submission | day 3 (plus the new-account closed-test window, if it applies: ~+14 days) |
| iOS: TestFlight + submission | day 3–4 |
| Apple review result | +1–3 days after submitting |

---

# Glossary

- **Capacitor:** the wrapper that packs a web app into real Android/iOS app projects and gives
  it native powers (splash, status bar, back button).
- **WebView:** the in-app browser your UI runs in. Its "origin" is `capacitor://localhost` (iOS)
  / `https://localhost` (Android) — which is why your server's CORS list must include them.
- **appId / package name / bundle identifier:** the app's permanent ID on the stores — must be
  decided before first upload; it comes from `capacitor.config.ts`.
- **AAB (Android App Bundle):** the upload format Google Play requires (not APK).
- **Keystore (.jks):** your private Android signing key file. Lose it = lose the ability to
  update the app. Guard it like a house key.
- **Play App Signing:** Google's system where they hold the final key and you hold an upload
  key; enrolling makes a lost key recoverable.
- **Version code / build number:** the integer stores use to know which build is newest —
  bump it on EVERY upload (Android versionCode, iOS Build).
- **Provisioning profile:** Apple's auto-generated permission slip linking your Mac, your
  team, and the bundle ID — Xcode makes it automatically ("Automatically manage signing").
- **TestFlight:** Apple's official app for testing not-yet-released builds on real iPhones.
- **Internal testing track:** Google's equivalent for Android.
- **App Store Connect / Play Console:** the two web dashboards where you create the listing,
  upload builds, answer privacy forms, and submit for review.
- **CORS:** the browser security rule deciding which web origins may call your API. The
  native WebViews use two special origins your server must whitelist.
- **PSP:** payment service provider — the external checkout page that owns card data.
- **DSR / PDPA:** data-subject rights (export + deletion) — this app implements them in-app
  under Settings → "Your data (PDPA)"; both stores require an account-deletion path.
