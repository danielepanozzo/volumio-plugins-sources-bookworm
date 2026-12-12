#!/bin/sh
# Volumio runs this with sh (dash) as root.
set -eu
# Nothing to install: the plugin only uses tools every Volumio has (iw, pgrep, and kill and tee through
# Volumio's sudo rules). It changes nothing until it is enabled and an access point is chosen.
echo "plugininstallend"
