import { z } from 'zod';

import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';

// Shared by Agent-Lab's own computer tools and the Computer Use MCP server for the NodeMetrica engine.

export const windowSchema = z.object({ pid: z.number().int().positive(), window_id: z.number().int().positive(), app_name: z.string(), title: z.string() });
export type WindowRef = z.infer<typeof windowSchema>;
export const windowListSchema = z.object({ windows: z.array(windowSchema) });

export const point = z.object({ x: z.number().int().nonnegative(), y: z.number().int().nonnegative() });
const target = z.union([z.object({ element: z.number().int().nonnegative() }), point]);
export const actionSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('click'), target, button: z.enum(['left', 'right']).optional(), double: z.boolean().optional() }),
  z.object({ action: z.literal('type'), text: z.string().min(1).max(8192), target: target.optional() }),
  z.object({ action: z.literal('set_value'), element: z.number().int().nonnegative(), text: z.string().max(8192) }),
  z.object({
    action: z.literal('key'),
    key: z.string().regex(/^(?:[a-z0-9]|f(?:[1-9]|1[0-2])|return|tab|escape|space|backspace|delete|home|end|pageup|pagedown|left|right|up|down)$/i),
    modifiers: z
      .array(z.enum(['ctrl', 'alt', 'shift']))
      .max(3)
      .optional(),
  }),
  z.object({
    action: z.literal('scroll'),
    direction: z.enum(['up', 'down', 'left', 'right']),
    amount: z.number().int().min(1).max(50).optional(),
    target: target.optional(),
  }),
  z.object({ action: z.literal('drag'), from: point, to: point }),
]);
export type Gesture = z.infer<typeof actionSchema>;

/** The last observation of the shared window: actions may only point at what it showed. */
export interface WindowSnapshot {
  id: string;
  capture?: string;
  width: number;
  height: number;
  observedAt: number;
}

export const observationTextLimit = 24_000;
const truncatedNotice = (observeTool: string) => '\n[Osservazione troncata. Ripeti ' + observeTool + ' con una query mirata al controllo che cerchi.]';

export const observationArgs = (window: WindowRef, screenshot: boolean, query?: string) => ({
  pid: window.pid,
  window_id: window.window_id,
  include_screenshot: screenshot,
  max_image_dimension: 0,
  max_elements: 180,
  ...(query ? { query } : {}),
});

type ObservedPart = Extract<CallToolResult['content'][number], { type: 'text' | 'image' }>;

/** Checks the driver's reply belongs to the shared window, keeps text and (if asked) one safe image, caps the text. */
export const readObservation = (reply: CallToolResult, window: WindowRef, screenshot: boolean, observeTool: string, now = Date.now()) => {
  const truncatedObservation = truncatedNotice(observeTool);
  if (reply.isError) {
    throw new Error('Il driver non ha potuto osservare la finestra.');
  }
  const state = z
    .object({
      pid: z.literal(window.pid),
      window_id: z.literal(window.window_id),
      snapshot_id: z.string(),
      capture_id: z.string().optional(),
      screenshot_width: z.number().int().positive().optional(),
      screenshot_height: z.number().int().positive().optional(),
    })
    .parse(reply.structuredContent);
  const parts = reply.content.filter(
    (part): part is ObservedPart =>
      part.type === 'text' || (screenshot && part.type === 'image' && ['image/png', 'image/jpeg'].includes(part.mimeType) && part.data.length <= 8_000_000),
  );
  const snapshot: WindowSnapshot = {
    id: state.snapshot_id,
    capture: parts.some((p) => p.type === 'image') ? state.capture_id : undefined,
    width: state.screenshot_width ?? 0,
    height: state.screenshot_height ?? 0,
    observedAt: now,
  };
  const truncated = parts.reduce((length, part) => length + (part.type === 'text' ? part.text.length : 0), 0) > observationTextLimit;
  let remaining = observationTextLimit - (truncated ? truncatedObservation.length : 0);
  const content: ObservedPart[] = [];
  for (const part of parts) {
    if (part.type === 'image') {
      content.push(part);
    } else if (remaining || !truncated) {
      const prefix = part.text.slice(0, remaining);
      remaining -= prefix.length;
      const text = prefix.length < part.text.length ? prefix.replace(/[\uD800-\uDBFF]$/, '') : prefix;
      content.push({ type: 'text', text });
    }
  }
  if (truncated) {
    content.push({ type: 'text', text: truncatedObservation });
  }
  return { snapshot, content };
};

/** Translates a gesture into one driver call, aimed only at the shared window and the last observation. */
export const driverCall = (gesture: Gesture, frame: WindowSnapshot, window: WindowRef, foreground: boolean, now = Date.now()) => {
  const coordinates = (value: z.infer<typeof point>) => {
    if (!frame.capture || now - frame.observedAt > 60_000 || value.x >= frame.width || value.y >= frame.height) {
      throw new Error('Servono coordinate valide nell’ultima immagine della finestra.');
    }
    return value;
  };
  const locate = (value: z.infer<typeof target> | undefined) =>
    value && ('element' in value ? { element_token: frame.id + ':' + value.element } : coordinates(value));
  const { pid, window_id } = window;
  const delivery_mode = foreground ? 'foreground' : 'background';
  const args: Record<string, unknown> = { target: { kind: 'window', pid, window_id }, delivery_mode };
  switch (gesture.action) {
    case 'set_value':
      return { name: 'set_value', args: { pid, window_id, element_token: frame.id + ':' + gesture.element, value: gesture.text, delivery_mode } };
    case 'click':
      if (gesture.double) {
        args.count = 2;
      }
      if (gesture.button === 'right') {
        args.button = 'right';
      }
      if ('x' in gesture.target) {
        args.capture_id = frame.capture;
      }
      return { name: 'click', args: Object.assign(args, locate(gesture.target)) };
    case 'type':
      return { name: 'type_text', args: Object.assign(args, locate(gesture.target), { text: gesture.text }) };
    case 'key':
      return { name: 'press_key', args: Object.assign(args, { key: gesture.key, modifiers: gesture.modifiers ?? [] }) };
    case 'scroll':
      return { name: 'scroll', args: Object.assign(args, locate(gesture.target), { direction: gesture.direction, amount: gesture.amount ?? 3 }) };
    case 'drag':
      coordinates(gesture.from);
      coordinates(gesture.to);
      return { name: 'drag', args: Object.assign(args, { from_x: gesture.from.x, from_y: gesture.from.y, to_x: gesture.to.x, to_y: gesture.to.y }) };
  }
};

/** A short Italian outcome of an action: delivered or refused, never «done» (observe again to verify). */
export const describeActionReply = (reply: CallToolResult, verifyHint: string) => {
  const status = z
    .object({
      effect: z.string().optional(),
      code: z.string().optional(),
      status: z.string().optional(),
      hint: z.string().optional(),
      refusal: z.object({ code: z.string() }).optional(),
    })
    .safeParse(reply.structuredContent);
  return (
    (reply.isError || (status.success && status.data.status === 'refused') ? 'Azione rifiutata' : 'Azione inviata') +
    (status.success
      ? ' · ' +
        (status.data.effect ?? status.data.refusal?.code ?? status.data.code ?? 'esito da verificare') +
        (status.data.hint ? '. ' + status.data.hint.slice(0, 400) : '')
      : '') +
    '. ' +
    verifyHint
  );
};
