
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
