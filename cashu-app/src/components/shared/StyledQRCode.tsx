import React, { useMemo } from 'react';
import qrcode from 'qrcode-generator';

qrcode.stringToBytes = (input: string): number[] =>
  Array.from(new TextEncoder().encode(input));

export interface StyledQRCodeProps {
  value: string;
  size: number;
  className?: string;
  fgColor?: string;
  bgColor?: string;
  accentColor?: string;
}

const DEFAULT_FG = '#0a2218';
const DEFAULT_BG = '#f7f4eb';
const DEFAULT_ACCENT = '#e5a83b';
const BOLT_COLOR = '#f2a93b';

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
  accentColor = DEFAULT_ACCENT,
}) => {
  const { moduleCount, dataPath, excavateRadius } = useMemo(
    () => buildStyledQRMatrix(value),
    [value],
  );

  const center = moduleCount / 2;
  const badgeRadius = excavateRadius * 0.8;
  const ringStroke = Math.max(0.22, badgeRadius * 0.1);
  // Scale the 24x24 Lucide Zap bolt geometry into the center badge.
  const boltScale = (badgeRadius * 1.18) / 24;
  const boltOffsetX = center - 12 * boltScale;
  const boltOffsetY = center - 12 * boltScale;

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
      aria-label="Lightning Address QR code"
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

      {/* Centered Lightning bolt medallion */}
      <g data-qr-badge="lightning">
        <circle cx={center} cy={center} r={badgeRadius} fill={fgColor} />
        <circle
          cx={center}
          cy={center}
          r={badgeRadius - ringStroke / 2}
          fill="none"
          stroke={accentColor}
          strokeWidth={ringStroke}
          strokeOpacity={0.75}
        />
        <g transform={`translate(${formatCoord(boltOffsetX)} ${formatCoord(boltOffsetY)}) scale(${formatCoord(boltScale)})`}>
          <path
            d="M13 2L4.09 12.69A1 1 0 0 0 4.86 14.33H11L10 22L19.91 11.31A1 1 0 0 0 19.14 9.67H13L13 2Z"
            fill={BOLT_COLOR}
          />
        </g>
      </g>
    </svg>
  );
};
