// The Computer API's schema (work 084), one import for its users: objects
// (schema-objects.ts), events and deltas (schema-events.ts), and operations
// (schema-methods.ts). The source of truth for schema/session-api.v1.json,
// which scripts/api-schema.mjs emits from `apiJsonSchema()` and `npm run check`
// diffs. The published schema, opc/schema/computer-api.v1.json, is this with the
// routes and `/work` (services/managed-agents/scripts/api-schema.ts).
//
// Shared by the runner and the host (both are a session's writer) and the
// relay, so it lives in src/api/ rather than src/runner/api/ (084's sketch).

import { Schema } from 'effect';
import { Delta, Event, EVENT_TYPES } from './schema-events.js';
import { ApprovalOrQuestion, CLIENT_NOTIFICATIONS, CreateBotBody, CreateScheduleBody, CreateSessionBody, HTTP_METHODS, METHODS, NOTIFICATIONS, OrganizationSettings, UpdateBotBody, UpdateScheduleBody, UpdateSessionBody } from './schema-methods.js';
import { Actor, ApiError, Ask, Bot, BotDoc, BotEvent, BotNeed, BotUse, Capabilities, Conversation, DeclineAnswer, Person, Result, Schedule, ScheduleRun, Secret, Session, SessionSurface, Turn, TurnSummary } from './schema-objects.js';

export * from './schema-events.js';
export * from './schema-methods.js';
export * from './schema-objects.js';

export const API_SCHEMA_ID = 'https://opencomputer.dev/schemas/session-api.v1.json';

/** The sessions' part of the contract as one JSON Schema (draft 2020-12) document, deterministic. */
export function apiJsonSchema(): Record<string, unknown> {
  const all = { ...METHODS, ...HTTP_METHODS };
  const methods = Object.fromEntries(Object.entries(all).map(([name, m]) => [name, Schema.Struct({ params: m.params, result: m.result })]));
  const root = Schema.Struct({
    objects: Schema.Struct({ Session, SessionSurface, Turn, TurnSummary, Ask, DeclineAnswer, Actor, Person, Capabilities, Secret, Schedule, ScheduleRun, Bot, Conversation, BotNeed, BotEvent, BotDoc, BotUse, Result, Error: ApiError, Event, Delta }),
    methods: Schema.Struct(methods),
    notifications: Schema.Struct(NOTIFICATIONS),
    clientNotifications: Schema.Struct(CLIENT_NOTIFICATIONS),
    http: Schema.Struct({ createSession: CreateSessionBody, updateSession: UpdateSessionBody, answerAsk: ApprovalOrQuestion, createSchedule: CreateScheduleBody, updateSchedule: UpdateScheduleBody, createBot: CreateBotBody, updateBot: UpdateBotBody, settings: OrganizationSettings }),
  });
  const doc = Schema.toJsonSchemaDocument(root) as unknown as { schema: Record<string, unknown>; definitions: Record<string, unknown> };
  return {
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    $id: API_SCHEMA_ID,
    title: 'OpenComputer Computer API v1: sessions',
    description: 'Objects, events, WebSocket methods and notifications of the Computer API. Generated from computer/src/api/schema.ts; do not edit.',
    'x-eventTypes': EVENT_TYPES,
    'x-socketOnly': Object.entries(all).filter(([, m]) => 'socketOnly' in m).map(([name]) => name),
    ...doc.schema,
    $defs: doc.definitions,
  };
}
