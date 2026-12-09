// Enov8 ERM - Deployment Version Update.
// Records the version deployed to an instance, or to a microservice in an instance, through the ERM REST API (/api/v1).
// No dependencies: Node 24's fetch, and the GitHub Actions runner's files for outputs and the job summary.
'use strict';
const fs = require('fs');

// ---------------------------------------------------------------- runner plumbing
function getInput(name, required = false) {
  const value = (process.env[`INPUT_${name.replace(/ /g, '_').toUpperCase()}`] || '').trim();
  if (required && !value) throw new Error(`Input "${name}" is required.`);
  return value;
}
function setOutput(name, value) {
  const file = process.env.GITHUB_OUTPUT;
  const text = String(value ?? '');
  if (!file) return console.log(`output ${name}=${text}`);
  const marker = `ERM_${Math.random().toString(36).slice(2)}`;
  fs.appendFileSync(file, `${name}<<${marker}\n${text}\n${marker}\n`);
}
function summary(markdown) {
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, markdown + '\n');
}
const log = (m) => console.log(m);
const warn = (m) => console.log(`::warning::${m}`);
const fail = (m) => { console.log(`::error::${m}`); process.exitCode = 1; };

// ---------------------------------------------------------------- inputs
function parseBool(name, raw, fallback = false) {
  if (raw === '' || raw === undefined) return fallback;
  const v = String(raw).trim().toLowerCase();
  if (v === 'true') return true;
  if (v === 'false') return false;
  throw new Error(`${name} must be true or false (got "${raw}").`);
}

function readInputs() {
  let url = getInput('erm_url', true).replace(/\/+$/, '').replace(/\/api(\/v1)?$/i, '');
  if (!/^https?:\/\//i.test(url)) throw new Error(`erm_url must start with https:// (got "${url}").`);
  if (/^http:\/\//i.test(url)) warn('erm_url uses http://: the token is sent unencrypted. Use https:// unless this is a trusted internal network.');

  const typeRaw = getInput('resourceType') || 'Instance';
  const type = { instance: 'Instance', 'environment instance': 'Instance', 'system instance': 'Instance', microservice: 'MicroService' }[typeRaw.toLowerCase()];
  if (!type) throw new Error(`resourceType must be Instance or MicroService (got "${typeRaw}").`);

  const microservice = getInput('microservice');
  if (type === 'MicroService' && !microservice) throw new Error('microservice is required when resourceType is MicroService.');

  let metadata = {};
  const metaRaw = getInput('metadata');
  if (metaRaw) {
    try { metadata = JSON.parse(metaRaw); } catch (e) { throw new Error(`metadata is not valid JSON: ${e.message}`); }
    if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) throw new Error('metadata must be a JSON object.');
  }
  for (const [k, v] of Object.entries(metadata)) if (typeof v === 'string') metadata[k] = v.trim();
  if (metadata['Owner Groups'] !== undefined && !Array.isArray(metadata['Owner Groups'])) {
    throw new Error('metadata "Owner Groups" must be a list of group names.');
  }
  if (metadata.Tags !== undefined && (typeof metadata.Tags !== 'object' || Array.isArray(metadata.Tags))) {
    throw new Error('metadata "Tags" must be an object.');
  }

  const repo = process.env.GITHUB_REPOSITORY;
  const run = repo && process.env.GITHUB_RUN_ID ? `${process.env.GITHUB_SERVER_URL || 'https://github.com'}/${repo}/actions/runs/${process.env.GITHUB_RUN_ID}` : '';
  const defaultNotes = repo
    ? `GitHub ${repo}${process.env.GITHUB_WORKFLOW ? ` (${process.env.GITHUB_WORKFLOW})` : ''}, commit ${(process.env.GITHUB_SHA || '').slice(0, 7)}, by ${process.env.GITHUB_ACTOR || 'unknown'}. ${run}`.trim()
    : 'Recorded by the Enov8 ERM GitHub Action';

  return {
    url,
    token: getInput('token', true),
    type,
    system: getInput('system', true),
    instance: getInput('instance', true),
    microservice,
    version: getInput('version', true),
    notes: getInput('notes') || defaultNotes,
    autocreate: parseBool('autocreate', getInput('autocreate')),
    insecure: parseBool('insecure_skip_tls_verify', getInput('insecure_skip_tls_verify')),
    metadata,
    repoUrl: repo ? `${process.env.GITHUB_SERVER_URL || 'https://github.com'}/${repo}` : undefined,
  };
}

// ---------------------------------------------------------------- API client
class ApiError extends Error {
  constructor(status, body, method, path) {
    const fields = body && body.fields ? ' ' + Object.entries(body.fields).map(([f, p]) => `${f}: ${p}`).join('; ') : '';
    const hint = {
      401: ' The token is missing, wrong, expired or revoked.',
      403: ' The token\'s role, or the record\'s owner groups, do not allow this.',
      404: ' Not found (or the module is switched off).',
    }[status] || '';
    super(`${method} ${path} answered ${status}: ${(body && body.message) || 'no message'}.${fields}${hint}`);
    this.status = status;
    this.body = body;
  }
}

function client(base, token) {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  return async function api(method, path, body) {
    for (let attempt = 1; ; attempt++) {
      let res;
      try {
        res = await fetch(base + '/api/v1' + path, {
          method,
          headers: { Authorization: `Bearer ${token}`, Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}) },
          body: body ? JSON.stringify(body) : undefined,
        });
      } catch (e) {
        const cause = e.cause ? ` (${e.cause.code || e.cause.message})` : '';
        throw new Error(`Could not reach ERM at ${base}: ${e.message}${cause}. Check erm_url, and that the runner can reach it.`);
      }
      if (res.status === 429 && attempt < 4) {
        const wait = Math.min(Number(res.headers.get('Retry-After')) || 2 ** attempt, 30);
        warn(`ERM rate limit; retrying in ${wait}s.`);
        await sleep(wait * 1000);
        continue;
      }
      const text = await res.text();
      let data = null;
      try { data = text ? JSON.parse(text) : null; } catch { data = { message: text.slice(0, 300) }; }
      if (!res.ok) throw new ApiError(res.status, data, method, path);
      return data;
    }
  };
}

const q = (params) => '?' + Object.entries(params).filter(([, v]) => v !== undefined && v !== '').map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('&');
const same = (a, b) => String(a ?? '').trim().toLowerCase() === String(b ?? '').trim().toLowerCase();
const asList = (data) => (Array.isArray(data) ? data : (data && (data.items || data.data)) || []);

// ---------------------------------------------------------------- lookups
async function findSystem(api, nameOrCode) {
  const list = asList(await api('GET', '/systems' + q({ q: nameOrCode, limit: 1000 })));
  return list.find((s) => same(s.name, nameOrCode)) || list.find((s) => same(s.code, nameOrCode));
}
async function findInstance(api, systemId, name) {
  const list = asList(await api('GET', '/instances' + q({ q: name, systemId, limit: 1000 })));
  return list.find((i) => same(i.name, name) && (!i.systemId || i.systemId === systemId));
}
async function findMicroservice(api, systemId, name) {
  const list = asList(await api('GET', '/microservices' + q({ q: name, systemId, limit: 1000 })));
  return list.find((m) => same(m.name, name) && (!m.systemId || m.systemId === systemId));
}
async function findDeployment(api, instanceId, microserviceId) {
  const list = asList(await api('GET', '/deployments' + q({ instanceId, microserviceId, limit: 1000 })));
  // Match on both ends: the same microservice is often deployed in several instances.
  return list.find((d) => (d.instanceId ?? d.instance?.id) === instanceId && (d.microserviceId ?? d.microservice?.id) === microserviceId);
}
async function byName(api, path, name, what, fields = ['name']) {
  const list = asList(await api('GET', path));
  const hit = list.find((x) => fields.some((f) => same(x[f], name)));
  if (!hit) {
    const names = list.slice(0, 20).map((x) => x.name).join(', ');
    throw new Error(`${what} "${name}" was not found in ERM.${names ? ` Known: ${names}${list.length > 20 ? ', …' : ''}.` : ''}`);
  }
  return hit;
}

// Create, and when a parallel job created the same record first (409), use theirs.
async function createOrReuse(api, path, body, refind, what) {
  try {
    const made = await api('POST', path, body);
    log(`✅ Created ${what} (${made.id})`);
    return { record: made, created: true };
  } catch (e) {
    if (e.status !== 409) throw e;
    const existing = await refind();
    if (!existing) throw e;
    log(`ℹ️ ${what} was created by another job at the same time; using it (${existing.id})`);
    return { record: existing, created: false };
  }
}

const versionOf = (r) => (r ? r.version ?? r.currentVersion ?? r.deployedVersion ?? '' : '');
async function previousVersion(api, kind, record) {
  if (versionOf(record)) return String(versionOf(record));
  if (kind !== 'instance') return '';
  try {
    const hist = asList(await api('GET', `/versions/instance/${record.id}/history${q({ limit: 1 })}`));
    return hist.length ? String(versionOf(hist[0]) || '') : '';
  } catch (e) {
    warn(`Could not read the previous version (${e.message}); carrying on.`);
    return '';
  }
}

// ---------------------------------------------------------------- creates
const tagsFrom = (meta, extra = {}) => ({ source: 'github-actions', ...extra, ...(meta.Tags || {}) });

async function createSystem(api, inp) {
  const m = inp.metadata;
  let bu;
  if (m['Business Unit']) {
    bu = await byName(api, '/lookups/business-units', m['Business Unit'], 'Business Unit');
  } else {
    const all = asList(await api('GET', '/lookups/business-units'));
    if (all.length !== 1) throw new Error(`System "${inp.system}" does not exist. To create it, add "Business Unit" to metadata (one of: ${all.map((b) => b.name).join(', ')}).`);
    bu = all[0];
  }
  const ownerGroupIds = await groupIds(api, m['Owner Groups']);
  const body = {
    name: inp.system,
    businessUnitId: bu.id,
    ...(m.Code ? { code: m.Code } : {}),
    ...(m.Criticality ? { criticality: String(m.Criticality).toLowerCase() } : {}),
    ...(m.Lifecycle ? { lifecycle: String(m.Lifecycle).toLowerCase() } : {}),
    ...(ownerGroupIds ? { ownerGroupIds } : {}),
    description: m.Description || 'Created by the Enov8 ERM GitHub Action',
    tags: tagsFrom(m, m['Resource ID'] ? { resourceId: String(m['Resource ID']) } : {}),
  };
  return createOrReuse(api, '/systems', body, () => findSystem(api, inp.system), `system "${inp.system}"`);
}

async function groupIds(api, names) {
  if (!names || !names.length) return undefined;
  const groups = asList(await api('GET', '/lookups/groups'));
  return names.map((n) => {
    const g = groups.find((x) => same(x.name, n));
    if (!g) throw new Error(`Owner group "${n}" was not found in ERM.`);
    return g.id;
  });
}

async function createInstance(api, inp, system) {
  const m = inp.metadata;
  if (!m.Environment) throw new Error(`Instance "${inp.instance}" does not exist. To create it, add "Environment" (its name or code) to metadata.`);
  const env = await byName(api, '/environments' + q({ q: m.Environment, limit: 1000 }), m.Environment, 'Environment', ['name', 'code']);
  const body = {
    systemId: system.id,
    name: inp.instance,
    environmentIds: [env.id],
    ...(m.URL ? { url: m.URL } : {}),
    tags: tagsFrom(m, m.URL ? { host: new URL(m.URL).hostname } : {}),
  };
  return createOrReuse(api, '/instances', body, () => findInstance(api, system.id, inp.instance), `instance "${inp.instance}" in ${env.name}`);
}

async function createMicroservice(api, inp, system) {
  const m = inp.metadata;
  const body = {
    systemId: system.id,
    name: inp.microservice,
    ...(m.Technology ? { technology: m.Technology } : {}),
    ...(m['Repo URL'] || inp.repoUrl ? { repoUrl: m['Repo URL'] || inp.repoUrl } : {}),
    ...(m.Criticality ? { criticality: String(m.Criticality).toLowerCase() } : {}),
    tags: tagsFrom(m),
  };
  return createOrReuse(api, '/microservices', body, () => findMicroservice(api, system.id, inp.microservice), `microservice "${inp.microservice}"`);
}

async function createDeployment(api, inp, instance, ms) {
  const m = inp.metadata;
  const body = {
    instanceId: instance.id,
    microserviceId: ms.id,
    ...(m.Replicas !== undefined ? { replicas: Number(m.Replicas) } : {}),
    ...(m.Image ? { image: m.Image } : {}),
  };
  return createOrReuse(api, '/deployments', body, () => findDeployment(api, instance.id, ms.id), `deployment of "${inp.microservice}" in "${inp.instance}"`);
}

// ---------------------------------------------------------------- main
async function run() {
  const inp = readInputs();
  if (inp.insecure) {
    process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
    warn('insecure_skip_tls_verify is on: TLS certificates are not checked. Use only for an on-prem ERM you control.');
  }
  const api = client(inp.url, inp.token);
  const notFound = (what) => new Error(`${what} was not found in ERM. Check the name, or set autocreate: true (with metadata) to create it.`);

  const me = await api('GET', '/auth/me');
  log(`🔐 Signed in to ${inp.url} as ${me?.user?.name || me?.user?.email || 'token'} (${me?.role?.key || 'unknown role'})`);

  // System
  let system = await findSystem(api, inp.system);
  if (!system) {
    if (!inp.autocreate) throw notFound(`System "${inp.system}"`);
    system = (await createSystem(api, inp)).record;
  }
  log(`📦 System: ${system.name} (${system.id})`);

  // Instance
  let instance = await findInstance(api, system.id, inp.instance);
  let instanceCreated = false;
  if (!instance) {
    if (!inp.autocreate) throw notFound(`Instance "${inp.instance}" of system "${system.name}"`);
    ({ record: instance, created: instanceCreated } = await createInstance(api, inp, system));
  }
  log(`🖥️  Instance: ${instance.name} (${instance.id})`);

  // Microservice and its deployment in the instance
  let target = instance;
  let created = instanceCreated;
  let previous = instanceCreated ? '' : await previousVersion(api, 'instance', instance);
  if (inp.type === 'MicroService') {
    let ms = await findMicroservice(api, system.id, inp.microservice);
    if (!ms) {
      if (!inp.autocreate) throw notFound(`Microservice "${inp.microservice}" of system "${system.name}"`);
      ms = (await createMicroservice(api, inp, system)).record;
    }
    let dep = await findDeployment(api, instance.id, ms.id);
    let depCreated = false;
    if (!dep) {
      if (!inp.autocreate) throw notFound(`Deployment of "${ms.name}" in instance "${instance.name}"`);
      ({ record: dep, created: depCreated } = await createDeployment(api, inp, instance, ms));
    }
    log(`🧩 Microservice: ${ms.name} in ${instance.name} (deployment ${dep.id})`);
    target = dep;
    created = depCreated;
    previous = depCreated ? '' : await previousVersion(api, 'deployment', dep);
  }

  // Record the version
  let result = null;
  const changed = previous !== inp.version;
  if (!changed) {
    warn(`No update applied: ${inp.type === 'MicroService' ? inp.microservice : instance.name} already holds version ${inp.version}.`);
  } else {
    const body = {
      system: system.name,
      instance: instance.name,
      ...(inp.type === 'MicroService' ? { microservice: inp.microservice } : {}),
      version: inp.version,
      notes: inp.notes,
    };
    log(`📡 POST ${inp.url}/api/v1/versions/record`);
    log(`📦 Payload ${JSON.stringify(body)}`);
    result = await api('POST', '/versions/record', body);
    log(`📨 Response ${JSON.stringify(result)}`);
    log(`✅ Recorded version ${inp.version}${previous ? ` (was ${previous})` : ''}`);
  }

  setOutput('created', created);
  setOutput('changed', changed);
  setOutput('resource-id', target.id);
  setOutput('instance-id', instance.id);
  setOutput('system-id', system.id);
  setOutput('previous-version', previous);
  setOutput('result', JSON.stringify(result ?? {}));

  const what = inp.type === 'MicroService' ? `${inp.microservice} in ${instance.name}` : instance.name;
  summary(
    `### Enov8 ERM version update\n\n| | |\n|---|---|\n| System | ${system.name} |\n| ${inp.type === 'MicroService' ? 'Microservice' : 'Instance'} | ${what} |\n` +
      `| Version | ${inp.version} |\n| Previous | ${previous || '–'} |\n| Outcome | ${created ? 'created' : changed ? 'updated' : 'already up to date'} |\n`,
  );
}

if (require.main === module) {
  run().catch((e) => fail(e.message));
}
module.exports = { run, readInputs };
