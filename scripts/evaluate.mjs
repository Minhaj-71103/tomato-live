#!/usr/bin/env node
// Black-box checklist run: node evaluate.mjs <base-url> [--fast] [--only area-or-id,...] [--json file] [--secret s]
import { parseArgs } from 'node:util';
import { writeFileSync } from 'node:fs';
import { Api } from './lib/client.mjs';
import { Scene } from './lib/scene.mjs';
import { AREAS, checks, finalChecks } from './lib/checks.mjs';

const { values: opt, positionals } = parseArgs({
  allowPositionals: true,
  options: { fast: { type: 'boolean' }, only: { type: 'string' }, json: { type: 'string' }, secret: { type: 'string' } },
});
const base = positionals[0] ?? process.env.BASE_URL ?? 'http://localhost:3000';
const api = new Api(base, { secret: opt.secret ?? process.env.WEBHOOK_SECRET });
const only = opt.only?.split(',');
const picked = checks.filter((c) => (!only || only.includes(c.area) || only.includes(c.id)) && !(opt.fast && c.slow));

const probe = await api.call('GET', '/docs');
if (probe.status === 0) { console.error(`Cannot reach ${base}: ${probe.text}`); process.exit(2); }

const results = [];
/** No check may hang the run. The longest honest one takes about 75 s. */
const deadline = () => new Promise((_, no) => { setTimeout(() => no(new Error('gave no result within 120 s')), 120_000).unref(); });
async function run(check) {
  const scene = new Scene(api);
  const t = Date.now();
  let result = 'PASS';
  let note = '';
  try { note = (await Promise.race([check.fn(scene), deadline()])) ?? ''; } catch (e) { result = check.level === 'must' ? 'FAIL' : 'WARN'; note = e.message; }
  await scene.close();
  results.push({ area: check.area, id: check.id, title: check.title, level: check.level, result, note, seconds: +((Date.now() - t) / 1000).toFixed(1) });
  console.log(`${result}  ${check.id.padEnd(18)} ${check.title}${note ? `\n      ${note}` : ''}`);
}

console.log(`Testing ${base}: ${picked.length} checks${opt.fast ? ' (slow ones skipped)' : ''}\n`);
// Slow checks mostly wait on real clocks, so they run side by side with the quick ones.
const slow = picked.filter((c) => c.slow).map(run);
for (const c of picked.filter((x) => !x.slow)) await run(c);
await Promise.all(slow);
for (const c of finalChecks) await run(c);

console.log('\nArea                              Max pts   Pass  Fail  Warn');
for (const [key, [name, points]] of Object.entries(AREAS)) {
  const mine = results.filter((r) => r.area === key);
  if (!mine.length) continue;
  const n = (x) => String(mine.filter((r) => r.result === x).length).padStart(6);
  console.log(`${name.padEnd(34)}${String(points).padStart(6)} ${n('PASS')}${n('FAIL')}${n('WARN')}`);
}
if (opt.json) writeFileSync(opt.json, JSON.stringify({ base, at: new Date().toISOString(), results }, null, 2));
const failed = results.filter((r) => r.result === 'FAIL').length;
console.log(`\n${failed ? `${failed} FAILED` : 'All required checks passed'}`);
process.exit(failed ? 1 : 0);
