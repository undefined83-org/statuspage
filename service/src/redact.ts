export const MAX_ERROR_CHARS = 500;
const asciiLower = (s: string): string =>
  s.replace(/[A-Z]/g, (c) => c.toLowerCase());
export class Redactor {
  #secrets: string[];
  constructor(secrets: string[] = []) {
    this.#secrets = secrets.filter((s) => Buffer.byteLength(s) >= 4);
  }
  redact(input: string, recipient?: string): string {
    let text = [...input].slice(0, MAX_ERROR_CHARS * 8).join('');
    for (const secret of this.#secrets)
      text = text.split(secret).join('[secret]');
    if (recipient) {
      const lower = asciiLower(text),
        needle = asciiLower(recipient);
      let result = '',
        last = 0,
        at: number;
      while ((at = lower.indexOf(needle, last)) >= 0) {
        result += text.slice(last, at) + '[address]';
        last = at + recipient.length;
      }
      text = result + text.slice(last);
    }
    // Scan runs around '@', including partial addresses, exactly like redact.rs.
    const out: string[] = [],
      chars = [...text];
    for (let i = 0; i < chars.length; i++) {
      if (chars[i] === '@') {
        let keep = out.length,
          end = i + 1;
        while (keep && /^[a-z0-9!#$%&'*+\-/=?^_`{|}~.]$/i.test(out[keep - 1]))
          keep--;
        while (end < chars.length && /^[a-z0-9.-]$/i.test(chars[end])) end++;
        if (keep < out.length || end > i + 1) {
          out.length = keep;
          out.push(...'[address]');
          i = end - 1;
          continue;
        }
      }
      out.push(chars[i]);
    }
    const clean = out
      .join('')
      .replace(/\p{Cc}/gu, ' ')
      .trim();
    return [...clean].length > MAX_ERROR_CHARS
      ? [...clean].slice(0, MAX_ERROR_CHARS).join('') + '…'
      : clean;
  }
}
