// In-memory stand-in for the ERM /api/v1 endpoints the action uses. For local tests only.
'use strict';
const http = require('http');

function createMock({ token = 'good-token' } = {}) {
  let n = 100; // above the seeded ids
  const id = (p) => `${p}-${++n}`;
  const db = {
    businessUnits: [{ id: 'bu-1', name: 'Payments' }, { id: 'bu-2', name: 'Retail' }],
    groups: [{ id: 'grp-1', name: 'Platform Ops' }],
    environments: [{ id: 'env-1', name: 'SIT2 Payments', code: 'SIT2' }, { id: 'env-2', name: 'DEV', code: 'DEV' }],
    systems: [{ id: 'sys-1', name: 'Payments Gateway', code: 'PAYGW', businessUnitId: 'bu-1', tags: {} }],
    instances: [{ id: 'ins-1', systemId: 'sys-1', name: 'PAYGW SIT2', environmentIds: ['env-1'], version: '2.3.0', tags: {} }],
    microservices: [{ id: 'ms-1', systemId: 'sys-1', name: 'payment-orchestrator' }],
    deployments: [{ id: 'dep-1', instanceId: 'ins-1', microserviceId: 'ms-1', version: '3.1.0' }],
    history: [],
  };
  const state = { requests: [], rateLimitOnce: false };
  const like = (v, s) => !s || String(v ?? '').toLowerCase().includes(String(s).toLowerCase());
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    const p = url.pathname;
    const qs = Object.fromEntries(url.searchParams);
    let body = '';
    for await (const c of req) body += c;
    const data = body ? JSON.parse(body) : {};
    state.requests.push(`${req.method} ${p}`);
    const send = (code, obj, headers = {}) => { res.writeHead(code, { 'Content-Type': 'application/json', ...headers }); res.end(JSON.stringify(obj)); };
    const bad = (fields) => send(400, { message: 'Invalid request', fields });

    if (req.headers.authorization !== `Bearer ${token}`) return send(401, { message: 'Not signed in' });
    if (state.rateLimitOnce) { state.rateLimitOnce = false; return send(429, { message: 'Too many requests' }, { 'Retry-After': '1' }); }
    if (!p.startsWith('/erm/api/v1/')) return send(404, { message: 'Not found' });
    const r = p.slice('/erm/api/v1'.length);

    if (req.method === 'GET' && r === '/auth/me') return send(200, { user: { id: 'u-1', name: 'svc-github' }, role: { key: 'environment_manager' } });
    if (req.method === 'GET' && r === '/lookups/business-units') return send(200, db.businessUnits);
    if (req.method === 'GET' && r === '/lookups/groups') return send(200, db.groups);
    if (req.method === 'GET' && r === '/environments') return send(200, db.environments.filter((e) => like(e.name, qs.q) || like(e.code, qs.q)));

    if (req.method === 'GET' && r === '/systems') return send(200, db.systems.filter((s) => like(s.name, qs.q) || like(s.code, qs.q)));
    if (req.method === 'POST' && r === '/systems') {
      if (!data.businessUnitId) return bad({ businessUnitId: 'required' });
      await sleep(80); // widen the race window for the parallel test
      if (db.systems.some((s) => s.name.toLowerCase() === data.name.toLowerCase())) return send(409, { message: 'A system with this name already exists' });
      const rec = { id: id('sys'), tags: {}, ...data };
      db.systems.push(rec);
      return send(201, rec);
    }
    if (req.method === 'GET' && r === '/instances') return send(200, db.instances.filter((i) => like(i.name, qs.q) && (!qs.systemId || i.systemId === qs.systemId)));
    if (req.method === 'POST' && r === '/instances') {
      if (!data.systemId) return bad({ systemId: 'required' });
      await sleep(30);
      if (db.instances.some((i) => i.systemId === data.systemId && i.name.toLowerCase() === data.name.toLowerCase())) return send(409, { message: 'Instance name already used in this system' });
      const rec = { id: id('ins'), ...data };
      db.instances.push(rec);
      return send(201, rec);
    }
    if (req.method === 'GET' && r === '/microservices') return send(200, db.microservices.filter((m) => like(m.name, qs.q) && (!qs.systemId || m.systemId === qs.systemId)));
    if (req.method === 'POST' && r === '/microservices') { const rec = { id: id('ms'), ...data }; db.microservices.push(rec); return send(201, rec); }
    if (req.method === 'GET' && r === '/deployments') return send(200, db.deployments.filter((d) => (!qs.instanceId || d.instanceId === qs.instanceId) && (!qs.microserviceId || d.microserviceId === qs.microserviceId)));
    if (req.method === 'POST' && r === '/deployments') { const rec = { id: id('dep'), ...data }; db.deployments.push(rec); return send(201, rec); }

    let m = r.match(/^\/versions\/instance\/([^/]+)\/history$/);
    if (req.method === 'GET' && m) return send(200, db.history.filter((h) => h.instanceId === m[1]).reverse().slice(0, Number(qs.limit || 50)));

    if (req.method === 'POST' && r === '/versions/record') {
      if (!data.version) return bad({ version: 'required' });
      const sys = db.systems.find((s) => s.name === data.system);
      const ins = sys && db.instances.find((i) => i.systemId === sys.id && i.name === data.instance);
      if (!ins) return send(404, { message: 'Instance not found' });
      if (data.microservice) {
        const ms = db.microservices.find((x) => x.systemId === sys.id && x.name === data.microservice);
        const dep = ms && db.deployments.find((d) => d.instanceId === ins.id && d.microserviceId === ms.id);
        if (!dep) return send(404, { message: 'Microservice is not deployed in that instance' });
        dep.version = data.version;
        return send(201, { kind: 'deployment', id: dep.id, version: data.version, notes: data.notes });
      }
      ins.version = data.version;
      db.history.push({ instanceId: ins.id, version: data.version, notes: data.notes });
      return send(201, { kind: 'instance', id: ins.id, version: data.version, notes: data.notes });
    }
    send(404, { message: `No route ${req.method} ${r}` });
  });
  return { server, db, state };
}

module.exports = { createMock };
