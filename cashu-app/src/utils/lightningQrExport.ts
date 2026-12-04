export function buildLightningQrFilename(lightningAddress: string): string {
  const localPart = lightningAddress.split('@')[0] || 'address';
  const sanitized = localPart
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32);
  return `lightning-address-${sanitized || 'qr'}.png`;
}

function wrapAddressLines(address: string, maxCharsPerLine: number): string[] {
  if (address.length <= maxCharsPerLine) return [address];
  const atIndex = address.indexOf('@');
  if (atIndex > 0 && atIndex <= maxCharsPerLine && address.length - atIndex <= maxCharsPerLine) {
    return [address.slice(0, atIndex), address.slice(atIndex)];
  }
  const lines: string[] = [];
  for (let i = 0; i < address.length; i += maxCharsPerLine) {
    lines.push(address.slice(i, i + maxCharsPerLine));
  }
  return lines;
}

function drawRoundedRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  width: number,
  height: number,
  radius: number,
): void {
  const r = Math.min(radius, width / 2, height / 2);
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + width, y, x + width, y + height, r);
  ctx.arcTo(x + width, y + height, x, y + height, r);
  ctx.arcTo(x, y + height, x, y, r);
  ctx.arcTo(x, y, x + width, y, r);
  ctx.closePath();
}

/**
 * Draws a geometric chevron/triangle mosaic strip inspired by the BitNotes logo ring.
 */
function drawGeometricBand(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  width: number,
  height: number,
): void {
  const tileWidth = 56;
  const count = Math.ceil(width / tileWidth);
  const topColors = ['#d99b26', '#2e6b43', '#c86d26', '#15472a'];
  const bottomColors = ['#15472a', '#c86d26', '#2e6b43', '#d99b26'];

  ctx.save();
  ctx.beginPath();
  ctx.rect(x, y, width, height);
  ctx.clip();

  ctx.fillStyle = '#0c2b1c';
  ctx.fillRect(x, y, width, height);

  for (let i = 0; i < count; i += 1) {
    const tx = x + i * tileWidth;
    const midX = tx + tileWidth / 2;

    // Upward triangle
    ctx.beginPath();
    ctx.moveTo(tx, y + height);
    ctx.lineTo(midX, y);
    ctx.lineTo(tx + tileWidth, y + height);
    ctx.closePath();
    ctx.fillStyle = bottomColors[i % bottomColors.length];
    ctx.fill();

    // Left/right downward corner triangles
    ctx.beginPath();
    ctx.moveTo(tx, y);
    ctx.lineTo(midX, y);
    ctx.lineTo(tx, y + height);
    ctx.closePath();
    ctx.fillStyle = topColors[i % topColors.length];
    ctx.fill();

    ctx.beginPath();
    ctx.moveTo(midX, y);
    ctx.lineTo(tx + tileWidth, y);
    ctx.lineTo(tx + tileWidth, y + height);
    ctx.closePath();
    ctx.fillStyle = topColors[(i + 1) % topColors.length];
    ctx.fill();

    // Crisp cream chevron outline matching the BitNotes medallion
    ctx.beginPath();
    ctx.moveTo(tx, y + height);
    ctx.lineTo(midX, y);
    ctx.lineTo(tx + tileWidth, y + height);
    ctx.strokeStyle = '#f7f0df';
    ctx.lineWidth = 3;
    ctx.stroke();
  }

  // Top & bottom cream/gold rules bordering the band
  ctx.fillStyle = '#e5a83b';
  ctx.fillRect(x, y, width, 3);
  ctx.fillRect(x, y + height - 3, width, 3);

  ctx.restore();
}

function drawFallbackMedallion(
  ctx: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  radius: number,
): void {
  ctx.save();
  ctx.beginPath();
  ctx.arc(cx, cy, radius, 0, Math.PI * 2);
  ctx.fillStyle = '#f7f0df';
  ctx.fill();

  ctx.beginPath();
  ctx.arc(cx, cy, radius - 5, 0, Math.PI * 2);
  ctx.strokeStyle = '#0e3a22';
  ctx.lineWidth = 4;
  ctx.stroke();

  ctx.beginPath();
  ctx.arc(cx, cy, radius - 14, 0, Math.PI * 2);
  ctx.strokeStyle = '#d99b26';
  ctx.lineWidth = 3;
  ctx.stroke();

  ctx.fillStyle = '#0e3a22';
  ctx.font = `700 ${Math.round(radius * 1.05)}px "Poppins", system-ui, sans-serif`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText('₿', cx, cy + 2);
  ctx.restore();
}

function loadBrandLogo(): Promise<HTMLImageElement | null> {
  return new Promise((resolve) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => resolve(img);
    img.onerror = () => resolve(null);
    img.src = '/logo.png';
  });
}

function loadSvgImage(svgElement: SVGSVGElement): Promise<HTMLImageElement> {
  const cloned = svgElement.cloneNode(true) as SVGSVGElement;
  cloned.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
  cloned.setAttribute('width', '780');
  cloned.setAttribute('height', '780');
  const svgMarkup = new XMLSerializer().serializeToString(cloned);
  const encoded = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svgMarkup)}`;

  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('Failed to rasterize QR SVG'));
    img.src = encoded;
  });
}

export async function renderLightningQrCardPng(
  lightningAddress: string,
  svgElement: SVGSVGElement,
): Promise<Uint8Array> {
  const width = 1200;
  const height = 1620;
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;

  const ctx = canvas.getContext('2d');
  if (!ctx) {
    throw new Error('Canvas 2D context unavailable');
  }

  // Deep forest velvet banknote base with subtle radial warmth
  const bgGradient = ctx.createLinearGradient(0, 0, 0, height);
  bgGradient.addColorStop(0, '#0d2b1d');
  bgGradient.addColorStop(0.5, '#081d13');
  bgGradient.addColorStop(1, '#0b2518');
  ctx.fillStyle = bgGradient;
  ctx.fillRect(0, 0, width, height);

  const glowGradient = ctx.createRadialGradient(width / 2, 660, 80, width / 2, 660, 620);
  glowGradient.addColorStop(0, 'rgba(229, 168, 59, 0.14)');
  glowGradient.addColorStop(1, 'rgba(229, 168, 59, 0)');
  ctx.fillStyle = glowGradient;
  ctx.fillRect(0, 0, width, height);

  // Outer card clip for crisp rounded corners & mosaic header/footer bands
  const margin = 36;
  const cardX = margin;
  const cardY = margin;
  const cardW = width - margin * 2;
  const cardH = height - margin * 2;

  ctx.save();
  drawRoundedRect(ctx, cardX, cardY, cardW, cardH, 48);
  ctx.clip();

  // Top & bottom geometric mosaic bands (echoing BitNotes logo ring)
  drawGeometricBand(ctx, cardX, cardY, cardW, 34);
  drawGeometricBand(ctx, cardX, cardY + cardH - 34, cardW, 34);
  ctx.restore();

  // Ochre perimeter ring & subtle inner cream hairline
  drawRoundedRect(ctx, cardX, cardY, cardW, cardH, 48);
  ctx.strokeStyle = 'rgba(229, 168, 59, 0.72)';
  ctx.lineWidth = 4;
  ctx.stroke();

  drawRoundedRect(ctx, cardX + 16, cardY + 50, cardW - 32, cardH - 100, 34);
  ctx.strokeStyle = 'rgba(247, 240, 223, 0.1)';
  ctx.lineWidth = 2;
  ctx.stroke();

  // Branded Header: BitNotes circular logo + wordmark + Lightning Address pill
  const [qrImage, logoImage] = await Promise.all([
    loadSvgImage(svgElement),
    loadBrandLogo(),
  ]);

  const logoSize = 94;
  const brandCenterY = 176;
  const wordmarkText = 'BitNotes';
  ctx.font = '700 54px "Poppins", system-ui, -apple-system, sans-serif';
  const wordmarkWidth = ctx.measureText(wordmarkText).width;
  const headerGap = 22;
  const totalHeaderWidth = logoSize + headerGap + wordmarkWidth;
  const headerStartX = (width - totalHeaderWidth) / 2;

  const logoCx = headerStartX + logoSize / 2;
  if (logoImage) {
    ctx.save();
    ctx.beginPath();
    ctx.arc(logoCx, brandCenterY, logoSize / 2, 0, Math.PI * 2);
    ctx.closePath();
    ctx.clip();
    ctx.drawImage(logoImage, headerStartX, brandCenterY - logoSize / 2, logoSize, logoSize);
    ctx.restore();

    ctx.beginPath();
    ctx.arc(logoCx, brandCenterY, logoSize / 2, 0, Math.PI * 2);
    ctx.strokeStyle = 'rgba(229, 168, 59, 0.8)';
    ctx.lineWidth = 3;
    ctx.stroke();
  } else {
    drawFallbackMedallion(ctx, logoCx, brandCenterY, logoSize / 2);
  }

  ctx.fillStyle = '#f7f0df';
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  ctx.fillText(wordmarkText, headerStartX + logoSize + headerGap, brandCenterY + 2);

  // Status pill: LIGHTNING ADDRESS
  const pillLabel = 'LIGHTNING ADDRESS';
  ctx.font = '600 23px "JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, monospace';
  const labelWidth = ctx.measureText(pillLabel).width;
  const statusPillW = labelWidth + 68;
  const statusPillH = 48;
  const statusPillX = (width - statusPillW) / 2;
  const statusPillY = 248;

  drawRoundedRect(ctx, statusPillX, statusPillY, statusPillW, statusPillH, 24);
  ctx.fillStyle = '#113323';
  ctx.fill();
  ctx.strokeStyle = 'rgba(229, 168, 59, 0.55)';
  ctx.lineWidth = 2;
  ctx.stroke();

  ctx.fillStyle = '#e5a83b';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(pillLabel, width / 2, statusPillY + statusPillH / 2 + 1);

  // Warm Ivory QR Presentation Vault Card
  const qrSize = 780;
  const qrPad = 48;
  const vaultSize = qrSize + qrPad * 2;
  const vaultX = (width - vaultSize) / 2;
  const vaultY = 334;

  // Subtle ochre outer halo around vault
  ctx.save();
  ctx.shadowColor = 'rgba(229, 168, 59, 0.22)';
  ctx.shadowBlur = 44;
  drawRoundedRect(ctx, vaultX, vaultY, vaultSize, vaultSize, 42);
  ctx.fillStyle = '#f7f4eb';
  ctx.fill();
  ctx.restore();

  // Ochre perimeter ring around ivory QR card
  drawRoundedRect(ctx, vaultX, vaultY, vaultSize, vaultSize, 42);
  ctx.strokeStyle = '#e5a83b';
  ctx.lineWidth = 5;
  ctx.stroke();

  // Subtle inner forest accent line inside ivory card
  drawRoundedRect(ctx, vaultX + 14, vaultY + 14, vaultSize - 28, vaultSize - 28, 30);
  ctx.strokeStyle = 'rgba(14, 58, 34, 0.14)';
  ctx.lineWidth = 2;
  ctx.stroke();

  // Draw styled QR centered inside ivory card
  ctx.drawImage(qrImage, vaultX + qrPad, vaultY + qrPad, qrSize, qrSize);

  // Lightning Address Bar below QR
  const lines = wrapAddressLines(lightningAddress, 30);
  const fontSize = lines.length === 1 && lightningAddress.length <= 24 ? 40 : 33;
  const lineHeight = fontSize + 14;
  const addrHeight = Math.max(100, lines.length * lineHeight + 44);
  const addrY = vaultY + vaultSize + 46;
  const addrX = vaultX;
  const addrW = vaultSize;

  drawRoundedRect(ctx, addrX, addrY, addrW, addrHeight, 26);
  ctx.fillStyle = '#0f2b1e';
  ctx.fill();
  ctx.strokeStyle = 'rgba(229, 168, 59, 0.52)';
  ctx.lineWidth = 2.5;
  ctx.stroke();

  ctx.fillStyle = '#f7f0df';
  ctx.font = `600 ${fontSize}px "JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, monospace`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  const textStartY = addrY + addrHeight / 2 - ((lines.length - 1) * lineHeight) / 2;
  lines.forEach((line, index) => {
    ctx.fillText(line, width / 2, textStartY + index * lineHeight);
  });

  // Footer caption with warm gold diamond accents
  const footerY = cardY + cardH - 86;
  const footerText = 'SCAN TO PAY WITH BITCOIN LIGHTNING';
  ctx.font = '600 21px "JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, monospace';
  const footerWidth = ctx.measureText(footerText).width;
  ctx.fillStyle = 'rgba(247, 240, 223, 0.72)';
  ctx.fillText(footerText, width / 2, footerY);

  // Gold diamond accents flanking footer
  const drawDiamond = (dx: number, dy: number, r: number) => {
    ctx.beginPath();
    ctx.moveTo(dx, dy - r);
    ctx.lineTo(dx + r, dy);
    ctx.lineTo(dx, dy + r);
    ctx.lineTo(dx - r, dy);
    ctx.closePath();
    ctx.fillStyle = '#d99b26';
    ctx.fill();
  };
  drawDiamond(width / 2 - footerWidth / 2 - 24, footerY, 6);
  drawDiamond(width / 2 + footerWidth / 2 + 24, footerY, 6);

  const blob = await new Promise<Blob | null>((resolve) =>
    canvas.toBlob((result) => resolve(result), 'image/png'),
  );
  if (!blob) {
    throw new Error('Failed to encode QR image as PNG');
  }
  const buffer = await blob.arrayBuffer();
  return new Uint8Array(buffer);
}

function isTauriRuntime(): boolean {
  return (
    typeof window !== 'undefined' &&
    '__TAURI_INTERNALS__' in window &&
    Boolean((window as Window & { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__)
  );
}

export type SaveQrResult =
  | { status: 'saved'; path?: string }
  | { status: 'cancelled' };

export async function saveLightningAddressQr(
  lightningAddress: string,
  svgElement: SVGSVGElement,
): Promise<SaveQrResult> {
  const filename = buildLightningQrFilename(lightningAddress);
  const pngBytes = await renderLightningQrCardPng(lightningAddress, svgElement);

  if (!isTauriRuntime()) {
    const bytesCopy = new Uint8Array(pngBytes);
    const blob = new Blob([bytesCopy], { type: 'image/png' });
    const url = URL.createObjectURL(blob);
    try {
      const link = document.createElement('a');
      link.href = url;
      link.download = filename;
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
    } finally {
      URL.revokeObjectURL(url);
    }
    return { status: 'saved', path: filename };
  }

  const { save } = await import('@tauri-apps/plugin-dialog');
  const { writeFile } = await import('@tauri-apps/plugin-fs');

  let defaultPath = filename;
  try {
    const { downloadDir, join } = await import('@tauri-apps/api/path');
    const downloads = await downloadDir();
    if (downloads) {
      defaultPath = await join(downloads, filename);
    }
  } catch {
    // On Android SAF, passing the bare filename lets the system picker target Downloads.
    defaultPath = filename;
  }

  const savePath = await save({
    title: 'Save Lightning Address QR',
    defaultPath,
    filters: [{ name: 'PNG Image', extensions: ['png'] }],
  });

  if (!savePath) {
    return { status: 'cancelled' };
  }

  await writeFile(savePath, pngBytes);

  try {
    const { openPath } = await import('@tauri-apps/plugin-opener');
    await openPath(savePath);
  } catch {
    // Opening the saved file is best-effort across desktop and Android.
  }

  return { status: 'saved', path: savePath };
}
