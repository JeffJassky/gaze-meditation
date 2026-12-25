import { ref } from 'vue'
import type { SessionLog, SessionMetric, SessionReport } from '../types'
import { sessionTracker } from '../services/sessionTracker'
import { historyApi, type CreateSessionRunInput } from '../api/history'
import { saveSession } from '../services/storageService'
import { notify } from '@/composables/useNotifications'
import { auth } from '@/state/auth'
import type { Scene } from '@/core/Scene'

/**
 * Scoring, metrics collection, reinforcement logic, and run persistence.
 *
 * Owns: sessionTracker, historyApi, saveSession (localStorage).
 * Does NOT own scene progression or audio — it returns instructions
 * that the caller (Theater) interprets.
 */
export function useTheaterScoring() {
	const score = ref(0)
	const metricsRef = ref<SessionMetric[]>([])
	const sessionReport = ref<SessionReport | undefined>(undefined)
	const startTimeRef = ref(Date.now())

	/** Whether this playthrough has begun. Going back to scene 0 continues it. */
	let started = false
	let pausedAt: number | null = null
	let pausedMs = 0

	/** What every write about this playthrough repeats, once it has begun. */
	let run: CreateSessionRunInput | null = null
	/**
	 * Resolves to the server's id for this playthrough. Writes are chained so
	 * they land in order and never create a second record; if creating it failed,
	 * the next write creates it instead.
	 */
	let lastWrite: Promise<string | null> = Promise.resolve(null)

	function write(changes: Partial<CreateSessionRunInput>): Promise<unknown> {
		const body = { ...run!, ...changes }
		const previous = lastWrite
		const done = previous.then(async id => {
			if (!id) return (await historyApi.create(body)).id
			await historyApi.update(id, body)
			return id
		})
		lastWrite = done.catch(() => previous)
		return done
	}

	/** Time spent playing, leaving out pauses. */
	function elapsedMs(): number {
		return (pausedAt ?? Date.now()) - startTimeRef.value - pausedMs
	}

	function setPaused(paused: boolean) {
		if (paused) pausedAt ??= Date.now()
		else if (pausedAt !== null) {
			pausedMs += Date.now() - pausedAt
			pausedAt = null
		}
	}

	/** Call when starting a new session or replaying. */
	function resetForSession() {
		score.value = 0
		metricsRef.value = []
		sessionReport.value = undefined
		startTimeRef.value = Date.now()
		started = false
		pausedAt = null
		pausedMs = 0
		run = null
		lastWrite = Promise.resolve(null)
		sessionTracker.release()
	}

	/** Call when scene 0 begins. Does nothing if this playthrough is under way. */
	function startTracking() {
		if (started) return
		started = true
		startTimeRef.value = Date.now()
		pausedAt = null
		pausedMs = 0
		sessionTracker.startSession()
	}

	/** Stop sampling without finishing (the listener left). */
	function stopTracking() {
		sessionTracker.release()
	}

	/**
	 * Create a partial run on the server at session start. Visitors who aren't
	 * signed in have no history there.
	 */
	function beginRun(sessionId: string, sessionTitle: string, totalScenes: number) {
		if (run || !auth.state.user) return
		run = {
			programId: sessionId,
			programTitle: sessionTitle,
			startTime: new Date(startTimeRef.value).toISOString(),
			totalScenes,
		}
		write({}).catch(err => {
			console.warn('[TheaterScoring] failed to create run on start', err)
		})
	}

	/** Scenes finished at least once: retries and replays don't add up. */
	function progress(totalScenes: number) {
		const completed = new Set(metricsRef.value.filter(m => m.success).map(m => m.sceneId))
		return {
			scenesCompleted: completed.size,
			completeness: totalScenes
				? Math.min(100, Math.round((completed.size / totalScenes) * 100))
				: 0,
		}
	}

	/**
	 * Update the active run with current progress (call after scene completion).
	 */
	function syncProgress(totalScenesInProgram: number) {
		if (!run) return
		write({
			...progress(totalScenesInProgram),
			totalScore: score.value,
			durationMs: elapsedMs(),
			metrics: [...metricsRef.value],
		}).catch(err => {
			console.warn('[TheaterScoring] failed to sync progress', err)
		})
	}

	/**
	 * Handle scene completion. Returns an instruction for the caller:
	 *
	 * - `{ action: 'advance', nextIndex, cooldown }` — move to next scene
	 * - `{ action: 'retry', currentIndex, cooldown }` — replay current scene
	 * - `{ action: 'jump', targetIndex, cooldown }` — jump to a specific scene
	 * - `null` — paused, do nothing
	 */
	function handleReinforcement(
		scene: Scene,
		sceneIndex: number,
		success: boolean,
		metrics: any,
		result: any,
		isPaused: boolean,
		findSceneIndexById: (id: string) => number,
		playbackSpeed: number,
	): {
		action: 'advance' | 'retry' | 'jump'
		targetIndex: number
		cooldown: number
		state: 'REINFORCING_POS' | 'REINFORCING_NEG' | null
	} | null {
		// Record the metric.
		metricsRef.value.push({
			sceneId: scene.id,
			success,
			timestamp: Date.now(),
			reactionTime: metrics?.reactionTime || 0,
		})

		if (isPaused) return null

		const cooldown = scene.cooldown ?? 2000 / playbackSpeed

		// Check for onComplete custom routing.
		if (scene.onComplete) {
			const nextSceneId = scene.onComplete(success, result)
			if (nextSceneId) {
				const jumpToIndex = findSceneIndexById(nextSceneId)
				if (jumpToIndex !== -1) {
					return { action: 'jump', targetIndex: jumpToIndex, cooldown, state: null }
				}
				console.warn(`Scene with ID '${nextSceneId}' not found. Continuing sequentially.`)
			}
		}

		const isPosEnabled = scene.config.behavior?.success?.enabled === true
		const isNegEnabled = scene.config.behavior?.fail?.enabled === true

		if (success) {
			if (isPosEnabled) {
				const duration = scene.duration || 5000
				const reaction = metrics?.reactionTime || 0
				const remainingRatio = Math.max(0, (duration - reaction) / duration)
				score.value += Math.round(100 * remainingRatio)
			}
			return {
				action: 'advance',
				targetIndex: sceneIndex + 1,
				cooldown,
				state: isPosEnabled ? 'REINFORCING_POS' : null,
			}
		} else {
			if (isNegEnabled) {
				score.value -= 50
			}
			return {
				action: 'retry',
				targetIndex: sceneIndex,
				cooldown,
				state: isNegEnabled ? 'REINFORCING_NEG' : null,
			}
		}
	}

	/**
	 * End the session, compute the report, and persist the run. Resolves once
	 * the run has been saved, or could not be.
	 */
	async function finishSession(
		sessionId: string,
		subjectId: string,
		sessionScenes: Scene[],
		totalScenesInProgram: number,
	): Promise<void> {
		const { snapshots: physData, summary: biometricSummary } =
			sessionTracker.stopSession()

		const successfulSceneIds = new Set(
			metricsRef.value.filter(m => m.success).map(m => m.sceneId),
		)

		const suggestionsCompleted = sessionScenes.filter(
			s =>
				s.config.behavior?.suggestions &&
				s.config.behavior.suggestions.length > 0 &&
				successfulSceneIds.has(s.id),
		).length

		const report: SessionReport = {
			durationMs: elapsedMs(),
			scenesCompleted: progress(totalScenesInProgram).scenesCompleted,
			totalScenes: sessionScenes.length,
			suggestionsCompleted,
			points: score.value,
			biometrics: biometricSummary,
		}
		sessionReport.value = report

		// Persist.
		const log: SessionLog = {
			id: `SES_${Date.now()}`,
			subjectId,
			programId: sessionId,
			startTime: new Date(startTimeRef.value).toISOString(),
			endTime: new Date().toISOString(),
			totalScore: score.value,
			metrics: metricsRef.value,
			physiologicalData: physData,
			biometrics: biometricSummary,
		}

		// Visitors keep their history in this browser. Otherwise it belongs to
		// the account, and is only kept here if the account can't take it.
		if (!run) {
			saveSession(log)
			return
		}
		try {
			await write({
				endTime: log.endTime,
				totalScore: log.totalScore,
				...progress(totalScenesInProgram),
				durationMs: report.durationMs,
				metrics: log.metrics,
				physiologicalData: log.physiologicalData,
				biometrics: log.biometrics ?? null,
				report,
			})
		} catch (err) {
			console.warn('[TheaterScoring] failed to persist session run', err)
			saveSession(log)
			notify.error('This session could not be saved to your history.')
		}
	}

	return {
		// Reactive state
		score,
		metricsRef,
		sessionReport,

		// Methods
		resetForSession,
		startTracking,
		stopTracking,
		setPaused,
		beginRun,
		syncProgress,
		handleReinforcement,
		finishSession,
	}
}
