---
lesson_id: guideline-hw-ldo-stability-esr-psrr
kind: guideline
title: "LDO 输出电容 ESR、负载瞬态与 PSRR 联合校核"
stages: ["selection","validate","audit"]
severity: caution
trust_level: verified
pinned: true
stale: false
tags: ["LDO","ESR","ESL","瞬态","PSRR","压差","PMOS","NMOS","稳定性"]
lcsc_ids: []
mpn_patterns: []
catalog_codes: []
net_patterns: []
---

# LDO 输出电容 ESR、负载瞬态与 PSRR 联合校核

## 适用场景

PMOS、NMOS、PNP或其他线性稳压器的器件选型、BOM审查、板级验证和电源完整性排查。适用于输出电容参与环路补偿的经典 LDO，也适用于需要确认现代低 ESR 或无电容稳定器件边界的审计流程。

## 坑点与根因

1. 只看 `Cout` 标称值会漏掉 ESR零点、ESL尖峰、MLCC直流偏压后的有效容量和走线电感。
2. 经典 LDO 的 ESR过高或过低都可能把环路推回约 -180°总相移。典型 `Co=4.7 µF` 曲线的 `0.2~9 Ω`稳定区不能直接套到其他料号。
3. 负载阶跃的跌落同时含容量项、ESR项和 ESL尖峰。增大容量可降低幅度，却会延长电容供流时间，不能用单一容量规则替代波形核验。
4. PSRR不仅由电容决定。`VIN−VOUT`降到约 1 V以下时，PMOS pass-FET可能进入三极管区，环路增益下降。轻载可保留的 `0.5 V`压差在重载不一定成立。
5. SLVA118A 的热功耗和压差定义不能替代 SLVA072 的稳定性、SLYT151 的瞬态或 SLYT202 的 PSRR证据。

## 正确做法

1. **先识别 pass 元件与保证压差**：保存 `VDO(IO,T)`最坏值，按 `VIN,min−VOUT,max−VDO,max`检查余量。不要把某一 1117 厂牌的经验值写成所有 LDO的架构结论。
2. **建立有效电容和寄生表**：记录 `Ceff`、ESR、ESL、温度、直流偏压、频率、封装和从 LDO到负载的走线长度。按 TI经验，PCB走线每英寸约增加 `10~15 nH`。
3. **对经典补偿环路扫极点/零点**：`fpo≈1/(2πRdsCo)`，`fpb≈1/(2πRESRCb)`，`fpa≈1/(2πRparCpar)`，`fZESR≈1/(2πRESRCo)`。确认 ESR零点在 UGF前提供所需相位补偿，并把 ESR最小、最大和负载角都纳入验证。
4. **用阶跃预算检查波形**：`ΔVtr,max=[IO,max/(CO+CB)]·Δt1+ΔVESR`，同时用 `VLESL=L·di/dt`、`ΔVC=ΔI·Δt2/C`和 `VESR=IC·RESR`解释尖峰、平台跌落和恢复时间。示波器应记录负载电流、输出电压、峰值跌落/过冲和稳定时间。
5. **按同一测试条件比较 PSRR**：固定 `VIN−VOUT`、`ILOAD`、`VOUT`和频率，分开检查 bandgap拐点至 UGF的 Region 1/2 与 UGF以上的 Region 3。接近掉压的重载角必须单独测量。
6. **把热检查并列执行**：`PD=(VI−VO)·IO`，`θJA=(TJ−TA)/PD`，并核对 PCB铜面积、气流和封装额定值。静态分压通过不能替代热和环路通过。
7. **将缺证据标为 UNKNOWN**：缺少数据手册 ESR稳定域、Ceff、VDO最坏值、负载阶跃或 PSRR测试条件时，不签发稳定性 PASS。

## 证据门槛

- 必须附具体器件数据手册页码、输出电容料号和偏压/温度条件。
- 必须覆盖最小和最大 ESR、最小有效容量、最大负载阶跃、最小 `VIN−VOUT`及最高环境温度。
- 现代无电容或 MLCC稳定 LDO必须按自身内部补偿说明执行，不能套用经典 ESR隧道。

## 来源

TI SLVA072 PDF pp.11, 18-24，Figures 10-11, 18-25；TI SLYT151 PDF pp.2-5，Figures 2-10；TI SLVA118A PDF pp.3, 5, 12, 16, 18；TI SLYT202 PDF pp.1-3，Figures 1-2。
