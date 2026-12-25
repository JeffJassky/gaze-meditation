<script setup lang="ts">
import { ref } from 'vue'
import type { SessionLog } from '@/types'
import { historyApi, type SessionRun } from '@/api/history'
import { errorMessage } from '@/utils/errorMessage'
import SessionDetail from './SessionDetail.vue'

export interface HistoryRow {
	id: string
	programId: string
	title: string
	startTime: string
	endTime: string | null
	totalScore: number
	completeness: number
	durationMs: number
	raw: SessionRun | SessionLog
	isRemote: boolean
}

defineProps<{
	rows: HistoryRow[]
	loading: boolean
	error: string | null
}>()

const emit = defineEmits<{ delete: [row: HistoryRow] }>()

const expandedSessionId = ref<string | null>(null)

/** The open row's full record. The list comes without measurements. */
const detail = ref<SessionLog | null>(null)
const detailError = ref<string | null>(null)

async function toggleExpand(row: HistoryRow) {
	detail.value = null
	detailError.value = null
	if (expandedSessionId.value === row.id) {
		expandedSessionId.value = null
		return
	}
	expandedSessionId.value = row.id
	if (!row.isRemote) {
		detail.value = row.raw as SessionLog
		return
	}
	try {
		const run = await historyApi.get(row.id)
		if (expandedSessionId.value === row.id) detail.value = runAsSessionLog(run)
	} catch (e) {
		if (expandedSessionId.value === row.id) detailError.value = errorMessage(e)
	}
}

function formatDuration(ms: number): string {
	if (!ms) return '\u2014'
	const mins = Math.floor(ms / 60000)
	const secs = Math.floor((ms % 60000) / 1000)
	return `${mins}:${secs.toString().padStart(2, '0')}`
}

function runAsSessionLog(r: SessionRun): SessionLog {
	return {
		id: r.id,
		subjectId: r.owner,
		programId: r.programId,
		startTime: r.startTime,
		endTime: r.endTime || undefined,
		totalScore: r.totalScore,
		metrics: r.metrics,
		physiologicalData: r.physiologicalData,
		biometrics: r.biometrics || undefined,
	}
}
</script>

<template>
	<div class="max-w-6xl mx-auto">
		<h2 class="text-3xl font-light text-content mb-6 text-center">History</h2>

		<div v-if="error" class="mb-4 text-xs text-danger/80 text-center">
			{{ error }}
		</div>

		<div class="bg-surface-secondary border border-edge rounded-xl overflow-hidden">
			<table class="w-full text-left text-sm">
				<thead class="bg-surface-tertiary/50 text-content-secondary uppercase text-xs font-medium">
					<tr>
						<th class="px-6 py-4">Session</th>
						<th class="px-6 py-4">Date</th>
						<th class="px-6 py-4 text-right">Duration</th>
						<th class="px-6 py-4 text-right">Completeness</th>
					</tr>
				</thead>
				<tbody class="divide-y divide-edge">
					<template v-for="row in rows" :key="row.id">
						<tr
							@click="toggleExpand(row)"
							class="hover:bg-surface-tertiary/30 cursor-pointer transition-colors"
							:class="expandedSessionId === row.id ? 'bg-surface-tertiary/20' : ''">
							<td class="px-6 py-4 text-content font-medium">{{ row.title }}</td>
							<td class="px-6 py-4 text-content-secondary">
								{{ new Date(row.startTime).toLocaleString() }}
							</td>
							<td class="px-6 py-4 text-right font-mono text-content-secondary">
								{{ formatDuration(row.durationMs) }}
							</td>
							<td class="px-6 py-4 text-right text-content-secondary">
								{{ row.completeness }}%
							</td>
						</tr>
						<tr v-if="expandedSessionId === row.id" class="bg-surface-secondary/50">
							<td colspan="5" class="p-4">
								<SessionDetail v-if="detail" :session="detail" />
								<p v-else class="p-4 text-center text-content-tertiary">
									{{ detailError ?? 'Loading…' }}
								</p>
								<div class="mt-4 text-right">
									<button
										type="button"
										class="text-xs text-danger hover:underline"
										@click="emit('delete', row)">
										Delete from history
									</button>
								</div>
							</td>
						</tr>
					</template>
				</tbody>
			</table>

			<div v-if="loading && rows.length === 0" class="p-8 text-center text-content-tertiary">
				Loading...
			</div>
			<div v-else-if="rows.length === 0" class="p-8 text-center text-content-tertiary">
				No history yet. Finish a session to see it here.
			</div>
		</div>
	</div>
</template>
