#!/usr/bin/env bun
/**
 * 高通量温和主动件/传感器/MCU/模拟/射频/电源/接插件全参采集器（pro.lceda.cn 官方接口）。
 *
 * 优势：
 * 1. 单次请求返回 30 颗器件 + 12~15 项完整工程参数（含 LDO PSRR/噪声/压差/Iq、运放 Vos/GBW/CMRR、
 *    ADC 分辨率/采样率、MCU 主频/Flash/RAM、MOSFET Rds(on)/Qg/Ciss、74 逻辑传播延迟、Features 中文特性、
 *    库存、阶梯价、PDF 直链、JLCPCB Part Class 基础/优选/扩展库标记），零 WAF 极温和；
 * 2. 新遇未知 catalogName 时仅单次查 item.szlcsc.com/<id>.html 取得 100% 官方真实 catalogCode 并持久化缓存；
 * 3. 12 大硬件工程域横向交错深度 BFS（先补全 12 域第 1 页 -> 第 2 页 -> ... -> 第 N 页），保证任意容量下各域均衡；
 * 4. 严格过滤 C99* 客供伪料、MRO 机械件、空壳料，主动件单系列配额防头重脚轻（基础/优选库豁免配额）；
 * 5. 硬容量上限（默认 --max-db-mb 500，91% 安全线停机）+ 断点续采 + 结束后自动 rebuildSeriesIndex + compact-fts + VACUUM 封包。
 */

import fs from 'node:fs';
import path from 'node:path';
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

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');

const catalogMod = await import(
  `file:///${repoRoot.replace(/\\/g, '/')}/packages/agent-daemon/dist/tools/lcscCatalogStore.js`
);
const officialMod = await import(
  `file:///${repoRoot.replace(/\\/g, '/')}/packages/agent-daemon/dist/tools/lcscOfficial.js`
);
const parserMod = await import(
  `file:///${repoRoot.replace(/\\/g, '/')}/packages/agent-daemon/dist/tools/lcscParamParser.js`
);

const BROWSER_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const PSEUDO_C99_RE = /^C99\d{7,}$/i;
const LCSC_RE = /^C\d{1,9}$/i;

const META_SKIP_KEYS = new Set([
  'Supplier Part',
  'Manufacturer',
  'Manufacturer Part',
  'Supplier Footprint',
  'JLCPCB Part Class',
  'Datasheet',
  'Supplier',
  'Add into BOM',
  'Convert to PCB',
  'Symbol',
  'Designator',
  'Footprint',
  '3D Model',
  '3D Model Title',
  '3D Model Transform',
  'Name',
  'LCSC Part Name',
]);

// ============================================================================
// 12 大均衡硬件工程域关键词矩阵（约 520 词 × 最多 10 页，横向交错轮转，确保极薄域率先拉满）
// ============================================================================
const DOMAIN_BUCKETS = {
  sensors_mems: [
    '温湿度传感器', 'SHT40', 'SHT30', 'AHT20', '数字温度传感器', '温度传感器 I2C', 'TMP117', 'TMP102', 'LM75', 'DS18B20',
    '热电偶放大器', 'MAX31855', 'MAX31865', '六轴陀螺仪 IMU', 'ICM42688', 'BMI270', 'BMI088', 'LSM6DS', 'MPU6050', 'QMI8658',
    '三轴加速度计', 'ADXL345', 'ADXL355', 'LIS3DH', '磁力计 地磁传感器', 'QMC5883', 'MMC5603', 'LIS3MDL', 'BMM150',
    '气压传感器', 'BMP280', 'BMP388', 'BME280', 'BME680', 'SPL06', 'MS5611', '压力传感器', '差压传感器',
    '磁编码器', 'AS5600', 'AS5047', 'MT6701', '霍尔开关', '线性霍尔传感器', 'DRV5055', 'TMAG5170',
    '光照传感器', 'BH1750', 'VEML7700', 'OPT3001', '颜色传感器', '接近传感器', 'ToF 测距传感器', 'VL53L',
    '电流传感器 霍尔', 'ACS712', 'TMCS1100', 'INA226', 'INA219', 'INA240', 'MEMS 麦克风', 'INMP441', 'ICS-43434',
    '气体传感器 VOC', 'SGP40', 'SCD40', '红外测温', 'MLX90614', '雷达传感器 24G', '触摸检测芯片', '电容触摸 IC',
    '称重传感器 ADC', 'HX711', 'CS1237', '槽型光耦 光电开关', '光电二极管', '热释电红外传感器',
    // Wave 2 深度扩编（新映射传感品类 + 工业/光学/图像/电流/人体/电容传感）
    '电流传感器', '线性霍尔', '图像传感器 CMOS', 'OV2640', 'OV5640', '人体感应传感器 PIR', '接近开关', '光敏电阻',
    'PTC 热敏电阻', '电容传感 IC', 'TTP223', 'MPR121', '指纹识别模块', '水质传感器', '液位传感器', '倾角传感器', '声学传感器',
  ],
  adc_dac_precision: [
    '模数转换芯片 ADC', '24位 ADC', '16位 ADC', '12位 ADC', '高速 ADC', '差分 ADC', '音频 ADC',
    'ADS1256', 'ADS1220', 'ADS124S08', 'ADS1299', 'ADS1115', 'ADS8688', 'AD7124', 'AD7190', 'AD7606', 'AD7689',
    'AD9226', 'AD9280', 'AD9238', 'MS9280', 'MCP3208', 'MCP3421', 'NAU7802',
    '数模转换芯片 DAC', '16位 DAC', '12位 DAC', '高速 DAC', '音频 DAC', 'DAC8562', 'DAC80501', 'AD5689', 'AD5791',
    'AD9708', 'AD9744', 'AD9767', 'MCP4725', 'MCP4728', 'MCP4922', 'GP8403',
    '数字电位器', 'MCP41010', 'AD5272', 'X9C103', 'TPL0401',
    '精密电压基准源', '串联电压基准', '并联电压基准', 'REF5025', 'REF3033', 'ADR4525', 'LM4040', 'TL431', 'TLV431',
    '仪表放大器', 'INA128', 'INA333', 'INA826', 'AD8421', '可编程增益放大器', '隔离放大器', 'AMC1200', 'NSI1311',
    // Wave 2 深度扩编
    '隔离式放大器', '隔离式比较器', '18位 ADC', '20位 DAC', '电流环 4-20mA', 'XTR111', '模拟前端 AFE', '心电 AFE', 'AD8232', '开关电容滤波器', '真有效值 RMS', 'AD637',
  ],
  logic_74_level: [
    '74LVC 逻辑门', 'SN74LVC1G', 'SN74LVC2G', 'SN74AUP1G', 'SN74HC', 'SN74HCT', 'SN74AHC', 'SN74AHCT', 'SN74AVC', 'SN74AXC',
    '74LVC245', '74HC245', '74HC595', '74HC165', '74HC138', '74HC14', '74HC00', '74HC04', '74HC08', '74HC32', '74HC74', '74HC86',
    'NC7SZ', 'NL17SZ', 'CD4011', 'CD4013', 'CD4017', 'CD4051', 'CD4052', 'CD4053', 'CD4066', 'CD74HC4067',
    '缓冲器 驱动器 74', '总线收发器 74', '施密特触发器', 'D触发器 74', '计数器 分频器 74', '译码器 编码器 74', '锁存器 74',
    '双向电平转换', '单向电平转换', 'I2C 电平转换', 'TXS0102', 'TXS0104', 'TXS0108', 'TXB0104', 'TXB0108', 'TXU0104', 'PCA9306',
    '74CBTLV', '74CB3Q', '555 定时器', 'NE555', '单稳态触发器 74LVC1G123',
    // Wave 2 深度扩编
    '锁存器', '数字比较器', '74LS', '74AC', '74LV', '74F', 'CD4511', 'CD4093', 'CD4060', 'CD4040', 'CD4049', '定时器 计时器', '可编程逻辑 SPLD', '总线开关',
  ],
  motor_led_display_relay: [
    '步进电机驱动', 'TMC2209', 'TMC2208', 'TMC2226', 'TMC5160', 'DRV8825', 'DRV8424', 'A4988', 'MS35774',
    '有刷直流电机驱动', 'DRV8833', 'DRV8837', 'DRV8871', 'DRV8874', 'DRV8876', 'TB6612', 'AT8236', 'RZ7889', 'L9110', 'BDR6126',
    '无刷电机驱动 BLDC', 'DRV8313', 'DRV8316', 'DRV8323', 'DRV8353', 'MP6540', 'FD6288', 'EG2133', 'EG2104',
    '半桥栅极驱动', '全桥栅极驱动', '低边栅极驱动', '隔离栅极驱动', 'IR2104', 'IR2110', 'IR2184', 'UCC27524', 'UCC27211', 'UCC21520', 'NSI6602', 'ADUM4120',
    '达林顿阵列 ULN2003', 'TPL7407', '恒流 LED 驱动', '降压 LED 驱动', '升压背光驱动', 'TPS61165', 'PT4115', 'AL8860',
    '多通道 LED 驱动', 'PCA9685', 'IS31FL', 'AW9523', 'HT16K33', 'TM1637', 'TM1650', 'MAX7219', 'WS2812', 'SK6812',
    'OLED 显示驱动', 'LCD 显示驱动', 'TFT 显示驱动', 'ST7789', 'ILI9341', 'SSD1306', 'LT8912', 'CH7033', 'GT911', 'XPT2046',
    '信号继电器 5V', '功率继电器 5V', '功率继电器 12V', '功率继电器 24V', '光耦继电器 AQY210', '固态继电器 SSR', 'TLP222', 'HF46F', 'G6K',
    // Wave 2 深度扩编
    '智能功率模块 IPM', '信号继电器', '簧片继电器', '汽车继电器', '磁保持继电器', '伺服驱动芯片', '音圈马达驱动', '舵机驱动', '线性马达驱动 DRV2605', '电子纸驱动', 'LED 点阵驱动', '背光驱动 IC',
  ],
  mcu_fpga_wireless: [
    'STM32F1', 'STM32F4', 'STM32G0', 'STM32G4', 'STM32H7', 'STM32H5', 'STM32L4', 'STM32U5', 'STM32F0', 'STM32WB', 'STM8S',
    'MSPM0G', 'MSPM0L', 'MSP430', 'TMS320F28', 'ESP32-S3', 'ESP32-C3', 'ESP32-C6', 'ESP32-WROOM', 'ESP32-P4', 'RP2040', 'RP2350',
    'NRF52832', 'NRF52840', 'GD32F1', 'GD32F3', 'GD32F4', 'GD32E2', 'AT32F4', 'APM32F1', 'APM32F4',
    'CH32V003', 'CH32V203', 'CH32V307', 'CH32X035', 'CH582', 'CH592', 'PY32F0', 'MM32', 'CW32', 'HK32', 'STC8H', 'STC32G',
    'ATMEGA328', 'ATMEGA2560', 'ATTINY', 'PIC16F', 'PIC18F', 'ATSAMD', 'LPC17', 'MIMXRT10', 'S32K', 'RA4M', 'RA6M', 'Allwinner', 'RV1106',
    'FPGA', 'CPLD', 'GW1N', 'GW2A', 'XC7A', 'XC6S', 'EP4CE', 'ICE40', 'ECP5', 'EPM240',
    '蓝牙 BLE 芯片', '蓝牙 BLE 模块', 'WiFi 模组', 'WiFi 芯片', 'LoRa 射频芯片', 'SX1262', 'SX1268', 'SX1278', 'LLCC68',
    '2.4G 无线收发', 'NRF24L01', 'CC1101', 'UWB 定位 DW3000', 'GNSS GPS 定位模块', 'ATGM336H', 'NFC RFID 读卡芯片', 'RC522', 'PN532', '4G Cat1 模组',
    // Wave 2 深度扩编
    '卫星定位模块', 'ZigBee 模块', '射频卡芯片', 'STM32L0', 'STM32F3', 'STM32F7', 'STM32C0', 'STM32WL', 'GD32H7', 'GD32W515',
    'N32G4', 'HC32F4', 'HC32L1', 'FM33', 'BL618', 'BK7231', 'DSP 数字信号处理器', 'Cortex-M0', 'Cortex-M4', 'Cortex-M7', 'RISC-V MCU', 'CAN 总线模块', '以太网模块', 'NB-IoT 模组',
  ],
  analog_opamp_audio: [
    '运算放大器', '轨到轨运放', '精密运放', '零漂移运放', '低噪声运放', '高速运放', '高压运放', '微功耗运放', 'FET 输入运放', '全差分运放',
    'OPA2333', 'OPA333', 'OPA2376', 'OPA2188', 'OPA2192', 'OPA211', 'OPA1612', 'OPA1656', 'OPA690', 'OPA810', 'OPA847', 'OPA855',
    'THS4551', 'THS3091', 'LMH6629', 'AD8065', 'AD8628', 'ADA4898', 'TLV9002', 'TLV9062', 'TLV2372', 'TP1541', 'TP5551', 'GS8552', 'SGM8551', 'SGM8262', 'MCP6002', 'LM358', 'LMV358', 'NE5532', 'TL072',
    '电流检测放大器', 'INA180', 'INA181', 'INA199', 'INA240', 'TP181',
    '电压比较器', '高速比较器', 'TLV3501', 'TLV3201', 'LM393', 'LM339', 'LMV331', 'LM311', 'MAX999',
    '模拟开关', '多路复用器', 'TMUX1208', 'ADG708', 'TS3A5017', 'SGM3157', 'BL1551', 'RS2117', 'CH442', 'CH444',
    '音频功率放大器', 'D类音频功放', '耳机放大器', '音频编解码器 CODEC', 'ES8311', 'ES8388', 'WM8960', 'PCM5102', 'PCM1808', 'AK4493', 'CS4344', 'TLV320AIC', 'MAX98357', 'TPA3116', 'TAS5805', 'NS4168', 'PAM8403', 'HT8693',
    // Wave 2 深度扩编
    '四路运放', '双路运放', '单路运放', 'AD822', 'OP07', 'OP27', 'LT1028', 'ADA4528', 'AD8605', 'MCP6022', 'COS', 'RS8551', 'TP2272',
    '音频处理芯片', '语音识别芯片', '语音播报芯片', 'WT588', 'JQ8900', '扬声器 喇叭', '蓝牙音频芯片', '视频放大器', '跨阻放大器 TIA',
  ],
  power_ldo_dcdc: [
    '线性稳压器 LDO', '超低噪声 LDO', '低静态电流 LDO', '负压 LDO', '高压 LDO',
    'LT3045', 'LT3042', 'TPS7A47', 'TPS7A49', 'TPS7A20', 'TPS7A02', 'TPS7A33', 'ADP7118', 'ADP7158', 'LP5907', 'TLV755',
    'RT9013', 'RT9080', 'RT9193', 'XC6206', 'XC6220', 'ME6211', 'HT7333', 'AMS1117', 'SGM2036', 'BL9198', 'L7805', 'LM317',
    'DC-DC 降压', '同步降压转换器', '高压降压 DC-DC', 'TPS5430', 'TPS54302', 'TPS54331', 'TPS54560', 'TPS562201', 'TPS563201',
    'TPS62130', 'TPS62840', 'LM5164', 'LM2596', 'MP1584', 'MP2315', 'MP2359', 'MP2451', 'MP4560', 'SY8089', 'SY8113', 'SY8205', 'SY8303', 'JW5068', 'ETA3409', 'SCT2450', 'XL4015', 'RY9120',
    'DC-DC 升压', '升降压转换器 Buck-Boost', 'TPS61022', 'TPS61088', 'TPS63020', 'TPS63070', 'MT3608', 'XL6009', 'SC8815', 'SC8701',
    '反激 PWM 控制器', 'AC-DC 开关电源', 'UC3842', '电荷泵', '隔离电源模块 B0505S', 'SN6501', 'SN6505',
    '锂电池充电芯片', 'TP4056', 'TP4057', 'TP5100', 'CN3791', 'BQ24074', 'BQ25601', 'BQ25703', 'BQ25792', 'BQ25895', 'IP5306', 'IP2312', 'IP2368', 'SW3518',
    '电池保护芯片', 'BQ76920', 'BQ76940', '电量计 MAX17048', 'CW2015', 'DW01',
    '负载开关', 'TPS22918', 'TPS22965', 'SY6280', '电子保险丝 eFuse', 'TPS25947', '理想二极管', 'LM66100', 'LM74700', 'TPS2121',
    '电源监控 复位芯片', 'TPS3808', 'MAX809', 'PoE 受电 PD', 'TPS23753', 'PMIC 电源管理',
    // Wave 2 深度扩编
    '理想二极管 ORing', 'PFC 功率因数校正', 'LLC 谐振控制器', '同步整流控制器', '多相电源控制器', '车规 DC-DC', '车规 LDO',
    '能量收集芯片', 'MPPT 太阳能充电', '无线充电发射', '无线充电接收', '热插拔控制器', '电压排序器', '电源模块 AC-DC', '金升阳电源模块', '隔离 DC-DC',
  ],
  interface_comm_iso: [
    'USB转串口', 'CH340', 'CH341', 'CH343', 'CH9102', 'CP2102', 'CP2104', 'FT232', 'FT2232', 'FT4232', 'PL2303',
    'USB HUB 集线器', 'SL2.1A', 'FE1.1S', 'CH334', 'USB2514', 'TUSB8041',
    'USB PD 协议芯片', 'CH224', 'FUSB302', 'TUSB320', 'HUSB238', 'STUSB4500', 'TPS65987', 'USB 高速开关', 'PI3USB', 'FSUSB42',
    'CAN 收发器', 'CAN FD 收发器', 'TJA1050', 'TJA1051', 'TJA1042', 'SN65HVD230', 'TCAN1042', 'SIT1050', 'MCP2515', 'MCP2518FD',
    'RS485 收发器', 'MAX485', 'MAX3485', 'SP3485', 'SIT3088', 'THVD1450', 'RS232 收发器', 'MAX3232', 'SP3232', 'LIN 收发器',
    '以太网 PHY', '千兆以太网 PHY', 'LAN8720', 'RTL8201', 'RTL8211', 'YT8512', 'YT8521', 'DP83848', 'W5500', 'CH395', '以太网交换芯片',
    '数字隔离器', 'ADUM1201', 'ADUM1401', 'ADUM3160', 'ISO7721', 'ISO7741', 'CA-IS3721', 'CA-IS3741', 'NSI8121', 'NSI8221', '隔离 485', '隔离 CAN', 'ADM2483',
    '晶体管输出光耦', '高速光耦', 'PC817', 'EL817', 'EL357', 'TLP185', 'TLP291', 'TLP2361', '6N137', '可控硅光耦 MOC30',
    'I2C IO 扩展器', 'PCF8574', 'PCF8575', 'PCA9555', 'TCA9539', 'MCP23017', 'I2C 多路复用器', 'TCA9548', 'LVDS 收发器', 'DS90LV', 'HDMI 重驱动',
    // Wave 2 深度扩编
    '以太网交换机', 'PCIe 接口', '可控硅输出光耦', '光耦隔离', 'USB3.0 接口芯片', 'Type-C 音频转换', 'MIPI 桥接芯片', 'DP 转 HDMI',
    'I2C 缓冲器', 'SPI 扩展芯片', 'UART 扩展芯片', '单总线接口', '电力线载波 PLC', '光模块驱动', '串行器 解串器 SerDes',
  ],
  rf_clock_sdr: [
    '射频低噪声放大器 LNA', '射频功率放大器 PA', '射频增益模块', 'SPF5189', 'BGA2817', 'TQP3M9009', 'GALI', 'SBB5089', 'QPL9547',
    '射频开关 SPDT', '射频开关 SP4T', 'PE4259', 'SKY13317', 'SKY13350', 'HMC241', 'HMC349',
    '射频衰减器', '数控衰减器', 'PE4302', 'PE4312', 'PE43711', 'HMC472', '射频混频器', 'SA602', 'SA612', 'ADL5380',
    '射频检波器 对数放大器', 'AD8307', 'AD8310', 'AD8317', 'AD8318', 'AD8367', 'ADL5513',
    '直接数字频率合成 DDS', 'AD9833', 'AD9850', 'AD9910', 'AD9959', '锁相环 PLL', '频率合成器', 'ADF4351', 'ADF4355', 'LMX2594', 'MAX2870',
    '时钟发生器', 'SI5351', 'MS5351', 'SI5341', '时钟缓冲器', '时钟分配器', 'CDCE913', 'NB3N511',
    '声表面滤波器 SAW', '陶瓷带通滤波器', '射频低通滤波器', '巴伦变压器 Balun', '定向耦合器', '功分器', '陶瓷天线 2.4G', '陶瓷天线 GPS',
    '无源晶振 3225', '无源晶振 2016', '无源晶振 2520', '无源晶振 32.768kHz', '有源晶振 3225', '有源晶振 2520', '温补晶振 TCXO', '压控晶振 VCXO', '差分晶振 LVDS', '硅振荡器 MEMS',
    // Wave 2 深度扩编
    '天线 2.4G', '天线 5.8G', '天线 433MHz', '天线 4G', 'FPC 天线', '陶瓷天线', '射频功率放大器', '射频前端模块 FEM', '双工器 射频',
    '压控振荡器 VCO', '扩频振荡器', '时钟提取 数据恢复', '恒温晶振 OCXO', '无源晶振 1612', '无源晶振 5032', '陶瓷谐振器',
  ],
  discretes_protection: [
    'MOSFET N沟道', 'MOSFET P沟道', '双 N沟道 MOSFET', '互补 MOSFET', '功率 MOSFET', '氮化镓 GaN', '碳化硅 SiC MOSFET', 'IGBT',
    'AO3400', 'AO3401', 'AO4407', 'SI2301', 'SI2302', 'BSS138', '2N7002', 'DMG2302', 'IRLML', 'IRLZ44', 'IRF540', 'IRF3205', 'NCE30', 'NCE60', 'CSD185', 'WPM2015', 'CJ2301',
    'NPN 三极管', 'PNP 三极管', '数字三极管', 'MMBT3904', 'MMBT3906', 'MMBT2222', 'MMBT5551', 'S8050', 'S8550', 'S9013', 'BC847', 'DTC114', 'TIP122',
    '肖特基二极管', 'SS14', 'SS34', 'SS54', 'B5819W', 'BAT54', 'RB520S', 'MBR120', 'SK34',
    '开关二极管', '1N4148', 'BAV99', 'BAV70', 'BAS16', '快恢复二极管', 'ES1J', 'US1M', '整流二极管 M7', '整流桥 MB6S', 'MB10S', 'ABS10',
    '稳压二极管 齐纳', 'BZX84', 'MM3Z', 'BZT52', '变容二极管', 'PIN 二极管',
    'TVS 瞬态抑制二极管', 'SMAJ', 'SMBJ', 'SMCJ', 'SMF', 'ESD 静电保护', '低电容 ESD', 'USBLC6', 'SRV05', 'TPD4E', 'TPD2E', 'PESD5V0', 'PESD3V3', 'ESD5Z', 'ESD9B', 'SM712', 'NUP2105',
    '可控硅 晶闸管', '双向可控硅 BTA', '一次性贴片保险丝 0603', '一次性贴片保险丝 1206', '自恢复保险丝 PPTC', '压敏电阻', '气体放电管 GDT',
    // Wave 2 深度扩编
    '氮化镓晶体管 GaN', '碳化硅二极管 SiC', '结型场效应管 JFET', '超势垒整流器 SBR', '数字晶体管', '车规 MOSFET', '车规 TVS',
    '大功率 TVS 5KP', '防雷管 TSS', '半导体放电管', '浪涌保护器', '玻璃保险丝', '汽车保险丝', '恒流二极管', '雪崩二极管',
  ],
  memory_rtc_security: [
    'NOR FLASH SPI', 'W25Q16', 'W25Q32', 'W25Q64', 'W25Q128', 'W25Q256', 'GD25Q', 'MX25L', 'P25Q', 'BY25Q', 'XT25F',
    'NAND FLASH SPI', 'W25N01', 'GD5F1G', 'EEPROM I2C', 'EEPROM SPI', 'AT24C02', 'AT24C08', 'AT24C32', 'AT24C64', 'AT24C256', 'BL24C', 'M24C', '25LC',
    'FRAM 铁电存储器', 'FM24CL', 'MB85RC', 'MB85RS', 'PSRAM 伪静态', 'APS6404', 'ESP-PSRAM', 'SRAM 静态存储器',
    'SDRAM', 'W9825G6', 'IS42S', 'DDR3', 'DDR4', 'eMMC 存储',
    '实时时钟 RTC', 'DS3231', 'DS1302', 'PCF8563', 'PCF85063', 'BM8563', 'RX8025', 'SD3078', '加密认证芯片', 'ATECC608',
    // Wave 2 深度扩编
    '安全验证 加密芯片', 'SD NAND', 'LPDDR4', 'MRAM 磁阻存储', 'Parallel NOR FLASH', 'OTP 存储器', '电池备份 SRAM', 'EEPROM Microwire', 'I2C 实时时钟', '温补 RTC',
  ],
  connectors_electromech: [
    'TYPE-C 母座 16P', 'TYPE-C 母座 24P', 'TYPE-C 6P', 'USB-A 母座', 'Micro USB', 'Mini USB',
    'FPC 连接器 0.5mm', 'FPC 连接器 1.0mm', '板对板连接器 0.5mm', '板对板连接器 0.8mm',
    'XH2.54 针座', 'PH2.0 针座', 'GH1.25 针座', 'SH1.0 针座', 'MX1.25 针座', 'ZH1.5 针座', 'HY2.0 针座', 'VH3.96',
    '排针 2.54mm', '排母 2.54mm', '排针 1.27mm', '排母 1.27mm', '简牛座 牛角座', '贴片排针',
    'SMA 射频连接器', 'IPEX 天线座', 'BNC 连接器', 'MMCX 连接器',
    'RJ45 网络接口', '带变压器 RJ45', '网络变压器 H1102', 'HDMI 母座', 'Mini HDMI', 'TF 卡座 MicroSD', 'SIM 卡座',
    '3.5mm 音频座', 'DC 电源插座 DC-005', '接线端子 3.81mm', '接线端子 5.08mm', 'KF301 接线端子', 'XT30 XT60 连接器',
    '轻触开关 贴片', '侧按轻触开关', '拨动开关', '拨码开关', '船型开关', '旋转编码器 EC11', '五向导航开关', '按键开关',
    '贴片蜂鸣器', '有源蜂鸣器', '电池座 18650', '纽扣电池座 CR2032', '弹簧针 Pogo Pin', '贴片 LED 0603', '贴片 LED 0402', 'RGB LED 0603', '红外发射管 接收管',
    // Wave 2 深度扩编（含刚新映射的高频连接器与开关品类！）
    'RF 射频同轴连接器', '电池底座', 'DC 电源连接器', '船型开关', '多向开关', '拨轮开关', '蜂鸣器', '旋转编码器',
    'M.2 连接器', 'PCIe 连接器', 'SATA 连接器', 'D-SUB DB9 连接器', '航空插头 GX16', '香蕉插座', '测试点 贴片',
    '屏蔽罩 射频', '散热片 TO-220', '保险丝座', 'IC 插座 DIP', '拨动开关 贴片', '微动开关', '金属按键开关', '贴片 LED 0805', '大功率 LED', '数码管 0.36',
  ],
};

function parseArgs(argv) {
  const args = {
    dbPath: path.join(repoRoot, 'data', 'memory', 'parts-memory.db'),
    cacheFile: path.join(repoRoot, 'tmp', 'lcsc-harvest', 'catalog-code-cache.json'),
    progressFile: path.join(repoRoot, 'tmp', 'lcsc-harvest', 'pro-active-progress.json'),
    maxDbMb: 500,
    softMb: 0,
    maxPages: 10,
    maxPerSeries: 14,
    concurrency: 2,
    delayMs: 320,
    limit: 0,
    pack: true,
    compactFts: true,
    resetProgress: false,
  };
  for (let i = 2; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--db' && argv[i + 1]) args.dbPath = path.resolve(argv[++i]);
    else if (a === '--max-db-mb' && argv[i + 1]) args.maxDbMb = Math.max(50, Number(argv[++i]) || 500);
    else if (a === '--soft-mb' && argv[i + 1]) args.softMb = Math.max(50, Number(argv[++i]) || 0);
    else if (a === '--max-pages' && argv[i + 1]) args.maxPages = Math.max(1, Math.min(50, Number(argv[++i]) || 10));
    else if (a === '--max-per-series' && argv[i + 1]) args.maxPerSeries = Math.max(0, Number(argv[++i]) || 0);
    else if (a === '--concurrency' && argv[i + 1]) args.concurrency = Math.max(1, Math.min(4, Number(argv[++i]) || 2));
    else if (a === '--delay-ms' && argv[i + 1]) args.delayMs = Math.max(180, Number(argv[++i]) || 320);
    else if (a === '--limit' && argv[i + 1]) args.limit = Math.max(0, Number(argv[++i]) || 0);
    else if (a === '--no-pack') args.pack = false;
    else if (a === '--no-compact-fts') args.compactFts = false;
    else if (a === '--reset-progress') args.resetProgress = true;
  }
  return args;
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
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

function loadCatalogNameMap(dbPath, cacheFile) {
  const map = new Map();
  if (fs.existsSync(cacheFile)) {
    try {
      const saved = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
      for (const [k, v] of Object.entries(saved)) {
        if (k && typeof v === 'string' && v) map.set(k, v);
      }
    } catch {
      // ignore
    }
  }
  if (fs.existsSync(dbPath)) {
    const ro = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const rows = ro
        .prepare(
          "SELECT catalog_name, catalog_code, COUNT(*) AS c FROM parts WHERE catalog_name <> '' AND catalog_code <> '' GROUP BY catalog_name, catalog_code ORDER BY c DESC",
        )
        .all();
      for (const r of rows) {
        const k = String(r.catalog_name).trim();
        const v = String(r.catalog_code).trim();
        if (k && v && !map.has(k)) map.set(k, v);
      }
    } finally {
      ro.close();
    }
  }
  return map;
}

function saveCatalogNameMap(map, cacheFile) {
  try {
    fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
    fs.writeFileSync(cacheFile, JSON.stringify(Object.fromEntries(map.entries()), null, 2));
  } catch {
    // ignore
  }
}

function buildInterleavedTasks(maxPages, completedSet) {
  const bucketEntries = Object.entries(DOMAIN_BUCKETS);
  const maxKwLen = Math.max(...bucketEntries.map(([, list]) => list.length));
  const interleaved = [];
  const seenKw = new Set();
  for (let idx = 0; idx < maxKwLen; idx += 1) {
    for (const [bucket, list] of bucketEntries) {
      if (idx < list.length) {
        const kw = list[idx];
        if (!seenKw.has(kw)) {
          seenKw.add(kw);
          interleaved.push({ kw, bucket });
        }
      }
    }
  }
  const tasks = [];
  for (let page = 1; page <= maxPages; page += 1) {
    for (const item of interleaved) {
      const key = `${item.kw}\t${page}`;
      if (!completedSet.has(key)) {
        tasks.push({ kw: item.kw, bucket: item.bucket, page, key });
      }
    }
  }
  return tasks;
}

async function main() {
  const args = parseArgs(process.argv);
  const store = new catalogMod.LcscCatalogStore({ dbPath: args.dbPath });
  store.db.exec('PRAGMA busy_timeout = 15000;');
  const resolvedDbPath = store.dbPath;
  const softByteLimit =
    args.softMb > 0
      ? Math.floor(args.softMb * 1024 * 1024)
      : Math.floor(args.maxDbMb * 0.91 * 1024 * 1024);

  let closed = false;
  const closeStore = () => {
    if (!closed) {
      closed = true;
      store.close();
    }
  };

  let stopRequested = false;
  const onSig = (sig) => {
    if (stopRequested) {
      closeStore();
      process.exit(130);
    }
    stopRequested = true;
    console.log(`\n[signal] 收到 ${sig}，正在安全收尾、重建索引并封包...`);
  };
  process.on('SIGINT', () => onSig('SIGINT'));
  process.on('SIGTERM', () => onSig('SIGTERM'));

  const catalogNameMap = loadCatalogNameMap(resolvedDbPath, args.cacheFile);
  const unresolvedCatFails = new Map();
  const skippedUnknownCatNames = new Map();
  let catLookupCooldownUntil = 0;
  let catLookupsDone = 0;

  const resolveCatalogCode = async (catName, sampleCode, sampleItemId) => {
    if (!catName) return '';
    if (catalogNameMap.has(catName)) return catalogNameMap.get(catName);
    if (Date.now() < catLookupCooldownUntil) {
      skippedUnknownCatNames.set(catName, (skippedUnknownCatNames.get(catName) ?? 0) + 1);
      return '';
    }
    const failCnt = unresolvedCatFails.get(catName) ?? 0;
    if (failCnt >= 2) {
      skippedUnknownCatNames.set(catName, (skippedUnknownCatNames.get(catName) ?? 0) + 1);
      return '';
    }
    try {
      const diag = await officialMod.fetchOfficialPartWithDiag(sampleCode, {
        itemId: sampleItemId > 0 ? sampleItemId : undefined,
        timeoutMs: 10_000,
        maxAttempts: 1,
        skipEasyedaFallback: true,
      });
      catLookupsDone += 1;
      if (diag.wafBlocked || diag.rateLimited) {
        catLookupCooldownUntil = Date.now() + 5 * 60_000;
        console.log(`[cat-resolve] 未知品类反查命中短暂风控，冷却 5 分钟后再试（当前已有 ${catalogNameMap.size} 个品类映射）`);
        skippedUnknownCatNames.set(catName, (skippedUnknownCatNames.get(catName) ?? 0) + 1);
        return '';
      }
      if (diag.part?.catalogCode && diag.part.catalogCode !== '01171609') {
        catalogNameMap.set(catName, diag.part.catalogCode);
        saveCatalogNameMap(catalogNameMap, args.cacheFile);
        console.log(`[cat-resolve] 映射新官方品类: "${catName}" -> ${diag.part.catalogCode} (总计 ${catalogNameMap.size} 类)`);
        return diag.part.catalogCode;
      }
    } catch {
      // ignore
    }
    unresolvedCatFails.set(catName, failCnt + 1);
    skippedUnknownCatNames.set(catName, (skippedUnknownCatNames.get(catName) ?? 0) + 1);
    return '';
  };

  // 加载进度断点
  const completedTasks = new Set();
  const exhaustedKeywords = new Set();
  if (!args.resetProgress && fs.existsSync(args.progressFile)) {
    try {
      const saved = JSON.parse(fs.readFileSync(args.progressFile, 'utf8'));
      for (const k of saved.completed || []) completedTasks.add(k);
      for (const kw of saved.exhausted || []) exhaustedKeywords.add(kw);
    } catch {
      // ignore
    }
  }
  const saveProgress = () => {
    try {
      fs.mkdirSync(path.dirname(args.progressFile), { recursive: true });
      fs.writeFileSync(
        args.progressFile,
        JSON.stringify({
          updatedAt: new Date().toISOString(),
          completed: Array.from(completedTasks),
          exhausted: Array.from(exhaustedKeywords),
        }),
      );
    } catch {
      // ignore
    }
  };

  // 预加载已有 lcsc_id 与子系列计数
  const existingIds = new Set();
  const subSeriesCounts = new Map();
  {
    const ro = new DatabaseSync(resolvedDbPath, { readOnly: true });
    try {
      for (const r of ro.prepare('SELECT lcsc_id FROM parts').all()) {
        existingIds.add(String(r.lcsc_id));
      }
      for (const r of ro.prepare("SELECT series_id, COUNT(*) AS c FROM parts WHERE series_id <> '' GROUP BY series_id").all()) {
        subSeriesCounts.set(String(r.series_id), Number(r.c ?? 0));
      }
    } finally {
      ro.close();
    }
  }
  const upgradeTierStmt = store.db.prepare(
    "UPDATE parts SET library_type = ? WHERE lcsc_id = ? AND ((? = 'basic' AND library_type <> 'basic') OR (? = 'preferred' AND library_type IN ('unknown', 'extended')))",
  );

  const beforeStats = store.getStats();
  const tasks = buildInterleavedTasks(args.maxPages, completedTasks);
  console.log(
    `[active-pro] 启动 | DB=${resolvedDbPath} | 初始料=${beforeStats.totalParts} (${(getDbTotalBytes(resolvedDbPath) / 1048576).toFixed(1)} MB) | 品类表=${catalogNameMap.size} | 待翻页任务=${tasks.length} | 目标停机线=${Math.round(softByteLimit / 1048576)} MB`,
  );

  let rateLimitHits = 0;
  let tripped = false;
  let stoppedBySize = false;
  let requests = 0;
  let added = 0;
  let skippedExisting = 0;
  let skippedQuota = 0;
  let skippedPassive = 0;
  let skippedUnknownCat = 0;
  let skippedJunk = 0;
  let tierUpgraded = 0;
  let taskCursor = 0;
  const domainAdded = new Map();
  const t0 = Date.now();

  async function fetchProPage(keyword, currPage, pageSize = 30) {
    if (tripped || stoppedBySize || stopRequested) return { list: [], total: 0 };
    const url = `https://pro.lceda.cn/api/eda/product/search?keyword=${encodeURIComponent(keyword)}&pageSize=${pageSize}&currPage=${currPage}`;
    for (let attempt = 0; attempt < 4; attempt += 1) {
      try {
        const res = await fetch(url, {
          headers: {
            'User-Agent': BROWSER_UA,
            Referer: 'https://pro.lceda.cn/',
            Accept: 'application/json,text/plain,*/*',
          },
          signal: AbortSignal.timeout(15_000),
        });
        if (res.status === 403 || res.status === 405 || res.status === 429) {
          rateLimitHits += 1;
          if (rateLimitHits >= 6) {
            tripped = true;
            console.warn(`[active-pro] 触发风控熔断 (HTTP ${res.status} x ${rateLimitHits})，安全停机保存断点`);
            return { list: [], total: 0 };
          }
          await sleep(2500 * (attempt + 1));
          continue;
        }
        if (!res.ok) {
          await sleep(800 * (attempt + 1));
          continue;
        }
        const txt = await res.text();
        if (!txt.trim().startsWith('{')) {
          rateLimitHits += 1;
          if (rateLimitHits >= 6) {
            tripped = true;
            console.warn('[active-pro] 触发非 JSON 页面熔断，安全停机保存断点');
            return { list: [], total: 0 };
          }
          await sleep(2000 * (attempt + 1));
          continue;
        }
        const json = JSON.parse(txt);
        const list = Array.isArray(json?.result?.productList) ? json.result.productList : [];
        const total = Number(json?.result?.total ?? list.length);
        rateLimitHits = Math.max(0, rateLimitHits - 1);
        return { list, total };
      } catch {
        await sleep(700 * (attempt + 1));
      }
    }
    return { list: [], total: 0 };
  }

  function buildOfficialPartFromPro(raw, catCode) {
    const code = String(raw.code ?? raw.number ?? '').trim().toUpperCase();
    if (!LCSC_RE.test(code) || PSEUDO_C99_RE.test(code)) return null;
    if (String(raw.eciOrMro ?? '').toLowerCase() === 'mro') return null;

    const model = String(raw.model ?? '').trim();
    if (!model) return null;

    const devAttrs =
      raw.device_info && typeof raw.device_info === 'object' && raw.device_info.attributes && typeof raw.device_info.attributes === 'object'
        ? raw.device_info.attributes
        : {};
    const partClass = String(raw['JLCPCB Part Class'] ?? devAttrs['JLCPCB Part Class'] ?? '').toLowerCase();
    const libraryType = partClass.includes('basic') || partClass.includes('基础')
      ? 'basic'
      : partClass.includes('prefer') || partClass.includes('优选')
        ? 'preferred'
        : 'extended';

    const pkg = String(raw.standard ?? devAttrs['Supplier Footprint'] ?? '').trim();
    const brand = String(raw.brandName ?? devAttrs['Manufacturer'] ?? '').trim();
    const catName = String(raw.catalogName ?? '').trim();
    const catNameEn = String(raw.catalogNameEn ?? '').trim();
    const itemId = Number(raw.id ?? 0);
    const stock = Number(raw.stockNumber ?? 0);
    const priceList = Array.isArray(raw.priceList) ? raw.priceList : [];
    const unitPrice = priceList.length > 0 && Number(priceList[0]?.price) > 0 ? Number(priceList[0].price) : undefined;

    const attrs = [];
    let featuresText = '';
    for (const [k, v] of Object.entries(devAttrs)) {
      if (META_SKIP_KEYS.has(k)) continue;
      const val = typeof v === 'string' ? v.trim() : typeof v === 'number' ? String(v) : '';
      if (!val || val === '-' || val === '--') continue;
      if (k === 'Features' || k === '功能特性') featuresText = val;
      attrs.push({ code: k, name: k, value: val });
    }

    const rawName = String(raw.name ?? '').trim();
    const desc = [rawName, featuresText].filter(Boolean).join(' | ');
    if (attrs.length < 2 && !desc) return null;

    const bullets = [];
    if (featuresText) {
      for (const seg of featuresText.split(/[；;]/)) {
        const s = seg.trim();
        if (s) bullets.push(s);
      }
    }
    if (bullets.length === 0 && rawName) bullets.push(rawName);

    const rawPdf = typeof raw.pdfFileUrl === 'string' ? raw.pdfFileUrl.trim() : '';
    const datasheetUrl = rawPdf
      ? /^https?:\/\//i.test(rawPdf)
        ? rawPdf
        : `https://atta.szlcsc.com${rawPdf.startsWith('/') ? '' : '/'}${rawPdf}`
      : '';

    return {
      part: {
        lcscId: code,
        itemId: Number.isFinite(itemId) && itemId > 0 ? itemId : 0,
        catalogCode: catCode,
        catalogName: catName,
        catalogNameEn: catNameEn,
        productModel: model,
        productName: rawName || model,
        package: pkg,
        description: desc,
        featureBullets: bullets,
        stock: Number.isFinite(stock) ? stock : 0,
        ...(unitPrice !== undefined ? { unitPrice } : {}),
        libraryType,
        brand,
        attrs,
        datasheetUrl,
        fetchedAt: Date.now(),
      },
      extra: {
        library_type: libraryType,
        unit_price: unitPrice,
        package: pkg,
        source: 'pro_lceda_active_harvest',
      },
    };
  }

  function checkSizeLimit() {
    const totalBytes = getDbTotalBytes(resolvedDbPath);
    if (totalBytes < softByteLimit) return false;
    try {
      store.checkpointPassive();
    } catch {
      // ignore
    }
    const mainBytes = getDbFileBytes(resolvedDbPath);
    const totalAfter = getDbTotalBytes(resolvedDbPath);
    if (mainBytes >= softByteLimit || totalAfter >= softByteLimit * 1.03) {
      stoppedBySize = true;
      console.log(
        `[limit] DB main=${(mainBytes / 1048576).toFixed(1)}MB total=${(totalAfter / 1048576).toFixed(1)}MB >= 安全停机线 ${(softByteLimit / 1048576).toFixed(0)}MB，自动停止采集！`,
      );
      return true;
    }
    return false;
  }

  async function worker() {
    while (taskCursor < tasks.length && !tripped && !stoppedBySize && !stopRequested && (args.limit === 0 || added < args.limit)) {
      const task = tasks[taskCursor++];
      if (exhaustedKeywords.has(task.kw)) continue;

      const { list, total } = await fetchProPage(task.kw, task.page, 30);
      requests += 1;
      if (tripped || stoppedBySize || stopRequested) break;

      let addedThisPage = 0;
      for (const raw of list) {
        if ((args.limit > 0 && added >= args.limit) || stoppedBySize || stopRequested) break;
        const code = String(raw.code ?? raw.number ?? '').trim().toUpperCase();
        if (!LCSC_RE.test(code) || PSEUDO_C99_RE.test(code)) {
          skippedJunk += 1;
          continue;
        }
        if (String(raw.eciOrMro ?? '').toLowerCase() === 'mro') {
          skippedJunk += 1;
          continue;
        }

        const devAttrs =
          raw.device_info && typeof raw.device_info === 'object' && raw.device_info.attributes
            ? raw.device_info.attributes
            : {};
        const partClass = String(raw['JLCPCB Part Class'] ?? devAttrs['JLCPCB Part Class'] ?? '').toLowerCase();
        const tier = partClass.includes('basic') || partClass.includes('基础')
          ? 'basic'
          : partClass.includes('prefer') || partClass.includes('优选')
            ? 'preferred'
            : 'extended';

        if (existingIds.has(code)) {
          skippedExisting += 1;
          if (tier === 'basic' || tier === 'preferred') {
            try {
              const chg = upgradeTierStmt.run(tier, code, tier, tier);
              if (chg?.changes > 0) tierUpgraded += 1;
            } catch {
              // ignore
            }
          }
          continue;
        }

        const catName = String(raw.catalogName ?? '').trim();
        const catCode = await resolveCatalogCode(catName, code, Number(raw.id ?? 0));
        if (!catCode || catCode === '01171609') {
          skippedUnknownCat += 1;
          continue;
        }

        // 避免无源电阻/电容挤占主动件配额（基础/优选库除外）
        if ((catCode.startsWith('0101') || catCode.startsWith('0102')) && tier === 'extended') {
          skippedPassive += 1;
          continue;
        }

        // 非基础/优选库且零库存的连接器/普通分立件跳过；核心 IC / 传感器 / 晶振 / MCU 即使暂时缺货若参数完整也保留
        const stock = Number(raw.stockNumber ?? 0);
        if (
          stock <= 0 &&
          tier === 'extended' &&
          (catCode.startsWith('0113') || catCode.startsWith('0104') || catCode.startsWith('0105'))
        ) {
          skippedJunk += 1;
          continue;
        }

        const mapped = buildOfficialPartFromPro(raw, catCode);
        if (!mapped) {
          skippedJunk += 1;
          continue;
        }

        const sm = parserMod.extractSeriesMetadata(mapped.part.catalogCode, mapped.part.productModel, mapped.part.attrs);
        if (args.maxPerSeries > 0 && !sm.isPassive && sm.seriesId && tier === 'extended') {
          const curCnt = subSeriesCounts.get(sm.seriesId) ?? 0;
          if (curCnt >= args.maxPerSeries) {
            skippedQuota += 1;
            continue;
          }
          subSeriesCounts.set(sm.seriesId, curCnt + 1);
        }

        try {
          store.upsertOfficialPart(mapped.part, mapped.extra);
          existingIds.add(code);
          added += 1;
          addedThisPage += 1;
          domainAdded.set(task.bucket, (domainAdded.get(task.bucket) ?? 0) + 1);
        } catch (err) {
          skippedJunk += 1;
          if (skippedJunk <= 5) console.warn(`[upsert-err] ${code}:`, err?.message || err);
        }

        if (added % 1000 === 0) {
          try {
            store.checkpointPassive();
          } catch {
            // ignore
          }
        }
        if (added % 100 === 0 && checkSizeLimit()) {
          break;
        }
      }

      completedTasks.add(task.key);
      if (list.length < 25 || task.page * 30 >= total || (task.page >= 2 && addedThisPage < 2 && list.length < 30)) {
        exhaustedKeywords.add(task.kw);
      }

      if (requests % 40 === 0) {
        saveProgress();
        const sec = (Date.now() - t0) / 1000;
        const rate = added / Math.max(1, sec);
        const curMb = (getDbTotalBytes(resolvedDbPath) / 1048576).toFixed(1);
        const topDomains = Array.from(domainAdded.entries())
          .sort((a, b) => b[1] - a[1])
          .slice(0, 6)
          .map(([k, v]) => `${k.split('_')[0]}=${v}`)
          .join(' ');
        console.log(
          `[progress] req=${requests}/${tasks.length} (p${task.page}) | +${added}颗 (总=${existingIds.size}) | skip:exist=${skippedExisting},quota=${skippedQuota},pass=${skippedPassive},unkCat=${skippedUnknownCat} | tierUp=${tierUpgraded} | ${curMb}MB | ${rate.toFixed(1)}/s | ${topDomains}`,
        );
      }

      await sleep(args.delayMs);
    }
  }

  try {
    await Promise.all(Array.from({ length: args.concurrency }, () => worker()));
    saveProgress();
    saveCatalogNameMap(catalogNameMap, args.cacheFile);

    console.log('[finalize] 正在重建全量有源 + 无源系列索引 (rebuildSeriesIndex)...');
    const rebuilt = store.rebuildSeriesIndex();
    console.log('[finalize] 系列索引重建完成:', rebuilt);

    if (args.compactFts) {
      const ftsRes = store.rebuildCompactFts({ purgeCustomerSmt: true });
      console.log('[finalize] FTS 紧凑重建完成:', ftsRes);
    }

    const afterStats = store.getStats();
    const sec = ((Date.now() - t0) / 1000).toFixed(1);
    console.log(`[done] 耗时 ${sec}s | 请求=${requests} | 新增=${added} | 已有跳过=${skippedExisting} | 配额跳过=${skippedQuota} | 未知品类跳过=${skippedUnknownCat} | 新映射品类=${catLookupsDone} | 库等级升级=${tierUpgraded}`);
    console.log('[domains]', Object.fromEntries(Array.from(domainAdded.entries()).sort((a, b) => b[1] - a[1])));
    if (skippedUnknownCatNames.size > 0) {
      const topUnk = Array.from(skippedUnknownCatNames.entries())
        .sort((a, b) => b[1] - a[1])
        .slice(0, 20);
      console.log('[unknown-cats top20]', Object.fromEntries(topUnk));
    }
    console.log('[stats]', afterStats);
    closeStore();

    if (args.pack) {
      const packDb = new DatabaseSync(resolvedDbPath);
      try {
        packDb.exec("INSERT INTO parts_fts(parts_fts) VALUES('optimize');");
        packDb.exec("INSERT INTO parts_series_fts(parts_series_fts) VALUES('optimize');");
        packDb.exec('ANALYZE;');
        packDb.exec('PRAGMA wal_checkpoint(TRUNCATE);');
        packDb.exec('PRAGMA journal_mode = DELETE;');
        packDb.exec('VACUUM;');
      } finally {
        packDb.close();
      }
      const finalMb = (fs.statSync(resolvedDbPath).size / 1048576).toFixed(2);
      console.log(
        `单文件打包完成: ${resolvedDbPath} -> ${finalMb} MB (上限 ${args.maxDbMb} MB, ${Number(finalMb) <= args.maxDbMb ? 'PASS' : 'EXCEEDED'})`,
      );
    }
  } finally {
    closeStore();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
