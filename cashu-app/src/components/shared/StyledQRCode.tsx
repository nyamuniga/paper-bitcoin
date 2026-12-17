import React, { useMemo } from 'react';
import qrcode from 'qrcode-generator';

qrcode.stringToBytes = (input: string): number[] =>
  Array.from(new TextEncoder().encode(input));

export type StyledQRCodeLogo = 'lightning' | 'bitcoin' | 'cashu';

export interface StyledQRCodeProps {
  value: string;
  size: number;
  className?: string;
  fgColor?: string;
  bgColor?: string;
  accentColor?: string;
  logo?: StyledQRCodeLogo;
}

const DEFAULT_FG = '#0a2218';
const DEFAULT_BG = '#f7f4eb';
const DEFAULT_ACCENT = '#e5a83b';

const LOGO_META: Record<
  StyledQRCodeLogo,
  { color: string; ringColor: string; label: string }
> = {
  lightning: {
    color: '#f2a93b',
    ringColor: '#e5a83b',
    label: 'Lightning Address QR code',
  },
  bitcoin: {
    color: '#f7931a',
    ringColor: '#f7931a',
    label: 'Bitcoin Onchain Address QR code',
  },
  cashu: {
    color: '#d9c095',
    ringColor: '#a855f7',
    label: 'Cashu Payment Request QR code',
  },
};

// Small overlap on connected sides prevents hairline subpixel seams in SVG rendering.
const EDGE_OVERLAP = 0.02;
const CORNER_RADIUS = 0.45;

function isInFinderPattern(row: number, col: number, count: number): boolean {
  const inTopLeft = row < 7 && col < 7;
  const inTopRight = row < 7 && col >= count - 7;
  const inBottomLeft = row >= count - 7 && col < 7;
  return inTopLeft || inTopRight || inBottomLeft;
}

function isInCenterExcavation(
  row: number,
  col: number,
  count: number,
  excavateRadius: number,
): boolean {
  const center = count / 2;
  const dx = col + 0.5 - center;
  const dy = row + 0.5 - center;
  return dx * dx + dy * dy <= excavateRadius * excavateRadius;
}

function formatCoord(n: number): string {
  return Number(n.toFixed(3)).toString();
}

function buildRoundedModulePath(
  row: number,
  col: number,
  top: boolean,
  right: boolean,
  bottom: boolean,
  left: boolean,
): string {
  const x0 = left ? col - EDGE_OVERLAP : col;
  const x1 = right ? col + 1 + EDGE_OVERLAP : col + 1;
  const y0 = top ? row - EDGE_OVERLAP : row;
  const y1 = bottom ? row + 1 + EDGE_OVERLAP : row + 1;

  const rTL = !top && !left ? CORNER_RADIUS : 0;
  const rTR = !top && !right ? CORNER_RADIUS : 0;
  const rBR = !bottom && !right ? CORNER_RADIUS : 0;
  const rBL = !bottom && !left ? CORNER_RADIUS : 0;

  const parts: string[] = [];
  parts.push(`M${formatCoord(x0 + rTL)} ${formatCoord(y0)}`);
  parts.push(`H${formatCoord(x1 - rTR)}`);
  if (rTR > 0) {
    parts.push(`Q${formatCoord(x1)} ${formatCoord(y0)} ${formatCoord(x1)} ${formatCoord(y0 + rTR)}`);
  }
  parts.push(`V${formatCoord(y1 - rBR)}`);
  if (rBR > 0) {
    parts.push(`Q${formatCoord(x1)} ${formatCoord(y1)} ${formatCoord(x1 - rBR)} ${formatCoord(y1)}`);
  }
  parts.push(`H${formatCoord(x0 + rBL)}`);
  if (rBL > 0) {
    parts.push(`Q${formatCoord(x0)} ${formatCoord(y1)} ${formatCoord(x0)} ${formatCoord(y1 - rBL)}`);
  }
  parts.push(`V${formatCoord(y0 + rTL)}`);
  if (rTL > 0) {
    parts.push(`Q${formatCoord(x0)} ${formatCoord(y0)} ${formatCoord(x0 + rTL)} ${formatCoord(y0)}`);
  }
  parts.push('Z');
  return parts.join('');
}

interface StyledMatrixData {
  moduleCount: number;
  dataPath: string;
  excavateRadius: number;
}

export function buildStyledQRMatrix(value: string): StyledMatrixData {
  const qr = qrcode(0, 'H');
  qr.addData(value);
  qr.make();

  const moduleCount = qr.getModuleCount();
  // Safe circular cutout (~4.5% of area) well within H error-correction capacity (30%).
  const excavateRadius = Math.max(2.6, Math.min(moduleCount * 0.12, (moduleCount - 16) / 2));

  const activeGrid: boolean[][] = Array.from({ length: moduleCount }, (_, row) =>
    Array.from({ length: moduleCount }, (_, col) => {
      if (!qr.isDark(row, col)) return false;
      if (isInFinderPattern(row, col, moduleCount)) return false;
      if (isInCenterExcavation(row, col, moduleCount, excavateRadius)) return false;
      return true;
    }),
  );

  const isActive = (row: number, col: number): boolean =>
    row >= 0 && row < moduleCount && col >= 0 && col < moduleCount && activeGrid[row][col];

  const pathSegments: string[] = [];
  for (let row = 0; row < moduleCount; row += 1) {
    for (let col = 0; col < moduleCount; col += 1) {
      if (!activeGrid[row][col]) continue;
      pathSegments.push(
        buildRoundedModulePath(
          row,
          col,
          isActive(row - 1, col),
          isActive(row, col + 1),
          isActive(row + 1, col),
          isActive(row, col - 1),
        ),
      );
    }
  }

  return {
    moduleCount,
    dataPath: pathSegments.join(' '),
    excavateRadius,
  };
}

export const StyledQRCode: React.FC<StyledQRCodeProps> = ({
  value,
  size,
  className,
  fgColor = DEFAULT_FG,
  bgColor = DEFAULT_BG,
  accentColor,
  logo = 'lightning',
}) => {
  const { moduleCount, dataPath, excavateRadius } = useMemo(
    () => buildStyledQRMatrix(value),
    [value],
  );

  const logoMeta = LOGO_META[logo];
  const resolvedAccent = accentColor ?? logoMeta.ringColor ?? DEFAULT_ACCENT;
  const center = moduleCount / 2;
  const badgeRadius = excavateRadius * 0.82;
  const ringStroke = Math.max(0.22, badgeRadius * 0.1);
  // Scale 24x24 icon geometry into the center badge.
  const iconScale = (badgeRadius * 1.18) / 24;
  const iconOffsetX = center - 12 * iconScale;
  const iconOffsetY = center - 12 * iconScale;

  const finderOrigins: ReadonlyArray<readonly [number, number]> = [
    [0, 0],
    [moduleCount - 7, 0],
    [0, moduleCount - 7],
  ];

  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      width={size}
      height={size}
      viewBox={`0 0 ${moduleCount} ${moduleCount}`}
      shapeRendering="geometricPrecision"
      className={className}
      data-qr-variant="styled"
      role="img"
      aria-label={logoMeta.label}
    >
      <rect width={moduleCount} height={moduleCount} fill={bgColor} />

      {/* Rounded finder eyes (7x7 outer ring + 3x3 inner pupil) */}
      {finderOrigins.map(([x, y]) => (
        <g key={`${x}-${y}`} data-qr-finder="true">
          <rect
            x={x + 0.5}
            y={y + 0.5}
            width={6}
            height={6}
            rx={1.75}
            fill="none"
            stroke={fgColor}
            strokeWidth={1}
          />
          <rect
            x={x + 2}
            y={y + 2}
            width={3}
            height={3}
            rx={0.95}
            fill={fgColor}
          />
        </g>
      ))}

      {/* Fluid rounded data modules */}
      <path d={dataPath} fill={fgColor} data-qr-modules="fluid" />

      {/* Centered protocol medallion */}
      <g data-qr-badge={logo}>
        <circle cx={center} cy={center} r={badgeRadius} fill={fgColor} />
        <circle
          cx={center}
          cy={center}
          r={badgeRadius - ringStroke / 2}
          fill="none"
          stroke={resolvedAccent}
          strokeWidth={ringStroke}
          strokeOpacity={0.85}
        />
        <g
          transform={`translate(${formatCoord(iconOffsetX)} ${formatCoord(iconOffsetY)}) scale(${formatCoord(iconScale)})`}
        >
          {logo === 'lightning' && (
            <path
              d="M13 2L4.09 12.69A1 1 0 0 0 4.86 14.33H11L10 22L19.91 11.31A1 1 0 0 0 19.14 9.67H13L13 2Z"
              fill={logoMeta.color}
            />
          )}
          {logo === 'bitcoin' && (
            <g transform="rotate(10 12 12)">
              <path
                d="M10 3v2.2m4-2.2v2.2M10 18.8V21m4-2.2V21M7.5 6.2h6.1a3.1 3.1 0 0 1 0 6.2H7.5m0 0h6.8a3.2 3.2 0 0 1 0 6.4H7.5M9.2 6.2v12.6"
                fill="none"
                stroke={logoMeta.color}
                strokeWidth="2.35"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </g>
          )}
          {logo === 'cashu' && (
            <g>
              {/* Iconic Cashu cashew nut body */}
              <path
                d="M11.2 2.6C7.1 2.6 4.4 5.5 4.4 9.7c0 3.7 1.3 6.8 3.6 9.1 1.7 1.7 4.2 2.6 6.9 2.6 2.9 0 5.1-1.3 5.1-3.5 0-2-1.7-3.4-4-3.4-1.4 0-2.6-.7-3.1-1.9-.6-1.3-.3-2.9.8-3.8 1.5-1.2 2.4-2.4 2.4-3.6 0-1.6-2-2.6-4.9-2.6Z"
                fill="#d9c095"
              />
              {/* Subtle left shadow contour */}
              <path
                d="M10.4 3.1C7.1 3.4 4.9 6 4.9 9.7c0 3.5 1.2 6.4 3.4 8.6 1.2 1.2 2.9 2 4.8 2.3-1.5-.6-2.8-1.5-3.8-2.7-1.9-2.2-2.9-5-2.9-8.2 0-3 1.4-5.4 4-6.6Z"
                fill="#b89867"
              />
              {/* Classic pixel sunglasses */}
              <path
                d="M3.2 8.2h14.4v1.5h-1.2v1.6h-1.3v1.1h-3.1v-1.1h-1v-1.6H9.6v1.6h-1v1.1H5.5v-1.1H4.3V9.7H3.2V8.2Z"
                fill="#060908"
              />
              {/* Sunglasses pixel highlights */}
              <rect x="5.4" y="9.1" width="1.1" height="1.1" fill="#ffffff" />
              <rect x="6.5" y="10.2" width="1.1" height="1.1" fill="#ffffff" />
              <rect x="11.4" y="9.1" width="1.1" height="1.1" fill="#ffffff" />
              <rect x="12.5" y="10.2" width="1.1" height="1.1" fill="#ffffff" />
            </g>
          )}
        </g>
      </g>
    </svg>
  );
};
