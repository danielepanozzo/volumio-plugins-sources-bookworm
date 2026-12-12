'use strict';

// Pure functions on the text of wpa_supplicant.conf (no I/O), so they can be tested anywhere.
//
// Volumio writes one network={...} entry per saved network. To prefer one access point (BSSID) of a
// network, the entry for that network is replaced by two entries:
//   1. the same entry locked to the access point:   + bssid=<ap>, priority raised by one, + id_str marker
//   2. (optional fallback) the entry as Volumio wrote it, + bgscan, + id_str marker
// wpa_supplicant picks the highest priority entry it can see, so it uses the preferred access point
// when it is in range and any access point of the network otherwise; bgscan makes it look for the
// preferred one again while it is on the fallback. Only lines this module adds are ever removed, so
// restoring gives back exactly what Volumio wrote.

var ID_PRIMARY = 'id_str="wifi_preferred_ap"';
var ID_FALLBACK = 'id_str="wifi_preferred_ap_fallback"';
var BGSCAN = 'bgscan="simple:30:-70:300"';
var BSSID_RE = /^[0-9a-f]{2}(:[0-9a-f]{2}){5}$/;

function normalizeBssid(bssid) {
  if (typeof bssid !== 'string') return null;
  var b = bssid.trim().toLowerCase();
  return BSSID_RE.test(b) ? b : null;
}

// Splits the file into text lines outside network blocks and network blocks (arrays of lines,
// including the opening "network={" and the closing "}").
function parse(text) {
  var lines = String(text).split('\n');
  var items = [];
  var block = null;
  for (var i = 0; i < lines.length; i++) {
    var line = lines[i];
    if (block === null) {
      if (/^\s*network\s*=\s*\{\s*$/.test(line)) {
        block = [line];
      } else {
        items.push({ type: 'text', line: line });
      }
    } else {
      block.push(line);
      if (/^\s*\}\s*$/.test(line)) {
        items.push({ type: 'network', lines: block });
        block = null;
      }
    }
  }
  if (block !== null) {
    // Unterminated block: keep it as plain text so it is written back unchanged.
    for (var j = 0; j < block.length; j++) items.push({ type: 'text', line: block[j] });
  }
  return items;
}

function serialize(items) {
  var out = [];
  items.forEach(function (item) {
    if (item.type === 'text') out.push(item.line);
    else Array.prototype.push.apply(out, item.lines);
  });
  return out.join('\n');
}

function trimmed(line) {
  return line.replace(/\r$/, '').trim();
}

function getValue(lines, key) {
  for (var i = 1; i < lines.length - 1; i++) {
    var t = trimmed(lines[i]);
    if (t.indexOf(key + '=') === 0) return t.substring(key.length + 1);
  }
  return null;
}

function hasLine(lines, exact) {
  for (var i = 1; i < lines.length - 1; i++) {
    if (trimmed(lines[i]) === exact) return true;
  }
  return false;
}

function withoutLines(lines, predicate) {
  var out = [lines[0]];
  for (var i = 1; i < lines.length - 1; i++) {
    if (!predicate(trimmed(lines[i]))) out.push(lines[i]);
  }
  out.push(lines[lines.length - 1]);
  return out;
}

// Inserts lines just before the closing brace.
function withLines(lines, extra) {
  return lines.slice(0, lines.length - 1).concat(extra, [lines[lines.length - 1]]);
}

// The network name of an entry, as text ("ssid" is quoted text or hex in wpa_supplicant.conf).
function ssidOf(lines) {
  var v = getValue(lines, 'ssid');
  if (v === null) return null;
  if (v.length >= 2 && v.charAt(0) === '"' && v.charAt(v.length - 1) === '"') return v.substring(1, v.length - 1);
  if (/^[0-9a-fA-F]+$/.test(v) && v.length % 2 === 0) return Buffer.from(v, 'hex').toString('utf8');
  return v;
}

function isPrimary(lines) { return hasLine(lines, ID_PRIMARY); }
function isFallback(lines) { return hasLine(lines, ID_FALLBACK); }

// Gives back the file as Volumio wrote it: drops the locked entry when a fallback entry for the same
// network exists, and removes the lines this module added.
function restore(text) {
  var items = parse(text);
  var fallbackSsids = {};
  items.forEach(function (item) {
    if (item.type === 'network' && isFallback(item.lines)) fallbackSsids[ssidOf(item.lines)] = true;
  });
  var out = [];
  items.forEach(function (item) {
    if (item.type !== 'network') { out.push(item); return; }
    var lines = item.lines;
    if (isPrimary(lines)) {
      if (fallbackSsids[ssidOf(lines)]) return; // the fallback entry is the original one
      // No fallback: the original is this entry without the lines added to it (its priority was not changed).
      lines = withoutLines(lines, function (t) { return t === ID_PRIMARY || t.indexOf('bssid=') === 0; });
    } else if (isFallback(lines)) {
      lines = withoutLines(lines, function (t) { return t === ID_FALLBACK || t === BGSCAN; });
    }
    out.push({ type: 'network', lines: lines });
  });
  return serialize(out);
}

// Describes what the file currently contains.
function inspect(text) {
  var items = parse(text);
  var networks = [];
  var preferred = null;
  var fallback = false;
  items.forEach(function (item) {
    if (item.type !== 'network') return;
    var ssid = ssidOf(item.lines);
    if (isPrimary(item.lines)) {
      preferred = { ssid: ssid, bssid: normalizeBssid(getValue(item.lines, 'bssid') || '') };
    } else if (isFallback(item.lines)) {
      fallback = true;
      networks.push(ssid);
    } else {
      networks.push(ssid);
    }
  });
  if (preferred && !fallback && networks.indexOf(preferred.ssid) === -1) networks.push(preferred.ssid);
  return { networks: networks, preferred: preferred, fallback: preferred ? fallback : false };
}

// Returns { text, changed, status } with the preference applied to the entry of network `ssid`.
// status: 'applied' (text is the wanted file, changed or not), 'off' (no preference: Volumio's file),
// 'network-not-saved' (Volumio has no entry for that network: Volumio's file is kept),
// 'custom-bssid' (Volumio's entry already has a bssid line: left alone), 'invalid' (bad arguments).
function apply(text, opts) {
  var original = String(text);
  var base = restore(original);
  var result = function (newText, status) {
    return { text: newText, changed: newText !== original, status: status };
  };
  if (!opts || !opts.bssid) return result(base, 'off');
  var bssid = normalizeBssid(opts.bssid);
  if (!bssid || typeof opts.ssid !== 'string' || opts.ssid === '') return { text: original, changed: false, status: 'invalid' };

  var items = parse(base);
  var index = -1;
  for (var i = 0; i < items.length; i++) {
    if (items[i].type === 'network' && ssidOf(items[i].lines) === opts.ssid) { index = i; break; }
  }
  if (index === -1) return result(base, 'network-not-saved');
  var entry = items[index].lines;
  if (getValue(entry, 'bssid') !== null) return result(base, 'custom-bssid');

  var replacement = [];
  if (opts.fallback) {
    var priority = parseInt(getValue(entry, 'priority') || '0', 10);
    if (isNaN(priority)) priority = 0;
    var raised = withoutLines(entry, function (t) { return t.indexOf('priority=') === 0; });
    replacement.push({ type: 'network', lines: withLines(raised, ['bssid=' + bssid, 'priority=' + (priority + 1), ID_PRIMARY]) });
    var extra = getValue(entry, 'bgscan') === null ? [BGSCAN, ID_FALLBACK] : [ID_FALLBACK];
    replacement.push({ type: 'network', lines: withLines(entry, extra) });
  } else {
    replacement.push({ type: 'network', lines: withLines(entry, ['bssid=' + bssid, ID_PRIMARY]) });
  }
  var out = items.slice(0, index).concat(replacement, items.slice(index + 1));
  var newText = serialize(out);

  // Self-check before anything is written: restoring must give back Volumio's file exactly.
  if (restore(newText) !== base) return { text: original, changed: false, status: 'invalid' };
  return result(newText, 'applied');
}

module.exports = {
  apply: apply,
  restore: restore,
  inspect: inspect,
  parse: parse,
  ssidOf: ssidOf,
  normalizeBssid: normalizeBssid,
  BGSCAN: BGSCAN
};
