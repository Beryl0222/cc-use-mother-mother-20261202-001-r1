# 片迹

片迹把同一嵌入模型生成的短视频帧序列与已发布的参考资料集比较，返回值得人工复核的参考片、两侧命中时间区间和逐帧对应关系。上游负责视频解码和嵌入提取。候选和复核结论是内容相似度线索，版权归属由审核流程另行判定。

## 启动

使用 Node.js 22.16 至 22.x。开发环境需要锁定版本的 TypeScript 编译器和 Node 类型声明。具备依赖的工作区可直接执行：

```sh
npm run build
npm start
```

服务默认监听 `127.0.0.1:8080`，账本默认写入 `./var/frames.sqlite`。通过 `FRAME_HOST`、`FRAME_PORT` 和 `FRAME_DATABASE` 更改配置。未指定 `FRAME_PORT` 时也可用 `PORT` 选择监听端口。该服务适用于可信工作网络。跨网络部署时，由上游网关提供身份验证和访问控制。使用 SQLite 的一致性备份能力备份运行中账本。停止服务后可复制已关闭的数据库文件。资料代次和已落账的报告持续保留，运行方负责监测磁盘用量。

`npm test` 运行数值、账本和 HTTP 测试。`npm run accept` 在临时目录及本地监听端口运行一次完整流程。演示用的是合成帧嵌入，会完成试算和发布，随后切换资料代次、重启并复核旧报告。

## 工作流程

### 资料试算和发布

每个资料集由客户端选定独立的 `catalog` 标识。发布提交完整资料清单。首版的 `expectedRevision` 是 `0`，后续发布填写之前读到的当前代次。服务拒绝另一个操作者已经抢先变更代次的发布。同一资料集中的发布标识、试算标识和筛查标识分别独立。

`POST /v1/catalogs/{catalog}/trials` 接收 `{release, probes}`，其中 `release` 包含 `releaseId`、`trialId`、`expectedRevision`、`profile` 和 `references`。参考资料项包含 `referenceId`、`segment` 和 `clip`。片段包含 `model` 与 `frames`，每帧包含毫秒时间 `timeMs`、介于 0 和 1 的 `quality`，以及定维向量 `vector`。缺失嵌入用 `vector: null` 和 `quality: 0` 表示。时间严格递增并满足资料约定的间隔，非空嵌入必须非零且分量有限。

试算在提议代次的资料上执行。每个用例填写 `probeId`、`segment`、`query`、`budget` 和 `expectations`。每个分区需要候选和排除两类期望，且试算必须扫完该用例的范围。期望以 `referenceId` 指定资料片。排除使用 `kind: "excluded"`。候选使用 `kind: "candidate"`，并设置 `minHits` 以及 `queryStartMs`、`queryEndMs`、`referenceStartMs`、`referenceEndMs` 四个闭区间。每个区间由两个毫秒数表示。试算比较器额外在兼容的旧代次上运行同一用例，报告新增、移除、支持变化及覆盖变化。旧代次比较仅用于人工判断提议版本的影响。

`POST /v1/catalogs/{catalog}/releases` 提交与试算完全一致的 `release`。只有当前算子的通过回执和当前代次同时匹配时才创建新代次。试算可通过 `GET /v1/catalogs/{catalog}/trials/{trialId}` 查询。失败试算仍可回查，修订后用新试算标识提交。同一标识和同一内容重试返回原回执。增加、移除和替换参考资料通过新发布清单完成，历史版本仍保留原证据。

版本查询支持以下路径：

- `GET /v1/catalogs/{catalog}/releases` 按代次倒序分页，参数 `limit` 和排他的数字游标 `before`，下一页使用 `nextBefore`。
- `GET /v1/catalogs/{catalog}/releases/{revision}` 查询具体代次，使用 `current` 可查当前代次。
- `GET /v1/catalogs/{catalog}/releases/{revision}/references` 按参考片标识分页。可选 `segment`、`limit` 和排他的 `after`，下一页用 `nextAfter`，跨页固定代次。每项给出实际帧数、可用帧时间范围和输入摘要。

### 筛查

`POST /v1/catalogs/{catalog}/screens` 接收 `requestId`、`revision`、`segments`、`query`、`budget`、`similarity` 和 `top`。代次或分区传 `null` 表示当前代次或全部分区。预算包含 `seedComparisons`、`alignmentCells` 和 `refinements`，各值可为零。`similarity` 是证据路径命中对的加权余弦下限，`top` 决定完整候选轨迹数量。调用方用新请求标识表达新的计算条件，用原标识重试同一请求。

筛查报告的 `complete` 表示指定范围内的资料片均完成规定的粗筛或精排。预算不足和无摘要会给出逐片原因。部分覆盖且无命中时返回 `inconclusive`，完整覆盖且无命中时返回 `no-candidate`。有候选时返回 `candidates` 并保留覆盖字段。粗筛采用启发式摘要，完整覆盖仍只承诺执行了该版本的筛查策略。报告同时记录预算用量、摘要剪枝乘加量、门槛拒绝原因和未进入展示前列的候选数。

`GET /v1/catalogs/{catalog}/screens/{requestId}` 按账本返回原始报告。`GET /v1/catalogs/{catalog}/screens/{requestId}/references/{referenceId}` 查询某条资料片的原始决定及可用轨迹。一次筛查认定的代次不随新发布改变。发布、试算、筛查和复核的新回执返回 HTTP 201，重试成功返回 200。复用标识但内容变化返回 409，契约字段错误返回 422。

### 单片精排复核

`POST /v1/catalogs/{catalog}/screens/{requestId}/references/{referenceId}/diagnostics` 接收 `diagnosticId`、`original`、`cellLimit` 和 `alternatives`。`original` 是原筛查完整请求，用于校验输入一致性。复核以原报告绑定的资料代次和相似度门槛重新计算原范围内的一条参考片。复核跳过粗筛，它会单列相似峰与合法时序路径，这样审核者能区分“单帧高分”和“连续片段证据”。`cellLimit` 限制完整路径求解的格数，峰值扫描最多再访问等量格数。`alternatives` 限定展示多少个查询帧的最佳参考邻点。复核将新证据单独落账，原筛查回执保持原样。

通过 `GET /v1/catalogs/{catalog}/screens/{requestId}/diagnostics/{diagnosticId}` 可查询复核记录。

## 数值口径

- `profile` 里的 `model` 和 `dimensions` 固定嵌入空间。`sampleMinMs`、`sampleMaxMs` 约束时钟间隔。`minQuality` 约束非零质量帧的使用资格。质量不足或缺失的帧保留原索引与时间，但不可作为配对证据。
- `blockFrames` 与 `minBlockFrames` 定义重叠粗筛块及最低有效帧数。块向量为有效帧的质量加权归一化和。近零块舍弃。粗筛比较全部可用块的最大余弦，`seedFloor` 是资料片进入精排队列的门槛。用后缀范数上界剪去不会胜过当前最高分的坐标，临界情况按完整余弦计算。同分保留遍历中的第一次。
- 粗筛以参考片标识顺序整片预扣块比较份额。精排按粗筛分数降序、参考片标识升序，整片预扣查询帧数乘参考帧数和一次精排名额。预算放不下某一片时继续检查队列后部。
- 精排使用仿射间隙的单调局部路径。`gapOpen`、`gapExtend` 分别是空档开启和延续代价。`hitFloor` 定义命中余弦阈值。按最大路径分数选出每片的一条路径，再依次检查 `minHits`、`minCoverage`、`minSpanMs` 及请求的相似度下限。覆盖率按命中数除以查询可用帧数，跨度按首尾命中时间差，两侧均须达到阈值。输出命中和未命中的配对，时间仍使用输入的原时钟。保留的候选依相似度、覆盖率、路径分数和参考片标识排序。
- 同一发布最多含 120 个参考片、12 个分区和 12,288 帧。每片最多 384 帧，嵌入最多 128 维。一次普通筛查最多计 100 万次块比较、200 万个精排格。一次发布试算最多 12 个用例，提议资料累计预算最多 200 万次块比较、400 万格。兼容旧代次的诊断比较复用相同的用例预算。所有正常计算在 CPU 和本地账本完成。

## 代码组织

`src/frames` 管理输入、时间轴、有效帧以及基于连续坐标的投影。`src/matching` 管理候选准入、数值内核和筛查报告。`src/calibration` 核验发布前的用例，并查询旧版在同一批用例上的变化。`src/diagnosis` 负责单片的精排复算及证据比较。`src/ledger` 将预先完成的计算与事务中的代次确认、重复请求判定相结合。`src/transport` 提供 HTTP 路由和输入配额。`tests` 中的合成帧、数值检查及业务演示可以脱离实际视频复现。
