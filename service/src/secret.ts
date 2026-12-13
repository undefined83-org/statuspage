import { readFileSync } from 'node:fs';
import { inspect } from 'node:util';
export type Lookup = (key: string) => string | undefined;
export class Secret {
  #value: string;
  constructor(value: string) {
    this.#value = value;
  }
  expose(): string {
    return this.#value;
  }
  toString(): string {
    return '[redacted]';
  }
  toJSON(): string {
    return '[redacted]';
  }
  [inspect.custom](): string {
    return '[redacted]';
  }
}
export function resolve(
  name: string,
  lookup: Lookup = (k) => process.env[k],
): Secret | null {
  const set = (k: string): string | undefined => lookup(k) || undefined;
  if (set(name))
    throw new Error(
      `${name} must not be set to a literal value; set ${name}_FILE (a path) or ${name}_ENV (the name of the variable holding it)`,
    );
  const file = set(`${name}_FILE`),
    variable = set(`${name}_ENV`);
  if (file && variable)
    throw new Error(`set only one of ${name}_FILE and ${name}_ENV`);
  if (!file && !variable) return null;
  let value: string | undefined;
  if (file) {
    try {
      value = readFileSync(file, 'utf8').replace(/[\r\n]+$/, '');
    } catch {
      throw new Error(`${name}_FILE: cannot read ${file}`);
    }
  } else {
    value = lookup(variable!);
    if (value === undefined)
      throw new Error(`${name}_ENV names ${variable}, which is unset`);
  }
  if (!value) throw new Error(`${name} resolved to an empty value`);
  return new Secret(value);
}
