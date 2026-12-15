#!/usr/bin/env node
/**
 * 立创离线参数库（lcsc-catalog.db）深度翻页发现 & 500MB 单文件分发打包工具。
 *
 * 特性：
 * 1. 硬容量上限（默认 --max-db-mb 500，92% 安全停机线自动 checkpoint 复核并执行 VACUUM 单文件收敛）；
 * 2. 双引擎发现：
 *    - 基础/优选库 + 高频系列矩阵（jlcsearch 快速拉标签）；
 *    - 深度翻页官方发现（--deep-eda，调用本机 JLCEDA Pro `eda.lib_Device.search(..., 100, page)`
 *      按 12 大硬件工程域深翻页拉取立创扩展库，自动预过滤 `C9900...` 客供伪料）；
 * 3. 音频/SDR/射频关键频点（49.152MHz / 45.1584MHz / 24.576MHz / 22.5792MHz / 12.288MHz / TCXO 等）
 *    与薄弱品类（保险丝/接插件/Flash/射频前端）最高优先级置顶；
 * 4. 12 域 Round-Robin 轮转调度，保证采到任意体积（100MB/250MB/460MB）各领域都均衡；
 * 5. 断点续采 + 发现队列落盘复用（--reuse-queue）+ SIGINT/SIGTERM 优雅停机自动打包。
 *
 * 用法：
 *   node scripts/harvest-lcsc-catalog.mjs --compact-fts --pack
 *   node scripts/harvest-lcsc-catalog.mjs --harvest --use-eda --priority-only --limit 400 --pack
 *   node scripts/harvest-lcsc-catalog.mjs --harvest --deep-eda --eda-pages 10 --max-db-mb 500 --limit 100000 --pack
 *   node scripts/harvest-lcsc-catalog.mjs --harvest --reuse-queue --max-db-mb 500 --limit 100000 --pack
 *   node scripts/harvest-lcsc-catalog.mjs --import tmp/lcsc-harvest/parts.jsonl
 *   node scripts/harvest-lcsc-catalog.mjs --pack --db release/lcsc-catalog.db
 *   node scripts/harvest-lcsc-catalog.mjs --stats
 */

import fs from 'node:fs';
import path from 'node:path';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const execFileAsync = promisify(execFile);

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');

const catalogMod = await import(`file:///${repoRoot.replace(/\\/g, '/')}/packages/agent-daemon/dist/tools/lcscCatalogStore.js`);
const officialMod = await import(`file:///${repoRoot.replace(/\\/g, '/')}/packages/agent-daemon/dist/tools/lcscOfficial.js`);
const parserMod = await import(`file:///${repoRoot.replace(/\\/g, '/')}/packages/agent-daemon/dist/tools/lcscParamParser.js`);

// ============================================================================
// Priority 0：音频/SDR/射频全频点晶振与 TCXO + 薄弱领域补丁（永远排在队列最前）
// ============================================================================
const PRIORITY_GAP_SEEDS = [
  // 音频 / SDR / 射频 / 以太网 / USB 关键频点（无源 + 有源 + TCXO + 差分）
  '49.152MHz', '49.152MHz 晶振', '49.152MHz 有源晶振', '49.152MHz TCXO',
  '45.1584MHz', '24.576MHz', '24.576MHz 晶振', '22.5792MHz', '12.288MHz', '11.2896MHz',
  '38.4MHz', '38.4MHz TCXO', '32MHz 晶振', '40MHz 晶振', '40MHz TCXO', '48MHz 晶振',
  '50MHz 有源晶振', '61.44MHz', '64MHz 晶振', '80MHz 有源晶振', '100MHz 有源晶振',
  '122.88MHz', '125MHz 有源晶振', '156.25MHz', '27MHz 晶振', '19.2MHz TCXO',
  '26MHz TCXO', '16.368MHz', '16.369MHz', '10MHz TCXO', '32.768kHz 有源晶振',
  '温补晶振 TCXO', '压控晶振 VCXO', '差分晶振 LVDS', '恒温晶振 OCXO',
  // 薄弱品类 1：保险丝 / PPTC / 压敏 / 气体放电管
  '贴片保险丝', '自恢复保险丝 PPTC', '压敏电阻', '气体放电管',
  // 薄弱品类 2：高频连接器 / 开关 / 网口 / 磁件
  'TYPE-C 母座 16P', 'TYPE-C 母座 24P', 'FPC连接器 0.5mm', 'FPC连接器 1.0mm',
  'JST XH2.54', 'JST PH2.0', 'JST GH1.25', 'JST SH1.0', 'SMA 射频连接器', 'IPEX 座',
  'RJ45 网络接口', '网络变压器', 'TF卡座', 'SIM卡座', 'HDMI 接口', '音频插座 3.5mm',
  '轻触开关 贴片', '拨码开关', '排针 2.54mm', '排母 2.54mm', '接线端子',
  // 薄弱品类 3：SPI NOR / NAND Flash / PSRAM / FRAM / eMMC
  'W25Q128', 'W25Q64', 'W25Q32', 'W25Q256', 'GD25Q', 'MX25L', 'P25Q', 'W25N01',
  'APS6404', 'ESP-PSRAM', 'FM24CL', 'MB85RC', 'eMMC',
  // 薄弱品类 4：音频编解码 / 高清显示驱动 / 栅极驱动 / 射频前端
  'ES8311', 'ES8388', 'WM8960', 'WM8978', 'PCM5102', 'PCM1808', 'CS4344', 'AK4493', 'TLV320AIC',
  'ST7789', 'ILI9341', 'SSD1306', 'LT8912', 'IR2104', 'EG2104', 'FD6288', 'UCC275',
  'SAW滤波器', '陶瓷滤波器', '巴伦 Balun', '定向耦合器', '射频开关', '低噪声放大器 LNA',
];

// ============================================================================
// 12 大硬件工程域深度翻页关键词池（--deep-eda 按域 Round-Robin 交错翻页）
// ============================================================================
const DEEP_EDA_BUCKETS = {
  power_ldo_dcdc: [
    'LDO 稳压', '低压差线性稳压器', '超低噪声 LDO', 'DC-DC 降压', '同步降压转换器',
    'DC-DC 升压', '升降压转换器', '锂电池充电芯片', '充电管理 IC', '负载开关',
    '理想二极管', '电压基准源', '电源监控 复位芯片', 'PWM控制器', 'AC-DC 开关电源',
    '热插拔控制器', 'PoE 供电', 'PMIC 电源管理', '电荷泵', '隔离电源模块',
  ],
  discretes_protection: [
    'MOSFET N沟道', 'MOSFET P沟道', '双MOSFET', '功率MOSFET', '氮化镓 GaN', 'IGBT',
    'NPN 三极管', 'PNP 三极管', '数字三极管', '肖特基二极管', '快恢复二极管',
    '开关二极管', '稳压二极管 齐纳', '整流桥', 'TVS 瞬态抑制', 'ESD 静电保护',
    '低电容 ESD', '可控硅 晶闸管', '晶体管输出光耦', '高速光耦', '固态继电器 光耦继电器',
  ],
  analog_audio_adc: [
    '运算放大器', '轨到轨运放', '低噪声运放', '高速运放', '精密零漂移运放',
    '电压比较器', '仪表放大器', '电流检测放大器', 'ADC 模数转换器', '24位 ADC',
    '高速 ADC', 'DAC 数模转换器', '模拟开关', '多路复用器', '音频功率放大器',
    'D类音频功放', '音频编解码器', '数字电位器', '电压跟随器', '隔离放大器',
  ],
  mcu_fpga_memory: [
    'STM32', 'GD32', 'ESP32', 'CH32V', 'AT32', 'APM32', 'NRF52', 'RP2040',
    'MSP430', 'PIC16', 'ATMEGA', 'STC8', 'LPC17', 'MIMXRT', 'PY32', 'MM32',
    'FPGA', 'CPLD', 'NOR FLASH', 'NAND FLASH', 'EEPROM I2C', 'FRAM 铁电',
    'PSRAM', 'SDRAM', 'DDR3', '实时时钟 RTC', '加密芯片 安全芯片',
  ],
  rf_clock_sdr: [
    '无源晶振 3225', '无源晶振 2016', '无源晶振 2520', '有源晶振 3225', '有源晶振 2520',
    '温补晶振 2520', '温补晶振 3225', '压控晶振', '差分晶振', '时钟发生器',
    '锁相环 PLL', '频率合成器', '时钟缓冲器', '时钟分配器', '射频放大器 LNA',
    '射频开关 SPDT', '射频衰减器', '混频器', '检波器', '声表面滤波器 SAW',
    '带通滤波器', '低通滤波器', '巴伦变压器', '陶瓷天线 2.4G', 'LoRa 射频芯片',
  ],
  interface_comm_iso: [
    'USB转串口', 'USB HUB 集线器', 'USB PD 协议', 'Type-C 控制器', 'USB 开关',
    'CAN 收发器', 'RS485 收发器', 'RS232 收发器', '以太网 PHY', '以太网控制器',
    '数字隔离器', '隔离485', '隔离CAN', 'I2C 电平转换', '总线电平转换',
    '74LVC', '74HC', '74AHC', '74AVC', '74AXC', '74CBTLV', '74CB3Q',
    '移位寄存器', 'I2C IO扩展', 'I2C 多路复用', '蓝牙 BLE 芯片', 'WiFi 模组', 'GNSS GPS 定位',
  ],
  motor_led_display_sensor: [
    '步进电机驱动', '直流电机驱动', '无刷电机驱动 BLDC', '半桥栅极驱动', '全桥驱动',
    '恒流 LED 驱动', '背光驱动', '数码管驱动', 'OLED 显示驱动', 'LCD 驱动',
    '温湿度传感器', '温度传感器 I2C', '气压传感器', '六轴陀螺仪 IMU', '三轴加速度计',
    '磁力计 地磁传感器', '霍尔传感器', '电流传感器', '光照传感器', '距离传感器 ToF',
    'MEMS 麦克风', '热电偶放大器', '压力传感器', '称重传感器 ADC',
  ],
  resistors_all: [
    '贴片电阻 0201 1%', '贴片电阻 0402 1%', '贴片电阻 0402 0.1%', '贴片电阻 0603 1%',
    '贴片电阻 0603 0.1%', '贴片电阻 0805 1%', '贴片电阻 1206 1%', '贴片电阻 2010 1%',
    '贴片电阻 2512 1%', '合金采样电阻 2512', '合金采样电阻 1206', '薄膜精密电阻 0.1%',
    '低温漂电阻 25ppm', '高压厚膜电阻', '插件金属膜电阻 1W', '插件金属膜电阻 2W',
    '绕线电阻 5W', '水泥电阻 5W', '贴片排阻 0402', '贴片排阻 0603',
    'NTC 热敏电阻', 'PTC 热敏电阻', '贴片电位器', '多圈精密电位器 3296W',
  ],
  capacitors_all: [
    '贴片电容 0201', '贴片电容 0402 C0G', '贴片电容 0402 X7R', '贴片电容 0402 X5R',
    '贴片电容 0603 C0G', '贴片电容 0603 X7R', '贴片电容 0603 X5R', '贴片电容 0805 X7R',
    '贴片电容 0805 X5R', '贴片电容 1206 X7R', '贴片电容 1206 100V', '高压贴片电容 1kV',
    '高压贴片电容 2kV', '贴片铝电解电容', '直插铝电解电容', '固态电解电容',
    '贴片钽电容', '安规电容 X2', '安规电容 Y2', '薄膜电容 CBB', '超级电容 法拉电容',
  ],
  inductors_magnetics: [
    '一体成型电感 0420', '一体成型电感 0630', '一体成型电感 1040', '贴片功率电感 SWPA',
    '屏蔽功率电感', '高频叠层电感 0402', '绕线射频电感 0402', '绕线射频电感 0603',
    '功率电感 10uH', '功率电感 22uH', '功率电感 47uH', '功率电感 100uH',
    '宽带电感 POC', '共模电感 USB', '共模电感 CAN', '共模电感 电源',
    '贴片磁珠 0402', '贴片磁珠 0603', '贴片磁珠 0805', '大电流磁珠',
    '工字电感', '磁环电感', '音频变压器', '反激变压器',
  ],
  connectors_electromech: [
    'TYPE-C 母座', 'USB-A 接口', 'Micro USB', 'FPC 连接器 0.5mm', 'FPC 连接器 1.0mm',
    '板对板连接器 BTB', 'XH2.54 针座', 'PH2.0 针座', 'GH1.25 针座', 'SH1.0 针座',
    'MX1.25 针座', '排针 2.54', '排母 2.54', '简牛座 牛角座', 'SMA 连接器',
    'IPEX 天线座', 'BNC 连接器', 'RJ45 网口', 'HDMI 母座', 'TF 卡座 MicroSD',
    'SIM 卡座', '3.5mm 音频座', 'DC 电源插座', '接线端子 3.81mm', '接线端子 5.08mm',
    '轻触开关', '拨动开关', '拨码开关', '船型开关', '电磁继电器 5V', '电磁继电器 12V',
    '贴片蜂鸣器', '电池座 18650', '纽扣电池座 CR2032', '弹簧针 Pogo Pin',
    '贴片保险丝 0603', '贴片保险丝 1206', '自恢复保险丝 1206', '压敏电阻 14D', '气体放电管',
  ],
};

// ============================================================================
// 经典高频主动系列前缀池（同时经 jlcsearch + EDA 补捞，确保兄弟系列全覆盖）
// ============================================================================
const ACTIVE_SERIES_SEEDS = [
  // LDO & 基准源
  'RT90', 'RT91', 'ME62', 'XC62', 'SGM20', 'LP59', 'AP21', 'TLV7', 'TPS7',
  'GM12071', 'AMS1117', 'LD1117', 'LM1117', 'AZ1117', 'MCP170', 'HT73', 'HT75',
  'L78L', 'L78M', 'L780', 'L79L', 'LM317', 'LM337', 'TL431', 'REF30', 'LM4040',
  'SPX3819', 'MIC52', 'ADP15', 'NCP1117', 'SSP7603', 'BL9198', 'UM1550',
  'LT3045', 'LT3042', 'TPS7A47', 'TPS7A49', 'TPS7A20', 'ADM715', 'ADP71', 'LM2776', 'MAX17', 'LTC3',
  // DC-DC / 充电 / 负载开关
  'TPS54', 'TPS56', 'TPS61', 'TPS62', 'TPS63', 'LM2596', 'LM2576', 'LM51',
  'MP15', 'MP21', 'MP23', 'MP24', 'MP45', 'SY80', 'SY81', 'SY82', 'SY83',
  'MT3608', 'MT2492', 'XL40', 'XL60', 'ETA34', 'ETA9', 'JW50', 'RY91', 'TMI3',
  'TP4056', 'TP4057', 'BQ24', 'BQ25', 'IP53', 'IP23', 'CN37', 'ETA60',
  'TPS229', 'SY6280', 'FP6291', 'HX4002', 'SGM25', 'TPS25', 'TPS2375', 'BQ769', 'CW2015', 'MAX17048',
  // 开关 / 74 逻辑 / 电平转换
  '74CBTLV', '74CB3Q', '74CBT', 'TMUX', 'TS3A', 'TS5A', 'CD405', 'CD406',
  'SN74LVC', 'SN74HC', 'SN74HCT', 'SN74AHC', 'SN74AVC', 'SN74AXC', '74HC595', '74HC165',
  'TXS01', 'TXB01', 'PCA9306', 'PI3USB', 'CH44', 'RS21', 'SGM31', 'BL1551',
  // 接口 / 通信 / 隔离
  'CH340', 'CH341', 'CH342', 'CH343', 'CH344', 'CH9102', 'CP210', 'FT232', 'FT2232', 'PL2303',
  'CH224', 'FUSB302', 'TUSB320', 'USB2514', 'FE1.1S', 'SL2.1A', 'CH334',
  'TJA10', 'SN65HVD', 'SIT10', 'SIT30', 'MAX485', 'MAX3485', 'SP3485', 'MAX3232',
  'LAN8720', 'W5500', 'RTL8201', 'CH395', 'PCA954', 'TCA954', 'PCF857', 'MCP230', 'MCP2515',
  'PC817', 'EL817', 'EL357', 'TLP2', '6N137', 'ADUM1', 'CA-IS3', 'NSI8', 'ISO7',
  // ESD / TVS / MOSFET / BJT / 二极管
  'USBLC6', 'SRV05', 'PESD5V', 'PESD3V', 'PESD24', 'PESD12', 'SM712',
  'SMBJ', 'SMAJ', 'SMCJ', 'TPD2E', 'TPD4E', 'ESDA', 'ESD5Z', 'ESD9', 'NUP2105', 'PRTR5V',
  'AO340', 'AO341', 'AO440', 'SI230', 'SI231', 'CJ230', 'CJ340', 'DMG230', 'IRLZ', 'IRF',
  '2N7002', 'BSS138', 'BSS84', 'FDN3', 'WPM2', 'NCE30', 'NCE60',
  'S8050', 'S8550', 'S9012', 'S9013', 'S9014', 'S9018',
  'MMBT3904', 'MMBT3906', 'MMBT2222', 'MMBT5551', 'MMBT5401', 'BC847', 'BC857',
  '1N4148', '1N4007', '1N5819', '1N5822', 'SS14', 'SS34', 'SS54', 'B5819', 'BAT54',
  'BAV99', 'BAV70', 'BAS16', 'BZX84', 'MM3Z', 'MB6S', 'MB10S', 'M7', 'US1M', 'ES1J',
  // 运放 / 模拟 / ADC / DAC / 音频 / 射频时钟
  'LM358', 'LM324', 'LM393', 'LM339', 'LMV358', 'LMV321', 'OPA23', 'OPA3', 'OPA21', 'OPA6', 'OPA8',
  'TLV90', 'TLV23', 'SGM8', 'GS85', 'TP15', 'MCP60', 'AD86', 'NE5532', 'TL072', 'THS45', 'LMH6',
  'INA18', 'INA19', 'INA21', 'INA22', 'INA24', 'ADS1115', 'ADS12', 'HX711', 'MCP4725',
  'AD76', 'AD77', 'AD56', 'DAC85', 'REF50', 'ADR45', 'MAX61',
  'MAX98357', 'ES8311', 'NS4168', 'PAM8403', 'TPA3116', 'LM4871',
  'SI5351', 'SI5332', 'SI5341', 'MS5351', '5P49V', 'ADF435', 'MAX2870', 'LMX25', 'CDCE', 'NB3N', 'ICS5',
  'AD83', 'AD98', 'AD99', 'AD80', 'AD81', 'AD82', 'PE43', 'HMC', 'BGA28', 'SPF5189', 'TQP3M', 'SKY13', 'SA602', 'SA612',
  // MCU / FPGA / 存储 / 驱动 / 传感器
  'STM32F0', 'STM32F1', 'STM32F4', 'STM32G0', 'STM32G4', 'STM32H7', 'STM32L0', 'STM32L4', 'STM8S',
  'GD32F1', 'GD32F3', 'GD32F4', 'GD32E2', 'AT32F4', 'APM32F1', 'CH32V0', 'CH32V2', 'CH32V3', 'PY32F0',
  'ESP32-S3', 'ESP32-C3', 'ESP32-C6', 'ESP32-WROOM', 'ESP8266', 'RP2040', 'NRF528', 'ATMEGA328', 'ATTINY',
  'STC8', 'SX126', 'SX127', 'GW1N', 'ICE40', 'EP4CE', 'XC7A', 'W9825', 'IS42S', 'APS6404',
  'AT24C', 'M24C', 'BL24C', 'W25Q', 'GD25Q', 'MX25L', 'FM24C', 'PCF8563', 'BM8563', 'DS1302', 'DS3231', 'RX8025',
  'DRV88', 'TMC2209', 'A4988', 'ULN2003', 'WS2812', 'SK6812', 'TM1637', 'TM1650', 'HT16K33',
  'SHT30', 'SHT40', 'BMP280', 'BME280', 'MPU6050', 'ICM42688', 'BMI270', 'QMC5883', 'BH1750', 'DS18B20', 'NE555',
  // 电感与磁珠著名系列（含 PoC / 顺络 / 村田 / TDK / Coilcraft）
  '1210POC', 'XAL4020', 'XAL4030', 'XAL5030', 'XAL6030', 'XEL4020', 'XFL4020', '0603CS', '0402CS', '0805CS',
  'SWPA3015', 'SWPA4018', 'SWPA4020', 'SWPA5040', 'SWPA6045', 'SWPA8040',
  'NR3015', 'NR4018', 'NR5040', 'NR6045', 'CDRH2D', 'CDRH4D', 'CDRH5D', 'CDRH74', 'CDRH104', 'CDRH127',
  'VLS2520', 'VLS3015', 'SLF7045', 'SLF10145', 'LQH32', 'LQH43', 'LQW15', 'LQW18', 'LQG15', 'MLG0603', 'MLG1005',
  'DLW21', 'ACM2012', 'ACM4520', 'CMZ', 'BLM15', 'BLM18', 'BLM21', 'MPZ1608', 'MPZ2012', 'GZ1608', 'UPZ1608',
  'MWSA0402', 'MWSA0503', 'MWSA0603', 'MWSA1004', 'SPH4018', 'FNR4018', 'FNR6045', 'SRP', 'SRR',
];

const PASSIVE_MATRIX_SEEDS = [
  '1pF 0402 C0G', '10pF 0402 C0G', '22pF 0402 C0G', '47pF 0402 C0G', '100pF 0402 C0G', '1nF 0402 C0G',
  '10nF 0402 X7R', '100nF 0402 X7R', '100nF 0402 X5R', '1uF 0402 X5R', '4.7uF 0402 X5R', '10uF 0402 X5R',
  '100nF 0603 X7R', '1uF 0603 X7R', '10uF 0603 X5R', '22uF 0603 X5R', '10uF 0805 X5R', '22uF 0805 X5R', '47uF 0805 X5R',
  '10uF 1206 X5R', '47uF 1206 X5R', '100uF 1206 X5R', '100nF 100V 0805', '1uF 100V 1206', '1nF 1kV 1206', '1nF 2kV 1206',
  '10uF 25V 铝电解', '47uF 35V 铝电解', '100uF 25V 铝电解', '220uF 25V 铝电解', '470uF 25V 铝电解', '1000uF 25V 铝电解',
  '220uF 16V 固态电容', '470uF 16V 固态电容', '10uF 16V 钽电容', '47uF 16V 钽电容', '100uF 10V 钽电容',
  'X2 安规电容 100nF', 'Y2 安规电容 2.2nF', 'CBB 100nF 630V',
  '0R 0402', '10R 0402 1%', '22R 0402 1%', '47R 0402 1%', '100R 0402 1%', '1k 0402 1%', '4.7k 0402 1%', '5.1k 0402 1%',
  '10k 0402 1%', '47k 0402 1%', '100k 0402 1%', '1M 0402 1%',
  '0R 0603', '100R 0603 1%', '1k 0603 1%', '10k 0603 1%', '100k 0603 1%',
  '10R 0805 1%', '100R 0805 1%', '1k 0805 1%', '10k 0805 1%',
  '1R 1206 1%', '10R 1206 1%', '100R 1206 1%', '1k 1206 1%', '10k 1206 1%',
  '0.1R 2512', '1R 2512', '10R 2512', '47R 2512', '50R 2512', '100R 2512', '1k 2512', '10k 2512',
  '100R 1W 电阻', '100R 2W 电阻', '50R 2W 电阻', '10R 5W 电阻', '10mR 2512', '50mR 2512', '100mR 2512',
  '1nH 0402', '4.7nH 0402', '10nH 0402', '22nH 0402', '47nH 0402', '100nH 0402',
  '1uH 一体成型电感', '2.2uH 一体成型电感', '4.7uH 一体成型电感', '10uH 一体成型电感', '22uH 一体成型电感',
  '90R 共模电感', '120R 0402 磁珠', '600R 0402 磁珠', '600R 0603 磁珠',
];

function parseArgs(argv) {
  const args = {
    mode: 'stats',
    importFile: '',
    dbPath: '',
    queueFile: path.join(repoRoot, 'tmp', 'lcsc-harvest', 'discovered-queue.json'),
    limit: 0,
    maxDbMb: 500,
    maxPerSubSeries: 0,
    perSeed: 8,
    concurrency: 2,
    delayMs: 650,
    pack: false,
    useEda: false,
    deepEda: false,
    edaPages: 10,
    edaPageSize: 100,
    passivesOnly: false,
    priorityOnly: false,
    skipP0: false,
    reuseQueue: false,
    discoverOnly: false,
    compactFts: false,
  };
  for (let i = 2; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--import' && argv[i + 1]) {
      args.mode = 'import';
      args.importFile = argv[++i];
    } else if (a === '--harvest') {
      args.mode = 'harvest';
    } else if (a === '--compact-fts') {
      args.compactFts = true;
      if (args.mode === 'stats') args.mode = 'compact';
    } else if (a === '--deep-eda') {
      args.deepEda = true;
      args.useEda = true;
    } else if (a === '--use-eda') {
      args.useEda = true;
    } else if (a === '--passives-only') {
      args.passivesOnly = true;
    } else if (a === '--priority-only') {
      args.priorityOnly = true;
    } else if (a === '--skip-p0') {
      args.skipP0 = true;
    } else if (a === '--reuse-queue') {
      args.reuseQueue = true;
    } else if (a === '--discover-only') {
      args.discoverOnly = true;
    } else if (a === '--pack' && args.mode === 'stats') {
      args.mode = 'pack';
      args.pack = true;
    } else if (a === '--pack') {
      args.pack = true;
    } else if (a === '--stats') {
      args.mode = 'stats';
    } else if ((a === '--db' || a === '--out') && argv[i + 1]) {
      args.dbPath = argv[++i];
    } else if (a === '--queue-file' && argv[i + 1]) {
      args.queueFile = path.resolve(argv[++i]);
    } else if (a === '--limit' && argv[i + 1]) {
      args.limit = Math.max(10, Number(argv[++i]) || 2500);
    } else if (a === '--max-db-mb' && argv[i + 1]) {
      args.maxDbMb = Math.max(10, Number(argv[++i]) || 500);
    } else if (a === '--max-per-series' && argv[i + 1]) {
      args.maxPerSubSeries = Math.max(1, Number(argv[++i]) || 8);
    } else if (a === '--per-seed' && argv[i + 1]) {
      args.perSeed = Math.max(1, Math.min(50, Number(argv[++i]) || 8));
    } else if (a === '--eda-pages' && argv[i + 1]) {
      args.edaPages = Math.max(1, Math.min(30, Number(argv[++i]) || 10));
    } else if (a === '--eda-page-size' && argv[i + 1]) {
      args.edaPageSize = Math.max(10, Math.min(100, Number(argv[++i]) || 100));
    } else if (a === '--concurrency' && argv[i + 1]) {
      args.concurrency = Math.max(1, Math.min(5, Number(argv[++i]) || 3));
    } else if (a === '--delay-ms' && argv[i + 1]) {
      args.delayMs = Math.max(50, Number(argv[++i]) || 180);
    }
  }
  if (!args.limit) {
    args.limit = args.deepEda ? 120000 : args.priorityOnly ? 600 : 2500;
  }
  if (!args.maxPerSubSeries) {
    args.maxPerSubSeries = args.deepEda ? 8 : 5;
  }
  return args;
}

/** 严格过滤掉社区伪编号与嘉立创SMT客供料（C9900xxxxxx / 超过9位） */
function isRealLcscCandidate(rawCode, partClass = '') {
  const id = officialMod.normalizeLcscId(rawCode);
  if (!id) return null;
  if (!/^C\d{1,9}$/.test(id)) return null;
  if (/^C99\d{7,}$/.test(id)) return null;
  if (String(partClass || '').includes('客供')) return null;
  return id;
}

function resolveLcedaCli() {
  const winDefault = 'C:\\Program Files\\lceda-pro\\lceda-pro.exe';
  if (process.platform === 'win32' && fs.existsSync(winDefault)) return winDefault;
  return 'lceda-pro';
}

function getAliveEdaSession() {
  const cli = resolveLcedaCli();
  const sessRaw = execFileSync(cli, ['session', 'list'], { encoding: 'utf8', timeout: 10_000 });
  const sessJson = JSON.parse(sessRaw.trim());
  const alive = Array.isArray(sessJson.value) ? sessJson.value.find((s) => s.status === 'alive') : null;
  if (!alive?.sessionId) return null;
  // 获取系统库 UUID
  const uuidRaw = execFileSync(
    cli,
    [
      'invoke',
      '--session',
      alive.sessionId,
      '--timeout',
      '15000',
      '--code',
      'return await eda.lib_LibrariesList.getSystemLibraryUuid();',
    ],
    { encoding: 'utf8', timeout: 20_000 },
  );
  const uuidJson = JSON.parse(uuidRaw.trim());
  return {
    cli,
    sessionId: alive.sessionId,
    sysUuid: typeof uuidJson.value === 'string' && uuidJson.value ? uuidJson.value : undefined,
  };
}

/**
 * 异步批量调用本机 JLCEDA Pro：在客户端 render 内以 Promise.all 并发执行一组 { kw, page } 任务（每次 5 个，实测 ~8s/500 条）。
 * 返回每个任务的真实返回条数，以便对不足半页的词提前终止后续翻页。
 */
async function runEdaTasksAsync(edaCtx, tasks, { pageSize = 100 } = {}) {
  const code = `
    const { tasks, sysUuid, pageSize } = __CLI__.args;
    const settled = await Promise.all(
      tasks.map(async (t) => {
        try {
          const r = await eda.lib_Device.search(t.kw, sysUuid || undefined, undefined, undefined, pageSize, t.page);
          const arr = Array.isArray(r) ? r : [];
          const items = [];
          for (const x of arr) {
            const id = x.otherProperty?.['Supplier Part'] || x.supplierId;
            if (!id) continue;
            items.push({
              id: String(id),
              cls: String(x.otherProperty?.['JLCPCB Part Class'] || ''),
              fp: String(x.footprint?.name || x.footprintName || ''),
            });
          }
          return { kw: t.kw, page: t.page, bucket: t.bucket, rawLen: arr.length, items };
        } catch {
          return { kw: t.kw, page: t.page, bucket: t.bucket, rawLen: 0, items: [] };
        }
      }),
    );
    return settled;
  `;
  const timeoutMs = 65_000;
  const { stdout } = await execFileAsync(
    edaCtx.cli,
    [
      'invoke',
      '--session',
      edaCtx.sessionId,
      '--timeout',
      String(timeoutMs),
      '--args',
      JSON.stringify({ tasks, sysUuid: edaCtx.sysUuid ?? '', pageSize }),
      '--code',
      code,
    ],
    { encoding: 'utf8', timeout: timeoutMs + 10_000, maxBuffer: 64 * 1024 * 1024 },
  );
  const parsed = JSON.parse(stdout.trim());
  return Array.isArray(parsed.value) ? parsed.value : [];
}

function getDbFileBytes(dbPath) {
  try {
    return fs.statSync(dbPath).size;
  } catch {
    return 0;
  }
}

function getDbTotalBytes(dbPath) {
  let total = 0;
  for (const suffix of ['', '-wal', '-shm']) {
    try {
      total += fs.statSync(`${dbPath}${suffix}`).size;
    } catch {
      // ignore
    }
  }
  return total;
}

function packSingleFileDb(dbPath, maxDbMb) {
  const db = new DatabaseSync(dbPath);
  try {
    db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
    db.exec('PRAGMA journal_mode = DELETE;');
    db.exec('VACUUM;');
  } finally {
    db.close();
  }
  const finalBytes = fs.statSync(dbPath).size;
  const finalMb = finalBytes / (1024 * 1024);
  console.log(
    `单文件打包完成: ${dbPath} -> ${finalMb.toFixed(2)} MB (上限 ${maxDbMb} MB, ${finalMb <= maxDbMb ? 'PASS' : 'EXCEEDED'})`,
  );
  return finalBytes;
}

/** 按桶做 Round-Robin 交错排序，Priority 0 置顶，其余 12 大工程域轮转均衡覆盖 */
function buildInterleavedQueue(bucketMap, metaMap) {
  const ordered = [];
  const seen = new Set();

  const pushId = (id) => {
    if (seen.has(id)) return;
    seen.add(id);
    ordered.push([id, metaMap.get(id)]);
  };

  // Priority 0 优先（基础库 + 音频/SDR 晶振 + 薄弱品类）
  for (const prioName of ['priority_basic_preferred', 'priority_gaps']) {
    const list = bucketMap.get(prioName) ?? [];
    for (const id of list) pushId(id);
  }

  // 其余各工程域 Round-Robin 轮转（每轮每域取 4 颗，确保 100MB/250MB/460MB 都高度均衡）
  const domainNames = Array.from(bucketMap.keys()).filter(
    (k) => k !== 'priority_basic_preferred' && k !== 'priority_gaps',
  );
  const cursors = new Map(domainNames.map((k) => [k, 0]));
  let progressed = true;
  while (progressed) {
    progressed = false;
    for (const name of domainNames) {
      const list = bucketMap.get(name) ?? [];
      let cur = cursors.get(name) ?? 0;
      let taken = 0;
      while (cur < list.length && taken < 4) {
        const id = list[cur++];
        if (!seen.has(id)) {
          pushId(id);
          taken += 1;
          progressed = true;
        }
      }
      cursors.set(name, cur);
    }
  }
  return ordered;
}

function loadExistingSeriesCounts(dbPath) {
  const counts = new Map();
  try {
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const tbls = new Set(
        db
          .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('parts','lcsc_parts')")
          .all()
          .map((r) => String(r.name)),
      );
      const partsTable = tbls.has('parts') ? 'parts' : tbls.has('lcsc_parts') ? 'lcsc_parts' : '';
      if (!partsTable) return counts;
      const rows = db
        .prepare(`SELECT series_id, COUNT(*) AS c FROM ${partsTable} WHERE series_id <> '' GROUP BY series_id`)
        .all();
      for (const r of rows) {
        counts.set(String(r.series_id), Number(r.c ?? 0));
      }
    } finally {
      db.close();
    }
  } catch {
    // fresh DB
  }
  return counts;
}

const args = parseArgs(process.argv);
const store = new catalogMod.LcscCatalogStore(args.dbPath ? { dbPath: path.resolve(args.dbPath) } : {});
const resolvedDbPath = store.dbPath;
const softByteLimit = Math.floor(args.maxDbMb * 0.92 * 1024 * 1024);

let closed = false;
const closeStore = () => {
  if (!closed) {
    closed = true;
    store.close();
  }
};

let stopRequested = false;
const handleSignal = (sig) => {
  if (stopRequested) {
    console.log(`\n[signal] 再次收到 ${sig}，强制退出。`);
    closeStore();
    process.exit(130);
  }
  stopRequested = true;
  console.log(`\n[signal] 收到 ${sig}，正在安全收尾当前在途请求并落盘...`);
};
process.on('SIGINT', () => handleSignal('SIGINT'));
process.on('SIGTERM', () => handleSignal('SIGTERM'));

try {
  if (args.mode === 'stats') {
    const bytes = getDbTotalBytes(resolvedDbPath);
    const s = store.getStats();
    console.log('Catalog DB stats:', {
      ...s,
      sizeMb: Number((bytes / (1024 * 1024)).toFixed(2)),
      kbPerPart: s.totalParts > 0 ? Number((bytes / 1024 / s.totalParts).toFixed(2)) : 0,
    });
    closeStore();
    process.exit(0);
  }

  if (args.mode === 'compact') {
    const beforeMb = (getDbTotalBytes(resolvedDbPath) / (1024 * 1024)).toFixed(2);
    const res = store.rebuildCompactFts({ purgeCustomerSmt: true });
    console.log(`[compact-fts] 清理客供伪料=${res.purgedJunk}, 重建单料FTS=${res.partsRebuilt}, 重建系列FTS=${res.seriesRebuilt} (压缩前 ${beforeMb} MB)`);
    closeStore();
    packSingleFileDb(resolvedDbPath, args.maxDbMb);
    process.exit(0);
  }

  if (args.mode === 'pack') {
    if (args.compactFts) {
      const res = store.rebuildCompactFts({ purgeCustomerSmt: true });
      console.log('[compact-fts]', res);
    }
    closeStore();
    packSingleFileDb(resolvedDbPath, args.maxDbMb);
    process.exit(0);
  }

  if (args.mode === 'import') {
    const filePath = path.resolve(args.importFile);
    const lines = fs.readFileSync(filePath, 'utf8').trim().split(/\r?\n/).filter(Boolean);
    let ok = 0;
    let skipped = 0;
    for (const line of lines) {
      if (ok > 0 && ok % 100 === 0 && getDbTotalBytes(resolvedDbPath) >= softByteLimit) {
        console.log(`已触及容量安全线（${(softByteLimit / 1024 / 1024).toFixed(0)} MB），停止继续导入。`);
        break;
      }
      try {
        const rec = JSON.parse(line);
        if (!rec.lcscId || !rec.catalogCode || !isRealLcscCandidate(rec.lcscId)) {
          skipped += 1;
          continue;
        }
        store.upsertOfficialPart(
          {
            lcscId: rec.lcscId,
            itemId: Number(rec.itemId ?? 0),
            catalogCode: rec.catalogCode,
            catalogName: rec.catalogName ?? '',
            catalogNameEn: rec.catalogNameEn ?? '',
            productModel: rec.productModel ?? '',
            productName: rec.productName ?? rec.productModel ?? '',
            package: rec.package ?? '',
            description: rec.description ?? '',
            featureBullets: Array.isArray(rec.featureBullets) ? rec.featureBullets : [],
            stock: Number(rec.stock ?? 0),
            brand: rec.brand ?? '',
            attrs: Array.isArray(rec.attrs) ? rec.attrs : [],
            datasheetUrl: rec.datasheetUrl ?? '',
            fetchedAt: Number(rec.fetchedAt ?? Date.now()),
          },
          { library_type: rec.library_type ?? 'unknown', source: 'jsonl_import' },
        );
        ok += 1;
      } catch {
        skipped += 1;
      }
    }
    console.log(`导入完成: ok=${ok}, skipped=${skipped}`, store.getStats());
    closeStore();
    if (args.pack) packSingleFileDb(resolvedDbPath, args.maxDbMb);
    process.exit(0);
  }

  if (args.mode === 'harvest') {
    console.log(
      `[harvest] 目标库=${resolvedDbPath} | 模式=${args.deepEda ? 'DEEP-EDA(流式并行)' : args.priorityOnly ? 'PRIORITY' : 'STANDARD'} | 上限=${args.limit}颗 | 容量硬限=${args.maxDbMb}MB (停机线=${Math.round(softByteLimit / 1024 / 1024)}MB) | 单子型号配额=${args.maxPerSubSeries}`,
    );

    if (args.compactFts) {
      const res = store.rebuildCompactFts({ purgeCustomerSmt: true });
      console.log(`[compact-fts] 预压缩完成:`, res);
    }

    const priorityQueue = [];
    const normalQueue = [];
    const allDiscovered = [];
    const seenDiscovered = new Set();
    let rejectedPseudo = 0;
    let alreadyFresh = 0;
    let producerDone = false;

    const stats = {
      ok: 0,
      skippedQuota: 0,
      skippedJunk: 0,
      skippedZeroStockRC: 0,
      waf: 0,
      rateLimited: 0,
      fail: 0,
      stoppedBySize: false,
      stoppedByRateLimit: false,
      stoppedBySignal: false,
    };
    let processed = 0;
    let claimed = 0;
    let consecutiveBlocked = 0;
    let consecutiveFails = 0;
    const shouldStopAll = () =>
      stopRequested ||
      stats.stoppedBySize ||
      stats.stoppedByRateLimit ||
      (!args.discoverOnly && claimed >= args.limit);

    const enqueueCandidate = (isPriority, rawCode, meta, rawClass = '') => {
      const id = isRealLcscCandidate(rawCode, rawClass);
      if (!id) {
        if (rawCode) rejectedPseudo += 1;
        return;
      }
      if (seenDiscovered.has(id)) return;
      seenDiscovered.add(id);
      allDiscovered.push([id, meta]);
      if (store.hasFreshPart(id)) {
        alreadyFresh += 1;
        return;
      }
      if (isPriority) {
        priorityQueue.push([id, meta]);
      } else {
        normalQueue.push([id, meta]);
      }
    };

    const saveQueueCache = () => {
      try {
        fs.mkdirSync(path.dirname(args.queueFile), { recursive: true });
        fs.writeFileSync(
          args.queueFile,
          JSON.stringify({
            createdAt: new Date().toISOString(),
            total: allDiscovered.length,
            rejectedPseudo,
            items: allDiscovered,
          }),
        );
      } catch {
        // ignore cache write error
      }
    };

    const fetchJlc = async (url) => {
      try {
        const r = await fetch(url, { signal: AbortSignal.timeout(12_000) });
        if (!r.ok) return [];
        const j = await r.json();
        return Array.isArray(j.components) ? j.components : [];
      } catch {
        return [];
      }
    };

    const ingestEdaSettled = (settled, isPriority, exhaustedKw, pageSize) => {
      let totalNew = 0;
      for (const res of settled) {
        const beforeKw = seenDiscovered.size;
        for (const it of res.items) {
          const cls = String(it.cls || '').toLowerCase();
          enqueueCandidate(
            isPriority,
            it.id,
            {
              library_type:
                cls.includes('basic') || cls.includes('基础')
                  ? 'basic'
                  : cls.includes('prefer') || cls.includes('优选')
                    ? 'preferred'
                    : 'extended',
              package: String(it.fp || ''),
            },
            it.cls,
          );
        }
        const addedKw = seenDiscovered.size - beforeKw;
        totalNew += addedKw;
        // 枯竭判定：返回不足半页，或该页新增唯一真料不足 5 颗（说明后页全是重复/客供伪料），提前终止该词后续翻页
        if (res.rawLen < Math.max(10, Math.floor(pageSize * 0.5)) || (res.page >= 2 && addedKw < 5)) {
          exhaustedKw.add(res.kw);
        }
      }
      return totalNew;
    };

    const runProducer = async () => {
      try {
        if (args.reuseQueue && fs.existsSync(args.queueFile)) {
          const saved = JSON.parse(fs.readFileSync(args.queueFile, 'utf8'));
          const items = Array.isArray(saved.items) ? saved.items : [];
          for (const [id, meta] of items) {
            enqueueCandidate(false, id, meta ?? { library_type: 'unknown', package: '' });
          }
          console.log(
            `[discover] 复用缓存发现队列 ${args.queueFile}: 共 ${items.length} 颗（已落库跳过 ${alreadyFresh}，待采 ${normalQueue.length}）`,
          );
          return;
        }

        let edaCtx = null;
        if (args.useEda) {
          try {
            edaCtx = getAliveEdaSession();
            if (edaCtx) {
              console.log(
                `[eda-discover] 已连接在线会话 ${edaCtx.sessionId} (sysUuid=${edaCtx.sysUuid ?? 'default'})，启动流式并行发现`,
              );
            }
          } catch (e) {
            console.log('[eda-discover] JLCEDA Pro 客户端未就绪:', e.message);
          }
        }

        const exhaustedPrio = new Set();

        // Phase P0: 音频/SDR 晶振（49.152MHz 等）与薄弱品类，3 词一组并行首发（--skip-p0 可直接切入 11 域深翻页）
        if (edaCtx && !args.skipP0 && !shouldStopAll()) {
          const p0Size = args.deepEda ? Math.min(80, args.edaPageSize) : 30;
          console.log(
            `[eda-discover] P0 优先发射 ${PRIORITY_GAP_SEEDS.length} 个音频/SDR晶振与薄弱词 (3并发×${p0Size}条)...`,
          );
          for (let i = 0; i < PRIORITY_GAP_SEEDS.length && !shouldStopAll(); i += 3) {
            const tasks = PRIORITY_GAP_SEEDS.slice(i, i + 3).map((kw) => ({
              kw,
              page: 1,
              bucket: 'priority_gaps',
            }));
            try {
              const settled = await runEdaTasksAsync(edaCtx, tasks, { pageSize: p0Size });
              ingestEdaSettled(settled, true, exhaustedPrio, p0Size);
            } catch (e) {
              console.log(`[eda-discover] P0 批次 ${i} 跳过:`, e.message.split('\n')[0]);
            }
          }
          saveQueueCache();
          console.log(
            `[eda-discover] P0 第1页完成: 累计发现=${seenDiscovered.size} (待采=${priorityQueue.length + normalQueue.length}, 已滤伪料=${rejectedPseudo})`,
          );
        }

        if (args.priorityOnly || shouldStopAll()) {
          saveQueueCache();
          return;
        }

        // Phase P1: jlcsearch 基础库/优选库标签 + 经典系列前缀快扫
        for (const url of [
          'https://jlcsearch.tscircuit.com/api/search?is_basic=1&limit=500',
          'https://jlcsearch.tscircuit.com/api/search?is_preferred=1&limit=500',
        ]) {
          if (shouldStopAll()) break;
          const comps = await fetchJlc(url);
          for (const c of comps) {
            enqueueCandidate(true, `C${c.lcsc}`, {
              library_type: c.is_basic ? 'basic' : c.is_preferred ? 'preferred' : 'extended',
              package: typeof c.package === 'string' ? c.package : '',
            });
          }
        }

        const missedSeeds = [];
        const jlcSeeds = args.passivesOnly
          ? [...PASSIVE_MATRIX_SEEDS]
          : [...ACTIVE_SERIES_SEEDS, ...PASSIVE_MATRIX_SEEDS];
        let seedIdx = 0;
        const jlcWorker = async () => {
          while (seedIdx < jlcSeeds.length && !shouldStopAll()) {
            const kw = jlcSeeds[seedIdx++];
            const comps = await fetchJlc(
              `https://jlcsearch.tscircuit.com/api/search?q=${encodeURIComponent(kw)}&limit=${Math.max(12, args.perSeed * 2)}`,
            );
            if (comps.length < 3) missedSeeds.push(kw);
            const seenMfr = new Set();
            const sorted = comps.sort((a, b) => Number(b.stock ?? 0) - Number(a.stock ?? 0));
            let taken = 0;
            for (const c of sorted) {
              if (taken >= args.perSeed) break;
              const mfrKey = String(c.mfr ?? '').toUpperCase().slice(0, 12);
              if (mfrKey && seenMfr.has(mfrKey) && comps.length > args.perSeed) continue;
              if (mfrKey) seenMfr.add(mfrKey);
              enqueueCandidate(false, `C${c.lcsc}`, {
                library_type: c.is_basic ? 'basic' : c.is_preferred ? 'preferred' : 'extended',
                package: typeof c.package === 'string' ? c.package : '',
              });
              taken += 1;
            }
          }
        };
        await Promise.all(Array.from({ length: 4 }, () => jlcWorker()));
        console.log(
          `[discover] P1 jlcsearch 完成: 累计发现=${seenDiscovered.size} (漏网系列=${missedSeeds.length})`,
        );

        // Phase P1.5: 漏网系列用 EDA 补捞（5 并发）
        if (edaCtx && missedSeeds.length > 0 && !shouldStopAll()) {
          const exhaustedMissed = new Set();
          for (let i = 0; i < missedSeeds.length && !shouldStopAll(); i += 5) {
            const tasks = missedSeeds.slice(i, i + 5).map((kw) => ({
              kw,
              page: 1,
              bucket: 'classic_series',
            }));
            try {
              const settled = await runEdaTasksAsync(edaCtx, tasks, { pageSize: 25 });
              ingestEdaSettled(settled, false, exhaustedMissed, 25);
            } catch {
              // skip
            }
          }
        }

        // Phase P2 (--deep-eda): 按页深度 BFS（先扫全 11 域第 1 页 -> 第 2 页 -> ... -> 第 N 页），保证各域全程高度均衡！
        if (edaCtx && args.deepEda && !shouldStopAll()) {
          const bucketEntries = Object.entries(DEEP_EDA_BUCKETS);
          const maxKwLen = Math.max(...bucketEntries.map(([, list]) => list.length));
          // 把 11 个工程域的词横向交错排成一列，每取 5 个就同时覆盖 5 个不同硬件领域！
          const interleavedDomainKws = [];
          for (let idx = 0; idx < maxKwLen; idx += 1) {
            for (const [bucketName, list] of bucketEntries) {
              if (idx < list.length) interleavedDomainKws.push({ kw: list[idx], bucket: bucketName });
            }
          }

          const exhaustedDomain = new Set();
          for (let page = 1; page <= args.edaPages && !shouldStopAll(); page += 1) {
            const pageTasks = interleavedDomainKws
              .filter((x) => !exhaustedDomain.has(x.kw))
              .map((x) => ({ kw: x.kw, page, bucket: x.bucket }));
            if (pageTasks.length === 0) {
              console.log(`[eda-discover] P2 第 ${page} 层所有词已枯竭，提前结束发现！`);
              break;
            }

            console.log(
              `[eda-discover] P2 深翻页第 ${page}/${args.edaPages} 层开始: ${pageTasks.length} 个跨域词 × ${args.edaPageSize} 条 (每批2并发防超时)...`,
            );
            const before = seenDiscovered.size;
            let batchCount = 0;
            for (let i = 0; i < pageTasks.length && !shouldStopAll(); i += 2) {
              const batch = pageTasks.slice(i, i + 2);
              try {
                const settled = await runEdaTasksAsync(edaCtx, batch, { pageSize: args.edaPageSize });
                ingestEdaSettled(settled, false, exhaustedDomain, args.edaPageSize);
              } catch (e) {
                console.log(`[eda-discover] P2 第${page}层 批次${i} 跳过:`, e.message.split('\n')[0]);
              }
              batchCount += 1;
              if (batchCount % 25 === 0) saveQueueCache();
            }
            saveQueueCache();
            const addedThisLayer = seenDiscovered.size - before;
            console.log(
              `[eda-discover] P2 第 ${page} 层完成: +${addedThisLayer} 新候选 (累计=${seenDiscovered.size}, 待采=${priorityQueue.length + normalQueue.length}, 已耗尽词=${exhaustedDomain.size}/${interleavedDomainKws.length}, 已滤伪料=${rejectedPseudo})`,
            );

            // 整层新增 < 250 颗说明全库有效新料已基本见底，立刻收口排空队列并封包
            if (page >= 2 && addedThisLayer < 250) {
              console.log(
                `[eda-discover] 第 ${page} 层新增仅 ${addedThisLayer} 颗 (<250)，判定立创有效新料已见底，自动停止翻页！`,
              );
              break;
            }

            // 在第 2 层顺手把 Priority 0 晶振/薄弱词的第 2 页也拉进队列
            if (page === 1 && args.edaPages >= 2 && !shouldStopAll()) {
              const p0Page2 = PRIORITY_GAP_SEEDS.filter((kw) => !exhaustedPrio.has(kw)).map((kw) => ({
                kw,
                page: 2,
                bucket: 'priority_gaps',
              }));
              for (let i = 0; i < p0Page2.length && !shouldStopAll(); i += 2) {
                try {
                  const settled = await runEdaTasksAsync(edaCtx, p0Page2.slice(i, i + 2), {
                    pageSize: Math.min(80, args.edaPageSize),
                  });
                  ingestEdaSettled(settled, true, exhaustedPrio, Math.min(80, args.edaPageSize));
                } catch {
                  // skip
                }
              }
              saveQueueCache();
            }
          }
        }

        saveQueueCache();
        console.log(
          `[discover] 发现全部结束: 总计 ${allDiscovered.length} 颗（已落库跳过 ${alreadyFresh}，过滤伪料 ${rejectedPseudo}），缓存已写入 ${args.queueFile}`,
        );
      } finally {
        producerDone = true;
      }
    };

    if (args.discoverOnly) {
      await runProducer();
      closeStore();
      process.exit(0);
    }

    const subSeriesCounts = loadExistingSeriesCounts(resolvedDbPath);
    const t0 = Date.now();

    const popNext = () => {
      if (claimed >= args.limit) return null;
      const item = priorityQueue.length > 0 ? priorityQueue.shift() : normalQueue.shift();
      if (!item) return null;
      claimed += 1;
      return item;
    };

    const worker = async () => {
      while (!stats.stoppedBySize && !stats.stoppedByRateLimit && !stopRequested) {
        const next = popNext();
        if (!next) {
          if (producerDone || claimed >= args.limit) break;
          await new Promise((r) => setTimeout(r, 300));
          continue;
        }
        const [lcscId, meta] = next;

        // 每 500 颗做一次轻量 WAL checkpoint，防止多小时运行 WAL 膨胀
        if (processed > 0 && processed % 500 === 0) {
          try {
            store.checkpointPassive();
          } catch {
            // ignore
          }
        }

        // 每 50 颗检查一次容量安全停机线（若触发则先 checkpoint 再复核主文件体积，防误判）
        if (processed > 0 && processed % 50 === 0) {
          const curBytes = getDbTotalBytes(resolvedDbPath);
          if (curBytes >= softByteLimit) {
            try {
              store.checkpointPassive();
            } catch {
              // ignore
            }
            const mainBytes = getDbFileBytes(resolvedDbPath);
            if (mainBytes >= softByteLimit || getDbTotalBytes(resolvedDbPath) >= softByteLimit * 1.03) {
              stats.stoppedBySize = true;
              console.log(
                `[limit] DB 体积 main=${(mainBytes / 1024 / 1024).toFixed(1)}MB total=${(getDbTotalBytes(resolvedDbPath) / 1024 / 1024).toFixed(1)}MB >= 安全停机线 ${(softByteLimit / 1024 / 1024).toFixed(0)}MB，自动停止采集！`,
              );
              break;
            }
          }
        }

        const cachedItemId = store.getCachedItemId(lcscId) ?? undefined;
        const { part, wafBlocked, rateLimited, error } = await officialMod.fetchOfficialPartWithDiag(lcscId, {
          itemId: cachedItemId,
          timeoutMs: 12_000,
          maxAttempts: 2,
          skipEasyedaFallback: true,
        });
        processed += 1;

        if (rateLimited || wafBlocked) {
          if (rateLimited) stats.rateLimited += 1;
          if (wafBlocked) stats.waf += 1;
          consecutiveBlocked += 1;
          consecutiveFails += 1;
          if (consecutiveBlocked >= 5) {
            stats.stoppedByRateLimit = true;
            console.log(
              `[circuit-breaker] 连续 ${consecutiveBlocked} 次命中限流/WAF (${error ?? '403/405'})，立刻熔断停机并保留断点！请冷却后再用 --reuse-queue 低速续采。`,
            );
            break;
          }
        } else if (part && part.catalogCode) {
          consecutiveBlocked = 0;
          consecutiveFails = 0;
          // 跳过客供伪料（01171609）及既无参数又无简介的空壳
          if (
            part.catalogCode === '01171609' ||
            (part.attrs.length === 0 && !part.description)
          ) {
            stats.skippedJunk += 1;
            await new Promise((r) => setTimeout(r, args.delayMs));
            continue;
          }

          // 大宗贴片阻容（0101* / 0102*）跳过零库存冷门料，把 500MB 宝贵空间留给现货；电感/IC/晶振即使暂缺货也保留以激活注意力
          if (
            (part.catalogCode.startsWith('0101') || part.catalogCode.startsWith('0102')) &&
            Number(part.stock ?? 0) <= 0
          ) {
            stats.skippedZeroStockRC += 1;
            await new Promise((r) => setTimeout(r, args.delayMs));
            continue;
          }

          const sm = parserMod.extractSeriesMetadata(part.catalogCode, part.productModel, part.attrs);
          if (!sm.isPassive && sm.seriesId) {
            const cnt = subSeriesCounts.get(sm.seriesId) ?? 0;
            if (cnt >= args.maxPerSubSeries) {
              stats.skippedQuota += 1;
              await new Promise((r) => setTimeout(r, args.delayMs));
              continue;
            }
            subSeriesCounts.set(sm.seriesId, cnt + 1);
          }

          store.upsertOfficialPart(part, {
            library_type: meta?.library_type ?? 'unknown',
            package: meta?.package ?? '',
            source: args.deepEda ? 'deep_eda_harvest' : 'broad_harvest',
          });
          stats.ok += 1;
        } else {
          stats.fail += 1;
          const isNotFound = typeof error === 'string' && error.includes('无对应商品 ID');
          if (!isNotFound) {
            consecutiveFails += 1;
            if (consecutiveFails >= 25) {
              stats.stoppedByRateLimit = true;
              console.log(
                `[circuit-breaker] 连续 ${consecutiveFails} 次网络/接口异常（末次: ${error ?? 'unknown'}），立刻熔断停机保护 IP 并自动封包！`,
              );
              break;
            }
          }
        }

        if (processed % 100 === 0) {
          const elapsedSec = (Date.now() - t0) / 1000;
          const rate = processed / Math.max(1, elapsedSec);
          const curBytes = getDbTotalBytes(resolvedDbPath);
          const curMb = (curBytes / (1024 * 1024)).toFixed(2);
          const pending = priorityQueue.length + normalQueue.length;
          console.log(
            `[progress] 已处理=${processed} (待采=${pending}, ${producerDone ? '发现完' : '发现中'}) | ok=${stats.ok} quota=${stats.skippedQuota} junk=${stats.skippedJunk} zeroRC=${stats.skippedZeroStockRC} waf=${stats.waf} fail=${stats.fail} | ${curMb} MB | ${rate.toFixed(2)}/s`,
          );
        }
        await new Promise((r) => setTimeout(r, args.delayMs));
      }
    };

    // 生产者与 HTTP 采集消费者全异步并发！
    await Promise.all([
      runProducer(),
      ...Array.from({ length: args.concurrency }, () => worker()),
    ]);
    if (stopRequested) stats.stoppedBySignal = true;

    const elapsed = ((Date.now() - t0) / 1000).toFixed(1);
    const finalStats = store.getStats();
    const curBytes = getDbTotalBytes(resolvedDbPath);
    const curMb = (curBytes / (1024 * 1024)).toFixed(2);
    console.log(`[done] 耗时 ${elapsed}s | 本轮结果:`, stats, '| 当前库:', {
      ...finalStats,
      sizeMb: Number(curMb),
      kbPerPart: finalStats.totalParts > 0 ? Number((curBytes / 1024 / finalStats.totalParts).toFixed(2)) : 0,
    });

    closeStore();
    if (args.pack) {
      packSingleFileDb(resolvedDbPath, args.maxDbMb);
    }
  }
} finally {
  closeStore();
}
