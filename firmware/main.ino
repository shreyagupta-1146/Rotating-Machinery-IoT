/*
 * IoT-Enabled Predictive Maintenance System (v2 - SENSOR LOGIC FIXED)
 * Hardware: ESP32 + ADXL345 + MAX4466 + SSD1306 OLED + Relay
 *
 * WHAT CHANGED FROM v1 (and WHY):
 * -------------------------------------------------------------------
 * 1. VIBRATION: Old code computed sqrt(x²+y²+z²)/9.81, which always
 *    includes the constant 1g of gravity -> stuck at ~1.0 forever.
 *    NEW: we take a fast burst of samples and compute the STANDARD
 *    DEVIATION of the acceleration magnitude. That removes the steady
 *    gravity component and leaves only the *vibration* (the AC part).
 *    At rest this is ~0g; shaking raises it. This is a real RMS of the
 *    vibration signal.
 *
 * 2. NOISE: Old code did a single analogRead() + map() -> meaningless,
 *    it just read the mic's idle bias voltage. NEW: we sample the mic
 *    for a short window, measure peak-to-peak amplitude (the actual
 *    sound swing), then express it on a RELATIVE decibel scale using
 *    20*log10(). It is NOT calibrated SPL (no reference meter), so it
 *    is labelled "dB(rel)". This is honest and defensible in a viva.
 *
 * 3. THRESHOLDS recalibrated for the new (gravity-free) vibration value.
 *    YOU STILL NEED TO TUNE THESE on your own board (see CALIBRATION).
 *
 * 4. Field 4 now sends a NUMERIC status code (0/1/2) so the ThingSpeak
 *    chart actually plots instead of staying blank. Text stays on OLED.
 */

#include <WiFi.h>
#include <HTTPClient.h>
#include <Wire.h>
#include <math.h>

#include <Adafruit_ADXL345_U.h>
#include <Adafruit_Sensor.h>
#include <Adafruit_GFX.h>
#include <Adafruit_SSD1306.h>

// ================= 🔧 CONFIGURATION =================
const char* ssid            = "Shreya's S24";        // ⚠️ your WiFi
const char* password        = "Shreya010";           // ⚠️ your password
const char* thingspeakApiKey = "IPVIVCD19XQ47DQD";   // ⚠️ ThingSpeak WRITE key
const char* thingspeakServer = "api.thingspeak.com";

// Pin Definitions
#define MIC_PIN   34
#define RELAY_PIN 23
#define OLED_ADDR 0x3C

// ================= ⚙️ CALIBRATION =================
// Vibration thresholds in g, measured AFTER gravity is removed.
// At rest the value should sit near 0 (typically 0.00-0.05g of noise).
// HOW TO TUNE: open Serial Monitor, leave the board still and note the
// resting value, then shake it and note the value. Set HEALTHY_MAX a
// little above the resting noise, and WARNING_MAX where you want the
// CRITICAL alarm (relay) to trigger.
const float HEALTHY_MAX = 0.08;   // below this = HEALTHY
const float WARNING_MAX = 0.30;   // above this = CRITICAL
const float VIB_FULL_SCALE = 0.50; // value treated as "0% health"

// Sampling settings
const int   VIB_SAMPLES   = 80;    // accel samples per reading (burst)
const int   MIC_WINDOW_MS = 50;    // mic listening window (ms)

// Thresholds
Adafruit_ADXL345_Unified accel = Adafruit_ADXL345_Unified(12345);
Adafruit_SSD1306 display(128, 64, &Wire, -1);

unsigned long lastUploadTime = 0;
const unsigned long UPLOAD_INTERVAL = 20000;

// ================= SETUP =================
void setup() {
  Serial.begin(115200);
  Wire.begin(21, 22);

  if (!display.begin(SSD1306_SWITCHCAPVCC, OLED_ADDR)) {
    Serial.println(F("OLED Failed"));
    while (true);
  }
  display.clearDisplay();
  display.setTextColor(SSD1306_WHITE);
  display.setTextSize(1);
  display.setCursor(0, 0);
  display.println("Initializing...");
  display.display();

  if (!accel.begin()) {
    Serial.println("ADXL345 Not Found!");
    while (true);
  }
  accel.setRange(ADXL345_RANGE_16_G);

  pinMode(RELAY_PIN, OUTPUT);
  digitalWrite(RELAY_PIN, HIGH);   // relay OFF (active-LOW board)

  connectWiFi();

  display.clearDisplay();
  display.setCursor(0, 0);
  display.println("System Ready!");
  display.display();
  Serial.println("System Initialized");
}

// ================= LOOP =================
void loop() {
  if (WiFi.status() != WL_CONNECTED) {
    connectWiFi();
  }

  float vibration = readVibration();   // g, gravity removed
  float noiseDb   = readNoiseDb();     // relative dB

  if (isnan(vibration)) {
    delay(500);
    return;
  }

  // Determine status + numeric code (for ThingSpeak plotting)
  String status = "HEALTHY";
  int statusCode = 0;
  if (vibration > WARNING_MAX)      { status = "CRITICAL"; statusCode = 2; }
  else if (vibration > HEALTHY_MAX) { status = "WARNING";  statusCode = 1; }

  // Debug line — watch this in Serial Monitor to calibrate thresholds
  Serial.printf("VIB: %.3f g | NOISE: %.1f dB(rel) | %s\n",
                vibration, noiseDb, status.c_str());

  updateOLED(vibration, noiseDb, status);

  // Relay ON only when CRITICAL
  digitalWrite(RELAY_PIN, (statusCode == 2) ? LOW : HIGH);

  unsigned long currentMillis = millis();
  if (currentMillis - lastUploadTime >= UPLOAD_INTERVAL) {
    uploadToThingSpeak(vibration, noiseDb, statusCode);
    lastUploadTime = currentMillis;
  }

  delay(500);
}

// ================= SENSOR FUNCTIONS =================

// Vibration RMS with gravity removed.
// We collect a burst of magnitude samples, then compute the standard
// deviation: sqrt( mean(m²) - mean(m)² ). The mean term IS gravity, so
// subtracting it leaves only the dynamic (vibration) component.
float readVibration() {
  sensors_event_t event;
  double sum = 0.0, sumSq = 0.0;

  for (int i = 0; i < VIB_SAMPLES; i++) {
    accel.getEvent(&event);
    double m = sqrt(event.acceleration.x * event.acceleration.x +
                    event.acceleration.y * event.acceleration.y +
                    event.acceleration.z * event.acceleration.z); // m/s²
    sum   += m;
    sumSq += m * m;
    delayMicroseconds(500); // ~80 samples spread over the loop
  }

  double mean = sum / VIB_SAMPLES;
  double variance = (sumSq / VIB_SAMPLES) - (mean * mean);
  if (variance < 0) variance = 0;          // guard float error
  double rmsAccel = sqrt(variance);        // m/s² of vibration only

  return (float)(rmsAccel / 9.81);         // convert to g
}

// Relative sound level from MAX4466.
// Sound is the oscillation around the bias, so we sample for a short
// window, capture the peak-to-peak swing, then put it on a log scale.
// Not calibrated SPL -> reported as relative dB.
float readNoiseDb() {
  unsigned long start = millis();
  int sample;
  int sigMax = 0;
  int sigMin = 4095;

  while (millis() - start < (unsigned long)MIC_WINDOW_MS) {
    sample = analogRead(MIC_PIN);
    if (sample > sigMax) sigMax = sample;
    if (sample < sigMin) sigMin = sample;
  }

  int peakToPeak = sigMax - sigMin;        // amplitude in ADC counts
  if (peakToPeak < 1) peakToPeak = 1;      // avoid log10(0)

  // 20*log10(amplitude) -> behaves like dB. +0 reference; tune offset
  // if you want the resting room value to read a particular number.
  float db = 20.0 * log10((float)peakToPeak);
  return db;
}

// ================= WIFI =================
void connectWiFi() {
  Serial.print("Connecting to: ");
  Serial.println(ssid);
  WiFi.begin(ssid, password);
  int attempts = 0;
  while (WiFi.status() != WL_CONNECTED && attempts < 20) {
    delay(500);
    Serial.print(".");
    attempts++;
  }
  if (WiFi.status() == WL_CONNECTED) {
    Serial.println("\nConnected! IP: " + WiFi.localIP().toString());
  } else {
    Serial.println("\nFailed");
  }
}

// ================= OLED =================
void updateOLED(float vib, float db, String status) {
  display.clearDisplay();
  display.setCursor(0, 0);
  display.setTextColor(SSD1306_WHITE);

  display.print("VIB: ");   display.print(vib, 2); display.println(" g");
  display.print("NOISE: "); display.print(db, 1);  display.println(" dB(rel)");

  display.print("STATUS: ");
  if (status == "HEALTHY")      display.println("[OK]");
  else if (status == "WARNING") display.println("[!]");
  else                          display.println("[X]");

  display.print("IP: "); display.println(WiFi.localIP());
  display.display();
}

// ================= THINGSPEAK =================
void uploadToThingSpeak(float vib, float db, int statusCode) {
  if (WiFi.status() != WL_CONNECTED) {
    Serial.println("Wi-Fi not connected");
    return;
  }

  HTTPClient http;
  float healthIndex = (1.0 - (vib / VIB_FULL_SCALE)) * 100.0;
  if (healthIndex < 0)   healthIndex = 0;
  if (healthIndex > 100) healthIndex = 100;

  String url = "http://";
  url += thingspeakServer;
  url += "/update?api_key=";
  url += thingspeakApiKey;
  url += "&field1=";  url += String(vib, 3);
  url += "&field2=";  url += String(db, 1);
  url += "&field3=";  url += String(healthIndex, 1);
  url += "&field4=";  url += String(statusCode);   // numeric -> plots!

  http.begin(url);
  int httpCode = http.GET();
  Serial.print("ThingSpeak HTTP: ");
  Serial.println(httpCode);
  if (httpCode == 200) Serial.println("Upload OK");
  http.end();
}
