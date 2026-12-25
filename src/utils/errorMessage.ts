/** What the server's error codes mean, for the people who see them. */
const MESSAGES: Record<string, string> = {
	ambiguous_link: 'This link matches more than one session. Ask its creator for a new link.',
	current_and_new_password_required: 'Enter your current password and a new one.',
	elevenlabs_key_missing: 'Add your ElevenLabs API key in Account first.',
	email_required: 'Enter an email address.',
	email_taken: 'That email address is already in use.',
	file_too_large: 'That file is too large.',
	forbidden: 'You do not have access to this.',
	internal_error: 'Something went wrong on our side. Try again in a moment.',
	invalid_avatar_asset: 'That picture could not be used. Try another one.',
	invalid_content_type: 'That type of file is not supported.',
	invalid_credentials: 'That username and password do not match.',
	invalid_current_password: 'Your current password is not right.',
	invalid_email: 'That does not look like an email address.',
	invalid_image: 'That picture could not be read. Try another one.',
	invalid_input: 'Some of what you entered could not be saved. Check it and try again.',
	invalid_or_expired_token: 'This link has expired or was already used. Request a new one.',
	invalid_username: 'Usernames are 2 to 32 letters, numbers, dots, dashes or underscores.',
	not_found: 'This does not exist or is not available to you.',
	password_changed_elsewhere: 'Your password was just changed somewhere else. Sign in again.',
	password_too_short: 'Use a password of at least 8 characters.',
	resize_failed: 'That picture could not be resized. Try another one.',
	session_empty: 'Add at least one scene first: a published session needs something to play.',
	session_not_placeable: 'That session cannot be added to this playlist.',
	stale_revision: 'This was changed somewhere else. Reload to see the latest version.',
	title_required: 'Give it a title first.',
	unauthorized: 'You have been signed out. Sign in again to continue.',
	upload_not_found: 'The upload did not finish. Try again.',
	username_and_password_required: 'Enter a username and password.',
	username_taken: 'That username is taken.',
	verification_email_not_sent: 'The verification email could not be sent, so nothing was changed. Try again later.',
}

/** Words to show for anything a `catch` may receive. */
export function errorMessage(e: unknown): string {
	const { name, message } = (e ?? {}) as { name?: string; message?: string }
	// What fetch() throws when there is no answer at all.
	if (name === 'TypeError' && /fetch|network|load failed/i.test(message ?? ''))
		return 'Could not reach the server. Check your connection and try again.'
	if (name === 'TimeoutError') return 'The server took too long to answer. Try again.'
	const text = message || (typeof e === 'string' ? e : '')
	return MESSAGES[text] ?? (text || 'Something went wrong. Try again.')
}
