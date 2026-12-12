'use strict';
// Offline tests for the wifi_preferred_ap plugin: npm install, then npm test (or node test/run.js).
// 1. wpaconf (the wpa_supplicant.conf edits), 2. iw parsers, 3. the plugin against a stub Volumio
// (temporary conf file, fake iw/pgrep/sudo, real kew and v-conf from node_modules; v-conf is a
// devDependency because on a Volumio device the plugin loads Volumio's own copy).

var assert = require('assert');
var fs = require('fs');
var os = require('os');
var path = require('path');

var PLUGIN = path.join(__dirname, '..');
var wpaconf = require(path.join(PLUGIN, 'lib', 'wpaconf'));
var iw = require(path.join(PLUGIN, 'lib', 'iw'));
var libQ = require(path.join(PLUGIN, 'node_modules', 'kew'));

var passed = 0;
var failed = 0;
var queue = [];
function test(name, fn) { queue.push({ name: name, fn: fn }); }
function runAll() {
  var i = 0;
  var next = function () {
    if (i >= queue.length) {
      console.log('\n' + passed + ' passed, ' + failed + ' failed');
      process.exit(failed ? 1 : 0);
    }
    var t = queue[i++];
    var done = function (err) {
      if (err) { failed++; console.log('FAIL ' + t.name + '\n     ' + (err && err.stack || err)); }
      else { passed++; console.log('ok   ' + t.name); }
      setImmediate(next);
    };
    try {
      var r = t.fn();
      if (r && typeof r.then === 'function') r.then(function () { done(); }, done);
      else done();
    } catch (e) { done(e); }
  };
  next();
}

var PSK = 'psk=' + 'ab'.repeat(32);
// Exactly what Volumio 4 writes (getNetworkWpaSupplicantEntry with a hashed password, priority 2).
var VOLUMIO = 'ctrl_interface=/var/run/wpa_supplicant\nnetwork={\nscan_ssid=1\nssid="HomeNet"\n' + PSK + '\npriority=2\n}\n';
var AP = '02:00:00:00:01:50';
var EXPECTED_FALLBACK = 'ctrl_interface=/var/run/wpa_supplicant\n' +
  'network={\nscan_ssid=1\nssid="HomeNet"\n' + PSK + '\nbssid=' + AP + '\npriority=3\nid_str="wifi_preferred_ap"\n}\n' +
  'network={\nscan_ssid=1\nssid="HomeNet"\n' + PSK + '\npriority=2\nbgscan="simple:30:-70:300"\nid_str="wifi_preferred_ap_fallback"\n}\n';

// ------------------------------------------------------------------ 1. wpaconf

test('Volumio file has the same format as the one on the Pi (165 bytes with its 14-character network name)', function () {
  assert.strictEqual(Buffer.byteLength(VOLUMIO.replace('HomeNet', 'N'.repeat(14))), 165);
});

test('apply with fallback gives the two expected entries', function () {
  var r = wpaconf.apply(VOLUMIO, { bssid: AP, ssid: 'HomeNet', fallback: true });
  assert.strictEqual(r.status, 'applied');
  assert.strictEqual(r.changed, true);
  assert.strictEqual(r.text, EXPECTED_FALLBACK);
});

test('apply is idempotent', function () {
  var once = wpaconf.apply(VOLUMIO, { bssid: AP, ssid: 'HomeNet', fallback: true }).text;
  var twice = wpaconf.apply(once, { bssid: AP, ssid: 'HomeNet', fallback: true });
  assert.strictEqual(twice.changed, false);
  assert.strictEqual(twice.text, once);
});

test('restore gives back exactly what Volumio wrote', function () {
  var applied = wpaconf.apply(VOLUMIO, { bssid: AP, ssid: 'HomeNet', fallback: true }).text;
  assert.strictEqual(wpaconf.restore(applied), VOLUMIO);
  var noFallback = wpaconf.apply(VOLUMIO, { bssid: AP, ssid: 'HomeNet', fallback: false }).text;
  assert.strictEqual(wpaconf.restore(noFallback), VOLUMIO);
  assert.strictEqual(wpaconf.restore(VOLUMIO), VOLUMIO);
});

test('apply without fallback: one locked entry, priority unchanged', function () {
  var r = wpaconf.apply(VOLUMIO, { bssid: AP.toUpperCase(), ssid: 'HomeNet', fallback: false });
  assert.strictEqual(r.status, 'applied');
  assert.strictEqual(r.text, 'ctrl_interface=/var/run/wpa_supplicant\nnetwork={\nscan_ssid=1\nssid="HomeNet"\n' + PSK +
    '\npriority=2\nbssid=' + AP + '\nid_str="wifi_preferred_ap"\n}\n');
});

test('switching fallback and access point rebuilds from Volumio\'s entry', function () {
  var a = wpaconf.apply(VOLUMIO, { bssid: AP, ssid: 'HomeNet', fallback: false }).text;
  var b = wpaconf.apply(a, { bssid: AP, ssid: 'HomeNet', fallback: true });
  assert.strictEqual(b.text, EXPECTED_FALLBACK);
  var c = wpaconf.apply(b.text, { bssid: '02:00:00:00:02:50', ssid: 'HomeNet', fallback: true });
  assert.strictEqual(c.text, EXPECTED_FALLBACK.replace(AP, '02:00:00:00:02:50'));
  assert.strictEqual(wpaconf.restore(c.text), VOLUMIO);
});

test('no preference: our entries are removed, Volumio\'s file is left alone', function () {
  assert.deepStrictEqual(wpaconf.apply(EXPECTED_FALLBACK, null), { text: VOLUMIO, changed: true, status: 'off' });
  assert.deepStrictEqual(wpaconf.apply(VOLUMIO, null), { text: VOLUMIO, changed: false, status: 'off' });
});

test('network not saved in Volumio: nothing applied', function () {
  var r = wpaconf.apply(VOLUMIO, { bssid: AP, ssid: 'OtherNet', fallback: true });
  assert.strictEqual(r.status, 'network-not-saved');
  assert.strictEqual(r.changed, false);
  // Volumio switched to another network while the old preference was applied: the old entries go.
  var otherNet = EXPECTED_FALLBACK.split('HomeNet').join('OtherNet');
  var r2 = wpaconf.apply(otherNet, { bssid: AP, ssid: 'HomeNet', fallback: true });
  assert.strictEqual(r2.status, 'network-not-saved');
  assert.strictEqual(r2.text, VOLUMIO.replace('HomeNet', 'OtherNet'));
});

test('an entry that already has a bssid line (hand-made) is left alone', function () {
  var handMade = VOLUMIO.replace('priority=2', 'bssid=' + AP + '\npriority=3');
  var r = wpaconf.apply(handMade, { bssid: AP, ssid: 'HomeNet', fallback: true });
  assert.strictEqual(r.status, 'custom-bssid');
  assert.strictEqual(r.changed, false);
});

test('invalid arguments change nothing', function () {
  ['', 'zz:00:00:00:00:00', '02:00:00:00:01', 42].forEach(function (b) {
    var r = wpaconf.apply(EXPECTED_FALLBACK, { bssid: b, ssid: 'HomeNet', fallback: true });
    if (b === '') assert.strictEqual(r.status, 'off');
    else { assert.strictEqual(r.status, 'invalid'); assert.strictEqual(r.changed, false); }
  });
  assert.strictEqual(wpaconf.apply(VOLUMIO, { bssid: AP, ssid: '', fallback: true }).status, 'invalid');
});

test('other networks, open networks and extra header lines are kept', function () {
  var multi = 'ctrl_interface=/var/run/wpa_supplicant\ncountry=US\n' +
    'network={\nscan_ssid=1\nssid="Cafe"\nkey_mgmt=NONE\npriority=2\n}\n' +
    'network={\nscan_ssid=1\nssid="HomeNet"\n' + PSK + '\npriority=2\n}\n# end\n';
  var r = wpaconf.apply(multi, { bssid: AP, ssid: 'HomeNet', fallback: true });
  assert.strictEqual(r.status, 'applied');
  assert.ok(r.text.indexOf('network={\nscan_ssid=1\nssid="Cafe"\nkey_mgmt=NONE\npriority=2\n}') > 0);
  assert.ok(/country=US/.test(r.text) && /# end\n$/.test(r.text));
  assert.strictEqual(wpaconf.restore(r.text), multi);
  var open = wpaconf.apply(multi, { bssid: AP, ssid: 'Cafe', fallback: true });
  assert.ok(open.text.indexOf('ssid="Cafe"\nkey_mgmt=NONE\nbssid=' + AP + '\npriority=3') > 0);
});

test('hex SSID and CRLF line endings', function () {
  var hex = VOLUMIO.replace('ssid="HomeNet"', 'ssid=' + Buffer.from('HomeNet').toString('hex'));
  assert.strictEqual(wpaconf.apply(hex, { bssid: AP, ssid: 'HomeNet', fallback: true }).status, 'applied');
  var crlf = VOLUMIO.split('\n').join('\r\n');
  var r = wpaconf.apply(crlf, { bssid: AP, ssid: 'HomeNet', fallback: true });
  assert.strictEqual(r.status, 'applied');
  assert.strictEqual(wpaconf.restore(r.text), crlf);
});

test('existing bgscan line in Volumio\'s entry is kept and not duplicated', function () {
  var withBg = VOLUMIO.replace('priority=2', 'priority=2\nbgscan="learn"');
  var r = wpaconf.apply(withBg, { bssid: AP, ssid: 'HomeNet', fallback: true });
  assert.strictEqual(r.status, 'applied');
  assert.strictEqual((r.text.match(/bgscan=/g) || []).length, 2); // once in each entry: the user's own
  assert.ok(r.text.indexOf('simple:30') === -1);
  assert.strictEqual(wpaconf.restore(r.text), withBg);
});

test('inspect describes the file', function () {
  assert.deepStrictEqual(wpaconf.inspect(VOLUMIO), { networks: ['HomeNet'], preferred: null, fallback: false });
  assert.deepStrictEqual(wpaconf.inspect(EXPECTED_FALLBACK), { networks: ['HomeNet'], preferred: { ssid: 'HomeNet', bssid: AP }, fallback: true });
  var only = wpaconf.apply(VOLUMIO, { bssid: AP, ssid: 'HomeNet', fallback: false }).text;
  assert.deepStrictEqual(wpaconf.inspect(only), { networks: ['HomeNet'], preferred: { ssid: 'HomeNet', bssid: AP }, fallback: false });
});

test('unterminated block is written back unchanged', function () {
  var broken = 'ctrl_interface=x\nnetwork={\nssid="HomeNet"\n';
  assert.strictEqual(wpaconf.apply(broken, { bssid: AP, ssid: 'HomeNet', fallback: true }).status, 'network-not-saved');
  assert.strictEqual(wpaconf.restore(broken), broken);
});

// ------------------------------------------------------------------ 2. iw parsers

var SCAN = fs.readFileSync(path.join(__dirname, 'fixtures', 'iw_scan.txt'), 'utf8');
var LINK = fs.readFileSync(path.join(__dirname, 'fixtures', 'iw_link.txt'), 'utf8');

test('parseLink reads access point, band, channel and signal', function () {
  assert.deepStrictEqual(iw.parseLink(LINK), { connected: true, bssid: AP, ssid: 'HomeNet', freq: 5745, signal: -73, band: '5 GHz', channel: 149 });
  assert.deepStrictEqual(iw.parseLink('Not connected.\n'), { connected: false });
  assert.strictEqual(iw.parseLink(LINK.replace('freq: 5745', 'freq: 5745.0')).freq, 5745);
});

test('parseScan lists all access points, strongest first, with the home network radios', function () {
  var list = iw.parseScan(SCAN);
  assert.strictEqual(list.length, 30);
  for (var i = 1; i < list.length; i++) assert.ok(list[i - 1].signal >= list[i].signal);
  var home = list.filter(function (a) { return a.ssid === 'HomeNet'; });
  assert.deepStrictEqual(home.map(function (a) { return [a.bssid, a.band, a.channel, a.signal, a.associated]; }), [
    ['02:00:00:00:02:24', '2.4 GHz', 11, -48, false],
    ['02:00:00:00:02:50', '5 GHz', 60, -57, false],
    ['02:00:00:00:01:24', '2.4 GHz', 1, -58, false],
    ['02:00:00:00:01:50', '5 GHz', 149, -69, true]
  ]);
  assert.ok(list.some(function (a) { return a.ssid === '\u0000'.repeat(13); }), 'hidden SSID with \\x00 bytes decoded');
});

test('bandAndChannel', function () {
  assert.deepStrictEqual(iw.bandAndChannel(2484), { band: '2.4 GHz', channel: 14 });
  assert.deepStrictEqual(iw.bandAndChannel(5955), { band: '6 GHz', channel: 1 });
  assert.deepStrictEqual(iw.bandAndChannel(null), { band: '', channel: null });
});

// ------------------------------------------------------------------ 3. the plugin with a stub Volumio

var STRINGS = JSON.parse(fs.readFileSync(path.join(PLUGIN, 'i18n', 'strings_en.json'), 'utf8'));

function translate(obj, missing) {
  if (typeof obj === 'string') {
    if (obj.indexOf('TRANSLATE.') === 0) {
      var key = obj.substring(10);
      if (STRINGS[key] === undefined) missing.push(key);
      return STRINGS[key];
    }
    return obj;
  }
  if (Array.isArray(obj)) return obj.map(function (o) { return translate(o, missing); });
  if (obj && typeof obj === 'object') {
    var out = {};
    Object.keys(obj).forEach(function (k) { out[k] = translate(obj[k], missing); });
    return out;
  }
  return obj;
}

// Builds a plugin instance on a temporary directory. `env` is the simulated system.
function makePlugin(opts) {
  opts = opts || {};
  var dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wpa-test-'));
  var conf = path.join(dir, 'wpa_supplicant.conf');
  fs.writeFileSync(conf, opts.conf === undefined ? VOLUMIO : opts.conf);
  var configFile = path.join(dir, 'config.json');
  var cfg = JSON.parse(fs.readFileSync(path.join(PLUGIN, 'config.json'), 'utf8'));
  if (opts.preferred) {
    cfg.preferred_bssid.value = opts.preferred.bssid;
    cfg.preferred_ssid.value = opts.preferred.ssid;
    cfg.fallback.value = opts.preferred.fallback !== false;
  }
  fs.writeFileSync(configFile, JSON.stringify(cfg));

  var env = { wpaRunning: true, connected: true, ipv4: true, hups: 0, toasts: [], pushed: [], commands: [], missingStrings: [], logs: [], scanFails: 0 };
  var Controller = require(PLUGIN);
  var plugin;
  var coreCommand = {
    pluginManager: { getConfigurationFile: function () { return configFile; } },
    sharedVars: { get: function () { return 'en'; } },
    pushToastMessage: function (type, title, msg) { env.toasts.push({ type: type, title: title, msg: msg }); },
    i18nJson: function (lang, en, ui) { return libQ.resolve(translate(JSON.parse(fs.readFileSync(ui, 'utf8')), env.missingStrings)); },
    broadcastMessage: function (msg, data) { env.pushed.push({ msg: msg, data: data }); },
    getUIConfigOnPlugin: function () { return plugin.getUIConfig(); }
  };
  var logger = {
    info: function (m) { env.logs.push(m); }, error: function (m) { env.logs.push('ERROR ' + m); },
    warn: function (m) { env.logs.push('WARN ' + m); }, debug: function () {}
  };
  plugin = new Controller({ coreCommand: coreCommand, logger: logger, configManager: {} });
  plugin.confPath = conf;
  plugin.timing = { pollMs: 40, debounceMs: 120, settleMs: 100, settleMaxMs: 1500, stepMs: 20 };
  plugin.networkInterfaces = function () {
    return env.ipv4 ? { wlan0: [{ family: 'IPv4', address: '192.168.1.50', internal: false }] } : { wlan0: [] };
  };
  plugin.run = function (file, args, input) {
    var cmd = [file].concat(args).join(' ');
    env.commands.push(cmd);
    if (file === '/usr/bin/pgrep') return env.wpaRunning ? libQ.resolve('1274\n') : libQ.reject(new Error(''));
    if (cmd === '/usr/bin/sudo -n /bin/kill -HUP 1274') { env.hups++; return libQ.resolve(''); }
    if (cmd === '/usr/bin/sudo -n /sbin/iw dev wlan0 link') return libQ.resolve(env.connected ? LINK : 'Not connected.\n');
    if (cmd === '/usr/bin/sudo -n /sbin/iw dev wlan0 scan') {
      if (env.scanFails > 0) { env.scanFails--; return libQ.reject(new Error('command failed: Device or resource busy (-16)')); }
      return libQ.resolve(SCAN);
    }
    if (cmd === '/usr/bin/sudo -n /sbin/iw dev wlan0 scan dump') return libQ.resolve(SCAN);
    if (cmd === '/usr/bin/sudo -n /usr/bin/tee ' + conf) {
      var mode = fs.statSync(conf).mode; // root's tee ignores the file mode
      fs.chmodSync(conf, 0o644); fs.writeFileSync(conf, input); fs.chmodSync(conf, mode);
      return libQ.resolve(input);
    }
    return libQ.reject(new Error('unexpected command: ' + cmd));
  };
  plugin.onVolumioStart();
  return { plugin: plugin, env: env, conf: conf, dir: dir, read: function () { return fs.readFileSync(conf, 'utf8'); } };
}

function wait(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }
function until(cond, ms) {
  var start = Date.now();
  return new Promise(function (resolve, reject) {
    (function poll() {
      if (cond()) return resolve();
      if (Date.now() - start > ms) return reject(new Error('timed out waiting'));
      setTimeout(poll, 10);
    })();
  });
}
function cleanup(t) { t.plugin.stopped = true; t.plugin.stopWatching(); clearTimeout(t.plugin.debounceTimer); }
var PREF = { bssid: AP, ssid: 'HomeNet', fallback: true };

test('start: applies the saved preference once the connection is settled, one reload', function () {
  var t = makePlugin({ preferred: PREF });
  t.plugin.onStart();
  return until(function () { return t.read() === EXPECTED_FALLBACK; }, 2000)
    .then(function () { return wait(400); })
    .then(function () {
      assert.strictEqual(t.env.hups, 1);
      cleanup(t);
    });
});

test('start without a preference changes nothing', function () {
  var t = makePlugin();
  t.plugin.onStart();
  return wait(500).then(function () {
    assert.strictEqual(t.read(), VOLUMIO);
    assert.strictEqual(t.env.hups, 0);
    cleanup(t);
  });
});

test('Volumio rewrites the file: applied again after the quiet time, no loop on our own write', function () {
  var t = makePlugin({ preferred: PREF, conf: EXPECTED_FALLBACK });
  t.plugin.onStart();
  return wait(300).then(function () {
    assert.strictEqual(t.env.hups, 0, 'already applied at start: no reload');
    fs.writeFileSync(t.conf, VOLUMIO); // what saving Wi-Fi settings or an update does
    return until(function () { return t.read() === EXPECTED_FALLBACK; }, 3000);
  }).then(function () {
    return wait(800); // let the watcher see our own write and check again
  }).then(function () {
    assert.strictEqual(t.env.hups, 1);
    assert.ok(t.env.logs.some(function (l) { return /Wi-Fi file updated \(file changed, connection settled, applied\)/.test(l); }), t.env.logs.join('\n'));
    cleanup(t);
  });
});

test('waits while Volumio is still connecting, then applies', function () {
  var t = makePlugin({ preferred: PREF });
  t.env.connected = false;
  t.plugin.onStart();
  return wait(400).then(function () {
    assert.strictEqual(t.read(), VOLUMIO, 'not touched while connecting');
    t.env.connected = true;
    return until(function () { return t.read() === EXPECTED_FALLBACK; }, 2000);
  }).then(function () {
    assert.strictEqual(t.env.hups, 1);
    cleanup(t);
  });
});

test('Wi-Fi client not running (hotspot or wired): file updated, no reload', function () {
  var t = makePlugin({ preferred: PREF });
  t.env.wpaRunning = false;
  t.plugin.onStart();
  return until(function () { return t.read() === EXPECTED_FALLBACK; }, 2000).then(function () {
    assert.strictEqual(t.env.hups, 0);
    cleanup(t);
  });
});

test('gives up waiting after settleMaxMs and applies anyway', function () {
  var t = makePlugin({ preferred: PREF });
  t.env.ipv4 = false;
  t.plugin.onStart();
  return wait(800).then(function () {
    assert.strictEqual(t.read(), VOLUMIO);
    return until(function () { return t.read() === EXPECTED_FALLBACK; }, 2500);
  }).then(function () {
    assert.ok(t.env.logs.some(function (l) { return /gave up waiting/.test(l); }));
    cleanup(t);
  });
});

test('file not writable by Volumio\'s user: written through sudo tee', function () {
  var t = makePlugin({ preferred: PREF });
  if (process.getuid && process.getuid() === 0) { cleanup(t); return; } // root can write anyway
  fs.chmodSync(t.conf, 0o444);
  return t.plugin.enforce('test').then(function (r) {
    assert.strictEqual(r.status, 'applied');
    assert.strictEqual(t.read(), EXPECTED_FALLBACK);
    assert.ok(t.env.commands.indexOf('/usr/bin/sudo -n /usr/bin/tee ' + t.conf) !== -1);
    cleanup(t);
  });
});

test('saveSettings applies at once, toasts and refreshes the page; empty choice restores', function () {
  var t = makePlugin();
  t.plugin.onStart();
  return t.plugin.saveSettings({ preferred_ap: { value: AP + '|HomeNet', label: 'x' }, fallback: true }).then(function () {
    assert.strictEqual(t.read(), EXPECTED_FALLBACK);
    assert.strictEqual(t.env.hups, 1);
    assert.deepStrictEqual(t.env.toasts.pop(), { type: 'success', title: STRINGS.PLUGIN_NAME, msg: STRINGS.TOAST_APPLIED });
    assert.strictEqual(t.env.pushed.pop().msg, 'pushUiConfig');
    return t.plugin.saveSettings({ preferred_ap: { value: AP + '|HomeNet', label: 'x' }, fallback: false });
  }).then(function () {
    assert.strictEqual(t.read(), wpaconf.apply(VOLUMIO, { bssid: AP, ssid: 'HomeNet', fallback: false }).text);
    return t.plugin.saveSettings({ preferred_ap: { value: '', label: 'None' }, fallback: true });
  }).then(function () {
    assert.strictEqual(t.read(), VOLUMIO);
    assert.strictEqual(t.env.hups, 3);
    assert.strictEqual(t.env.toasts.pop().msg, STRINGS.TOAST_OFF);
    cleanup(t);
  });
});

test('saveSettings rejects a malformed choice without changing anything', function () {
  var t = makePlugin({ preferred: PREF, conf: EXPECTED_FALLBACK });
  return t.plugin.saveSettings({ preferred_ap: { value: 'nonsense', label: 'x' }, fallback: true }).then(function () {
    assert.strictEqual(t.read(), EXPECTED_FALLBACK);
    assert.strictEqual(t.plugin.config.get('preferred_bssid'), AP);
    assert.strictEqual(t.env.toasts.pop().msg, STRINGS.TOAST_INVALID);
    cleanup(t);
  });
});

test('preference for a network Volumio has not saved: error toast, file untouched', function () {
  var t = makePlugin();
  return t.plugin.saveSettings({ preferred_ap: { value: AP + '|OtherNet', label: 'x' }, fallback: true }).then(function () {
    assert.strictEqual(t.read(), VOLUMIO);
    var toast = t.env.toasts.pop();
    assert.strictEqual(toast.type, 'error');
    assert.strictEqual(toast.msg, STRINGS.TOAST_NETWORK_NOT_SAVED.replace('{ssid}', 'OtherNet'));
    cleanup(t);
  });
});

test('restoreDefault clears the choice and gives back Volumio\'s file', function () {
  var t = makePlugin({ preferred: PREF, conf: EXPECTED_FALLBACK });
  return t.plugin.restoreDefault().then(function () {
    assert.strictEqual(t.read(), VOLUMIO);
    assert.strictEqual(t.plugin.config.get('preferred_bssid'), '');
    assert.strictEqual(t.env.hups, 1);
    cleanup(t);
  });
});

test('onStop restores Volumio\'s file, keeps the choice, and stops watching', function () {
  var t = makePlugin({ preferred: PREF, conf: EXPECTED_FALLBACK });
  t.plugin.onStart();
  return wait(300).then(function () {
    return t.plugin.onStop();
  }).then(function () {
    assert.strictEqual(t.read(), VOLUMIO);
    assert.strictEqual(t.plugin.config.get('preferred_bssid'), AP);
    var hups = t.env.hups;
    fs.writeFileSync(t.conf, VOLUMIO + '\n');
    return wait(600).then(function () {
      assert.strictEqual(t.read(), VOLUMIO + '\n', 'no longer watching');
      assert.strictEqual(t.env.hups, hups);
    });
  });
});

test('settings page: status, only the saved network\'s radios, current choice selected, all strings exist', function () {
  var t = makePlugin({ preferred: PREF, conf: EXPECTED_FALLBACK });
  return t.plugin.getUIConfig().then(function (ui) {
    assert.deepStrictEqual(t.env.missingStrings, []);
    var get = function (s, id) { return ui.sections.filter(function (x) { return x.id === s; })[0].content.filter(function (c) { return c.id === id; })[0]; };
    assert.strictEqual(get('section_status', 'status_connection').value,
      'Connected to the preferred access point: HomeNet - ' + AP + ' - 5 GHz channel 149 - -73 dBm.');
    assert.strictEqual(get('section_status', 'status_file').value, STRINGS.FILE_ACTIVE_FALLBACK);
    var select = get('section_preference', 'preferred_ap');
    assert.deepStrictEqual(select.options.map(function (o) { return o.value; }),
      ['', '02:00:00:00:02:24|HomeNet', '02:00:00:00:02:50|HomeNet', '02:00:00:00:01:24|HomeNet', AP + '|HomeNet']);
    assert.strictEqual(select.value.value, AP + '|HomeNet');
    assert.strictEqual(select.value.label, 'HomeNet - ' + AP + ' - 5 GHz channel 149 - -69 dBm (connected now)');
    assert.strictEqual(get('section_preference', 'fallback').value, true);
    cleanup(t);
  });
});

test('settings page: busy scan falls back to the cached results; unseen choice still listed', function () {
  var t = makePlugin({ preferred: { bssid: '02:00:00:00:09:99', ssid: 'HomeNet', fallback: false } });
  t.env.scanFails = 1;
  t.env.connected = false;
  return t.plugin.getUIConfig().then(function (ui) {
    assert.ok(t.env.commands.indexOf('/usr/bin/sudo -n /sbin/iw dev wlan0 scan dump') !== -1);
    var pref = ui.sections[1].content[0];
    assert.strictEqual(pref.value.value, '02:00:00:00:09:99|HomeNet');
    assert.ok(/not found in the last scan/.test(pref.value.label));
    assert.strictEqual(ui.sections[1].content[1].value, false);
    assert.strictEqual(ui.sections[0].content[0].value, STRINGS.STATUS_NOT_CONNECTED);
    assert.strictEqual(ui.sections[0].content[1].value, STRINGS.FILE_PENDING);
    cleanup(t);
  });
});

test('every method Volumio calls returns a kew promise', function () {
  var t = makePlugin({ preferred: PREF, conf: EXPECTED_FALLBACK });
  var kewType = Object.prototype.toString.call(libQ.resolve());
  [t.plugin.onVolumioStart(), t.plugin.onStart(), t.plugin.onStop()].forEach(function (p) {
    assert.strictEqual(Object.prototype.toString.call(p), kewType);
    assert.strictEqual(typeof p.fail, 'function');
  });
  return wait(50).then(function () { cleanup(t); });
});

// Like Volumio's install sandbox, or a player on Ethernet without Wi-Fi hardware.
test('no Wi-Fi at all (no file, no Wi-Fi client, iw fails): starts, shows its page and stops cleanly', function () {
  var t = makePlugin({ preferred: PREF });
  fs.unlinkSync(t.conf);
  t.plugin.run = function (file, args) {
    t.env.commands.push([file].concat(args).join(' '));
    return libQ.reject(new Error('command failed: No such device (-19)'));
  };
  var t0 = Date.now();
  var startedAfter = null;
  t.plugin.onStart().then(function () { startedAfter = Date.now() - t0; });
  return wait(300).then(function () {
    assert.ok(startedAfter !== null && startedAfter < 100, 'onStart resolves at once (' + startedAfter + ' ms)');
    assert.strictEqual(fs.existsSync(t.conf), false, 'no file created');
    assert.strictEqual(t.plugin.lastResult.status, 'no-file');
    return t.plugin.getUIConfig();
  }).then(function (ui) {
    assert.strictEqual(ui.sections[0].content[0].value, STRINGS.STATUS_NOT_CONNECTED);
    assert.deepStrictEqual(ui.sections[1].content[0].options.map(function (o) { return o.value; }), ['', AP + '|HomeNet']);
    return t.plugin.onStop();
  }).then(function () {
    assert.strictEqual(fs.existsSync(t.conf), false);
    assert.strictEqual(t.plugin.watching, false);
    assert.strictEqual(t.plugin.debounceTimer, null);
  });
});

runAll();
