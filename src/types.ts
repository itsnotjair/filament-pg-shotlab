/** One entry of src/data/pointGuards.json (schema-validated, 118 guards). */
export interface PlayerData {
  id: string;
  name: string;
  era: string; // "1960s".."2020s"
  tier: 'Hall of Famer' | 'All-Star' | 'Role Player' | 'Draft Bust' | 'Cult Classic';
  heightInches: number;
  handedness: 'R' | 'L';
  motionType: 'One-Motion' | 'Two-Motion' | 'Push-Hybrid' | 'Set-Shot';
  /** 0..1 */
  dipDepth: number;
  setPointHeight: 'chest' | 'chin' | 'nose' | 'eyebrow' | 'forehead' | 'above-head';
  /** seconds relative to jump apex: negative = released before apex */
  releaseTimingOffset: number;
  /** catch-to-release seconds, 0.32..0.65 */
  releaseSpeedSec: number;
  jumpHeightInches: number;
  forwardSwayInches: number;
  elbowFlareDeg: number;
  /** launch angle degrees, 42..58 */
  releaseAngleDeg: number;
  idealRangeFt: number;
  scoutingNote: string;
}

export function formatHeight(inches: number): string {
  const ft = Math.floor(inches / 12);
  const inch = Math.round(inches - ft * 12);
  return `${ft}'${inch}"`;
}

export const TIER_COLORS: Record<PlayerData['tier'], string> = {
  'Hall of Famer': '#ffd34d',
  'All-Star': '#6cb4ff',
  'Role Player': '#9aa8c4',
  'Draft Bust': '#ff5d6c',
  'Cult Classic': '#54d8ff',
};
