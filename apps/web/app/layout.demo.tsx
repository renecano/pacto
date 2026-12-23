import type { Metadata } from 'next';
import RootLayout, { viewport } from './layout';

const title = 'Pacto · demo';
const description =
  'Coordinación en tiempo real para los agentes de IA de un equipo: contratos, radar de choques y aprobaciones. Demo que corre en tu navegador.';

export const metadata: Metadata = {
  title,
  description,
  openGraph: { title, description, type: 'website' },
};

export { viewport };
export default RootLayout;
