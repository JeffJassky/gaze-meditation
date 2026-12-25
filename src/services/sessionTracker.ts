import { reactive } from 'vue'
import { headRegion, eyesRegion, mouthRegion, breathRegion } from '@/devices'
import type { PhysiologicalSnapshot } from '../types'
import {
	TRACKER_SAMPLE_INTERVAL_MS,
	TRACKER_BLINK_WINDOW_MS,
	TRACKER_BLINK_MIN_DURATION_MS,
	TRACKER_MIN_SNAPSHOTS,
	TRACKER_BASELINE_MAX_SAMPLES,
	TRACKER_BASELINE_FRACTION,
	TRACKER_DEEP_WINDOW_SAMPLES,
	TRACKER_BLINK_RATE_CEILING,
	TRACKER_COHERENCE_WEIGHT_STILLNESS,
	TRACKER_COHERENCE_WEIGHT_BLINK,
	TRACKER_COHERENCE_WEIGHT_TENSION,
	TRACKER_BLINK_RATE_MIN_SECONDS,
} from '@/devices/camera/regions/constants'

class SessionTracker {
	private startTime: number = 0
	private intervalId: number | null = null
	private isTracking = false

	// Data storage
	private snapshots: PhysiologicalSnapshot[] = []

	// Temporary buffers for rolling calculations
	private blinkTimes: number[] = [] // Timestamps of blink starts
	private blinkDurations: { timestamp: number; duration: number }[] = [] // Durations of recent blinks in ms

	// Blink Logic
	private blinkHandler: ((e: Event) => void) | null = null

	// Reactive state for UI consumption (if needed live)
	public liveMetrics = reactive({
		elapsedTime: 0,
		blinkRate: 0,
		blinkSpeed: 0,
		stillness: 0,
		breathRate: 0,
		eyeOpenness: 0,
		mouthOpenness: 0,
		headRoll: 0,
		headPitch: 0,
		browRaise: 0
	})

	public startSession() {
		this.release()
		this.startTime = Date.now()
		this.isTracking = true
		this.snapshots = []

		this.resetBuffers()

		// Listen for blink events from eyesRegion
		this.blinkHandler = (e: Event) => {
			if (!this.isTracking) return
			const now = Date.now()
			const detail = (e as CustomEvent).detail
			this.blinkTimes.push(now)
			this.pruneOldBlinks(now)
			if (detail.duration > TRACKER_BLINK_MIN_DURATION_MS) {
				this.blinkDurations.push({ timestamp: now, duration: detail.duration })
				this.pruneOldDurations(now)
			}
		}
		eyesRegion.addEventListener('blink', this.blinkHandler)

		// Start Sampling Loop (2Hz - every 500ms)
		this.intervalId = window.setInterval(() => {
			this.sample()
		}, TRACKER_SAMPLE_INTERVAL_MS)
	}

	/** Stop sampling. Safe to call at any time. */
	public release() {
		this.isTracking = false
		if (this.intervalId) {
			clearInterval(this.intervalId)
			this.intervalId = null
		}

		if (this.blinkHandler) {
			eyesRegion.removeEventListener('blink', this.blinkHandler)
			this.blinkHandler = null
		}
	}

	public stopSession(): { snapshots: PhysiologicalSnapshot[], summary?: any } {
		this.release()

		const summary = this.calculateBiometricSummary()

		return {
			snapshots: [...this.snapshots],
			summary
		}
	}

	public get history() {
		return this.snapshots
	}

	private calculateBiometricSummary() {
		if (this.snapshots.length < TRACKER_MIN_SNAPSHOTS) return undefined

		// Helper to get average of a key over a slice
		const getAvg = (data: PhysiologicalSnapshot[], key: keyof PhysiologicalSnapshot) => {
			if (data.length === 0) return 0
			const sum = data.reduce((acc, curr) => acc + (curr[key] as number), 0)
			return sum / data.length
		}

		// 1. Define Windows
		// Baseline: First 60 seconds (or 20% of session if short)
		// We sample at 2Hz (every 500ms), so 60s = 120 samples
		const baselineCount = Math.min(
			TRACKER_BASELINE_MAX_SAMPLES,
			Math.floor(this.snapshots.length * TRACKER_BASELINE_FRACTION),
		)
		const baselineData = this.snapshots.slice(0, baselineCount)

		// 2. Calculate Baselines
		const baseline = {
			blinkRate: getAvg(baselineData, 'blinkRate'),
			blinkSpeed: getAvg(baselineData, 'blinkSpeed'),
			stillness: getAvg(baselineData, 'stillness'),
			tension: getAvg(baselineData, 'browRaise'),
			eyeOpenness: getAvg(baselineData, 'eyeOpenness')
		}

		// 3. Find "Deepest State" (best sliding window)
		const windowSize = TRACKER_DEEP_WINDOW_SAMPLES
		let bestWindow = { ...baseline }
		let maxCoherenceScore = -Infinity

		// We slide through the session (skipping the very start to allow for settling)
		for (let i = baselineCount; i <= this.snapshots.length - windowSize; i++) {
			const window = this.snapshots.slice(i, i + windowSize)

			const avgStillness = getAvg(window, 'stillness') // Higher is better (0-1)
			const avgBlinkRate = getAvg(window, 'blinkRate') // Lower is better
			const avgTension = getAvg(window, 'browRaise')   // Lower is better

			// Normalize metrics to 0-1 scores for comparison
			const blinkScore = Math.max(0, 1 - (avgBlinkRate / TRACKER_BLINK_RATE_CEILING))
			const tensionScore = Math.max(0, 1 - avgTension)

			const score =
				avgStillness * TRACKER_COHERENCE_WEIGHT_STILLNESS +
				blinkScore * TRACKER_COHERENCE_WEIGHT_BLINK +
				tensionScore * TRACKER_COHERENCE_WEIGHT_TENSION

			if (score > maxCoherenceScore) {
				maxCoherenceScore = score
				bestWindow = {
					blinkRate: avgBlinkRate,
					blinkSpeed: getAvg(window, 'blinkSpeed'),
					stillness: avgStillness,
					tension: avgTension,
					eyeOpenness: getAvg(window, 'eyeOpenness')
				}
			}
		}

		// 4. Calculate Improvements (Percentage Change)
		const safePct = (base: number, best: number, isHigherBetter: boolean) => {
			if (base === 0) return isHigherBetter ? (best > 0 ? 1 : 0) : (best < 0 ? 1 : 0);
			const diff = isHigherBetter ? best - base : base - best
			return diff / base
		}

		return {
			blinkRate: {
				start: baseline.blinkRate,
				best: bestWindow.blinkRate,
				improvement: safePct(baseline.blinkRate, bestWindow.blinkRate, false)
			},
			blinkSpeed: {
				start: baseline.blinkSpeed,
				best: bestWindow.blinkSpeed,
				// For blink speed (duration), longer can be better (more relaxed), so isHigherBetter = true
				improvement: safePct(baseline.blinkSpeed, bestWindow.blinkSpeed, true)
			},
			stillness: {
				start: baseline.stillness,
				best: bestWindow.stillness,
				improvement: safePct(baseline.stillness, bestWindow.stillness, true)
			},
			relaxation: {
				start: baseline.tension,
				best: bestWindow.tension,
				improvement: safePct(baseline.tension, bestWindow.tension, false)
			},
			eyeDroop: {
				start: baseline.eyeOpenness,
				best: bestWindow.eyeOpenness,
				improvement: safePct(baseline.eyeOpenness, bestWindow.eyeOpenness, false)
			}
		}
	}

	private resetBuffers() {
		this.blinkTimes = []
		this.blinkDurations = []

		this.liveMetrics.blinkRate = 0
		this.liveMetrics.blinkSpeed = 0
		this.liveMetrics.stillness = 0
		this.liveMetrics.breathRate = 0
	}

	private pruneOldBlinks(now: number) {
		this.blinkTimes = this.blinkTimes.filter(t => now - t < TRACKER_BLINK_WINDOW_MS)
	}

	private pruneOldDurations(now: number) {
		this.blinkDurations = this.blinkDurations.filter(
			item => now - item.timestamp < TRACKER_BLINK_WINDOW_MS,
		)
	}

	private sample() {
		const now = Date.now()
		const elapsed = now - this.startTime
		this.liveMetrics.elapsedTime = elapsed

		// Prune old data on each sample to ensure live metrics are accurate
		this.pruneOldBlinks(now)
		this.pruneOldDurations(now)

		// Read from region public properties
		const yaw = headRegion.yaw
		const pitch = headRegion.pitch
		const roll = headRegion.roll
		const brow = eyesRegion.browRaise

		// Calculate Metrics
		this.calculateBlinkRate(now)
		this.calculateBlinkSpeed()

		// Stillness from headRegion (smoothedStability is 0-1)
		this.liveMetrics.stillness = headRegion.smoothedStability

		this.liveMetrics.breathRate = breathRegion.respirationRate
		this.liveMetrics.eyeOpenness = eyesRegion.openNormalized
		this.liveMetrics.mouthOpenness = mouthRegion.openness
		this.liveMetrics.headRoll = roll
		this.liveMetrics.headPitch = pitch
		this.liveMetrics.browRaise = brow

		const snapshot: PhysiologicalSnapshot = {
			timestamp: elapsed,
			blinkRate: this.liveMetrics.blinkRate,
			blinkSpeed: this.liveMetrics.blinkSpeed,
			breathRate: this.liveMetrics.breathRate,
			stillness: this.liveMetrics.stillness,
			headYaw: yaw,
			headPitch: pitch,
			headRoll: roll,
			browRaise: brow,
			eyeOpenness: eyesRegion.openNormalized,
			mouthOpenness: this.liveMetrics.mouthOpenness
		}

		this.snapshots.push(snapshot)
	}

	private calculateBlinkRate(now: number) {
		const secondsActive = Math.min(
			(now - this.startTime) / 1000,
			TRACKER_BLINK_WINDOW_MS / 1000,
		)
		if (secondsActive < TRACKER_BLINK_RATE_MIN_SECONDS) {
			this.liveMetrics.blinkRate = 0
			return
		}

		const count = this.blinkTimes.length
		// Normalize to BPM
		this.liveMetrics.blinkRate = (count / secondsActive) * 60
	}

	private calculateBlinkSpeed() {
		if (this.blinkDurations.length === 0) {
			this.liveMetrics.blinkSpeed = 0
			return
		}
		const sum = this.blinkDurations.reduce((acc, item) => acc + item.duration, 0)
		this.liveMetrics.blinkSpeed = sum / this.blinkDurations.length
	}
}

export const sessionTracker = new SessionTracker()
