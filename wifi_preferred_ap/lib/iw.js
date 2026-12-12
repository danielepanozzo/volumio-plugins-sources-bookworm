'use strict';

// Parsers for the output of `iw dev <if> link` and `iw dev <if> scan` (no I/O).

function bandAndChannel(freq) {
  var f = Math.round(Number(freq));
  if (!f) return { band: '', channel: null };
  if (f === 2484) return { band: '2.4 GHz', channel: 14 };
  if (f >= 2412 && f < 2484) return { band: '2.4 GHz', channel: (f - 2407) / 5 };
  if (f >= 5150 && f <= 5895) return { band: '5 GHz', channel: (f - 5000) / 5 };
  if (f >= 5925 && f <= 7125) return { band: '6 GHz', channel: (f - 5950) / 5 };
  return { band: '', channel: null };
}

// iw prints non-printable SSID bytes as \xNN.
function unescapeSsid(s) {
  var bytes = [];
  for (var i = 0; i < s.length; i++) {
    if (s.charAt(i) === '\\' && s.charAt(i + 1) === 'x' && /^[0-9a-fA-F]{2}$/.test(s.substr(i + 2, 2))) {
      bytes.push(parseInt(s.substr(i + 2, 2), 16));
      i += 3;
    } else {
      var b = Buffer.from(s.charAt(i), 'utf8');
      for (var j = 0; j < b.length; j++) bytes.push(b[j]);
    }
  }
  return Buffer.from(bytes).toString('utf8');
}

// `iw dev wlan0 link` -> { connected, bssid, ssid, freq, signal, band, channel }
function parseLink(text) {
  var m = /^Connected to ([0-9a-fA-F:]{17})/m.exec(String(text));
  if (!m) return { connected: false };
  var info = { connected: true, bssid: m[1].toLowerCase(), ssid: null, freq: null, signal: null };
  var ssid = /^\s*SSID: (.*)$/m.exec(text);
  if (ssid) info.ssid = unescapeSsid(ssid[1]);
  var freq = /^\s*freq: ([0-9.]+)/m.exec(text);
  if (freq) info.freq = Math.round(Number(freq[1]));
  var signal = /^\s*signal: (-?[0-9.]+) dBm/m.exec(text);
  if (signal) info.signal = Math.round(Number(signal[1]));
  var bc = bandAndChannel(info.freq);
  info.band = bc.band;
  info.channel = bc.channel;
  return info;
}

// `iw dev wlan0 scan` -> [{ bssid, ssid, freq, signal, band, channel, associated }], strongest first.
function parseScan(text) {
  var list = [];
  var cur = null;
  String(text).split('\n').forEach(function (line) {
    var bss = /^BSS ([0-9a-fA-F:]{17})/.exec(line);
    if (bss) {
      cur = { bssid: bss[1].toLowerCase(), ssid: '', freq: null, signal: null, associated: /-- associated/.test(line) };
      list.push(cur);
      return;
    }
    if (!cur) return;
    var m;
    if ((m = /^\tfreq: ([0-9.]+)/.exec(line))) cur.freq = Math.round(Number(m[1]));
    else if ((m = /^\tsignal: (-?[0-9.]+) dBm/.exec(line))) cur.signal = Math.round(Number(m[1]));
    else if ((m = /^\tSSID: (.*)$/.exec(line))) cur.ssid = unescapeSsid(m[1]);
  });
  list.forEach(function (ap) {
    var bc = bandAndChannel(ap.freq);
    ap.band = bc.band;
    ap.channel = bc.channel;
  });
  list.sort(function (a, b) { return (b.signal === null ? -999 : b.signal) - (a.signal === null ? -999 : a.signal); });
  return list;
}

module.exports = { parseLink: parseLink, parseScan: parseScan, bandAndChannel: bandAndChannel };
