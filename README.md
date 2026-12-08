# Turboflare

When CI and your laptop run the same [Turborepo](https://turborepo.dev/docs) task, they can share its outputs. Turboflare gives you a remote cache in your own [Cloudflare Workers](https://developers.cloudflare.com/workers/) account. One Worker handles the cache API and streams build artifacts to and from a private [R2 bucket](https://developers.cloudflare.com/r2/).

## Before you deploy

- Activate [R2](https://developers.cloudflare.com/r2/get-started/) and register a [`workers.dev` subdomain](https://developers.cloudflare.com/workers/configuration/routing/workers-dev/) in the Cloudflare account that will host the cache.
- Generate a random cache token and save it in your password manager. `openssl rand -hex 32` generates a 64-character token. Turboflare accepts 32–256 characters using letters, numbers, and `.`, `_`, `~`, or `-`. You'll use the same value in Cloudflare and in the Turborepo projects that share the cache.
- Install [Node.js 24 LTS](https://nodejs.org/en/download) if you're setting up from a terminal.

## Deploy from the dashboard

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/stevekinney/turboflare)

When you click the [Deploy to Cloudflare button](https://developers.cloudflare.com/workers/platform/deploy-buttons/), Cloudflare creates a repository you own, provisions R2, and connects the Worker to your repository for future deployments.

Choose a name for your Worker and a dedicated R2 bucket. Paste your token into `TURBO_TOKEN` and keep the default deploy command, `npx wrangler deploy`. When the deployment finishes, copy the Worker's HTTPS origin from Domains & Routes.

If the setup screen skips the token, open the Worker in Cloudflare and add `TURBO_TOKEN` as a _Secret_ under Settings → Variables and Secrets. The cache starts accepting authenticated requests as soon as the secret is deployed.

## Deploy from the terminal

Clone this repository, install the pinned dependencies, sign in with [Wrangler](https://developers.cloudflare.com/workers/wrangler/), and launch setup.

```sh
git clone https://github.com/stevekinney/turboflare.git
cd turboflare
npm ci
npx --no-install wrangler login
npm run setup
```

Select your Cloudflare account, choose a Worker and bucket name, then review the deployment before confirming. Wrangler provisions the bucket, prints the Worker URL, and prompts you for the token with input hidden. Press Enter to use the suggested names. Set `NO_COLOR=1` for plain terminal output.

### Resume setup

The wizard saves your account, Worker, and bucket in the ignored `wrangler.local.json` file. If you have `CLOUDFLARE_ACCOUNT_ID` set in your shell, check that it matches the account in that file before running manual Wrangler commands.

If setup stops after creating the file, check the named Worker in your Cloudflare dashboard before retrying. If the Worker is missing, run `npx --no-install wrangler deploy --config wrangler.local.json` to deploy it. If the Worker exists and your token still needs to be set, run `npx --no-install wrangler secret put TURBO_TOKEN --config wrangler.local.json` and paste the token from your password manager.

Use `npx --no-install wrangler deploy --config wrangler.local.json` to deploy code updates from the same clone. For a dashboard deployment, push changes to the connected branch.

## Connect your Turborepo repository

Set [`TURBO_API`](https://turborepo.dev/docs/reference/system-environment-variables) to the Worker's HTTPS origin, such as `https://turboflare.example.workers.dev`. Keep the URL at the origin, with no path or trailing slash. Set `TURBO_TEAM` to a cache namespace such as `turboflare` and set `TURBO_TOKEN` from your password manager.

In Bash or Zsh, you can use these commands to set the token for the current shell with input hidden.

```sh
export TURBO_API='https://turboflare.example.workers.dev'
export TURBO_TEAM='turboflare'
printf 'Cache token: '
IFS= read -rs TURBO_TOKEN
printf '\n'
export TURBO_TOKEN
```

Use the same `TURBO_API` and `TURBO_TEAM` in CI, and add `TURBO_TOKEN` to your CI secret store. A Worker token grants access to all its namespaces. Use separate deployments and tokens for teams that need separate access.

### Verify your cache

In the Turborepo repository, pick a cacheable task such as `build`. Run it twice with the same inputs. The `--cache` flag keeps the local filesystem cache out of the check.

```sh
npx turbo run build --cache=local:,remote:rw
npx turbo run build --cache=local:,remote:rw
```

Look for a cache hit on the second run. To check access control, run `curl -i "$TURBO_API/v8/artifacts/status"` without a token and look for `401 Unauthorized`. A `503` means the Worker still needs a valid token.

Turboflare preserves artifact signatures. To verify them on download, enable [Turborepo's artifact signing](https://turborepo.dev/docs/core-concepts/remote-caching#artifact-integrity-and-authenticity-verification) and give your clients a shared `TURBO_REMOTE_CACHE_SIGNATURE_KEY` through their secret stores.

## Setup prompt for a coding assistant

Copy this into your assistant from a clone of Turboflare.

```text
Help me deploy this Turboflare repository to my Cloudflare account. Read README.md first. Ask whether I want to use the dashboard or the terminal wizard. Check that I have R2 enabled and a workers.dev subdomain. For the terminal, also check for Node.js 24 and npm.

Walk me through the matching deployment steps. Let me handle browser sign-in and token entry in my own terminal or Cloudflare dashboard. Keep all tokens and environment files out of chat and logs.

Once the Worker is deployed, help me configure TURBO_API, TURBO_TEAM, and TURBO_TOKEN in my Turborepo project and CI. Use the README checks to verify that the second remote-only run hits the cache and that a request without a token gets a 401. Tell me what passed and which step still needs my attention.
```

## Develop locally

Run `npm ci`, `npm run check`, and `npm test`. The tests run the Worker against local R2 with [Wrangler's integration harness](https://developers.cloudflare.com/workers/wrangler/api/#createtestharness), using the [Node.js test runner](https://nodejs.org/docs/latest-v24.x/api/test.html). To try the API manually, copy `.dev.vars.example` to `.dev.vars`, fill in a local test token, and run `npm run dev`.

R2 retains artifacts until you remove them or add an [object lifecycle rule](https://developers.cloudflare.com/r2/buckets/object-lifecycles/). Cloudflare's [request body limits](https://developers.cloudflare.com/workers/platform/limits/#request-limits) apply to uploads.
