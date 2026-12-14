// INGRESSO.md, «Testo non filtrato»: texts from the engine carry what the model, commands and MCP servers wrote,
// control characters included. They must be shown, never interpreted: every control or bidirectional character
// except newline and tab becomes a visible escape such as \u001b.

// C0 controls (minus \t and \n), DEL, C1 controls, soft hyphen, the Unicode bidirectional / invisible formatting
// characters, variation selectors and the tag characters used to hide text ("ASCII smuggling").
const HIDDEN_RANGES: [number, number][] = [
  [0x00, 0x08],
  [0x0b, 0x1f],
  [0x7f, 0x9f],
  [0xad, 0xad],
  [0x061c, 0x061c],
  [0x180e, 0x180e],
  [0x200b, 0x200f],
  [0x2028, 0x202e],
  [0x2060, 0x2069],
  [0xfe00, 0xfe0f],
  [0xfeff, 0xfeff],
  [0xe0000, 0xe007f],
];

const isHidden = (code: number): boolean => HIDDEN_RANGES.some(([from, to]) => code >= from && code <= to);

export const visible = (text: string): string =>
  Array.from(text, (char) => {
    const code = char.codePointAt(0) ?? 0;
    if (!isHidden(code)) {
      return char;
    }
    return code > 0xffff ? `\\u{${code.toString(16)}}` : `\\u${code.toString(16).padStart(4, '0')}`;
  }).join('');

/** Applies `visible` to every string inside a JSON-like value. */
export const visibleDeep = (value: unknown): unknown => {
  if (typeof value === 'string') {
    return visible(value);
  }
  if (Array.isArray(value)) {
    return value.map(visibleDeep);
  }
  if (typeof value === 'object' && value !== null) {
    return Object.fromEntries(Object.entries(value).map(([key, entry]) => [visible(key), visibleDeep(entry)]));
  }
  return value;
};
