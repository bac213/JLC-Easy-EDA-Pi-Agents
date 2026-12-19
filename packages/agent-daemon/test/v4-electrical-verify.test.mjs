import test from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'tsx/esm/api';

const loader = register({ namespace: 'v4-elec-verify' });
test.after(() => loader.unregister());
const useTool = (n) => loader.import('../src/tools/' + n + '.ts', import.meta.url);

const {
  verifyI2cPullup,
  verifyLcFilter,
  verifyRcFilter,
  verifyLdoFeedback,
  verifyBuckPowerStage,
  verifyCrystalOscillator,
  verifyEsdStubOvershoot,
  verifyLogicLevels,
  verifyLedSeries,
  verifySarAdcChargeBucket,
  verifyThermalBudget,
  verifyInrushCurrent,
  verifyPmosReversePolarity,
} = await useTool('electricalVerify');
const { validateSchIntentV2 } = await useTool('schIntentContract');

test('V4 i2c_pullup/1 reproduces analytical nominal-PASS vs slow-corner-FAIL trap (3.3k vs 2.7k)', () => {
  // Exact Wave-4 Stream 2 reference benchmark: 3.3V, R=3.3k +/-1%, Cb=80..120pF (nom 100pF), Fast-mode 300ns
  const r3k3 = verifyI2cPullup({
    net: 'I2C1_SDA',
    vpuV: { min: 3.2, nom: 3.3, max: 3.4 },
    pullupResistorsOhm: [{ min: 3267, nom: 3300, max: 3333 }],
    busCapacitancePf: { min: 80, nom: 100, max: 120 },
    maxRiseTimeNs: 300,
    volMaxV: 0.4,
    iolGuaranteedMa: 3.0,
  });
  assert.equal(r3k3.verdict, 'FAIL');
  const trAssert = r3k3.assertions.find((a) => a.id === 'i2c.rise_time_slow_corner');
  assert.equal(trAssert.verdict, 'FAIL');
  assert.ok(Math.abs(trAssert.nominalValue - 279.608) < 0.05, `nom=${trAssert.nominalValue}`);
  assert.ok(Math.abs(trAssert.worstValue - 338.885) < 0.05, `slow=${trAssert.worstValue}`);

  const r2k7 = verifyI2cPullup({
    net: 'I2C1_SDA',
    vpuV: { min: 3.2, nom: 3.3, max: 3.4 },
    pullupResistorsOhm: [{ min: 2673, nom: 2700, max: 2727 }],
    busCapacitancePf: { min: 80, nom: 100, max: 120 },
    maxRiseTimeNs: 300,
    volMaxV: 0.4,
    iolGuaranteedMa: 3.0,
  });
  assert.equal(r2k7.verdict, 'PASS');
  assert.ok(Math.abs(r2k7.assertions[0].worstValue - 277.27) < 0.05);

  // Missing Cb MUST return UNKNOWN, never PASS
  const missingCb = verifyI2cPullup({
    net: 'I2C1_SCL',
    vpuV: { min: 3.3, max: 3.3 },
    pullupResistorsOhm: [{ min: 2673, max: 2727 }],
    maxRiseTimeNs: 300,
    volMaxV: 0.4,
    iolGuaranteedMa: 3.0,
  });
  assert.equal(missingCb.verdict, 'UNKNOWN');
});

test('V4 lc_filter/1 reproduces exact loaded -3dB = 44.47 kHz (NOT naive f0 = 50.33 kHz)', () => {
  const res = verifyLcFilter({
    target: 'AVDD_LC',
    inductanceH: 1e-5,
    capacitanceF: 1e-6,
    loadResistanceOhm: 2.0,
    targetCutoffHz: { min: 40_000, max: 48_000 },
    maxPeakingDb: 1.0,
  });
  assert.equal(res.verdict, 'PASS');
  assert.ok(Math.abs(res.assertions[0].nominalValue - 44471.67) < 1.0, `got ${res.assertions[0].nominalValue}`);

  // Missing RL returns UNKNOWN
  const noRl = verifyLcFilter({ target: 'AVDD_LC', inductanceH: 1e-5, capacitanceF: 1e-6 });
  assert.equal(noRl.verdict, 'UNKNOWN');
});

test('V4 crystal_osc/1 reproduces ST AN2867 Rev 25 exact gmcrit = 0.23 mA/V and gain_margin ≈ 107', () => {
  const ok = verifyCrystalOscillator({
    target: 'HSE_8MHZ',
    freqHz: 8e6,
    clSpecPf: 10,
    cl1Pf: 12,
    cl2Pf: 12,
    cStrayPf: { min: 4, nom: 4, max: 4 },
    c0Pf: 7,
    esrMaxOhm: 80,
    gmAV: 25e-3,
  });
  assert.equal(ok.verdict, 'PASS');
  assert.ok(ok.assertions[0].worstValue > 100 && ok.assertions[0].worstValue < 115, `gm margin=${ok.assertions[0].worstValue}`);

  // Overdriven crystal fails drive_level and suggests RExt
  const overdrive = verifyCrystalOscillator({
    target: 'HSE_OVER',
    freqHz: 8e6,
    clSpecPf: 10,
    cl1Pf: 15,
    cl2Pf: 15,
    cStrayPf: { min: 2.5, max: 2.5 },
    c0Pf: 7,
    esrMaxOhm: 80,
    gmAV: 25e-3,
    iqRmsA: 2e-3,
    dlCrystalMaxW: 100e-6,
  });
  assert.equal(overdrive.verdict, 'FAIL');
  assert.equal(overdrive.assertions[1].id, 'xtal.drive_level');
  assert.equal(overdrive.assertions[1].verdict, 'FAIL');
});

test('V4 esd_stub/1 reproduces TI SLVA680 8kV 0.25nH -> +10V overshoot and catches limit breach', () => {
  const res = verifyEsdStubOvershoot({
    target: 'USB_DP',
    vbrTvsV: 6.0,
    rDynTvsOhm: 0.3,
    iEsdPeakA: 30,
    diDtAs: 4e10,
    lStubNh: 0.25,
    lGndNh: 0.25,
    protectedIcAbsMaxV: 25,
  });
  // Static = 6 + 9 = 15V, stub = +10V, gnd = +10V => 35V > 25V -> FAIL!
  assert.equal(res.verdict, 'FAIL');
  assert.equal(res.assertions[0].worstValue, 35);
});

test('V4 LDO/Buck/RC/Logic/LED worst-case corner checks & schIntentContract pinCount guard', () => {
  const ldo = verifyLdoFeedback({
    target: 'U_LDO',
    vrefV: { min: 1.23, nom: 1.25, max: 1.27 },
    rTopOhm: { min: 16335, nom: 16500, max: 16665 },
    rBotOhm: { min: 9900, nom: 10000, max: 10100 },
    vinV: { min: 4.75, max: 5.25 },
    vdropMaxV: 0.5,
    ioutMaxA: 0.3,
    maxPowerW: 1.0,
    targetVoutV: { min: 3.15, max: 3.45 },
  });
  assert.equal(ldo.verdict, 'PASS');

  const buck = verifyBuckPowerStage({
    target: 'U_BUCK',
    vrefV: { min: 0.792, nom: 0.8, max: 0.808 },
    rTopOhm: { min: 30987, nom: 31300, max: 31613 },
    rBotOhm: { min: 9900, nom: 10000, max: 10100 },
    vinV: { min: 10.8, max: 13.2 },
    inductanceH: { min: 8e-6, nom: 10e-6, max: 12e-6 },
    fswHz: { min: 450e3, nom: 500e3, max: 550e3 },
    ioutMaxA: 2.0,
    inductorIsatA: 2.1, // Too small for 1.3x * Ipk!
    targetVoutV: { min: 3.15, max: 3.45 },
  });
  assert.equal(buck.verdict, 'FAIL');
  assert.equal(buck.assertions.find((a) => a.id === 'buck.inductor_isat_margin').verdict, 'FAIL');

  const rc = verifyRcFilter({
    target: 'ADC_RC',
    resistorOhm: { min: 99, nom: 100, max: 101 },
    effectiveCapF: { min: 0.9e-9, nom: 1e-9, max: 1.1e-9 },
    targetCutoffHz: { min: 1.2e6, max: 2.0e6 },
  });
  assert.equal(rc.verdict, 'PASS');

  const logic = verifyLogicLevels({
    target: 'SPI_3V3_TO_1V8',
    vohMinV: 2.4,
    volMaxV: 0.4,
    vihMinV: 1.26,
    vilMaxV: 0.54,
    vddDriverMaxV: 3.6,
    vinAbsMaxReceiverV: 2.1, // Overvoltage!
  });
  assert.equal(logic.verdict, 'FAIL');

  const led = verifyLedSeries({
    target: 'LED_PWR',
    vsV: { min: 4.8, max: 5.2 },
    vfV: { min: 1.8, max: 2.2 },
    rOhm: { min: 326.7, max: 333.3 },
    maxLedCurrentMa: 20,
    rRatedPowerW: 0.1,
  });
  assert.equal(led.verdict, 'PASS');

  // Wave-4 S2 schIntentContract pinCount=1 accepting pin "99" is now strictly rejected!
  const badIntent = validateSchIntentV2({
    schema: 'sch.intent/2',
    pageName: 'Test_PinCount',
    modules: [{ id: 'm1', role: 'power', flowRank: 10, components: ['TP1'] }],
    components: [{ ref: 'TP1', symbolLibId: 'Connector:TestPoint', role: 'connector', pinCount: 1 }],
    nets: [{ name: 'N1', kind: 'signal', endpoints: [{ ref: 'TP1', pin: '99' }] }],
  });
  assert.equal(badIntent.ok, false);
  assert.ok(
    badIntent.errors.some((e) => e.includes('outside declared pinCount=1')),
    `unexpected errors: ${badIntent.errors.join('; ')}`,
  );
});

test('V4B sar_adc_bucket/1 & buck_fb/1 reproduce TI SLAA571A (22nF FAIL vs 820pF PASS) and SLVA477C Body Eq.(1) / load-dump', () => {
  // TI SLAA571A exact regression: 16-bit, 10 kSPS, t_conv=1.7us => t_acq=98.3us, R_FLT=10k, C_SH=20pF
  const sar22n = verifySarAdcChargeBucket({
    target: 'ADS8568_22N',
    resolutionBits: 16,
    sampleRateHz: 10_000,
    tConvMaxS: 1.7e-6,
    tAcqDeviceMinS: 280e-9,
    rFltOhm: { min: 10_000, nom: 10_000, max: 10_000 },
    cFltEffectiveF: { min: 22e-9, nom: 22e-9, max: 22e-9 },
    cShF: 20e-12,
  });
  assert.equal(sar22n.verdict, 'FAIL');
  const s22 = sar22n.assertions.find((a) => a.id === 'sar.settling_half_lsb');
  assert.ok(Math.abs(s22.worstValue - 1052.452) < 0.05, `got ${s22.worstValue}`);

  const sar820p = verifySarAdcChargeBucket({
    target: 'ADS8568_820P',
    resolutionBits: 16,
    sampleRateHz: 10_000,
    tConvMaxS: 1.7e-6,
    tAcqDeviceMinS: 280e-9,
    rFltOhm: { min: 10_000, nom: 10_000, max: 10_000 },
    cFltEffectiveF: { min: 820e-12, nom: 820e-12, max: 820e-12 },
    cShF: 20e-12,
  });
  assert.equal(sar820p.verdict, 'PASS');
  const s820 = sar820p.assertions.find((a) => a.id === 'sar.settling_half_lsb');
  assert.ok(Math.abs(s820.worstValue - 67.585) < 0.05, `got ${s820.worstValue}`);

  // TI SLVA477C Body p.2 Eq.(1) exact trap: 12->5V, eta=0.90, 500kHz, L=10..12uH, Iout=2A, ILIM_min=2.30A
  // Body Eq.(1) catches Ipk=2.324A > 2.30A FAIL (Appendix Eq.(15) typo would falsely PASS at 2.263A!)
  // AND 12uH load-dump 1A / 50mV requires Ceff >= 24uF, catching 8uF derated MLCC FAIL!
  const buckTrap = verifyBuckPowerStage({
    target: 'BUCK_SLVA477C',
    vrefV: { min: 1.0, nom: 1.0, max: 1.0 },
    rTopOhm: { min: 40_000, nom: 40_000, max: 40_000 },
    rBotOhm: { min: 10_000, nom: 10_000, max: 10_000 },
    vinV: { min: 8, nom: 9, max: 12 },
    inductanceH: { min: 10e-6, nom: 10e-6, max: 12e-6 },
    fswHz: { min: 500e3, nom: 500e3, max: 500e3 },
    ioutMaxA: 2.0,
    inductorIsatA: 3.5,
    targetVoutV: { min: 4.9, max: 5.1 },
    efficiencyEta: 0.9,
    ilimMinA: 2.3,
    coutEffectiveF: { min: 8e-6, nom: 8e-6, max: 8e-6 },
    esrMaxOhm: 0.01,
    maxRippleVpp: 0.03,
    loadDumpDeltaIA: 1.0,
    maxLoadDumpOvershootV: 0.05,
  });
  assert.equal(buckTrap.verdict, 'FAIL');
  const ilim = buckTrap.assertions.find((a) => a.id === 'buck.ilim_headroom');
  assert.equal(ilim.verdict, 'FAIL');
  assert.ok(Math.abs(ilim.worstValue - 1.9759) < 0.002, `imaxout=${ilim.worstValue}`);
  const rip = buckTrap.assertions.find((a) => a.id === 'buck.output_ripple');
  assert.equal(rip.verdict, 'PASS'); // 26.736mVpp < 30mVpp passes steady-state!
  const dump = buckTrap.assertions.find((a) => a.id === 'buck.load_dump_overshoot');
  assert.equal(dump.verdict, 'FAIL'); // 8uF < 24uF fails load-dump!
  assert.ok(Math.abs(dump.limit - 24.0) < 0.01, `limit=${dump.limit}`);
});

test('V4D thermal_budget/1, inrush_slew/1, and pmos_revpol/1 reproduce TI SLVA462 / ST AN5036 / SLVA670A / SLVA139', () => {
  // 1. TI SLVA462 p.2 impossible heatsink trap + ST AN5036 Psi_JT check
  const impossibleHs = verifyThermalBudget({
    target: 'U_REG_HOT',
    powerMaxW: 10.0,
    tjMaxC: 125,
    ambientMaxC: 60,
    thetaJcCW: 7.0,
    thetaCsCW: 0.5,
    thetaSaCW: 1.0,
  });
  // Required theta_SA_max = (125-60)/10 - 7.5 = -1.0 C/W <= 0 -> FAIL!
  assert.equal(impossibleHs.verdict, 'FAIL');
  assert.ok(impossibleHs.assertions[0].detail.includes('Impossible passive heatsink'));

  const okPsiJt = verifyThermalBudget({
    target: 'U_STM32',
    powerMaxW: 0.8,
    tjMaxC: 105,
    measuredTopTempC: 72,
    psiJtCW: 4.5, // Tj = 72 + 3.6 = 75.6 C <= 105 C -> PASS
  });
  assert.equal(okPsiJt.verdict, 'PASS');
  assert.ok(Math.abs(okPsiJt.assertions[0].worstValue - 75.6) < 0.01);

  // 2. TI SLVA670A p.7 Table 1 exact fixture: 22uF, 3.3V, dt=121us => 600 mA exact!
  const inrushOk = verifyInrushCurrent({
    target: 'TPS22965_3V3',
    vRailV: { min: 3.3, nom: 3.3, max: 3.3 },
    cLoadF: { min: 22e-6, nom: 22e-6, max: 22e-6 },
    riseTimeS: { min: 121e-6, nom: 121e-6, max: 121e-6 },
    maxInrushA: 0.6,
  });
  assert.equal(inrushOk.verdict, 'PASS');
  assert.ok(Math.abs(inrushOk.assertions[0].worstValue - 0.6) < 0.001);

  const inrushFastFail = verifyInrushCurrent({
    target: 'TPS22965_NO_CT',
    vRailV: { min: 3.2, nom: 3.3, max: 3.4 },
    cLoadF: { min: 20e-6, nom: 22e-6, max: 26.4e-6 }, // +20% tolerance
    riseTimeS: { min: 50e-6, nom: 100e-6, max: 120e-6 },
    maxInrushA: 0.6,
  });
  assert.equal(inrushFastFail.verdict, 'FAIL'); // 26.4u * 3.4 / 50u = 1.795A > 0.6A!

  // 3. TI SLVA139 p.2 Fig.3: 24V rail without Zener blows 20V Vgs gate oxide -> FAIL; with 12V Zener -> PASS!
  const pmosNoZener = verifyPmosReversePolarity({
    target: 'Q_REVPOL_24V',
    vinV: { min: 20, nom: 24, max: 28 },
    vgsAbsMaxV: 20,
    vgsFullOnReqV: 4.5,
    iLoadMaxA: 2.0,
    rdsOnMaxOhm: 0.05,
    maxPowerW: 0.5,
  });
  assert.equal(pmosNoZener.verdict, 'FAIL');
  assert.equal(pmosNoZener.assertions.find((a) => a.id === 'pmos.vgs_oxide_limit').verdict, 'FAIL');

  const pmosWithZener = verifyPmosReversePolarity({
    target: 'Q_REVPOL_24V_CLAMPED',
    vinV: { min: 20, nom: 24, max: 28 },
    vZenerClampV: { min: 11.4, nom: 12.0, max: 12.6 },
    vgsAbsMaxV: 20,
    vgsFullOnReqV: 4.5,
    iLoadMaxA: 2.0,
    rdsOnMaxOhm: 0.05,
    maxPowerW: 0.5,
  });
  assert.equal(pmosWithZener.verdict, 'PASS');
});
