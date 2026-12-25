import { apiRequest } from './client'
import { qs } from '@/utils/queryString'
import type { PlaylistDoc, PlaylistListResult } from '@shared/types'

// Re-export types so existing imports work.
export type { PlaylistDoc, PlaylistListResult, PlaylistVisibility } from '@shared/types'

export interface ListPlaylistsParams {
	mine?: boolean
	owner?: string
	limit?: number
	page?: number
}


export const playlistsApi = {
	list: (params: ListPlaylistsParams = {}) =>
		apiRequest<PlaylistListResult>(`/playlists${qs(params as Record<string, unknown>)}`),
	/** Every matching playlist: the server returns at most 100 at a time. */
	listAll: async (params: Omit<ListPlaylistsParams, 'limit' | 'page'> = {}) => {
		const all = new Map<string, PlaylistDoc>()
		for (let page = 1; ; page++) {
			const res = await playlistsApi.list({ ...params, limit: 100, page })
			for (const p of res.items) all.set(p.id, p)
			if (!res.hasMore) return [...all.values()]
		}
	},
	get: (id: string, populate = false) =>
		apiRequest<PlaylistDoc>(`/playlists/${id}${populate ? '?populate=1' : ''}`),
	create: (body: Partial<PlaylistDoc>) =>
		apiRequest<PlaylistDoc>('/playlists', { method: 'POST', body: JSON.stringify(body) }),
	update: (id: string, body: Partial<PlaylistDoc>) =>
		apiRequest<PlaylistDoc>(`/playlists/${id}`, {
			method: 'PATCH',
			body: JSON.stringify(body),
		}),
	delete: (id: string) =>
		apiRequest<{ ok: true }>(`/playlists/${id}`, { method: 'DELETE' }),
	addSession: (id: string, sessionId: string, position?: number) =>
		apiRequest<PlaylistDoc>(`/playlists/${id}/sessions`, {
			method: 'POST',
			body: JSON.stringify({ sessionId, position }),
		}),
	removeSession: (id: string, sessionId: string) =>
		apiRequest<PlaylistDoc>(`/playlists/${id}/sessions/${sessionId}`, {
			method: 'DELETE',
		}),
}
