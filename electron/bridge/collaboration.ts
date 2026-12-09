import { BridgeRequestError } from './errors';

type ObjectValue = Record<string, unknown>;

const messageTools = new Set(['spawn_agent', 'send_message', 'followup_task']);

function object(value: unknown): value is ObjectValue {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function isCollaborationMessageTool(namespace: unknown, name: unknown): boolean {
  return namespace === 'collaboration' && typeof name === 'string' && messageTools.has(name);
}

/** Codex recognizes an explicit empty array as plaintext collaboration arguments. */
export function markPlaintextCollaborationCall(item: ObjectValue): boolean {
  if (item.type !== 'function_call' || !isCollaborationMessageTool(item.namespace, item.name) || item.encrypted_function_args != null) return false;
  item.encrypted_function_args = [];
  return true;
}

function plaintextMarker(value: unknown): boolean {
  return Array.isArray(value) && value.length === 0;
}

function plainMessageArgument(item: ObjectValue): string | undefined {
  // Earlier Codex turns can label an already-visible plaintext argument as encrypted.
  // Recover it only if the exact same text is already in the collaboration history.
  if (typeof item.arguments !== 'string' ||
      (item.encrypted_function_args != null && !plaintextMarker(item.encrypted_function_args))) return undefined;
  try {
    const args: unknown = JSON.parse(item.arguments);
    if (object(args) && typeof args.message === 'string' && args.message.trim()) return args.message;
  } catch { /* An incomplete or invalid prior tool call cannot establish plaintext. */ }
  return undefined;
}

function plainAgentMessage(item: ObjectValue, visibleArguments: ReadonlySet<string>): ObjectValue {
  const invalidMessage = 'The collaboration message has an unsupported format. Start a new chat to use subagents with this provider.';
  if (!Array.isArray(item.content) || !item.content.length) throw new BridgeRequestError(400, invalidMessage);
  const content = item.content.map((part: unknown) => {
    if (object(part) && part.type === 'input_text' && typeof part.text === 'string') {
      return { type: 'input_text', text: part.text };
    }
    if (object(part) && part.type === 'encrypted_content' && typeof part.encrypted_content === 'string') {
      if (visibleArguments.has(part.encrypted_content)) return { type: 'input_text', text: part.encrypted_content };
      throw new BridgeRequestError(400, 'The collaboration message contains encrypted content that cannot be sent to this provider. Start a new chat to use subagents.');
    }
    throw new BridgeRequestError(400, invalidMessage);
  });
  return { type: 'message', role: 'user', content };
}

function plainMessageSchema(tool: unknown, enclosingNamespace?: string): unknown {
  if (!object(tool) || tool.type !== 'function' || !isCollaborationMessageTool(enclosingNamespace ?? tool.namespace, tool.name)) return tool;
  const parameters = tool.parameters;
  if (!object(parameters) || !object(parameters.properties)) return tool;
  const { properties } = parameters;
  if (!object(properties.message) || !Object.hasOwn(properties.message, 'encrypted')) return tool;
  const { encrypted: _encrypted, ...message } = properties.message;
  return { ...tool, parameters: { ...parameters, properties: { ...properties, message } } };
}

function collaborationNamespace(tool: unknown): tool is ObjectValue & { tools: unknown[] } {
  return object(tool) && tool.type === 'namespace' && tool.name === 'collaboration' && Array.isArray(tool.tools);
}

function prepareTools(input: ObjectValue): ObjectValue {
  if (!Array.isArray(input.tools)) return input;
  const tools = input.tools.map((tool: unknown) => {
    if (collaborationNamespace(tool)) {
      return { ...tool, tools: tool.tools.map((nested) => plainMessageSchema(nested, 'collaboration')) };
    }
    return plainMessageSchema(tool);
  });
  return { ...input, tools };
}

function includesMessageTool(tools: unknown): boolean {
  return Array.isArray(tools) && tools.some((tool: unknown) => {
    if (collaborationNamespace(tool)) {
      return tool.tools.some((nested) => object(nested) && nested.type === 'function' && isCollaborationMessageTool('collaboration', nested.name));
    }
    return object(tool) && tool.type === 'function' && isCollaborationMessageTool(tool.namespace, tool.name);
  });
}

export function hasCollaborationMessageTools(input: ObjectValue): boolean {
  return includesMessageTool(input.tools) || (Array.isArray(input.input) && input.input.some((item: unknown) =>
    object(item) && item.type === 'tool_search_output' && includesMessageTool(item.tools)));
}

/** Translate Codex's collaboration extensions at the third-party request boundary. */
export function prepareCollaborationInput(input: ObjectValue): ObjectValue {
  const visibleArguments = new Set<string>();
  const history = Array.isArray(input.input) ? input.input.map((item: unknown) => {
    if (!object(item)) return item;
    if (item.type === 'agent_message') return plainAgentMessage(item, visibleArguments);
    if (item.type === 'tool_search_output') return prepareTools(item);
    if (item.type !== 'function_call' || !isCollaborationMessageTool(item.namespace, item.name)) return item;
    const message = plainMessageArgument(item);
    if (message !== undefined) visibleArguments.add(message);
    if (!plaintextMarker(item.encrypted_function_args)) return item;
    const { encrypted_function_args: _plaintextMarker, ...call } = item;
    return call;
  }) : undefined;
  return prepareTools(history ? { ...input, input: history } : input);
}
