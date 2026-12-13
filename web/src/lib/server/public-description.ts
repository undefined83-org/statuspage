import messages from '../../../messages/en.json';
// The Kener importer left this review instruction in two component descriptions.
// Keep the original available to operators without publishing a migration note.
export function publicDescription(value: string | null): string | null {
  return value?.startsWith('import: headers_omitted_requires_fidelity_review')
    ? messages.manual_check
    : value;
}
