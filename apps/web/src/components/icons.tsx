import type { View } from '../lib/route';

/** Inline SVG icons (no icon font or CDN). Decorative: hidden from assistive tech. */
const PATHS: Record<View | 'logo', string> = {
  agents: 'M8 8a3 3 0 1 0 0-6 3 3 0 0 0 0 6Zm-5 6c0-2.8 2.2-4.5 5-4.5s5 1.7 5 4.5',
  tasks: 'M2.5 3.5h11M2.5 8h11M2.5 12.5h7',
  contracts: 'M4 2.5h6l2.5 2.5v8.5h-8.5zM6 7h4.5M6 10h4.5',
  alerts: 'M8 2 14.5 13.5h-13zM8 6.5v3.2M8 11.6v.2',
  approvals: 'M3 8.5 6.5 12 13 4.5',
  messages: 'M2.5 3.5h11v7.5h-6.5l-3 2.5v-2.5h-1.5z',
  logo: '',
};

export function NavIcon({ view, className }: { view: View; className?: string }) {
  return (
    <svg
      className={className}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d={PATHS[view]} />
    </svg>
  );
}

export function Logo({ className }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 24 24" aria-hidden="true">
      <rect x="1" y="1" width="22" height="22" rx="6" fill="#161a20" stroke="#323a46" />
      <path
        d="M7 15.5c2-4 8-4 10 0"
        fill="none"
        stroke="#8ea8ff"
        strokeWidth="2"
        strokeLinecap="round"
      />
      <circle cx="7.5" cy="9" r="2" fill="#e6e8eb" />
      <circle cx="16.5" cy="9" r="2" fill="#c4a7ff" />
    </svg>
  );
}
