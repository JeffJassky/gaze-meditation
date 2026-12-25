import { reactive, readonly } from 'vue'
import { authApi, type AuthUser } from '../api/auth'
import { beginNewIdentity } from '../api/client'

interface AuthState {
	user: AuthUser | null
	hydrated: boolean
	loading: boolean
}

const state = reactive<AuthState>({
	user: null,
	hydrated: false,
	loading: false,
})

/** Every change of user goes through here so stale requests are dropped first. */
function applyUser(user: AuthUser | null) {
	if (user?.id !== state.user?.id) beginNewIdentity()
	state.user = user
}

let hydratePromise: Promise<void> | null = null

async function hydrate(): Promise<void> {
	if (state.hydrated) return
	if (hydratePromise) return hydratePromise
	hydratePromise = (async () => {
		try {
			state.user = await authApi.me()
		} catch {
			state.user = null
		} finally {
			state.hydrated = true
			hydratePromise = null
		}
	})()
	return hydratePromise
}

async function login(username: string, password: string) {
	state.loading = true
	try {
		applyUser(await authApi.login({ username, password }))
		state.hydrated = true
	} finally {
		state.loading = false
	}
}

async function register(username: string, password: string, email?: string) {
	state.loading = true
	try {
		applyUser(await authApi.register({ username, password, email }))
		state.hydrated = true
	} finally {
		state.loading = false
	}
}

async function logout() {
	await authApi.logout()
	applyUser(null)
}

function setUser(user: AuthUser | null) {
	applyUser(user)
}

async function refreshUser() {
	try {
		applyUser(await authApi.me())
	} catch {
		// leave current user intact on transient failures
	}
}

export const auth = {
	state: readonly(state),
	hydrate,
	login,
	register,
	logout,
	setUser,
	refreshUser,
}
