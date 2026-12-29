#include <Arduino.h>
#include <ArduinoMqttClient.h>
#include <DHT.h>
#include <WiFi.h>

#include "mqtt_test_secrets.h"

#ifndef VOLTAGE_DIVIDER_RATIO
#define VOLTAGE_DIVIDER_RATIO 5.0f
#endif
#ifndef ACS712_SENSITIVITY_MV_PER_A
#define ACS712_SENSITIVITY_MV_PER_A 185.0f
#endif
#ifndef ACS712_ZERO_MV
#define ACS712_ZERO_MV 2500.0f
#endif

static constexpr uint8_t PIN_VOLTAGE = 35; // ADC1_CH7 on the classic ESP32
static constexpr uint8_t PIN_CURRENT = 34; // ACS712 analog output
static constexpr uint8_t PIN_DHT = 23;

WiFiClient network;
MqttClient mqtt(network);
DHT dht(PIN_DHT, DHT22);

char statusTopic[96];
uint32_t lastDhtReadMs = 0;
uint32_t lastStatusPublishMs = 0;
constexpr uint32_t SENSOR_READ_INTERVAL_MS = 2500;
constexpr uint32_t STATUS_PUBLISH_INTERVAL_MS = 10000;

uint32_t averageMilliVolts(uint8_t pin) {
  uint32_t sum = 0;
  constexpr uint8_t samples = 32;
  for (uint8_t n = 0; n < samples; ++n) {
    sum += analogReadMilliVolts(pin);
    delayMicroseconds(250);
  }
  return sum / samples;
}

void connectWiFi() {
  if (WiFi.status() == WL_CONNECTED) return;

  WiFi.mode(WIFI_STA);
  WiFi.begin(WIFI_SSID, WIFI_PASSWORD);
  Serial.print("Connecting to Wi-Fi");
  while (WiFi.status() != WL_CONNECTED) {
    delay(500);
    Serial.print('.');
  }

  Serial.println(" connected");
  Serial.print("ESP32 IP: ");
  Serial.println(WiFi.localIP());
}

bool publishStatus(const char *payload) {
  const size_t payloadSize = strlen(payload);
  if (mqtt.beginMessage(statusTopic, payloadSize, true, 1) == 0) return false;
  mqtt.print(payload);
  return mqtt.endMessage() == 1;
}

void connectMQTT() {
  while (!mqtt.connected()) {
    const String clientId = String(MQTT_DEVICE_ID) + "-" +
                            String((uint32_t)ESP.getEfuseMac(), HEX);
    mqtt.setId(clientId);
    mqtt.setUsernamePassword(MQTT_USERNAME, MQTT_PASSWORD);

    const char willMessage[] = "{\"online\":false}";
    mqtt.beginWill(statusTopic, sizeof(willMessage) - 1, true, 1);
    mqtt.print(willMessage);
    mqtt.endWill();

    Serial.print("Connecting to MQTT...");
    if (mqtt.connect(MQTT_HOST, MQTT_PORT)) {
      Serial.println(" connected");
      if (publishStatus("{\"online\":true}")) {
        Serial.print("Online status published to ");
        Serial.println(statusTopic);
        lastStatusPublishMs = millis();
      } else {
        Serial.println("Could not publish online status.");
      }
    } else {
      Serial.print(" failed, error code ");
      Serial.println(mqtt.connectError());
      delay(2000);
    }
  }
}

void readSensors() {
  const uint32_t now = millis();
  if (now - lastDhtReadMs < SENSOR_READ_INTERVAL_MS) return;
  lastDhtReadMs = now;

  const float voltageAtPinV = averageMilliVolts(PIN_VOLTAGE) / 1000.0f;
  const float panelVoltageV = voltageAtPinV * VOLTAGE_DIVIDER_RATIO;
  Serial.print("Voltage: ");
  Serial.print(panelVoltageV, 2);
  Serial.print(" V | ");

  const float currentSensorMv = (float)averageMilliVolts(PIN_CURRENT);
  const float currentA = (currentSensorMv - ACS712_ZERO_MV) / ACS712_SENSITIVITY_MV_PER_A;
  Serial.print("Current: ");
  Serial.print(currentA, 3);
  Serial.print(" A | ");

  const float humidity = dht.readHumidity();
  const float temperatureC = dht.readTemperature();
  if (isnan(humidity) || isnan(temperatureC)) {
    Serial.println("DHT22 read failed; check DATA on GPIO23, power, and GND.");
    return;
  }

  Serial.print("DHT22: ");
  Serial.print(temperatureC, 1);
  Serial.print(" C | humidity: ");
  Serial.print(humidity, 1);
  Serial.println(" %");
}

void setup() {
  Serial.begin(115200);
  analogReadResolution(12);
  analogSetPinAttenuation(PIN_VOLTAGE, ADC_11db);
  analogSetPinAttenuation(PIN_CURRENT, ADC_11db);
  dht.begin();
  snprintf(statusTopic, sizeof(statusTopic), "pv/%s/%s/status",
           MQTT_SITE_ID, MQTT_DEVICE_ID);
  mqtt.setKeepAliveInterval(30);
  mqtt.setConnectionTimeout(5000);
}

void loop() {
  connectWiFi();
  connectMQTT();
  mqtt.poll();
  if (millis() - lastStatusPublishMs >= STATUS_PUBLISH_INTERVAL_MS) {
    if (publishStatus("{\"online\":true}")) lastStatusPublishMs = millis();
  }
  readSensors();
  delay(10);
}
