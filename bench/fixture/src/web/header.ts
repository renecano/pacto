import type { User } from '../api';

export function renderHeader(user: User): string {
  return `<header>${user.id}</header>`;
}
