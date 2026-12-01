# storage-iscsi-alua-path-validator

验证 iSCSI ALUA 路径、优先级和切换。

> **重要：本项目不连接真实存储。** 它是一个纯内存的事件驱动模拟器，
> 不建立 iSCSI 会话、不发送 SCSI 命令、不操作 device-mapper/multipathd。
> 所有 target port group、路径、I/O 和切换事件都来自 JSON 场景输入，
> 用于离线验证 ALUA 状态机与多路径策略的正确性（Node.js 24.16.0）。

## 背景

iSCSI 多路径使用 ALUA 时，典型问题包括：

- target 把一条路径标记为 `active_non_optimized`，initiator 仍持续向它发送 I/O；
- target port group 切换（implicit/explicit failover）后，旧路径没有及时失效；
- 迟到的旧状态报告（RTPG 结果晚到）把端口组状态回滚；
- 切换窗口内部分 I/O 在旧路径上"迟到完成"，与重试产生重复 I/O。

本模拟器把上述行为建模为事件流，计算每条路径的可用性和切换时间，
并输出错误路径、重复 I/O 和恢复顺序。

## 运行

```bash
node --test                                # 运行全部测试
node src/cli.js scenarios/switchover.json  # 运行示例场景，输出 JSON 报告
```

## 场景输入

场景是一个 JSON 对象：`config` 描述拓扑与策略，`events` 是事件流。

```jsonc
{
  "config": {
    "implicitDelay": 5,   // implicit failover：target 自主完成切换的耗时
    "explicitDelay": 12,  // explicit failover：initiator 发 SET TARGET PORT GROUPS 的耗时
    "retry": true,        // I/O 失败后是否在其他路径重试
    "tpgs": [
      { "id": "tpg1", "state": "active_optimized", "preferred": true },
      { "id": "tpg2", "state": "active_non_optimized" }
    ],
    "paths": [
      { "id": "path1", "tpg": "tpg1" },
      { "id": "path2", "tpg": "tpg2" }
    ]
  },
  "events": [
    { "type": "io", "t": 1, "id": "io-1", "duration": 20 },
    { "type": "failover", "t": 10, "mode": "implicit", "from": "tpg1", "to": "tpg2" },
    { "type": "tpgState", "t": 13, "tpg": "tpg1", "state": "active_optimized", "seq": 1 },
    { "type": "pathState", "t": 20, "path": "path1", "state": "up" },
    { "type": "ioComplete", "t": 18, "id": "io-1", "path": "path1" }
  ]
}
```

### 事件类型

| 类型 | 含义 |
| --- | --- |
| `io` | 提交 I/O；`path` 省略时由策略选路（optimized+preferred 优先），指定时模拟"initiator 坚持用某条路径" |
| `failover` | TPG 切换；`mode: implicit`（target 自主）或 `explicit`（initiator 发 STPG），旧组立即失效，新组在对应 delay 后变为 `active_optimized` |
| `tpgState` | 端口组状态报告；带 `seq`，`seq` 不大于已应用序号时视为**迟到的旧状态**并忽略 |
| `pathState` | 路径 `up`/`down` |
| `ioComplete` | target 侧迟到的完成通知，用于检测部分完成导致的重复 I/O |

ALUA 访问状态：`active_optimized`、`active_non_optimized`、`standby`、
`unavailable`、`offline`、`transitioning`。路径可用 = 路径 up 且所属 TPG
处于 optimized/non-optimized。

## 报告输出

| 字段 | 含义 |
| --- | --- |
| `errors` / `errorPaths` | 失败的 I/O 及涉及的**错误路径**（`path-unavailable`、`path-failed-mid-io`、`no-path-available`） |
| `duplicates` | **重复 I/O**：旧路径迟到完成且重试已在其他路径完成 |
| `violations` | 存在 optimized 路径时仍向 non-optimized 路径发 I/O（ALUA 允许但违反策略） |
| `staleStates` | 被忽略的迟到旧状态报告 |
| `recoveryOrder` | 路径恢复（重新可用）的先后顺序 |
| `failovers` | 每次切换的 `mode`、`failoverTime`（旧组失效到新 optimized 路径可用的时长）及窗口内 `ioErrors` |
| `pathAvailability` | 每条路径的可用性时间区间 |

## 测试覆盖

`test/alua.test.js`（`node --test`，Node 内置测试运行器）：

- implicit / explicit TPGS 切换与切换时间；
- 路径恢复顺序与可用性区间；
- 迟到的旧状态被识别为 stale 并忽略；
- non-optimized 路径上的 I/O 违规检测；
- 部分 I/O 迟到完成导致的重复 I/O；
- 切换窗口内的 I/O 错误计数。

## 代码结构

- `src/alua.js` — 核心模拟引擎（`AluaSimulator`），无外部依赖；
- `src/cli.js` — 场景文件运行器；
- `scenarios/switchover.json` — 示例：切换 + 旧状态晚到 + 部分完成；
- `test/alua.test.js` — 单元测试。
