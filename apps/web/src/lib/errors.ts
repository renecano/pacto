import { PactoApiError } from '@pacto/protocol';

/** A Spanish, human-readable explanation of a failed action. */
export function describeActionError(err: unknown): string {
  if (err instanceof PactoApiError) {
    switch (err.code) {
      case 'human_required':
        return 'Esta acción la tiene que hacer una persona: un token de agente no puede aprobar, contestar ni decidir.';
      case 'forbidden':
        return `No tienes permiso para hacer esto (${err.message}).`;
      case 'not_found':
        return 'Ya no existe: puede que otra persona lo haya resuelto o borrado.';
      case 'conflict':
        return `Alguien se adelantó: ${err.message}.`;
      case 'version_mismatch':
        return 'Los datos cambiaron mientras tanto. Revisa la versión actual y vuelve a intentar.';
      case 'unauthorized':
        return 'El servidor no reconoce tu token. Vuelve a conectarte.';
      case 'rate_limited':
        return 'Demasiadas peticiones seguidas. Espera un minuto.';
      case 'bad_request':
        return `El servidor rechazó los datos enviados (${err.message}).`;
      case 'network':
        return 'No se pudo contactar al servidor. Revisa tu conexión.';
      case 'invalid_response':
        return 'El servidor respondió algo que no cumple el protocolo de Pacto.';
      case 'internal':
        return 'El servidor tuvo un error interno. Vuelve a intentar en un momento.';
    }
  }
  return err instanceof Error ? err.message : 'Error desconocido.';
}
