import type { Session } from '@/api/sessions'
import { errorMessage } from './errorMessage'

type Linkable = Pick<Session, 'id' | 'slug'>

/** Studio links use the id alone: titles and slugs are not unique or stable. */
export function studioSessionPath(session: Pick<Session, 'id'>): string {
	return `/studio/sessions/${session.id}`
}

/**
 * The `sessionSlug` route param for a listener link: a readable title plus the
 * id. Only the id is used to find the session, so two creators with the same
 * title get different links and a renamed session or creator keeps its links.
 */
export function theaterParam(session: Linkable): string {
	return `${session.slug}-${session.id}`
}

export function theaterPath(session: Linkable): string {
	return `/theater/${theaterParam(session)}`
}

/** What to ask the API for, given a route param. Older links are a bare slug. */
export function sessionRefFromParam(param: string): string {
	return /-([0-9a-f]{24})$/.exec(param)?.[1] ?? param
}

/** Explain a failed session link in words. */
export function sessionLinkError(err: unknown): string {
	const message = err instanceof Error ? err.message : ''
	if (message === 'ambiguous_link')
		return 'This older link matches more than one session. Open the session from your list, or ask its creator for a new link.'
	if (message === 'not_found' || message === 'forbidden')
		return 'This session does not exist or is not available to you.'
	return errorMessage(err)
}
