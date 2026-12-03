# 农场遥测可信接收与审计

采集端按预约观测试段回传合成观测帧。中心核对采集端登记、材料代次、时段、序号和观测量范围。同一采集流的乱序帧暂存，只有连续确认后才进入可供报告使用的观测表。发现合法签章下的冲突时，该时段停止新增确认。错过截止的待收帧保留拒收依据。本项目用于安全接收和审计合成读数。

## 环境与使用

Node.js 22.23.4，使用原生 SQLite、HTTP 和密码库，业务运行无需第三方依赖。

```sh
npm test
npm run build
npm run demo
node src/cli.js help
```

演示启动本机回环 HTTP 服务，通过真实请求提交乱序帧，再补齐、结束观测试段并发布报告。独立验证可追溯到原始帧及报告截面。

管理员使用 `key` 与 `init` 生成私有中心材料和账本，以 `operate` 办理登记。输入为规范 JSON（可由 `src/contract.js` 中 canonical 函数生成）。管理员运行的目录应由本机账号独占，中心材料不得交给采集端。

- `add-plot` 接收 plot、label。 `add-source` 接收 source、plot、label、material（32 字节独立合成登记材料的十六进制表示）。
- `open-assignment` 接收 assignment、source、starts、ends、channels、expected。时间用整数 Unix 秒；预期帧数 1 至 180。支持 air-index、soil-index、light-index 三种合成量，允许范围为 0 至 1000。观测时段是左闭右开，等待补收最长到时段结束后 120 秒。
- 本机 `serve` 仅开放 `POST /intake`，使用规范 JSON 和 HMAC 身份绑定。 `outbox` 根据源登记配置提交，配置含 source、epoch、assignment、material、receiptMaterial。最后一项由管理员执行 `receipt-key` 取得的 Ed25519 公钥。每帧含完整范围、观测时刻、序号及前序包摘要。采集端验证中心回执，只有实际接收状态成立才在本机标记确认。中断后可以重送帧或用 `outbox bind` 导入原帧的合法确认。
- `lane`、`packets`、`observations`、`quality`、`monitor` 和 `diagnose` 提供管理端发现缺失与乱序的查询。 `review-anomaly` 保存复核意见，不把曾经冲突的链恢复为可信。
- 质量基准与通信接收是两套独立事实。值班员用 `register-baseline`（含 baseline、source、starts、ends、channels、evidence 摘要）登记可复核基准，再由独立确认经 `confirm-baseline` 决定哪类观测量在基准有效时间内可作为报告读数。基准问题用 `suspend-baseline` 暂停、`restore-baseline` 仅在明确批准的范围与观测量内恢复，材料不充分用 `reject-baseline` 驳回。所有决定只追加、带范围与签章链，存于 `baseline-decisions` 与 `baseline-view`。
- 基准暂停只改变质量判断：中心已接收的真实观测、帧签章回执和其他仍有效的基准凭据全部保留，不会把“基准不可用”记成“通信没收到”，完整签章也不能代替实际质量条件；采集帧自报的 `quality` 仍须满足。晚到的旧证据、其他采集端的基准和原始质量自报都不能直接成为本次复核结论。`quality-explain` 逐项列示每个读数的接收事实与采用/排除依据（usable、self-uncertain、baseline-suspended、no-baseline、missing-packet 等）。
- 重新确认的基准影响待办预览和后续报告；已发布报告仍按发布当时采用的判断复核（`historical-report` 只重放发布截点之前的基准决定）。确需更正时从原可信观测形成新修订，并经 `compare-reports` 的 qualityDecisions 标明这是质量判断变化而非原始接收改变。
- `preview` 接收 plot、starts、ends。报告必须覆盖完整观测窗，所有预期帧实际接收、时段已经封闭，且每个观测量在窗口内具备独立确认且未暂停的质量基准。 `publish-report` 使用同样范围和 expectChecksum，报告改变后必须重新预览；已有报告可用 prior 关联。报告撤下或之后状态变化不破坏原有签章事实。
- `historical-report` 按原发布截点重放；`report-bundle` 生成可独立核验的报告及可找到的单帧签章回执。一份离线证明只能证明其给出的证据，离线时不能证明此刻报告未撤下。 `inspect` 独立对照权威记录、接收链与物化观测。 `freeze` 生成私有 SQLite 快照及独立签章清单，`verify-copy` 验证独立快照。
 
所有读数与标识都是本地合成样本。HTTP 接收面限本机回环，消息签章校验真实性和完整性。采集端 HMAC 材料及中心数据库必须由私有路径保护。报告与账本是独立用途，账本快照含内部数据和登记材料，只提供给系统管理员。
