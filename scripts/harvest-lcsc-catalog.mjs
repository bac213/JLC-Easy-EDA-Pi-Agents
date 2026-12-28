#!/usr/bin/env bun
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
 *   bun scripts/harvest-lcsc-catalog.mjs --compact-fts --pack
 *   bun scripts/harvest-lcsc-catalog.mjs --harvest --use-eda --priority-only --limit 400 --pack
 *   bun scripts/harvest-lcsc-catalog.mjs --harvest --deep-eda --eda-pages 10 --max-db-mb 500 --limit 100000 --pack
 *   bun scripts/harvest-lcsc-catalog.mjs --harvest --reuse-queue --max-db-mb 500 --limit 100000 --pack
 *   bun scripts/harvest-lcsc-catalog.mjs --import tmp/lcsc-harvest/parts.jsonl
 *   bun scripts/harvest-lcsc-catalog.mjs --pack --db release/lcsc-catalog.db
 *   bun scripts/harvest-lcsc-catalog.mjs --stats
 */

import fs from 'node:fs';
import path from 'node:path';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { Database } from 'bun:sqlite';

class DatabaseSync {
  constructor(location, opts = {}) {
    this.readonly = Boolean(opts.readOnly ?? opts.readonly);
    this.raw = new Database(location, this.readonly ? { readonly: true } : { create: true });
    this.closed = false;
  }
  exec(sql) {
    this.raw.exec(sql);
  }
  prepare(sql) {
    const stmt = this.raw.prepare(sql);
    return {
      all: (...params) => stmt.all(...params),
      get: (...params) => {
        const row = stmt.get(...params);
        return row === null ? undefined : row;
      },
      run: (...params) => stmt.run(...params),
    };
  }
  close() {
    if (this.closed) return;
    this.closed = true;
    if (!this.readonly) {
      try {
        this.raw.exec('PRAGMA wal_checkpoint(TRUNCATE)');
      } catch {
        // Ignore on locked or read-only databases.
      }
    }
    this.raw.close(true);
  }
}

const execFileAsync = promisify(execFile);

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');

const catalogMod = await import(`file:///${repoRoot.replace(/\\/g, '/')}/packages/agent-daemon/dist/tools/lcscCatalogStore.js`);
const officialMod = await import(`file:///${repoRoot.replace(/\\/g, '/')}/packages/agent-daemon/dist/tools/lcscOfficial.js`);
const parserMod = await import(`file:///${repoRoot.replace(/\\/g, '/')}/packages/agent-daemon/dist/tools/lcscParamParser.js`);

// ============================================================================
// Priority 0：音频/SDR/射频全频点晶振与 TCXO + 极薄核心域（传感器/ADC-DAC/74逻辑/电机/无线）
// ============================================================================
const PRIORITY_GAP_SEEDS = [
  // 极薄域 1：传感器全品类（当前仅 56 颗，最高优先级补齐！）
  '温湿度传感器 SHT', 'SHT40', 'SHT30', 'AHT20', '温度传感器 I2C', 'TMP117', 'TMP102', 'DS18B20', 'MAX31865', 'MAX31855',
  '六轴陀螺仪 IMU', 'ICM42688', 'BMI270', 'BMI088', 'LSM6DSO', 'MPU6050', 'QMI8658', '三轴加速度计 ADXL', 'LIS3DH',
  '磁力计 地磁传感器', 'QMC5883', 'MMC5603', 'LIS3MDL', 'BMM150',
  '气压传感器 BMP', 'BMP280', 'BMP388', 'BME280', 'BME680', 'SPL06', 'MS5611', '压力传感器',
  '磁编码器 AS5600', 'AS5047', 'MT6701', '霍尔传感器', 'DRV5055', 'TMAG5170',
  '光照传感器 BH1750', 'VEML7700', 'OPT3001', 'ToF 测距传感器 VL53L', 'APDS9960',
  '电流传感器 ACS712', 'TMCS1100', 'INA226', 'INA228', 'INA219', 'INA240',
  'MEMS 麦克风 I2S', 'INMP441', 'ICS-43434', '气体传感器 SGP40', 'SCD40', '红外测温 MLX90614', '称重传感器 HX711', 'CS1237',
  // 极薄域 2：高精度/高速 ADC & DAC & 基准源（当前仅 85 颗）
  '24位 ADC', 'ADS1256', 'ADS1220', 'ADS124S08', 'ADS1299', 'AD7124', 'AD7190', 'AD7606', 'ADS1115', 'ADS8688',
  '高速 ADC AD9226', 'AD9280', 'AD9238', 'MS9280', 'DAC8562', 'DAC80501', 'AD5689', 'AD9708', 'AD9767', 'MCP4725', 'MCP4728',
  '数字电位器', '电压基准源 REF50', 'REF3033', 'ADR4525', 'LM4040',
  // 极薄域 3：74 逻辑门 / 缓冲驱动 / 触发器 / 电平转换（当前仅 130 颗）
  'SN74LVC1G', 'SN74LVC2G', 'SN74AUP1G', 'SN74HC', 'SN74HCT', 'SN74AHC', 'SN74AVC', 'SN74AXC',
  '74HC595', '74HC165', '74HC138', '74HC245', '74HC14', '74LVC245', 'NC7SZ', 'CD4051', 'CD74HC4067',
  'TXS0104', 'TXS0108', 'TXB0104', 'TXU0104', 'PCA9306', '电平转换芯片',
  // 极薄域 4：电机驱动 / 栅极驱动 / 显示驱动 / 继电器（当前仅 175 颗）
  'TMC2209', 'TMC2208', 'TMC5160', 'DRV8825', 'DRV8833', 'DRV8871', 'DRV8874', 'TB6612', 'AT8236', 'DRV8316', 'DRV8323', 'MP6540',
  'FD6288', 'EG2133', 'IR2104', 'IR2110', 'UCC27524', 'UCC21520', 'NSI6602', '隔离栅极驱动',
  'ST7789', 'ILI9341', 'SSD1306', 'LT8912', 'GT911', 'PCA9685', 'IS31FL', 'PT4115', 'TPS61165',
  '信号继电器 5V', '功率继电器 5V', '功率继电器 12V', '光耦继电器 AQY210', '固态继电器',
  // 极薄域 5：主流 & 新世代 MCU / FPGA / 无线模组
  'MSPM0G', 'MSPM0L', 'STM32G4', 'STM32H7', 'STM32H5', 'STM32U5', 'STM32F4', 'STM32F1', 'STM32G0', 'STM32WB',
  'ESP32-S3', 'ESP32-C3', 'ESP32-C6', 'ESP32-P4', 'RP2040', 'RP2350', 'NRF52840', 'NRF52832',
  'GD32F4', 'GD32F3', 'CH32V003', 'CH32V203', 'CH32V307', 'CH582', 'AT32F435', 'PY32F002', 'STC8H', 'STC32G',
  'GW1N', 'GW2A', 'XC7A', 'EP4CE', 'ICE40', 'ECP5',
  'SX1262', 'SX1268', 'LLCC68', 'DW3000', 'CC1101', 'ATGM336H', 'GNSS 定位模块', 'BLE 蓝牙模块', 'WiFi 模组', '4G Cat1 模组',
  // 音频 / SDR / 射频关键频点与编解码
  '49.152MHz', '45.1584MHz', '24.576MHz', '22.5792MHz', '12.288MHz', '38.4MHz TCXO', '40MHz TCXO', '26MHz TCXO', '19.2MHz TCXO', '10MHz TCXO',
  'ES8311', 'ES8388', 'WM8960', 'PCM5102', 'PCM1808', 'AK4493', 'AK5552', 'CS4344', 'TLV320AIC', 'MAX98357', 'TPA3116', 'TAS5805',
  'AD9833', 'AD9910', 'AD9959', 'ADF4351', 'LMX2594', 'SI5351', 'AD8307', 'AD8318', 'AD8367', 'PE4302', 'PE4312', 'HMC', 'SKY13', 'SPF5189', 'BGA28',
  // 常用接插件与保护
  'TYPE-C 母座 16P', 'TYPE-C 母座 24P', 'FPC连接器 0.5mm', 'FPC连接器 1.0mm', '板对板连接器 0.5mm',
  'JST XH2.54', 'JST PH2.0', 'JST GH1.25', 'JST SH1.0', 'SMA 射频连接器', 'IPEX 座',
  'RJ45 网络接口', '网络变压器', 'TF卡座', 'SIM卡座', 'HDMI 接口', '3.5mm 音频座',
  '贴片保险丝 0603', '贴片保险丝 1206', '自恢复保险丝 PPTC', '轻触开关 贴片', '旋转编码器 EC11',
];

// ============================================================================
// jlcsearch.tscircuit.com 全 62 类结构化列表路由（用于快速扫全基础库/优选库与薄弱主动品类）
// ============================================================================
const JLCSEARCH_TYPED_ROUTES = [
  // 基础库 & 高频被动/分立
  '/resistors/list.json', '/resistor_arrays/list.json', '/capacitors/list.json', '/potentiometers/list.json',
  '/diodes/list.json', '/mosfets/list.json', '/bjt_transistors/list.json', '/fuses/list.json', '/leds/list.json',
  // 极薄主动域：传感器 / ADC-DAC / MCU-FPGA / 无线 / 驱动 / 继电器 / 接口
  '/gyroscopes/list.json', '/accelerometers/list.json', '/gas_sensors/list.json', '/optical_sensors/list.json',
  '/photo_diodes/list.json', '/microphones/list.json', '/adcs/list.json', '/dacs/list.json',
  '/microcontrollers/list.json', '/arm_processors/list.json', '/risc_v_processors/list.json',
  '/linux_capable_processors/list.json', '/fpgas/list.json', '/npu_chips/list.json',
  '/ble_chips/list.json', '/ble_modules/list.json', '/wifi_modules/list.json',
  '/stepper_motor_drivers/list.json', '/relays/list.json', '/switches/list.json', '/buzzers/list.json',
  '/ldos/list.json', '/voltage_regulators/list.json', '/boost_converters/list.json', '/buck_boost_converters/list.json',
  '/led_drivers/list.json', '/led_with_ic/list.json', '/lcd_drivers/list.json', '/tft_display_drivers/list.json', '/oled_display/list.json',
  '/io_expanders/list.json', '/analog_switches/list.json', '/analog_multiplexers/list.json', '/ethernet_controllers/list.json',
  '/drams/list.json', '/psrams/list.json',
  // 常用接插件
  '/usb_c_connectors/list.json', '/micro_usb_connectors/list.json', '/hdmi_ports/list.json',
  '/fpc_connectors/list.json', '/jst_connectors/list.json', '/wire_to_board_connectors/list.json',
  '/headers/list.json', '/barrel_jacks/list.json', '/battery_holders/list.json',
  '/spring_clamp_terminal_blocks/list.json', '/pcie_m2_connectors/list.json',
];

const JLCSEARCH_WEAK_ACTIVE_ROUTES = new Set([
  '/gyroscopes/list.json', '/accelerometers/list.json', '/gas_sensors/list.json', '/optical_sensors/list.json',
  '/photo_diodes/list.json', '/microphones/list.json', '/adcs/list.json', '/dacs/list.json',
  '/microcontrollers/list.json', '/arm_processors/list.json', '/risc_v_processors/list.json',
  '/linux_capable_processors/list.json', '/fpgas/list.json', '/npu_chips/list.json',
  '/ble_chips/list.json', '/ble_modules/list.json', '/wifi_modules/list.json',
  '/stepper_motor_drivers/list.json', '/relays/list.json', '/switches/list.json', '/buzzers/list.json',
  '/ldos/list.json', '/voltage_regulators/list.json', '/boost_converters/list.json', '/buck_boost_converters/list.json',
  '/led_drivers/list.json', '/lcd_drivers/list.json', '/tft_display_drivers/list.json', '/oled_display/list.json',
  '/io_expanders/list.json', '/analog_switches/list.json', '/analog_multiplexers/list.json', '/ethernet_controllers/list.json',
  '/mosfets/list.json', '/diodes/list.json', '/bjt_transistors/list.json', '/fuses/list.json',
  '/usb_c_connectors/list.json', '/fpc_connectors/list.json', '/jst_connectors/list.json',
  '/wire_to_board_connectors/list.json', '/headers/list.json', '/battery_holders/list.json',
  '/drams/list.json', '/psrams/list.json',
]);

// ============================================================================
// 12 大均衡硬件工程域深度翻页关键词池（主动件/传感器/接插件/时钟全覆盖，无源 E96 交由 harvest-passive-e96 专采）
// ============================================================================
const DEEP_EDA_BUCKETS = {
  sensors_mems: [
    '温湿度传感器', '温度传感器 I2C', '温度传感器 SPI', '数字温度传感器', '热电偶放大器', '铂电阻 RTD',
    '六轴陀螺仪 IMU', '三轴加速度计', '三轴陀螺仪', '磁力计 地磁传感器', '气压传感器', '绝压传感器', '差压传感器',
    '霍尔开关', '线性霍尔传感器', '磁编码器', '光照传感器', '颜色传感器', '接近传感器', 'ToF 激光测距',
    '电流传感器 霍尔', 'MEMS 麦克风', '驻极体麦克风', '气体传感器 VOC', 'CO2 传感器', '红外热电堆传感器',
    '超声波传感器', '雷达传感器 24G', '触摸检测芯片', '电容触摸 IC', '称重传感器 ADC', '光电开关 槽型光耦',
  ],
  adc_dac_precision: [
    'ADC 模数转换器', '24位 ADC', '16位 ADC', '12位 ADC', '高速 ADC', '音频 ADC', '差分 ADC',
    'DAC 数模转换器', '16位 DAC', '12位 DAC', '高速 DAC', '电流输出 DAC', '音频 DAC',
    '数字电位器 I2C', '数字电位器 SPI', '串联电压基准', '并联电压基准', '精密电压基准源',
    '仪表放大器', '可编程增益放大器 PGA', '跨阻放大器', '隔离放大器', '真有效值转换器', '模拟乘法器',
  ],
  logic_74_level: [
    '74LVC 逻辑门', '74LVC1G 单门', '74HC 逻辑门', '74HCT 逻辑门', '74AHC 逻辑门', '74AUP 低功耗逻辑',
    '缓冲器 驱动器 74', '总线收发器 74', '施密特触发器 74', 'D触发器 74', '计数器 分频器 74',
    '译码器 编码器 74', '移位寄存器 74HC595', '移位寄存器 74HC165', '多路选择器 74', '锁存器 74',
    '双向电平转换', 'I2C 电平转换', '单向电平转换', '总线开关 74CBTLV', 'CD40 逻辑芯片', '555 定时器',
  ],
  power_ldo_dcdc: [
    'LDO 稳压', '低压差线性稳压器', '超低噪声 LDO', '低静态电流 LDO', '负压 LDO', '高压 LDO',
    'DC-DC 降压', '同步降压转换器', '异步降压转换器', '高压降压 DC-DC', 'DC-DC 升压', '同步升压转换器',
    '升降压转换器 Buck-Boost', '反激 PWM 控制器', 'AC-DC 开关电源芯片', '电荷泵 负压',
    '锂电池充电芯片', '多节锂电池充电', '电池保护芯片', '电量计芯片', '快充协议芯片', '移动电源管理 IC',
    '负载开关', '限流开关', '理想二极管控制器', '电源多路复用器', '电子保险丝 eFuse', '热插拔控制器',
    '电源监控 复位芯片', '看门狗芯片', 'PoE 受电 PD 芯片', 'PMIC 电源管理', '隔离 DC-DC 模块',
  ],
  analog_opamp_audio: [
    '运算放大器', '轨到轨运放', '低噪声运放', '高速运放', '精密零漂移运放', '高压运放', '微功耗运放',
    'FET 输入运放', '全差分运放', '电流反馈运放', '电流检测放大器', '高边电流检测',
    '电压比较器', '高速比较器', '低功耗比较器', '窗口比较器',
    '模拟开关', '多路复用器', '高速视频开关', '音频功率放大器', 'D类音频功放', 'AB类音频功放',
    '耳机放大器', '音频编解码器 CODEC', '麦克风前置放大器', 'DSP 音频处理器', '电子音量控制',
  ],
  mcu_fpga_wireless: [
    'STM32', 'GD32', 'AT32', 'APM32', 'CH32V', 'CH32', 'PY32', 'MM32', 'CW32', 'HK32', 'STC8', 'STC32',
    'ESP32', 'ESP32-S3', 'ESP32-C3', 'ESP32-C6', 'RP2040', 'NRF52', 'MSPM0', 'MSP430', 'TMS320',
    'ATMEGA', 'ATTINY', 'PIC16', 'PIC18', 'ATSAMD', 'LPC', 'MIMXRT', 'S32K', 'RA4', 'RA6',
    'FPGA', 'CPLD', '高云 FPGA', 'Xilinx FPGA', 'Altera FPGA', 'Lattice FPGA', 'RISC-V 单片机',
    '蓝牙 BLE 芯片', '蓝牙 BLE 模块', 'WiFi 芯片', 'WiFi 模组', 'LoRa 射频芯片', 'LoRa 模块',
    '2.4G 无线收发芯片', 'Sub-1G 无线收发', 'UWB 定位芯片', 'GNSS GPS 定位模块', 'NFC RFID 读卡芯片', '4G 通信模组',
  ],
  motor_led_display_relay: [
    '步进电机驱动', '静音步进驱动 TMC', '有刷直流电机驱动', 'H桥电机驱动', '无刷电机驱动 BLDC',
    '半桥栅极驱动', '全桥栅极驱动', '低边栅极驱动', '隔离栅极驱动', '达林顿阵列驱动',
    '恒流 LED 驱动', '降压 LED 驱动', '升压背光驱动', '多通道 LED 驱动', 'RGB LED 驱动', 'PWM 调光芯片',
    '数码管驱动', 'OLED 显示驱动', 'LCD 显示驱动', 'TFT 显示驱动', '视频转换芯片 HDMI', '电容触摸控制器',
    '信号继电器', '功率继电器 5V', '功率继电器 12V', '功率继电器 24V', '光耦继电器 MOS', '固态继电器 SSR',
  ],
  discretes_protection: [
    'MOSFET N沟道', 'MOSFET P沟道', '双 N沟道 MOSFET', '互补 N+P MOSFET', '功率 MOSFET', '小信号 MOSFET',
    '氮化镓 GaN HEMT', '碳化硅 SiC MOSFET', 'IGBT 单管', '结型场效应管 JFET',
    'NPN 三极管', 'PNP 三极管', '数字三极管', '达林顿三极管', '射频三极管',
    '肖特基二极管', '快恢复二极管', '超快恢复二极管', '开关二极管', '稳压二极管 齐纳', '整流二极管', '整流桥', '变容二极管', 'PIN 二极管',
    'TVS 瞬态抑制二极管', 'ESD 静电保护', '低电容 ESD', 'USB ESD 保护', 'CAN ESD 保护',
    '可控硅 晶闸管', '双向可控硅 TRIAC', '一次性贴片保险丝', '自恢复保险丝 PPTC', '压敏电阻', '气体放电管 GDT',
  ],
  interface_comm_iso: [
    'USB转串口', 'USB转I2C SPI', 'USB HUB 集线器', 'USB PD 协议芯片', 'Type-C 控制器', 'USB 高速开关', 'USB 重定时器',
    'CAN 收发器', 'CAN FD 收发器', 'CAN 控制器', 'RS485 收发器', 'RS422 收发器', 'RS232 收发器', 'LIN 收发器',
    '以太网 PHY', '千兆以太网 PHY', '以太网控制器 SPI', '以太网交换芯片',
    '数字隔离器 2通道', '数字隔离器 4通道', '隔离 485 收发器', '隔离 CAN 收发器', '隔离 I2C', '隔离 ADC',
    '晶体管输出光耦', '高速逻辑光耦', '达林顿光耦', '可控硅光耦',
    'I2C IO 扩展器', 'SPI IO 扩展器', 'I2C 多路复用器', 'LVDS 收发器', 'HDMI 重驱动', 'MIPI 开关', 'PCIe 开关',
  ],
  rf_clock_sdr: [
    '无源晶振 3225', '无源晶振 2016', '无源晶振 2520', '无源晶振 32.768kHz', '圆柱晶振',
    '有源晶振 3225', '有源晶振 2520', '有源晶振 5032', '温补晶振 TCXO', '压控晶振 VCXO', '恒温晶振 OCXO', '差分晶振 LVDS',
    '硅振荡器 MEMS', '时钟发生器', '时钟缓冲器', '时钟分配器', '锁相环 PLL', '频率合成器', '直接数字频率合成 DDS',
    '射频低噪声放大器 LNA', '射频功率放大器 PA', '射频增益模块', '射频开关 SPDT', '射频开关 SP4T',
    '射频衰减器', '数控衰减器', '射频混频器', '正交调制解调器', '射频检波器 对数放大器',
    '声表面滤波器 SAW', '陶瓷带通滤波器', '低通滤波器 射频', '巴伦变压器 Balun', '定向耦合器', '功分器', '陶瓷天线 2.4G', '陶瓷天线 GPS',
  ],
  memory_rtc_security: [
    'NOR FLASH SPI', 'QSPI NOR FLASH', 'NAND FLASH SPI', 'EEPROM I2C', 'EEPROM SPI',
    'FRAM 铁电存储器', 'PSRAM 伪静态', 'SRAM 静态存储器', 'SDRAM', 'DDR3', 'DDR4', 'eMMC 存储',
    '实时时钟 RTC I2C', '高精度 RTC', '加密认证芯片', '安全元件 SE', '智能卡接口芯片',
  ],
  connectors_electromech: [
    'TYPE-C 母座 16P', 'TYPE-C 母座 24P', 'TYPE-C 6P 供电', 'USB-A 母座', 'Micro USB', 'Mini USB',
    'FPC 连接器 0.5mm', 'FPC 连接器 1.0mm', '板对板连接器 0.5mm', '板对板连接器 0.8mm',
    'XH2.54 针座', 'PH2.0 针座', 'GH1.25 针座', 'SH1.0 针座', 'MX1.25 针座', 'ZH1.5 针座', 'HY2.0 针座',
    '排针 2.54mm', '排母 2.54mm', '排针 1.27mm', '简牛座 牛角座', '贴片排针',
    'SMA 射频连接器', 'IPEX 天线座', 'BNC 连接器', 'MMCX 连接器',
    'RJ45 网口', '带变压器 RJ45', '网络变压器', 'HDMI 母座', 'Mini HDMI', 'TF 卡座 MicroSD', 'SIM 卡座',
    '3.5mm 音频座', 'DC 电源插座', '接线端子 3.81mm', '接线端子 5.08mm', 'XT30 XT60 连接器',
    '轻触开关 贴片', '侧按轻触开关', '拨动开关', '拨码开关', '船型开关', '旋转编码器 EC11', '五向导航开关',
    '贴片蜂鸣器', '电池座 18650', '纽扣电池座 CR2032', '弹簧针 Pogo Pin', '贴片 LED 0603', '贴片 LED 0402', 'RGB LED', '红外发射管 接收管',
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
    delayMs: 420,
    pack: false,
    useEda: false,
    deepEda: false,
    proEda: false,
    edaPages: 10,
    edaPageSize: 100,
    proPages: 6,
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
      args.proEda = true;
    } else if (a === '--pro-eda') {
      args.proEda = true;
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
      args.maxPerSubSeries = Math.max(1, Number(argv[++i]) || 12);
    } else if (a === '--per-seed' && argv[i + 1]) {
      args.perSeed = Math.max(1, Math.min(50, Number(argv[++i]) || 8));
    } else if (a === '--eda-pages' && argv[i + 1]) {
      args.edaPages = Math.max(1, Math.min(30, Number(argv[++i]) || 10));
    } else if (a === '--pro-pages' && argv[i + 1]) {
      args.proPages = Math.max(1, Math.min(20, Number(argv[++i]) || 6));
    } else if (a === '--eda-page-size' && argv[i + 1]) {
      args.edaPageSize = Math.max(10, Math.min(100, Number(argv[++i]) || 100));
    } else if (a === '--concurrency' && argv[i + 1]) {
      args.concurrency = Math.max(1, Math.min(6, Number(argv[++i]) || 3));
    } else if (a === '--delay-ms' && argv[i + 1]) {
      args.delayMs = Math.max(50, Number(argv[++i]) || 280);
    }
  }
  if (!args.limit) {
    args.limit = args.deepEda || args.proEda ? 120000 : args.priorityOnly ? 600 : 2500;
  }
  if (!args.maxPerSubSeries) {
    args.maxPerSubSeries = args.deepEda || args.proEda ? 12 : 6;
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
store.db.exec('PRAGMA busy_timeout = 15000;');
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
      cooldowns: 0,
      fail: 0,
      stoppedBySize: false,
      stoppedByRateLimit: false,
      stoppedBySignal: false,
    };
    let processed = 0;
    let claimed = 0;
    let consecutiveBlocked = 0;
    let consecutiveFails = 0;
    let cooldownUntil = 0;
    const shouldStopAll = () =>
      stopRequested ||
      stats.stoppedBySize ||
      stats.stoppedByRateLimit ||
      (!args.discoverOnly && claimed >= args.limit);

    const upgradeTierStmt = store.db.prepare(
      "UPDATE parts SET library_type = ? WHERE lcsc_id = ? AND ((? = 'basic' AND library_type <> 'basic') OR (? = 'preferred' AND library_type IN ('unknown', 'extended')))",
    );
    let tierUpgraded = 0;

    const enqueueCandidate = (isPriority, rawCode, meta, rawClass = '') => {
      const id = isRealLcscCandidate(rawCode, rawClass);
      if (!id) {
        if (rawCode) rejectedPseudo += 1;
        return;
      }
      if (meta?.library_type === 'basic' || meta?.library_type === 'preferred') {
        try {
          const chg = upgradeTierStmt.run(meta.library_type, id, meta.library_type, meta.library_type);
          if (chg?.changes > 0) tierUpgraded += 1;
        } catch {
          // ignore
        }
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
        if (Array.isArray(j.components)) return j.components;
        const firstKey = Object.keys(j || {}).find((k) => Array.isArray(j[k]));
        return firstKey ? j[firstKey] : [];
      } catch {
        return [];
      }
    };

    const PRO_UA =
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
    let proRateHits = 0;
    let proTripped = false;
    const fetchProLcedaPage = async (keyword, currPage, pageSize = 30) => {
      if (proTripped) return { list: [], total: 0 };
      const url = `https://pro.lceda.cn/api/eda/product/search?keyword=${encodeURIComponent(keyword)}&pageSize=${pageSize}&currPage=${currPage}`;
      for (let attempt = 0; attempt < 3; attempt += 1) {
        try {
          const res = await fetch(url, {
            headers: {
              'User-Agent': PRO_UA,
              Referer: 'https://pro.lceda.cn/',
              Accept: 'application/json,text/plain,*/*',
            },
            signal: AbortSignal.timeout(14_000),
          });
          if (res.status === 403 || res.status === 405 || res.status === 429) {
            proRateHits += 1;
            if (proRateHits >= 6) {
              proTripped = true;
              console.log(`[pro-discover] 触发风控熔断 (HTTP ${res.status} x ${proRateHits})，切回 EDA 客户端继续发现`);
              return { list: [], total: 0 };
            }
            await new Promise((r) => setTimeout(r, 2000 * (attempt + 1)));
            continue;
          }
          if (!res.ok) {
            await new Promise((r) => setTimeout(r, 600));
            continue;
          }
          const txt = await res.text();
          if (!txt.trim().startsWith('{')) {
            proRateHits += 1;
            if (proRateHits >= 6) {
              proTripped = true;
              return { list: [], total: 0 };
            }
            await new Promise((r) => setTimeout(r, 1500));
            continue;
          }
          const json = JSON.parse(txt);
          const list = Array.isArray(json?.result?.productList) ? json.result.productList : [];
          const total = Number(json?.result?.total ?? list.length);
          proRateHits = Math.max(0, proRateHits - 1);
          return { list, total };
        } catch {
          await new Promise((r) => setTimeout(r, 600 * (attempt + 1)));
        }
      }
      return { list: [], total: 0 };
    };

    const ingestProLcedaList = (list, isPriority) => {
      let added = 0;
      for (const raw of list) {
        const code = String(raw.code ?? raw.number ?? '').trim();
        if (!code) continue;
        const devAttrs =
          raw.device_info && typeof raw.device_info === 'object' && raw.device_info.attributes
            ? raw.device_info.attributes
            : {};
        const cls = String(raw['JLCPCB Part Class'] ?? devAttrs['JLCPCB Part Class'] ?? '').toLowerCase();
        const itemId = Number(raw.id ?? 0);
        const before = seenDiscovered.size;
        enqueueCandidate(
          isPriority,
          code,
          {
            library_type:
              cls.includes('basic') || cls.includes('基础')
                ? 'basic'
                : cls.includes('prefer') || cls.includes('优选')
                  ? 'preferred'
                  : 'extended',
            package: String(raw.standard ?? devAttrs['Supplier Footprint'] ?? ''),
            ...(Number.isFinite(itemId) && itemId > 0 ? { itemId } : {}),
          },
          cls,
        );
        if (seenDiscovered.size > before) added += 1;
      }
      return added;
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

        // Phase P0A: 扫全 jlcsearch 全部 56 个分类路由的基础库 (is_basic) + 优选库 (is_preferred) + 极薄主动品类 Top 现货
        if (!args.skipP0 && !shouldStopAll()) {
          console.log(`[discover] P0A 扫描 jlcsearch ${JLCSEARCH_TYPED_ROUTES.length} 个结构化路由（基础库 + 优选库 + 极薄主动域）...`);
          const routeTasks = [];
          for (const route of JLCSEARCH_TYPED_ROUTES) {
            routeTasks.push({ url: `https://jlcsearch.tscircuit.com${route}?is_basic=true&limit=500`, tier: 'basic', prio: true });
            routeTasks.push({ url: `https://jlcsearch.tscircuit.com${route}?is_preferred=true&limit=500`, tier: 'preferred', prio: true });
            if (JLCSEARCH_WEAK_ACTIVE_ROUTES.has(route)) {
              routeTasks.push({ url: `https://jlcsearch.tscircuit.com${route}?limit=500`, tier: 'unknown', prio: false });
            }
          }
          let rIdx = 0;
          const jlcTypedWorker = async () => {
            while (rIdx < routeTasks.length && !shouldStopAll()) {
              const t = routeTasks[rIdx++];
              const comps = await fetchJlc(t.url);
              for (const c of comps) {
                if (!c?.lcsc) continue;
                const lt =
                  t.tier === 'basic' || c.is_basic
                    ? 'basic'
                    : t.tier === 'preferred' || c.is_preferred
                      ? 'preferred'
                      : 'extended';
                enqueueCandidate(t.prio, `C${c.lcsc}`, {
                  library_type: lt,
                  package: typeof c.package === 'string' ? c.package : '',
                });
              }
            }
          };
          await Promise.all(Array.from({ length: 4 }, () => jlcTypedWorker()));
          saveQueueCache();
          console.log(
            `[discover] P0A 完成: 累计发现=${seenDiscovered.size} (优先队列=${priorityQueue.length}, 普通队列=${normalQueue.length}, 已升级库等级=${tierUpgraded})`,
          );
        }

        // Phase P0B: 极薄核心域（传感器/ADC-DAC/74逻辑/电机/MCU/音频射频）用 pro.lceda.cn 直拉第 1~2 页（自带 itemId 免查 wmsc！）
        if (args.proEda && !args.skipP0 && !shouldStopAll()) {
          console.log(`[pro-discover] P0B 优先拉取 ${PRIORITY_GAP_SEEDS.length} 个薄弱与高频词 (含 itemId 直通)...`);
          let pIdx = 0;
          const proP0Worker = async () => {
            while (pIdx < PRIORITY_GAP_SEEDS.length && !shouldStopAll() && !proTripped) {
              const kw = PRIORITY_GAP_SEEDS[pIdx++];
              const { list, total } = await fetchProLcedaPage(kw, 1, 30);
              ingestProLcedaList(list, true);
              if (total > 30 && list.length >= 25 && !shouldStopAll() && !proTripped) {
                await new Promise((r) => setTimeout(r, 260));
                const p2 = await fetchProLcedaPage(kw, 2, 30);
                ingestProLcedaList(p2.list, true);
              }
              await new Promise((r) => setTimeout(r, 260));
            }
          };
          await Promise.all(Array.from({ length: 2 }, () => proP0Worker()));
          saveQueueCache();
          console.log(
            `[pro-discover] P0B 完成: 累计发现=${seenDiscovered.size} (待采=${priorityQueue.length + normalQueue.length}, 已滤伪料=${rejectedPseudo})`,
          );
        }

        // Phase P0C: 若未启用 proEda，则退回 JLCEDA Pro 客户端跑 Priority 0
        if (!args.proEda && edaCtx && !args.skipP0 && !shouldStopAll()) {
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

        // Phase P2A (--pro-eda): 用 pro.lceda.cn 按 12 域横向交错深度翻页（直接附带 itemId，HTTP 采集省一半请求！）
        if (args.proEda && !proTripped && !shouldStopAll()) {
          const bucketEntries = Object.entries(DEEP_EDA_BUCKETS);
          const maxKwLen = Math.max(...bucketEntries.map(([, list]) => list.length));
          const interleavedDomainKws = [];
          for (let idx = 0; idx < maxKwLen; idx += 1) {
            for (const [bucketName, list] of bucketEntries) {
              if (idx < list.length) interleavedDomainKws.push({ kw: list[idx], bucket: bucketName });
            }
          }
          const exhaustedPro = new Set();
          for (let page = 1; page <= args.proPages && !shouldStopAll() && !proTripped; page += 1) {
            const pageTasks = interleavedDomainKws.filter((x) => !exhaustedPro.has(x.kw));
            if (pageTasks.length === 0) break;
            console.log(
              `[pro-discover] P2A 12域交错深翻第 ${page}/${args.proPages} 页: ${pageTasks.length} 词 × 30 条 (含 itemId 直通)...`,
            );
            const before = seenDiscovered.size;
            let idx = 0;
            let doneCnt = 0;
            const proWorker = async () => {
              while (idx < pageTasks.length && !shouldStopAll() && !proTripped) {
                const task = pageTasks[idx++];
                const { list, total } = await fetchProLcedaPage(task.kw, page, 30);
                const added = ingestProLcedaList(list, false);
                if (list.length < 25 || page * 30 >= total || (page >= 2 && added < 4)) {
                  exhaustedPro.add(task.kw);
                }
                doneCnt += 1;
                if (doneCnt % 40 === 0) saveQueueCache();
                await new Promise((r) => setTimeout(r, 280));
              }
            };
            await Promise.all(Array.from({ length: 2 }, () => proWorker()));
            saveQueueCache();
            const addedThisLayer = seenDiscovered.size - before;
            console.log(
              `[pro-discover] P2A 第 ${page} 页完成: +${addedThisLayer} 新候选 (累计=${seenDiscovered.size}, 待采=${priorityQueue.length + normalQueue.length}, 已耗尽=${exhaustedPro.size}/${interleavedDomainKws.length})`,
            );
            if (page >= 2 && addedThisLayer < 200) break;
          }
        }

        // Phase P2B (--deep-eda): 补充 JLCEDA Pro 客户端深度 BFS（仅在队列余量不足目标时补挖深页）
        if (edaCtx && args.deepEda && !shouldStopAll() && priorityQueue.length + normalQueue.length < Math.max(5000, args.limit - processed)) {
          const bucketEntries = Object.entries(DEEP_EDA_BUCKETS);
          const maxKwLen = Math.max(...bucketEntries.map(([, list]) => list.length));
          // 把 12 个工程域的词横向交错排成一列，每取 5 个就同时覆盖 5 个不同硬件领域！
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
        if (cooldownUntil > Date.now()) {
          await new Promise((r) => setTimeout(r, Math.min(2000, cooldownUntil - Date.now())));
          continue;
        }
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

        const metaItemId = Number(meta?.itemId ?? 0) > 0 ? Number(meta.itemId) : undefined;
        const cachedItemId = metaItemId ?? store.getCachedItemId(lcscId) ?? undefined;
        let diag = await officialMod.fetchOfficialPartWithDiag(lcscId, {
          itemId: cachedItemId,
          timeoutMs: 12_000,
          maxAttempts: 2,
          skipEasyedaFallback: true,
        });
        // 若发现队列携带的 itemId 偶发失效（非风控错误），回退一次 wmsc 复查
        if (!diag.part && metaItemId && !diag.wafBlocked && !diag.rateLimited) {
          diag = await officialMod.fetchOfficialPartWithDiag(lcscId, {
            timeoutMs: 12_000,
            maxAttempts: 2,
            skipEasyedaFallback: true,
          });
        }
        const { part, wafBlocked, rateLimited, error } = diag;
        processed += 1;

        if (rateLimited || wafBlocked) {
          if (rateLimited) stats.rateLimited += 1;
          if (wafBlocked) stats.waf += 1;
          if (cooldownUntil > Date.now()) continue;
          consecutiveBlocked += 1;
          consecutiveFails += 1;
          if (consecutiveBlocked >= 3 && stats.cooldowns < 3) {
            stats.cooldowns += 1;
            args.delayMs = Math.min(1500, Math.round(args.delayMs * 1.4));
            cooldownUntil = Date.now() + 45_000;
            consecutiveBlocked = 0;
            consecutiveFails = 0;
            console.log(
              `[cooldown] 连续命中限流/WAF，全部工作协程礼貌暂停 45s 并将间隔放慢至 ${args.delayMs}ms（第 ${stats.cooldowns}/3 次冷却）...`,
            );
            continue;
          }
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
    console.log('[finalize] 正在重建全量有源 + 无源系列索引 (rebuildSeriesIndex)...');
    const rebuilt = store.rebuildSeriesIndex();
    console.log('[finalize] 系列索引重建完成:', rebuilt);
    if (args.compactFts) {
      const ftsRes = store.rebuildCompactFts({ purgeCustomerSmt: true });
      console.log('[finalize] FTS 紧凑重建完成:', ftsRes);
    }
    const finalStats = store.getStats();
    const curBytes = getDbTotalBytes(resolvedDbPath);
    const curMb = (curBytes / (1024 * 1024)).toFixed(2);
    console.log(`[done] 耗时 ${elapsed}s | 本轮结果:`, stats, '| 库等级升级:', tierUpgraded, '| 当前库:', {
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
