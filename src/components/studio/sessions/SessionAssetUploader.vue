<script setup lang="ts">
import { errorMessage } from '@/utils/errorMessage'
import { ref } from 'vue'
import { uploadFile, inferAssetKind, type UploadProgress } from '@/api/uploads'
import { assetsApi } from '@/api/assets'
import type { AssetKind } from '@/api/assets'
import type { SessionAsset } from '@/api/sessions'

/**
 * Tiny per-file uploader. Owns its own progress state and emits a finished
 * asset payload upward. Intentionally stateless across mounts — each upload
 * is a fire-and-forget row in the parent list.
 *
 * After the S3 PUT completes, the uploaded file is also registered in the
 * shared Asset collection via POST /assets so it shows up in the editor's
 * global asset picker. The emitted payload still carries the session-embed
 * shape so the parent can keep populating `session.assets` for backcompat.
 */
const props = defineProps<{ file: File; kind?: AssetKind }>()
const emit = defineEmits<{
	done: [asset: Omit<SessionAsset, 'id'> & { id?: string }]
	error: [message: string]
}>()

const progress = ref<UploadProgress>({ loaded: 0, total: props.file.size, percent: 0 })
const status = ref<'uploading' | 'done' | 'error'>('uploading')
const errorMsg = ref('')

async function run() {
	try {
		const kind = props.kind ?? inferAssetKind(props.file.type || '')
		const { key, contentType, size } = await uploadFile(props.file, kind, (p) => {
			progress.value = p
		})

		// Register in the shared Asset collection. Best-effort: if the
		// registration fails (network blip, auth loss) we still emit the
		// `done` event so the session-embedded subdoc is updated and the
		// upload isn't lost — the next run against the same S3 key will
		// idempotently create the Asset row because POST /assets is
		// upsert-by-(owner, key).
		let registeredId: string | undefined
		try {
			const registered = await assetsApi.register({
				kind,
				key,
				label: props.file.name,
				contentType,
				size,
			})
			registeredId = registered.id
		} catch (e) {
			console.warn('[SessionAssetUploader] /assets register failed', e)
		}

		status.value = 'done'
		emit('done', {
			id: registeredId,
			kind,
			key,
			label: props.file.name,
			contentType,
			size,
		})
	} catch (e) {
		status.value = 'error'
		errorMsg.value = errorMessage(e)
		emit('error', errorMsg.value)
	}
}

// Auto-start on mount. Parent adds this row the moment a file is picked.
run()
</script>

<template>
	<div class="flex items-center gap-3 bg-surface border border-edge rounded-lg px-3 py-2">
		<div class="flex-1 min-w-0">
			<div class="text-sm text-content truncate">{{ file.name }}</div>
			<div class="mt-1 h-1.5 rounded-full bg-surface-tertiary overflow-hidden">
				<div
					class="h-full transition-all"
					:class="{
						'bg-content-secondary': status === 'uploading',
						'bg-success': status === 'done',
						'bg-danger': status === 'error',
					}"
					:style="{ width: (status === 'done' ? 100 : progress.percent) + '%' }" />
			</div>
			<div class="text-xs mt-1" :class="status === 'error' ? 'text-danger' : 'text-content-tertiary'">
				<span v-if="status === 'uploading'">{{ progress.percent }}%</span>
				<span v-else-if="status === 'done'">Uploaded</span>
				<span v-else>Error: {{ errorMsg }}</span>
			</div>
		</div>
	</div>
</template>
