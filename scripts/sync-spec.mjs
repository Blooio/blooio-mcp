// Compiles the Blooio v4 OpenAPI spec into src/operations.json, the compact
// operation list the MCP server turns into tools.
//
//   node scripts/sync-spec.mjs [spec-path-or-url]
//
// Defaults to the monorepo's backend spec; outside the monorepo pass
// https://docs.blooio.com/openapi.v4.json (the same document).
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const mcpRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const MONOREPO_SPEC = resolve(
  mcpRoot,
  "../workers/backend/src/v4/openapi.json",
);
export const OUTPUT = join(mcpRoot, "src/operations.json");

const HTTP_METHODS = ["get", "post", "put", "patch", "delete"];

// API-key management only accepts OAuth app tokens, and the MCP app does not
// request the apikeys scopes, so these could never succeed through the MCP.
const EXCLUDED_TAGS = new Set(["API Keys"]);

// Alternate spellings of an operation that already has a tool.
const SKIPPED_OPERATIONS = new Set([
  "refreshLocationContactsGet",
  "lookupPhoneNumberPost",
]);

// Names published by the hand-written 4.0 tool set; clients may call them.
const TOOL_NAME_OVERRIDES = {
  getMe: "me",
  attachContactIdentity: "add_contact_identity",
  detachContactIdentity: "remove_contact_identity",
  sendMessageToChat: "send_chat_message",
  getChatMessage: "get_message",
};

const DROPPED_SCHEMA_KEYS = new Set([
  "example",
  "examples",
  "discriminator",
  "$schema",
  "xml",
  "externalDocs",
]);

const MAX_TOOL_DESCRIPTION = 1200;
const MAX_FIELD_DESCRIPTION = 400;
const MAX_NESTING = 1;

const snake = (s) =>
  s
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/[-\s]+/g, "_")
    .toLowerCase();

const camel = (s) =>
  s.toLowerCase().replace(/[-_]+([a-z0-9])/g, (_, c) => c.toUpperCase());

/** First paragraph, capped, so tool listings stay small enough for a model's context. */
function trimDescription(text, max) {
  if (!text) return undefined;
  const first = text.trim().split(/\n\s*\n/)[0].trim();
  return first.length > max ? `${first.slice(0, max - 1).trimEnd()}…` : first;
}

function makeResolver(spec) {
  const lookup = (ref) =>
    ref
      .replace(/^#\//, "")
      .split("/")
      .reduce((node, key) => node[key], spec);

  // Inline every $ref; a ref already on the current path is recursive and
  // becomes an unconstrained schema. Below MAX_NESTING object levels a schema
  // keeps only its type and description, so one rich-content field cannot
  // dominate the tool listing; the API's 422 names any malformed field.
  function resolveSchema(node, depth = 0, seen = new Set()) {
    if (Array.isArray(node)) return node.map((n) => resolveSchema(n, depth, seen));
    if (!node || typeof node !== "object") return node;
    if (node.$ref) {
      if (seen.has(node.$ref)) return {};
      const resolved = resolveSchema(lookup(node.$ref), depth, new Set([...seen, node.$ref]));
      // A schema that doesn't describe itself is described where it's used.
      if (resolved.description || !node.description) return resolved;
      return { ...resolved, description: trimDescription(node.description, MAX_FIELD_DESCRIPTION) };
    }
    if (depth > MAX_NESTING && (node.properties || node.items || node.oneOf || node.anyOf || node.allOf)) {
      return {
        ...(node.type ? { type: node.type } : {}),
        ...(node.description
          ? { description: trimDescription(node.description, MAX_FIELD_DESCRIPTION) }
          : {}),
      };
    }
    const out = {};
    for (const [key, value] of Object.entries(node)) {
      if (DROPPED_SCHEMA_KEYS.has(key) || key.startsWith("x-")) continue;
      if (key === "description") {
        out.description = trimDescription(value, MAX_FIELD_DESCRIPTION);
      } else if (key === "properties") {
        out.properties = Object.fromEntries(
          Object.entries(value).map(([k, v]) => [k, resolveSchema(v, depth + 1, seen)]),
        );
      } else {
        out[key] = resolveSchema(value, depth, seen);
      }
    }
    return out;
  }

  const resolveRef = (node) => (node?.$ref ? lookup(node.$ref) : node);
  return { resolveSchema, resolveRef };
}

/** Merge an object body's allOf members into one property map. */
function flattenObject(schema) {
  const properties = { ...schema.properties };
  const required = [...(schema.required || [])];
  for (const member of schema.allOf || []) {
    const flat = flattenObject(member);
    Object.assign(properties, flat.properties);
    required.push(...flat.required);
  }
  return { properties, required };
}

function compileBody(op, resolveSchema) {
  const content = op.requestBody?.content;
  if (!content) return null;
  if (content["application/json"]) {
    const schema = resolveSchema(content["application/json"].schema);
    return { type: "json", ...flattenObject(schema), fileFields: [] };
  }
  if (content["multipart/form-data"]) {
    const schema = resolveSchema(content["multipart/form-data"].schema);
    const { properties, required } = flattenObject(schema);
    const fileFields = Object.keys(properties).filter(
      (k) => properties[k].format === "binary",
    );
    for (const field of fileFields) {
      properties[field] = {
        type: "string",
        description: "Public URL of the file to upload.",
      };
    }
    return { type: "multipart", properties, required, fileFields };
  }
  throw new Error(
    `${op.operationId}: unsupported request content ${Object.keys(content)}`,
  );
}

// OpenAI plugin guideline 6.3: destructiveHint is true for deletion, overwriting,
// cancellation, access revocation, or an irreversible send or charge, and false
// only for an additive write. Being able to undo an action does not make it
// non-destructive. openWorldHint is true when the tool acts on, or reads live
// from, anything outside the org's Blooio account: a person, a device, a URL,
// the phone network, a carrier or the 10DLC registry, Google's RCS review, or a
// payment processor. Webhooks to the org's own endpoints don't count.
// readOnlyHint is true only when the tool cannot change state, including a
// computation that does not store or charge.
export const TOOL_ANNOTATIONS = {
  me: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  get_my_default_priority: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  list_numbers: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  get_contact_card: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
  update_contact_card: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  upload_contact_card_avatar: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  request_call_forwarding: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
  list_location_contacts: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
  refresh_location_contacts: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
  get_location_contact: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
  list_channels: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  list_available_blooio_numbers: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  purchase_blooio_numbers: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  get_blooio_purchase: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
  get_channel: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  remove_blooio_number: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  get_channel_capabilities: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  get_channel_health: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  get_channel_settings: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  update_channel_settings: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
  update_channel_profile: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
  send_message_to_channel: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  list_channel_location_contacts: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
  refresh_channel_location_contacts: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
  get_channel_location_contact: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
  list_priorities: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  create_priority: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  get_priority: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  update_priority: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
  delete_priority: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
  list_contacts: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  create_contact: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  get_contact: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  update_contact: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
  delete_contact: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
  merge_contact: { readOnlyHint: false, destructiveHint: true, openWorldHint: true }, // true: flagged by OpenAI's Dec 17 scan, see #85
  list_contact_identities: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  add_contact_identity: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  update_contact_identity: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
  remove_contact_identity: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
  get_contact_capabilities: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
  get_contact_timeline: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  list_contact_tags: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  add_contact_tags: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  remove_contact_tag: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
  list_groups: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  create_group: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  get_group: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  update_group: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  delete_group: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
  list_group_members: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  set_group_icon: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  remove_group_icon: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  list_chats: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  create_chat: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  get_chat: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  update_chat: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  set_typing: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
  stop_typing: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
  mark_chat_read: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  share_contact_card: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  get_chat_focus: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
  send_poll: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  vote_poll: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  get_poll_results: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  get_chat_background: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
  set_chat_background: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  remove_chat_background: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  list_chat_messages: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  send_chat_message: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  send_message: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  get_message: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  get_message_status: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  list_message_events: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  add_reaction: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  notify_message: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  list_webhooks: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  create_webhook: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
  list_webhook_versions: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  get_webhook: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  update_webhook: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  delete_webhook: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
  rotate_webhook_secret: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
  list_webhook_deliveries: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  replay_webhook_delivery: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  list_events: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  get_event: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  list_tickets: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  create_ticket: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  get_ticket: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  update_ticket: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
  list_ticket_comments: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  add_ticket_comment: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  submit_ticket_resolution: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
  retry_ticket_reply: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  lookup_phone_number: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  batch_lookup_phone_numbers: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  evaluate_bloobability_v3: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  list_org_numbers: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  buy_numbers: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  search_available_numbers: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
  list_number_purchases: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  get_number_purchase: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
  get_number: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  update_number: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  release_number: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  get_ten_dlc_options: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
  get_ten_dlc_brand: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  put_ten_dlc_brand: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  send_ten_dlc_brand_otp: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  verify_ten_dlc_brand_otp: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
  get_ten_dlc_usecase_qualification: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
  list_ten_dlc_campaigns: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  create_ten_dlc_campaign: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  get_ten_dlc_campaign: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  update_ten_dlc_campaign: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  cancel_ten_dlc_campaign: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  appeal_ten_dlc_campaign: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  get_rcs_brand: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
  put_rcs_brand: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  request_rcs_brand_change: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  list_rcs_senders: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
  create_rcs_sender: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  get_rcs_sender: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
  update_rcs_sender: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
  remove_rcs_sender: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  submit_rcs_sender: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  launch_rcs_sender: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  request_rcs_sender_change: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  list_rcs_test_devices: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
  add_rcs_test_device: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  remove_rcs_test_device: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  upload_rcs_asset: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
  list_rcs_changes: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  cancel_rcs_change: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  list_calls: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  place_call: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  list_caller_ids: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  create_caller_id: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  confirm_caller_id: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
  delete_caller_id: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
  get_call: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  get_call_transcript: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  get_call_recording: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
  delete_call_recording: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  answer_call: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  hangup_call: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  transfer_call: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  send_call_dtmf: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  // An agent talks to customers, so what changes one that is live reaches people.
  list_agents: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  create_agent: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
  get_agent: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  update_agent: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  delete_agent: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  get_agent_options: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  build_agent: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  test_agent: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
  list_agent_flows: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  put_agent_flow: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  delete_agent_flow: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  save_agent_knowledge: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  list_agent_knowledge_sources: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  add_agent_knowledge_source: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
  get_agent_knowledge_source: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  delete_agent_knowledge_source: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  refresh_agent_knowledge_source: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  list_agent_facts: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  create_agent_fact: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  update_agent_fact: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  delete_agent_fact: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  list_agent_channels: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  assign_agent_channel: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  remove_agent_channel: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  list_agent_connections: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  list_agent_calendars: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  add_agent_calendar: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
  list_available_agent_calendars: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
  update_agent_calendar: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  remove_agent_calendar: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  list_agent_resources: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  save_agent_resource: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  list_available_agent_resources: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
  remove_agent_resource: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  list_agent_square_accounts: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  search_agent_square_catalog: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
  link_agent_square_account: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  unlink_agent_square_account: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  list_agent_handoffs: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  acknowledge_agent_handoff: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
  resolve_agent_handoff: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
};

function annotationsFor(summary, name) {
  const decision = TOOL_ANNOTATIONS[name];
  if (!decision) {
    throw new Error(
      `TOOL_ANNOTATIONS is missing ${name}. Add it to TOOL_ANNOTATIONS in apps/mcp/scripts/sync-spec.mjs.`,
    );
  }
  return {
    title: summary,
    readOnlyHint: decision.readOnlyHint,
    destructiveHint: decision.destructiveHint,
    openWorldHint: decision.openWorldHint,
  };
}

function compileOperation(path, method, op, pathItem, resolver) {
  const { resolveSchema, resolveRef } = resolver;
  const params = [...(pathItem.parameters || []), ...(op.parameters || [])].map(
    resolveRef,
  );
  const properties = {};
  const required = [];
  const pathParams = [];
  const queryParams = [];
  const headerParams = [];

  const addArg = (arg, schema, description, isRequired) => {
    if (properties[arg]) {
      throw new Error(`${op.operationId}: argument "${arg}" is defined twice`);
    }
    properties[arg] = {
      ...resolveSchema(schema || { type: "string" }),
      ...(description
        ? { description: trimDescription(description, MAX_FIELD_DESCRIPTION) }
        : {}),
    };
    if (isRequired) required.push(arg);
  };

  for (const p of params) {
    if (p.in === "path") {
      const arg = snake(p.name);
      pathParams.push({ name: p.name, arg });
      addArg(arg, p.schema, p.description, true);
    } else if (p.in === "query") {
      queryParams.push(p.name);
      addArg(p.name, p.schema, p.description, p.required);
    } else if (p.in === "header") {
      const arg = camel(p.name);
      headerParams.push({ name: p.name, arg });
      addArg(arg, p.schema, p.description, p.required);
    }
  }

  const body = compileBody(op, resolveSchema);
  if (body) {
    for (const [field, schema] of Object.entries(body.properties)) {
      addArg(field, schema, undefined, body.required.includes(field));
    }
  }

  const description = [op.summary, trimDescription(op.description, MAX_TOOL_DESCRIPTION)]
    .filter(Boolean)
    .join("\n\n");

  const name = TOOL_NAME_OVERRIDES[op.operationId] || snake(op.operationId);
  const annotations = annotationsFor(op.summary, name);

  return {
    name,
    operationId: op.operationId,
    description,
    annotations,
    method: method.toUpperCase(),
    path,
    pathParams,
    queryParams,
    headerParams,
    body: body && {
      type: body.type,
      fields: Object.keys(body.properties),
      fileFields: body.fileFields,
    },
    inputSchema: {
      type: "object",
      properties,
      ...(required.length ? { required } : {}),
      additionalProperties: false,
    },
  };
}

export function compileOperations(spec) {
  const resolver = makeResolver(spec);
  const operations = [];
  for (const [path, pathItem] of Object.entries(spec.paths)) {
    for (const method of HTTP_METHODS) {
      const op = pathItem[method];
      if (!op) continue;
      if (op.deprecated || op["x-blooio-status"] === "planned") continue;
      if (SKIPPED_OPERATIONS.has(op.operationId)) continue;
      if ((op.tags || []).some((t) => EXCLUDED_TAGS.has(t))) continue;
      operations.push(compileOperation(path, method, op, pathItem, resolver));
    }
  }
  const names = operations.map((o) => o.name);
  const duplicate = names.find((n, i) => names.indexOf(n) !== i);
  if (duplicate) throw new Error(`Duplicate tool name: ${duplicate}`);
  const compiledNames = new Set(names);
  const unknown = Object.keys(TOOL_ANNOTATIONS).filter((name) => !compiledNames.has(name));
  if (unknown.length) {
    throw new Error(`TOOL_ANNOTATIONS names unknown tools: ${unknown.join(", ")}`);
  }
  return {
    api_version: spec.info.version,
    server: spec.servers[0].url,
    operations,
  };
}

async function loadSpec(source) {
  if (/^https?:\/\//.test(source)) {
    const res = await fetch(source);
    if (!res.ok) throw new Error(`Fetching ${source} failed: ${res.status}`);
    return res.json();
  }
  if (!existsSync(source)) throw new Error(`Spec not found at ${source}`);
  return JSON.parse(readFileSync(source, "utf8"));
}

export function serialize(compiled) {
  return `${JSON.stringify(compiled, null, 2)}\n`;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const source = process.argv[2] || MONOREPO_SPEC;
  const compiled = compileOperations(await loadSpec(source));
  writeFileSync(OUTPUT, serialize(compiled));
  console.log(
    `[sync-spec] ${compiled.operations.length} operations from ${source} (API ${compiled.api_version})`,
  );
}
