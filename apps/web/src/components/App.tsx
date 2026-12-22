'use client';
import { PROTOCOL_VERSION, routes, PactoClient, isClaimActive, PactoEvent } from '@pacto/protocol';

export function App() {
  return (
    <div>
      {PROTOCOL_VERSION} {typeof routes} {typeof PactoClient} {typeof isClaimActive}{' '}
      {typeof PactoEvent}
    </div>
  );
}
