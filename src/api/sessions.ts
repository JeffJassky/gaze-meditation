import { apiRequest } from './client'
import { qs } from '@/utils/queryString'
import type {
	Session,
	SessionListResult,
	SessionStatus,
} from '@shared/types'

// Re-export types so existing `import type { X } from '@/api/sessions'` works.
export type {
	Session,
	SessionStatus,
	SessionListResult,
	SceneBlock,
	SceneRegion,
	SessionAsset,
	SessionAudio,
	SessionSettings,
	SessionVisibility,
	SessionAudience,
	AssetKind,
	MasterAudio,
	VoiceOrigin,
	VoiceStructure,
} from '@shared/types'

// --- Client ------------------------------------------------------------------

export interface ListSessionsParams {
	mine?: boolean
	owner?: string
	audience?: string
	tag?: string
	q?: string
	status?: SessionStatus
	limit?: number
	page?: number
}


/** Slug of the introductory session that Home and the player treat specially. */
export const TRAINING_SLUG = 'initial-training-short'

export const sessionsApi = {
	list: (params: ListSessionsParams = {}) =>
		apiRequest<SessionListResult>(`/sessions${qs(params as Record<string, unknown>)}`),
	/** Every matching session: the server returns at most 100 at a time. */
	listAll: async (params: Omit<ListSessionsParams, 'limit' | 'page'> = {}) => {
		const all = new Map<string, Session>()
		for (let page = 1; ; page++) {
			const res = await sessionsApi.list({ ...params, limit: 100, page })
			for (const s of res.items) all.set(s.id, s)
			if (!res.hasMore) return [...all.values()]
		}
	},
	get: (idOrSlug: string) => apiRequest<Session>(`/sessions/${idOrSlug}`),
	create: (body: Partial<Session>) =>
		apiRequest<Session>('/sessions', { method: 'POST', body: JSON.stringify(body) }),
	update: (id: string, body: Partial<Session>) =>
		apiRequest<Session>(`/sessions/${id}`, {
			method: 'PATCH',
			body: JSON.stringify(body),
		}),
	delete: (id: string) =>
		apiRequest<{ ok: true }>(`/sessions/${id}`, { method: 'DELETE' }),
	/** Publishes exactly the given saved revision, or fails with `stale_revision`. */
	publish: (saved: Pick<Session, 'id' | 'updatedAt' | 'visibility'>) =>
		apiRequest<Session>(`/sessions/${saved.id}/publish`, {
			method: 'POST',
			body: JSON.stringify({ updatedAt: saved.updatedAt, visibility: saved.visibility }),
		}),
	unpublish: (id: string) =>
		apiRequest<Session>(`/sessions/${id}/unpublish`, { method: 'POST' }),
}
