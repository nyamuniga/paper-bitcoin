import type { Contact, ContactType } from '../types/addressBook';

export function normalizeContactLookupValue(type: ContactType, value: string): string {
  const trimmed = value.trim();
  if (type === 'lightning') {
    return trimmed.toLowerCase().replace(/^lightning:/i, '');
  }
  if (type === 'momo') {
    return trimmed.replace(/[^\d+]/g, '');
  }
  if (type === 'onchain') {
    const stripped = trimmed.replace(/^bitcoin:/i, '').split('?')[0];
    return /^(bc1|tb1|bcrt1)/i.test(stripped) ? stripped.toLowerCase() : stripped;
  }
  return trimmed;
}

/** Match a payment destination/phone against saved Address Book contacts. */
export function findMatchingContact(
  contacts: readonly Contact[],
  type: ContactType,
  rawValue: string | null | undefined,
): Contact | null {
  if (!rawValue) return null;
  const target = normalizeContactLookupValue(type, rawValue);
  if (!target) return null;

  for (const contact of contacts) {
    if (contact.type !== type) continue;
    const candidate = normalizeContactLookupValue(type, contact.value);
    if (candidate === target) return contact;

    if (type === 'momo') {
      const digitsA = candidate.replace(/\D/g, '');
      const digitsB = target.replace(/\D/g, '');
      if (digitsA.length >= 9 && digitsB.length >= 9 && digitsA.slice(-9) === digitsB.slice(-9)) {
        return contact;
      }
    }
  }
  return null;
}

/** Return the contact's custom display name only when it adds information beyond the raw value. */
export function customContactName(
  contact: Contact | null,
  type: ContactType,
  rawValue: string | null | undefined,
): string | null {
  if (!contact || !rawValue) return null;
  const trimmedName = contact.name.trim();
  if (!trimmedName) return null;
  if (normalizeContactLookupValue(type, trimmedName) === normalizeContactLookupValue(type, rawValue)) {
    return null;
  }
  return trimmedName;
}
