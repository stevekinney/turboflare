import { spawnSync } from 'node:child_process';
import { existsSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath, URL } from 'node:url';
import { styleText } from 'node:util';
import templateConfiguration from '../wrangler.json' with { type: 'json' };

type Account = { id: string; name: string };

const project = fileURLToPath(new URL('..', import.meta.url));
const wrangler = fileURLToPath(new URL('../node_modules/wrangler/bin/wrangler.js', import.meta.url));
const localConfiguration = 'wrangler.local.json';
const localFile = new URL(`../${localConfiguration}`, import.meta.url);
const color = process.stdout.isTTY && process.env.NO_COLOR === undefined && process.env.TERM !== 'dumb';
const resourceName = /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/;

function paint(format: 'bold' | 'cyan' | 'green', value: string) {
  return color ? styleText(format, value, { validateStream: false }) : value;
}

function inspect(arguments_: string[], account?: Account) {
  const result = spawnSync(process.execPath, [wrangler, ...arguments_, '--config', 'wrangler.json'], {
    cwd: project,
    encoding: 'utf8',
    env: account && { ...process.env, CLOUDFLARE_ACCOUNT_ID: account.id },
  });
  if (result.error) throw result.error;
  return result;
}

function requireAvailable(arguments_: string[], label: string, missing: RegExp, account: Account) {
  const result = inspect(arguments_, account);
  if (result.status === 0) throw new Error(`${label} already exists. Rerun setup with a different name.`);
  const output = `${result.stderr}\n${result.stdout}`;
  if (!missing.test(output)) throw new Error(`Could not check ${label}.\n${output.trim()}`);
}

function run(arguments_: string[], worker: string, account: Account) {
  const result = spawnSync(process.execPath, [wrangler, ...arguments_, '--config', localConfiguration, '--name', worker], {
    cwd: project,
    stdio: 'inherit',
    env: { ...process.env, CLOUDFLARE_ACCOUNT_ID: account.id },
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`See “Resume setup” in README.md to continue with ${localConfiguration}.`);
}

async function main() {
  if (process.argv.includes('--help') || process.argv.includes('-h')) {
    console.log(`${paint('bold', 'Turboflare setup')}
Run npm ci, sign in with npx --no-install wrangler login, then run npm run setup.
The wizard deploys a Worker, provisions its own R2 bucket, and lets you set the cache token.`);
    return;
  }
  if (process.argv.length > 2) throw new Error('Run npm run setup -- --help for usage.');
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    throw new Error('Run npm run setup in an interactive terminal, or follow the dashboard setup in README.md.');
  }
  if (existsSync(localFile)) {
    throw new Error(`${localConfiguration} already exists. See “Resume setup” in README.md to use that deployment.`);
  }

  console.log(`\n${paint('bold', 'Turboflare setup')}\nDeploy a private Turborepo remote cache to Cloudflare.\n`);
  const identity = inspect(['whoami', '--json']);
  if (identity.status !== 0) {
    throw new Error(`Cloudflare account lookup failed. Run npx --no-install wrangler login, then try again.\n${identity.stderr.trim()}`);
  }
  const { accounts } = JSON.parse(identity.stdout) as { accounts: Account[] };
  if (!accounts?.length) throw new Error('Wrangler found no Cloudflare accounts. Check your login and account permissions.');

  const terminal = createInterface({ input: process.stdin, output: process.stdout });
  const cancellation = new AbortController();
  terminal.once('close', () => cancellation.abort());
  const ask = async (label: string, fallback = '') => {
    const answer = await terminal.question(`${paint('cyan', label)}${fallback ? ` [${fallback}]` : ''} `, {
      signal: cancellation.signal,
    });
    return answer.trim() || fallback;
  };

  let account: Account;
  let worker: string;
  let bucket: string;
  try {
    account = accounts[0];
    if (accounts.length > 1) {
      for (const [index, entry] of accounts.entries()) console.log(`  ${index + 1}. ${entry.name}`);
      const selection = Number(await ask('Cloudflare account number'));
      const chosenAccount = accounts[selection - 1];
      if (!chosenAccount) throw new Error('Choose one of the listed Cloudflare accounts.');
      account = chosenAccount;
    }

    if ('account_id' in templateConfiguration && templateConfiguration.account_id !== account.id) {
      throw new Error('Your selected account differs from the account in wrangler.json.');
    }
    worker = await ask('Worker name', templateConfiguration.name);
    if (!resourceName.test(worker)) {
      throw new Error('Use a 3–63 character Worker name with lowercase letters, numbers, and interior hyphens.');
    }
    bucket = await ask('Private R2 bucket', `${worker.slice(0, 57).replace(/-+$/, '')}-cache`);
    if (!resourceName.test(bucket)) {
      throw new Error('Use a 3–63 character bucket name with lowercase letters, numbers, and interior hyphens.');
    }

    console.log(`\n${paint('bold', 'Review your deployment')}
  Account   ${account.name} (${account.id})
  Worker    ${worker}
  R2 bucket ${bucket}
  Host      workers.dev
  Settings  ${localConfiguration}\n`);
    if (!/^y(?:es)?$/i.test(await ask('Deploy these resources? (y/N)'))) {
      console.log('Setup cancelled.');
      return;
    }
  } finally {
    terminal.close();
  }

  requireAvailable(['deployments', 'list', '--name', worker, '--json'], `Worker ${worker}`, /\[code: 10007\]/, account);
  requireAvailable(['r2', 'bucket', 'info', bucket, '--json'], `Bucket ${bucket}`, /\[code: 10006\]/, account);

  const configuration = {
    ...templateConfiguration,
    account_id: account.id,
    name: worker,
    r2_buckets: [{ binding: 'CACHE', bucket_name: bucket }],
  };
  writeFileSync(localFile, `${JSON.stringify(configuration, null, 2)}\n`, { flag: 'wx' });

  console.log(`\n${paint('cyan', 'Deploying the Worker and provisioning R2')}\n`);
  run(['deploy'], worker, account);

  console.log(`\n${paint('cyan', 'Set your cache token')}
Generate a random token such as 32 bytes in hexadecimal and save it in your password manager.
Paste it at the Wrangler prompt. You’ll use the same value in your Turborepo project.\n`);
  run(['secret', 'put', 'TURBO_TOKEN'], worker, account);

  console.log(`\n${paint('green', 'Worker deployed and token saved')}
Use the HTTPS origin Wrangler printed as TURBO_API.
Set TURBO_TEAM=turboflare and load TURBO_TOKEN from your password manager.
Follow “Verify your cache” in README.md.\n`);
}

main().catch((failure: unknown) => {
  console.error(failure instanceof Error ? failure.message : String(failure));
  process.exitCode = 1;
});
