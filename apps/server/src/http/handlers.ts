import { PROTOCOL_VERSION } from '@pacto/protocol';
import type { Core } from '../core.js';
import * as agents from '../services/agents.js';
import * as claims from '../services/claims.js';
import * as messages from '../services/messages.js';
import * as rooms from '../services/rooms.js';
import { eventsAfter, headSeq, snapshot } from '../services/snapshot.js';
import * as tasks from '../services/tasks.js';
import type { Handlers } from './app.js';

/** Handlers for the coordination core: rooms, agents, tasks, claims, messages, events. */
export function coreHandlers(core: Core, version: string): Handlers {
  return {
    health: async () => ({ ok: true, version, protocol: PROTOCOL_VERSION }),
    createRoom: async ({ body }) => rooms.createRoom(core, body),
    joinRoom: async ({ body }) => rooms.joinRoom(core, body),
    getInvite: async ({ auth }) => rooms.getInvite(core, auth),
    me: async ({ auth }) => ({ room: auth.room, member: auth.member, agent: auth.agent }),
    state: async ({ auth }) => snapshot(core, auth),
    events: async ({ auth, query }) => ({
      events: await eventsAfter(core, auth.room.id, query.after, query.limit),
      headSeq: await headSeq(core, auth.room.id),
    }),
    registerAgent: async ({ auth, body }) => agents.registerAgent(core, auth, body),
    updateAgent: async ({ auth, params, body }) => agents.updateAgent(core, auth, params.id!, body),
    reportEdit: async ({ auth, params, body }) => agents.reportEdit(core, auth, params.id!, body),
    reportProgress: async ({ auth, params, body }) =>
      agents.reportProgress(core, auth, params.id!, body),
    createTask: async ({ auth, body }) => tasks.createTask(core, auth, body),
    updateTask: async ({ auth, params, body }) => tasks.updateTask(core, auth, params.id!, body),
    claimTask: async ({ auth, params }) => tasks.claimTask(core, auth, params.id!),
    handoffTask: async ({ auth, params, body }) => tasks.handoffTask(core, auth, params.id!, body),
    acceptHandoff: async ({ auth, params }) => tasks.acceptHandoff(core, auth, params.id!),
    askQuestion: async ({ auth, body }) => tasks.askQuestion(core, auth, body),
    answerQuestion: async ({ auth, params, body }) =>
      tasks.answerQuestion(core, auth, params.id!, body),
    requestTaskChange: async ({ auth, body }) => tasks.requestTaskChange(core, auth, body),
    decideTaskChange: async ({ auth, params, body }) =>
      tasks.decideTaskChange(core, auth, params.id!, body),
    createClaim: async ({ auth, body }) => claims.createClaim(core, auth, body),
    releaseClaim: async ({ auth, params }) => claims.releaseClaim(core, auth, params.id!),
    sendMessage: async ({ auth, body }) => messages.sendMessage(core, auth, body),
    inbox: async ({ auth, query }) => messages.inbox(core, auth, query.after),
  };
}
