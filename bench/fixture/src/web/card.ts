import type { User } from '@/api/users';

export function renderCard(user: User): string {
  return `<div class="card">${user.id}</div>`;
}
