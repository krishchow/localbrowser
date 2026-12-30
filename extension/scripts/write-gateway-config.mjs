// Writes dist/gateway.json from the repo's .env, so the unpacked extension knows the gateway
// port and the pairing secret without any typing. dist/ is not committed.
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const env = {};
for (const line of readFileSync(resolve(root, '.env'), 'utf8').split('\n')) {
  const match = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
  if (match)
    env[match[1]] = match[2].replace(/^["']|["']$/g, '');
}
const secret = env.EXTENSION_SECRET;
if (!secret || secret.length < 32)
  throw new Error('EXTENSION_SECRET in .env must be at least 32 characters. Run scripts/init-env.sh at the repo root.');
// The environment wins over .env, and EXTENSION_OUT names another build folder: both are for the
// end-to-end test, which runs a second gateway next to the real one.
const port = process.env.BRIDGE_PORT || env.BRIDGE_PORT || '8788';
const dist = process.env.EXTENSION_OUT ? resolve(process.env.EXTENSION_OUT) : resolve(root, 'extension', 'dist');
// A fingerprint of the built code, so the gateway can tell which build the browser is running.
const hash = createHash('sha256');
for (const file of ['manifest.json', 'lib/background.mjs', ...readdirSync(resolve(dist, 'lib', 'ui')).sort().map(name => `lib/ui/${name}`)])
  hash.update(file).update(readFileSync(resolve(dist, file)));
const build = hash.digest('hex').slice(0, 12);
writeFileSync(resolve(dist, 'gateway.json'), JSON.stringify({ url: `ws://127.0.0.1:${port}`, secret, build }, null, 2) + '\n');
console.log(`wrote ${dist}/gateway.json for ws://127.0.0.1:${port}, build ${build}`);
