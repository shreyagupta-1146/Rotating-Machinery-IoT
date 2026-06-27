# IoT-Enabled Predictive Maintenance for Rotating Machinery

**Course:** CS344AI — Internet of Things, RV College of Engineering, Bengaluru  
**Team:** Shreya Gupta (1RV24CS264) · Riya Aggarwal (1RV24CS230)  
**Advisor:** Dr. Mohana  

---

## Overview

A sub-₹1,100 condition-monitoring node built on the ESP32 that watches a rotating machine's vibration and sound, classifies its health in real time, and streams data to a React dashboard with a client-side ML prognostics engine.

- **Edge processing** on ESP32 — no round-trip to server for classification
- **Gravity-removed vibration metric** (80-sample burst std-dev) eliminates the 1 g DC bias a naive magnitude calculation suffers from
- **Three-state classifier** — HEALTHY / WARNING / CRITICAL with relay output
- **React + TypeScript dashboard** with OLS regression RUL, Z-score anomaly detection, ISO 20816 reference RUL, and Hann-windowed DFT spectrum
- **Total BOM cost** under ₹1,100

---

## Repository Structure

```
Rotating-Machinery-IoT/
├── firmware/
│   └── main.ino          # ESP32 Arduino firmware
├── dashboard/            # React + TypeScript web dashboard
│   ├── src/
│   │   ├── routes/       # TanStack Router pages (/, /history, /ml, /spectrum)
│   │   ├── services/     # ThingSpeak API, ML engine, FFT, session logger
│   │   └── components/   # UI components (gauges, charts, layout)
│   ├── package.json
│   └── vite.config.ts
└── docs/
    ├── IEEE_Paper_Predictive_Maintenance.docx
    ├── IoT_Report_Updated.docx
    └── figures/           # SVG diagrams (block diagram, wiring, flowchart, results)
```

---

## Hardware

| Component | Interface | Approx. Cost |
|---|---|---|
| ESP32 DevKit V1 | — | ₹380 |
| ADXL345 3-axis accelerometer | I2C (GPIO21/22) | ₹150 |
| MAX4466 electret microphone | ADC1 (GPIO34) | ₹130 |
| SSD1306 OLED 0.96″ | I2C (GPIO21/22) | ₹180 |
| 4-channel relay module | GPIO23 | ₹150 |
| Wiring, board, supply | — | ₹100 |
| **Total** | | **~₹1,090** |

---

## Signal Processing

**Vibration (a_vib)** — gravity removed via mean subtraction over an 80-sample burst:

```
a_vib = (1/g) · √[ (1/N)·Σmᵢ² − ((1/N)·Σmᵢ)² ]    N = 80
```

**Acoustic (dB rel)** — peak-to-peak ADC range over a 50 ms window:

```
L_rel = 20·log₁₀(V_pp)
```

**Health Index:**

```
H = [1 − a_vib / 0.5] × 100,   clamped to [0, 100]
```

**Classification thresholds:**

| State | a_vib | Action |
|---|---|---|
| HEALTHY | < 0.08 g | Relay off |
| WARNING | 0.08 – 0.30 g | Dashboard flag |
| CRITICAL | > 0.30 g | Relay energised |

---

## Dashboard — Running Locally

```bash
cd dashboard
npm install       # or: bun install
npm run dev       # starts on http://localhost:3000
```

Requires internet access to poll [ThingSpeak channel 3399470](https://thingspeak.mathworks.com/channels/3399470).

### Dashboard Pages

| Route | Description |
|---|---|
| `/` | Live health gauge + current readings |
| `/history` | Vibration, noise, health trend charts |
| `/ml` | OLS regression RUL · Z-score anomaly detection · ISO 20816 reference RUL · degradation staging |
| `/spectrum` | Hann-windowed DFT of vibration time series |

---

## Firmware — Flashing the ESP32

1. Open `firmware/main.ino` in Arduino IDE
2. Install libraries: `Adafruit ADXL345`, `Adafruit SSD1306`, `Adafruit GFX`, `ThingSpeak`
3. Update WiFi credentials and ThingSpeak Write API key in the file
4. Select board: **ESP32 Dev Module**, flash at 115200 baud

---

## ML Prognostics (client-side, no server needed)

All ML runs in the browser on each data refresh:

- **OLS Regression RUL** — linear trend on health index, projected to 0% → hours remaining
- **Z-Score Fusion Anomaly Detection** — 60% vibration + 40% noise weighting, 2σ threshold
- **ISO 20816 Reference RUL** — log-linear interpolation across 12 reference points (0.005 g → 17,520 hr down to 0.50 g → 0 hr), zones A–D
- **Hann-windowed DFT** — temporal variation spectrum of ThingSpeak-sampled data

---

## Results

| Condition | a_vib | Health | Status |
|---|---|---|---|
| Resting (idle fan) | ~0.007 g | 98–99 % | HEALTHY |
| Fan blade disturbance | 0.393 g | 21.4 % | CRITICAL |
| ISO 20816 RUL @ 0.007 g | — | — | ~2 years (Zone A) |
| ISO 20816 RUL @ 0.393 g | — | — | ~2 hours (Zone D) |

---

## References

- ISO 20816-1:2016 — Mechanical Vibration, Measurement and Evaluation of Machine Vibration
- ADXL345 Datasheet — Analog Devices
- ThingSpeak API — MathWorks
