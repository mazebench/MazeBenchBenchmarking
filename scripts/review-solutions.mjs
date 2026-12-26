import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { lstat, mkdtemp, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { extname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { isTrustedLocalRequest } from '../benchmarking/v1/http-security.mjs';

const root = resolve(import.meta.dirname, '..');
const world = 'level-data/v2/main-world';
const wasm = 'apps/web/public/physics/voxel_physics.wasm';
const home = '/replays/v1/review/';
const usage = 'node scripts/review-solutions.mjs [--guide] [--paths FILE] [--revision HEX | --world DIR --wasm FILE] [--canonical-revision HEX (--canonical FILE | --canonical-data FILE) [--audit-canonical | --checks FILE --clips FILE]] [--check-saved] [--port 8081] [--save FILE] (--data FILE | SOLUTION...)';
const types = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.mjs': 'text/javascript', '.js': 'text/javascript', '.json': 'application/json',
  '.wasm': 'application/wasm', '.glb': 'model/gltf-binary', '.woff': 'font/woff', '.svg': 'image/svg+xml'
};

// Keep the movie player's browser dependencies separate from server code,
// reports, benchmark storage and the rest of the checkout.
const modules = (dir, names) => names.split(/\s+/).map(name => '/' + dir + '/' + name + '.mjs');
const publicFiles = new Set([
  '/favicon.svg', '/replays/v1/styles.css', '/render/portal-spiral.mjs', '/render/v1/visual-effects.css',
  '/render/v1/cutaway-controls.css', '/ui/ascii-font.css', '/ui/fonts/mazebench-ascii.woff',
  '/ui/fonts/mazebench-ascii-coptic.woff', '/apps/web/public/mazebench-runtime/joined-voxel-surface.mjs',
  '/render/vendor/three.core.min.js', '/render/vendor/three.module.min.js',
  '/render/vendor/examples/jsm/loaders/GLTFLoader.js', '/render/vendor/examples/jsm/utils/BufferGeometryUtils.js',
  '/render/vendor/examples/jsm/utils/SkeletonUtils.js',
  ...modules('engine/current', 'engine adapter build-info'),
  ...modules('play/current', 'connected-world-session presentation-identity room-portals'),
  ...modules('solutions/v1', 'full-solution import-replay model'),
  ...modules('replays/v1', 'ascii gem-state import import-cache markers movie progress scene-cache timeline-pool view worker'),
  ...modules('animations/v1', 'gems player-scene player scene solid-fade timeline truncate-caps'),
  ...modules('render-ascii/v1', 'ascii-renderer ascii-scene glyph-contract'),
  ...modules('render-ascii/v2', 'ascii-renderer ascii-scene glyph-contract'),
  ...modules('render/v1', 'asset-renderers camera-controls camera-transitions cell-objects-v2 cutaway-controls ' +
    'cutaway-geometry cutaway fuzzy-overlay generic-labels piece-definitions placement-preview-v2 polycube-mesh ' +
    'room-context special-piece-renderers three-renderer voxel-scene-v2 voxel-world-v2 world-renderer'),
  ...modules('ui', 'asset-renderers background-truncation browser-world flyover-controls flyover-renderer ' +
    'joined-maze-renderer joined-voxel-mesh joined-voxel-surface model-sections model-truncate-caps numbered-face-visibility ' +
    'numbered-maze-renderer orange-wall-contacts play-world-context play-world-renderer prepared-world-surfaces ' +
    'room-border-edges room-lighting static-room-batches thick-edges truncate-controls voxel-scene world-context-renderer ' +
    'world-surface-buffers world-surface-worker')
]);

function publicAsset(path) {
  return publicFiles.has(path) || /^\/replays\/v1\/review\/(?:(?:index|guide)\.html|[\w-]+\.(?:m?js|css))$/.test(path) ||
    /^\/render\/v1\/assets_3d\/[\w-]+\.glb$/.test(path);
}

function extractRevision(revision, directory) {
  if (!/^[a-f\d]{7,40}$/i.test(revision)) throw new Error('Expected a hexadecimal Git revision.');
  const archive = execFileSync('git', ['archive', '--format=tar', revision + '^{commit}', '--', world, wasm],
    { cwd: root, maxBuffer: 32 * 1024 * 1024 });
  execFileSync('tar', ['-xf', '-'], { cwd: directory, input: archive });
}

async function regularFile(file) {
  if (!(await lstat(file)).isFile()) throw new Error('Expected a regular review asset.');
  return readFile(file);
}

// Publish a complete private report even when replacing an older cache.
async function saveReport(file, bytes) {
  const temporary = file + '.' + randomUUID() + '.tmp';
  try {
    await writeFile(temporary, bytes, { mode: 0o600, flag: 'wx' });
    await rename(temporary, file);
  } finally {
    await rm(temporary, { force: true });
  }
}

// Freeze the exact inputs served to the browser. Editing the live world after
// startup must not change a replay, and extracted files need not outlive setup.
async function snapshot(options, files) {
  const scratch = options.revision && await mkdtemp(join(tmpdir(), 'mazebench-review-'));
  try {
    if (scratch) extractRevision(options.revision, scratch);
    const worldDirectory = options.world || join(scratch || root, world);
    if (scratch && !(await lstat(worldDirectory)).isDirectory()) throw new Error('Expected a world directory.');
    const wasmPath = options.wasm ? await realpath(options.wasm) : join(scratch || root, wasm);
    const binary = await regularFile(wasmPath);
    const wasmSha256 = createHash('sha256').update(binary).digest('hex');
    const assets = new Map([['/review-engine.wasm', binary], ['/engine/current/voxel_physics.wasm', binary]]);
    if (options.revision || options.wasm) {
      assets.set('/engine/current/build-info.mjs', Buffer.from(
        'export const ENGINE_SOURCE_REPOSITORY=null, ENGINE_SOURCE_TREE=null, ENGINE_SOURCE_COMMIT=' +
        JSON.stringify(options.revision || null) + ', ENGINE_WASM_SHA256=' + JSON.stringify(wasmSha256) + ';'));
    }
    const digest = createHash('sha256');
    async function addRoom(name) {
      if (!/^[\w-]+\.json$/.test(name)) throw new Error('Invalid review room filename.');
      const bytes = await regularFile(join(worldDirectory, name));
      digest.update(name).update('\0').update(bytes).update('\0');
      assets.set('/' + world + '/' + name, bytes);
      return bytes;
    }
    const manifest = JSON.parse(await addRoom('world.json'));
    for (const name of Object.keys(manifest.rooms)) await addRoom(name);
    const worldSha256 = digest.digest('hex');
    if (options.paths) {
      const paths = JSON.parse(await regularFile(options.paths));
      if (paths.format !== 'mazebench-room-paths-v1' || !paths.rooms ||
          paths.worldSha256 !== worldSha256 || paths.wasmSha256 !== wasmSha256) {
        throw new Error('Room paths need the same world and engine as the walkthrough.');
      }
      assets.set('/room-paths.json', Buffer.from(JSON.stringify(paths)));
    }
    let report;
    if (options.data) report = JSON.parse(await readFile(options.data, 'utf8'));
    else {
      const { buildReview } = await import('./solution-review-data.mjs');
      report = await buildReview({ worldDirectory, wasmPath, files });
    }
    if ((report.worldSha256 && report.worldSha256 !== worldSha256) ||
        (report.wasmSha256 && report.wasmSha256 !== wasmSha256)) {
      throw new Error('Review inputs changed. Select the matching --revision or --world and --wasm.');
    }
    if (options.save) {
      const destination = resolve(options.save);
      if (destination === resolve(wasmPath) ||
          ['world.json', ...Object.keys(manifest.rooms)].some(name => destination === resolve(worldDirectory, name))) {
        throw new Error('Choose a --save file separate from the world and physics.');
      }
    }
    assets.set('/review.json', Buffer.from(JSON.stringify(report)));
    return assets;
  } finally {
    if (scratch) await rm(scratch, { recursive: true, force: true });
  }
}

// Historical moves require the physics binary and room layouts they were
// recorded on. Share unchanged rooms and never overwrite the live snapshot.
async function attachCanonical(assets, values) {
  const reference = await snapshot({ revision: values['canonical-revision'], data: values['canonical-data'] },
    values.canonical ? [values.canonical] : []);
  const prefix = '/' + world + '/';
  const manifest = prefix + 'world.json';
  if (!reference.get(manifest).equals(assets.get(manifest))) {
    throw new Error('A cross-version comparison needs the same room grid and block definitions.');
  }
  const original = JSON.parse(reference.get('/review.json'));
  const current = JSON.parse(assets.get('/review.json'));
  if (original.format !== 'mazebench-solution-review-v1' || !original.runs?.length ||
      !original.wasmSha256 || !original.worldSha256 || !current.runs?.length) {
    throw new Error('Expected a versioned canonical recording and at least one comparison recording.');
  }
  const rooms = {};
  for (const name of Object.keys(JSON.parse(assets.get(manifest)).rooms)) {
    const bytes = reference.get(prefix + name);
    if (!bytes.equals(assets.get(prefix + name))) rooms[name] = JSON.parse(bytes);
  }
  assets.set('/canonical.wasm', reference.get('/review-engine.wasm'));
  assets.set('/canonical.json', Buffer.from(JSON.stringify({
    revision: values['canonical-revision'], rooms, run: original.runs[0],
    worldSha256: original.worldSha256, wasmSha256: original.wasmSha256
  })));
  if (values.checks) {
    const checks = JSON.parse(await readFile(values.checks, 'utf8'));
    const bytes = await readFile(values.clips);
    if (createHash('sha256').update(bytes).digest('hex') !== checks.clipsSha256) {
      throw new Error('Retest clips do not match the checks file.');
    }
    current.checks = { ...checks, clips: JSON.parse(bytes) };
  } else if (values['audit-canonical']) {
    const { compareCanonicalVisits } = await import('./audit-canonical-visits.mjs');
    const old = await replayInputs(reference), next = await replayInputs(assets);
    current.checks = await compareCanonicalVisits({
      review: original, historicalWorld: old.world, historicalWasm: old.wasm,
      currentWorld: next.world, currentWasm: next.wasm, includeClips: true, onProgress: console.log
    });
  }
  if (current.checks) validateChecks(current.checks, original, current);
  assets.set('/review.json', Buffer.from(JSON.stringify(current)));
  return reference;
}

export function validateChecks(checks, original, current) {
  const same = (info, source) => info && info.worldSha256 === source.worldSha256 &&
    info.wasmSha256 === source.wasmSha256;
  if (checks.format !== 'mazebench-canonical-visit-audit-v1' || checks.onlyRoom ||
      !same(checks.historical, original) || !same(checks.current, current) ||
      checks.historical.inputSha256 !== original.runs[0].sha256 ||
      (checks.current.inputSha256 && checks.current.inputSha256 !== current.runs[0].sha256)) {
    throw new Error('Retest inputs do not match the selected recordings, worlds and engines.');
  }
}

// Decode only the immutable assets collected at startup. A later editor
// save can affect the test target but must never change its source movie.
async function replayInputs(assets) {
  const { loadAuditWorld } = await import('./audit-room-routes.mjs');
  return {
    review: JSON.parse(assets.get('/review.json')),
    world: await loadAuditWorld('/' + world, file => assets.get(file)),
    wasm: assets.get('/review-engine.wasm')
  };
}

async function savedChecker(assets, reference) {
  const { compareCanonicalVisits } = await import('./audit-canonical-visits.mjs');
  const { loadAuditWorld } = await import('./audit-room-routes.mjs');
  const right = await replayInputs(assets);
  const left = reference ? await replayInputs(reference) : right;
  let busy = false;
  return async (room, run, response) => {
    const index = reference ? run - 1 : run;
    if (!run || !right.review.runs[index] || !Object.hasOwn(left.review.runs[0].rooms, room)) {
      return response.writeHead(404).end();
    }
    if (busy) return response.writeHead(409).end('Another room is being checked. Try again shortly.');
    busy = true;
    try {
      const currentWorld = await loadAuditWorld(join(root, world), regularFile);
      const currentWasm = await regularFile(join(root, wasm));
      const test = async (source, runIndex, target, options) => {
        const report = await compareCanonicalVisits({
          review: source.review, runIndex, historicalWorld: source.world, historicalWasm: source.wasm,
          currentWorld, currentWasm: target, onlyRoom: room, ...options
        });
        return { sha256: report.historical.inputSha256, visits: report.visits };
      };
      const compare = async binary => {
        // Each engine must independently reproduce the entrance on the
        // same saved world, including objects carried across the boundary.
        const verifiedCrossings = new Map();
        const alternate = await test(right, index, binary, { onCrossing(key, value) {
          if (!verifiedCrossings.has(key)) verifiedCrossings.set(key, []);
          verifiedCrossings.get(key).push(value);
        } });
        return { engine: createHash('sha256').update(binary).digest('hex'),
          left: await test(left, 0, binary, { verifiedCrossings }), right: alternate };
      };
      const result = { room, world: currentWorld.sha256, ...await compare(currentWasm) };
      if (!currentWasm.equals(right.wasm)) result.replayPhysics = await compare(right.wasm);
      response.writeHead(200, { 'Content-Type': types['.json'] }).end(JSON.stringify(result));
    } catch (error) {
      response.writeHead(422, { 'Content-Type': 'text/plain; charset=utf-8' }).end(
        error.code ? 'Could not read the saved world and engine.' : error.message);
    } finally { busy = false; }
  };
}

function trusted(request) {
  if (!isTrustedLocalRequest(request, request.socket.localPort) || request.headersDistinct.host?.length !== 1) return false;
  const site = request.headers['sec-fetch-site'];
  if (site && site !== 'same-origin' && site !== 'none') return false;
  const referer = request.headers.referer;
  return !referer || URL.parse(referer)?.origin === 'http://' + request.headers.host.toLowerCase();
}

async function serve(request, response, assets, guide, checkSaved) {
  response.setHeader('Cache-Control', 'no-store');
  response.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  response.setHeader('X-Content-Type-Options', 'nosniff');
  response.setHeader('Referrer-Policy', 'no-referrer');
  response.setHeader('Content-Security-Policy', [
    "default-src 'self'", "script-src 'self' 'wasm-unsafe-eval'", "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:", "worker-src 'self' blob:", "connect-src 'self' data: blob:",
    "frame-ancestors 'none'", "base-uri 'none'", "object-src 'none'"
  ].join('; '));
  if (!trusted(request)) return response.writeHead(403).end();
  if (!['GET', 'HEAD'].includes(request.method)) return response.writeHead(405, { Allow: 'GET, HEAD' }).end();
  let path = request.url.split('?', 1)[0];
  const saved = checkSaved && /^\/check-saved\/([A-P]x[A-P])\/(\d+)\.json$/.exec(path);
  if (saved && request.method === 'GET') return checkSaved(saved[1], Number(saved[2]), response);
  if (path === '/' || path === home.slice(0, -1)) {
    return response.writeHead(302, { Location: home + (guide ? 'guide.html' : '') + request.url.slice(path.length) }).end();
  }
  if (path === home) path += 'index.html';
  let body = assets.get(path);
  if (!body && publicAsset(path)) {
    const file = join(root, path);
    if (await realpath(file) === file) body = await readFile(file);
  }
  if (!body) return response.writeHead(404).end();
  response.writeHead(200, { 'Content-Type': types[extname(path)], 'Content-Length': body.length });
  response.end(request.method === 'HEAD' ? undefined : body);
}

export async function startReviewServer(args) {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: {
    revision: { type: 'string' }, world: { type: 'string' }, wasm: { type: 'string' },
    data: { type: 'string' }, save: { type: 'string' }, port: { type: 'string', default: '8081' },
    guide: { type: 'boolean' }, paths: { type: 'string' }, canonical: { type: 'string' }, 'check-saved': { type: 'boolean' },
    'audit-canonical': { type: 'boolean' }, checks: { type: 'string' }, clips: { type: 'string' },
    'canonical-revision': { type: 'string' }, 'canonical-data': { type: 'string' }
  } });
  if (Object.values(values).includes('') || Boolean(values.data) === Boolean(positionals.length) ||
      (values.revision && (values.world || values.wasm)) ||
      !/^\d+$/.test(values.port) || Number(values.port) > 65535) throw new Error(usage);
  if (Boolean(values['canonical-revision']) !== Boolean(values.canonical || values['canonical-data']) ||
      (values.canonical && values['canonical-data'])) throw new Error(usage);
  if (Boolean(values.checks) !== Boolean(values.clips) || (values['audit-canonical'] && values.checks) ||
      ((values['audit-canonical'] || values.checks) && !values['canonical-revision'])) throw new Error(usage);
  if (values.save && [...positionals, values.canonical, values['canonical-data'], values.data, values.checks, values.clips, values.paths].some(file =>
    file && resolve(file) === resolve(values.save))) {
    throw new Error('Choose a --save file separate from the input solutions.');
  }
  const assets = await snapshot(values, positionals);
  const reference = values['canonical-revision'] && await attachCanonical(assets, values);
  const checkSaved = values['check-saved'] && await savedChecker(assets, reference);
  if (values.save) await saveReport(values.save, assets.get('/review.json'));
  if (reference || checkSaved || values.paths) {
    const report = JSON.parse(assets.get('/review.json'));
    assets.set('/review.json', Buffer.from(JSON.stringify({
      ...report, hasCanonical: !!reference, canCheckSaved: !!checkSaved, hasPaths: !!values.paths
    })));
  }
  const server = createServer((request, response) => {
    serve(request, response, assets, values.guide, checkSaved).catch(error => response.writeHead(error.code === 'ENOENT' ? 404 : 500).end());
  });
  server.listen(Number(values.port), '127.0.0.1');
  await once(server, 'listening');
  return server;
}

if (process.argv[1] === import.meta.filename) {
  try {
    if (process.argv.includes('--help')) console.log(usage);
    else {
      const server = await startReviewServer(process.argv.slice(2));
      console.log('Solution review at http://127.0.0.1:' + server.address().port + '/');
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
