#include <Arduino.h>
#include <DHT.h>
#include <ArduinoMqttClient.h>
#include <WiFi.h>
#include <time.h>

#include "pv_node_secrets.h"

#ifndef VOLTAGE_DIVIDER_RATIO
#define VOLTAGE_DIVIDER_RATIO 5.0f
#endif
#ifndef ACS712_SENSITIVITY_MV_PER_A
#define ACS712_SENSITIVITY_MV_PER_A 185.0f
#endif
#ifndef ACS712_ZERO_MV
#define ACS712_ZERO_MV 2500.0f
#endif

static constexpr uint8_t PIN_VOLTAGE = 35;
static constexpr uint8_t PIN_CURRENT = 34;
static constexpr uint8_t PIN_DHT = 23;
static constexpr uint32_t SAMPLE_PERIOD_MS = 1000;
static constexpr uint32_t DHT_PERIOD_MS = 2200;
static constexpr char FIRMWARE_VERSION[] = "1.0.0";

DHT dht(PIN_DHT, DHT22);
WiFiClient network;
MqttClient mqtt(network);

char topicTelemetry[96];
char topicStatus[96];
uint32_t sequenceNumber = 0;
uint32_t lastSampleMs = 0;
uint32_t lastDhtMs = 0;
float lastTemperatureC = NAN;

uint32_t averageMilliVolts(uint8_t pin) {
  uint32_t sum = 0;
  constexpr uint8_t samples = 32;
  for (uint8_t n = 0; n < samples; ++n) {
    sum += analogReadMilliVolts(pin);
    delayMicroseconds(250);
  }
  return sum / samples;
}

void publishStatus(bool online) {
  char body[24];
  snprintf(body, sizeof(body), "{\"online\":%s}", online ? "true" : "false");
  const size_t size = strlen(body);
  if (mqtt.beginMessage(topicStatus, size, true, 1) == 0) return;
  mqtt.print(body);
  mqtt.endMessage();
}

void connectWifi() {
  if (WiFi.status() == WL_CONNECTED) return;
  WiFi.mode(WIFI_STA);
  WiFi.begin(WIFI_SSID, WIFI_PASSWORD);
  while (WiFi.status() != WL_CONNECTED) delay(500);
  // NTP supplies Unix seconds required by the backend telemetry schema.
  configTime(0, 0, "pool.ntp.org", "time.nist.gov");
}

void connectMqtt() {
  if (mqtt.connected()) return;
  while (!mqtt.connected()) {
    const String clientId = String(MQTT_DEVICE_ID) + "-" + String((uint32_t)ESP.getEfuseMac(), HEX);
    mqtt.setId(clientId);
    mqtt.setUsernamePassword(MQTT_USERNAME, MQTT_PASSWORD);
    const char will[] = "{\"online\":false}";
    mqtt.beginWill(topicStatus, sizeof(will) - 1, true, 1);
    mqtt.print(will);
    mqtt.endWill();
    if (mqtt.connect(MQTT_HOST, MQTT_PORT)) {
      publishStatus(true);
      return;
    }
    Serial.printf("MQTT connect failed (code %d); retrying.\n", mqtt.connectError());
    delay(1500);
  }
}

void publishTelemetry() {
  const float voltageV = (averageMilliVolts(PIN_VOLTAGE) * VOLTAGE_DIVIDER_RATIO) / 1000.0f;
  const float currentSensorMv = (float)averageMilliVolts(PIN_CURRENT);
  const float currentA = (currentSensorMv - ACS712_ZERO_MV) / ACS712_SENSITIVITY_MV_PER_A;
  const float powerW = voltageV * currentA;

  const uint32_t nowMs = millis();
  if (nowMs - lastDhtMs >= DHT_PERIOD_MS || isnan(lastTemperatureC)) {
    const float t = dht.readTemperature();
    if (!isnan(t)) lastTemperatureC = t;
    lastDhtMs = nowMs;
  }
  if (isnan(lastTemperatureC)) {
    Serial.println("Waiting for a valid DHT22 reading; skipping telemetry.");
    return;
  }

  const time_t epoch = time(nullptr);
  if (epoch < 1700000000) {
    Serial.println("Waiting for NTP clock; skipping telemetry.");
    return;
  }
  const uint32_t timestamp = (uint32_t)epoch;
  char payload[256];
  // g=0 is the documented "irradiance not measured" sentinel. Do not train ML
  // from these rows as if they contained measured irradiance.
  snprintf(payload, sizeof(payload),
    "{\"ts\":%lu,\"v\":%.3f,\"i\":%.4f,\"g\":0,\"t\":%.2f,\"p\":%.4f,\"fw\":\"%s\"}",
    (unsigned long)timestamp, voltageV, currentA, lastTemperatureC, powerW, FIRMWARE_VERSION);

  const size_t payloadSize = strlen(payload);
  if (mqtt.beginMessage(topicTelemetry, payloadSize, false, 1) == 0) {
    Serial.println("MQTT publish could not start; message skipped.");
    return;
  }
  mqtt.print(payload);
  if (mqtt.endMessage() != 1) {
    Serial.println("MQTT publish failed.");
    return;
  }
  ++sequenceNumber;
  Serial.printf("seq=%lu V=%.3f I=%.4f P=%.4f T=%.2f C\n",
    (unsigned long)sequenceNumber, voltageV, currentA, powerW, lastTemperatureC);
}

void setup() {
  Serial.begin(115200);
  analogReadResolution(12);
  analogSetPinAttenuation(PIN_VOLTAGE, ADC_11db);
  analogSetPinAttenuation(PIN_CURRENT, ADC_11db);
  dht.begin();

  snprintf(topicTelemetry, sizeof(topicTelemetry), "pv/%s/%s/telemetry", MQTT_SITE_ID, MQTT_DEVICE_ID);
  snprintf(topicStatus, sizeof(topicStatus), "pv/%s/%s/status", MQTT_SITE_ID, MQTT_DEVICE_ID);
  mqtt.setKeepAliveInterval(30);
  mqtt.setConnectionTimeout(5000);
}

void loop() {
  connectWifi();
  connectMqtt();
  mqtt.poll();

  const uint32_t now = millis();
  if (now - lastSampleMs >= SAMPLE_PERIOD_MS) {
    lastSampleMs = now;
    publishTelemetry();
  }
  delay(5);
}
