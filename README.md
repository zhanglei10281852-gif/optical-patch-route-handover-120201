# 无源光路配线的闭环对测与分路接管（Node.js）

只模拟**不承载网络事务的无源光路**：项目只对接本地合成光端与事件日志，不连接任何真实设备、不发起网络请求。使用 Node.js 22、零运行时依赖（锁定环境见 `package-lock.json`）。

它把 `inputs/case.json` 这份离线资料变成一个可联调、可接管、可验收的事件驱动项目：

- 从**两端序号、选择器实际停位（detent）、发光标记（probe 源）、接收读回（loss）**解释路径；
- 严格执行“**两个头来自同一次测量才可作双向证据**”（同 token 且源/目的反向、方向互补、时段相符）；
- 处理**镜像装配**：`faceA=["A","B"]` 与 `faceB=["B","A"]` 使同一个字母在两个面指向不同实际分支；
- 在 `mirrored-unclear` 下保留候选连法歧义，已明确隔离的在营线路继续经营，**可能影响在用光路的操作一律不直接发出**；
- 管理唯一备用口 `RX` 的分时探测与实接容量、临时探头/展架争用、接管的**两端实际落位登记**、还口闸门与替代办法；
- 事件日志（JSONL）可持久化、可回放，下一位技师能接着利用确认过的事实；
- 新布线图与设备回报可随时导入；技师提交试测/接管/还口申请，使用方用 `status` 核对某路究竟接成功还是仍依赖另一端动作。

## 本地运行

使用 Node.js 22 和 npm 安装锁定环境、检查资料并运行全部测试：

```sh
npm ci --ignore-scripts --no-audit --no-fund
node inspect-inputs.mjs        # 资料入口检查（输出相对文件名与字节数）
npm test                       # node --test：资料检查 + 领域/CLI/剧本共 44 项
```

常用命令：

```sh
npm run analyze                # 开案路径解释与资料申请预审（等价 node bin/optical.mjs analyze）
npm run demo -- danger         # 打印“危险还口阻断 → 双端接管闭环”完整剧本与 34 项断言
npm run simulate -- all        # 三个内置分支剧本（danger / d2-branch / select-offline）
node bin/optical.mjs --help
```

可向检查入口传入另一个资料目录：`node inspect-inputs.mjs /path/to/inputs`。输出包含相对文件名及字节数，错误会附上文件名。

## 目录结构

```
bin/optical.mjs          CLI 可执行入口
src/case.mjs             case.json 读取、紧凑/对象事件归一化、导入载荷解析
src/evidence.mjs         双头双向关联、字母-面向-端口映射、候选布线图约束求解
src/world.mjs            事件溯源归约：选择器停位、设备在线、mount/park 台账、申请对账
src/policy.mjs           安全闸门：接管/还口预审、RX 排队、路线验收结论、替代办法
src/synthetic.mjs        合成光端：确定性双头 probe、本端落位 mount、归还 park
src/session.mjs          会话与 JSONL 持久化、submit probe/takeover/release
src/scenarios.mjs        内置分支剧本与不变量断言（demo/测试共用）
src/render.mjs           中文终端报告渲染
src/cli.mjs              命令解析与分发（可被测试以 main(argv, io) 调用）
src/index.mjs            库 API 桶导出
examples/                可直接 ingest 的设备回报与新布线图样例
test/                    领域、策略、工作流/CLI、剧本测试（node:test）
scripts/demo.mjs         叙事演示脚本
inputs/case.json         离线输入资料（唯一内置资料）
```

## 资料中的事实与结论（开案 `analyze` 已自动给出）

| 事实 | 结论 |
| --- | --- |
| `mount display1 L0 R0 @0`，资产 `display1.uses=[L0,R0]` | display1 是**已经开始用光**的在营展架，旧组 `L0↔R0` 是受保护服务路径 |
| `chooseAck near B p2 @3` + `peerLost far @3` + `detent near B p2 @4` | 命令回执/掉线都不等于切换；现行停位以 **detent B / p2** 为准，且被后续 detent 确认 |
| `controls.late = detent near A p1 @2` | 迟到的旧代次停位只入审计，**不回退** p2/B 现行事实 |
| t1 两头同 token，但时段 `[1,2]` vs `[4,5]`、代次 p1 vs p2 | **不能**作双向证据；损耗都是 2 的相似读数不能缝合两次测量 |
| t2 `L1↔RX` 窗 `[5,6]` p2 双头一致（损耗 3） | 有效双向证据；对应 `display2.backup=[L1,RX]`，是**第 1 个**验证的 RX 路 |
| t3 `L0↔RX` 窗 `[6,7]` p2 双头一致（损耗 2） | 有效双向证据；对应 `requests.moveDisplay1=[L0,RX]`，是**第 2 个**验证的 RX 路 |
| `labels.faceA=[A,B]`、`faceB=[B,A]` | B 在本地面指向 `L1`，在远端面指向 `R0`；同一字母是另一条实际分支 |
| `candidates` direct/mirrored + `localArt.mode=mirrored-unclear` | 硬证据不足以排除任一连法，映射保持 **ambiguous**；系统不凭字母动作 |
| RX 只有一个，t2/t3 时段首尾相接 | RX 可分时探测，但**只能服务一条实接线路**；临时探头与展架会争用同一口 |

因此对“另一路要不要等”的查询（`status --asset display1 --pair L0-RX`），系统回答：

- t3（display1 的 L0-RX）晚于 t2（display2 的 L1-RX）验证，而 t2 一路尚未接手；
- 建议 **`continue-original`**：display1 继续走已两端确认的原 `L0↔R0`，RX 路线排队等待；
- 若先验证的 display2 分支收到 `peerReady`（`mount display2 L1 RX @7`），RX 由 display2 实接，display1 再申请 RX 会被容量闸门阻断并被建议回原路（剧本 `d2-branch`）。

## 典型工作流（技师 + 使用方）

状态目录默认 `.optical/`（已 gitignore），事件保存在 `<state>/events.jsonl`；`--state` 可指向任意目录，测试与换班交接使用独立目录。

```sh
# 0. 开案解释（只读 inputs/case.json）
node bin/optical.mjs analyze

# 1. 技师提交接管：display1 从 L0-R0 改走备用 RX（附带希望以后还 R0）
node bin/optical.mjs submit takeover \
  --asset display1 --to L0-RX --from L0-R0 --release-port R0
# → 闸门受理；合成光端回传本端 local mount；申请 TO-1 = awaiting-peer

# 2. 接收端尚未确认时申请把旧口 R0 腾给另一个展架
node bin/optical.mjs submit release --port R0 --asset display1 --group L0-R0
# → 退出码 2：BLOCKED / OLD_PORT_STILL_LIVE，并给出三条办法：
#    keep-live-path（保持原路）、use-disjoint-row（改走不抢 R0 的第二排 L1↔R1，
#    先做新的同测量试测）、wait-gated-return（确认后按 park 再还口）

# 3. 设备回报/新布线图进入项目
node bin/optical.mjs ingest examples/peer-ready-display1.json   # 接收端 mount L0-RX
node bin/optical.mjs ingest examples/peer-park-display1.json     # park [L0,R0]，只确认该组
node bin/optical.mjs ingest examples/new-diagram.json           # 新布线图候选
node bin/optical.mjs ingest examples/probe-t4-l1-r1.json        # 新的有效双向探测

# 4. 使用方核对：接成功还是仍依赖另一端
node bin/optical.mjs status --asset display1 --pair L0-RX --json
node bin/optical.mjs status --asset display3 --pair L0-R0 --json
node bin/optical.mjs status                         # 全部展架 + 申请台账 + 端口台账

# 5. 第二排替代办法的试测（合成光端当场产出同测量双头）
node bin/optical.mjs submit probe --from L1 --to R1 --token t4
```

退出码约定：`0` 成功；`2` 申请被安全闸门阻断（申请仍留痕为 `blocked`，但不会发出任何影响在用光路的命令）；`1` 用法/运行错误；`simulate` 断言失败返回 `1`。

## 安全闸门与登记规则（实现于 `src/policy.mjs`、`src/world.mjs`）

1. **双向证据**：`pairCorrelation` 只承认同 token、端点反向、`forward/return` 互补、窗口完全相等的配对；代次不一致额外标记。有效双向主端口探测才可用于排除候选布线图；RX 临时探测只证明窗口内的分支可达，不用于消解 L/R 镜像。
2. **两端落位登记**：接管申请在本端 `local` 与接收端 `peer` 两份实际 mount/detent 回报齐备后才 `registered`；只有 `chooseAck`/命令/申请时状态为 `awaiting-peer` 等。
3. **旧口保护**：`checkRelease` 区分“申请腾退的单口 `port`（R0）”与“park 所列整组 `ports/group`（[L0,R0]）”。若旧口仍是在营 mount 组、且没有不依赖该口的已登记替换新路，一律 `OLD_PORT_STILL_LIVE` 阻断；新路双端确认但无 park 时为 `REPLACEMENT_CONFIRMED_AWAIT_PARK`；收到对应 park 后才 `OLD_GROUP_PARKED`/`PORT_FREE`。
4. **park 作用域**：park 只把“所列且确属该组”的端口记为归还；若端口已被更新的接管组占用（例如 L0 被新组 `L0-RX` 继续使用），不误清。
5. **RX 单容量 + 验证队列**：同一时刻至多一个 mounted 的 RX 实接组；更早的有效验证路未接手时，后一路查询得到 `wait` 与 `continue-original` 建议。
6. **跨资产占用**：查询某展架的 `wants` 端口对时，若该对属于别的在营组，结论是 `blocked-occupied`，不会把别人的成功登记算到它头上。
7. **迟到/掉线**：旧代次 detent 不回退现行停位；掉线期间的选择命令只记录回执；日志可回放，换班后状态一致（有测试与剧本断言）。

## 内置剧本（`src/scenarios.mjs`，也是可执行验收脚本）

- `danger`（34 项断言）：开案解释 → 查询 d1 的 RX 处境（wait/continue-original）→ 启动 d1 接管 → 趁接收端未确认申请还 R0 被挡且拿到不抢同一口的办法 → 导入 `peerReadyDisplay1` 登记 → 导入 `peerPark`（R0 释放、L0 随新组保留、RX 不受 park 影响）→ 重新还口登记 → 第二排 t4 试测并可提交 display3 接管 → 迟到 p1/A 不回退 → 日志回放一致。
- `d2-branch`（8 项）：互斥分支，先验证的 display2 L1-RX 先接手；d1 的 RX 申请被容量闸门阻断并建议回原路；R0 仍受保护。
- `select-offline`（3 项）：远端掉线时 `chooseAck` 不产生停位；`detent` 到达后才确认 B/p2。

运行：`node bin/optical.mjs simulate all` 或 `npm run demo -- all`；结构化结果加 `--json`。

## 导入格式

`optical ingest <file.json|->` 接受：

- 布线图：`{"diagram":{"id":"...","routes":[["L0","R0"],...]}}`、`{"diagrams":[...]}`、`{"candidates":[...]}`，或直接的路由二元数组；
- 设备回报：`{"events":[ ... ]}`，事件可为 case 风格紧凑数组（如 `["mount","display1","L0","RX",7]`）或对象（`{"kind":"mount","asset":"display1","ports":["L0","RX"],"at":7,"end":"peer"}`）；
- case 风格对象（含 `history`/`observations`）或单个事件对象。

所有导入事件追加到状态目录的 `events.jsonl`，与内置 `inputs/case.json` 基础事实一起归约；删除状态目录即可回到纯资料开案状态。

## 测试

```sh
npm test
```

覆盖：资料检查（原有 3 项）、双向关联四条规则与候选排除、字母镜像映射、世界归约与 park 作用域、全部安全闸门阶段与退出码、Session 持久化换班、CLI `main` 与可执行入口 spawn、三个剧本的全部不变量。
