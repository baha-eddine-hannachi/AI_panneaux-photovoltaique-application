# ESP32 MQTT connection test (stage 1)

This staged sketch tests Wi-Fi and authenticated MQTT, then reads a DHT22 on GPIO23, an ACS712 5A current sensor on GPIO34, and a voltage-divider module on ADC1 GPIO35. It publishes device online status every 10 seconds and uses an MQTT Last Will to publish offline status if the connection drops. The dashboard can show the device as connected from this heartbeat. Sensor readings are printed to Serial; this stage does not publish PV telemetry.

## DHT22 wiring

| DHT22 | ESP32 |
|---|---|
| VCC / `+` | 3V3 |
| DATA / `OUT` | GPIO23 |
| GND / `-` | GND |

For a bare 4-pin DHT22 without a breakout board, add a 4.7–10 kΩ pull-up resistor between DATA and 3V3. Breakout modules often include this resistor. Check the labels or datasheet for your exact sensor before wiring.

## ACS712 5A wiring

| ACS712 module | ESP32 / supply |
|---|---|
| `OUT` | GPIO34 |
| `GND` | ESP32 GND (shared ground) |
| `VCC` | Module's specified 5 V supply |

The sketch uses the nominal 185 mV/A sensitivity and a configurable zero-current offset. Calibrate the offset with no current flowing. Check the module output and keep GPIO34 below 3.3 V. Get adult help with panel wiring; disconnect the panel before changing any wiring.

## Voltage sensor wiring (stage 3)

| Voltage-divider module | ESP32 |
|---|---|
| `S` / `OUT` | GPIO35 |
| `GND` | GND |
| `VCC` | Module's specified supply |

GPIO35 is analog input ADC1 on this ESP32; GPIO22 is not an ADC pin. Keep the module output at GPIO35 below 3.3 V. Never connect the panel directly to an ESP32 pin. The sketch assumes `VOLTAGE_DIVIDER_RATIO=5.0`; calibrate it against a meter before trusting readings.

## Configure and upload

1. Copy `mqtt_test_secrets.h.example` to `mqtt_test_secrets.h` and fill in the Wi-Fi password, the PC's LAN IPv4 address, and the device MQTT password from the project's local `.env` configuration.
2. Connect the ESP32 to USB. In this workspace the USB-to-serial adapter was detected on `COM9`; confirm with `arduino-cli board list` before uploading.
3. Install the ESP32 platform and MQTT library once:

   ```powershell
   & 'C:\ArduinoCLI\arduino-cli.exe' core update-index
   & 'C:\ArduinoCLI\arduino-cli.exe' core install esp32:esp32
   & 'C:\ArduinoCLI\arduino-cli.exe' lib install ArduinoMqttClient
   & 'C:\ArduinoCLI\arduino-cli.exe' lib install 'DHT sensor library'
   ```

4. Compile and upload (change the FQBN if `board list` identifies a different ESP32 variant):

   ```powershell
   & 'C:\ArduinoCLI\arduino-cli.exe' compile --fqbn esp32:esp32:esp32 'C:\Users\Dell\Documents\AI_panneaux photovoltaique\pv-monitor\firmware\esp32\mqtt_test'
   & 'C:\ArduinoCLI\arduino-cli.exe' upload -p COM9 --fqbn esp32:esp32:esp32:UploadSpeed=115200 'C:\Users\Dell\Documents\AI_panneaux photovoltaique\pv-monitor\firmware\esp32\mqtt_test'
   & 'C:\ArduinoCLI\arduino-cli.exe' monitor -p COM9 -c baudrate=115200
   ```

The ESP32 and Docker host must be on the same LAN. Mosquitto must be running with port `1883` published, and the Windows firewall must allow local connections to that port. Open Serial Monitor at `115200` baud to see voltage, current, DHT22 temperature, and humidity. The dashboard shows MQTT online status; PV readings are sent by the full telemetry sketch (`pv_node`) after sensors are calibrated. The project currently has no irradiance sensor, so the ML service cannot make daytime classifications from real panel readings.

If upload reports a flash communication error, disconnect all sensor wires and modules so only USB is connected. Try a known data-capable USB cable and hold the board's `BOOT` button while starting the upload; release it after the connection begins.
