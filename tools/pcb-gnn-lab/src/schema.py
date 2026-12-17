"""Platform-independent schema, value parsers, and feature constants aligned with eda-core.

All node and candidate-pair features rely exclusively on universal EDA netlist
and footprint physical properties available identically in LCEDA/JLCPCB and KiCad:
- Component category (IC/R/C/L/FB/XTAL/TVS/CONN/OTHER)
- Package dimensions (length_mm, width_mm, aspect_ratio)
- Pin count
- Passive value magnitude (log10 for C / R / L / Freq)
- Net degree and power/ground net flags
- Intrinsic IC footprint pin adjacency (known prior to board placement)
"""

from __future__ import annotations

import math
import re
from dataclasses import dataclass, field
from typing import Dict, List, Optional, Tuple

# 9 component categories (exact prompt order)
COMP_CATEGORIES: Tuple[str, ...] = (
    "IC",
    "R",
    "C",
    "L",
    "FB",
    "XTAL",
    "TVS",
    "CONN",
    "OTHER",
)
COMP_CAT_TO_IDX: Dict[str, int] = {c: i for i, c in enumerate(COMP_CATEGORIES)}

# 10 node role classes (exact prompt order)
ROLE_CLASSES: Tuple[str, ...] = (
    "hf_decoupling",
    "bulk_decoupling",
    "rc_lc_filter_feed",
    "diff_pair_leg",
    "diff_bridge_cap",
    "xtal_load_cap",
    "dcdc_power_loop",
    "esd_protection",
    "pull_bias_series",
    "other",
)
ROLE_TO_IDX: Dict[str, int] = {r: i for i, r in enumerate(ROLE_CLASSES)}
NUM_ROLES: int = len(ROLE_CLASSES)

# Dense graph tensor dimensions (fixed contract for ONNX opset 17 & Rust tract-onnx)
NODE_FEAT_DIM: int = 32
NUM_RELATIONS: int = 4  # 0: comp-sig, 1: comp-pwr, 2: comp-gnd, 3: adj-pin-sig-coupling
PAIR_FEAT_DIM: int = 16
GRAPH_EMB_DIM: int = 64

# ---------------------------------------------------------------------------
# Universal Net Classification (Power / Ground)
# ---------------------------------------------------------------------------

_GND_EXACT = {
    "gnd", "agnd", "dgnd", "pgnd", "sgnd", "cgnd", "egnd", "fgnd", "hgnd", "lgnd",
    "vss", "avss", "dvss", "pvss", "gnda", "gndd", "gndp", "gnds", "gnd_a", "gnd_d",
    "gnd_p", "gnd_iso", "gnd_pwr", "gnd_ref", "gnd_earth", "earth", "chassis",
    "0v", "0v0", "com", "gnd1", "gnd2", "gnd3", "gnd_usb", "gnd_audio", "gnd_ana",
    "gnd_dig", "vssa", "vssd", "vss_a", "vss_d", "gnd_hv", "gnd_lv", "gnd_sys",
    "gnd_bat", "bat-", "vbat-", "vin-", "vout-", "pgnd1", "pgnd2",
}

_GND_RE = re.compile(
    r"(^|[/_.\-\s])(gnd|agnd|dgnd|pgnd|sgnd|vss|avss|dvss|pvss|vssa|vssd|earth|chassis|0v)([0-9a-z]*$|[/_.\-\s])",
    re.IGNORECASE,
)

_PWR_RE = re.compile(
    r"(^|[/_.\-\s])("
    r"vcc[0-9a-z]*|vdd[0-9a-z]*|avdd[0-9a-z]*|dvdd[0-9a-z]*|pvdd[0-9a-z]*|iovdd[0-9a-z]*|"
    r"avcc[0-9a-z]*|dvcc[0-9a-z]*|vdda[0-9a-z]*|vddd[0-9a-z]*|vddio[0-9a-z]*|vddcore[0-9a-z]*|"
    r"vbat[0-9a-z]*|batt[0-9a-z]*|bat\+|vbus[0-9a-z]*|vin[0-9a-z]*|vout[0-9a-z]*|vsys[0-9a-z]*|vreg[0-9a-z]*|"
    r"vref[0-9a-z]*|vcca[0-9a-z]*|vccb[0-9a-z]*|vcore[0-9a-z]*|vaux[0-9a-z]*|vusb[0-9a-z]*|"
    r"vled[0-9a-z]*|vmot[0-9a-z]*|vdrv[0-9a-z]*|vpp|vee|avss_n|"
    r"pwr[0-9a-z]*|power[0-9a-z]*|rail[0-9a-z]*|5v[0-9a-z]*|3v3[0-9a-z]*|3\.3v[0-9a-z]*|"
    r"1v8[0-9a-z]*|1\.8v[0-9a-z]*|2v5[0-9a-z]*|2\.5v[0-9a-z]*|1v2[0-9a-z]*|1\.2v[0-9a-z]*|"
    r"1v5[0-9a-z]*|12v[0-9a-z]*|24v[0-9a-z]*|9v[0-9a-z]*|15v[0-9a-z]*|48v[0-9a-z]*|"
    r"a3v3|d3v3|a5v|d5v|\+[0-9]+(\.[0-9]+)?v[0-9a-z]*|\-[0-9]+(\.[0-9]+)?v[0-9a-z]*|"
    r"\+3v3[0-9a-z]*|\+5v[0-9a-z]*|\+12v[0-9a-z]*|\+1v8[0-9a-z]*|\+2v5[0-9a-z]*|"
    r"\-5v[0-9a-z]*|\-12v[0-9a-z]*|\-15v[0-9a-z]*"
    r")($|[/_.\-\s])",
    re.IGNORECASE,
)

# Negative guards: signals that contain 'v' or 'vin' like 'div', 'inv', 'rx_vbus_det'
_NON_PWR_SIGNAL_RE = re.compile(
    r"(det|sense|en|enable|pg|pgood|ok|fault|stat|flag|irq|int|rst|reset|clk|scl|sda|mosi|miso|tx|rx|pwm|adc|dac|led|btn|sw$|sw_|lx$|boot|bst)",
    re.IGNORECASE,
)


def clean_net_name(name: str) -> str:
    """Strip KiCad hierarchical prefixes like '/Power/+3V3' -> '+3V3'."""
    if not name:
        return ""
    s = name.strip().strip('"').strip("'")
    if "/" in s:
        tail = s.rsplit("/", 1)[-1]
        if tail:
            return tail
    return s


def classify_net(net_name: str) -> Tuple[bool, bool]:
    """Return (is_power, is_gnd) from a universal net name."""
    if not net_name:
        return False, False
    raw = net_name.strip().strip('"')
    if not raw or raw.lower().startswith("unconnected-") or raw.lower().startswith("net-("):
        return False, False
    # Anonymous LCEDA nets like $2N45 or $1N10
    if raw.startswith("$"):
        return False, False

    tail = clean_net_name(raw)
    low = tail.lower()
    if low in _GND_EXACT or _GND_RE.search(tail):
        return False, True

    # Check explicit +/- voltage or battery rails like +3.3V, +5V, -12V, -5V_REF, +BATT
    if re.match(r"^[+-]\d+(\.\d+)?v", low) or re.match(r"^[+-]\dv\d", low) or re.match(r"^\+?batt?\d*$", low):
        if not _NON_PWR_SIGNAL_RE.search(tail):
            return True, False

    if _PWR_RE.search(tail):
        if _NON_PWR_SIGNAL_RE.search(tail):
            # Allow things like VBUS_5V or VDD_SW_OUT only if not clearly a control signal
            if re.search(r"(_en|_pg|_det|_fault|_stat|_sense|_ok|_irq|_rst|_clk|_pwm|_led)$", low):
                return False, False
        return True, False

    return False, False


# ---------------------------------------------------------------------------
# Universal Component Category Classifier
# ---------------------------------------------------------------------------

_IC_KEYWORDS = (
    "stm32", "esp32", "rp2040", "nrf52", "atmega", "attiny", "pic1", "samd", "lpc",
    "ak55", "ak44", "cs43", "wm89", "pcm", "tlv320", "es90", "adau", "max98", "tpa",
    "opa", "lm358", "tl07", "ne55", "ina2", "ads1", "ad7", "mcp", "ltc", "tps", "lm25",
    "mp15", "mp23", "sy8", "rt8", "ap21", "ams1117", "ld1117", "xc62", "me62", "bq2",
    "ch340", "cp210", "ft232", "usb33", "tusb", "fusb", "sn65", "max485", "tja105",
    "74hc", "74lvc", "74ahc", "sn74", "cd40", "uln2", "drv8", "tmc22", "l298",
    "w25q", "at24", "24c", "mx25", "is25", "fpga", "ice40", "ecp5", "xc7", "ep4",
    "mpu60", "bmi", "bme", "bmp", "lis3", "lsm6", "vl53", "sht", "bga", "qfn", "qfp",
    "lqfp", "tqfp", "tssop", "msop", "soic", "sop-", "ssop", "dfn", "wson", "sot-23-5",
    "sot-23-6", "sot-223", "sot-363", "sc70-5", "sc70-6", "codec", "coder", "dac", "adc",
    "opamp", "reg", "ldo", "buck", "boost", "pmic", "mcu", "driver", "transceiver",
)

_TVS_KEYWORDS = (
    "tvs", "esd", "usblc", "tpd", "pesd", "prtr", "smbj", "smaj", "smcj", "smf",
    "varistor", "mov", "sp05", "srv05", "nup", "rclamp", "uclamp", "cdsot", "bav99",
    "lesd", "az5", "we-tvs", "dt1042", "ip4220", "sn65220", "esd5", "esd9", "esda",
)

_FB_KEYWORDS = (
    "ferrite", "bead", "blm", "mpz", "mmz", "bk1", "gz1", "gz2", "hz0", "mi0",
    "cbw", "acm", "dlw", "cmf", "choke", "cmc", "600r@", "120r@", "1000r@", "1k@",
    "220r@", "300r@", "100mhz",
)

_XTAL_KEYWORDS = (
    "xtal", "crystal", "osc", "resonator", "tcxo", "vcxo", "abm", "ecs-", "fa-238",
    "tsx-", "fc-135", "32.768", "32768", "mhz", "khz",
)

_CONN_KEYWORDS = (
    "usb", "conn", "header", "pinheader", "pinsocket", "jst", "molex", "rj45",
    "hdmi", "jack", "barrel", "sma", "u.fl", "ufl", "bnc", "terminal", "screw",
    "sdcard", "microsd", "sim", "fpc", "ffc", "swd", "jtag", "tag-connect", "din",
    "xlr", "trs", "trrs", "rca", "db9", "dsub", "idc", "shrouded", "socket", "plug",
    "sata", "pcie", "m.2", "qwiic", "stemma", "grove",
)


def classify_component(
    ref: str,
    value: str,
    footprint: str,
    pin_count: int,
) -> str:
    """Map any KiCad/LCEDA component into one of the 9 universal COMP_CATEGORIES."""
    r = (ref or "").strip().upper()
    v = (value or "").strip().lower()
    fp = (footprint or "").strip().lower()
    comb = f"{v} {fp}"

    # Extract alpha prefix of refdes (e.g. 'R30' -> 'R', 'FB1' -> 'FB', 'CODER' -> 'CODER')
    m = re.match(r"^([A-Z_]+)", r)
    prefix = m.group(1) if m else ""

    # Ferrite bead check before R/L (often refdes FB/B/L with ferrite/bead/@100MHz)
    if prefix in ("FB", "FL", "EMI", "CM", "CMC", "B"):
        if any(k in comb for k in _FB_KEYWORDS) or prefix in ("FB", "FL", "CMC"):
            return "FB"
    if prefix in ("L", "FB", "E") and any(k in comb for k in _FB_KEYWORDS):
        return "FB"

    # TVS / ESD protection check before D/U
    if prefix in ("TVS", "ESD", "RV", "MOV", "Z", "VR"):
        if prefix in ("TVS", "ESD", "MOV") or any(k in comb for k in _TVS_KEYWORDS):
            return "TVS"
    if any(k in comb for k in _TVS_KEYWORDS):
        return "TVS"

    # Crystal / Oscillator
    if prefix in ("Y", "X", "XTAL", "OSC", "Q_XTAL"):
        if any(k in comb for k in _XTAL_KEYWORDS) or prefix in ("Y", "XTAL", "OSC"):
            return "XTAL"
    if ("crystal" in fp or "oscillator" in fp or "resonator" in fp) and pin_count <= 6:
        return "XTAL"

    # Passive R / C / L
    if prefix in ("R", "RN", "RP", "RT", "RM", "RES") or fp.startswith("resistor_"):
        # Exclude potentiometers/varistors mislabelled? Keep trim/resistors as R
        if "varistor" in comb:
            return "TVS"
        return "R"
    if prefix in ("C", "CP", "CT", "CAP") or fp.startswith("capacitor_"):
        return "C"
    if prefix in ("L", "IND") or fp.startswith("inductor_"):
        return "L"

    # Connectors
    if prefix in ("J", "P", "CN", "CON", "CONN", "USB", "X", "SK", "JP", "H", "W"):
        if prefix in ("J", "CN", "CON", "CONN", "USB") or any(k in comb for k in _CONN_KEYWORDS):
            return "CONN"
    if any(fp.startswith(p) for p in ("connector_", "terminalblock_", "button_switch_")) and "switch" not in fp:
        return "CONN"
    if "connector" in fp or "pinheader" in fp or "pinsocket" in fp or "usb_" in fp:
        return "CONN"

    # ICs (including custom refdes like CODER, MCU, DAC, ADC, REG, IC, U, VR)
    if prefix in ("U", "IC", "A", "CODER", "CODEC", "MCU", "CPU", "FPGA", "DAC", "ADC", "REG", "LDO", "PMIC", "AMP", "OP"):
        if pin_count >= 3:
            return "IC"
    if pin_count >= 5 and prefix not in ("Q", "D", "J", "P", "SW", "S", "K", "T", "RN", "RP", "CN") and any(k in comb for k in _IC_KEYWORDS):
        # Make sure it's not a connector or switch
        if not any(k in comb for k in ("header", "socket", "connector", "switch", "button", "jst", "molex", "terminal")):
            return "IC"

    # Multi-pin IC fallback: package explicitly IC-like
    if pin_count >= 4 and any(k in fp for k in ("qfn", "qfp", "bga", "soic", "tssop", "msop", "ssop", "dfn", "wson", "dip-", "sot-23-5", "sot-23-6", "sot-223", "to-252", "to-263", "lga")):
        if prefix not in ("J", "P", "SW", "S", "K", "T", "D", "Q", "RN", "RP", "CN"):
            return "IC"

    # Value-based fallbacks when refdes is nonstandard
    if pin_count == 2:
        c_val = parse_capacitance_f(value)
        if c_val is not None and ("f" in v or "cap" in fp):
            return "C"
        l_val = parse_inductance_h(value)
        if l_val is not None and ("h" in v or "ind" in fp):
            return "L"

    return "OTHER"


# ---------------------------------------------------------------------------
# Universal Passive Value Parsers (C in Farads, R in Ohms, L in Henries, Freq in Hz)
# ---------------------------------------------------------------------------

_CAP_RE = re.compile(
    r"(?<![a-z0-9])(\d+(?:\.\d+)?)\s*(p|n|u|µ|μ|m)\s*f?(?![a-z0-9])|"
    r"(?<![a-z0-9])(\d+)(p|n|u|µ|μ|m)(\d+)(?![a-z0-9])",
    re.IGNORECASE,
)

_RES_RE = re.compile(
    r"(?<![a-z0-9])(\d+(?:\.\d+)?)\s*(m|k|r|ω|ohm|ohms)?(?![a-z0-9])|"
    r"(?<![a-z0-9])(\d+)(r|k|m)(\d+)(?![a-z0-9])",
    re.IGNORECASE,
)

_IND_RE = re.compile(
    r"(?<![a-z0-9])(\d+(?:\.\d+)?)\s*(n|u|µ|μ|m)\s*h(?![a-z0-9])|"
    r"(?<![a-z0-9])(\d+)(n|u|µ|μ|m)(\d+)\s*h?(?![a-z0-9])",
    re.IGNORECASE,
)

_FREQ_RE = re.compile(
    r"(?<![a-z0-9])(\d+(?:\.\d+)?)\s*(k|m|g)?\s*hz(?![a-z0-9])",
    re.IGNORECASE,
)

_UNIT_SCALE_CAP = {"p": 1e-12, "n": 1e-9, "u": 1e-6, "µ": 1e-6, "μ": 1e-6, "m": 1e-3}
_UNIT_SCALE_IND = {"n": 1e-9, "u": 1e-6, "µ": 1e-6, "μ": 1e-6, "m": 1e-3}


def parse_capacitance_f(value: str) -> Optional[float]:
    """Parse capacitor value string to Farads (e.g. '100nF' -> 1e-7, '4u7' -> 4.7e-6, '0.1u' -> 1e-7)."""
    if not value:
        return None
    s = value.strip().replace(",", ".")
    # Avoid matching voltages like '16V' or packages like '0402'
    # Try explicit unit forms first: 100nF, 0.1uF, 22pF, 10u, 100n, 100nF16V, CAP1uF
    m = re.search(r"(?:(?<![a-z0-9])|(?<=cap))(\d+(?:\.\d+)?)\s*(p|n|u|µ|μ|m)(?:\s*f(?![a-z])|(?![a-z0-9]))", s, re.IGNORECASE)
    if m:
        num = float(m.group(1))
        unit = m.group(2).lower()
        # Reject 'm' without 'f' (could be '10m' or 'mA' or '16MHz')
        if unit == "m" and not re.search(r"m\s*f(?![a-z])", s[m.start():m.end() + 2], re.IGNORECASE):
            pass
        else:
            val = num * _UNIT_SCALE_CAP[unit]
            if 1e-13 <= val <= 1.0:
                return val

    # European shorthand: 4u7, 2n2, 10p0, 0u1
    m2 = re.search(r"(?<![a-z0-9])(\d+)(p|n|u|µ|μ)(\d+)(?![a-z0-9])", s, re.IGNORECASE)
    if m2:
        num = float(f"{m2.group(1)}.{m2.group(3)}")
        unit = m2.group(2).lower()
        val = num * _UNIT_SCALE_CAP[unit]
        if 1e-13 <= val <= 1.0:
            return val

    # 3-digit EIA code if explicitly marked or pure 3 digits like 104
    m3 = re.fullmatch(r"(\d{2})(\d)", s)
    if m3 and int(m3.group(2)) <= 6:
        pf = int(m3.group(1)) * (10 ** int(m3.group(2)))
        val = pf * 1e-12
        if 1e-12 <= val <= 1e-3:
            return val
    return None


def parse_resistance_ohm(value: str) -> Optional[float]:
    """Parse resistor / ferrite-bead impedance string to Ohms (e.g. '10k' -> 1e4, '4R7' -> 4.7, '0R' -> 0.01, '600R@100MHz' -> 600)."""
    if not value:
        return None
    s = value.strip().replace(",", ".")
    # Strip @100MHz suffix for ferrite beads
    s_main = s.split("@")[0].strip()

    # Check 0 ohm jumper
    if re.fullmatch(r"0(\.0+)?\s*(r|ohm|ohms|ω)?", s_main, re.IGNORECASE):
        return 0.01  # represent 0R safely in log10 space

    # European shorthand: 4R7, 4K7, 1M2, 2k2, 0R1
    m_eu = re.search(r"(?<![a-z0-9])(\d+)(r|k|m)(\d+)(?![a-z0-9])", s_main, re.IGNORECASE)
    if m_eu:
        num = float(f"{m_eu.group(1)}.{m_eu.group(3)}")
        u = m_eu.group(2)
        if u in ("r", "R"):
            scale = 1.0
        elif u in ("k", "K"):
            scale = 1e3
        elif u == "M":
            scale = 1e6
        else:  # lowercase 'm' -> milli-ohm (e.g. 5m0 shunt) or mega-ohm
            scale = 1e-3
        val = num * scale
        if 1e-4 <= val <= 1e9:
            return val

    # Standard suffix: 10k, 10K, 4.7k, 100R, 22ohm, 1M, 10mR, 10mOhm, 10k1%
    m = re.search(r"(?<![a-z0-9])(\d+(?:\.\d+)?)\s*(m(?:r|ohm|ω)|meg|k|M|r|ohm|ohms|ω)(?![a-z])", s_main, re.IGNORECASE)
    if m:
        num = float(m.group(1))
        raw_u = m.group(2)
        u_low = raw_u.lower()
        if u_low.startswith("mr") or u_low.startswith("mohm") or u_low.startswith("mω"):
            scale = 1e-3
        elif u_low == "meg" or raw_u == "M":
            scale = 1e6
        elif u_low == "k":
            scale = 1e3
        else:
            scale = 1.0
        val = num * scale
        if val == 0:
            return 0.01
        if 1e-4 <= val <= 1e9:
            return val

    # Plain number fallback ONLY when value has no unit ambiguity (e.g. '100', '470', '10000', '22.1')
    m_plain = re.fullmatch(r"(\d+(?:\.\d+)?)(?:\s*(?:1%|5%|0\.1%|1/8w|1/4w|0402|0603|0805))?", s_main, re.IGNORECASE)
    if m_plain:
        val = float(m_plain.group(1))
        if val == 0:
            return 0.01
        if 1e-3 <= val <= 1e8:
            return val
    return None


def parse_inductance_h(value: str) -> Optional[float]:
    """Parse inductor value string to Henries (e.g. '4.7uH' -> 4.7e-6, '2u2' -> 2.2e-6, '100nH' -> 1e-7)."""
    if not value:
        return None
    s = value.strip().replace(",", ".")
    m = re.search(r"(?<![a-z0-9])(\d+(?:\.\d+)?)\s*(n|u|µ|μ|m)\s*h(?![a-z0-9])", s, re.IGNORECASE)
    if m:
        num = float(m.group(1))
        unit = m.group(2).lower()
        val = num * _UNIT_SCALE_IND[unit]
        if 1e-10 <= val <= 1.0:
            return val

    m2 = re.search(r"(?<![a-z0-9])(\d+)(n|u|µ|μ|r)(\d+)\s*h?(?![a-z0-9])", s, re.IGNORECASE)
    if m2:
        num = float(f"{m2.group(1)}.{m2.group(3)}")
        unit = m2.group(2).lower()
        # '4R7' on an inductor commonly means 4.7 uH!
        scale = 1e-6 if unit == "r" else _UNIT_SCALE_IND[unit]
        val = num * scale
        if 1e-10 <= val <= 1.0:
            return val
    return None


def parse_frequency_hz(value: str) -> Optional[float]:
    """Parse frequency string to Hz (e.g. '16MHz' -> 1.6e7, '32.768kHz' -> 32768)."""
    if not value:
        return None
    s = value.strip().replace(",", ".")
    m = _FREQ_RE.search(s)
    if m:
        num = float(m.group(1))
        u = (m.group(2) or "").lower()
        scale = {"": 1.0, "k": 1e3, "m": 1e6, "g": 1e9}.get(u, 1.0)
        val = num * scale
        if 1.0 <= val <= 1e11:
            return val
    return None


def norm_log10_cap(cap_f: Optional[float]) -> Tuple[float, float]:
    if cap_f is None or cap_f <= 0:
        return 0.0, 0.0
    v = (math.log10(cap_f) + 9.0) / 3.0  # 1nF -> 0, 1uF -> +1, 1pF -> -1
    return 1.0, max(-3.0, min(3.0, v))


def norm_log10_res(res_ohm: Optional[float]) -> Tuple[float, float]:
    if res_ohm is None or res_ohm <= 0:
        return 0.0, 0.0
    v = (math.log10(res_ohm) - 2.0) / 2.0  # 100R -> 0, 10k -> +1, 1R -> -1
    return 1.0, max(-3.0, min(3.0, v))


def norm_log10_ind(ind_h: Optional[float]) -> Tuple[float, float]:
    if ind_h is None or ind_h <= 0:
        return 0.0, 0.0
    v = (math.log10(ind_h) + 6.0) / 2.0  # 1uH -> 0, 100uH -> +1, 10nH -> -1
    return 1.0, max(-3.0, min(3.0, v))


def norm_log10_freq(freq_hz: Optional[float]) -> Tuple[float, float]:
    if freq_hz is None or freq_hz <= 0:
        return 0.0, 0.0
    v = (math.log10(freq_hz) - 7.0) / 2.0  # 10MHz -> 0, 100kHz -> -1, 1GHz -> +1
    return 1.0, max(-3.0, min(3.0, v))


# ---------------------------------------------------------------------------
# Parsed PCB Domain Dataclasses (Platform-independent IR)
# ---------------------------------------------------------------------------

@dataclass
class PadInfo:
    pad_num: str
    local_x: float  # mm, component local coords
    local_y: float  # mm
    abs_x: float    # mm, board global coords (used ONLY for GT supervision/audit, NEVER as model input!)
    abs_y: float    # mm
    size_x: float   # mm
    size_y: float   # mm
    net_id: int
    net_name: str
    pad_type: str = "smd"  # smd, thru_hole, np_thru_hole


@dataclass
class ComponentInfo:
    ref: str
    value: str
    footprint: str
    category: str
    layer: str              # "F" or "B"
    x: float                # board placement x (mm) — GT only!
    y: float                # board placement y (mm) — GT only!
    rot_deg: float          # board placement rot (deg) — GT only!
    length_mm: float        # intrinsic package major dim (mm)
    width_mm: float         # intrinsic package minor dim (mm)
    pin_count: int
    pads: List[PadInfo] = field(default_factory=list)
    cap_f: Optional[float] = None
    res_ohm: Optional[float] = None
    ind_h: Optional[float] = None
    freq_hz: Optional[float] = None
    dnp: bool = False


@dataclass
class NetInfo:
    net_id: int
    name: str
    is_power: bool
    is_gnd: bool
    global_degree: int = 0
    ic_count: int = 0
    passive_count: int = 0
    conn_count: int = 0


@dataclass
class BoardIR:
    board_id: str
    source_path: str
    kicad_version: str
    components: List[ComponentInfo]
    nets: Dict[int, NetInfo]
    num_segments: int
    num_vias: int
    num_zones: int
    routed_net_ratio: float
    board_w_mm: float
    board_h_mm: float
    # Segment endpoints per net_id (optional, for routing/topology verification)
    routed_net_ids: set = field(default_factory=set)
