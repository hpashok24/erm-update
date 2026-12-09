// Runs the action against the mock ERM the way a runner does (INPUT_* variables, GITHUB_OUTPUT file).
// Usage: node test/run-tests.js
'use strict';
const { execFile } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createMock } = require('./mock-erm');

const ACTION = path.join(__dirname, '..', 'dist', 'index.js');
let base;

function runAction(inputs) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'erm-action-'));
  const out = path.join(dir, 'out');
  const sum = path.join(dir, 'summary');
  fs.writeFileSync(out, '');
  const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, GITHUB_OUTPUT: out, GITHUB_STEP_SUMMARY: sum,
    GITHUB_REPOSITORY: 'acme/payments', GITHUB_RUN_ID: '42', GITHUB_SHA: '9f2c1ab0d', GITHUB_ACTOR: 'octocat', GITHUB_WORKFLOW: 'deploy' };
  const all = { erm_url: base, token: 'good-token', ...inputs };
  for (const [k, v] of Object.entries(all)) env[`INPUT_${k.toUpperCase()}`] = String(v);
  return new Promise((resolve) => {
    execFile(process.execPath, [ACTION], { env }, (err, stdout) => {
      const outputs = {};
      const text = fs.readFileSync(out, 'utf8');
      for (const m of text.matchAll(/^([\w-]+)<<(\S+)\n([\s\S]*?)\n\2$/gm)) outputs[m[1]] = m[3];
      resolve({ ok: !err, code: err ? err.code : 0, stdout, outputs, summary: fs.existsSync(sum) ? fs.readFileSync(sum, 'utf8') : '' });
    });
  });
}

const results = [];
async function tc(name, fn) {
  try { await fn(); results.push([name, true]); }
  catch (e) { results.push([name, false, e.message]); }
}
function expect(cond, msg) { if (!cond) throw new Error(msg); }

(async () => {
  const { server, db, state } = createMock();
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}/erm`;
  const inst = { system: 'Payments Gateway', instance: 'PAYGW SIT2' };

  await tc('TC-1.1 Update an existing instance', async () => {
    const r = await runAction({ ...inst, version: '2.4.0' });
    expect(r.ok, r.stdout);
    expect(r.outputs.changed === 'true' && r.outputs.created === 'false', JSON.stringify(r.outputs));
    expect(r.outputs['previous-version'] === '2.3.0', 'previous ' + r.outputs['previous-version']);
    expect(r.outputs['resource-id'] === 'ins-1', 'id ' + r.outputs['resource-id']);
    expect(db.instances[0].version === '2.4.0', 'not stored');
    expect(db.history.at(-1).notes.includes('acme/payments') && db.history.at(-1).notes.includes('9f2c1ab'), 'default notes: ' + db.history.at(-1).notes);
    expect(r.summary.includes('| Version | 2.4.0 |'), 'job summary');
  });
  await tc('TC-1.2 Same version again: succeeds, records nothing', async () => {
    const before = db.history.length;
    const r = await runAction({ ...inst, version: '2.4.0' });
    expect(r.ok, r.stdout);
    expect(r.outputs.changed === 'false', 'changed ' + r.outputs.changed);
    expect(r.stdout.includes('::warning::No update applied'), 'warning');
    expect(db.history.length === before, 'recorded a duplicate');
  });
  await tc('TC-1.3 System by code, erm_url with /api/ on the end', async () => {
    const r = await runAction({ ...inst, system: 'paygw', version: '2.4.1', erm_url: base + '/api/' });
    expect(r.ok, r.stdout);
    expect(r.outputs['previous-version'] === '2.4.0', r.outputs['previous-version']);
  });
  await tc('TC-2.1 Unknown instance without autocreate fails', async () => {
    const r = await runAction({ ...inst, instance: 'PAYGW UAT', version: '1.0.0' });
    expect(!r.ok && r.stdout.includes('was not found') && r.stdout.includes('autocreate'), r.stdout);
  });
  await tc('TC-2.2 Create an instance on an existing system (environment by code)', async () => {
    const r = await runAction({ ...inst, instance: 'PAYGW DEV', version: '2.5.0-rc1', autocreate: true,
      metadata: '{"Environment": "dev", "URL": "https://paygw.dev.example.internal"}' });
    expect(r.ok, r.stdout);
    expect(r.outputs.created === 'true' && r.outputs['previous-version'] === '', JSON.stringify(r.outputs));
    const rec = db.instances.find((i) => i.name === 'PAYGW DEV');
    expect(rec && rec.environmentIds[0] === 'env-2' && rec.version === '2.5.0-rc1', JSON.stringify(rec));
    expect(rec.tags.host === 'paygw.dev.example.internal', 'host tag');
  });
  await tc('TC-2.3 Create needs an Environment', async () => {
    const r = await runAction({ ...inst, instance: 'PAYGW PERF', version: '1.0.0', autocreate: true, metadata: '{}' });
    expect(!r.ok && r.stdout.includes('add "Environment"'), r.stdout);
  });
  await tc('TC-2.4 Unknown environment is named in the error', async () => {
    const r = await runAction({ ...inst, instance: 'PAYGW PERF', version: '1.0.0', autocreate: true, metadata: '{"Environment": "PERF9"}' });
    expect(!r.ok && r.stdout.includes('Environment "PERF9" was not found'), r.stdout);
  });
  await tc('TC-3.1 New system needs a Business Unit when there are several', async () => {
    const r = await runAction({ system: 'Card Vault', instance: 'VAULT SIT2', version: '1.0.0', autocreate: true, metadata: '{"Environment": "SIT2"}' });
    expect(!r.ok && r.stdout.includes('Business Unit') && r.stdout.includes('Payments, Retail'), r.stdout);
    expect(!db.systems.some((s) => s.name === 'Card Vault'), 'created a system anyway');
  });
  await tc('TC-3.2 Create system + instance with Resource ID, owner group and tags', async () => {
    const r = await runAction({ system: 'Card Vault', instance: 'VAULT SIT2', version: '1.0.0', autocreate: true,
      metadata: JSON.stringify({ Environment: 'SIT2 Payments', 'Business Unit': 'payments', Code: 'VAULT', Criticality: 'High',
        'Owner Groups': ['Platform Ops'], 'Resource ID': 'APM-12345', Tags: { costCentre: 'CC-4410' } }) });
    expect(r.ok, r.stdout);
    const sys = db.systems.find((s) => s.name === 'Card Vault');
    expect(sys && sys.businessUnitId === 'bu-1' && sys.code === 'VAULT' && sys.criticality === 'high', JSON.stringify(sys));
    expect(sys.tags.resourceId === 'APM-12345' && sys.tags.costCentre === 'CC-4410' && sys.ownerGroupIds[0] === 'grp-1', JSON.stringify(sys.tags));
    expect(r.outputs['system-id'] === sys.id, 'system-id output');
  });
  await tc('TC-4.1 Microservice: update an existing deployment', async () => {
    const r = await runAction({ ...inst, resourceType: 'MicroService', microservice: 'payment-orchestrator', version: '3.1.2' });
    expect(r.ok, r.stdout);
    expect(r.outputs['previous-version'] === '3.1.0' && r.outputs['resource-id'] === 'dep-1', JSON.stringify(r.outputs));
    expect(db.deployments[0].version === '3.1.2', 'not stored');
  });
  await tc('TC-4.2 Microservice: full cascade (system, instance, microservice, deployment)', async () => {
    const r = await runAction({ system: 'Loyalty', instance: 'LOYALTY DEV', resourceType: 'MicroService', microservice: 'points-api',
      version: '0.9.0', autocreate: true, metadata: '{"Environment": "DEV", "Business Unit": "Retail", "Technology": "Node.js 22", "Replicas": 2}' });
    expect(r.ok, r.stdout);
    const ms = db.microservices.find((m) => m.name === 'points-api');
    expect(ms && ms.technology === 'Node.js 22' && ms.repoUrl === 'https://github.com/acme/payments', JSON.stringify(ms));
    const dep = db.deployments.find((d) => d.microserviceId === ms.id);
    expect(dep && dep.replicas === 2 && dep.version === '0.9.0' && r.outputs.created === 'true', JSON.stringify(dep));
  });
  await tc('TC-4.3 Microservice not deployed in the instance, no autocreate: fails', async () => {
    const r = await runAction({ system: 'Payments Gateway', instance: 'PAYGW DEV', resourceType: 'MicroService', microservice: 'payment-orchestrator', version: '3.1.2' });
    expect(!r.ok && r.stdout.includes('Deployment of "payment-orchestrator"'), r.stdout);
  });
  await tc('TC-5.1 Parallel jobs creating instances on one new system all succeed', async () => {
    const legs = await Promise.all(['A', 'B', 'C'].map((x) => runAction({ system: 'Parallel Sys', instance: `PAR-${x} SIT2`, version: '1.0.0',
      autocreate: true, metadata: '{"Environment": "SIT2", "Business Unit": "Payments"}' })));
    legs.forEach((l, i) => expect(l.ok, `leg ${i}: ${l.stdout}`));
    expect(db.systems.filter((s) => s.name === 'Parallel Sys').length === 1, 'duplicate systems');
    expect(legs.some((l) => l.stdout.includes('created by another job')), 'race not exercised');
  });
  await tc('TC-6.1 Wrong token: clear 401 message', async () => {
    const r = await runAction({ ...inst, version: '9.9.9', token: 'nope' });
    expect(!r.ok && r.stdout.includes('401') && r.stdout.includes('expired or revoked'), r.stdout);
  });
  await tc('TC-6.2 Rate limited once: retries and succeeds', async () => {
    state.rateLimitOnce = true;
    const r = await runAction({ ...inst, version: '2.4.2' });
    expect(r.ok && r.stdout.includes('rate limit'), r.stdout);
  });
  for (const [name, inputs, text] of [
    ['TC-7.1 Invalid resourceType', { resourceType: 'Server' }, 'resourceType must be'],
    ['TC-7.2 MicroService without microservice', { resourceType: 'MicroService' }, 'microservice is required'],
    ['TC-7.3 Metadata that is not JSON', { metadata: '{Environment: SIT2}' }, 'not valid JSON'],
    ['TC-7.4 Owner Groups not a list', { metadata: '{"Owner Groups": "Ops"}' }, 'must be a list'],
    ['TC-7.5 autocreate that is not a boolean', { autocreate: 'yes' }, 'must be true or false'],
    ['TC-7.6 ftp:// URL', { erm_url: 'ftp://example.invalid/erm' }, 'must start with https://'],
    ['TC-7.7 Missing version', { version: '' }, 'Input "version" is required'],
  ]) {
    await tc(`${name}: rejected before any request`, async () => {
      const before = state.requests.length;
      const r = await runAction({ ...inst, version: '1.0.0', ...inputs });
      expect(!r.ok && r.stdout.includes(text), r.stdout);
      expect(state.requests.length === before, 'made a request');
    });
  }
  await tc('TC-8.1 Unreachable ERM: clear connection error', async () => {
    const r = await runAction({ ...inst, version: '1.0.0', erm_url: 'http://127.0.0.1:9/erm' });
    expect(!r.ok && r.stdout.includes('Could not reach ERM'), r.stdout);
  });

  server.close();
  let failed = 0;
  for (const [name, ok, msg] of results) {
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : `\n      ${String(msg).split('\n').slice(0, 6).join('\n      ')}`}`);
    if (!ok) failed++;
  }
  console.log(`\n${results.length - failed}/${results.length} passed`);
  process.exit(failed ? 1 : 0);
})();
