import type { Metadata, Viewport } from 'next';
import type { ReactNode } from 'react';
import './globals.css';

export const metadata: Metadata = {
  title: 'Pacto · dashboard',
  description: 'Coordinación en tiempo real entre los agentes de IA de un equipo.',
};

export const viewport: Viewport = {
  colorScheme: 'dark',
  themeColor: '#0b0d10',
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="es">
      <body>{children}</body>
    </html>
  );
}
