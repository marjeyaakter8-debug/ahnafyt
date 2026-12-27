// Node 18+. Env: SITE_PASSWORD, GITHUB_TOKEN (classic, public_repo scope), RENDER_API_KEY
const http = require('http'), fs = require('fs');
const { RENDER_API_KEY, GITHUB_TOKEN, SITE_PASSWORD, PORT = 3000 } = process.env;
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

async function deploy({ slug, files, build = '', publish = '.', env = '', auto = 'no', logo, lang = 'static', start = '' }) {
  const web = lang !== 'static', type = web ? 'web_service' : 'static_site';
  if (!['static', 'node', 'python'].includes(lang) || (web && (!build || !start))) throw Error('Build and Start commands are required');
  const key = RENDER_API_KEY, auth = GITHUB_TOKEN;
  if (!key || !auth) throw Error('Server is missing RENDER_API_KEY or GITHUB_TOKEN');
  const target = (await api('https://api.github.com/user', auth)).login + '/mx-sites';
  const gh = (path, body, method) => api(`https://api.github.com/repos/${target}/${path}`, auth, body, method);
  // Create the storage repo on the first deploy
  await api('https://api.github.com/repos/' + target, auth).catch(e => {
    if (e.status !== 404) throw e;
    return api('https://api.github.com/user/repos', auth, { name: 'mx-sites', auto_init: true });
  });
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
  if (!web && !index) throw Error('index.html is missing');
  if (index && /^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+\/=]+$/.test(logo))
    index.data = Buffer.concat([Buffer.from(index.data, 'base64'), Buffer.from(`\n<link rel="icon" href="${logo}">`)]).toString('base64');

  const branch = (await api('https://api.github.com/repos/' + target, auth)).default_branch;
  const found = await render(`services?name=${slug}&limit=20`, key);
  const mine = found.map(x => x.service).find(s => s.name === slug && s.type === type && (s.rootDir === rootDir || s.serviceDetails.publishPath === rootDir));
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

  const commands = { buildCommand: build, startCommand: start };
  const settings = { branch, autoDeploy, rootDir, serviceDetails: web ? { envSpecificDetails: commands } : { buildCommand: build, publishPath: publish } };
  const fresh = web ? { runtime: lang, plan: 'free', region: 'singapore', envSpecificDetails: commands } : settings.serviceDetails;
  if (mine) {
    await api('https://api.render.com/v1/services/' + mine.id, key, settings, 'PATCH');
    if (envVars.length) await api(`https://api.render.com/v1/services/${mine.id}/env-vars`, key, envVars, 'PUT');
    await render(`services/${mine.id}/deploys`, key, {});
    return mine.serviceDetails.url;
  }
  const ownerId = (await render('owners', key))[0].owner.id;
  const made = await render('services', key, {
    type, name: slug, ownerId, envVars,
    repo: 'https://github.com/' + target, ...settings, serviceDetails: fresh
  });
  return made.service.serviceDetails.url;
}

http.createServer((req, res) => {
  // The browser asks for SITE_PASSWORD (any username)
  const given = Buffer.from((req.headers.authorization || '').slice(6), 'base64').toString();
  if (!SITE_PASSWORD || given.slice(given.indexOf(':') + 1) !== SITE_PASSWORD) {
    res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="AHNAF YT"' });
    return res.end('Password required');
  }
  const send = (code, text, type = 'text/plain') => { res.writeHead(code, { 'Content-Type': type + '; charset=utf-8' }); res.end(text); };
  if (req.method === 'GET' && req.url === '/') return send(200, fs.readFileSync(__dirname + '/index.html'), 'text/html');
  if (req.method !== 'POST' || req.url !== '/deploy' || req.headers['content-type'] !== 'application/json') return send(404, 'Not found');
  const chunks = []; let n = 0;
  req.on('data', c => { n += c.length; if (n > MAX * 1.45) { send(413, 'Upload is too large'); req.destroy(); } else chunks.push(c); });
  req.on('end', async () => {
    if (res.writableEnded) return;
    try { send(200, await deploy(JSON.parse(Buffer.concat(chunks)))); }
    catch (e) { send(400, e.message); }
  });
}).listen(PORT);
