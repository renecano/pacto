import type {
  AgentStatus,
  AgentTool,
  AlertKind,
  ContractKind,
  ProposalStatus,
  Severity,
  SymbolChangeKind,
  SymbolKind,
  TaskStatus,
} from '@pacto/protocol';

/** Spanish labels for every protocol enum the UI shows. */

export const TOOL_LABEL: Record<AgentTool, string> = {
  'claude-code': 'Claude Code',
  codex: 'Codex',
  cursor: 'Cursor',
  other: 'Otra herramienta',
};

export const AGENT_STATUS_LABEL: Record<AgentStatus, string> = {
  active: 'Activo',
  idle: 'Inactivo',
  offline: 'Desconectado',
};

export const TASK_STATUS_LABEL: Record<TaskStatus, string> = {
  open: 'Abierta',
  claimed: 'Reclamada',
  in_progress: 'En curso',
  blocked: 'Bloqueada',
  review: 'En revisión',
  done: 'Hecha',
  cancelled: 'Cancelada',
};

export const ALERT_KIND_LABEL: Record<AlertKind, string> = {
  claim_conflict: 'Conflicto de reserva',
  symbol_collision: 'Colisión de símbolo',
  contract_violation: 'Violación de contrato',
  contract_drift: 'Deriva de contrato',
  dependency_break: 'Dependencia rota',
  task_dependency: 'Dependencia de tarea',
};

export const SEVERITY_LABEL: Record<Severity, string> = {
  critical: 'Crítica',
  warning: 'Advertencia',
  info: 'Info',
};

export const CONTRACT_KIND_LABEL: Record<ContractKind, string> = {
  openapi: 'OpenAPI',
  typescript: 'TypeScript',
  'json-schema': 'JSON Schema',
  event: 'Evento',
};

export const PROPOSAL_STATUS_LABEL: Record<ProposalStatus, string> = {
  pending: 'Pendiente',
  approved: 'Aprobada',
  rejected: 'Rechazada',
  superseded: 'Reemplazada',
  withdrawn: 'Retirada',
};

export const SYMBOL_CHANGE_LABEL: Record<SymbolChangeKind, string> = {
  added: 'nuevo',
  modified: 'modificado',
  removed: 'eliminado',
};

export const SYMBOL_KIND_LABEL: Record<SymbolKind, string> = {
  function: 'función',
  class: 'clase',
  method: 'método',
  property: 'propiedad',
  interface: 'interfaz',
  type: 'tipo',
  enum: 'enum',
  variable: 'variable',
  namespace: 'namespace',
};

function duration(ms: number): string {
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s} s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h} h`;
  return `${Math.floor(h / 24)} d`;
}

/** "hace 5 s", "hace 3 min"... relative to `now`. */
export function relativeTime(at: number, now: number): string {
  if (now - at < 5000) return 'ahora';
  return `hace ${duration(now - at)}`;
}

/** "en 3 min" for a future instant; "ya" if it passed. */
export function untilTime(at: number, now: number): string {
  if (at - now < 1000) return 'ya';
  return `en ${duration(at - now)}`;
}

const timeFormat = new Intl.DateTimeFormat('es', {
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hour12: false,
});
const dateTimeFormat = new Intl.DateTimeFormat('es', {
  day: '2-digit',
  month: 'short',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
});

export function clockTime(at: number): string {
  return timeFormat.format(at);
}

export function dateTime(at: number): string {
  return dateTimeFormat.format(at);
}
