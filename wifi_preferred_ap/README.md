# Wi-Fi Preferred Access Point (Volumio plugin)

Choose which access point of your Wi-Fi network Volumio connects to: for example the main router
instead of a mesh extender, or the router's 5 GHz radio instead of its 2.4 GHz one.

Volumio only knows the network's name, so it joins whichever access point it hears best. In a mesh
that can be a bad choice: an extender with a strong signal but a poor link back to the router, or
one that doesn't pass on the announcements phones use to find Volumio (volumio.local, Qobuz
Connect, AirPlay), so the player "disappears" from apps on phones connected elsewhere in the house.

## Getting started

1. Install the plugin (Settings > Plugins) and switch it on. Installing it changes nothing.
2. Open its settings. The page scans for access points, which takes a few seconds.
3. Under **Access point**, pick the one you want and press **Save**. Wi-Fi reconnects for a second
   or two.

## Settings

- **Status**: the access point, band, channel and signal Volumio is connected to now, and whether
  the preference is in place.
- **Access point**: the access points of the networks saved in Volumio that were found in a scan,
  strongest first. A mesh or a dual-band router has one entry per radio. Pick one and press Save.
  Choose "None" to let Volumio decide again.
- **Fall back to other access points** (on by default): if the preferred access point can't be
  found, connect to another access point of the same network, and go back to the preferred one
  when it is in range again (checked every 5 minutes, every 30 seconds when the signal is weak).
  When off, Wi-Fi stays disconnected until the preferred access point is back.
- **Scan again**, **Apply now**, **Restore Volumio's default**.

## What it changes on your system

Only one file: `/etc/wpa_supplicant/wpa_supplicant.conf`, Volumio's Wi-Fi settings. Volumio's
entry for the network is replaced by two entries with the same name and password:

1. the entry locked to the chosen access point (`bssid=`), with a priority one higher than Volumio's;
2. (fallback) Volumio's entry as it was, plus `bgscan="simple:30:-70:300"`.

Both carry an `id_str` marker so the plugin can find and remove exactly the lines it added. The
password is copied from Volumio's entry; the plugin never stores it.

Volumio writes this file again when you save Wi-Fi settings and after an update. The plugin
watches it and applies the preference again once Volumio's Wi-Fi connection has been up for a few
seconds, so it never interrupts Volumio while it is connecting (which could make Volumio start its
hotspot). The Wi-Fi client is then told to reload the file, which reconnects for a moment. If the
Wi-Fi client isn't running (hotspot, wired only), the file is just updated.

To undo it:

- **Restore Volumio's default** (or choosing "None") puts back Volumio's own file.
- **Switching the plugin off** puts back Volumio's own file; the choice stays saved and is applied
  again when you switch it on.
- **Uninstalling** puts back Volumio's own file and forgets the choice.

The plugin connects to no server. It uses `iw` (scan and connection status), `pgrep`, and `kill`
(to make the Wi-Fi client reload) and `tee` (only if the file isn't writable) through Volumio's own
sudo rules.

## Limits

- Volumio 4 on a Raspberry Pi, interface `wlan0` (Volumio renames a USB Wi-Fi adapter to `wlan0`).
- An access point's address (BSSID) belongs to one radio. If the router is replaced, choose again.
- Some mesh systems try to move devices between their access points; a locked entry declines that,
  which is the point, but the mesh may show the device as "sticky".
- If Volumio's own entry already contains a `bssid=` line (edited by hand), the plugin leaves it
  alone and says so.

## Development

`npm install`, then `npm test`: the file edits, the `iw` parsers and the plugin against a simulated
Volumio, including a system without Wi-Fi. `v-conf` is a devDependency only: on a Volumio device the
plugin loads Volumio's own copy.
