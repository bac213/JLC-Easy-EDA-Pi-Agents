/**
 * Single source of truth for schematic Power / Ground / Negative-Rail net classification.
 * Shared by `edaSchematicWriteService` (`eda_sch_connect` / `eda_sch_audit`) and
 * `schNeuralAdvisor` (`Draft` wiring_guide / `Draft-Judge`), aligned 1:1 with `lessons/yaml-contracts.md`.
 */

export type PowerGroundKind = 'VCC' | 'GND' | 'AGND' | 'PGND';

export interface ClassifiedSchNet {
  isPower: boolean;
  isGnd: boolean;
  isNegRail: boolean;
  railKind: PowerGroundKind | null;
}

const SIGNAL_SUFFIX_RE =
  /(?:_|^)(?:EN|EN\d*|DET|SENSE|SNS|ADC|MON|FB|PG|PGOOD|GOOD|OK|FLT|FAULT|INT|IRQ|RST|RSTB|RESET|KEY|BTN|SW|CTRL|SEL|FLAG|STAT|CHG|NTC|TS|UVLO|OVP|OCP|PWM|CLK|SCL|SDA|TX|RX|MOSI|MISO|CS|CE|SHDN|SYNC|MODE|LIM|ILIM|ISET|TMR|ITERM|LED)$/i;

const NON_RAIL_INDICATOR_RE =
  /^(?:LED\d*|IND|STAT|BTN|KEY|SW|EN)_PWR(?:_[A-Z0-9]+)?$/i;

const LOCAL_SERIES_RAIL_SUFFIX_RE =
  /(?:_MID|_SW|_LX|_FB|_FILT|_NODE|_STAGE\d*|_BOOT|_BST)$/i;

export function cleanSchNetName(name: string): string {
  if (!name) return '';
  const s = name.trim().replace(/^["']+|["']+$/g, '');
  const idx = s.lastIndexOf('/');
  if (idx >= 0 && idx < s.length - 1) return s.slice(idx + 1);
  return s;
}

/**
 * Classify a schematic net name using the canonical project naming contract.
 * Returns `{ isPower, isGnd, isNegRail, railKind }`.
 */
export function classifySchNetCanonical(netName: string): ClassifiedSchNet {
  if (!netName) return { isPower: false, isGnd: false, isNegRail: false, railKind: null };
  const raw = netName.trim().replace(/^["']+|["']+$/g, '');
  const rawLow = raw.toLowerCase();
  if (
    !raw ||
    rawLow.startsWith('unconnected-') ||
    rawLow.startsWith('net-(') ||
    raw.startsWith('$')
  ) {
    return { isPower: false, isGnd: false, isNegRail: false, railKind: null };
  }

  const up = cleanSchNetName(raw).toUpperCase();
  if (!up || up === 'PWR_FLAG') {
    return { isPower: false, isGnd: false, isNegRail: false, railKind: null };
  }

  // 1. Ground domains (AGND / PGND / GND)
  if (/^(?:AGND|AVSS|GNDA|GND_A|GND_ANA|ANALOG_GND|AGND_.*|.*_AGND)$/.test(up)) {
    return { isPower: false, isGnd: true, isNegRail: false, railKind: 'AGND' };
  }
  if (/^(?:PGND|PE|EARTH|CHASSIS|SHIELD|GNDP|GND_P|GND_PWR|POWER_GND|PGND_.*|.*_PGND)$/.test(up)) {
    return { isPower: false, isGnd: true, isNegRail: false, railKind: 'PGND' };
  }
  if (/^(?:GND|DGND|SGND|VSS|GNDD|DVSS|PVSS|VSSA|VSSD|COM|0V|0V0|GND_.*|.*_GND)$/.test(up)) {
    return { isPower: false, isGnd: true, isNegRail: false, railKind: 'GND' };
  }

  // 2. Exclude control / detect / feedback / sense / clock / reset signals and LED/button `*_PWR` nodes
  if (SIGNAL_SUFFIX_RE.test(up) || NON_RAIL_INDICATOR_RE.test(up)) {
    return { isPower: false, isGnd: false, isNegRail: false, railKind: null };
  }

  // 3. Negative power rails (-5V, -12V, -5V_ANA, VEE, VEE_5V, VNEG_5V, -VCC, -VDD)
  if (
    /^(?:-\d+(?:\.\d+)?V\d*|-\d+V\d+)(?:$|_)/.test(up) ||
    /^(?:VEE|AVEE|VNEG|-VCC|-VDD)(?:$|[_0-9A-Z])/.test(up) ||
    /(?:_VEE|_VNEG)$/.test(up)
  ) {
    return { isPower: true, isGnd: false, isNegRail: true, railKind: 'VCC' };
  }

  // 4. Positive power rails
  if (
    /^[+]?\d+(?:\.\d+)?V\d*$/.test(up) ||
    /^[+]?[ADP]?\d+V\d+$/.test(up) ||
    /^[+]?(?:VCC|VDD|AVDD|DVDD|PVDD|IOVDD|CVDD|AVCC|DVCC|VDDA|VDDD|VDDIO|VDDCORE|VBUS|VBAT|VIN|VOUT|VSYS|VCORE|VPP|VUSB|VCHG|VPWR|BATT|VBATT|SYS_IN|SYS_PWR|SYS_5V|SYS_3V3|PWR_IN|PWR_OUT|PWR_5V|PWR_3V3|POWER)(?:$|[_0-9A-Z])/.test(
      up,
    ) ||
    /(?:_VCC|_VDD|_AVDD|_DVDD|_PVDD|_IOVDD|_AVCC|_DVCC|_VBUS|_VBAT|_VSYS|_PWR|_POWER|_3V3|_5V|_1V8|_2V5|_12V|_24V|_3\.3V|_5\.0V)$/.test(
      up,
    )
  ) {
    return { isPower: true, isGnd: false, isNegRail: false, railKind: 'VCC' };
  }

  return { isPower: false, isGnd: false, isNegRail: false, railKind: null };
}

export function classifyPowerOrGroundNet(net: string): PowerGroundKind | null {
  return classifySchNetCanonical(net).railKind;
}

export function isLocalSeriesRailNet(net: string): boolean {
  const up = cleanSchNetName(net).toUpperCase();
  return Boolean(up && LOCAL_SERIES_RAIL_SUFFIX_RE.test(up));
}
