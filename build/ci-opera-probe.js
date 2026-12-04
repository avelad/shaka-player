// cspell:disable
/* eslint-disable */
// Experiment: diagnose Opera + Widevine through OperaDriver on CI.
// Not for merging.
const {spawn, execFileSync} = require('child_process');
const {pathToFileURL} = require('url');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

const DRIVER_CACHE = path.join(os.homedir(), '.webdriver-installer-cache');
const DRIVER = path.join(DRIVER_CACHE,
    'operadriver' + (os.platform() == 'win32' ? '.exe' : ''));
const BINARIES = {
  darwin: ['/Applications/Opera.app/Contents/MacOS/Opera'],
  linux: ['/snap/bin/opera', '/usr/bin/opera'],
  win32: [
    'C:\\Program Files\\Opera\\opera.exe',
    'C:\\Program Files (x86)\\Opera\\opera.exe',
    path.join(process.env.LOCALAPPDATA || '', 'Programs', 'Opera',
        'opera.exe'),
  ],
};
const BINARY = BINARIES[os.platform()].find((p) => fs.existsSync(p));
const t0 = Date.now();
const log = (...args) =>
  console.log(`[probe +${((Date.now() - t0) / 1000).toFixed(1)}s]`, ...args);

const EME = `
  const done = arguments[arguments.length - 1];
  navigator.requestMediaKeySystemAccess('com.widevine.alpha', [{
    initDataTypes: ['cenc'],
    videoCapabilities: [{contentType: 'video/mp4; codecs="avc1.42E01E"'}],
  }]).then(() => done('SUPPORTED'), (e) => done('NOT: ' + e.message));`;

function listDir(dir) {
  try {
    return fs.readdirSync(dir, {recursive: true}).join(', ');
  } catch (e) {
    return '(missing)';
  }
}

async function wd(port, method, url, body) {
  const response = await fetch(`http://127.0.0.1:${port}${url}`, {
    method,
    headers: {'Content-Type': 'application/json'},
    body: body ? JSON.stringify(body) : undefined,
  });
  return response.json();
}

const WARMUP_PAGE = `<!DOCTYPE html><script>
function request() {
  navigator.requestMediaKeySystemAccess('com.widevine.alpha', [{
    initDataTypes: ['cenc'],
    videoCapabilities: [{contentType: 'video/mp4; codecs="avc1.42E01E"'}],
  }]).catch(() => setTimeout(request, 1000));
}
request();
</script>`;

function findPids(text) {
  try {
    if (os.platform() == 'win32') {
      const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
        'Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -and $_.CommandLine.Contains($env:P) } | ForEach-Object { $_.ProcessId }'],
      {env: {...process.env, P: text}});
      return out.toString().split(/\s+/).filter(Boolean).map(Number);
    }
    return execFileSync('pgrep', ['-f', '--', text]).toString().split(/\s+/).filter(Boolean).map(Number);
  } catch (e) {
    return [];
  }
}

// Same as the launcher: run Opera directly until the CDM is in the profile.
async function warmUp(profile) {
  log(`=== warm-up: profile ${profile}`);
  const page = path.join(profile, 'karma-widevine.html');
  fs.writeFileSync(page, WARMUP_PAGE);
  const opera = spawn(BINARY, ['--user-data-dir=' + profile, '--no-first-run',
    '--no-default-browser-check', pathToFileURL(page).href], {stdio: 'inherit'});
  opera.on('exit', (code, signal) => log('warm-up Opera exited', code, signal));
  const deadline = Date.now() + 120000;
  const hasCdm = () => {
    try {
      const dir = path.join(profile, 'WidevineCdm');
      return fs.readdirSync(dir).some((v) =>
        fs.existsSync(path.join(dir, v, 'manifest.json')));
    } catch (e) {
      return false;
    }
  };
  while (Date.now() < deadline && !hasCdm()) {
    await new Promise((r) => setTimeout(r, 1000));
  }
  log('warm-up WidevineCdm:', listDir(path.join(profile, 'WidevineCdm')));
  let signal = 'SIGTERM';
  for (let i = 0; i < 15; i++) {
    const pids = findPids(profile);
    log(`warm-up processes (${signal}):`, pids.join(' ') || 'none');
    if (!pids.length) {
      break;
    }
    for (const pid of pids) {
      try {
        process.kill(pid, signal);
      } catch (e) {}
    }
    await new Promise((r) => setTimeout(r, 1000));
    signal = 'SIGKILL';
  }
  fs.rmSync(page, {force: true});
}

async function session(name, profile, seconds) {
  let ok = false;
  log(`=== ${name}: profile ${profile}`);
  log('WidevineCdm before:', listDir(path.join(profile, 'WidevineCdm')));
  const port = 9515 + Math.floor(Math.random() * 400);
  const logPath = path.join(os.tmpdir(), `operadriver-${name}.log`);
  const driver = spawn(DRIVER, [
    '--port=' + port, '--disable-build-check', '--verbose',
    '--log-path=' + logPath,
  ], {stdio: 'inherit'});
  await new Promise((r) => setTimeout(r, 2000));

  const server = http.createServer((req, res) => res.end('<html>ok</html>'));
  await new Promise((r) => server.listen(0, r));
  const pageUrl = `http://localhost:${server.address().port}/`;

  try {
    log('creating session...');
    const created = await wd(port, 'POST', '/session', {desiredCapabilities: {
      browserName: 'opera',
      'goog:chromeOptions': {
        binary: BINARY,
        args: ['--user-data-dir=' + profile],
      },
    }});
    const id = created.sessionId;
    log('session:', id ? 'OK' : JSON.stringify(created).slice(0, 500));
    if (!id) {
      return;
    }
    await wd(port, 'POST', `/session/${id}/timeouts/async_script`, {ms: 30000});
    await wd(port, 'POST', `/session/${id}/url`, {url: pageUrl});
    for (let i = 0; i <= seconds; i += 5) {
      const result = await wd(port, 'POST', `/session/${id}/execute_async`,
          {script: EME, args: []});
      log(`EME after ${i}s:`, JSON.stringify(result.value));
      if (result.value == 'SUPPORTED') {
        ok = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 5000));
    }
    await wd(port, 'POST', `/session/${id}/url`, {url: 'opera://components'});
    await new Promise((r) => setTimeout(r, 2000));
    const text = await wd(port, 'POST', `/session/${id}/execute`,
        {script: 'return document.body.innerText', args: []});
    const value = String(text.value || '');
    const index = value.indexOf('Widevine');
    log('components:', index >= 0 ? value.slice(index, index + 200) : value.slice(0, 300));
    await wd(port, 'DELETE', `/session/${id}`);
  } catch (e) {
    log('error:', e);
  } finally {
    log(`=== ${name}:`, ok ? 'PASS' : 'FAIL');
    server.close();
    driver.kill();
    await new Promise((r) => setTimeout(r, 2000));
    log('WidevineCdm after:', listDir(path.join(profile, 'WidevineCdm')));
    try {
      const lines = fs.readFileSync(logPath, 'utf8').split('\n');
      const keep = ok ?
          lines.filter((l) => /SEVERE|WARNING|ERROR/.test(l)).slice(0, 20) :
          lines.filter((l) => !/DEBUG|DevTools WebSocket Event/.test(l)).slice(-60);
      log('driver log:\n' + keep.map((l) => l.slice(0, 300)).join('\n'));
    } catch (e) {}
  }
  return ok;
}

(async () => {
  log('platform', os.platform(), 'binary', BINARY, 'driver', DRIVER);
  try {
    log(execFileSync(DRIVER, ['--version']).toString().trim());
  } catch (e) {
    log('driver --version failed', e.message);
  }
  const base = fs.mkdtempSync(path.join(
      BINARY && BINARY.startsWith('/snap/') ?
        path.join(os.homedir(), 'snap', 'opera', 'common') : os.tmpdir(),
      'probe-'));
  const results = {};
  const launcher = path.join(base, 'launcher');
  const empty = path.join(base, 'empty');
  const seeded = path.join(base, 'seeded');

  // 1. What the launcher does: warm up, then a driver session on that profile.
  fs.mkdirSync(launcher);
  await warmUp(launcher);
  results['launcher-like'] = await session('launcher-like', launcher, 10);

  // 2. A driver session on an empty profile.
  fs.mkdirSync(empty);
  results['empty-profile'] = await session('empty-profile', empty, 60);

  // 3. A driver session on a profile seeded with a downloaded CDM.
  fs.mkdirSync(seeded);
  const cdm = [launcher, empty].map((p) => path.join(p, 'WidevineCdm'))
      .find((p) => fs.existsSync(p));
  if (cdm) {
    fs.cpSync(cdm, path.join(seeded, 'WidevineCdm'), {recursive: true});
  }
  results['seeded-profile'] = await session('seeded-profile', seeded, 10);

  log('RESULTS:', JSON.stringify(results));
  if (Object.values(results).some((ok) => !ok)) {
    process.exitCode = 1;
  }
})();
