// cspell:disable
/* eslint-disable */
// Experiment: diagnose Opera + Widevine through OperaDriver on CI.
// Not for merging.
const {spawn, execFileSync} = require('child_process');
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

async function session(name, profile, seconds) {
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
    server.close();
    driver.kill();
    await new Promise((r) => setTimeout(r, 2000));
    log('WidevineCdm after:', listDir(path.join(profile, 'WidevineCdm')));
    try {
      const lines = fs.readFileSync(logPath, 'utf8').split('\n')
          .filter((l) => /SEVERE|WARNING|ERROR|Launching|DevTools/i.test(l));
      log('driver log (filtered):\n' + lines.slice(0, 40).join('\n'));
    } catch (e) {}
  }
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
  const first = path.join(base, 'first');
  const second = path.join(base, 'second');
  const third = path.join(base, 'third');
  fs.mkdirSync(first);
  await session('first-empty-profile', first, 60);

  fs.mkdirSync(second);
  if (fs.existsSync(path.join(first, 'WidevineCdm'))) {
    fs.cpSync(path.join(first, 'WidevineCdm'),
        path.join(second, 'WidevineCdm'), {recursive: true});
  }
  await session('second-seeded-profile', second, 30);

  // Same as the first one, but the very first launch is now done.
  fs.mkdirSync(third);
  await session('third-empty-profile', third, 30);
})();
