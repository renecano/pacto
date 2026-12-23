'use client';
import { useEffect, useState } from 'react';
import { createDemoRoom, type DemoRole } from '../../mock/browser';
import { Dashboard } from './Dashboard';
import { Button } from './ui';
import s from './demo.module.css';

const ROLES: ReadonlyArray<{ role: DemoRole; label: string }> = [
  { role: 'ana', label: 'Ana (front)' },
  { role: 'beto', label: 'Beto (back)' },
  { role: 'front', label: 'Un agente (solo lectura)' },
];

/**
 * Root of the public demo (`pnpm --filter @pacto/web build:demo`): the real
 * dashboard over a scripted room that runs in the page. There is no server and
 * no sign-in, so the bar above it says what is simulated and lets the visitor
 * change sides or start over.
 */
export function DemoApp() {
  const [demo, setDemo] = useState(createDemoRoom);
  const [role, setRole] = useState<DemoRole>('ana');

  useEffect(() => {
    const scenario = demo.play();
    return () => scenario.stop();
  }, [demo]);

  const session = demo.sessions[role];
  return (
    <>
      <aside className={s.bar} aria-label="Demo" data-testid="demo-bar">
        <p className={s.text}>
          <strong>Demo.</strong> Una hackatón simulada que corre en tu navegador: los agentes siguen
          un guion y reaccionan a lo que apruebes, contestes o escribas.{' '}
          <span lang="en">Simulated room, dashboard in Spanish.</span>{' '}
          <a href="https://github.com/renecano/pacto" target="_blank" rel="noreferrer">
            Código y resultados reales
          </a>
        </p>
        <div className={s.controls}>
          <label className={s.role}>
            Ver como
            <select
              value={role}
              onChange={(e) => setRole(e.target.value as DemoRole)}
              data-testid="demo-role"
            >
              {ROLES.map((r) => (
                <option key={r.role} value={r.role}>
                  {r.label}
                </option>
              ))}
            </select>
          </label>
          <Button size="small" onClick={() => setDemo(createDemoRoom())} data-testid="demo-restart">
            Reiniciar
          </Button>
        </div>
      </aside>
      <Dashboard key={session.token} session={session} storeOptions={demo.transport} />
    </>
  );
}
