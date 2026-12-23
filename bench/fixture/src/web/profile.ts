import type { User } from '../api/users';

export function renderProfile(user: User): string {
  return `<p>${user.email}</p>`;
}
