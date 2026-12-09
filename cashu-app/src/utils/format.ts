export function formatMintUrl(urlStr: string | undefined | null): string {
  if (!urlStr) return '';
  try {
    const url = new URL(urlStr);
    const path = url.pathname === '/' ? '' : url.pathname;
    return url.hostname + path;
  } catch (e) {
    return urlStr;
  }
}
