# ESP32 panel firmware setup

## Current connections

| Signal | ESP32 | Notes |
|---|---:|---|
| Voltage module `S` | GPIO 35 | Common 0–25 V module is usually a 5:1 divider; panel Voc is 8.64 V. Calibrate the actual board before recording real data. |
| ACS712 5A `OUT` | GPIO 34 | Nominal sensitivity is 185 mV/A. Power the module from its required 5 V supply, share ground with ESP32, calibrate the zero-current offset, and verify output stays below 3.3 V. For this 0.55 A panel the ACS712 is a low-resolution choice; INA219/INA226 is preferred. |
| DHT22 data | GPIO 23 | Firmware samples it every 2.2 seconds and reuses the last valid air-temperature reading for intervening 1-second MQTT messages. A DS18B20 on the rear of the module is preferred for panel temperature. |
| Irradiance | Not connected | The current sensor is not an irradiance sensor. Firmware sends `g: 0` as an explicit unavailable/night sentinel until a calibrated reference cell is attached. The ML service declines daytime inference if irradiance is absent. |

## ADC and calibration notes

ESP32 GPIO inputs are not 5 V tolerant. The pictured voltage divider gives about 1.73 V from 8.64 V if its ratio is 5:1. Verify the board's output and actual panel Voc with a meter before connecting `S` to the ESP32. The ACS712 output is centered around half its supply at zero current; the firmware uses a configurable sensitivity and zero offset. The 5 A version has a nominal sensitivity of 185 mV/A. Do not use a guessed sensitivity as a calibrated measurement. For the low-current panel, use an INA219/INA226 if available.

Keep panel current within the panel's stated 0.55 A Isc and use a suitable fuse. Do not perform the short-circuit fault experiment with the panel; use simulator mode for that presentation scenario.

## Build settings

Firmware source: `firmware/esp32/pv_node/pv_node.ino`. It uses the Arduino-ESP32 3.x core, Adafruit DHT sensor library, and ArduinoMqttClient. Credentials are read from the ignored local file `pv_node_secrets.h` beside the sketch. If setting up a fresh copy, duplicate `pv_node_secrets.h.example` in that same folder and fill in local Wi-Fi/MQTT values. The MQTT destination is `10.210.189.35:1883`, topic `pv/site1/panel1/telemetry`. The firmware publishes QoS 1 telemetry every second, with an online/offline status message and Unix timestamps from NTP.

Arduino IDE libraries: install **DHT sensor library by Adafruit** (and its Adafruit Unified Sensor dependency) and **ArduinoMqttClient**. Select your ESP32 board, ensure `pv_node_secrets.h` is beside the sketch, calibrate the constants, then compile and upload. `pv_node_secrets.h` is ignored by Git.

Before using real data, set the voltage divider ratio and ACS712 sensitivity/zero offset in `pv_node_secrets.h`, calibrate against a meter/reference, and add a calibrated irradiance sensor. The ACS712 output goes to GPIO34 only after confirming it stays within the ESP32 input range; the ESP32 GPIO is not 5 V tolerant. Power the sensor module at 5 V only if that is the board's required supply and join grounds. Never connect the panel while changing wiring. Until readings are calibrated and irradiance is measured, this is an integration check, not model-ready training data. The saved notebook models remain unavailable for this panel until they are retrained against compatible measurements.
