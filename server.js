// Node 18+. Env: GITHUB_CLIENT_ID, GITHUB_CLIENT_SECRET, RENDER_API_KEY
// Only this GitHub account may deploy
const OWNER = 'marjeyaakter8-debug';
const http = require('http'), fs = require('fs');
const { RENDER_API_KEY, PORT = 3000 } = process.env;
const MAX = 50 * 1024 * 1024;

async function api(url, token, body, method) {
  const r = await fetch(url, {
    method: method || (body ? 'POST' : 'GET'),
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json', Accept: 'application/json', 'User-Agent': 'mx-hosting' },
    body: body && JSON.stringify(body)
  });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(Error(d.message || 'Request failed ' + r.status), { status: r.status });
  return d;
}
const render = (path, key, body) => api('https://api.render.com/v1/' + path, key, body);

async function deploy({ slug, files, token, build = '', publish = '.', env = '', auto = 'no', logo }) {
  if (!token) throw Error('Connect GitHub first');
  if ((await api('https://api.github.com/user', token)).login !== OWNER) throw Error('This GitHub account is not allowed to deploy');
  const key = RENDER_API_KEY, target = OWNER + '/mx-sites', auth = token;
  if (!key) throw Error('Server is missing RENDER_API_KEY');
  // Create the storage repo on the first deploy
  await api('https://api.github.com/repos/' + target, auth).catch(e => {
    if (e.status !== 404) throw e;
    return api('https://api.github.com/user/repos', auth, { name: 'mx-sites', auto_init: true });
  });
  const gh = (path, body, method) => api(`https://api.github.com/repos/${target}/${path}`, auth, body, method);
  if (!/^[a-z0-9-]{3,32}$/.test(slug) || !Array.isArray(files) || !files.length || files.length > 501) throw Error('Invalid request');
  if (publish.startsWith('/') || publish.split('/').includes('..')) throw Error('Invalid publish directory');
  const envVars = env.split('\n').map(l => l.trim()).filter(Boolean).map(l => {
    const i = l.indexOf('=');
    if (i < 1) throw Error('Environment variables must be KEY=value');
    return { key: l.slice(0, i).trim(), value: l.slice(i + 1) };
  });
  const autoDeploy = auto === 'yes' ? 'yes' : 'no', rootDir = 'sites/' + slug;
  let size = 0;
  for (const f of files) {
    if (typeof f.path !== 'string' || typeof f.data !== 'string' || f.path.includes('\\') || f.path.split('/').some(p => !p || p === '.' || p === '..' || p === '.git')) throw Error('Invalid file path');
    size += Buffer.byteLength(f.data, 'base64');
  }
  if (size > MAX * 1.01) throw Error('Files are larger than 50 MB');
  const index = files.find(f => f.path === 'index.html');
  if (!index) throw Error('index.html is missing');
  if (/^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+\/=]+$/.test(logo))
    index.data = Buffer.concat([Buffer.from(index.data, 'base64'), Buffer.from(`\n<link rel="icon" href="${logo}">`)]).toString('base64');

  const branch = (await api('https://api.github.com/repos/' + target, auth)).default_branch;
  const found = await render(`services?name=${slug}&limit=20`, key);
  const mine = found.map(x => x.service).find(s => s.name === slug && s.type === 'static_site' && (s.rootDir === rootDir || s.serviceDetails.publishPath === rootDir));
  const taken = await gh(`contents/sites/${slug}?ref=${branch}`).then(() => true, e => { if (e.status === 404) return false; throw e; });
  if (taken && !mine) throw Error('This link name is already taken');

  const tree = [];
  for (const f of files) {
    const blob = await gh('git/blobs', { content: f.data, encoding: 'base64' });
    tree.push({ path: `sites/${slug}/${f.path}`, mode: '100644', type: 'blob', sha: blob.sha });
  }
  const head = (await gh('git/ref/heads/' + branch)).object.sha;
  const base = (await gh('git/commits/' + head)).tree.sha;
  const t = await gh('git/trees', { base_tree: base, tree });
  const commit = await gh('git/commits', { message: 'Deploy ' + slug, tree: t.sha, parents: [head] });
  await gh('git/refs/heads/' + branch, { sha: commit.sha }, 'PATCH');

  const settings = { branch, autoDeploy, rootDir, serviceDetails: { buildCommand: build, publishPath: publish } };
  if (mine) {
    await api('https://api.render.com/v1/services/' + mine.id, key, settings, 'PATCH');
    if (envVars.length) await api(`https://api.render.com/v1/services/${mine.id}/env-vars`, key, envVars, 'PUT');
    await render(`services/${mine.id}/deploys`, key, {});
    return mine.serviceDetails.url;
  }
  const ownerId = (await render('owners', key))[0].owner.id;
  const made = await render('services', key, {
    type: 'static_site', name: slug, ownerId, envVars,
    repo: 'https://github.com/' + target, ...settings
  });
  return made.service.serviceDetails.url;
}

const cookie = (name, value, age) => `${name}=${value}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${age}`;
const read = (req, name) => (req.headers.cookie || '').match(new RegExp('(?:^|; )' + name + '=([^;]*)'))?.[1];
const go = (res, to, cookies) => { res.writeHead(302, { Location: to, 'Set-Cookie': cookies }); res.end(); };

async function auth(req, res) {
  const url = new URL(req.url, 'http://x'), { GITHUB_CLIENT_ID: id, GITHUB_CLIENT_SECRET: secret } = process.env;
  if (url.pathname === '/login') {
    const state = require('crypto').randomUUID();
    return go(res, `https://github.com/login/oauth/authorize?client_id=${id}&scope=public_repo&state=${state}`, [cookie('state', state, 600)]);
  }
  if (url.pathname === '/logout') return go(res, '/', [cookie('gh', '', 0)]);
  if (url.pathname === '/callback') {
    if (!url.searchParams.get('state') || url.searchParams.get('state') !== read(req, 'state')) return go(res, '/', []);
    const d = await api('https://github.com/login/oauth/access_token', '', { client_id: id, client_secret: secret, code: url.searchParams.get('code') });
    return go(res, '/', d.access_token ? [cookie('gh', d.access_token, 2592000), cookie('state', '', 0)] : []);
  }
  const token = read(req, 'gh');
  if (!token) { res.writeHead(401); return res.end(); }
  const list = await api('https://api.github.com/user/repos?per_page=100&sort=updated', token);
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(list.filter(r => !r.private && r.permissions.push).map(r => r.full_name)));
}

http.createServer((req, res) => {
  if (req.method === 'GET' && /^\/(login|logout|callback|repos)(\?|$)/.test(req.url))
    return auth(req, res).catch(() => { res.writeHead(502); res.end('GitHub connection failed'); });
  const send = (code, text, type = 'text/plain') => { res.writeHead(code, { 'Content-Type': type + '; charset=utf-8' }); res.end(text); };
  if (req.method === 'GET' && req.url === '/') return send(200, fs.readFileSync(__dirname + '/index.html'), 'text/html');
  if (req.method !== 'POST' || req.url !== '/deploy') return send(404, 'Not found');
  const chunks = []; let n = 0;
  req.on('data', c => { n += c.length; if (n > MAX * 1.45) { send(413, 'Upload is too large'); req.destroy(); } else chunks.push(c); });
  req.on('end', async () => {
    if (res.writableEnded) return;
    try { send(200, await deploy({ ...JSON.parse(Buffer.concat(chunks)), token: read(req, 'gh') })); }
    catch (e) { send(400, e.message); }
  });
}).listen(PORT);
