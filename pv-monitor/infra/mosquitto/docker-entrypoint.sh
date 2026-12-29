#!/bin/sh
# Builds the password file from MQTT_BACKEND_PASSWORD and MQTT_DEVICES ("esp32-01:secret,esp32-02:secret").
set -eu
umask 077   # the password file is never world-readable, even briefly
P=/mosquitto/config/passwd
: > "$P"
mosquitto_passwd -b "$P" backend "${MQTT_BACKEND_PASSWORD:?MQTT_BACKEND_PASSWORD is required}"
OLDIFS=$IFS; IFS=','
for pair in ${MQTT_DEVICES:-}; do
  user=${pair%%:*}; pass=${pair#*:}
  [ -n "$user" ] && [ -n "$pass" ] && mosquitto_passwd -b "$P" "$user" "$pass"
done
IFS=$OLDIFS
chmod 0700 "$P"; chown mosquitto:mosquitto "$P" 2>/dev/null || true
exec mosquitto -c /mosquitto/config/mosquitto.conf
