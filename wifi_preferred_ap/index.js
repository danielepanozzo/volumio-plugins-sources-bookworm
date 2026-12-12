'use strict';

var libQ = require('kew');
var fs = require('fs');
var os = require('os');
var path = require('path');
var childProcess = require('child_process');
var wpaconf = require('./lib/wpaconf');
var iw = require('./lib/iw');

// v-conf is GPL-3.0: the plugin loads Volumio's own copy rather than ship one. The tests use the devDependency.
var VConf = (function () {
  try {
    return require('/volumio/node_modules/v-conf');
  } catch (e) {
    return require('v-conf');
  }
})();

var LOG = '[WifiPreferredAP] ';
var CATEGORY = 'system_controller';
var NAME = 'wifi_preferred_ap';

module.exports = ControllerWifiPreferredAP;

// Keeps Volumio's Wi-Fi on one chosen access point (BSSID) of a network, e.g. the main router of a mesh,
// by adding a locked entry (and optionally a fallback entry) to /etc/wpa_supplicant/wpa_supplicant.conf.
// Volumio rewrites that file when Wi-Fi settings are saved and after an update; the plugin watches it
// and applies the preference again once Volumio's Wi-Fi connection has settled.
function ControllerWifiPreferredAP(context) {
  this.context = context;
  this.commandRouter = context.coreCommand;
  this.logger = context.logger;
  this.configManager = context.configManager;

  // Overridable for tests.
  this.confPath = '/etc/wpa_supplicant/wpa_supplicant.conf';
  this.iface = 'wlan0';
  this.timing = {
    pollMs: 5000,        // how often the file's timestamp is checked
    debounceMs: 10000,   // quiet time after a change before acting
    settleMs: 10000,     // the connection must have been up this long
    settleMaxMs: 90000,  // act anyway after this long
    stepMs: 2000         // interval of the connection checks
  };
  this.run = runCommand;
  this.networkInterfaces = os.networkInterfaces;

  this.strings = {};
  this.defaultStrings = {};
  this.lastScan = [];
  this.lastResult = null;
  this.debounceTimer = null;
  this.checking = false;
  this.checkAgain = false;
  this.watching = false;
  this.stopped = true;
}

// ---------------------------------------------------------------- Volumio plugin interface

ControllerWifiPreferredAP.prototype.onVolumioStart = function () {
  var configFile = this.commandRouter.pluginManager.getConfigurationFile(this.context, 'config.json');
  this.config = new VConf();
  this.config.loadFile(configFile);
  return libQ.resolve();
};

ControllerWifiPreferredAP.prototype.getConfigurationFiles = function () {
  return ['config.json'];
};

ControllerWifiPreferredAP.prototype.onStart = function () {
  this.stopped = false;
  this.loadStrings();
  this.startWatching();
  // Catches a rewrite that happened while the plugin was not running (e.g. during Volumio's startup).
  this.runCheck('start');
  return libQ.resolve();
};

ControllerWifiPreferredAP.prototype.onStop = function () {
  var self = this;
  self.stopped = true;
  self.stopWatching();
  clearTimeout(self.debounceTimer);
  self.debounceTimer = null;
  // Disabling or uninstalling the plugin gives back Volumio's own file. The choice stays saved.
  return self.writeAndReload(function (text) { return { text: wpaconf.restore(text), status: 'off' }; }, 'plugin stopped')
    .fail(function (err) {
      self.logger.error(LOG + 'could not restore the Wi-Fi file: ' + err);
      return libQ.resolve();
    });
};

ControllerWifiPreferredAP.prototype.onRestart = function () {};

ControllerWifiPreferredAP.prototype.getUIConfig = function () {
  var self = this;
  var langCode = self.languageCode();
  self.loadStrings();
  return self.commandRouter.i18nJson(
    self.stringsPath(langCode),
    path.join(__dirname, 'i18n', 'strings_en.json'),
    path.join(__dirname, 'UIConfig.json')
  ).then(function (uiconf) {
    return libQ.all([self.readLink(), self.scan()]).then(function (results) {
      self.fillUIConfig(uiconf, results[0], results[1]);
      return uiconf;
    });
  }).fail(function (err) {
    self.logger.error(LOG + 'getUIConfig failed: ' + err);
    return libQ.reject(err);
  });
};

// Save button of the "Preferred access point" section.
ControllerWifiPreferredAP.prototype.saveSettings = function (data) {
  var self = this;
  var choice = (data && data.preferred_ap && typeof data.preferred_ap.value === 'string') ? data.preferred_ap.value : '';
  var fallback = !(data && data.fallback === false);
  var bssid = '';
  var ssid = '';
  if (choice !== '') {
    bssid = wpaconf.normalizeBssid(choice.substring(0, 17)) || '';
    ssid = choice.substring(18);
    if (!bssid || choice.charAt(17) !== '|' || ssid === '') {
      self.toast('error', 'TOAST_INVALID');
      return libQ.resolve();
    }
  }
  self.config.set('preferred_bssid', bssid);
  self.config.set('preferred_ssid', ssid);
  self.config.set('fallback', fallback);
  self.logger.info(LOG + 'settings saved: ' + (bssid ? bssid + ' (' + ssid + '), fallback ' + fallback : 'no preference'));
  return self.enforce('settings saved').then(function (result) {
    self.toastResult(result);
    return self.refreshUI();
  });
};

// Buttons.
ControllerWifiPreferredAP.prototype.applyNow = function () {
  var self = this;
  return self.enforce('apply button').then(function (result) {
    self.toastResult(result);
    return self.refreshUI();
  });
};

ControllerWifiPreferredAP.prototype.rescan = function () {
  return this.refreshUI();
};

ControllerWifiPreferredAP.prototype.restoreDefault = function () {
  var self = this;
  self.config.set('preferred_bssid', '');
  self.config.set('preferred_ssid', '');
  return self.enforce('restore button').then(function (result) {
    self.toastResult(result);
    return self.refreshUI();
  });
};

// ---------------------------------------------------------------- watching the file

ControllerWifiPreferredAP.prototype.startWatching = function () {
  var self = this;
  if (self.watching) return;
  self.watching = true;
  fs.watchFile(self.confPath, { interval: self.timing.pollMs, persistent: false }, self.onFileStat = function (curr, prev) {
    if (curr.mtimeMs !== prev.mtimeMs || curr.size !== prev.size || curr.ino !== prev.ino) {
      self.logger.info(LOG + 'Wi-Fi file changed');
      self.scheduleCheck('file changed');
    }
  });
};

ControllerWifiPreferredAP.prototype.stopWatching = function () {
  if (!this.watching) return;
  this.watching = false;
  fs.unwatchFile(this.confPath, this.onFileStat);
};

ControllerWifiPreferredAP.prototype.scheduleCheck = function (reason) {
  var self = this;
  if (self.stopped) return;
  clearTimeout(self.debounceTimer);
  self.debounceTimer = setTimeout(function () {
    self.debounceTimer = null;
    self.runCheck(reason);
  }, self.timing.debounceMs);
};

// Waits for Volumio's Wi-Fi connection to settle, then applies the preference if the file needs it.
ControllerWifiPreferredAP.prototype.runCheck = function (reason) {
  var self = this;
  if (self.stopped) return libQ.resolve();
  if (self.checking) {
    self.checkAgain = true;
    return libQ.resolve();
  }
  self.checking = true;
  return self.waitForSettledWifi()
    .then(function (how) {
      if (self.stopped) return null;
      return self.enforce(reason + ', ' + how);
    })
    .fail(function (err) {
      self.logger.error(LOG + 'check failed: ' + err);
    })
    .fin(function () {
      self.checking = false;
      if (self.checkAgain) {
        self.checkAgain = false;
        self.scheduleCheck('changed during check');
      }
    });
};

// Resolves when the Wi-Fi client is connected with an IPv4 address for settleMs, when the Wi-Fi client
// is not running (hotspot, wired only: the file can be changed without disturbing anything), or after
// settleMaxMs. Changing the file and reloading in the middle of Volumio's own connection attempt could
// make it give up and start its hotspot.
ControllerWifiPreferredAP.prototype.waitForSettledWifi = function () {
  var self = this;
  var defer = libQ.defer();
  var start = Date.now();
  var upSince = null;
  var step = function () {
    if (self.stopped) return defer.resolve('stopped');
    self.wpaPids().then(function (pids) {
      if (pids.length === 0) return defer.resolve('Wi-Fi client not running');
      return self.readLink().then(function (link) {
        var now = Date.now();
        if (link.connected && self.hasIPv4()) {
          if (upSince === null) upSince = now;
          if (now - upSince >= self.timing.settleMs) return defer.resolve('connection settled');
        } else {
          upSince = null;
        }
        if (now - start >= self.timing.settleMaxMs) return defer.resolve('gave up waiting for the connection');
        setTimeout(step, self.timing.stepMs);
      });
    }).fail(function (err) {
      defer.resolve('could not check the connection: ' + err);
    });
  };
  step();
  return defer.promise;
};

// ---------------------------------------------------------------- applying

ControllerWifiPreferredAP.prototype.preference = function () {
  var bssid = this.config.get('preferred_bssid') || '';
  if (!bssid) return null;
  return { bssid: bssid, ssid: this.config.get('preferred_ssid') || '', fallback: this.config.get('fallback') !== false };
};

ControllerWifiPreferredAP.prototype.enforce = function (reason) {
  var self = this;
  var pref = self.preference();
  return self.writeAndReload(function (text) { return wpaconf.apply(text, pref); }, reason)
    .then(function (result) {
      self.lastResult = result;
      return result;
    })
    .fail(function (err) {
      self.logger.error(LOG + 'could not update the Wi-Fi file (' + reason + '): ' + err);
      self.lastResult = { status: 'error', changed: false, error: String(err) };
      return self.lastResult;
    });
};

// Reads the file, computes the new text with `transform`, writes it only if it changed and then makes
// the running Wi-Fi client reload it.
ControllerWifiPreferredAP.prototype.writeAndReload = function (transform, reason) {
  var self = this;
  var text;
  try {
    text = fs.readFileSync(self.confPath, 'utf8');
  } catch (e) {
    return libQ.resolve({ status: 'no-file', changed: false });
  }
  var result = transform(text);
  var out = { status: result.status, changed: result.text !== text, reloaded: false };
  if (!out.changed) return libQ.resolve(out);
  return self.writeConf(result.text)
    .then(function () {
      self.logger.info(LOG + 'Wi-Fi file updated (' + reason + ', ' + out.status + ')');
      return self.reloadWpa();
    })
    .then(function (count) {
      out.reloaded = count > 0;
      return out;
    });
};

ControllerWifiPreferredAP.prototype.writeConf = function (text) {
  var self = this;
  try {
    // In place: keeps the file's owner and permissions (Volumio makes it writable for its user).
    fs.writeFileSync(self.confPath, text);
    return libQ.resolve();
  } catch (e) {
    if (e.code !== 'EACCES' && e.code !== 'EPERM') return libQ.reject(e);
    return self.run('/usr/bin/sudo', ['-n', '/usr/bin/tee', self.confPath], text);
  }
};

// The Wi-Fi client Volumio started for this file (not the D-Bus one).
ControllerWifiPreferredAP.prototype.wpaPids = function () {
  var pattern = 'wpa_supplicant .*-c ?' + this.confPath.replace(/[.]/g, '\\.');
  return this.run('/usr/bin/pgrep', ['-f', pattern]).then(function (stdout) {
    return String(stdout).split('\n').map(function (s) { return s.trim(); }).filter(function (s) { return /^\d+$/.test(s); });
  }, function () {
    return []; // pgrep exits 1 when nothing matches
  });
};

// SIGHUP makes wpa_supplicant read its configuration again (the same as `wpa_cli reconfigure`).
ControllerWifiPreferredAP.prototype.reloadWpa = function () {
  var self = this;
  return self.wpaPids().then(function (pids) {
    return libQ.all(pids.map(function (pid) {
      return self.run('/usr/bin/sudo', ['-n', '/bin/kill', '-HUP', pid]);
    })).then(function () {
      if (pids.length) self.logger.info(LOG + 'Wi-Fi client reloaded');
      return pids.length;
    });
  });
};

// ---------------------------------------------------------------- reading the Wi-Fi state

ControllerWifiPreferredAP.prototype.readLink = function () {
  return this.run('/usr/bin/sudo', ['-n', '/sbin/iw', 'dev', this.iface, 'link'])
    .then(iw.parseLink, function () { return { connected: false }; });
};

ControllerWifiPreferredAP.prototype.scan = function () {
  var self = this;
  var iwScan = function (args) { return self.run('/usr/bin/sudo', ['-n', '/sbin/iw', 'dev', self.iface].concat(args)); };
  return iwScan(['scan'])
    .fail(function () { return iwScan(['scan', 'dump']); }) // e.g. busy because the Wi-Fi client is scanning
    .then(function (stdout) {
      self.lastScan = iw.parseScan(stdout);
      return self.lastScan;
    }, function (err) {
      self.logger.error(LOG + 'scan failed: ' + err);
      return self.lastScan;
    });
};

ControllerWifiPreferredAP.prototype.hasIPv4 = function () {
  var list = (this.networkInterfaces() || {})[this.iface] || [];
  return list.some(function (a) { return (a.family === 'IPv4' || a.family === 4) && !a.internal; });
};

// ---------------------------------------------------------------- settings page

ControllerWifiPreferredAP.prototype.fillUIConfig = function (uiconf, link, scanList) {
  var self = this;
  var pref = self.preference();
  var text = '';
  try { text = fs.readFileSync(self.confPath, 'utf8'); } catch (e) { /* shown as not set up */ }
  var saved = wpaconf.inspect(text);

  var item = function (sectionId, id) {
    var section = (uiconf.sections || []).filter(function (s) { return s.id === sectionId; })[0];
    return section ? (section.content || []).filter(function (c) { return c.id === id; })[0] : null;
  };

  // Status.
  var connection = item('section_status', 'status_connection');
  if (connection) connection.value = self.describeConnection(link, pref);
  var file = item('section_status', 'status_file');
  if (file) file.value = self.describeFile(saved, pref);

  // Access points of the networks Volumio has saved, strongest first.
  var select = item('section_preference', 'preferred_ap');
  if (select) {
    var none = { value: '', label: self.t('NO_PREFERENCE') };
    var options = [none];
    var current = none;
    (scanList || []).forEach(function (ap) {
      if (!ap.ssid || saved.networks.indexOf(ap.ssid) === -1) return;
      var option = { value: ap.bssid + '|' + ap.ssid, label: self.describeAp(ap, link) };
      options.push(option);
      if (pref && pref.bssid === ap.bssid && pref.ssid === ap.ssid) current = option;
    });
    if (pref && current === none) {
      current = { value: pref.bssid + '|' + pref.ssid, label: pref.ssid + ' - ' + pref.bssid + ' - ' + self.t('NOT_SEEN') };
      options.push(current);
    }
    select.options = options;
    select.value = current;
  }
  var fallback = item('section_preference', 'fallback');
  if (fallback) fallback.value = !pref || pref.fallback;
};

ControllerWifiPreferredAP.prototype.describeAp = function (ap, link) {
  var parts = [ap.ssid, ap.bssid, [ap.band, ap.channel !== null ? this.t('CHANNEL') + ' ' + ap.channel : ''].join(' ').trim()];
  if (ap.signal !== null) parts.push(ap.signal + ' dBm');
  var label = parts.filter(Boolean).join(' - ');
  if (link && link.connected && link.bssid === ap.bssid) label += ' (' + this.t('CONNECTED_NOW') + ')';
  return label;
};

ControllerWifiPreferredAP.prototype.describeConnection = function (link, pref) {
  if (!link || !link.connected) return this.t('STATUS_NOT_CONNECTED');
  var where = this.describeAp({ ssid: link.ssid, bssid: link.bssid, band: link.band, channel: link.channel, signal: link.signal }, null);
  if (!pref) return this.t('STATUS_CONNECTED', { ap: where });
  if (link.bssid === pref.bssid) return this.t('STATUS_ON_PREFERRED', { ap: where });
  return this.t('STATUS_NOT_ON_PREFERRED', { ap: where, preferred: pref.bssid });
};

ControllerWifiPreferredAP.prototype.describeFile = function (saved, pref) {
  var status = this.lastResult ? this.lastResult.status : null;
  if (status === 'error') return this.t('FILE_ERROR', { error: this.lastResult.error });
  if (!pref) return this.t('FILE_OFF');
  if (saved.preferred && saved.preferred.bssid === pref.bssid) {
    return this.t(saved.fallback ? 'FILE_ACTIVE_FALLBACK' : 'FILE_ACTIVE_ONLY');
  }
  if (saved.networks.indexOf(pref.ssid) === -1) return this.t('FILE_NETWORK_NOT_SAVED', { ssid: pref.ssid });
  if (status === 'custom-bssid') return this.t('FILE_CUSTOM_BSSID');
  return this.t('FILE_PENDING');
};

ControllerWifiPreferredAP.prototype.refreshUI = function () {
  var self = this;
  return self.commandRouter.getUIConfigOnPlugin(CATEGORY, NAME, {})
    .then(function (uiconf) {
      self.commandRouter.broadcastMessage('pushUiConfig', uiconf);
    })
    .fail(function (err) {
      self.logger.error(LOG + 'could not refresh the settings page: ' + err);
      return libQ.resolve();
    });
};

ControllerWifiPreferredAP.prototype.toastResult = function (result) {
  var messages = {
    applied: 'TOAST_APPLIED',
    off: 'TOAST_OFF',
    'network-not-saved': 'TOAST_NETWORK_NOT_SAVED',
    'custom-bssid': 'TOAST_CUSTOM_BSSID',
    'no-file': 'TOAST_NO_FILE',
    invalid: 'TOAST_INVALID',
    error: 'TOAST_ERROR'
  };
  var key = messages[result.status] || 'TOAST_ERROR';
  var type = (result.status === 'applied' || result.status === 'off') ? 'success' : 'error';
  var pref = this.preference();
  this.toast(type, key, { ssid: pref ? pref.ssid : '', error: result.error || '' });
};

ControllerWifiPreferredAP.prototype.toast = function (type, key, vars) {
  this.commandRouter.pushToastMessage(type, this.t('PLUGIN_NAME'), this.t(key, vars));
};

// ---------------------------------------------------------------- translations

ControllerWifiPreferredAP.prototype.languageCode = function () {
  try {
    return this.commandRouter.sharedVars.get('language_code') || 'en';
  } catch (e) {
    return 'en';
  }
};

ControllerWifiPreferredAP.prototype.stringsPath = function (langCode) {
  var candidate = path.join(__dirname, 'i18n', 'strings_' + langCode + '.json');
  return fs.existsSync(candidate) ? candidate : path.join(__dirname, 'i18n', 'strings_en.json');
};

ControllerWifiPreferredAP.prototype.loadStrings = function () {
  var read = function (file) {
    try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { return {}; }
  };
  this.defaultStrings = read(path.join(__dirname, 'i18n', 'strings_en.json'));
  this.strings = read(this.stringsPath(this.languageCode()));
};

ControllerWifiPreferredAP.prototype.t = function (key, vars) {
  if (!this.defaultStrings || Object.keys(this.defaultStrings).length === 0) this.loadStrings();
  var s = this.strings[key] !== undefined ? this.strings[key] : (this.defaultStrings[key] !== undefined ? this.defaultStrings[key] : key);
  Object.keys(vars || {}).forEach(function (k) {
    s = s.split('{' + k + '}').join(String(vars[k]));
  });
  return s;
};

// ---------------------------------------------------------------- helpers

function runCommand(file, args, input) {
  var defer = libQ.defer();
  var child = childProcess.execFile(file, args, { timeout: 20000, maxBuffer: 4 * 1024 * 1024 }, function (err, stdout, stderr) {
    if (err) defer.reject(new Error((stderr || err.message || '').toString().trim()));
    else defer.resolve(stdout);
  });
  if (input !== undefined) child.stdin.end(input);
  return defer.promise;
}
