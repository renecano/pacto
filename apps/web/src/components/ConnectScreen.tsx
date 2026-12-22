'use client';
import { useState, type FormEvent } from 'react';
import { PactoClient } from '@pacto/protocol';
import { describeActionError } from '../lib/errors';
import { isValidToken, normalizeServerUrl, type Session } from '../lib/session';
import { Logo } from './icons';
import { Button, ErrorNote, Field, Note, inputClass } from './ui';
import s from './connect.module.css';

export interface ConnectScreenProps {
  defaultServer: string;
  /** Message to show above the form (e.g. why the previous session ended). */
  notice: string | null;
  onConnected(session: Session): void;
  /** Injected in tests. */
  fetchImpl?: typeof fetch;
}

export function ConnectScreen({
  defaultServer,
  notice,
  onConnected,
  fetchImpl,
}: ConnectScreenProps) {
  const [server, setServer] = useState(defaultServer);
  const [token, setToken] = useState('');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    const serverUrl = normalizeServerUrl(server);
    if (!serverUrl) {
      setError('La URL del servidor no es válida. Usa http:// o https://.');
      return;
    }
    const t = token.trim();
    if (!isValidToken(t)) {
      setError('El token debe empezar con pm_ (integrante) o pa_ (agente).');
      return;
    }
    setPending(true);
    try {
      // Check the pair before storing it, so a typo never becomes a broken session.
      await new PactoClient({
        baseUrl: serverUrl,
        token: t,
        ...(fetchImpl ? { fetch: fetchImpl } : {}),
      }).call('me');
      onConnected({ serverUrl, token: t });
    } catch (err) {
      setError(describeActionError(err));
      setPending(false);
    }
  }

  return (
    <div className={s.wrap}>
      <main className={s.card} data-testid="connect-screen">
        <div className={s.head}>
          <Logo className={s.logo} />
          <h1>Conectar a una room de Pacto</h1>
        </div>
        <p className={s.lead}>
          El dashboard muestra en tiempo real qué hace cada agente del equipo, los contratos
          pactados y las alertas del radar.
        </p>
        {notice ? <Note testId="connect-notice">{notice}</Note> : null}
        <form className={s.form} onSubmit={(e) => void submit(e)} noValidate>
          <Field label="Servidor">
            {(id) => (
              <input
                id={id}
                className={inputClass}
                value={server}
                onChange={(e) => setServer(e.target.value)}
                autoComplete="url"
                spellCheck={false}
                inputMode="url"
                data-testid="connect-server"
              />
            )}
          </Field>
          <Field label="Token" hint="Se guarda solo en este navegador (localStorage).">
            {(id) => (
              <input
                id={id}
                className={inputClass}
                type="password"
                value={token}
                onChange={(e) => setToken(e.target.value)}
                autoComplete="off"
                spellCheck={false}
                placeholder="pm_…"
                data-testid="connect-token"
              />
            )}
          </Field>
          {error ? <ErrorNote testId="connect-error">{error}</ErrorNote> : null}
          <Button type="submit" variant="primary" pending={pending} data-testid="connect-submit">
            {pending ? 'Conectando…' : 'Conectar'}
          </Button>
        </form>
        <ul className={s.help}>
          <li>
            Tu token de integrante (<code>pm_…</code>) lo entrega el servidor al crear la room o al
            unirte con el código de invitación.
          </li>
          <li>
            Un enlace con <code>#token=pm_…</code> también funciona: el token pasa a este navegador
            y se borra de la barra de direcciones.
          </li>
          <li>
            Con un token de agente (<code>pa_…</code>) puedes mirar, pero no aprobar ni contestar.
          </li>
        </ul>
        <p className={s.privacy}>
          El token viaja solo al servidor indicado, en la cabecera Authorization. Nunca en la URL.
        </p>
      </main>
    </div>
  );
}
