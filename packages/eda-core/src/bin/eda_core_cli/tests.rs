    use super::*;

    fn run_cli(input: &str) -> String {
        let mut out = Vec::new();
        assert!(process_stream(io::Cursor::new(input.as_bytes()), &mut out));
        String::from_utf8(out).unwrap()
    }

    #[test]
    fn ipc_bus_plan_and_route3d_plan_directives_zero_collision() {
        let bus_input = "\
BUS_PLAN 2 50400 252000 127000 105000 250000 150000 380000 10000 50000 16
LAYERS\t1,2
FRAME\t0\t0\t1073741824\t0\t0\t1073741824\t0\t4032000\t650000\t650000\t252000
LANE\tL1\tL1\t0\t1\t1\t1\t0\t1\t1\t0
LANE\tL2\tL2\t1\t3\t1\t1\t0\t1\t1\t0
LANE\tL3\tL3\t2\t0\t1\t1\t0\t1\t1\t0
LANE\tL4\tL4\t3\t2\t1\t1\t0\t1\t1\t0
VIA_RULE\t3\t0
END
QUIT
";
        let resp = run_cli(bus_input);
        assert!(resp.contains("OK_BUS_PLAN 4 3 4 4 4 "), "resp:\n{resp}");
        assert!(resp.contains("PLAN_CORRIDOR\t"));
        assert!(resp.contains("PLAN_MASK\t"));
        assert!(resp.contains("PLAN_VIA\t"));
        assert!(!resp.contains("HINT_CORRIDOR\t"), "V2 BUS_PLAN must use PLAN_CORRIDOR, not HINT_CORRIDOR");

        // Verify ROUTE3D parses both legacy HINT_CORRIDOR/HINT_VIA and new PLAN_CORRIDOR/PLAN_MASK/PLAN_VIA cleanly
        let r3d_input = "\
ROUTE3D 100000 150000 150000 200000 400000 1 1,2
WINDOW -2000000 -2000000 6000000 2000000
USABLE -2000000 -2000000 6000000 2000000
PAD3D\tP1\tSIG\t1\t0\t0\t-150000\t-150000\t150000\t150000
PAD3D\tP2\tSIG\t1\t4000000\t0\t3850000\t-150000\t4150000\t150000
CONN3D\tC1\tSIG\t1\t1\t0\t0\t4000000\t0\t-150000\t-150000\t150000\t150000\t3850000\t-150000\t4150000\t150000\t10
HINT_CORRIDOR\tSIG\t1\t0\t-300000\t4000000\t300000
HINT_VIA\tSIG\t2000000\t0
PLAN_CORRIDOR\tC1\t1\t0\t-300000\t4000000\t300000\t0\t40
PLAN_MASK\tC1\t0\t4000000\t1\t80
PLAN_VIA\tC1\t0\t2000000\t0\t1\t2\t300000\t0
END
QUIT
";
        let r_resp = run_cli(r3d_input);
        assert!(r_resp.starts_with("OK_ROUTE3D "), "r_resp:\n{r_resp}");
    }

    #[test]
    fn ipc_tune_bus_with_jlcpcb_preset_and_override() {
        let input = "\
TUNE_BUS DDR3_BYTE0 200000 150000 8000
STACKUP_PRESET\tjlc_4l_7628
STACKUP_LAYER\t1\tmicrostrip\t5873\t5873\t0
VIA_MODEL\t9500\t6250\t0\t0
TARGET\texplicit\t107130\t0\t1000
REGION\t0\t1\t0\t-1400000\t12000000\t0\t0
REGION\t1\t1\t0\t0\t12000000\t1400000\t0,1
REGION\t2\t1\t0\t1400000\t12000000\t2800000\t1,2
REGION\t3\t1\t0\t2800000\t12000000\t4200000\t2
REGION_OBS\t3\t0\t3100000\t12000000\t5000000
LANE_SINGLE\tDQ0\tDQ0\t1\t15\t200000\t200000\t150000\t250000\t100000\t1000000\t0\t11000000\t0
LANE_SINGLE\tDQ1\tDQ1\t1\t15\t200000\t200000\t150000\t250000\t100000\t1000000\t1400000\t11000000\t1400000
LANE_SINGLE\tDQ2\tDQ2\t1\t15\t200000\t200000\t150000\t250000\t100000\t1000000\t2800000\t11000000\t2800000
END
QUIT
";
        let resp = run_cli(input);
        assert!(resp.starts_with("OK_TUNE_BUS 3 107130 1000 "), "resp:\n{resp}");
        assert!(resp.contains("LANE_OUT\tDQ2\t"));
    }

    #[test]
    fn ipc_mna_sim_sparam2_and_pdn_z11() {
        // 1) SPARAM2 on SDR Ch2 (L8=1.5uH, Q=80)
        let sp_input = "\
MNA_SIM SPARAM2 1e6 20e6 201
C\tCin1\tIN\tA\t1.2e-9
L\tLsh\tA\tGND\t1.5e-6\t0\t80
C\tCin2\tA\tB\t1.2e-9
C\tCsh1\tB\tGND\t680e-12
L\tLser\tB\tC\t1.5e-6\t0\t80
C\tCsh2\tC\tGND\t680e-12
C\tCout\tC\tOUT\t100e-9
PORT\t1\tIN\tGND\t50
PORT\t2\tOUT\tGND\t50
END
QUIT
";
        let resp = run_cli(sp_input);
        let first_line = resp.lines().next().unwrap_or("");
        assert!(first_line.starts_with("OK_MNA_SIM SPARAM2 201 "), "resp:\n{first_line}");
        let hdr: Vec<&str> = first_line.split_whitespace().collect();
        assert_eq!(hdr.len(), 11, "header tokens: {hdr:?}");
        let f0_hz: f64 = hdr[5].parse().unwrap();
        let il_f0_db: f64 = hdr[7].parse().unwrap();
        let s11_f0_db: f64 = hdr[8].parse().unwrap();
        assert!((f0_hz * 1e-6 - 4.5505).abs() < 0.02, "f0={f0_hz}");
        assert!((il_f0_db - 0.189).abs() < 0.02, "il_f0={il_f0_db}");
        assert!((s11_f0_db - (-23.66)).abs() < 0.1, "s11_f0={s11_f0_db}");
        assert!(resp.contains("\nSPT "));

        // 2) PDN_Z11 on 10uF (5mOhm, 1nH) || 100nF (20mOhm, 0.5nH)
        let pdn_input = "\
MNA_SIM PDN_Z11 10e3 1e9 1001
R\tR1\tVDD\tN1a\t5e-3
L\tL1\tN1a\tN1b\t1e-9\t0\t0
C\tC1\tN1b\tGND\t10e-6
R\tR2\tVDD\tN2a\t20e-3
L\tL2\tN2a\tN2b\t0.5e-9\t0\t0
C\tC2\tN2b\tGND\t100e-9
PORT\t1\tVDD\tGND\t50
END
QUIT
";
        let pdn_resp = run_cli(pdn_input);
        let hdr_line = pdn_resp.lines().next().unwrap_or("");
        assert!(hdr_line.starts_with("OK_MNA_SIM PDN_Z11 1001 "), "pdn:\n{hdr_line}");
        assert!(pdn_resp.contains("\nSRF "));
        assert!(pdn_resp.contains("\nANTI "));
        assert!(pdn_resp.contains("\nZPT "));
        let anti_line = pdn_resp.lines().find(|l| l.starts_with("ANTI ")).unwrap();
        let atoks: Vec<&str> = anti_line.split_whitespace().collect();
        let f_anti: f64 = atoks[1].parse().unwrap();
        let z_anti: f64 = atoks[2].parse().unwrap();
        assert!((f_anti * 1e-6 - 12.945).abs() < 0.05, "f_anti={f_anti}");
        assert!((z_anti * 1e3 - 270.83).abs() < 1.0, "z_anti={z_anti}");
    }

    #[test]
    fn ipc_mna_sim_tian_ac_and_tran_and_topology_err() {
        // 1) TIAN_AC on Tian (2001) Fig. 9
        let tian_input = "\
MNA_SIM TIAN_AC 1e2 1e4 5
R\tRx\tin\t0\t200e3
R\tRin\tin\t0\t50e3
R\tRf\tin\tfb_e\t100e3
R\tRout\tout_f\t0\t1e6
VCCS\tGm\tout_f\t0\tin\t0\t1e-3
TIAN_PROBE\tfb_e\tout_f
END
QUIT
";
        let tresp = run_cli(tian_input);
        assert!(tresp.starts_with("OK_MNA_SIM TIAN_AC 5 "), "tresp:\n{tresp}");
        let tpt = tresp.lines().find(|l| l.starts_with("TPT ")).unwrap();
        let ttoks: Vec<&str> = tpt.split_whitespace().collect();
        let t_true_db: f64 = ttoks[2].parse().unwrap();
        let expected_db = 20.0 * 35.087_719_f64.log10();
        assert!((t_true_db - expected_db).abs() < 1e-3, "t_true_db={t_true_db}");

        // 2) TRAN on SLAA571A 2-stage RC with stride=20 (verifies STAT keeps full dt precision!)
        let tran_input = "\
MNA_SIM TRAN 1e-6 2.8e-3 20
V\tVin\tIN\t0\t1.0\t0\t0
R\tR1\tIN\tN1\t10e3
C\tC1\tN1\t0\t22e-9\t1.0
R\tR2\tN1\tN2\t10e3
C\tC2\tN2\t0\t22e-9\t1.0
R\tRs1\tN2\tSH\t100
C\tCsh\tSH\t0\t20e-12\t0.0
PROBE_NODE\tVcsh\tSH
END
QUIT
";
        let wresp = run_cli(tran_input);
        assert!(wresp.starts_with("OK_MNA_SIM TRAN "), "wresp:\n{wresp}");
        let stat_line = wresp.lines().find(|l| l.starts_with("STAT\t")).unwrap();
        let stoks: Vec<&str> = stat_line.split('\t').collect();
        assert_eq!(stoks.len(), 6, "stoks={stoks:?}");
        assert_eq!(stoks[1], "Vcsh");
        let t12_us: f64 = stoks[4].parse::<f64>().unwrap() * 1e6;
        let t16_us: f64 = stoks[5].parse::<f64>().unwrap() * 1e6;
        assert!((t12_us - 970.45).abs() < 0.5, "t12_us={t12_us}");
        assert!((t16_us - 2568.41).abs() < 0.5, "t16_us={t16_us}");
        assert!(wresp.contains("\nWPT "));

        // 3) Topology rejection over IPC returns structured ERR + END cleanly without crashing
        let bad_input = "\
MNA_SIM TRAN 1e-6 1e-3 1
V\tV1\tA\t0\t5\t0\t0
V\tV2\tA\t0\t3\t0\t0
PROBE_NODE\tVa\tA
END
QUIT
";
        let eresp = run_cli(bad_input);
        assert!(eresp.starts_with("ERR MNA_V_LOOP:"), "eresp:\n{eresp}");
        assert!(eresp.contains("\nEND\n"));
    }

    #[test]
    fn ipc_redteam_p0_01_to_04_and_persistent_ping() {
        // P0-01a: Exact Section-4 input #1 (10 Ohm + missing probe) + subsequent PING in same session
        let p01_a = "\
MNA_SIM TRAN 1e-6 2e-6 1
R\tR1\ta\t0\t10
PROBE_NODE\tx\tmissing
END
PING
QUIT
";
        let r01a = run_cli(p01_a);
        assert!(r01a.starts_with("ERR "), "P0-01a must return ERR:\n{r01a}");
        assert!(!r01a.contains("OK_MNA_SIM"), "P0-01a must never emit OK header:\n{r01a}");
        assert!(r01a.contains("\nEND\nPONG\nEND\n"), "persistent session must survive for PING:\n{r01a}");

        // P0-01b: Prepending 1 V voltage source must NOT leak -0.1 A branch current as voltage!
        let p01_b = "\
MNA_SIM TRAN 1e-6 2e-6 1
V\tV1\ta\t0\t1\t0\t0
R\tR1\ta\t0\t10
PROBE_NODE\tx\tmissing
END
PING
QUIT
";
        let r01b = run_cli(p01_b);
        assert!(r01b.starts_with("ERR "), "P0-01b must return ERR:\n{r01b}");
        assert!(!r01b.contains("OK_MNA_SIM"));
        assert!(r01b.contains("\nEND\nPONG\nEND\n"));

        // P0-02: Exact Section-4 input #2 (PDN missing port node -> ERR; valid node a -> 10 Ohm)
        let p02_bad = "\
MNA_SIM PDN_Z11 100 1000 2
R\tR1\ta\t0\t10
PORT\t1\tmissing\t0\t50
END
PING
QUIT
";
        let r02_bad = run_cli(p02_bad);
        assert!(r02_bad.starts_with("ERR "), "P0-02 bad port must return ERR:\n{r02_bad}");
        assert!(r02_bad.contains("\nEND\nPONG\nEND\n"));

        let p02_ok = "\
MNA_SIM PDN_Z11 100 1000 2
R\tR1\ta\t0\t10
PORT\t1\ta\t0\t50
END
QUIT
";
        let r02_ok = run_cli(p02_ok);
        let zpt = r02_ok.lines().find(|l| l.starts_with("ZPT ")).unwrap();
        let ztoks: Vec<&str> = zpt.split_whitespace().collect();
        let z_ohm: f64 = ztoks[2].parse().unwrap();
        assert!((z_ohm - 10.0).abs() < 1e-12, "expected 10 Ohm, got {z_ohm}");

        // P0-03: Exact Section-4 input #3 (5 V rail + 1 A into 1 mH cutset inductor)
        let p03 = "\
MNA_SIM TRAN 1e-6 2e-6 1
V\tV1\tv\t0\t5\t0\t0
R\tR1\tv\t0\t100
I\tI1\t0\ta\t1\t0\t0
L\tL1\ta\t0\t1e-3
PROBE_NODE\tv\tv
PROBE_NODE\tx\ta
END
QUIT
";
        let r03 = run_cli(p03);
        assert!(r03.starts_with("OK_MNA_SIM TRAN 3 "), "r03:\n{r03}");
        let wpts: Vec<&str> = r03.lines().filter(|l| l.starts_with("WPT ")).collect();
        assert_eq!(wpts.len(), 3);
        for w in wpts {
            let toks: Vec<&str> = w.split_whitespace().collect();
            let vv: f64 = toks[2].parse().unwrap();
            let va: f64 = toks[3].parse().unwrap();
            assert!((vv - 5.0).abs() < 1e-12, "5V rail corrupted: {w}");
            assert!(va.abs() < 1e-12, "inductor node spiked: {w}");
        }
        assert!(r03.contains("\nEVIDENCE inductorQOrDcr\n"), "r03:\n{r03}");
        assert!(r03.contains("\nWARN index2_li_cutset:"), "r03:\n{r03}");

        // P0-04: Exact Section-4 input #4 (1 A charging 1 uF: waveform 0,1,2 V preserved, STAT NaN + WARN)
        let p04 = "\
MNA_SIM TRAN 1e-6 2e-6 1
I\tI1\t0\ta\t1\t0\t0
C\tC1\ta\t0\t1e-6
PROBE_NODE\tx\ta
END
QUIT
";
        let r04 = run_cli(p04);
        assert!(r04.starts_with("OK_MNA_SIM TRAN 3 "), "r04:\n{r04}");
        let stat = r04.lines().find(|l| l.starts_with("STAT\t")).unwrap();
        assert_eq!(stat, "STAT\tx\tNaN\tNaN\tNaN\tNaN", "r04 stat:\n{stat}");
        let wpts: Vec<&str> = r04.lines().filter(|l| l.starts_with("WPT ")).collect();
        assert_eq!(wpts.len(), 3);
        let v_last: f64 = wpts[2].split_whitespace().nth(2).unwrap().parse().unwrap();
        assert!((v_last - 2.0).abs() < 1e-12, "v_last={v_last}");
        assert!(r04.contains("\nEVIDENCE capacitorEsrEsl\n"), "r04:\n{r04}");
        assert!(
            r04.contains("\nWARN tran_steady_state_target_unavailable:"),
            "r04 must report DC target failure reason via WARN:\n{r04}"
        );
    }

    #[test]
    fn ipc_redteam_p1_15_17_18_and_p2_10() {
        // P1-15: Lossless shortest round-trip f64 formatting distinguishes 0.01 vs 0.0100002 s!
        let p15 = "\
MNA_SIM TRAN 2e-7 0.0100002 50000
R\tR1\ta\t0\t10
PROBE_NODE\tx\ta
END
QUIT
";
        let r15 = run_cli(p15);
        assert!(r15.starts_with("OK_MNA_SIM TRAN 3 "), "r15:\n{r15}");
        let wpts: Vec<f64> = r15
            .lines()
            .filter(|l| l.starts_with("WPT "))
            .map(|l| l.split_whitespace().nth(1).unwrap().parse::<f64>().unwrap())
            .collect();
        assert_eq!(wpts.len(), 3);
        assert!(wpts[1] < wpts[2], "timestamps must remain strictly increasing: {wpts:?}");
        assert!((wpts[1] - 0.01).abs() < 1e-12);
        assert!((wpts[2] - 0.0100002).abs() < 1e-12);

        // P1-17: 0-probe TRAN emits WPT <t> cleanly with 0 STAT lines and explicit WARN
        let p17 = "\
MNA_SIM TRAN 1e-6 2e-6 1
R\tR1\ta\t0\t10
END
QUIT
";
        let r17 = run_cli(p17);
        assert!(r17.starts_with("OK_MNA_SIM TRAN 3 "), "r17:\n{r17}");
        assert!(!r17.contains("\nSTAT\t"));
        let wpts17: Vec<&str> = r17.lines().filter(|l| l.starts_with("WPT ")).collect();
        assert_eq!(wpts17.len(), 3);
        assert_eq!(wpts17[0].split_whitespace().count(), 2);
        assert!(r17.contains("\nWARN tran_no_probe_nodes:"));

        // P1-18: Ideal 1 uF PDN emits EVIDENCE capacitorEsrEsl
        let p18 = "\
MNA_SIM PDN_Z11 100 1000 2
C\tC1\ta\t0\t1e-6
PORT\t1\ta\t0\t50
END
QUIT
";
        let r18 = run_cli(p18);
        assert!(r18.starts_with("OK_MNA_SIM PDN_Z11 2 "), "r18:\n{r18}");
        assert!(r18.contains("\nEVIDENCE capacitorEsrEsl\n"), "r18:\n{r18}");

        // P2-10a: p3 > 200000 rejected instead of silently clamped
        let p210_a = "\
MNA_SIM TRAN 1e-6 0.200001 200001
R\tR1\ta\t0\t10
END
QUIT
";
        assert!(run_cli(p210_a).starts_with("ERR "));

        // P2-10b: Trailing extra tokens on V line (e.g. PULSE) rejected
        let p210_b = "\
MNA_SIM TRAN 1e-6 2e-6 1
V\tV1\ta\t0\t1\t0\t0\tPULSE
R\tR1\ta\t0\t10
END
QUIT
";
        assert!(run_cli(p210_b).starts_with("ERR "));

        // P2-10c: Duplicate PORT 1 rejected
        let p210_c = "\
MNA_SIM PDN_Z11 100 1000 2
R\tR1\ta\t0\t10
PORT\t1\ta\t0\t50
PORT\t1\ta\t0\t75
END
QUIT
";
        assert!(run_cli(p210_c).starts_with("ERR "));
    }

    #[test]
    fn ipc_sipi_audit_decouple_diff_crystal_and_thermal() {
        let dec = "\
SIPI_AUDIT DECOUPLE_LOOP\tR2_U1_C1\tU1\tC1\t25.0\t1\t1
PT3\t0\t0\t0
PT3\t2000000\t0\t0
PT3\t2000000\t2000000\t0
PT3\t0\t2000000\t0
END
QUIT
";
        let r_dec = run_cli(dec);
        assert!(r_dec.starts_with("OK_SIPI_AUDIT\tDECOUPLE_LOOP\tPass\tR2_U1_C1\t"), "r_dec:\n{r_dec}");

        let dp = "\
SIPI_AUDIT DIFF_PAIR\tR3_USB\tUSB_DP_DM\t0.5\t0.1\t0.6\t0.7\t0.95\t3.0\t0\t0
POS_SEG\t0\t0\t10000000\t0\t1\t200000\t15
NEG_SEG\t0\t400000\t10000000\t400000\t1\t200000\t15
END
QUIT
";
        let r_dp = run_cli(dp);
        assert!(r_dp.starts_with("OK_SIPI_AUDIT\tDIFF_PAIR\tPass\tR3_USB\t"), "r_dp:\n{r_dp}");
        assert!(r_dp.contains("METRIC\tcommit_ready\t1\n"));

        let xt = "\
SIPI_AUDIT CRYSTAL_GUARD\tR4_Y1\tY1\t1\t0.5\t0\t0\t2.0
SENS_PT\t0\t0
FOREIGN_SEG\tL1\tCLK_AGG\t1\t100000\t0\t100000\t2000000\t150000
END
QUIT
";
        let r_xt = run_cli(xt);
        assert!(r_xt.starts_with("OK_SIPI_AUDIT\tCRYSTAL_GUARD\tFail\tR4_Y1\t"), "r_xt:\n{r_xt}");

        let th = "\
SIPI_AUDIT THERMAL_PAD\tR8_U1\t0\t0\t4000000\t4000000\t4\t0.2\t2.0\t1
TVIA\tV1\t1000000\t1000000\t300000\t1
TVIA\tV2\t3000000\t1000000\t300000\t1
TVIA\tV3\t1000000\t3000000\t300000\t1
TVIA\tV4\t3000000\t3000000\t300000\t1
END
QUIT
";
        let r_th = run_cli(th);
        assert!(r_th.starts_with("OK_SIPI_AUDIT\tTHERMAL_PAD\tPass\tR8_U1\t"), "r_th:\n{r_th}");
    }
