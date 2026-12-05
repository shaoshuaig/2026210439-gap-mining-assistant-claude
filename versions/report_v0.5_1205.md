
测试报告
由 Test 角色独立填写；Dev 不得修改本文件。仅在代码开发阶段使用。

对应版本：
测试时间：
执行人：Test（独立 Agent）
用例与结果
用例    命令    实际输出摘要    结果
结论
<input class="task-list-item-checkbox" disabled="" type="checkbox"> 全部通过 → 提交 Accept 验收
<input class="task-list-item-checkbox" disabled="" type="checkbox"> 存在失败 → 退回 Dev 修复并升版本号

---

## v0.2 回归与新增测试

- 对应版本：06-MVP v0.2（依据 06-开发计划.md v0.3 第 5A 节 AC-23、AC-24、AC-25；回归 AC-09、AC-10、AC-11、AC-15、AC-16）
- 测试时间：2026-11-29 15:43–16:11
- 执行人：Test（独立 Agent）
- 本报告快照：上一版见 `versions/report_v0.2_1129.md`

### 0. 被测对象说明（重要）

测试进行中（15:49–15:55），`06-MVP/` 被并发改写：Dev 发布了 v0.3（dialog.md 15:55），外部会话加入了本机 OCR（`src/scan.cjs`、`src/scan.swift`，并改了 pipeline.js、index.html、README.md）。`versions/06-MVP_src_pipeline_v0.2_1129.js` 快照里已经带有这段 OCR 代码，不是纯净的 v0.2。

为了测到 v0.2 本身，Test 在项目外组装了一份冻结副本 `/private/tmp/claude-501/-Users-shaoshuai-Documents-paper/test-v02/06-MVP`，**没有修改项目内的任何实现文件**：
- server.js、public/index.html、public/js/app.js、src/pipeline.js、src/export.js、README.md 取自 `versions/06-MVP_*_v0.2_1129.*` 快照；
- 从 pipeline.js 快照中去掉外部 OCR 段（1 行 require 和 addFile 中的 OCR 块），得到 348 行，与 Test 在 15:43 读到的 v0.2 pipeline.js 行数和结构一致；
- zip.js、settings.js、pricing.js、llm.js、prompts.js、mock.js、pdf.js、verify.js 和前端其余文件取自项目当前文件（修改时间都早于 v0.2 发布的 15:41，v0.3 没有改动它们）；
- node_modules 和 ziliao 用符号链接指向项目（只读）。

下文结果全部基于这份冻结副本。之前在被改写中的 `06-MVP/` 上跑的结果已作废，日志已被覆盖。**当前 `06-MVP/` 是 v0.3，本报告不覆盖它。**

### 1. 命令

```
node tests/mvp/make_fixtures_v02.mjs                       # 生成 zip fixtures（Test 自写 zip 编码器）
export TEST_PORT=3919 TEST_MVP_DIR=/private/tmp/claude-501/-Users-shaoshuai-Documents-paper/test-v02/06-MVP
node tests/mvp/run_v02_mock.mjs   > tests/mvp/out/run_v02_mock.log   # mock：AC-23、AC-24、回归 → PASS 31 / FAIL 0
node tests/mvp/run_v02_fake.mjs   > tests/mvp/out/run_v02_fake.log   # 本地假 Anthropic 服务（127.0.0.1:3921）抓请求体：AC-25 → PASS 11 / FAIL 0
node tests/mvp/run_v02_real.mjs   > tests/mvp/out/run_v02_real.log   # 真实调用 1 批（样例 10 篇）→ PASS 10 / FAIL 0
```

服务只用 3919 端口，3000 端口的服务没有动；Test 启动的服务都已停止。原句的独立核对用 `tests/mvp/lib.mjs`：Test 自己做文字拼接、规范化（去空白、全角转半角）、子串查找和页码定位，只借用 pdfjs-dist 解析 PDF，不调用 06-MVP 的 verify.js 和 textmatch.js。

### 2. Fixtures（tests/mvp/fixtures/）

| 文件 | 内容 |
|---|---|
| zip_mixed.zip | 子目录 `资料/子目录/工业机器人与就业.pdf`（deflate）、`资料/Canaries.PDF`（stored，大写扩展名）、`根目录劳动时长.pdf`（UTF-8 名，未设标志）、`__MACOSX/…/._*.pdf`、`资料/.DS_Store`、`资料/._隐藏资源.pdf`、`说明.txt`、`图片.png`、`伪装成PDF.pdf`（内容不是 PDF）、2 个目录条目 |
| zip_gbk.zip | 2 个 GBK 编码的中文文件名（用 iconv 转码），未设 UTF-8 标志，其中一个在中文子目录里 |
| zip_corrupt_truncated.zip / zip_corrupt_random.zip / zip_corrupt_crc.zip | 截断一半；带 PK 头的随机字节；目录完好，但 a.pdf 的数据被篡改 |
| zip_traversal.zip | `../evil_traversal.pdf`、`ok/../../evil_traversal2.pdf`、`/tmp/evil_abs.pdf`、`..\evil_backslash.pdf`，外加 1 个正常条目 |
| zip_entry_31mb.zip | 单个条目解压后 31MB，外加 1 个正常 PDF |
| zip_total_522mb.zip | 18 个各 29MB 的条目，解压总量 522MB（压缩后 0.5MB） |
| 301MB zip | 测试时在内存中生成，不落盘 |
| 大样例 | ziliao/AI就业文献PDF.zip（只读，155MB，120 个条目，58 篇） |

用 Python zipfile 的 testzip 校验 zip_mixed、zip_gbk、zip_traversal，结构都有效。

### 3. 用例与结果

#### AC-23 zip 上传 —— PASS（10/10）

| 用例 | 实际输出摘要 | 结果 |
|---|---|---|
| 混合 zip | 200；只解出 3 篇：子目录里的、大写 .PDF、未设标志的 UTF-8 名；`__MACOSX`、`._*`、`.DS_Store` 没有进入清单；txt、png、伪装 PDF 给出中文提示「不是 PDF 文件，已跳过/已拒绝」；3 篇的 SHA-256 与原文件一致 | PASS |
| GBK 文件名，追加到同一任务 | 200；名称正确显示为「大语言模型对劳动力需求的影响.pdf」「工业机器人的应用如何影响劳动时长.pdf」；清单共 5 篇 | PASS |
| 截断 zip | HTTP 200；入单 0 篇；「zip 文件已损坏（找不到目录结构），无法解压」；服务存活 | PASS |
| 随机字节 zip | 同上 | PASS |
| CRC 篡改 | b.pdf 入单；a.pdf 提示「zip 中该文件已损坏，无法解压（解压失败）」；服务存活 | PASS |
| 路径穿越 | 只有「安全文献.pdf」入单；4 个危险条目都提示「路径不安全（含 .. 或绝对路径），已拒绝」；在项目目录、上级目录和 /tmp 中搜索 evil_*，没有找到 | PASS |
| zip 内单个 PDF 31MB | big31.pdf 提示「超过 30MB，已拒绝」；正常.pdf 入单 | PASS |
| 解压总量 522MB | 入单 0 篇；「zip 解压后总大小超过 500MB，已拒绝」 | PASS |
| zip 本身 301MB | HTTP 413「文件过大：单个 PDF 不能超过 30MB，zip 不能超过 300MB，已拒绝」；服务存活 | PASS |
| 58 篇大样例 zip | 200；解出 58 篇；文件名与 ziliao/AI就业文献PDF/ 目录一致 58/58（NFC 比较）；内容 SHA-256 一致 58/58；`._*` 混入 0；8 篇标为无法解析（N17、N19–N25） | PASS |

#### AC-24 60 篇上限、自动分批、合并综合 —— PASS（范围内各项）

| 用例 | 实际输出摘要 | 结果 |
|---|---|---|
| 分次追加到 60 篇 | 58 篇 zip 加 2 篇 PDF，共 60 篇，返回 200；再追加 1 篇返回 400「本次最多 60 篇（已有 60 篇，本次上传 1 篇）」，清单仍是 60 篇 | PASS |
| 一次上传 zip(58) + 3 个 PDF | 400「本次最多 60 篇（已有 0 篇，本次上传 61 篇）」，入单 0 篇 | PASS |
| 一次上传 61 个 PDF | 400「本次最多 60 篇」 | PASS |
| 分批调度（60 篇，可解析 51 篇） | chunk.total=6；轮询中依次看到第 1 到第 6 批；每批篇数分别为 10/10/10/10/10/1；批次顺序违例 0 次（没有后一批先开始、前一批未完的情况）；批内同时抽取最多 4 篇 | PASS |
| 进度文案 | app.js 中有整体「正在逐篇抽取证据（第 k/n 批）……」和逐篇「（第 k 批）」；view 返回 chunk.index、chunk.total 和每篇的 chunk（静态检查加接口检查，没有开浏览器） | PASS |
| 合并为一份结果 | docCount=51；证据 300 条，来自第 1 到第 6 批；证据编号唯一；主题覆盖 51 篇；缺口 7 条，选题 4 个；一份导出 | PASS |
| 多批下的 AC-05 | 9 篇无法解析（zip 中 8 篇，加 scanned_noText.pdf），状态保持「无法解析（已跳过）」，不分配批次 | PASS |
| 多批下的 AC-06 | 观察到排队、解析中、抽取中、完成、失败等状态；进度单调，完成时为 100% | PASS |
| 多批下的 AC-07 | MOCK_FAIL_DOC=N06，第 3 批失败 1 篇，其余 50 篇完成；单独重试返回 200，之后状态为「完成」；证据从 294 条变为 300 条，并重新综合 | PASS |
| 多批下的 AC-08、AC-13 | 51 篇都有 5 个必需字段，每条带原句和页码；中文 39 篇、英文 12 篇，英文证据都有 quote_zh（mock 占位文字） | PASS |
| 多批下的 AC-12、AC-14、AC-17 | 按本轮范围没有在多批下复测（AC-17 的 key 清理只在真实单批中检查） | 未测 |

#### AC-25 降低成本 —— PASS

| 用例 | 实际输出摘要 | 结果 |
|---|---|---|
| 默认值 | 没有 settings.json 时：Claude 抽取模型 claude-haiku-5-5，综合模型 claude-sonnet-5-5（OpenAI 为 gpt-5-mini / gpt-5）；设置页有「抽取模型」「综合模型」两个输入框 | PASS |
| 可以修改 | 保存 my-extract-model / my-synth-model 后读回一致；实际请求中，抽取 2 次用 my-extract-model，综合 1 次用 my-synth-model | PASS |
| 模型分工（10 篇样例，假服务） | 抽取请求 10 次，全部 claude-haiku-5-5；综合请求 1 次，claude-sonnet-5-5；路径 /v1/messages | PASS |
| effort | 抽取请求 output_config.effort = "low"（综合为 medium） | PASS |
| 每篇发送量 | 用户消息字符数：B2 11398、N03 4871、N06 3917、N10 3931、N14 3904、N28 5801、N30 10830、N32 9738、W01 19617、W03 29785，最大 29785，不超过 30000（另有系统提示 820 字符） | PASS |
| 只发关键部分 | 10/10 篇含第 1 页，后部有结论、讨论或展望类内容（N06 只有 4 页，全部发送）；例如 W01 发 8/140 页，W03 发 14/131 页，N03 发 4/32 页 | PASS |
| 原句校验对全文 | 假模型从「未发送页」取原句，并谎报为第 1 页：9 篇都保留，页码改为实际页（如 W01 第 71 页、W03 第 74 页）；编造的原句每篇丢弃 1 条，不进入结果和综合输入 | PASS |
| 费用计算 | 假服务每次返回 100 万输入、10 万输出 token：接口费用 ¥32.4；按官方单价独立计算 10×(0.10+0.05)+1×(2+1)=4.5 美元×7.2=¥32.4，一致；pricing.js 中 haiku 0.1/0.5、sonnet 2/10、opus 4/20 | PASS |
| 真实 10 篇：费用、耗时 | 界面费用 ¥0.51，不超过 ¥3；用时 79.3 秒，不超过 600 秒（见第 4 节） | PASS |
| 真实结果满足 AC-09、AC-10、AC-11 | 见第 4 节 | PASS |

#### 回归（mock，多批 60 篇结果）

| AC | 实际输出摘要 | 结果 |
|---|---|---|
| AC-09 | 缺口 7 条，7 类各 1 条；每条证据来自至少 2 篇不同文献，编号都存在；mock 故意混入的「单篇证据」「不存在证据」两条已被过滤 | PASS |
| AC-10 | 选题 4 个，五个字段齐全，都关联有效缺口；只关联不合格缺口的选题已被过滤。单篇任务：notice=single_doc，缺口和选题都为 0，页面两句提示文案存在 | PASS |
| AC-11 | 结果接口展示原句 600 条，独立核对 600/600 逐字找到且页码一致；md、docx 导出各 314 条，都是 314/314；mock 假原句没有出现在结果和导出中；服务端丢弃 51 条 | PASS |
| AC-15 | 存疑 G2、T1，采纳 G1、T2，均返回 200；md 和 docx 中存疑项不出现，采纳项保留；接口 marks 正确 | PASS |
| AC-16 | md、docx 都包含候选选题、研究缺口、逐篇证据表三部分；原句 314 条，与应有数一致；每行都有原句、《文献名》和第 N 页；证据表列出 51/51 篇（N01 显示「（无可核实的原句）」）；全部缺口和选题的标题都在 | PASS |

### 4. 真实批次（只跑 1 批）

- 配置：服务商 Claude，API 地址 https://ai.thumem.cn/mem-ai，抽取模型 claude-haiku-5-5，综合模型 claude-sonnet-5-5。key 只通过 POST /api/settings 写入（冻结副本的 data/settings.json）。
- 内容：「用样例文献试一下」10 篇（中文 8 篇、英文 2 篇），分 1 批。
- 耗时：79.3 秒（抽取阶段 55.9 秒），上限 600 秒，**通过**。
- token：输入 79,848，输出 42,278。
- 界面费用：**¥0.51**，上限 ¥3，**通过**。开始前预估 ¥0.70。作为对比，v0.1 用 opus 跑同样 10 篇是 301,113 / 39,645 token、¥17.97。
- 逐篇都完成；保留原句 79 条，丢弃 4 条（N06 1 条、W01 2 条、W03 1 条）。
- AC-09：缺口 5 条（context、data、object、contradiction、practice），每条证据来自 4、5、4、7、5 篇文献 —— PASS。
- AC-10：选题 4 个，都有五个字段并关联有效缺口 —— PASS。
- AC-11：接口展示原句 158/158、md 115/115、docx 115/115，都能逐字找到且页码一致 —— PASS。
- 英文 2 篇的 17 条证据都附中文释义。
- key 清理：清空后 hasKey=false，settings.json 中 key 长度为 0；服务日志中没有 key；在 tests/、冻结副本的 data/、项目 06-MVP/data/ 中按全文搜索，含 key 的文件都是 0 个（包括 v02_real_export.md 和 .docx）。

### 5. 缺陷与观察

缺陷（阻塞流程）：
- **B1 被测代码在测试期间被并发改写，v0.2 快照不纯**。`versions/06-MVP_src_pipeline_v0.2_1129.js`（以及按 Dev 自述，index.html、README.md 的 v0.2 快照）含有外部会话加入的 OCR 改动，用它回滚得不到真正的 v0.2。Test 已用冻结副本绕开，见第 0 节。需要主会话和用户裁定外部改动的去留，并补一份纯净的 v0.2 快照，或者明确以冻结副本为准。当前 06-MVP v0.3 还未测试。

观察（不影响判定）：
- O1：N01_机器人和人工智能对就业的影响及趋势_2019.pdf 的文字层是乱码（字体没有 Unicode 映射），却被判为「可解析」，语言判为 en，mock 下 0 条原句。乱码文字层没有被识别为无法解析，属于 AC-05 判定规则的局限，v0.1 已有，不是 v0.2 引入的。
- O2：真实批次预估 ¥0.70，实际 ¥0.51，预估偏高约 37%（偏保守）。
- O3：zip 中的非 PDF 条目以「已跳过」写入 rejected 提示列表；`__MACOSX`、`.DS_Store`、`._*` 静默跳过。都符合「跳过」的要求。
- O4：冻结副本的 index.html 快照中有 1 处外部 OCR 相关文案（只是界面文字，不影响本轮用例）。
- O5：项目 `06-MVP/data/settings.json` 在早期作废的那轮测试中经设置接口改写过：现在含 extractModel=claude-haiku-5-5、synthModel=claude-sonnet-5-5，API 地址仍为中转地址，key 为空。旧字段 model=claude-opus-5-5 按兼容规则读作综合模型，已被 sonnet 覆盖。`06-MVP/data/uploads/` 中留有 Test 上传的测试文件（没有自动清理）。

### 6. 结论

| AC | 结果 |
|---|---|
| AC-23 | PASS |
| AC-24 | PASS（AC-12、AC-14、AC-17 在多批下按范围未复测） |
| AC-25 | PASS（真实 ¥0.51 / 79.3 秒） |
| AC-09、AC-10、AC-11、AC-15、AC-16（多批回归） | PASS |
| AC-09、AC-10、AC-11（真实结果） | PASS |

- [x] 被测范围内全部通过 → 可提交 Accept 验收（前提：主会话和用户先就 B1 确认被测对象是第 0 节的冻结 v0.2）
- [ ] 存在失败 → 退回 Dev 修复并升版本号

---

## v0.3 / v0.4 测试

- 对应版本：06-MVP v0.4（冻结副本）。依据：06-开发计划.md v0.5 第 5B 节（AC-26 ~ AC-32）、第 5C 节（AC-33 ~ AC-37）；回归 AC-24、AC-11、AC-12、AC-16；真实调用 1 批（公网模式）
- 测试时间：2026-12-05 12:59–13:25
- 执行人：Test（独立 Agent）
- 本报告快照：上一版见 `versions/report_v0.3_1205.md`
- 需求变更说明：测试进行中，主会话转达用户改写 AC-33（改为「访客可以自己配置 key，不配置时默认用作者绑定的 key」，由 Dev 重做）。按指示，**AC-33 本轮标为「需求变更，暂停判定」**；key 不泄露、伪造 baseURL 不能把作者的 key 发出去这两类安全检查照常执行并如实记录。

### 0. 被测对象（冻结副本）

- 位置：`/private/tmp/claude-501/-Users-shaoshuai-Documents-paper/test-v04/06-MVP`。12:59 从 `06-MVP/` 复制，不含 `data/`；`node_modules` 为指向项目目录的符号链接。所有服务都用 `DATA_DIR` 指向 `test-v04/data-*`，从未读写项目 `06-MVP/data/`，未使用 3000 端口。
- 主要文件 sha256（测试前后一致，`diff sha256.txt sha256_after.txt` 无差异）：

| 文件 | sha256 |
|---|---|
| server.js | 570603ab71171b1bd730e73fe64504957e488e371b3f16b82b4e64176f25569b |
| src/settings.js | 99c80784f419b977e0cbc395a173ac3831a13c620e00eac9f2c617650c518fb7 |
| src/pipeline.js | c9d42206fb5f022e93e5c4ac3e8b1eb48a174c46d9c4650e605e6d09b2c027b2 |
| src/llm.js | 66ae12a724e8c1371778fb74b7800cb440ca156e52ca8a16bee4f99d586e8a0b |
| src/export.js | db4b0e421bf06ab786bf8f83acd12267ce271da2225ca3085e188ad3ba9082d9 |
| src/prompts.js | 0ef5087da5dc83d81c79c0b3c06d25d87fd980fe435e8af761b2b39a3dd6034e |
| src/zip.js | 90f0748c2f46920a5e38675895a063b0626c56c13b1f03e2a08fab55f89e9ff1 |
| src/mock.js | 0b5c5a117e03f9a4b66b432170d140471b354de0a0c5530fca28871016376567 |
| src/pricing.js | 59dbdebc13af9ad299932eff6c81427d78078b4fc1583a74ebc9e4b55791e1ca |
| src/verify.js | 3c8e24cb0667c74f3e4110853a51a7610c8c2a89be559f576c62ce59a4a7be5e |
| src/pdf.js | 774a044471b249831585680644997ff955e50350db6716f7412a96c1161e9980 |
| src/scan.cjs | b061e45db7be7ef48f63ce32116a3d7cea3f206582a979b37e8c74c2e890f70d |
| public/index.html | df59c6ce095075125ce8674aaf6b0048e2f426b16c3b6af0d931836d65ec0c1e |
| public/js/app.js | 43f1e839d081bfc07a43297b8e4db0073fb2041fad905e1723983dacba4cf12b |
| public/js/viewer.js | 838322f911a9231fa3f222dace69bb8103fdc11e2b268bb3352dc3373cdaa887 |
| public/js/textmatch.js | 5e89ea2891ea78a50b6a8aeb08493fa3de086f4bf1852c4e2bd65f39b276496b |
| README.md | 0dd95dda47b574012285e8623f000b99f8a01f1c516ff63e83773f7bd6894716 |

完整清单在 `test-v04/sha256.txt`。13:25 复核时，项目 `06-MVP/` 中已有 7 个文件（README.md、public/index.html、public/js/app.js、server.js、src/llm.js、src/pipeline.js、src/settings.js）与冻结副本不同，应是 Dev 正在按新 AC-33 改写。**本节结论只对冻结副本有效，不适用于项目当前文件。**

### 1. 测试脚本与命令

均在项目根执行，环境变量 `TEST_MVP_DIR=<冻结副本> TEST_PORT=3923`；假上游 `tests/mvp/fake_upstream_v04.mjs` 监听 127.0.0.1:3924，用于模拟连通失败、回显 key 等情况；key 用每次随机生成的假 key（canary），不是真实 key。

| 脚本 | 内容 | 日志 | 结果 |
|---|---|---|---|
| `node tests/mvp/run_v04_mock.mjs` | 本机模式 + mock：AC-27/29/30/31/32 接口，AC-24 本机 60 篇，回归 AC-09/10/11/16 | out/run_v04_mock.log | 20 PASS / 4 FAIL（4 条都是 AC-24 本机模式） |
| `node tests/mvp/run_v04_public.mjs` | PUBLIC_MODE=1，攻击者视角：AC-33 安全检查、AC-34/35/36/37、AC-24 公网 | out/run_v04_public.log | 29 PASS / 3 FAIL（都是 key 片段回显，见缺陷 S1） |
| `node tests/mvp/run_v04_browser.mjs` | Chrome 无头 + CDP：AC-26/27/28/30/31/32 页面，AC-12 回归，公网设置页、样例按钮 | out/run_v04_browser.log | 15 PASS / 0 FAIL |
| `KEY_FILE=<key 文件> node tests/mvp/run_v04_real.mjs` | 公网模式真实调用 1 批 | out/run_v04_real.log | 7 PASS / 0 FAIL |

测试数据（不在项目内）：`test-v04/fx/u61/`（由 N28 末尾追加不同注释行生成的 61 个内容互不相同的 PDF）、`fx/u61.zip`、`fx/sample10.zip`（10 篇样例）、`fx/broken.pdf`（以 %PDF- 开头但内容损坏）。

### 2. 逐条结果

| AC | 结果 | 用例与命令 | 实际输出摘要 |
|---|---|---|---|
| AC-26 | PASS | browser：本机模式，抽取和综合模型都设为 claude-opus-5-5，拖入 25 篇；用 `window.confirm` 钩子记录弹窗 | 预估 ¥12.30。点开始后弹窗 1 次，内容为「本次将分析 25 篇文献，预估费用约 ¥12.30，超过 ¥10。确定开始分析吗？」。点取消后提示「已取消，未开始分析。」，stage=upload，上游收到 0 个请求。点确定后开始，页面跳到 #process。预估 ¥0.70（≤¥10）时点开始不弹窗 |
| AC-27 | PASS | mock：用逐篇 verified/dropped 和卡片原句数独立重算；browser：比对处理页和结果页的显示文字 | 接口 verify={"given":70,"passed":60,"rate":85.7}，与独立重算一致（mock 每篇混入 1 条假原句）。含失败篇时，处理页和结果页都显示「校验通过率：模型给出 63 条原句，校验通过 54 条（85.7%）」，与后端 verify 一致。真实批次为 121/121（100%） |
| AC-28 | PASS | browser：逐张卡片检查 `.candidate` 文字 | 选题卡片 4/4、缺口卡片 7/7、选题内展开的关联缺口卡片 4/4，都带「候选，需要导师或查新确认」，在页面上可见 |
| AC-29 | PASS | mock：同一请求上传 N28 两份（改名）和 N10，再追加 N28、N10 各一份；另开一个任务再传 N28 | 后来的那份标「重复，已跳过（与「A_原件.pdf」内容相同）」，共 3 份重复。counted=2，validCount=2。重复文献的 PDF 接口返回 404。分析后 docCount=2，证据和主题都不含重复项，预估费用不变（¥0.49）。另一个任务中同样内容的文件正常为「待开始」 |
| AC-30 | PASS | mock：存疑 G2、采纳 G1 后导出 md 和 docx，再调用 /synthesize；browser：页面上标存疑，然后在处理页「重试这一篇」触发重新综合 | md 和 docx 中 G2 的标题行和标题文字都不出现；引用 G2 的选题 T2 照常导出，并注明「注：关联缺口 G2 已标存疑（该缺口未导出）」。重新综合后 marks={}，结果页提示「已重新综合，原有的「采纳 / 存疑」标记已全部清空（共 1 条），请重新标记。」，再导出时 G2 回到导出中 |
| AC-31 | PASS | mock：只传 txt；browser：清单中只有 broken.pdf；本机和公网模式都让假上游返回 401 | 0 篇时接口返回 400「没有可分析的文献」；页面清单下方显示「没有可分析的文献。」，点开始也提示同样的话，stage 仍为 upload。上游不通时页面提示「连通性测试未通过，未开始分析：Claude 拒绝了请求：API key 无效或没有权限，请到设置页检查 key」，停留在 #upload，上游只收到 1 个连通性请求，没有收到抽取请求 |
| AC-32 | PASS | mock：启动前在 DATA_DIR/uploads 放入 8 天、7.5 天、6 天前的文件；browser：查看设置页 | 8 天和 7.5 天的文件被删，6 天的保留，空目录被移除。日志为「已删除 data/uploads 中超过 7 天的文件 3 个」。本机设置页可见「同学使用时，须使用自己的 API key，并自行确认是否接受所用的中转站（代理地址）。」 |
| AC-33 | **需求变更，暂停判定** | public：P1、P3；browser：Part P | 安全检查结果见第 3 节。按 v0.5 原文核对的现状：设置页只显示「本站由作者绑定模型服务，访问者无需填写 key」，可编辑控件 0 个；GET /api/settings 只返回 publicMode、provider、extractModel、synthModel、sampleAvailable；POST /api/settings 和 /api/settings/test 返回 403；不读写 settings.json |
| AC-34 | PASS | public P2：DAILY_BUDGET_CNY=0.8，mock | 任务 X（¥0.49）开始后，budget.json 中 usedCNY=0.49。任务 Y（¥0.49，0.49+0.49>0.8）被拒，返回 429「今日额度已用完：今日剩余约 ¥0.31，本次预估 ¥0.49，请减少篇数或明天再试」。重启后 0.49 仍在，2 篇和 1 篇任务都被拒。把 usedCNY 改为 0.8 后，新任务返回 429「今日额度已用完（每日上限 ¥0.8），请明天再试」，重新综合也返回 429。把日期改为昨天、usedCNY 改为 999 后可以开始，budget.json 变为今天的 ¥0.47。连通性失败时预扣的费用会退还（usedCNY=0）。默认上限 50 时，budget.json 累计值等于各任务预估之和（¥1.19） |
| AC-35 | PASS | public：MAX_CONCURRENT_JOBS=1，以及不设该变量（默认 2）；测 60 篇、zip、请求长度 | MAX=1 时，A 运行中开始 B 返回 429「当前排队人数较多，请稍后再试」，B 仍在 upload；A 完成后 B 可以开始；重新综合同样受限。默认值下，A、B 返回 200，C 返回 429，A、B 完成后 C 返回 200。60 篇返回 200；追加第 61 篇或上传 61 篇的 zip，都返回 400「本次最多 60 篇……」。声明长度 301MB 返回 413，实际上传 300MB+10B 的 zip 返回 413，不带长度（chunked，用 curl 发）返回 411，提示均为中文 |
| AC-36 | PASS | public：新建 30 个批次；测列表类接口；7 种伪造 id 各调 9 个接口；24 小时清理 | id 均为 32 位十六进制（randomBytes(16)，128 位），互不重复。8 个列表类路径都返回 404。伪造 id 共 63 次请求，全部 404；本人 id 返回 200。启动时删除 25 小时前的上传文件，保留 23 小时前的。expireBatches(24h) 移除 25 小时前的批次，保留 23 小时前的和正在运行的（单元调用冻结副本的 pipeline.js）。每小时清理一次只做了静态检查 |
| AC-37 | PASS | public：调用样例接口；browser：检查按钮；查看 README 第 9 节 | POST /api/batches/sample 返回 404「公网模式下不提供样例文献」。上传页按钮带 hidden 类，不可见。README 第 9 节写了环境变量表、启动命令、cloudflared 临时隧道和安全说明 |
| AC-24（回归） | **FAIL** | mock 本机模式；public 公网模式 | **本机模式没有 60 篇上限**：一次上传 60 篇后再追加第 61 篇，返回 200，counted=61；上传含 61 篇的 zip，返回 200，counted=61，没有任何提示。只有单次请求 61 个文件时，multer 返回 400「单次上传请求最多 60 个文件，可提交整包 ZIP」，提示也不是「本次最多 60 篇」。前端 app.js 中没有 60 篇拦截。公网模式下 60 篇上限正常（见 AC-35）。AC-24 没有区分模式，5C 节又写明「公网模式下……限制不变」，所以本机模式缺少上限判为不符合。Dev 的自述「本机模式没有 60 篇上限」属实 |
| AC-11（回归） | PASS | mock 10 篇；真实 10 篇；用 tests/mvp/lib.mjs 独立解析并规范化，不调用 06-MVP 的校验代码 | mock：接口原句 120/120、md 74/74、docx 74/74 都能逐字找到，页码一致，假原句没有出现。真实：接口 242/242、md 149/149、docx 149/149 |
| AC-12（回归） | PASS | browser：随机点击 10 条证据（种子 20261205） | 10/10 正确：文献名一致，显示的页码等于独立解析得到的页码，`<mark>` 高亮文字规范化后等于原句 |
| AC-16（回归） | PASS | mock：导出 md 和 docx | 两种格式都返回 200；缺口、选题、证据表三部分齐全；原句行 74 条，与应有条数一致，每行都有原句、《文献名》和第 N 页；全部缺口和选题标题都在 |
| AC-09、AC-10（mock 回归） | PASS | mock 10 篇 | 缺口 7 条，覆盖 7 类，每条至少来自 2 篇文献；mock 故意混入的 2 条不合格缺口已被过滤。选题 4 个 |

### 3. 公网模式安全检查（攻击者视角，AC-33 相关，照常执行）

| 检查 | 结果 | 摘要 |
|---|---|---|
| 篡改设置、测连通性 | 通过 | 12 种请求：POST /api/settings、/api/settings/test，带尾斜杠、大写路径、带 query 的写法都返回 403（中文提示）；PUT、PATCH、DELETE 和 GET /api/settings/test 返回 404。预置的 settings.json（含另一个 key 和 /fromfile 地址）sha256、mtime 都没变，也没有被读取 |
| 伪造 baseURL 把作者 key 发出去 | 通过 | 通过设置、测连通性、开始分析时在 query 或 body 中夹带 baseURL 和 provider 等方式尝试。假上游共收到 8 个请求，路径只有 /legit/v1/messages（环境变量中的地址），命中 /evil 或 settings.json 中地址的次数为 0 |
| 敏感路径 | 通过 | 24 个路径（/data/settings.json、/data/budget.json、/.env、/server.js、/package.json、/.git/config、/node_modules/...，以及 ../、%2e%2e、%2f 编码穿越）都返回 404，响应中没有敏感内容 |
| GET /api/settings | 通过 | 不含 key、掩码、hasKey，也不含 baseURL |
| 页面、日志、导出、数据目录 | 通过 | 页面 7 个文件和浏览器 DOM（遍历四个视图后）、控制台、5 次服务进程的日志、md 和 docx 导出（含解压后的 XML）、5 个 DATA_DIR 中，都搜不到 canary 的完整值或任何 8 字符片段 |
| 上游回显完整 key | 通过 | 假上游在 400 错误中原样回显 key、Bearer key、x-api-key: key，返回的提示中都被替换为 **** |
| **上游只回显 key 的片段** | **不通过（缺陷 S1）** | 假上游回显 key 的末 12 位和第 4–13 位，且不带 sk- 前缀时，片段没有被过滤，原样出现在开始接口的错误信息、批次视图的文献错误字段和重试后的视图中。脚本记录的 167 个接口响应中有 8 个 8 字符片段命中，全部来自这两个回显用例。日志和导出中 0 命中 |

### 4. 真实调用 1 批（公网模式）

- 环境：PUBLIC_MODE=1、LLM_PROVIDER=claude、LLM_BASE_URL=https://ai.thumem.cn/mem-ai、EXTRACT_MODEL=claude-haiku-5-5、SYNTH_MODEL=claude-sonnet-5-5、DAILY_BUDGET_CNY=50。key 由脚本从文件读入，只通过子进程环境变量 ANTHROPIC_API_KEY 传给服务，没有写进命令行参数、日志或报告。
- 输入：ziliao/样例PDF 的 10 篇打成 zip（「样例10篇.zip」，13MB），通过 API 上传，因为公网模式隐藏了样例按钮。解出 10 篇，全部可解析。
- 结果：从开始到完成 **97.4 秒**；**输入 85,117 token，输出 21,982 token**；界面费用 **¥0.66**（预估 ¥0.70）；budget.json 中 usedCNY=0.70（按预估计入）。失败 0 篇，综合没有报错。校验 121/121（100%）。
- AC-09 PASS：缺口 7 条（data/contradiction/context/theory/method），每条至少来自 2 篇文献，证据编号都存在。
- AC-10 PASS：选题 5 个，五个字段齐全，都关联了有效缺口。
- AC-11 PASS：接口原句 242/242、md 149/149、docx 149/149，独立核对时都能逐字找到，页码一致。
- 对照 AC-25 的门槛（≤¥3、≤10 分钟）：满足。
- key 搜索：本批 11 个接口响应、导出和页面，服务日志，DATA_DIR，key 片段命中都是 0。测完后对 `tests/`（80 个文件）和 `test-v04/`（941 个文件，不跟随 node_modules 符号链接）做全文搜索，完整 key 命中 0，8 字符片段命中 0。

### 5. 缺陷与观察

缺陷：
- **B-24（AC-24，FAIL）本机模式没有单任务 60 篇上限**。复现：不设 PUBLIC_MODE，POST /api/batches 上传 60 篇，再 POST /api/batches/:id/files 追加 1 篇，返回 200，counted=61；或者一次上传含 61 篇的 zip，返回 200，counted=61。代码位置：server.js `addUploaded` 中的 60 篇检查被 `if (PUBLIC && ...)` 限定为只在公网模式生效。
- **S1（安全，AC-33 相关，AC-33 暂停判定，但安全问题照实登记）上游返回的错误信息只回显 key 的片段时，片段会透传给访客**。`llm.friendlyError` 在 400 时把上游原始 message 拼进提示，`settings.scrub` 只能替换完整 key 和 `sk-…`、`Bearer …`、`x-api-key …` 形式，替换不了不带前缀的片段（如「key ending in <末12位>」）。只有上游或中转站会这样回显时才会触发，本次真实中转没有触发（真实批次 0 命中）。建议不要把上游原文返回给访客，或按 key 的子串做过滤。

观察（不影响判定）：
- O1：请求体是格式错误的 JSON 时（如 `POST /api/settings`，body 为 `{bad`），Express 默认错误页返回英文 HTML 堆栈，其中有服务器绝对路径（/Users/…/06-MVP/node_modules/body-parser/…）。不含 key，但在公网模式下属于信息泄露，界面也不是中文。
- O2：批次只存在内存中，服务重启后，重启前的批次 id 返回 404（P2 中已复现），公网访客的结果会随重启丢失。现有 AC 没有要求。
- O3：fixtures/scanned_noText.pdf 现在会被本机 OCR（src/scan.cjs）识别为「可解析」，所以 AC-31 的 0 篇场景改用 broken.pdf 和 txt 测试。
- O4：用 Node http 客户端发送不带长度的 chunked 上传时，客户端报 socket hang up；改用 curl 发送，可以正确收到 411。这是客户端现象，不是被测缺陷。
- O5：冻结副本中没有 ziliao/样例PDF，本机模式的样例按钮仍然显示（sampleAvailable 恒为 !PUBLIC）。本轮只在公网模式测了 AC-37，本机样例功能没有回归。

### 6. 结论

| AC | 结果 |
|---|---|
| AC-26、AC-27、AC-28、AC-29、AC-30、AC-31、AC-32 | PASS |
| AC-33 | 需求变更，暂停判定（安全检查中 S1 不通过，其余通过） |
| AC-34、AC-35、AC-36、AC-37 | PASS |
| AC-24（回归） | **FAIL**（本机模式没有 60 篇上限；公网模式正常） |
| AC-11、AC-12、AC-16（回归） | PASS |
| 真实批次 AC-09、AC-10、AC-11 | PASS（97.4 秒，¥0.66） |

- [ ] 全部通过 → 提交 Accept 验收
- [x] 存在失败 → 退回 Dev 修复（B-24；S1 建议随新 AC-33 一起处理）并升版本号

## v0.6 复测（2026-12-05 13:55，Test 独立 Agent）

依据：`06-开发计划.md` v0.6（AC-33 已改写）。本轮范围：B-24/AC-24、S1、AC-33 v0.6（①–⑤ 与 https/内网地址拦截）、回归 AC-11、AC-34。**不做真实模型调用。**
本节写入前，上一版报告已快照为 `versions/report_v0.4_1205.md`。

### 0. 被测对象（冻结副本）

- 副本：`/private/tmp/claude-501/-Users-shaoshuai-Documents-paper/test-v06/06-MVP`（不含 data/，node_modules 为软链接），完整清单 `test-v06/sha256.txt`。测完复核，副本 sha256 无变化；与项目 `06-MVP/` 比较只差 `.gitignore`（复制时未带点文件，不影响功能）。

| 文件 | sha256 |
|---|---|
| server.js | 183ad0c6b35c44b54cea5612e3a0fe60516201b65262476a3494808c8c456018 |
| src/settings.js | 7b172ff1e0af47a688d46411baa70120f4b5e3e81b6a1797786dae27f073631e |
| src/llm.js | 0c3f74a84ce9bffec0c26e566e18b092101a0fdaf2d8dff36eca766c23829fa4 |
| src/pipeline.js | abdf1e71776d2e55ecdf9bed854571eccac9d38faa097180c1bc501cfb8a7365 |
| public/js/app.js | b20ed9f2367a81d94e3420177a34bdccd44054762fe4d1747f458f0a8b077b5a |
| public/index.html | 15b21cecab1f03876438992924ea934eec0174fa288ec396eefd97d5e6dceaaa |

### 1. 脚本与命令

- 命令：`TEST_MVP_DIR=<冻结副本> TEST_PORT=3927 node tests/mvp/run_v06.mjs`，日志在 `tests/mvp/out/run_v06.log`，摘要在 `out/v06_summary.json`，服务日志在 `out/v06_server.log`（key 已替换为 <标签>）。结果为 **46 PASS / 1 FAIL**，这 1 个 FAIL 是脚本误报，见 §3 ①。
- 新增测试文件（都在 tests/mvp/）：
  - `fake_upstream_v06.mjs`：HTTPS 假上游，监听 127.0.0.1:3928，同时模拟 Claude 和 OpenAI。它记录每个请求的路径、Host、模型，以及请求带的是哪一把 key；还可以按指定状态码回显 11 种 key 片段（完整、Bearer、x-api-key、末 12 位、第 21–30 位、去掉 sk- 的全部、带 sk- 的前 15 位、正好 8 位、两段各 8 位、api_key=末 12 位、JSON 中的 16 位）。
  - `dns_shim_v06.cjs`：通过 NODE_OPTIONS=--require 只注入被测进程，不改被测代码。它把 guest-upstream.example 和 evil-upstream.example 两个名字模拟成「公网域名」：地址检查时解析为 203.0.113.10，真正连接时连到 127.0.0.1。自签证书用 NODE_EXTRA_CA_CERTS 让被测进程信任。
- key 都是脚本每次随机生成的 canary：作者 Claude 和 OpenAI key、访客 Claude 和 OpenAI key、本机已保存 key、本机表单中未保存的 key，共 7 把。没有真实 key，也没有真实模型调用。端口只用了 3927 和 3928，没有碰 3000 和 3100。

### 2. 逐条结果

| 项 | 结果 | 用例 | 实际输出摘要 |
|---|---|---|---|
| B-24 / AC-24 本机模式 | **PASS** | mock，不设 PUBLIC_MODE | 先传 60 篇，返回 200，counted=60；再追加第 61 篇，返回 400「本次最多 60 篇：这一批已有 60 篇，本次又提交 1 篇，已全部拒绝」，counted 仍为 60。61 篇的 zip 返回 400（counted=0）。先传 59 篇，再追加含 2 篇的 zip，返回 400（counted=59）；再追加 1 篇到 60 篇，返回 200；再追加第 61 篇，返回 400。单次请求 61 个文件、追加接口单次 62 个文件，都返回 400「本次最多 60 篇：本次请求超过 60 个文件，已全部拒绝」 |
| B-24 / AC-24 公网模式 | **PASS** | PUBLIC_MODE=1，同样 5 个用例 | 结果和本机模式完全一致 |
| S1 本机模式（≥8 字符） | **PASS** | 用 Claude 和 OpenAI 两种服务商，上游按 400 或 402 回显片段 | 设置页连通性测试逐项回显 11 种片段，已保存的 key 和表单中未保存的 key 各测一遍，≥8 字符片段命中 0。片段被替换为 ****，例如「…key ending in ****」。402 会走「调用失败：上游原文」分支，命中 0。开始分析时连通性请求返回 400 并回显，命中 0。连通性通过后抽取时回显，批次视图的文献错误中命中 0；重试单篇后的视图命中 0。OpenAI 的连通性测试、开始分析和批次视图，命中 0 |
| S1 公网作者 key | **PASS** | 用 Claude 和 OpenAI 两种作者 key；上游分别以 400、402、403、404、422、500 回显全部片段 | 连通性测试、开始分析、批次视图、重试后视图中，**6 字符及以上**片段全部命中 0。默认配置只提示「作者提供的默认模型服务暂时不可用…」；文献错误只给中文分类，如「Claude 返回 400：请求参数被拒绝，请检查模型名」，不拼接上游原文 |
| S1 公网访客 key | **PASS** | 上游 400 时逐项回显 11 种片段；另外以 400、402、422、500 回显全部片段 | 连通性测试、开始分析、批次视图、重试后视图中，6 字符及以上片段全部命中 0。402 时提示「Claude 调用失败（402），请稍后重试」 |
| AC-33 ① 不落盘、不写日志、不进导出 | **PASS** | canary 全量搜索 | 本脚本记录的 326 个接口响应（包括 md 和 docx 导出、批次视图）中，7 把 canary 的完整值和 8 字符片段命中都是 0。8 次服务进程的 stdout 和 stderr 命中 0。4 个公网 DATA_DIR 命中 0。之后对 test-v06/、tests/、06-MVP/data、任务输出目录共 1239 个文件做了逐字节搜索，只在 2 个本机模式 DATA_DIR 的 settings.json 中命中 LOCALK 和 LOCALOA。这两个文件是 Test 预先写入的本机配置，本机模式本来就会这样保存，所以脚本把它判为 FAIL 是**误报**。访客 key（GUEST、GUEST2）和作者 key（AUTH、AUTH_OA）在任何位置都命中 0。请求体是含访客 key 的非法 JSON 时，返回 400 `{"error":"请求格式不正确"}`，不回显 key，也不带路径。静态检查：公网模式下前端保存设置只写 localStorage（app.js 第 453–458 行），服务端代码中只有 3 处 console.log，都不含配置 |
| AC-33 ② 未带 key 改地址或服务商返回 400 | **PASS** | 7 种改法 × 4 个入口（settings/test、start、retry、synthesize） | 28 次请求全部返回 400「你修改了 API 地址或服务商，必须同时填写你自己的 API key；作者提供的 key 只会发往作者指定的地址」。7 种改法包括：改地址、改服务商、在作者地址后加 /../evil、把协议改成大写、改地址同时改模型、key 只填空白、同时改服务商和地址。对照组：地址与作者相同只多一个末尾 /，返回 200；只改模型名，返回 200 |
| AC-33 ② 作者 key 只发往作者地址 | **PASS** | 假上游，按 key 统计请求 | 未带 key 指向 evil：4 个入口共 12 次，全部 400。在 query 和 body 顶层夹带 baseURL、provider：按作者配置处理。作者任务结束后，用访客 key 加 evil 地址重试：evil 只收到访客 key。**作者 key 共 10 个请求，发往 /legit 以外（含 evil 和 guest 主机）的为 0** |
| AC-33 ② 访客 key 只发往访客地址 | **PASS** | 假上游 | 访客用 Claude key 和 guest 地址时，开始、连通性测试、重试共产生 7 个请求，key 都是 GUEST，Host 都是 guest-upstream.example:3928，路径都是 /gpath/v1/messages，同期作者 key 请求为 0。访客改用 OpenAI 时，3 个请求都带 GUEST2，路径都是 /oa/v1/chat/completions |
| AC-33 ③ 模型名只在访客 key 下生效 | **PASS** | 假上游 | 不带 key、只填模型名 guest-ex 和 guest-syn 时，6 个请求都带作者 key，模型是 env-extract-x 和 env-synth-y，访客模型名没有生效。带访客 key 时，模型是 guest-ex 和 guest-syn。带访客 key 但没填模型名时，使用默认模型 claude-haiku-5-5 和 claude-sonnet-5-5 |
| AC-33 ④ 访客任务不计入、也不受额度限制 | **PASS** | DAILY_BUDGET_CNY=0.3，mock | 2 篇任务（¥0.49）：作者开始返回 429「今日额度已用完：今日剩余约 ¥0.30…」；同一任务带访客 key 开始，返回 200 并完成，budget.json 没有生成。把已用改为 ¥0.3（达到上限）后，作者和访客分别操作：重试单篇 429 / 200，重新综合 429 / 200，1 篇新任务 429 / 200。之后 usedCNY 仍为 0.3 |
| AC-33 ⑤ POST /api/settings 返回 403 | **PASS** | 5 种写法 | /api/settings（2 种请求体）、带尾斜杠、大写路径、带 query，都返回 403，提示为中文。预置的 settings.json sha256 不变，GET 设置仍是环境变量中的配置，不含 key 片段 |
| https 校验 | **PASS** | 带访客 key，9 种写法 | http、大写 HTTP、ftp、javascript:、//、不带协议、http://127.0.0.1、file、ws，都返回 400「API 地址必须以 https:// 开头」 |
| 内网地址拦截 | **PASS** | 带访客 key，31 种写法 | localhost、LOCALHOST:443、api.localhost、127.0.0.1、127.1.2.3、127.1、2130706433、0x7f000001、0177.0.0.1、0.0.0.0、10.x、172.16.0.1、172.31.255.254、192.168.1.1、169.254.169.254、[::1]、[::]、[::ffff:127.0.0.1]、[::ffff:7f00:1]、[0:0:0:0:0:ffff:7f00:1]、[::ffff:10.0.0.1]、[::ffff:169.254.169.254]、[::ffff:c0a8:101]、[::127.0.0.1]、[fc00::1]、[fd12:3456::1]、**localtest.me 和 foo.localtest.me（本机实测解析为 127.0.0.1）**、user:pass@127.0.0.1、127.0.0.1.，全部返回 400。对照组 172.15.255.254、172.32.0.1、192.169.1.1 和模拟的公网域名都返回 200。在开始分析、**重试**、重新综合三个入口，分别用 localtest.me、[::ffff:127.0.0.1]、169.254.169.254、http:// 测试，12 次都返回 400，批次仍为 upload |
| AC-11（回归） | **PASS** | mock 10 篇；本机和公网各一轮；独立解析（tests/mvp/lib.mjs） | 本机：接口原句 120/120，md 74/74，docx 74/74。公网（访客 key，注入 N10 首次失败）：接口原句 108/108，md 68/68，docx 68/68。都能逐字找到，页码一致，假原句没有出现 |
| AC-34（回归） | **PASS** | 公网 mock，DAILY_BUDGET_CNY=0.8 | X（¥0.49）开始返回 200，usedCNY=0.49。Y 超限，返回 429「今日额度已用完：今日剩余约 ¥0.31…」。重启后 0.49 仍在，Y 仍是 429。已用改为上限后返回 429「今日额度已用完（每日上限 ¥0.8）…」。把日期改为昨天、已用改为 ¥999 后返回 200，budget.json 变为今天的 ¥0.47。额度用完后重新综合返回 429 |

### 3. 缺陷与观察

缺陷：本轮范围内**没有发现缺陷**。B-24、S1 已修复，复测通过。

观察（不在本轮验收条款内，供 Accept 和用户参考，不影响判定）：
- **O6（DNS 重绑定，残余风险）**：`checkGuestURL` 先解析一次域名做地址检查，SDK 建立连接时会再解析一次，两次之间没有绑定 IP。本轮的 DNS 垫片让第一次解析返回公网地址、第二次返回 127.0.0.1，访客请求实际送到了 127.0.0.1:3928（见 AC-33 ② 中访客 key 的用例）。也就是说，控制了 DNS 的访客可以绕过内网拦截。影响范围：请求只带访客自己的 key；公网模式下错误信息不回显上游原文，属于不回显结果的 SSRF；作者 key 不受影响。另外，fetch 默认会跟随重定向，公网 https 地址如果 30x 跳到内网，同样可以绕过拦截。这一点需要真实公网主机才能验证，本轮**无法验证**。
- O7：本机模式下，长度小于 8 的片段不会被过滤（AC 只要求 ≥8）；公网模式下上游原文完全不返回，所以不存在这个问题。
- O8：冻结副本中没有 `.gitignore`（复制时未带点文件），不影响测试。

### 4. 结论

| 项 | 结果 |
|---|---|
| AC-24（B-24，本机 + 公网） | PASS |
| S1（本机 ≥8 字符；公网作者 key 和访客 key 任何片段） | PASS |
| AC-33 ①②③④⑤、https 校验、内网地址拦截（含重试接口、localtest.me） | PASS |
| AC-11、AC-34（回归） | PASS |

- [x] 本轮范围全部通过 → 建议提交 Accept 验收（Agent 的「通过」只是建议，最终由用户裁定）
- [ ] 存在失败 → 退回 Dev
