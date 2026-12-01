# ENV 配置

本机账号配置放在项目根目录 `.env`，可提交的空白模板为 `.env.example`。
模板不包含真实凭据；不要提交本机配置。

## 字段

| 用途 | 字段 | 当前行为 |
| --- | --- | --- |
| Wi-Fi | `WIFI_SSID`、`WIFI_PASSWORD` | 无已保存网络时的可选默认值 |
| IoT 开关 | `IOT_UPLOAD_ENABLED` | `1` 开启 Azure 录制遥测；空或 `0` 关闭，不分配缓存、不连接云端 |
| IoT 服务 | `IOT_ENDPOINT`、`IOT_DEVICE_ID`、`IOT_USERNAME`、`IOT_PASSWORD`、`IOT_TOKEN` | Azure IoT Hub 直连 MQTT/TLS，见下节 |
| OSS 目标 | `OSS_ENDPOINT`、`OSS_BUCKET`、`OSS_REGION`、`OSS_FIT_PREFIX` | 上传目标预留，建议限定到 `fit/` 前缀 |
| 设备上传 | `OSS_SIGN_URL_ENDPOINT`、`OSS_FIT_UPLOAD_URL` | 后端签名服务或短期预签名上传 URL，未实现上传客户端 |
| 主机/后端 OSS 凭据 | `OSS_ACCESS_KEY_ID`、`OSS_ACCESS_KEY_SECRET`、`OSS_SECURITY_TOKEN` | 仅留在主机，明确不生成进固件 |
| 固件下载 | `FIRMWARE_MANIFEST_URL`、`FIRMWARE_DOWNLOAD_URL`、`FIRMWARE_EXPECTED_SHA256` | 下载与校验配置预留，未启用 OTA |

OSS 和固件 URL 必须为 HTTPS，不允许把账号密码写进 URL 的用户信息段。
预签名 URL 可以包含查询参数；它也是敏感信息，且通常有有效期。
`FIRMWARE_EXPECTED_SHA256` 非空时必须是 64 位十六进制摘要。
SHA256 只能验证内容完整性，不能代替可信签名和版本回滚保护。

## 加载方式

1. 编译时读取 `.env`，同名进程环境变量优先，可用于 CI 注入。
2. 构建钩子生成 `.pio/build/esp32s3/generated/aero_env_config.h`，仅包含明确允许的设备字段。
3. 固件通过 `src/env_settings.h` 的 `EnvSettings` 接口读取配置。
4. Wi-Fi 优先使用 `aero-links` 中保存的网络，其次兼容旧 `aero-wifi`，最后才使用 ENV 默认值。
5. 成功的配网连接仍按现有机制保存；ENV 不覆盖 ESPTouch 配网结果。

修改 `.env` 后需重新编译，再按授权的应用区烧录流程部署；这是编译配置，不是设备上的实时设置文件。
缺少 `.env` 时字段为空，不强制联网。构建钩子不打印配置值。
支持 `KEY=value` 和带引号的字符串、整行 `#` 注释；不执行 shell，不展开 `$VAR`。
密码中需要保留首尾空格或引号时使用引号。多行 PEM 等内容应使用独立文件，不能放在单行 ENV 字段中。

## Azure IoT Hub 录制上传

实现路径 A（直连 Hub），不包含 DPS、WebSocket 443、X.509 客户端认证或设备端
密钥续签。服务端证书通过内置 DigiCert Global Root G2 验证，端口 8883，
MQTT 3.1.1、QoS 1、Keep-Alive 240 秒、持久会话。不会关闭证书或主机名校验。

### 后台参数对应关系

| Azure 设备页面 | `.env` |
| --- | --- |
| HostName | `IOT_ENDPOINT`，仅主机名，如 `example.azure-devices.net`，不带协议和端口；启用时统一为小写 |
| Device ID（设备 ID） | `IOT_DEVICE_ID` |
| 主密钥 / 辅助密钥 | 不直接填写；任选一个设备级密钥用于在可信主机生成 SAS |
| 主连接字符串 / 辅助连接字符串 | 不直接填写；其中 `HostName` 和 `DeviceId` 分别对应上述两项，`SharedAccessKey` 是设备密钥，不是 SAS |
| 生成的 SAS Token | `IOT_TOKEN`；也兼容填到 `IOT_PASSWORD`，但 `IOT_TOKEN` 优先 |
| MQTT 用户名 | `IOT_USERNAME` 可留空，由固件按 HostName 与 DeviceId 生成 |

不要使用 Hub 级 `iothubowner` 连接字符串或带 `skn` 的共享策略令牌。
主/辅助是轮换用的两套等价凭据，选择一套即可，不要混用不同设备的参数。
设备 ID 当前支持字母、数字、`_`、`-`、`.`、`:`，最长 128 字节。

```dotenv
IOT_UPLOAD_ENABLED=1
IOT_ENDPOINT=example.azure-devices.net
IOT_DEVICE_ID=example-device
IOT_USERNAME=
IOT_PASSWORD=
IOT_TOKEN="SharedAccessSignature sr=...&sig=...&se=..."
```

上面 SAS 是占位符，不能直接使用。可在已登录并有相应设备权限的可信主机上生成：

```sh
az iot hub generate-sas-token --hub-name <hub-name> --device-id <device-id> --duration 86400
```

只将结果中的完整 `SharedAccessSignature ...` 字符串填入本机 `.env`。
不要粘贴密钥、连接字符串或令牌到聊天、日志或 Git；编译固件中仍包含设备认证信息。
SAS 需要覆盖录制和补传时段，建议按实际需要选择短期有效期；过期前 60 秒暂停上传并提示。
当前需更新 `.env` 后重新编译部署，**尚不支持自动续签或在线更换令牌**；
更新部署引发的重启会丢失内存积压，不能把重新烧录当作无损续签。

### 上传和补传边界

- 只缓存 `RideRecorder::accept()` 接受的 1 Hz 有效记录。等待启动、未录制、
  停止录制或被记录有效性规则拒绝的样本，不生成新遥测；本地 CSV/FIT 不受网络失败影响。
- Wi-Fi 已连接且 NTP 已同步后才启动云连接。Wi-Fi 关闭或无网络时仍缓存录制数据。
- 缓存按先入先出补传；收到 QoS 1 PUBACK 才删除队首。每次仅一条在途，
  补传不受新增采样的 1 Hz 节拍限制；停止记录后只要设备保持开机联网，积压继续上传。
- QoS 1 可能产生重复数据，消费端按 `message_id` 去重。PUBACK 只表示 Hub 接收，
  不代表业务数据库已落库。
- 12 小时为最多 **43,200 条未确认样本**（约 2.2 MiB PSRAM），而非到期删除旧记录。
  满时保留旧数据，拒绝新增云样本，并在运行日志和屏幕明确提示；本地记录继续。
  恢复接收时再次提示；已拒绝的云样本不会从 SD 自动恢复。
- 缓存仅在内存，关机、复位、掉电均丢失未确认云数据；不会延迟关机等待云端。
  PSRAM 分配或任务创建失败时禁用本次云上传并提示，不退化成更小的静默缓存。

### 遥测 JSON（schema 1）

Topic 为 `devices/<device-id>/messages/events/$.ct=application%2Fjson&$.ce=utf-8`。
每条包含：

| 字段 | 含义 |
| --- | --- |
| `message_id` / `session_id` | 开机随机标识、录制随机标识和样本序号组成，重发保持不变 |
| `sequence` / `uptime_ms` | 本次录制接受样本的序号 / 开机毫秒计数 |
| `utc_s` / `utc_trusted` | 与记录时间锚点换算的 UTC 秒 / 是否来自真实 GPS 或网络授时 |
| `power_w` / `cadence_rpm` | 功率 W / 踏频 rpm |
| `speed_mps` / `airspeed_mps` | 地速 m/s / 传感器相对风速 m/s，两者不替换 |
| `yaw_deg` / `head_posture_deg` | 原记录偏航角 / 头盔 IMU 原始 pitch 的窗口均值，单位度；不是标定后的解剖角或躯干实测角 |
| `air_density_kg_m3` / `power_source` | 空气密度 kg/m³ / 原记录功率来源 ID |

有效零值保留，不把缺失值补成零。原始浮点值按 9 位有效数字序列化。
离线期间使用默认日期的记录标记 `utc_trusted=false`，后续 NTP 同步不会改写已缓存数据的时间。
配置校验或网络错误不打印凭据；`[IoT]` 运行日志可用于区分连接、认证、满额和重试状态。

```sh
~/.platformio/penv/bin/pio run -e esp32s3
```

## 安全边界

- `.env` 及其本地变体被 Git 和 Docker 构建上下文忽略，模板例外；本机和生成头文件使用仅所有者读写权限。
- 不要提交密码、AccessKey、STS Token、预签名 URL 或带凭据的构建产物；忽略规则不能移除已经提交的凭据。
- 忽略规则、文件权限和字符编码都不是加密。实际使用的设备凭据仍可能从固件或设备中提取。
- 不向设备下发长期云管理密钥。FIT 上传优先由可信后端签发限制对象路径、权限和有效期的凭证。
- 当前分区表只有一个应用分区，尚不具备常规双分区 OTA 的部署条件。固件下载不等于自动更新；后续必须单独实现可信校验、安全安装和相应分区迁移。

## 验证

`test/host/test_env_config.py` 检查默认值、CI 覆盖、字符与长度、HTTPS/SHA256、云密钥隔离、删除配置后的清空以及 C++11 头文件编译。
ENV 测试已加入 `sh test/run.sh host` 和 `all`，单独报告可运行：

```sh
docker run --rm -v "$PWD:/project" aeroprobe-idf-test:4.4.6 /opt/pytest-venv/bin/python -m pytest -q test/host/test_env_config.py --junitxml=test/results/env-config.xml
```