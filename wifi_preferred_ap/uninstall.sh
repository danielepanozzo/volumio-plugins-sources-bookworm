#!/bin/sh
# Volumio runs this with sh (dash) as root.
set -eu
# Nothing to remove: Volumio stops the plugin before running this script, and stopping it already put
# back Volumio's own Wi-Fi settings (/etc/wpa_supplicant/wpa_supplicant.conf).
echo "pluginuninstallend"
