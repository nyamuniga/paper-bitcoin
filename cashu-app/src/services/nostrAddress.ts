export const LEGACY_NPUB_DOMAINS: readonly string[] = [
  '28waves.com',
  'www.28waves.com',
];

function normalizeDomainHost(domain: string): string {
  return domain.trim().replace(/^https?:\/\//i, '').replace(/^www\./i, '').toLowerCase();
}

export function extractUsernameHandle(handleOrAddress: string): string {
  const trimmed = handleOrAddress.trim();
  const atIndex = trimmed.indexOf('@');
  return atIndex > 0 ? trimmed.slice(0, atIndex) : trimmed;
}

export function normalizeLightningAddress(
  handleOrAddress: string,
  targetDomain: string,
): string {
  const trimmed = handleOrAddress.trim();
  const cleanTarget = normalizeDomainHost(targetDomain);
  if (!trimmed) return trimmed;

  const atIndex = trimmed.indexOf('@');
  if (atIndex === -1) {
    return `${trimmed}@${cleanTarget}`;
  }

  const localPart = trimmed.slice(0, atIndex);
  const currentDomain = trimmed.slice(atIndex + 1).toLowerCase();
  const isLegacy = LEGACY_NPUB_DOMAINS.includes(currentDomain);

  if (isLegacy || normalizeDomainHost(currentDomain) === cleanTarget) {
    return `${localPart}@${cleanTarget}`;
  }

  return trimmed;
}

export function migratePersistedLightningAddress(
  persistedAddress: string | null,
  targetDomain: string,
): string | null {
  if (!persistedAddress) return persistedAddress;
  return normalizeLightningAddress(persistedAddress, targetDomain);
}
