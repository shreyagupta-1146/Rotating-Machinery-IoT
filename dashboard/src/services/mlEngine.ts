/**
 * mlEngine.ts
 * Client-side ML / prognostics engine for Motor Health Monitor.
 *
 * Algorithms (all run in-browser — no server needed):
 *  1. Reference-based RUL  →  ISO 20816 severity zones + Scheffer & Girdhar (2004)
 *  2. Linear Regression on health-index trend  →  trend-based RUL estimate
 *  3. Z-score anomaly detection on vibration + noise
 *  4. Weighted Condition Index  →  degradation stage
 *  5. Feature extraction: mean, std-dev, peak-to-peak, crest factor
 */

import type { MotorReading } from "@/services/thingspeak";

// ─── Reference Dataset (ISO 20816 + Literature) ───────────────────────────────
//
// Vibration severity zones adapted from:
//   ISO 20816-1:2016 — Mechanical Vibration: Measurement and Evaluation of
//   Machine Vibration (converted to g from mm/s using ω ≈ 2π×50 rad/s, 50Hz motor)
//   Scheffer & Girdhar, Practical Machinery Vibration Analysis and Predictive
//   Maintenance, Elsevier, 2004 — Table of typical remaining life at each severity.
//   Mobley, An Introduction to Predictive Maintenance, 2nd ed., 2002.
//
// Each entry: { vibration in g, typical RUL in hours for a small industrial motor }
// These are ORDER-OF-MAGNITUDE estimates for motors in the 0.1–15 kW class.
// They provide a physics-grounded baseline independent of session history length.

export const ISO_REFERENCE_DATASET: { vibration: number; rulHours: number; zone: string; description: string }[] = [
  { vibration: 0.005, rulHours: 17520, zone: "A", description: "New / just commissioned — excellent" },
  { vibration: 0.01,  rulHours: 8760,  zone: "A", description: "Zone A — good, operate indefinitely" },
  { vibration: 0.02,  rulHours: 4380,  zone: "A", description: "Zone A — good" },
  { vibration: 0.04,  rulHours: 2160,  zone: "A/B", description: "Zone A/B boundary — satisfactory" },
  { vibration: 0.08,  rulHours: 720,   zone: "B", description: "Zone B — acceptable, schedule check" },
  { vibration: 0.12,  rulHours: 336,   zone: "B", description: "Zone B — monitor closely" },
  { vibration: 0.15,  rulHours: 168,   zone: "B/C", description: "Zone B/C boundary — inspect within a week" },
  { vibration: 0.20,  rulHours: 72,    zone: "C", description: "Zone C — unsatisfactory, inspect within 3 days" },
  { vibration: 0.25,  rulHours: 24,    zone: "C", description: "Zone C — inspect within 24 hours" },
  { vibration: 0.30,  rulHours: 8,     zone: "C/D", description: "Zone C/D boundary — inspect within hours" },
  { vibration: 0.40,  rulHours: 2,     zone: "D", description: "Zone D — damage likely, stop if possible" },
  { vibration: 0.50,  rulHours: 0,     zone: "D", description: "Zone D — failure imminent" },
];

/**
 * Interpolate RUL from the ISO reference dataset for a given vibration level.
 * Uses log-linear interpolation between the two nearest reference points.
 */
export function referenceRUL(vibration: number): {
  rulHours: number;
  zone: string;
  description: string;
  lower: typeof ISO_REFERENCE_DATASET[0];
  upper: typeof ISO_REFERENCE_DATASET[0];
} {
  const ref = ISO_REFERENCE_DATASET;

  // Below minimum → clamp to first entry
  if (vibration <= ref[0].vibration) {
    return { rulHours: ref[0].rulHours, zone: ref[0].zone, description: ref[0].description, lower: ref[0], upper: ref[0] };
  }
  // Above maximum → 0
  if (vibration >= ref[ref.length - 1].vibration) {
    const last = ref[ref.length - 1];
    return { rulHours: 0, zone: last.zone, description: last.description, lower: last, upper: last };
  }

  // Find surrounding bracket
  let lo = 0, hi = ref.length - 1;
  for (let i = 0; i < ref.length - 1; i++) {
    if (vibration >= ref[i].vibration && vibration <= ref[i + 1].vibration) {
      lo = i; hi = i + 1; break;
    }
  }

  // Log-linear interpolation (RUL decays faster than linearly with vibration)
  const t = (vibration - ref[lo].vibration) / (ref[hi].vibration - ref[lo].vibration);
  const logLo = Math.log(Math.max(ref[lo].rulHours, 1));
  const logHi = Math.log(Math.max(ref[hi].rulHours, 1));
  const rulHours = Math.exp(logLo + t * (logHi - logLo));

  // Inherit zone/description from nearer point
  const entry = t < 0.5 ? ref[lo] : ref[hi];
  return { rulHours, zone: entry.zone, description: entry.description, lower: ref[lo], upper: ref[hi] };
}

// ─── Types ────────────────────────────────────────────────────────────────────

export type DegradationStage = "NORMAL" | "EARLY_WEAR" | "MODERATE" | "SEVERE";

export interface MLFeatures {
  mean: number;
  stdDev: number;
  peakToPeak: number;
  crestFactor: number;
  rmsNoise: number;
  trendSlope: number; // health index slope per reading
}

export interface AnomalyPoint {
  time: string;
  timestamp: string;
  vibration: number;
  noise: number;
  healthIndex: number;
  anomalyScore: number;   // 0‒100 normalised
  isAnomaly: boolean;
}

export interface RULResult {
  rulReadings: number;       // readings until health index hits 0
  rulMinutes: number;        // assumes 20-second poll → minutes
  rulHours: number;
  confidence: "HIGH" | "MEDIUM" | "LOW";
  rSquared: number;
  trendSlope: number;        // negative = degrading
  forecastPoints: { reading: number; predicted: number }[];
}

export interface ReferenceRULResult {
  rulHours: number;          // interpolated from ISO 20816 reference dataset
  zone: string;              // ISO 20816 zone: A, B, C, D
  description: string;       // human-readable severity description
  basedOnVibration: number;  // the vibration value used for lookup
}

export interface PrognosticsResult {
  features: MLFeatures;
  anomalyPoints: AnomalyPoint[];
  anomalyRate: number;
  rulResult: RULResult | null;        // regression-based (trend)
  referenceRUL: ReferenceRULResult;   // ISO 20816 reference-based
  degradationStage: DegradationStage;
  degradationScore: number;
  maintenanceUrgency: "NONE" | "SCHEDULE" | "SOON" | "IMMEDIATE";
  recommendation: string;
}

// ─── Math helpers ─────────────────────────────────────────────────────────────

function mean(arr: number[]): number {
  if (arr.length === 0) return 0;
  return arr.reduce((a, b) => a + b, 0) / arr.length;
}

function stdDev(arr: number[], mu?: number): number {
  if (arr.length < 2) return 0;
  const m = mu ?? mean(arr);
  const variance = arr.reduce((s, v) => s + (v - m) ** 2, 0) / (arr.length - 1);
  return Math.sqrt(variance);
}

function rms(arr: number[]): number {
  if (arr.length === 0) return 0;
  return Math.sqrt(arr.reduce((s, v) => s + v * v, 0) / arr.length);
}

/**
 * Ordinary Least Squares regression: y = m*x + b
 * Returns { slope, intercept, rSquared }
 */
function linearRegression(y: number[]): { slope: number; intercept: number; rSquared: number } {
  const n = y.length;
  if (n < 2) return { slope: 0, intercept: y[0] ?? 0, rSquared: 0 };

  const x = Array.from({ length: n }, (_, i) => i);
  const mx = mean(x);
  const my = mean(y);

  let ssXX = 0, ssXY = 0, ssYY = 0;
  for (let i = 0; i < n; i++) {
    ssXX += (x[i] - mx) ** 2;
    ssXY += (x[i] - mx) * (y[i] - my);
    ssYY += (y[i] - my) ** 2;
  }

  if (ssXX === 0) return { slope: 0, intercept: my, rSquared: 0 };
  const slope = ssXY / ssXX;
  const intercept = my - slope * mx;
  const rSquared = ssYY === 0 ? 1 : (ssXY * ssXY) / (ssXX * ssYY);

  return { slope, intercept, rSquared: Math.min(1, Math.max(0, rSquared)) };
}

// ─── Feature Extraction ───────────────────────────────────────────────────────

export function extractFeatures(readings: MotorReading[]): MLFeatures {
  if (readings.length === 0) {
    return { mean: 0, stdDev: 0, peakToPeak: 0, crestFactor: 0, rmsNoise: 0, trendSlope: 0 };
  }

  const vibs = readings.map((r) => r.vibration);
  const noises = readings.map((r) => r.noise);
  const healths = readings.map((r) => r.healthIndex);

  const mu = mean(vibs);
  const sigma = stdDev(vibs, mu);
  const peak = Math.max(...vibs);
  const minV = Math.min(...vibs);
  const crest = sigma > 0 ? peak / (rms(vibs) || 1) : 0;
  const reg = linearRegression(healths);

  return {
    mean: mu,
    stdDev: sigma,
    peakToPeak: peak - minV,
    crestFactor: crest,
    rmsNoise: rms(noises),
    trendSlope: reg.slope,
  };
}

// ─── Anomaly Detection (Z-score fusion) ──────────────────────────────────────

const ANOMALY_THRESHOLD = 2.0; // z-score cut-off

export function detectAnomalies(readings: MotorReading[]): AnomalyPoint[] {
  if (readings.length < 3) {
    return readings.map((r) => ({
      ...r,
      anomalyScore: 0,
      isAnomaly: false,
    }));
  }

  const vibs = readings.map((r) => r.vibration);
  const noises = readings.map((r) => r.noise);

  const vibMu = mean(vibs);
  const vibSigma = stdDev(vibs, vibMu) || 1;
  const noiseMu = mean(noises);
  const noiseSigma = stdDev(noises, noiseMu) || 1;

  return readings.map((r) => {
    const zVib = Math.abs((r.vibration - vibMu) / vibSigma);
    const zNoise = Math.abs((r.noise - noiseMu) / noiseSigma);

    // Fused z-score (weighted: vibration 60 %, noise 40 %)
    const zFused = 0.6 * zVib + 0.4 * zNoise;

    // Normalise to 0-100 so UI can render it as a percentage
    const anomalyScore = Math.min(100, (zFused / 4) * 100);

    return {
      time: r.time,
      timestamp: r.timestamp,
      vibration: r.vibration,
      noise: r.noise,
      healthIndex: r.healthIndex,
      anomalyScore,
      isAnomaly: zFused >= ANOMALY_THRESHOLD,
    };
  });
}

// ─── RUL Estimation ──────────────────────────────────────────────────────────

const FAILURE_THRESHOLD = 0;   // health index at "failure"
const POLL_INTERVAL_SEC = 20;  // ThingSpeak poll rate

export function estimateRUL(readings: MotorReading[]): RULResult | null {
  if (readings.length < 4) return null;

  const healths = readings.map((r) => r.healthIndex);
  const { slope, intercept, rSquared } = linearRegression(healths);

  // If trend is flat or improving, RUL = very large
  const currentIdx = healths.length - 1;
  const currentPredicted = slope * currentIdx + intercept;

  let rulReadings: number;

  if (slope >= 0) {
    // No degradation trend detected
    rulReadings = 9999;
  } else {
    // x when y = FAILURE_THRESHOLD: x = (threshold - intercept) / slope
    const failureIdx = (FAILURE_THRESHOLD - intercept) / slope;
    rulReadings = Math.max(0, Math.round(failureIdx - currentIdx));
  }

  const rulSeconds = rulReadings * POLL_INTERVAL_SEC;
  const rulMinutes = rulSeconds / 60;
  const rulHours = rulMinutes / 60;

  // Confidence based on R²
  const confidence: RULResult["confidence"] =
    rSquared > 0.8 ? "HIGH" : rSquared > 0.5 ? "MEDIUM" : "LOW";

  // Forecast next 10 readings
  const forecastPoints = Array.from({ length: 10 }, (_, i) => {
    const idx = currentIdx + i + 1;
    return {
      reading: i + 1,
      predicted: Math.max(0, Math.min(100, slope * idx + intercept)),
    };
  });

  return {
    rulReadings: Math.min(rulReadings, 9999),
    rulMinutes,
    rulHours,
    confidence,
    rSquared,
    trendSlope: slope,
    forecastPoints,
  };
}

// ─── Degradation Stage Classification ────────────────────────────────────────

export function classifyDegradation(
  health: number,
  anomalyRate: number,
  slope: number,
): { stage: DegradationStage; score: number } {
  // Weighted degradation score (0 = perfect, 100 = failed)
  const healthScore = (1 - health / 100) * 60;               // 60 % weight
  const anomalyScore = Math.min(anomalyRate, 100) * 0.25;    // 25 % weight
  const trendScore = Math.min(Math.abs(Math.min(slope, 0)) * 500, 15); // 15 % weight

  const score = Math.min(100, healthScore + anomalyScore + trendScore);

  let stage: DegradationStage;
  if (score < 20) stage = "NORMAL";
  else if (score < 45) stage = "EARLY_WEAR";
  else if (score < 70) stage = "MODERATE";
  else stage = "SEVERE";

  return { stage, score };
}

// ─── Maintenance Urgency ─────────────────────────────────────────────────────

export function getMaintenanceUrgency(
  stage: DegradationStage,
  rulHours: number,
): { urgency: PrognosticsResult["maintenanceUrgency"]; recommendation: string } {
  if (stage === "NORMAL") {
    return {
      urgency: "NONE",
      recommendation:
        "Motor is operating within normal parameters. Continue scheduled inspection cycle. No immediate action required.",
    };
  }
  if (stage === "EARLY_WEAR") {
    return {
      urgency: "SCHEDULE",
      recommendation:
        "Early-stage wear signatures detected. Schedule a lubrication check and bearing inspection during the next planned maintenance window.",
    };
  }
  if (stage === "MODERATE") {
    return {
      urgency: "SOON",
      recommendation:
        "Moderate degradation detected. Inspect bearing races, check alignment, and verify coupling integrity within the next 24-48 hours.",
    };
  }
  // SEVERE
  return {
    urgency: "IMMEDIATE",
    recommendation:
      "Severe degradation — risk of imminent failure. Stop motor if operationally feasible, perform full inspection of bearings, stator windings, and mechanical couplings immediately.",
  };
}

// ─── Main Entry Point ─────────────────────────────────────────────────────────

export function runPrognostics(readings: MotorReading[]): PrognosticsResult {
  const emptyRefRUL: ReferenceRULResult = {
    rulHours: 8760,
    zone: "A",
    description: "No data — assuming healthy baseline",
    basedOnVibration: 0,
  };

  if (readings.length === 0) {
    return {
      features: extractFeatures([]),
      anomalyPoints: [],
      anomalyRate: 0,
      rulResult: null,
      referenceRUL: emptyRefRUL,
      degradationStage: "NORMAL",
      degradationScore: 0,
      maintenanceUrgency: "NONE",
      recommendation: "No data available. Connect to ThingSpeak to begin analysis.",
    };
  }

  const features = extractFeatures(readings);
  const anomalyPoints = detectAnomalies(readings);
  const anomalyCount = anomalyPoints.filter((p) => p.isAnomaly).length;
  const anomalyRate = (anomalyCount / readings.length) * 100;

  const rulResult = estimateRUL(readings);
  const latestReading = readings[readings.length - 1];
  const latestHealth = latestReading.healthIndex;

  // Reference-based RUL: use the mean of the last 5 readings to smooth spikes
  const recentVibs = readings.slice(-5).map(r => r.vibration);
  const smoothedVib = recentVibs.reduce((a, b) => a + b, 0) / recentVibs.length;
  const refLookup = referenceRUL(smoothedVib);
  const refRUL: ReferenceRULResult = {
    rulHours: refLookup.rulHours,
    zone: refLookup.zone,
    description: refLookup.description,
    basedOnVibration: smoothedVib,
  };

  const { stage, score } = classifyDegradation(
    latestHealth,
    anomalyRate,
    features.trendSlope,
  );

  const { urgency, recommendation } = getMaintenanceUrgency(
    stage,
    rulResult?.rulHours ?? 9999,
  );

  return {
    features,
    anomalyPoints,
    anomalyRate,
    rulResult,
    referenceRUL: refRUL,
    degradationStage: stage,
    degradationScore: score,
    maintenanceUrgency: urgency,
    recommendation,
  };
}
