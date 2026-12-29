import { atom, read, set } from 'orca';
import type { Language, MessageKey } from '../i18n.ts';
import { translate } from '../i18n.ts';

const language = atom<Language>('en');

export function setLanguage(next: Language): void {
  set(language, next);
}

export function currentLanguage(): Language {
  return read(language);
}

export function translateKey(
  key: MessageKey,
  params?: Readonly<Record<string, string | number>>,
): string {
  return translate(read(language), key, params);
}
