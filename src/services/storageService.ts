import type { User, SessionLog } from '../types';

const KEYS = {
  USERS: 'ncrs_users',
  SESSIONS: 'ncrs_sessions'
};

/** Browser storage can be blocked, full or damaged; none of that may stop a session. */
const read = <T>(key: string): T[] => {
  try {
    const list = JSON.parse(localStorage.getItem(key) ?? '[]');
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
};

const store = (key: string, list: unknown[]): void => {
  try {
    localStorage.setItem(key, JSON.stringify(list));
  } catch (e) {
    console.warn('[storage] could not save', key, e);
  }
};

export const getUsers = (): User[] => read<User>(KEYS.USERS);

export const saveUser = (user: User): void => {
  const users = getUsers();
  const existingIndex = users.findIndex(u => u.id === user.id);
  if (existingIndex >= 0) {
    users[existingIndex] = user;
  } else {
    users.push(user);
  }
  store(KEYS.USERS, users);
};

export const getSessions = (): SessionLog[] => read<SessionLog>(KEYS.SESSIONS);

/** Remove one person's run, found by when it started: server copies have other ids. */
export const deleteSession = (subjectId: string, startTime: string): void => {
  store(KEYS.SESSIONS, getSessions().filter(s => s.subjectId !== subjectId || s.startTime !== startTime));
};

export const saveSession = (session: SessionLog): void => {
  const sessions = getSessions();
  sessions.push(session);
  store(KEYS.SESSIONS, sessions);
  
  // Update user score reference
  const users = getUsers();
  const user = users.find(u => u.id === session.subjectId);
  if (user) {
    user.totalScore += session.totalScore;
    user.history.push(session.id);
    saveUser(user);
  }
};

export const seedDatabase = (): void => {
  if (getUsers().length === 0) {
    const mockUsers: User[] = [
      { id: 'SUB_001', name: 'Subject Alpha', totalScore: 4500, history: [] },
      { id: 'SUB_002', name: 'Subject Beta', totalScore: 1200, history: [] },
    ];
    store(KEYS.USERS, mockUsers);
  }
};